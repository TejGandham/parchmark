import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";

import type { AttachmentDTO } from "@/services/attachments";
import { ApiError } from "@/services/http";

import { useAttachments } from "./useAttachments";

const api = vi.hoisted(() => ({
  getAttachmentLimits: vi.fn(),
  listAttachments: vi.fn(),
  uploadAttachment: vi.fn(),
  downloadAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
}));

vi.mock("@/services/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/attachments")>()),
  ...api,
}));

const MB = 1024 * 1024;

/** Limits the mocked server reports unless a test says otherwise. */
const LIMITS = { maxFileBytes: 4 * MB, maxFilesPerNote: 5 };

function dto(id: number, filename: string, noteId = "n1"): AttachmentDTO {
  return {
    id,
    noteId,
    filename,
    contentType: "application/octet-stream",
    size: 100,
    createdAt: "2026-12-01T10:00:00Z",
  };
}

function file(name: string, size = 10): File {
  const created = new File(["x"], name);
  Object.defineProperty(created, "size", { value: size });
  return created;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let scope: EffectScope;

/** Report progress through the callback of upload call `index`. */
function reportProgress(index: number, sent: number, total: number): void {
  const report = api.uploadAttachment.mock.calls[index][2] as (
    sent: number,
    total: number,
  ) => void;
  report(sent, total);
}

/** Report a retry through the callback of upload call `index`. */
function reportRetrying(index: number, retrying: boolean): void {
  const report = api.uploadAttachment.mock.calls[index][4] as (
    retrying: boolean,
  ) => void;
  report(retrying);
}

function setup(initial: string | null = "n1") {
  const noteId = ref<string | null>(initial);
  scope = effectScope();
  const state = scope.run(() => useAttachments(noteId))!;
  return { noteId, ...state };
}

beforeEach(() => {
  api.getAttachmentLimits.mockReset().mockResolvedValue(LIMITS);
  api.listAttachments.mockReset().mockResolvedValue([]);
  api.uploadAttachment.mockReset();
  api.downloadAttachment.mockReset();
  api.deleteAttachment.mockReset();
});

afterEach(() => {
  scope?.stop();
  vi.restoreAllMocks();
});

describe("useAttachments limits", () => {
  it("reads the server limits once, not on every note change", async () => {
    const { noteId, limits } = setup();
    expect(limits.value).toBeNull();
    await flushPromises();

    expect(limits.value).toEqual(LIMITS);
    noteId.value = "n2";
    await flushPromises();
    noteId.value = null;
    await flushPromises();

    expect(api.getAttachmentLimits).toHaveBeenCalledTimes(1);
    expect(limits.value).toEqual(LIMITS);
  });

  it("leaves the limits unset and shows no error when they cannot be read", async () => {
    api.getAttachmentLimits.mockRejectedValue(new ApiError(500, "boom"));
    const { limits, error } = setup();
    await flushPromises();

    expect(limits.value).toBeNull();
    expect(error.value).toBeNull();
  });

  it("is at the limit once the note holds the server's maximum", async () => {
    api.listAttachments.mockResolvedValue(
      Array.from({ length: 5 }, (_, index) => dto(index + 1, `f${index}.pdf`)),
    );
    const { atLimit } = setup();
    await flushPromises();

    expect(atLimit.value).toBe(true);
  });

  it("is never at the limit while the limits are unknown", async () => {
    api.getAttachmentLimits.mockRejectedValue(new Error("offline"));
    api.listAttachments.mockResolvedValue(
      Array.from({ length: 50 }, (_, index) => dto(index + 1, `f${index}.pdf`)),
    );
    const { atLimit } = setup();
    await flushPromises();

    expect(atLimit.value).toBe(false);
  });

  it("skips no file for size or count while the limits are unknown", async () => {
    api.getAttachmentLimits.mockRejectedValue(new Error("offline"));
    api.listAttachments.mockResolvedValue(
      Array.from({ length: 50 }, (_, index) => dto(index + 1, `f${index}.pdf`)),
    );
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("huge.pdf", 500 * MB)]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(error.value).toBeNull();
  });

  it("shows the server's detail for a count it rejects while the limits are unknown", async () => {
    api.getAttachmentLimits.mockRejectedValue(new Error("offline"));
    api.uploadAttachment.mockRejectedValue(
      new ApiError(409, "Note has the maximum of 7 attachments"),
    );
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("a.pdf")]);

    expect(error.value).toBe('"a.pdf": Note has the maximum of 7 attachments');
  });
});

describe("useAttachments loading", () => {
  it("loads the active note's attachments", async () => {
    api.listAttachments.mockResolvedValue([dto(1, "a.pdf")]);
    const { attachments, loading } = setup();

    expect(loading.value).toBe(true);
    await flushPromises();

    expect(api.listAttachments).toHaveBeenCalledWith("n1");
    expect(attachments.value).toEqual([dto(1, "a.pdf")]);
    expect(loading.value).toBe(false);
  });

  it("does not call the API without a note id", async () => {
    const { attachments, loading } = setup(null);
    await flushPromises();

    expect(api.listAttachments).not.toHaveBeenCalled();
    expect(attachments.value).toEqual([]);
    expect(loading.value).toBe(false);
  });

  it("clears the old list at once and reloads when the note changes", async () => {
    api.listAttachments.mockResolvedValueOnce([dto(1, "a.pdf")]);
    const { noteId, attachments } = setup();
    await flushPromises();

    const next = deferred<AttachmentDTO[]>();
    api.listAttachments.mockReturnValueOnce(next.promise);
    noteId.value = "n2";
    await nextTick();

    expect(attachments.value).toEqual([]);
    next.resolve([dto(2, "b.pdf", "n2")]);
    await flushPromises();
    expect(api.listAttachments).toHaveBeenLastCalledWith("n2");
    expect(attachments.value).toEqual([dto(2, "b.pdf", "n2")]);
  });

  it("discards a list response for a note that is no longer active", async () => {
    const first = deferred<AttachmentDTO[]>();
    api.listAttachments
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([dto(2, "b.pdf", "n2")]);
    const { noteId, attachments, loading } = setup();

    noteId.value = "n2";
    await flushPromises();
    first.resolve([dto(1, "stale.pdf")]);
    await flushPromises();

    expect(attachments.value).toEqual([dto(2, "b.pdf", "n2")]);
    expect(loading.value).toBe(false);
  });

  it("discards a list failure for a note that is no longer active", async () => {
    const first = deferred<AttachmentDTO[]>();
    api.listAttachments
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([]);
    const { noteId, error } = setup();

    noteId.value = "n2";
    await flushPromises();
    first.reject(new ApiError(500, "boom"));
    await flushPromises();

    expect(error.value).toBeNull();
  });

  it("shows the server detail when loading fails", async () => {
    api.listAttachments.mockRejectedValue(new ApiError(404, "Note not found"));
    const { error, loading } = setup();
    await flushPromises();

    expect(error.value).toBe("Note not found");
    expect(loading.value).toBe(false);
  });
});

describe("useAttachments upload", () => {
  it("uploads valid files one at a time in order and reloads the list after each", async () => {
    api.listAttachments
      .mockResolvedValueOnce([dto(1, "a.pdf")])
      .mockResolvedValueOnce([dto(1, "a.pdf"), dto(2, "b.docx")])
      .mockResolvedValueOnce([
        dto(1, "a.pdf"),
        dto(2, "b.docx"),
        dto(3, "c.png"),
      ]);
    const first = deferred<void>();
    api.uploadAttachment
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(undefined);
    const { attachments, uploading, upload, error } = setup();
    await flushPromises();

    const pending = upload([file("b.docx"), file("c.png")]);
    await nextTick();
    expect(uploading.value).toBe(true);
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(api.uploadAttachment.mock.calls[0][1].name).toBe("b.docx");
    expect(api.listAttachments).toHaveBeenCalledTimes(1);

    first.resolve();
    await pending;

    expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
    expect(api.uploadAttachment.mock.calls[1]).toEqual([
      "n1",
      expect.objectContaining({ name: "c.png" }),
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
    ]);
    expect(api.listAttachments).toHaveBeenCalledTimes(3);
    expect(api.listAttachments).toHaveBeenLastCalledWith("n1");
    expect(attachments.value.map((item) => item.id)).toEqual([1, 2, 3]);
    expect(uploading.value).toBe(false);
    expect(error.value).toBeNull();
  });

  it("does not show the list as loading while it reloads after an upload", async () => {
    const reload = deferred<AttachmentDTO[]>();
    api.listAttachments
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(reload.promise);
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, loading, attachments } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf")]);
    await flushPromises();
    expect(api.listAttachments).toHaveBeenCalledTimes(2);
    expect(loading.value).toBe(false);

    reload.resolve([dto(1, "a.pdf")]);
    await pending;
    expect(attachments.value).toEqual([dto(1, "a.pdf")]);
  });

  it("shows the file in flight with its bytes sent", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    api.uploadAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { upload, progress } = setup();
    await flushPromises();
    expect(progress.value).toBeNull();

    const pending = upload([file("big.pdf", 400), file("next.pdf", 50)]);
    await nextTick();
    expect(progress.value).toEqual({
      name: "big.pdf",
      sentBytes: 0,
      totalBytes: 400,
    });

    const report = api.uploadAttachment.mock.calls[0][2] as (
      sent: number,
      total: number,
    ) => void;
    report(100, 400);
    expect(progress.value).toEqual({
      name: "big.pdf",
      sentBytes: 100,
      totalBytes: 400,
    });

    first.resolve();
    await vi.waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(2),
    );
    expect(progress.value).toEqual({
      name: "next.pdf",
      sentBytes: 0,
      totalBytes: 50,
    });

    second.resolve();
    await pending;
    expect(progress.value).toBeNull();
  });

  it("clears the progress when the batch ends in a failure", async () => {
    api.uploadAttachment.mockRejectedValue(new ApiError(503, "Unavailable"));
    const { upload, progress } = setup();
    await flushPromises();

    await upload([file("a.pdf")]);

    expect(progress.value).toBeNull();
  });

  it("shows no progress for another note and the batch's progress again on return", async () => {
    const first = deferred<void>();
    api.uploadAttachment.mockReturnValueOnce(first.promise);
    const { noteId, upload, progress, uploading } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf", 400)]);
    await nextTick();
    expect(progress.value).not.toBeNull();

    noteId.value = "n2";
    await flushPromises();
    expect(progress.value).toBeNull();
    expect(uploading.value).toBe(false);

    reportProgress(0, 200, 400);
    expect(progress.value).toBeNull();

    noteId.value = "n1";
    await flushPromises();
    expect(uploading.value).toBe(true);
    expect(progress.value).toEqual({
      name: "a.pdf",
      sentBytes: 200,
      totalBytes: 400,
    });

    first.resolve();
    await pending;
    expect(progress.value).toBeNull();
    expect(uploading.value).toBe(false);
  });

  it("shows the retry of the file in flight until the upload moves forward, and clears it for the next file", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    api.uploadAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { upload, retrying } = setup();
    await flushPromises();
    expect(retrying.value).toBe(false);

    const pending = upload([file("a.pdf", 400), file("b.pdf", 50)]);
    await nextTick();
    expect(retrying.value).toBe(false);

    reportRetrying(0, true);
    expect(retrying.value).toBe(true);
    reportRetrying(0, false);
    expect(retrying.value).toBe(false);

    reportRetrying(0, true);
    first.resolve();
    await vi.waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(2),
    );
    expect(retrying.value).toBe(false);

    reportRetrying(1, true);
    second.reject(new ApiError(503, "Unavailable"));
    await pending;
    expect(retrying.value).toBe(false);
  });

  it("shows the retry only on the note that owns the upload, and again on return", async () => {
    const first = deferred<void>();
    api.uploadAttachment.mockReturnValueOnce(first.promise);
    const { noteId, upload, retrying } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf", 400)]);
    await nextTick();
    reportRetrying(0, true);
    expect(retrying.value).toBe(true);

    noteId.value = "n2";
    await flushPromises();
    expect(retrying.value).toBe(false);

    noteId.value = "n1";
    await flushPromises();
    expect(retrying.value).toBe(true);

    first.resolve();
    await pending;
    expect(retrying.value).toBe(false);
  });

  it("clears the retry when the batch is aborted by disposing the scope, and ignores later reports", async () => {
    api.uploadAttachment.mockImplementation(
      (_id: string, _file: File, _progress: unknown, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const { upload, retrying } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf")]);
    await nextTick();
    reportRetrying(0, true);
    expect(retrying.value).toBe(true);

    scope.stop();
    expect(retrying.value).toBe(false);
    await pending;
    expect(retrying.value).toBe(false);

    reportRetrying(0, true);
    expect(retrying.value).toBe(false);
  });

  it("shows a failed reload and goes on with the batch", async () => {
    api.listAttachments
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new ApiError(500, "List unavailable"))
      .mockResolvedValueOnce([dto(1, "a.pdf"), dto(2, "b.pdf")]);
    const second = deferred<void>();
    api.uploadAttachment
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(second.promise);
    const { upload, error, uploading, attachments } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf"), file("b.pdf")]);
    await vi.waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(2),
    );
    expect(error.value).toBe("List unavailable");
    expect(uploading.value).toBe(true);

    second.resolve();
    await pending;

    expect(attachments.value.map((item) => item.filename)).toEqual([
      "a.pdf",
      "b.pdf",
    ]);
    expect(uploading.value).toBe(false);
  });

  it("shows the batch's own messages over a failed reload when it ends", async () => {
    api.listAttachments
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new ApiError(500, "List unavailable"));
    api.uploadAttachment
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ApiError(413, "Too large"));
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("a.pdf"), file("b.pdf")]);

    expect(error.value).toBe('"b.pdf": Too large');
  });

  it("skips a file with a disallowed type and uploads the rest", async () => {
    api.listAttachments
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([dto(2, "notes.TXT")]);
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, error, attachments } = setup();
    await flushPromises();

    await upload([file("run.exe"), file("noextension"), file("notes.TXT")]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(api.uploadAttachment.mock.calls[0][1].name).toBe("notes.TXT");
    expect(attachments.value).toHaveLength(1);
    expect(error.value).toBe(
      '"run.exe" is not an allowed file type. "noextension" is not an allowed file type.',
    );
  });

  it("skips a file larger than the server's limit, naming it in whole megabytes", async () => {
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("big.pdf", 4 * MB + 1)]);

    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(error.value).toBe('"big.pdf" is larger than 4 MB.');
  });

  it("names a fractional size limit with one decimal", async () => {
    api.getAttachmentLimits.mockResolvedValue({
      maxFileBytes: 1.5 * MB,
      maxFilesPerNote: 5,
    });
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("big.pdf", 2 * MB)]);

    expect(error.value).toBe('"big.pdf" is larger than 1.5 MB.');
  });

  it("accepts a file of exactly the size limit", async () => {
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("edge.pdf", 4 * MB)]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(error.value).toBeNull();
  });

  it("skips an empty file", async () => {
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("blank.pdf", 0), file("ok.pdf")]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(api.uploadAttachment.mock.calls[0][1].name).toBe("ok.pdf");
    expect(error.value).toBe('"blank.pdf" is empty.');
  });

  it("counts existing attachments and the batch toward the server's per-note limit", async () => {
    const existing = Array.from({ length: 4 }, (_, index) =>
      dto(index + 1, `f${index}.pdf`),
    );
    api.listAttachments
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce([...existing, dto(5, "last.pdf")]);
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, error, attachments } = setup();
    await flushPromises();

    await upload([file("last.pdf"), file("over1.pdf"), file("over2.pdf")]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(attachments.value).toHaveLength(5);
    expect(error.value).toBe(
      "This note already has the maximum of 5 attachments.",
    );
  });

  it.each([400, 413, 415])(
    "names a file the server rejects with %i and uploads the rest",
    async (status) => {
      api.listAttachments
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([dto(2, "ok.pdf")]);
      api.uploadAttachment
        .mockRejectedValueOnce(new ApiError(status, "Rejected"))
        .mockResolvedValueOnce(undefined);
      const { upload, error, attachments, uploading } = setup();
      await flushPromises();

      await upload([file("bad.exe"), file("fails.pdf"), file("ok.pdf")]);

      expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
      expect(attachments.value.map((item) => item.filename)).toEqual([
        "ok.pdf",
      ]);
      expect(uploading.value).toBe(false);
      expect(error.value).toBe(
        '"bad.exe" is not an allowed file type. "fails.pdf": Rejected',
      );
    },
  );

  it.each([
    ["a 409", new ApiError(409, "Note is full")],
    ["a 401", new ApiError(401, "Not authenticated")],
    ["a 5xx", new ApiError(503, "Unavailable")],
    ["a network failure", new ApiError(0, "Failed to fetch")],
  ])(
    "stops the remaining uploads on %s and shows its detail",
    async (_label, failure) => {
      api.listAttachments
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([dto(2, "ok.pdf")]);
      api.uploadAttachment
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(failure);
      const { upload, error, attachments, uploading } = setup();
      await flushPromises();

      await upload([
        file("bad.exe"),
        file("ok.pdf"),
        file("fails.pdf"),
        file("never.pdf"),
      ]);

      expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
      expect(attachments.value.map((item) => item.filename)).toEqual([
        "ok.pdf",
      ]);
      expect(uploading.value).toBe(false);
      expect(error.value).toBe(
        `"bad.exe" is not an allowed file type. "fails.pdf": ${failure.detail} Not uploaded: "never.pdf".`,
      );
    },
  );

  it("names the file a batch ended on and every file it did not try", async () => {
    api.uploadAttachment.mockRejectedValueOnce(
      new ApiError(0, "Could not reach the server."),
    );
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("big.zip"), file("c.pdf"), file("d.pdf")]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(error.value).toBe(
      '"big.zip": Could not reach the server. Not uploaded: "c.pdf", "d.pdf".',
    );
  });

  it("turns a non-API failure into a message", async () => {
    api.uploadAttachment.mockRejectedValueOnce(new Error("offline"));
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("a.pdf")]);

    expect(error.value).toBe('"a.pdf": Error: offline');
  });

  it("goes on with a batch while another note is shown, and reloads the list only for the shown note", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    api.uploadAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { noteId, upload, attachments, uploading } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf"), file("b.pdf")]);
    await nextTick();
    noteId.value = "n2";
    await flushPromises();
    expect(uploading.value).toBe(false);

    first.resolve();
    await vi.waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(2),
    );
    expect(api.uploadAttachment.mock.calls[1][0]).toBe("n1");
    expect(api.uploadAttachment.mock.calls[1][1].name).toBe("b.pdf");

    second.resolve();
    await pending;
    expect(api.listAttachments.mock.calls).toEqual([["n1"], ["n2"]]);
    expect(attachments.value).toEqual([]);

    api.listAttachments.mockResolvedValueOnce([
      dto(1, "a.pdf"),
      dto(2, "b.pdf"),
    ]);
    noteId.value = "n1";
    await flushPromises();
    expect(attachments.value.map((item) => item.filename)).toEqual([
      "a.pdf",
      "b.pdf",
    ]);
  });

  it("reloads the list after a stored file when its note is shown again mid-batch", async () => {
    const first = deferred<void>();
    api.uploadAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(deferred<void>().promise);
    const { noteId, upload, attachments } = setup();
    await flushPromises();

    void upload([file("a.pdf"), file("b.pdf")]);
    await nextTick();
    noteId.value = "n2";
    await flushPromises();
    noteId.value = "n1";
    await flushPromises();

    api.listAttachments.mockResolvedValueOnce([dto(1, "a.pdf")]);
    first.resolve();
    await vi.waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(2),
    );
    await flushPromises();

    expect(api.listAttachments.mock.calls).toEqual([
      ["n1"],
      ["n2"],
      ["n1"],
      ["n1"],
    ]);
    expect(attachments.value).toEqual([dto(1, "a.pdf")]);
  });

  it("does nothing when the shown note already has a running batch", async () => {
    api.uploadAttachment.mockReturnValueOnce(deferred<void>().promise);
    const { upload, error } = setup();
    await flushPromises();

    void upload([file("a.pdf"), file("bad.exe")]);
    await nextTick();
    expect(error.value).toBeNull();

    await upload([file("b.pdf"), file("other.exe")]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(error.value).toBeNull();
  });

  it("lets another note start its own batch while one runs", async () => {
    api.uploadAttachment
      .mockReturnValueOnce(deferred<void>().promise)
      .mockReturnValueOnce(deferred<void>().promise);
    const { noteId, upload, uploading } = setup();
    await flushPromises();

    void upload([file("a.pdf")]);
    noteId.value = "n2";
    await flushPromises();
    void upload([file("b.pdf")]);
    await nextTick();

    expect(uploading.value).toBe(true);
    expect(api.uploadAttachment.mock.calls.map((call) => call[0])).toEqual([
      "n1",
      "n2",
    ]);
  });

  it("keeps the messages of a batch that ended on a hidden note and shows them once when it is shown", async () => {
    const first = deferred<void>();
    api.uploadAttachment.mockReturnValueOnce(first.promise);
    const { noteId, upload, error } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf"), file("b.pdf"), file("run.exe")]);
    await nextTick();
    noteId.value = "n2";
    await flushPromises();
    first.reject(new ApiError(503, "Unavailable"));
    await pending;
    expect(error.value).toBeNull();

    noteId.value = "n1";
    await flushPromises();
    expect(error.value).toBe(
      '"run.exe" is not an allowed file type. "a.pdf": Unavailable Not uploaded: "b.pdf".',
    );

    noteId.value = "n2";
    await flushPromises();
    noteId.value = "n1";
    await flushPromises();
    expect(error.value).toBeNull();
  });

  it("aborts a running batch when the scope is disposed and writes no state afterwards", async () => {
    const signals: AbortSignal[] = [];
    api.uploadAttachment.mockImplementation(
      (_id: string, _file: File, _progress: unknown, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      },
    );
    const { noteId, upload, error, uploading, progress } = setup();
    await flushPromises();

    const shown = upload([file("a.pdf"), file("b.pdf")]);
    noteId.value = "n2";
    await flushPromises();
    const hidden = upload([file("c.pdf")]);
    await nextTick();
    expect(signals).toHaveLength(2);

    scope.stop();
    await Promise.all([shown, hidden]);
    await flushPromises();

    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
    expect(api.listAttachments).toHaveBeenCalledTimes(2);
    expect(error.value).toBeNull();
    expect(uploading.value).toBe(true);
    expect(progress.value).toEqual({
      name: "c.pdf",
      sentBytes: 0,
      totalBytes: 10,
    });
  });

  it("stops a batch that is disposed while the list reloads", async () => {
    const reload = deferred<AttachmentDTO[]>();
    api.listAttachments
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(reload.promise);
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, progress, attachments } = setup();
    await flushPromises();

    void upload([file("a.pdf"), file("b.pdf")]);
    await vi.waitFor(() =>
      expect(api.listAttachments).toHaveBeenCalledTimes(2),
    );
    scope.stop();
    reload.resolve([dto(1, "a.pdf")]);
    await flushPromises();

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(progress.value?.name).toBe("a.pdf");
    expect(attachments.value).toEqual([]);
  });

  it("starts nothing once the scope is disposed", async () => {
    const { upload } = setup();
    await flushPromises();
    scope.stop();

    await upload([file("a.pdf")]);

    expect(api.uploadAttachment).not.toHaveBeenCalled();
  });

  it("does nothing without a note id", async () => {
    const { upload, error } = setup(null);

    await upload([file("a.pdf")]);

    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(error.value).toBeNull();
  });

  it("clears a previous error at the start of a new action", async () => {
    api.uploadAttachment.mockResolvedValue(undefined);
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("bad.exe")]);
    expect(error.value).not.toBeNull();

    await upload([file("ok.pdf")]);
    expect(error.value).toBeNull();
  });
});

describe("useAttachments remove", () => {
  it("deletes an attachment and drops its row", async () => {
    api.listAttachments.mockResolvedValue([dto(1, "a.pdf"), dto(2, "b.pdf")]);
    const removal = deferred<{ message: string; deleted_id: string }>();
    api.deleteAttachment.mockReturnValue(removal.promise);
    const { remove, attachments, removingIds } = setup();
    await flushPromises();

    const pending = remove(1);
    expect([...removingIds.value]).toEqual([1]);
    removal.resolve({ message: "deleted", deleted_id: "1" });
    await pending;

    expect(api.deleteAttachment).toHaveBeenCalledWith("n1", 1);
    expect(attachments.value.map((item) => item.id)).toEqual([2]);
    expect(removingIds.value.size).toBe(0);
  });

  it("tracks overlapping removals separately", async () => {
    api.listAttachments.mockResolvedValue([
      dto(1, "a.pdf"),
      dto(2, "b.pdf"),
      dto(3, "c.pdf"),
    ]);
    const first = deferred<{ message: string; deleted_id: string }>();
    const second = deferred<{ message: string; deleted_id: string }>();
    api.deleteAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { remove, attachments, removingIds } = setup();
    await flushPromises();

    const pendingFirst = remove(1);
    const pendingSecond = remove(2);
    expect([...removingIds.value].sort()).toEqual([1, 2]);

    first.resolve({ message: "deleted", deleted_id: "1" });
    await pendingFirst;
    expect([...removingIds.value]).toEqual([2]);

    second.resolve({ message: "deleted", deleted_id: "2" });
    await pendingSecond;
    expect(removingIds.value.size).toBe(0);
    expect(attachments.value.map((item) => item.id)).toEqual([3]);
  });

  it("keeps the row and shows the detail when delete fails", async () => {
    api.listAttachments.mockResolvedValue([dto(1, "a.pdf")]);
    api.deleteAttachment.mockRejectedValue(new ApiError(404, "Not found"));
    const { remove, attachments, error, removingIds } = setup();
    await flushPromises();

    await remove(1);

    expect(attachments.value).toHaveLength(1);
    expect(error.value).toBe("Not found");
    expect(removingIds.value.size).toBe(0);
  });

  it("ignores a delete result for a note that is no longer active", async () => {
    api.listAttachments
      .mockResolvedValueOnce([dto(1, "a.pdf")])
      .mockResolvedValueOnce([dto(1, "same-id.pdf", "n2")]);
    const removal = deferred<{ message: string; deleted_id: string }>();
    api.deleteAttachment.mockReturnValue(removal.promise);
    const { noteId, remove, attachments } = setup();
    await flushPromises();

    const pending = remove(1);
    noteId.value = "n2";
    await flushPromises();
    removal.resolve({ message: "deleted", deleted_id: "1" });
    await pending;

    expect(attachments.value).toEqual([dto(1, "same-id.pdf", "n2")]);
  });

  it("does nothing without a note id", async () => {
    const { remove } = setup(null);
    await remove(1);
    expect(api.deleteAttachment).not.toHaveBeenCalled();
  });
});

describe("useAttachments download", () => {
  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;
  let clicked: HTMLAnchorElement[];

  beforeEach(() => {
    createObjectURL = vi.fn().mockReturnValue("blob:attachment");
    revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    clicked = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this);
    });
  });

  it("fetches the blob and saves it under the attachment's filename", async () => {
    const blob = new Blob(["bytes"]);
    api.downloadAttachment.mockResolvedValue(blob);
    const { download, downloadingIds } = setup();
    await flushPromises();

    const pending = download(dto(4, "Résumé final.pdf"));
    expect([...downloadingIds.value]).toEqual([4]);
    await pending;

    expect(api.downloadAttachment).toHaveBeenCalledWith("n1", 4);
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clicked).toHaveLength(1);
    expect(clicked[0].download).toBe("Résumé final.pdf");
    expect(clicked[0].getAttribute("href")).toBe("blob:attachment");
    expect(clicked[0].isConnected).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:attachment");
    expect(downloadingIds.value.size).toBe(0);
  });

  it("tracks overlapping downloads separately", async () => {
    const first = deferred<Blob>();
    const second = deferred<Blob>();
    api.downloadAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { download, downloadingIds } = setup();
    await flushPromises();

    const pendingFirst = download(dto(4, "a.pdf"));
    const pendingSecond = download(dto(5, "b.pdf"));
    expect([...downloadingIds.value].sort()).toEqual([4, 5]);

    first.resolve(new Blob(["a"]));
    await pendingFirst;
    expect([...downloadingIds.value]).toEqual([5]);

    second.resolve(new Blob(["b"]));
    await pendingSecond;
    expect(downloadingIds.value.size).toBe(0);
    expect(clicked.map((anchor) => anchor.download)).toEqual([
      "a.pdf",
      "b.pdf",
    ]);
  });

  it("shows the detail when the download fails", async () => {
    api.downloadAttachment.mockRejectedValue(new ApiError(404, "Not found"));
    const { download, error, downloadingIds } = setup();
    await flushPromises();

    await download(dto(4, "a.pdf"));

    expect(error.value).toBe("Not found");
    expect(clicked).toHaveLength(0);
    expect(downloadingIds.value.size).toBe(0);
  });

  it("does nothing without a note id", async () => {
    const { download } = setup(null);
    await download(dto(4, "a.pdf"));
    expect(api.downloadAttachment).not.toHaveBeenCalled();
  });
});
