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
 * count starts again each time the upload moves forward. The sum, about 40
 * seconds, is longer than a restart of the backend takes.
 */
const UPLOAD_RETRY_DELAYS_MS = [0, 1000, 3000, 5000, 10000, 20000];

/** Called with the bytes sent so far and the file's total size. */
export type UploadProgress = (sentBytes: number, totalBytes: number) => void;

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

function responseOf(error: Error | DetailedError): HttpResponse | null {
  return "originalResponse" in error ? (error.originalResponse ?? null) : null;
}

/**
 * Turn a tus failure into an {@link ApiError}: the status of the failed
 * response and the `detail` of its JSON body. The tus error message embeds
 * the URL and response body, so it is never shown.
 */
function toUploadError(error: Error | DetailedError): ApiError {
  const response = responseOf(error);
  if (response === null) {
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

/**
 * Upload one file to a note with the tus resumable upload protocol, through
 * `POST /notes/{note_id}/attachments/uploads` and `PATCH` on the upload URL
 * the server returns. An upload of the same file to the same note that was
 * cut off earlier (for example by a page reload) continues where it stopped.
 * Resolves when the server has the whole file; the new attachment then shows
 * up in {@link listAttachments}. Rejects with an {@link ApiError}, status 0
 * when no response arrived.
 */
export function uploadAttachment(
  noteId: string,
  file: File,
  onProgress?: UploadProgress,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // One refresh per run of 401s: a request that gets past the auth check
    // allows the next 401 its own refresh, so a long upload can outlive more
    // than one token. The result is kept per request, because tus may act on
    // a failed HEAD without asking whether to retry.
    let refreshUsed = false;
    const refreshed = new WeakMap<HttpRequest, boolean>();

    const upload = new Upload(file, {
      endpoint: absoluteApiURL(`/notes/${noteId}/attachments/uploads`),
      metadata: { filename: file.name },
      chunkSize: UPLOAD_CHUNK_BYTES,
      retryDelays: UPLOAD_RETRY_DELAYS_MS,
      // Picking the same file again after a finished upload makes a new
      // attachment instead of finding the finished one.
      removeFingerprintOnSuccess: true,
      onBeforeRequest(req) {
        const token = currentAccessToken();
        if (token) req.setHeader("Authorization", `Bearer ${token}`);
      },
      async onAfterResponse(req, res) {
        const status = res.getStatus();
        // tus-js-client reads any answer to its offset request other than a
        // 2xx or a 423 as "the upload is gone" and starts again from zero. A
        // 5xx or an expired token says nothing about the upload, so that
        // request is failed here instead: a failed request is tried again.
        const offsetRequest = req.getMethod() === "HEAD";
        if (status !== 401) {
          refreshUsed = false;
          if (offsetRequest && status >= 500) {
            throw new Error(`The offset request failed (HTTP ${status}).`);
          }
          return;
        }
        if (refreshUsed) return;
        refreshUsed = true;
        const fresh = await refreshAccessToken();
        refreshed.set(req, fresh);
        if (offsetRequest && fresh) {
          throw new Error("The offset request failed (HTTP 401).");
        }
      },
      onShouldRetry(error) {
        const response = responseOf(error);
        if (response === null) return true;
        const status = response.getStatus();
        if (status === 401)
          return refreshed.get(error.originalRequest) === true;
        if (status >= 500) return true;
        // A 409 from the creation POST means the note is full, not an offset
        // conflict, so no 4xx from it is ever retried.
        return (
          (status === 409 || status === 423) &&
          error.originalRequest.getMethod() !== "POST"
        );
      },
      onProgress(sentBytes, totalBytes) {
        onProgress?.(sentBytes, totalBytes);
      },
      onSuccess() {
        resolve();
      },
      onError(error) {
        reject(toUploadError(error));
      },
    });

    upload.findPreviousUploads().then(
      (previous) => {
        const latest = mostRecent(previous);
        if (latest !== null) upload.resumeFromPreviousUpload(latest);
        upload.start();
      },
      () => {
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
