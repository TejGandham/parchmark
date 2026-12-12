"""
Resumable upload routes for note attachments: the tus 1.0 protocol over HTTP.

Mounted under /api. A client creates an upload with POST on the collection,
sends the file's bytes with PATCH on the upload's URL, and asks with HEAD how
many bytes have arrived, which is where it continues after a broken connection.
DELETE removes the upload. The core protocol and the creation, expiration and
termination extensions are implemented; the protocol text is at
https://tus.io/protocols/resumable-upload.

The request body of PATCH is never declared as a parameter: FastAPI would read
it whole before the handler runs. The handler reads ``request.stream()`` after
the token and the note have been checked, so nothing is stored for a request
that is refused. A refused request is still read to its end before the answer
goes out (see ``TusRoute.handle``).

The business logic lives in ``app.services.attachment_upload_service``.
"""

import asyncio
from collections.abc import Callable, Coroutine
from email.utils import format_datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.routing import APIRoute
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import Headers
from starlette.types import Message, Receive, Scope, Send

from app import attachment_settings
from app.auth.dependencies import get_current_user
from app.database.database import get_async_db
from app.models.models import User
from app.services import attachment_upload_service as uploads
from app.services.attachment_service import BYTES_PER_MB

TUS_VERSION = "1.0.0"
TUS_EXTENSIONS = "creation,expiration,termination"
PATCH_CONTENT_TYPE = "application/offset+octet-stream"

# A request that is refused is read to its end before it is answered, when it
# declares at most this many bytes and they arrive within this many seconds. A
# longer body, one of undeclared length, or one that stops arriving is answered
# without the rest. The UI sends 16 MiB a request.
REFUSED_BODY_LIMIT = 64 * 1024 * 1024
REFUSED_BODY_SECONDS = 30.0


def _declared_length(headers: Headers) -> int | None:
    declared = headers.get("content-length")
    return int(declared) if declared is not None and declared.isascii() and declared.isdigit() else None


class _RequestBody:
    """Hands on the request's ASGI messages and notes when its body has ended."""

    def __init__(self, receive: Receive) -> None:
        self._receive = receive
        self.ended = False

    async def __call__(self) -> Message:
        message = await self._receive()
        if message["type"] != "http.request" or not message.get("more_body", False):
            self.ended = True
        return message

    async def read_to_end(self) -> None:
        while not self.ended:
            await self()


class TusRoute(APIRoute):
    """Applies the rules that hold for every request and response of the upload routes.

    A request must name the protocol version this server speaks, or it is
    refused with 412 before anything else looks at it. Every response, errors
    included, names that version. OPTIONS is exempt from the request rule.

    A request that is refused is answered only after the rest of its body has
    been read and dropped (see ``handle``).
    """

    async def handle(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Run the route, and hold back the answer to a refused request until its body has been read.

        The token, the offset and the upload are checked before the body is
        touched, so the answer is ready while the client is still sending. A
        proxy that is cut off in the middle of sending reports an error of its
        own, and the client never learns why the request was refused: it cannot
        refresh its token on a 401 or ask for the offset again on a 409.

        The body is read here, around the route, and not in its handler: by now
        the route's dependencies are closed, so no database session waits while
        a client takes its time to send.
        """
        body = _RequestBody(receive)
        length = _declared_length(Headers(scope=scope))

        async def read_refused_body() -> None:
            if length is None or length > REFUSED_BODY_LIMIT:
                return
            try:
                async with asyncio.timeout(REFUSED_BODY_SECONDS):
                    await body.read_to_end()
            except TimeoutError:
                pass

        async def send_after_the_body(message: Message) -> None:
            if message["type"] == "http.response.start" and message["status"] >= status.HTTP_400_BAD_REQUEST:
                await read_refused_body()
            await send(message)

        try:
            await super().handle(scope, body, send_after_the_body)
        except Exception:
            await read_refused_body()
            raise

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def tus_handler(request: Request) -> Response:
            try:
                if request.method != "OPTIONS" and request.headers.get("tus-resumable") != TUS_VERSION:
                    raise HTTPException(
                        status_code=status.HTTP_412_PRECONDITION_FAILED,
                        detail=f"Tus-Resumable must be {TUS_VERSION}",
                        headers={"Tus-Version": TUS_VERSION},
                    )
                response = await handler(request)
            except HTTPException as error:
                # A new exception, not a new header on this one: the error for a bad token is one
                # object shared by every route of the application.
                raise HTTPException(
                    status_code=error.status_code,
                    detail=error.detail,
                    headers={**(error.headers or {}), "Tus-Resumable": TUS_VERSION},
                ) from error
            response.headers["Tus-Resumable"] = TUS_VERSION
            return response

        return tus_handler


router = APIRouter(prefix="/notes/{note_id}/attachments/uploads", tags=["attachments"], route_class=TusRoute)


def _progress_headers(state: uploads.UploadState) -> dict[str, str]:
    headers = {"Upload-Offset": str(state.offset)}
    if state.expires_at is not None:
        headers["Upload-Expires"] = format_datetime(state.expires_at, usegmt=True)
    return headers


@router.options("", status_code=status.HTTP_204_NO_CONTENT)
async def upload_options() -> Response:
    """Report the protocol version, the extensions and the largest upload this server takes."""
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers={
            "Tus-Version": TUS_VERSION,
            "Tus-Extension": TUS_EXTENSIONS,
            "Tus-Max-Size": str(attachment_settings.MAX_FILE_MB * BYTES_PER_MB),
        },
    )


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_upload(
    note_id: str,
    request: Request,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> Response:
    """Start an upload: Upload-Length is the file's size, Upload-Metadata carries its ``filename``."""
    state = await uploads.create_upload(
        db,
        current_user,
        note_id,
        request.headers.get("upload-length"),
        request.headers.get("upload-defer-length"),
        request.headers.get("upload-metadata"),
    )
    # A path, not a URL: behind a TLS-terminating proxy this process cannot know the public scheme or host.
    location = request.app.url_path_for("attachment_upload", note_id=note_id, upload_id=state.id)
    return Response(status_code=status.HTTP_201_CREATED, headers={"Location": location, **_progress_headers(state)})


@router.head("/{upload_id}", name="attachment_upload")
async def upload_offset(
    note_id: str,
    upload_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> Response:
    """Report how many bytes of the upload have arrived."""
    state = await uploads.upload_state(db, current_user, note_id, upload_id)
    headers = {**_progress_headers(state), "Upload-Length": str(state.length), "Cache-Control": "no-store"}
    if state.metadata:
        headers["Upload-Metadata"] = state.metadata
    return Response(status_code=status.HTTP_200_OK, headers=headers)


async def _append(request: Request, note_id: str, upload_id: int, current_user: User, db: AsyncSession) -> Response:
    content_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
    if content_type != PATCH_CONTENT_TYPE:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail=f"Content-Type must be {PATCH_CONTENT_TYPE}"
        )
    offset = uploads.whole_number(request.headers.get("upload-offset"), "Upload-Offset")
    state = await uploads.append_to_upload(
        db, current_user, note_id, upload_id, offset, request.stream(), _declared_length(request.headers)
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT, headers=_progress_headers(state))


async def _terminate(note_id: str, upload_id: int, current_user: User, db: AsyncSession) -> Response:
    await uploads.terminate_upload(db, current_user, note_id, upload_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch("/{upload_id}", status_code=status.HTTP_204_NO_CONTENT)
async def append_to_upload(
    note_id: str,
    upload_id: int,
    request: Request,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> Response:
    """Append the body to the upload. Upload-Offset must be the offset the upload has reached."""
    return await _append(request, note_id, upload_id, current_user, db)


@router.delete("/{upload_id}", status_code=status.HTTP_204_NO_CONTENT)
async def terminate_upload(
    note_id: str,
    upload_id: int,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> Response:
    """Delete the upload, finished or not, and the bytes stored for it."""
    return await _terminate(note_id, upload_id, current_user, db)


@router.post("/{upload_id}", status_code=status.HTTP_204_NO_CONTENT)
async def overridden_method(
    note_id: str,
    upload_id: int,
    request: Request,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_async_db),
) -> Response:
    """Serve PATCH or DELETE for a client that can only send POST and names the method in X-HTTP-Method-Override."""
    method = request.headers.get("x-http-method-override", "").upper()
    if method == "PATCH":
        return await _append(request, note_id, upload_id, current_user, db)
    if method == "DELETE":
        return await _terminate(note_id, upload_id, current_user, db)
    raise HTTPException(status_code=status.HTTP_405_METHOD_NOT_ALLOWED, detail="Method Not Allowed")
