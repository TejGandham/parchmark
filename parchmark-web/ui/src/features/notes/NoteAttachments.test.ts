import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PaperclipIcon } from "@/design-system/icons";
import type { AttachmentDTO } from "@/services/attachments";
import { ApiError } from "@/services/http";

import NoteAttachments from "./NoteAttachments.vue";

enableAutoUnmount(afterEach);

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

async function mountPanel(editable: boolean, list: AttachmentDTO[] = []) {
  api.listAttachments.mockResolvedValue(list);
  const wrapper = mount(NoteAttachments, {
    props: { noteId: "n1", editable },
  });
  await flushPromises();
  return wrapper;
}

function chooseFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, "files", {
    configurable: true,
    value: files,
  });
}

beforeEach(() => {
  api.listAttachments.mockReset().mockResolvedValue([]);
  api.uploadAttachment.mockReset();
  api.downloadAttachment.mockReset();
  api.deleteAttachment.mockReset();
});

afterEach(() => {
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
    const wrapper = mount(NoteAttachments, {
      props: { noteId: "n1", editable: false },
    });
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

  it("reloads when the note id changes", async () => {
    const wrapper = await mountPanel(false, [dto(1, "a.pdf")]);
    api.listAttachments.mockResolvedValue([]);

    await wrapper.setProps({ noteId: "n2" });
    await flushPromises();

    expect(api.listAttachments).toHaveBeenLastCalledWith("n2");
    expect(wrapper.find("section").exists()).toBe(false);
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
    const wrapper = mount(NoteAttachments, {
      props: { noteId: "n1", editable: true },
    });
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
    const upload = deferred<AttachmentDTO>();
    api.uploadAttachment.mockReturnValue(upload.promise);
    const wrapper = await mountPanel(true);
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

    expect(api.uploadAttachment).toHaveBeenCalledWith("n1", chosen);
    expect(setValue).toHaveBeenCalledWith("");
    const button = wrapper.get(".note-attachments__attach");
    expect(button.text()).toBe("Uploading…");
    expect(button.attributes("disabled")).toBeDefined();

    upload.resolve(dto(5, "notes.md", 2048));
    await flushPromises();

    expect(wrapper.findAll("ul > li")).toHaveLength(1);
    expect(wrapper.get(".note-attachments__attach").text()).toBe(
      "Attach files",
    );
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

  it("disables a row's Remove control while it is being removed", async () => {
    api.deleteAttachment.mockReturnValue(deferred().promise);
    const wrapper = await mountPanel(true, [dto(1, "a.pdf")]);

    await wrapper.get('button[aria-label="Remove a.pdf"]').trigger("click");

    expect(
      wrapper.get('button[aria-label="Remove a.pdf"]').attributes("disabled"),
    ).toBeDefined();
  });

  it("disables the attach button at the 20-attachment maximum", async () => {
    const wrapper = await mountPanel(
      true,
      Array.from({ length: 20 }, (_, index) => dto(index + 1, `f${index}.pdf`)),
    );

    expect(
      wrapper.get(".note-attachments__attach").attributes("disabled"),
    ).toBeDefined();
    expect(wrapper.get(".note-attachments__hint").text()).toBe(
      "This note has the maximum of 20 attachments.",
    );
  });
});
