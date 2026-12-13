import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref, type EffectScope } from "vue";

import { PaperclipIcon } from "@/design-system/icons";
import type { AttachmentDTO } from "@/services/attachments";
import { ApiError } from "@/services/http";

import NoteAttachments from "./NoteAttachments.vue";
import { useAttachments } from "./useAttachments";

enableAutoUnmount(afterEach);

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

function dto(id: number, filename: string, size = 812): AttachmentDTO {
  return {
    id,
    noteId: "n1",
    filename,
    contentType: "application/octet-stream",
    size,
    createdAt: "2026-12-01T10:00:00Z",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let scope: EffectScope | undefined;

/** Mount the panel over a real controller for note `n1` (or `noteId`). */
function mountController(editable: boolean, noteId = ref<string | null>("n1")) {
  scope = effectScope();
  const controller = scope.run(() => useAttachments(noteId))!;
  const wrapper = mount(NoteAttachments, { props: { controller, editable } });
  return { wrapper, controller, noteId };
}

async function mountPanel(editable: boolean, list: AttachmentDTO[] = []) {
  api.listAttachments.mockResolvedValue(list);
  const { wrapper } = mountController(editable);
  await flushPromises();
  return wrapper;
}

function file(name: string, size: number): File {
  const created = new File(["x"], name);
  Object.defineProperty(created, "size", { value: size });
  return created;
}

/** Report progress through the callback the last upload call received. */
function reportProgress(sentBytes: number, totalBytes: number) {
  const calls = api.uploadAttachment.mock.calls;
  const report = calls[calls.length - 1][2] as (
    sent: number,
    total: number,
  ) => void;
  report(sentBytes, totalBytes);
}

/** Report a retry through the callback the last upload call received. */
function reportRetrying(retrying: boolean) {
  const calls = api.uploadAttachment.mock.calls;
  const report = calls[calls.length - 1][4] as (retrying: boolean) => void;
  report(retrying);
}

function chooseFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, "files", {
    configurable: true,
    value: files,
  });
}

beforeEach(() => {
  api.getAttachmentLimits
    .mockReset()
    .mockResolvedValue({ maxFileBytes: 10 * MB, maxFilesPerNote: 20 });
  api.listAttachments.mockReset().mockResolvedValue([]);
  api.uploadAttachment.mockReset();
  api.downloadAttachment.mockReset();
  api.deleteAttachment.mockReset();
});

afterEach(() => {
  scope?.stop();
  scope = undefined;
  vi.restoreAllMocks();
});

describe("NoteAttachments read mode", () => {
  it("renders nothing when the note has no attachments", async () => {
    const wrapper = await mountPanel(false);

    expect(api.listAttachments).toHaveBeenCalledWith("n1");
    expect(wrapper.find("section").exists()).toBe(false);
  });

  it("renders nothing while the list is still loading", async () => {
    api.listAttachments.mockReturnValue(deferred<AttachmentDTO[]>().promise);
    const { wrapper } = mountController(false);
    await flushPromises();

    expect(wrapper.find("section").exists()).toBe(false);
  });

  it("lists each attachment with an icon, a download button and its size", async () => {
    const wrapper = await mountPanel(false, [
      dto(1, "tiny.txt", 812),
      dto(2, "photo.png", 48 * 1024),
      dto(3, "slides.pptx", Math.round(1.2 * 1024 * 1024)),
    ]);

    expect(wrapper.get("h2").text()).toBe("Attachments");
    const rows = wrapper.findAll("ul > li");
    expect(rows).toHaveLength(3);
    expect(rows[0].findComponent(PaperclipIcon).exists()).toBe(true);
    expect(rows.map((row) => row.get("button").text())).toEqual([
      "tiny.txt",
      "photo.png",
      "slides.pptx",
    ]);
    expect(
      rows.map((row) => row.get(".note-attachments__size").text()),
    ).toEqual(["812 B", "48 KB", "1.2 MB"]);
    expect(wrapper.find('button[aria-label^="Remove"]').exists()).toBe(false);
    expect(wrapper.find('input[type="file"]').exists()).toBe(false);
  });

  it("rounds kilobytes to whole numbers", async () => {
    const wrapper = await mountPanel(false, [dto(1, "a.txt", 1536)]);

    expect(wrapper.get(".note-attachments__size").text()).toBe("2 KB");
  });

  it("downloads an attachment when its name is clicked", async () => {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn().mockReturnValue("blob:x"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    api.downloadAttachment.mockResolvedValue(new Blob(["bytes"]));
    const wrapper = await mountPanel(false, [dto(1, "report.pdf")]);

    await wrapper.get("ul button").trigger("click");
    await flushPromises();

    expect(api.downloadAttachment).toHaveBeenCalledWith("n1", 1);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("shows errors in an alert", async () => {
    api.downloadAttachment.mockRejectedValue(new ApiError(404, "Not found"));
    const wrapper = await mountPanel(false, [dto(1, "report.pdf")]);

    await wrapper.get("ul button").trigger("click");
    await flushPromises();

    expect(wrapper.get('[role="alert"]').text()).toBe("Not found");
  });

  it("follows the controller when its note changes", async () => {
    api.listAttachments.mockResolvedValue([dto(1, "a.pdf")]);
    const { wrapper, noteId } = mountController(false);
    await flushPromises();
    expect(wrapper.findAll("ul > li")).toHaveLength(1);
    api.listAttachments.mockResolvedValue([]);

    noteId.value = "n2";
    await flushPromises();

    expect(api.listAttachments).toHaveBeenLastCalledWith("n2");
    expect(wrapper.find("section").exists()).toBe(false);
  });

  it("shows an upload in flight even while the note has no attachments", async () => {
    api.uploadAttachment.mockReturnValue(deferred<void>().promise);
    const { wrapper, controller } = mountController(false);
    await flushPromises();
    expect(wrapper.find("section").exists()).toBe(false);

    void controller.upload([file("scan.png", 2000)]);
    await flushPromises();
    reportProgress(1999, 2000);
    await flushPromises();

    expect(wrapper.find("section").exists()).toBe(true);
    expect(wrapper.get(".note-attachments__progress").text()).toContain(
      "scan.png",
    );
    expect(wrapper.get(".note-attachments__percent").text()).toBe("99%");
    expect(wrapper.get("progress").attributes("aria-label")).toBe(
      "Uploading scan.png",
    );
  });

  it("disables only the download buttons whose own download is running", async () => {
    const first = deferred<Blob>();
    const second = deferred<Blob>();
    api.downloadAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      () => undefined,
    );
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn().mockReturnValue("blob:x"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    const wrapper = await mountPanel(false, [
      dto(1, "a.pdf"),
      dto(2, "b.pdf"),
      dto(3, "c.pdf"),
    ]);
    const disabled = () =>
      wrapper
        .findAll(".note-attachments__name")
        .map((button) => button.attributes("disabled") !== undefined);

    await wrapper.findAll(".note-attachments__name")[0].trigger("click");
    await wrapper.findAll(".note-attachments__name")[1].trigger("click");
    expect(disabled()).toEqual([true, true, false]);

    first.resolve(new Blob(["a"]));
    await flushPromises();
    expect(disabled()).toEqual([false, true, false]);

    second.resolve(new Blob(["b"]));
    await flushPromises();
    expect(disabled()).toEqual([false, false, false]);
  });
});

describe("NoteAttachments edit mode", () => {
  it("always renders the section with the attach control and hint", async () => {
    const wrapper = await mountPanel(true);

    expect(wrapper.get("h2").text()).toBe("Attachments");
    expect(wrapper.get(".note-attachments__empty").text()).toBe(
      "No attachments yet.",
    );
    const button = wrapper.get(".note-attachments__attach");
    expect(button.text()).toBe("Attach files");
    expect(button.attributes("disabled")).toBeUndefined();
    expect(wrapper.get(".note-attachments__hint").text()).toBe(
      "Up to 10 MB each. PDF, Office, text, image and archive files.",
    );
    const input = wrapper.get('input[type="file"]');
    expect(input.attributes("multiple")).toBeDefined();
    expect(input.attributes("accept")).toBe(
      ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.txt,.md,.csv,.zip,.7z,.tar,.gz,.png,.jpg,.jpeg,.gif,.webp",
    );
    expect(input.classes()).toContain("sr-only");
    expect(input.attributes("tabindex")).toBe("-1");
  });

  it("shows no empty-state text while the list is loading", async () => {
    api.listAttachments.mockReturnValue(deferred<AttachmentDTO[]>().promise);
    const { wrapper } = mountController(true);
    await flushPromises();

    expect(wrapper.find(".note-attachments__empty").exists()).toBe(false);
    expect(
      wrapper.get(".note-attachments__attach").attributes("disabled"),
    ).toBeDefined();
  });

  it("opens the file picker from the attach button", async () => {
    const wrapper = await mountPanel(true);
    const input = wrapper.get('input[type="file"]').element as HTMLInputElement;
    const click = vi.spyOn(input, "click").mockImplementation(() => undefined);

    await wrapper.get(".note-attachments__attach").trigger("click");

    expect(click).toHaveBeenCalledTimes(1);
  });

  it("uploads chosen files and resets the input so the same file can be chosen again", async () => {
    const upload = deferred<void>();
    api.uploadAttachment.mockReturnValue(upload.promise);
    const wrapper = await mountPanel(true);
    api.listAttachments.mockResolvedValue([dto(5, "notes.md", 2048)]);
    const input = wrapper.get('input[type="file"]').element as HTMLInputElement;
    const chosen = new File(["x"], "notes.md");
    chooseFiles(input, [chosen]);
    const setValue = vi.fn();
    Object.defineProperty(input, "value", {
      configurable: true,
      get: () => "",
      set: setValue,
    });

    await wrapper.get('input[type="file"]').trigger("change");

    expect(api.uploadAttachment).toHaveBeenCalledWith(
      "n1",
      chosen,
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(setValue).toHaveBeenCalledWith("");
    const button = wrapper.get(".note-attachments__attach");
    expect(button.text()).toBe("Uploading…");
    expect(button.attributes("disabled")).toBeDefined();

    upload.resolve();
    await flushPromises();

    expect(wrapper.findAll("ul > li")).toHaveLength(1);
    expect(wrapper.get("ul > li").text()).toContain("notes.md");
    expect(wrapper.get(".note-attachments__attach").text()).toBe(
      "Attach files",
    );
  });

  it("shows the file in flight with a whole-number percent and a labelled progress bar", async () => {
    const upload = deferred<void>();
    api.uploadAttachment.mockReturnValue(upload.promise);
    const { wrapper, controller } = mountController(true);
    await flushPromises();
    expect(wrapper.find(".note-attachments__progress").exists()).toBe(false);

    void controller.upload([file("report.pdf", 3000)]);
    await flushPromises();

    const panel = wrapper.get(".note-attachments__progress");
    expect(panel.text()).toContain("report.pdf");
    expect(wrapper.get(".note-attachments__percent").text()).toBe("0%");
    const bar = wrapper.get("progress");
    expect(bar.attributes("aria-label")).toBe("Uploading report.pdf");
    expect(bar.attributes("max")).toBe("100");
    expect(bar.attributes("value")).toBe("0");

    reportProgress(1000, 3000);
    await flushPromises();
    expect(wrapper.get(".note-attachments__percent").text()).toBe("33%");
    expect(wrapper.get("progress").attributes("value")).toBe("33");

    upload.resolve();
    await flushPromises();
    expect(wrapper.find(".note-attachments__progress").exists()).toBe(false);
  });

  it("says the upload is being tried again, in a polite live region, only while a retry runs", async () => {
    const upload = deferred<void>();
    api.uploadAttachment.mockReturnValue(upload.promise);
    const { wrapper, controller } = mountController(true);
    await flushPromises();

    void controller.upload([file("report.pdf", 3000)]);
    await flushPromises();
    const status = wrapper.get(".note-attachments__progress [role='status']");
    expect(status.attributes("aria-live")).toBe("polite");
    expect(status.text()).toBe("");
    // Nothing inside, so the `:empty` rule that takes back the gap matches.
    expect(status.element.textContent).toBe("");
    expect(status.element.children).toHaveLength(0);

    reportRetrying(true);
    await flushPromises();
    expect(
      wrapper.get(".note-attachments__progress [role='status']").text(),
    ).toBe("Upload interrupted. Trying again…");
    expect(wrapper.get(".note-attachments__progress").text()).toContain(
      "report.pdf",
    );

    reportProgress(1000, 3000);
    await flushPromises();
    expect(
      wrapper.get(".note-attachments__progress [role='status']").text(),
    ).toBe("Upload interrupted. Trying again…");

    reportRetrying(false);
    await flushPromises();
    expect(
      wrapper.get(".note-attachments__progress [role='status']").text(),
    ).toBe("");
    const cleared = wrapper.get(
      ".note-attachments__progress [role='status']",
    ).element;
    expect(cleared.textContent).toBe("");
    expect(cleared.children).toHaveLength(0);
    expect(wrapper.text()).not.toContain("Trying again");

    upload.resolve();
    await flushPromises();
  });

  it("hides an upload on another note and shows it again, still blocking a second pick, on return", async () => {
    api.uploadAttachment.mockReturnValue(deferred<void>().promise);
    const { wrapper, controller, noteId } = mountController(true);
    await flushPromises();

    void controller.upload([file("big.zip", 3000)]);
    await flushPromises();
    reportProgress(1500, 3000);

    noteId.value = "n2";
    await flushPromises();
    expect(wrapper.find(".note-attachments__progress").exists()).toBe(false);
    expect(
      wrapper.get(".note-attachments__attach").attributes("disabled"),
    ).toBeUndefined();

    noteId.value = "n1";
    await flushPromises();
    expect(wrapper.get(".note-attachments__progress").text()).toContain(
      "big.zip",
    );
    expect(wrapper.get(".note-attachments__percent").text()).toBe("50%");
    const button = wrapper.get(".note-attachments__attach");
    expect(button.text()).toBe("Uploading…");
    expect(button.attributes("disabled")).toBeDefined();
  });

  it("shows 0% when the total size is reported as zero", async () => {
    api.uploadAttachment.mockReturnValue(deferred<void>().promise);
    const { wrapper, controller } = mountController(true);
    await flushPromises();

    void controller.upload([file("a.pdf", 10)]);
    await flushPromises();
    reportProgress(0, 0);
    await flushPromises();

    expect(wrapper.get(".note-attachments__percent").text()).toBe("0%");
  });

  it("ignores a change event with no files", async () => {
    const wrapper = await mountPanel(true);
    const input = wrapper.get('input[type="file"]').element as HTMLInputElement;
    chooseFiles(input, []);

    await wrapper.get('input[type="file"]').trigger("change");

    expect(api.uploadAttachment).not.toHaveBeenCalled();
  });

  it("shows client-side rejections in an alert", async () => {
    const wrapper = await mountPanel(true);
    const input = wrapper.get('input[type="file"]').element as HTMLInputElement;
    chooseFiles(input, [new File(["x"], "virus.exe")]);

    await wrapper.get('input[type="file"]').trigger("change");
    await flushPromises();

    expect(wrapper.get('[role="alert"]').text()).toBe(
      '"virus.exe" is not an allowed file type.',
    );
  });

  it("removes an attachment at once from its Remove control", async () => {
    api.deleteAttachment.mockResolvedValue({
      message: "deleted",
      deleted_id: "1",
    });
    const wrapper = await mountPanel(true, [dto(1, "a.pdf"), dto(2, "b.pdf")]);

    await wrapper.get('button[aria-label="Remove a.pdf"]').trigger("click");
    await flushPromises();

    expect(api.deleteAttachment).toHaveBeenCalledWith("n1", 1);
    expect(wrapper.findAll("ul > li")).toHaveLength(1);
    expect(wrapper.find('button[aria-label="Remove a.pdf"]').exists()).toBe(
      false,
    );
  });

  it("disables only the Remove controls whose own removal is running", async () => {
    const first = deferred<{ message: string; deleted_id: string }>();
    const second = deferred<{ message: string; deleted_id: string }>();
    api.deleteAttachment
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const wrapper = await mountPanel(true, [
      dto(1, "a.pdf"),
      dto(2, "b.pdf"),
      dto(3, "c.pdf"),
    ]);
    const isDisabled = (name: string) =>
      wrapper
        .find(`button[aria-label="Remove ${name}"]`)
        .attributes("disabled") !== undefined;

    await wrapper.get('button[aria-label="Remove a.pdf"]').trigger("click");
    await wrapper.get('button[aria-label="Remove b.pdf"]').trigger("click");
    expect([
      isDisabled("a.pdf"),
      isDisabled("b.pdf"),
      isDisabled("c.pdf"),
    ]).toEqual([true, true, false]);

    first.resolve({ message: "deleted", deleted_id: "1" });
    await flushPromises();
    expect(wrapper.find('button[aria-label="Remove a.pdf"]').exists()).toBe(
      false,
    );
    expect([isDisabled("b.pdf"), isDisabled("c.pdf")]).toEqual([true, false]);

    second.resolve({ message: "deleted", deleted_id: "2" });
    await flushPromises();
    expect(wrapper.findAll("ul > li")).toHaveLength(1);
    expect(isDisabled("c.pdf")).toBe(false);
  });

  it("disables the attach button at the server's per-note maximum", async () => {
    api.getAttachmentLimits.mockResolvedValue({
      maxFileBytes: 10 * MB,
      maxFilesPerNote: 3,
    });
    const wrapper = await mountPanel(
      true,
      Array.from({ length: 3 }, (_, index) => dto(index + 1, `f${index}.pdf`)),
    );

    expect(
      wrapper.get(".note-attachments__attach").attributes("disabled"),
    ).toBeDefined();
    expect(wrapper.get(".note-attachments__hint").text()).toBe(
      "This note has the maximum of 3 attachments.",
    );
  });

  it("states the server's size limit in the hint", async () => {
    api.getAttachmentLimits.mockResolvedValue({
      maxFileBytes: 2.5 * MB,
      maxFilesPerNote: 20,
    });
    const wrapper = await mountPanel(true);

    expect(wrapper.get(".note-attachments__hint").text()).toBe(
      "Up to 2.5 MB each. PDF, Office, text, image and archive files.",
    );
  });

  it("leaves the size out of the hint while the limits are unknown", async () => {
    api.getAttachmentLimits.mockRejectedValue(new Error("offline"));
    const wrapper = await mountPanel(true);

    expect(wrapper.get(".note-attachments__hint").text()).toBe(
      "PDF, Office, text, image and archive files.",
    );
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });
});
