"""
FastAPI main application entry point for ParchMark backend.
Configures CORS, routers, database initialization, and exception handlers.
"""

import asyncio
import logging
import os
import re
from contextlib import asynccontextmanager, suppress

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.auth.oidc_validator import oidc_validator
from app.database.database import AsyncSessionLocal, async_engine
from app.database.init_db import init_database
from app.routers import artifact_content, artifacts, attachment_uploads, attachments, auth, health, notes, settings
from app.services.attachment_upload_service import sweep_expired_uploads
from app.services.note_event_streams import note_event_stream_manager
from app.services.note_events import create_note_event_listener
from app.version import VERSION, get_version_info

# Load environment variables
load_dotenv()

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

_SIGNATURE_PARAM = re.compile(r"([?&]s=)[^&\s]*")


class SignatureRedactingFilter(logging.Filter):
    """Replace every s= query value in an access-log record with REDACTED, so view-link signatures never reach logs.

    uvicorn passes the request path as an argument of the access record, not inside record.msg.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(
                _SIGNATURE_PARAM.sub(r"\1REDACTED", arg) if isinstance(arg, str) else arg for arg in record.args
            )
        return True


# At import, not in __main__ or the lifespan: `uvicorn app.main:app` bypasses the first, and a TestClient used
# without a with block never enters the second.
logging.getLogger("uvicorn.access").addFilter(SignatureRedactingFilter())


@asynccontextmanager
async def lifespan(app: FastAPI):
    """
    Application lifespan manager.
    Handles startup and shutdown events.

    Fails fast if database initialization fails - the app should not start
    if it can't connect to the database, as this leads to confusing 500 errors
    on first request (see issue #42).
    """
    # Startup
    logger.info("Starting ParchMark API...")

    # Initialize database - fail fast if this fails
    try:
        success = await init_database()
        if success:
            logger.info("Database initialized successfully")
        else:
            logger.critical("Failed to initialize database - app cannot start")
            raise RuntimeError("Database initialization failed - refusing to start with unhealthy database")
    except RuntimeError:
        # Re-raise RuntimeError (from our own failure check above)
        raise
    except Exception as e:
        logger.critical(f"Database initialization error: {e}")
        raise RuntimeError(f"Database initialization failed: {e}") from e

    note_event_stream_manager.open()
    note_event_listener = create_note_event_listener()
    app.state.note_event_listener = note_event_listener
    try:
        await note_event_listener.start()
    except Exception as e:
        logger.critical(f"Note event listener startup error: {e}")
        raise RuntimeError(f"Note event listener startup failed: {e}") from e

    # Removes abandoned attachment uploads once they have expired, beside the requests
    expired_upload_sweep = asyncio.create_task(sweep_expired_uploads(AsyncSessionLocal))

    logger.info("ParchMark API startup complete")

    yield

    # Shutdown
    logger.info("Shutting down ParchMark API...")

    # Close active SSE streams before the per-worker LISTEN consumer stops
    await note_event_stream_manager.close_all()

    # Stop the per-worker Postgres LISTEN consumer
    active_note_event_listener = getattr(app.state, "note_event_listener", None)
    if active_note_event_listener is not None:
        await active_note_event_listener.stop()
        app.state.note_event_listener = None

    # Stop the expired-upload sweep while the engine is still open
    expired_upload_sweep.cancel()
    with suppress(asyncio.CancelledError):
        await expired_upload_sweep

    # Close OIDC validator HTTP client
    await oidc_validator.close()

    # Dispose async engine to close all connections cleanly
    await async_engine.dispose()
    logger.info("Database connections closed")


# Create FastAPI application with enhanced configuration
app = FastAPI(
    title="ParchMark API",
    description="""
    Backend API for ParchMark note-taking application.

    ## Features

    * **Authentication**: JWT-based user authentication
    * **Notes Management**: Full CRUD operations for markdown notes
    * **User Authorization**: Secure access to user-specific data
    * **Markdown Processing**: Automatic title extraction from H1 headings

    ## Authentication

    Most endpoints require authentication via JWT Bearer token.
    Use the `/auth/login` endpoint to obtain a token.
    """,
    version=VERSION,
    contact={
        "name": "ParchMark API Support",
        "email": "support@parchmark.com",
    },
    license_info={
        "name": "MIT",
    },
    lifespan=lifespan,
)

# Configure CORS middleware for frontend integration
# Get allowed origins from environment variable or use defaults for development
allowed_origins_str = os.getenv(
    "ALLOWED_ORIGINS",
    "http://localhost:3000,http://localhost:5173,http://localhost:8080,http://127.0.0.1:3000,http://127.0.0.1:5173,http://127.0.0.1:8080",
)
allowed_origins = [origin.strip() for origin in allowed_origins_str.split(",")]

logger.info(f"CORS allowed origins: {allowed_origins}")

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    # What a resumable upload client has to read from the attachment upload routes.
    expose_headers=[
        "Location",
        "Upload-Offset",
        "Upload-Length",
        "Upload-Expires",
        "Upload-Metadata",
        "Tus-Resumable",
        "Tus-Version",
        "Tus-Extension",
        "Tus-Max-Size",
    ],
)


# Exception handlers
@app.exception_handler(HTTPException)
async def http_exception_handler(request: Request, exc: HTTPException):
    """
    Custom HTTP exception handler.
    Returns consistent error response format.
    """
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "detail": exc.detail,
            "status_code": exc.status_code,
            "path": str(request.url.path),
        },
        headers=exc.headers,
    )


@app.exception_handler(Exception)
async def general_exception_handler(request: Request, exc: Exception):
    """
    General exception handler for unhandled exceptions.
    Returns 500 Internal Server Error with minimal information.
    """
    logger.error(f"Unhandled exception: {exc}")
    return JSONResponse(
        status_code=500,
        content={
            "detail": "Internal server error",
            "status_code": 500,
            "path": str(request.url.path),
        },
    )


# Register routers with /api prefix
app.include_router(auth.router, prefix="/api")
app.include_router(notes.router, prefix="/api")
app.include_router(attachments.router, prefix="/api")
app.include_router(attachments.limits_router, prefix="/api")
app.include_router(attachment_uploads.router, prefix="/api")
app.include_router(settings.router, prefix="/api")
app.include_router(artifacts.router, prefix="/api")
app.include_router(artifact_content.router)
app.include_router(health.router)


@app.get("/health", tags=["health"])
async def health_check():
    """
    Health check endpoint for monitoring and load balancers.
    """
    return {"status": "healthy", "service": "ParchMark API", **get_version_info()}
