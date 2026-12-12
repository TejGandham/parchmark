import type {
  DetailedError,
  HttpRequest,
  HttpResponse,
  PreviousUpload,
  UploadOptions,
} from "tus-js-client";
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

/** One `tus.Upload` the service built, with the options it passed. */
interface FakeUpload {
  file: File;
  options: UploadOptions;
  findPreviousUploads: ReturnType<typeof vi.fn>;
  resumeFromPreviousUpload: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
}

const tus = vi.hoisted(() => ({
  uploads: [] as unknown[],
  previous: [] as unknown[],
}));

vi.mock("tus-js-client", () => ({
  Upload: vi.fn(function (
    this: FakeUpload,
    file: File,
    options: UploadOptions,
  ) {
    this.file = file;
    this.options = options;
    this.findPreviousUploads = vi.fn(() => Promise.resolve(tus.previous));
    this.resumeFromPreviousUpload = vi.fn();
    this.start = vi.fn();
    tus.uploads.push(this);
  }),
}));

function lastUpload(): FakeUpload {
  return tus.uploads[tus.uploads.length - 1] as FakeUpload;
}

/** Wait until the service has called `start()` on its upload. */
async function started(): Promise<FakeUpload> {
  await vi.waitFor(() => {
    expect(tus.uploads.length).toBeGreaterThan(0);
    expect(lastUpload().start).toHaveBeenCalled();
  });
  return lastUpload();
}

function fakeRequest(method: string): HttpRequest & {
  headers: Record<string, string>;
} {
  const headers: Record<string, string> = {};
  return {
    headers,
    getMethod: () => method,
    getURL: () => "http://localhost:3000/api/notes/note-1/attachments/uploads",
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
    getHeader: (name: string) => headers[name],
    setProgressHandler: () => undefined,
    send: () => Promise.reject(new Error("not used")),
    abort: () => Promise.resolve(),
    getUnderlyingObject: () => null,
  };
}

function fakeResponse(status: number, body = ""): HttpResponse {
  return {
    getStatus: () => status,
    getHeader: () => undefined,
    getBody: () => body,
    getUnderlyingObject: () => null,
  };
}

function tusError(
  request: HttpRequest | null,
  response: HttpResponse | null,
): DetailedError {
  const error = new Error(
    "tus: unexpected response, response text: secret body",
  ) as DetailedError;
  error.originalRequest = request as HttpRequest;
  error.originalResponse = response;
  error.causingError = null;
  return error;
}

function previousUpload(creationTime: string, url: string): PreviousUpload {
  return {
    size: 4,
    metadata: { filename: "report.pdf" },
    creationTime,
    urlStorageKey: `tus::${url}`,
    uploadUrl: url,
    parallelUploadUrls: null,
  };
}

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
    vi.unstubAllEnvs();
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

describe("resumable attachment upload", () => {
  let onRefresh: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let token: string;
  const file = new File(["%PDF"], "report.pdf", { type: "application/pdf" });

  beforeEach(() => {
    tus.uploads = [];
    tus.previous = [];
    token = "access-token";
    onRefresh = vi.fn(async () => {
      token = "fresh-token";
      return true;
    });
    setAuthHooks({ getToken: () => token, onRefresh });
  });

  afterEach(() => {
    resetAuthHooks();
    vi.unstubAllEnvs();
  });

  it("creates a tus upload on the note's uploads endpoint with the file name", async () => {
    const upload = uploadAttachment("note-1", file);
    const tusUpload = await started();

    expect(tusUpload.file).toBe(file);
    expect(tusUpload.options).toMatchObject({
      endpoint: `${window.location.origin}/api/notes/note-1/attachments/uploads`,
      metadata: { filename: "report.pdf" },
      chunkSize: 16 * 1024 * 1024,
      removeFingerprintOnSuccess: true,
    });
    expect(tusUpload.resumeFromPreviousUpload).not.toHaveBeenCalled();

    tusUpload.options.onSuccess!({ lastResponse: fakeResponse(204) });
    await expect(upload).resolves.toBeUndefined();
  });

  it("keeps retrying a stalled upload for longer than a backend restart takes", async () => {
    const upload = uploadAttachment("note-1", file);
    const tusUpload = await started();

    const delays = tusUpload.options.retryDelays ?? [];
    expect(
      delays.reduce((sum, delay) => sum + delay, 0),
    ).toBeGreaterThanOrEqual(30_000);

    tusUpload.options.onSuccess!({ lastResponse: fakeResponse(204) });
    await expect(upload).resolves.toBeUndefined();
  });

  it("builds the endpoint from the VITE_API_URL override", async () => {
    vi.stubEnv("VITE_API_URL", "https://api.example.test");
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    expect(tusUpload.options.endpoint).toBe(
      "https://api.example.test/notes/note-1/attachments/uploads",
    );
  });

  it("resumes the most recent earlier upload of the same file", async () => {
    const older = previousUpload(
      "Mon Dec 07 2026 10:00:00 GMT+0000",
      "http://x/uploads/old",
    );
    const newer = previousUpload(
      "Fri Dec 11 2026 09:00:00 GMT+0000",
      "http://x/uploads/new",
    );
    const middle = previousUpload(
      "Wed Dec 09 2026 23:00:00 GMT+0000",
      "http://x/uploads/mid",
    );
    tus.previous = [older, newer, middle];

    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    expect(tusUpload.resumeFromPreviousUpload).toHaveBeenCalledTimes(1);
    expect(tusUpload.resumeFromPreviousUpload).toHaveBeenCalledWith(newer);
    expect(
      tusUpload.resumeFromPreviousUpload.mock.invocationCallOrder[0],
    ).toBeLessThan(tusUpload.start.mock.invocationCallOrder[0]);
  });

  it("starts a new upload when the earlier uploads cannot be read", async () => {
    vi.mocked((await import("tus-js-client")).Upload).mockImplementationOnce(
      function (this: FakeUpload, file: File, options: UploadOptions) {
        this.file = file;
        this.options = options;
        this.findPreviousUploads = vi.fn(() =>
          Promise.reject(new Error("storage blocked")),
        );
        this.resumeFromPreviousUpload = vi.fn();
        this.start = vi.fn();
        tus.uploads.push(this);
      } as never,
    );

    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    expect(tusUpload.resumeFromPreviousUpload).not.toHaveBeenCalled();
  });

  it("reports progress as bytes sent and total bytes", async () => {
    const onProgress = vi.fn();
    void uploadAttachment("note-1", file, onProgress);
    const tusUpload = await started();

    tusUpload.options.onProgress!(2, 4);
    tusUpload.options.onProgress!(4, 4);

    expect(onProgress.mock.calls).toEqual([
      [2, 4],
      [4, 4],
    ]);
  });

  it("tolerates progress without a callback", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    expect(() => tusUpload.options.onProgress!(1, 4)).not.toThrow();
  });

  it("sets the current bearer token on every request", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    const first = fakeRequest("POST");
    await tusUpload.options.onBeforeRequest!(first);
    token = "rotated-token";
    const second = fakeRequest("PATCH");
    await tusUpload.options.onBeforeRequest!(second);

    expect(first.headers.Authorization).toBe("Bearer access-token");
    expect(second.headers.Authorization).toBe("Bearer rotated-token");
  });

  it("sends no Authorization header without a token", async () => {
    resetAuthHooks();
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    const req = fakeRequest("POST");
    await tusUpload.options.onBeforeRequest!(req);

    expect(req.headers.Authorization).toBeUndefined();
  });

  it("refreshes once on a 401 and retries with the new token", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();
    const { onAfterResponse, onShouldRetry, onBeforeRequest } =
      tusUpload.options;

    const req = fakeRequest("PATCH");
    const res = fakeResponse(401);
    await onAfterResponse!(req, res);

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onShouldRetry!(tusError(req, res), 0, tusUpload.options)).toBe(true);

    const retried = fakeRequest("PATCH");
    await onBeforeRequest!(retried);
    expect(retried.headers.Authorization).toBe("Bearer fresh-token");
  });

  it("does not retry a 401 when the refresh fails", async () => {
    onRefresh.mockResolvedValue(false);
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    const req = fakeRequest("POST");
    const res = fakeResponse(401);
    await tusUpload.options.onAfterResponse!(req, res);

    expect(
      tusUpload.options.onShouldRetry!(
        tusError(req, res),
        0,
        tusUpload.options,
      ),
    ).toBe(false);
  });

  it("refreshes again on a later 401 once a request has succeeded", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();
    const { onAfterResponse, onShouldRetry } = tusUpload.options;

    await onAfterResponse!(fakeRequest("PATCH"), fakeResponse(401));
    await onAfterResponse!(fakeRequest("PATCH"), fakeResponse(204));
    const later = fakeRequest("PATCH");
    const laterRes = fakeResponse(401);
    await onAfterResponse!(later, laterRes);

    expect(onRefresh).toHaveBeenCalledTimes(2);
    expect(
      onShouldRetry!(tusError(later, laterRes), 0, tusUpload.options),
    ).toBe(true);
  });

  it("does not refresh again when the retried request also gets a 401", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();
    const { onAfterResponse, onShouldRetry } = tusUpload.options;

    await onAfterResponse!(fakeRequest("PATCH"), fakeResponse(401));
    const again = fakeRequest("PATCH");
    const againRes = fakeResponse(401);
    await onAfterResponse!(again, againRes);

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(
      onShouldRetry!(tusError(again, againRes), 1, tusUpload.options),
    ).toBe(false);
  });

  // tus-js-client reads any answer to its offset request (HEAD) other than a
  // 2xx or a 423 as "the upload is gone" and starts again from zero.
  it.each([500, 502, 503])(
    "fails an offset request answered %s, so it is tried again and the upload is kept",
    async (status) => {
      void uploadAttachment("note-1", file);
      const tusUpload = await started();

      await expect(
        tusUpload.options.onAfterResponse!(
          fakeRequest("HEAD"),
          fakeResponse(status),
        ),
      ).rejects.toThrow(`HTTP ${status}`);
    },
  );

  it("refreshes on a 401 to the offset request and fails it, so it is tried again with the new token", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();
    const { onAfterResponse, onBeforeRequest } = tusUpload.options;

    await expect(
      onAfterResponse!(fakeRequest("HEAD"), fakeResponse(401)),
    ).rejects.toThrow("HTTP 401");

    expect(onRefresh).toHaveBeenCalledTimes(1);
    const retried = fakeRequest("HEAD");
    await onBeforeRequest!(retried);
    expect(retried.headers.Authorization).toBe("Bearer fresh-token");
  });

  it("lets a 401 to the offset request through when the refresh fails", async () => {
    onRefresh.mockResolvedValue(false);
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    await expect(
      tusUpload.options.onAfterResponse!(
        fakeRequest("HEAD"),
        fakeResponse(401),
      ),
    ).resolves.toBeUndefined();
  });

  it.each([404, 410, 423])(
    "lets an offset request answered %s through to tus-js-client",
    async (status) => {
      void uploadAttachment("note-1", file);
      const tusUpload = await started();

      await expect(
        tusUpload.options.onAfterResponse!(
          fakeRequest("HEAD"),
          fakeResponse(status),
        ),
      ).resolves.toBeUndefined();
    },
  );

  it("lets a 5xx to a request that sends bytes through, for the retry rule to judge", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    await expect(
      tusUpload.options.onAfterResponse!(
        fakeRequest("PATCH"),
        fakeResponse(502),
      ),
    ).resolves.toBeUndefined();
  });

  it("does not refresh on responses other than 401", async () => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    await tusUpload.options.onAfterResponse!(
      fakeRequest("PATCH"),
      fakeResponse(204),
    );

    expect(onRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ["a network failure on PATCH", "PATCH", null, true],
    ["a network failure on POST", "POST", null, true],
    ["a failed offset request", "HEAD", null, true],
    ["a 500 on POST", "POST", 500, true],
    ["a 503 on PATCH", "PATCH", 503, true],
    ["a 409 offset conflict on PATCH", "PATCH", 409, true],
    ["a 423 on HEAD", "HEAD", 423, true],
    ["a 409 'note is full' on POST", "POST", 409, false],
    ["a 423 on POST", "POST", 423, false],
    ["a 400 on POST", "POST", 400, false],
    ["a 413 on POST", "POST", 413, false],
    ["a 415 on POST", "POST", 415, false],
    ["a 404 on PATCH", "PATCH", 404, false],
    ["a 413 on PATCH", "PATCH", 413, false],
  ])("on %s (%s, %s) retry is %s", async (_label, method, status, expected) => {
    void uploadAttachment("note-1", file);
    const tusUpload = await started();

    const response = status === null ? null : fakeResponse(status);
    const error = tusError(fakeRequest(method), response);

    expect(tusUpload.options.onShouldRetry!(error, 0, tusUpload.options)).toBe(
      expected,
    );
  });

  it("rejects with the server's status and detail", async () => {
    const upload = uploadAttachment("note-1", file);
    const tusUpload = await started();

    tusUpload.options.onError!(
      tusError(
        fakeRequest("POST"),
        fakeResponse(
          415,
          JSON.stringify({ detail: "File type not allowed", status_code: 415 }),
        ),
      ),
    );

    await expect(upload).rejects.toBeInstanceOf(ApiError);
    await expect(upload).rejects.toMatchObject({
      status: 415,
      detail: "File type not allowed",
    });
  });

  it.each([
    ["a non-JSON body", "<html>Bad gateway</html>"],
    ["an empty body", ""],
    ["a JSON body without detail", JSON.stringify({ error: "x" })],
  ])("falls back to a readable detail for %s", async (_label, body) => {
    const upload = uploadAttachment("note-1", file);
    const tusUpload = await started();

    tusUpload.options.onError!(
      tusError(fakeRequest("PATCH"), fakeResponse(502, body)),
    );

    await expect(upload).rejects.toMatchObject({
      status: 502,
      detail: "The upload failed (HTTP 502).",
    });
  });

  it("rejects with status 0 and no internal details when no response arrived", async () => {
    const upload = uploadAttachment("note-1", file);
    const tusUpload = await started();

    tusUpload.options.onError!(tusError(fakeRequest("PATCH"), null));

    const failure = await upload.catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({
      status: 0,
      detail:
        "The upload could not reach the server. Choose the file again to continue it.",
    });
    expect((failure as ApiError).detail).not.toContain("secret");
  });

  it("rejects with status 0 for a plain error", async () => {
    const upload = uploadAttachment("note-1", file);
    const tusUpload = await started();

    tusUpload.options.onError!(new Error("tus: cannot read file"));

    await expect(upload).rejects.toMatchObject({
      status: 0,
      detail:
        "The upload could not reach the server. Choose the file again to continue it.",
    });
  });
});
