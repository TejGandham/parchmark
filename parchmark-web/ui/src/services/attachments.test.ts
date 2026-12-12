import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ALLOWED_ATTACHMENT_EXTENSIONS,
  deleteAttachment,
  downloadAttachment,
  getAttachmentLimits,
  listAttachments,
  uploadAttachment,
  type AttachmentDTO,
} from "./attachments";
import { ApiError, resetAuthHooks, setAuthHooks } from "./http";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function calledUrl(fetchMock: ReturnType<typeof vi.fn>, index = 0): string {
  const arg = fetchMock.mock.calls[index][0];
  return typeof arg === "string" ? arg : (arg as Request).url;
}

function calledInit(
  fetchMock: ReturnType<typeof vi.fn>,
  index = 0,
): RequestInit {
  return (fetchMock.mock.calls[index][1] ?? {}) as RequestInit;
}

function headers(init: RequestInit): Headers {
  return new Headers(init.headers as HeadersInit | undefined);
}

const attachment: AttachmentDTO = {
  id: 7,
  noteId: "note-1",
  filename: "report.pdf",
  contentType: "application/pdf",
  size: 2048,
  createdAt: "2026-12-01T10:00:00Z",
};

describe("allowed attachment extensions", () => {
  it("mirror the server's allow-list", () => {
    expect(ALLOWED_ATTACHMENT_EXTENSIONS).toEqual([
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
    ]);
  });
});

describe("attachments service", () => {
  beforeEach(() => {
    setAuthHooks({
      getToken: () => "access-token",
      onRefresh: vi.fn().mockResolvedValue(true),
    });
  });

  afterEach(() => {
    resetAuthHooks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reads the upload limits with GET /api/attachments/limits", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse(200, { maxFileBytes: 5242880, maxFilesPerNote: 8 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await getAttachmentLimits();

    expect(calledUrl(fetchMock)).toMatch(/\/api\/attachments\/limits$/);
    const init = calledInit(fetchMock);
    expect(init.method).toBe("GET");
    expect(headers(init).get("Authorization")).toBe("Bearer access-token");
    expect(result).toEqual({ maxFileBytes: 5242880, maxFilesPerNote: 8 });
  });

  it("lists a note's attachments with GET /api/notes/{id}/attachments", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, [attachment]));
    vi.stubGlobal("fetch", fetchMock);

    const result = await listAttachments("note-1");

    expect(calledUrl(fetchMock)).toContain("/api/notes/note-1/attachments");
    const init = calledInit(fetchMock);
    expect(init.method).toBe("GET");
    expect(headers(init).get("Authorization")).toBe("Bearer access-token");
    expect(result).toEqual([attachment]);
  });

  it("uploads one file as multipart form data under the field 'file'", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, attachment));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File(["%PDF"], "report.pdf", { type: "application/pdf" });

    const result = await uploadAttachment("note-1", file);

    expect(calledUrl(fetchMock)).toContain("/api/notes/note-1/attachments");
    const init = calledInit(fetchMock);
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    const sent = (init.body as FormData).get("file") as File;
    expect(sent.name).toBe("report.pdf");
    expect(await sent.text()).toBe("%PDF");
    expect(headers(init).get("Content-Type")).toBeNull();
    expect(headers(init).get("Authorization")).toBe("Bearer access-token");
    expect(result).toEqual(attachment);
  });

  it("rejects an upload with the server's detail text", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(415, {
        detail: "File type not allowed",
        status_code: 415,
        path: "/notes/note-1/attachments",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const upload = uploadAttachment("note-1", new File(["x"], "a.exe"));

    await expect(upload).rejects.toBeInstanceOf(ApiError);
    await expect(upload).rejects.toMatchObject({
      status: 415,
      detail: "File type not allowed",
    });
  });

  it("downloads an attachment's bytes as a Blob", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("file-bytes", {
        status: 200,
        headers: {
          "Content-Disposition":
            "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const blob = await downloadAttachment("note-1", 7);

    expect(calledUrl(fetchMock)).toContain("/api/notes/note-1/attachments/7");
    const init = calledInit(fetchMock);
    expect(init.method).toBe("GET");
    expect(headers(init).get("Authorization")).toBe("Bearer access-token");
    expect(await blob.text()).toBe("file-bytes");
  });

  it("deletes an attachment with DELETE /api/notes/{id}/attachments/{attachmentId}", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse(200, { message: "Attachment deleted", deleted_id: "7" }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteAttachment("note-1", 7);

    expect(calledUrl(fetchMock)).toContain("/api/notes/note-1/attachments/7");
    expect(calledInit(fetchMock).method).toBe("DELETE");
    expect(result).toEqual({
      message: "Attachment deleted",
      deleted_id: "7",
    });
  });
});
