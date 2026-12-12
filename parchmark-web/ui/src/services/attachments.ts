import { request, requestRaw } from "./http";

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

/** Largest file the server accepts, in bytes (10 MB). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Most attachments one note can hold. */
export const MAX_ATTACHMENTS_PER_NOTE = 20;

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

/** List a note's attachments, oldest first, from `GET /notes/{note_id}/attachments`. */
export function listAttachments(noteId: string): Promise<AttachmentDTO[]> {
  return request<AttachmentDTO[]>(`/notes/${noteId}/attachments`, {
    method: "GET",
  });
}

/**
 * Upload one file to a note through `POST /notes/{note_id}/attachments` as
 * multipart form data. The browser sets the multipart boundary header.
 */
export function uploadAttachment(
  noteId: string,
  file: File,
): Promise<AttachmentDTO> {
  const body = new FormData();
  body.append("file", file);
  return request<AttachmentDTO>(`/notes/${noteId}/attachments`, {
    method: "POST",
    body,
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
