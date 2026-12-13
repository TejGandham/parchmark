import {
  Upload,
  type DetailedError,
  type HttpRequest,
  type HttpResponse,
  type PreviousUpload,
} from "tus-js-client";

import {
  absoluteApiURL,
  ApiError,
  currentAccessToken,
  refreshAccessToken,
  request,
  requestRaw,
} from "./http";

/** A file attached to a note, as returned by the attachments API. */
export interface AttachmentDTO {
  id: number;
  noteId: string;
  filename: string;
  contentType: string;
  /** Size in bytes. */
  size: number;
  /** ISO-8601 upload time. */
  createdAt: string;
}

export interface DeleteAttachmentResponse {
  message: string;
  deleted_id: string;
}

/** Upload limits the server enforces, from `GET /attachments/limits`. */
export interface AttachmentLimitsDTO {
  /** Largest file the server accepts, in bytes. */
  maxFileBytes: number;
  /** Most attachments one note can hold. */
  maxFilesPerNote: number;
}

/**
 * File extensions the server accepts, lower case and without the dot. The
 * server is the authority; this list lets the UI reject a file before upload.
 */
export const ALLOWED_ATTACHMENT_EXTENSIONS: readonly string[] = [
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
  "rtf",
  "txt",
  "md",
  "csv",
  "zip",
  "7z",
  "tar",
  "gz",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
];

/** Read the server's upload limits from `GET /attachments/limits`. */
export function getAttachmentLimits(): Promise<AttachmentLimitsDTO> {
  return request<AttachmentLimitsDTO>("/attachments/limits", { method: "GET" });
}

/** List a note's attachments, oldest first, from `GET /notes/{note_id}/attachments`. */
export function listAttachments(noteId: string): Promise<AttachmentDTO[]> {
  return request<AttachmentDTO[]>(`/notes/${noteId}/attachments`, {
    method: "GET",
  });
}

/**
 * Largest body of one upload request. A proxy in front of the API caps the
 * body of a single request, so each PATCH must stay well below that cap.
 */
const UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * Waits between the tries of a request that failed, in milliseconds. The
 * count starts again each time the upload moves forward. The sum, 119
 * seconds or about 2 minutes, is longer than a deploy takes the API away;
 * docs/PRODUCTION_DEPLOYMENT.md gives the measured times.
 */
const UPLOAD_RETRY_DELAYS_MS = [
  0, 1000, 3000, 5000, 10000, 20000, 20000, 30000, 30000,
];

/** Called with the bytes sent so far and the file's total size. */
export type UploadProgress = (sentBytes: number, totalBytes: number) => void;

/**
 * Called with `true` when the server or the network failed a request and it
 * will be tried again, and with `false` as soon as the server answers a
 * request with a 2xx again, or when the upload ends. A request repeated after
 * a renewed sign-in is not reported. Called only when the value changes.
 */
export type UploadRetrying = (retrying: boolean) => void;

/** The upload this browser started last for the same file, if any. */
function mostRecent(previous: PreviousUpload[]): PreviousUpload | null {
  let latest: PreviousUpload | null = null;
  for (const candidate of previous) {
    if (
      latest === null ||
      Date.parse(candidate.creationTime) > Date.parse(latest.creationTime)
    ) {
      latest = candidate;
    }
  }
  return latest;
}

/**
 * Thrown from `onAfterResponse` for an answer to the offset request (HEAD)
 * that tus-js-client must not see. tus reads any answer other than a 2xx or a
 * 423 as "the upload is gone": it deletes the stored resume record and starts
 * a new upload from zero. Only 404 and 410 say that. A thrown error reaches
 * tus as a failed request instead, which keeps the record and goes to the
 * retry rule; tus keeps it as the `causingError` of the error it reports.
 */
class OffsetRequestRefused extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`The offset request was refused (HTTP ${status}).`);
    this.name = "OffsetRequestRefused";
    this.status = status;
  }
}

/** Answers to the offset request that tus-js-client may act on itself. */
function offsetAnswerForTus(status: number): boolean {
  return (
    (status >= 200 && status < 300) ||
    status === 404 ||
    status === 410 ||
    status === 423
  );
}

function responseOf(error: Error | DetailedError): HttpResponse | null {
  return "originalResponse" in error ? (error.originalResponse ?? null) : null;
}

function offsetRefusalOf(
  error: Error | DetailedError,
): OffsetRequestRefused | null {
  const cause = "causingError" in error ? error.causingError : null;
  return cause instanceof OffsetRequestRefused ? cause : null;
}

/**
 * Turn a tus failure into an {@link ApiError}: the status of the failed
 * response and the `detail` of its JSON body. The tus error message embeds
 * the URL and response body, so it is never shown.
 */
function toUploadError(error: Error | DetailedError): ApiError {
  const response = responseOf(error);
  if (response === null) {
    const refusal = offsetRefusalOf(error);
    if (refusal !== null) {
      return new ApiError(
        refusal.status,
        `The upload stopped (HTTP ${refusal.status}). Choose the file again to continue it.`,
      );
    }
    return new ApiError(
      0,
      "The upload could not reach the server. Choose the file again to continue it.",
    );
  }
  const status = response.getStatus();
  let detail = `The upload failed (HTTP ${status}).`;
  try {
    const data = JSON.parse(response.getBody()) as { detail?: unknown };
    if (typeof data.detail === "string" && data.detail.length > 0) {
      detail = data.detail;
    }
  } catch {
    // A body that is not JSON keeps the fallback text.
  }
  return new ApiError(status, detail);
}

/** Files up to this size are hashed whole for the fingerprint. */
const FINGERPRINT_WHOLE_FILE_BYTES = 2 * 1024 * 1024;

/** Bytes hashed from each end of a larger file. */
const FINGERPRINT_EDGE_BYTES = 1024 * 1024;

/** SHA-256 of `file`'s content sample as lower-case hex. */
async function contentDigest(
  file: File,
  subtle: SubtleCrypto,
): Promise<string> {
  const sample =
    file.size <= FINGERPRINT_WHOLE_FILE_BYTES
      ? file.slice()
      : new Blob([
          file.slice(0, FINGERPRINT_EDGE_BYTES),
          file.slice(file.size - FINGERPRINT_EDGE_BYTES),
        ]);
  const digest = await subtle.digest("SHA-256", await sample.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * The key a resume record is stored under. tus-js-client's own fingerprint is
 * the name, type, size, modification time and endpoint, so two different
 * files alike in those would continue each other's upload and store spliced
 * bytes. This one adds a SHA-256 of the content: the whole file up to 2 MiB,
 * otherwise its first and last MiB. The endpoint holds the note id, so the
 * same file on another note never continues this upload.
 *
 * `crypto.subtle` exists only in a secure context (HTTPS or localhost).
 * Without it the fingerprint has no digest and is as weak as the library's.
 */
async function uploadFingerprint(
  file: File,
  endpoint: string,
): Promise<string> {
  const parts: (string | number)[] = [
    "tus-br",
    file.name,
    file.type,
    file.size,
    file.lastModified,
    endpoint,
  ];
  const subtle = globalThis.crypto?.subtle;
  if (subtle) parts.push(await contentDigest(file, subtle));
  return parts.join("-");
}

/**
 * Upload one file to a note with the tus resumable upload protocol, through
 * `POST /notes/{note_id}/attachments/uploads` and `PATCH` on the upload URL
 * the server returns. An upload of the same file to the same note that was
 * cut off earlier (for example by a page reload) continues where it stopped.
 * Resolves when the server has the whole file; the new attachment then shows
 * up in {@link listAttachments}. Rejects with an {@link ApiError}, status 0
 * when no response arrived.
 *
 * When `signal` aborts, the upload stops, sends nothing more and keeps its
 * resume record, and the promise rejects with `signal.reason`.
 *
 * `onRetrying` reports when the upload is waiting on a failed request to be
 * tried again; see {@link UploadRetrying}.
 */
export function uploadAttachment(
  noteId: string,
  file: File,
  onProgress?: UploadProgress,
  signal?: AbortSignal,
  onRetrying?: UploadRetrying,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    // One refresh per run of 401s: a request that gets past the auth check
    // allows the next 401 its own refresh, so a long upload can outlive more
    // than one token. The result is kept per request, so the retry rule can
    // tell a 401 whose refresh worked from one whose refresh failed.
    let refreshUsed = false;
    const refreshed = new WeakMap<HttpRequest, boolean>();

    const endpoint = absoluteApiURL(`/notes/${noteId}/attachments/uploads`);
    // tus asks for the fingerprint before each start, so before every retry;
    // the file is read and hashed once.
    let fingerprint: Promise<string> | null = null;

    let retrying = false;
    function reportRetrying(value: boolean): void {
      if (retrying === value) return;
      retrying = value;
      onRetrying?.(value);
    }

    const upload = new Upload(file, {
      endpoint,
      metadata: { filename: file.name },
      chunkSize: UPLOAD_CHUNK_BYTES,
      retryDelays: UPLOAD_RETRY_DELAYS_MS,
      // Picking the same file again after a finished upload makes a new
      // attachment instead of finding the finished one.
      removeFingerprintOnSuccess: true,
      fingerprint() {
        fingerprint ??= uploadFingerprint(file, endpoint);
        return fingerprint;
      },
      onBeforeRequest(req) {
        // tus clears its own abort flag when a start that began before the
        // abort reaches its first request, so the request is refused here.
        if (signal?.aborted) {
          void upload.abort(false);
          throw new Error("The upload was stopped.");
        }
        const token = currentAccessToken();
        if (token) req.setHeader("Authorization", `Bearer ${token}`);
      },
      async onAfterResponse(req, res) {
        const status = res.getStatus();
        const offsetRequest = req.getMethod() === "HEAD";
        // The server answers normally again: the interruption is over.
        if (status >= 200 && status < 300) reportRetrying(false);
        if (status !== 401) {
          refreshUsed = false;
          if (offsetRequest && !offsetAnswerForTus(status)) {
            throw new OffsetRequestRefused(status);
          }
          return;
        }
        if (refreshUsed) {
          refreshed.set(req, false);
        } else {
          refreshUsed = true;
          refreshed.set(req, await refreshAccessToken());
        }
        if (offsetRequest) throw new OffsetRequestRefused(401);
      },
      onShouldRetry(error) {
        // tus asks only while tries are left and starts the next try at once
        // when the answer is true; it has no callback of its own for a retry.
        const retry = shouldRetry(error);
        // A 401 whose token refresh worked is repeated with the new token;
        // nothing is failing, so it is not reported.
        if (retry && refreshed.get(error.originalRequest) !== true) {
          reportRetrying(true);
        }
        return retry;
      },
      onProgress(sentBytes, totalBytes) {
        onProgress?.(sentBytes, totalBytes);
      },
      onSuccess() {
        stopListening();
        reportRetrying(false);
        resolve();
      },
      onError(error) {
        stopListening();
        reportRetrying(false);
        reject(toUploadError(error));
      },
    });

    function shouldRetry(error: DetailedError): boolean {
      if (signal?.aborted) return false;
      const response = responseOf(error);
      const status = response?.getStatus() ?? offsetRefusalOf(error)?.status;
      // No answer at all: the network or the server is away for a moment.
      if (status === undefined) return true;
      if (status === 401) return refreshed.get(error.originalRequest) === true;
      // A refused offset request says nothing about the upload itself.
      if (response === null || status >= 500) return true;
      // A 409 from the creation POST means the note is full, not an offset
      // conflict, so no 4xx from it is ever retried.
      return (
        (status === 409 || status === 423) &&
        error.originalRequest.getMethod() !== "POST"
      );
    }

    // tus fires no callback after abort(), so the promise is settled here.
    // abort(false) keeps the resume record, so the file can continue later.
    function onAbort(): void {
      stopListening();
      reportRetrying(false);
      void upload.abort(false);
      reject(signal!.reason);
    }
    function stopListening(): void {
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.addEventListener("abort", onAbort);

    upload.findPreviousUploads().then(
      (previous) => {
        if (signal?.aborted) return;
        const latest = mostRecent(previous);
        if (latest !== null) upload.resumeFromPreviousUpload(latest);
        upload.start();
      },
      () => {
        if (signal?.aborted) return;
        // Without the stored uploads the file starts over.
        upload.start();
      },
    );
  });
}

/** Download an attachment's bytes as a Blob through the authenticated raw helper. */
export async function downloadAttachment(
  noteId: string,
  attachmentId: number,
): Promise<Blob> {
  const response = await requestRaw(
    `/notes/${noteId}/attachments/${attachmentId}`,
    { method: "GET" },
  );
  return response.blob();
}

/** Delete an attachment through `DELETE /notes/{note_id}/attachments/{id}`. */
export function deleteAttachment(
  noteId: string,
  attachmentId: number,
): Promise<DeleteAttachmentResponse> {
  return request<DeleteAttachmentResponse>(
    `/notes/${noteId}/attachments/${attachmentId}`,
    { method: "DELETE" },
  );
}
