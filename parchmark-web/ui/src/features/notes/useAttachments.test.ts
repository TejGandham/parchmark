import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";

import type { AttachmentDTO } from "@/services/attachments";
import { ApiError } from "@/services/http";

import { useAttachments } from "./useAttachments";

const api = vi.hoisted(() => ({
  listAttachments: vi.fn(),
  uploadAttachment: vi.fn(),
  downloadAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
}));

vi.mock("@/services/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/attachments")>()),
  ...api,
}));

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

function setup(initial: string | null = "n1") {
  const noteId = ref<string | null>(initial);
  scope = effectScope();
  const state = scope.run(() => useAttachments(noteId))!;
  return { noteId, ...state };
}

beforeEach(() => {
  api.listAttachments.mockReset().mockResolvedValue([]);
  api.uploadAttachment.mockReset();
  api.downloadAttachment.mockReset();
  api.deleteAttachment.mockReset();
});

afterEach(() => {
  scope?.stop();
  vi.restoreAllMocks();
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
  it("uploads valid files one at a time in order and appends each result", async () => {
    api.listAttachments.mockResolvedValue([dto(1, "a.pdf")]);
    const first = deferred<AttachmentDTO>();
    api.uploadAttachment
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(dto(3, "c.png"));
    const { attachments, uploading, upload, error } = setup();
    await flushPromises();

    const pending = upload([file("b.docx"), file("c.png")]);
    await nextTick();
    expect(uploading.value).toBe(true);
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(api.uploadAttachment.mock.calls[0][1].name).toBe("b.docx");

    first.resolve(dto(2, "b.docx"));
    await pending;

    expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
    expect(api.uploadAttachment.mock.calls[1]).toEqual([
      "n1",
      expect.objectContaining({ name: "c.png" }),
    ]);
    expect(attachments.value.map((item) => item.id)).toEqual([1, 2, 3]);
    expect(uploading.value).toBe(false);
    expect(error.value).toBeNull();
  });

  it("skips a file with a disallowed type and uploads the rest", async () => {
    api.uploadAttachment.mockResolvedValue(dto(2, "notes.TXT"));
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

  it("skips a file larger than 10 MB", async () => {
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("big.pdf", 10 * 1024 * 1024 + 1)]);

    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(error.value).toBe('"big.pdf" is larger than 10 MB.');
  });

  it("accepts a file of exactly 10 MB", async () => {
    api.uploadAttachment.mockResolvedValue(dto(2, "edge.pdf"));
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("edge.pdf", 10 * 1024 * 1024)]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(error.value).toBeNull();
  });

  it("counts existing attachments and the batch toward the 20-file limit", async () => {
    api.listAttachments.mockResolvedValue(
      Array.from({ length: 19 }, (_, index) => dto(index + 1, `f${index}.pdf`)),
    );
    api.uploadAttachment.mockResolvedValue(dto(20, "last.pdf"));
    const { upload, error, attachments } = setup();
    await flushPromises();

    await upload([file("last.pdf"), file("over1.pdf"), file("over2.pdf")]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(attachments.value).toHaveLength(20);
    expect(error.value).toBe(
      "This note already has the maximum of 20 attachments.",
    );
  });

  it("stops the remaining uploads on a server error and shows its detail", async () => {
    api.uploadAttachment
      .mockResolvedValueOnce(dto(2, "ok.pdf"))
      .mockRejectedValueOnce(new ApiError(413, "File is larger than 10 MB"));
    const { upload, error, attachments, uploading } = setup();
    await flushPromises();

    await upload([
      file("bad.exe"),
      file("ok.pdf"),
      file("fails.pdf"),
      file("never.pdf"),
    ]);

    expect(api.uploadAttachment).toHaveBeenCalledTimes(2);
    expect(attachments.value.map((item) => item.filename)).toEqual(["ok.pdf"]);
    expect(uploading.value).toBe(false);
    expect(error.value).toBe(
      '"bad.exe" is not an allowed file type. File is larger than 10 MB',
    );
  });

  it("turns a non-API failure into a message", async () => {
    api.uploadAttachment.mockRejectedValueOnce(new Error("offline"));
    const { upload, error } = setup();
    await flushPromises();

    await upload([file("a.pdf")]);

    expect(error.value).toBe("Error: offline");
  });

  it("stops a batch and discards its results when the note changes mid-upload", async () => {
    const first = deferred<AttachmentDTO>();
    api.uploadAttachment.mockReturnValueOnce(first.promise);
    const { noteId, upload, attachments, uploading } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf"), file("b.pdf")]);
    await nextTick();
    noteId.value = "n2";
    await flushPromises();
    expect(uploading.value).toBe(false);

    first.resolve(dto(1, "a.pdf"));
    await pending;

    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(attachments.value).toEqual([]);
    expect(uploading.value).toBe(false);
  });

  it("discards a server error from a note that is no longer active", async () => {
    const first = deferred<AttachmentDTO>();
    api.uploadAttachment.mockReturnValueOnce(first.promise);
    const { noteId, upload, error } = setup();
    await flushPromises();

    const pending = upload([file("a.pdf")]);
    noteId.value = "n2";
    await flushPromises();
    first.reject(new ApiError(500, "boom"));
    await pending;

    expect(error.value).toBeNull();
  });

  it("does nothing without a note id", async () => {
    const { upload, error } = setup(null);

    await upload([file("a.pdf")]);

    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(error.value).toBeNull();
  });

  it("clears a previous error at the start of a new action", async () => {
    api.uploadAttachment.mockResolvedValue(dto(2, "ok.pdf"));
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
    const { remove, attachments, removingId } = setup();
    await flushPromises();

    const pending = remove(1);
    expect(removingId.value).toBe(1);
    removal.resolve({ message: "deleted", deleted_id: "1" });
    await pending;

    expect(api.deleteAttachment).toHaveBeenCalledWith("n1", 1);
    expect(attachments.value.map((item) => item.id)).toEqual([2]);
    expect(removingId.value).toBeNull();
  });

  it("keeps the row and shows the detail when delete fails", async () => {
    api.listAttachments.mockResolvedValue([dto(1, "a.pdf")]);
    api.deleteAttachment.mockRejectedValue(new ApiError(404, "Not found"));
    const { remove, attachments, error, removingId } = setup();
    await flushPromises();

    await remove(1);

    expect(attachments.value).toHaveLength(1);
    expect(error.value).toBe("Not found");
    expect(removingId.value).toBeNull();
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
    const { download, downloadingId } = setup();
    await flushPromises();

    const pending = download(dto(4, "Résumé final.pdf"));
    expect(downloadingId.value).toBe(4);
    await pending;

    expect(api.downloadAttachment).toHaveBeenCalledWith("n1", 4);
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clicked).toHaveLength(1);
    expect(clicked[0].download).toBe("Résumé final.pdf");
    expect(clicked[0].getAttribute("href")).toBe("blob:attachment");
    expect(clicked[0].isConnected).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:attachment");
    expect(downloadingId.value).toBeNull();
  });

  it("shows the detail when the download fails", async () => {
    api.downloadAttachment.mockRejectedValue(new ApiError(404, "Not found"));
    const { download, error, downloadingId } = setup();
    await flushPromises();

    await download(dto(4, "a.pdf"));

    expect(error.value).toBe("Not found");
    expect(clicked).toHaveLength(0);
    expect(downloadingId.value).toBeNull();
  });

  it("does nothing without a note id", async () => {
    const { download } = setup(null);
    await download(dto(4, "a.pdf"));
    expect(api.downloadAttachment).not.toHaveBeenCalled();
  });
});
