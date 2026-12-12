import { computed, ref, toValue, watch, type MaybeRefOrGetter } from "vue";

import {
  ALLOWED_ATTACHMENT_EXTENSIONS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_NOTE,
  deleteAttachment,
  downloadAttachment,
  listAttachments,
  uploadAttachment,
  type AttachmentDTO,
} from "../../services/attachments";
import { ApiError } from "../../services/http";

const LIMIT_MESSAGE = `This note already has the maximum of ${MAX_ATTACHMENTS_PER_NOTE} attachments.`;

function errorDetail(caught: unknown): string {
  return caught instanceof ApiError ? caught.detail : String(caught);
}

function extensionOf(filename: string): string | null {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : null;
}

function rejectionFor(file: File): string | null {
  const extension = extensionOf(file.name);
  if (
    extension === null ||
    !ALLOWED_ATTACHMENT_EXTENSIONS.includes(extension)
  ) {
    return `"${file.name}" is not an allowed file type.`;
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return `"${file.name}" is larger than 10 MB.`;
  }
  return null;
}

/** Save a Blob to disk under `filename` through a temporary object URL. */
export function saveBlob(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);

  try {
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Attachments of one note, reloaded whenever `noteId` changes. State is per
 * call: each panel instance owns its list. Every action remembers the note it
 * started on and drops its result when another note has become active since.
 */
export function useAttachments(noteId: MaybeRefOrGetter<string | null>) {
  const attachments = ref<AttachmentDTO[]>([]);
  const loading = ref(false);
  const uploading = ref(false);
  const error = ref<string | null>(null);
  const removingId = ref<number | null>(null);
  const downloadingId = ref<number | null>(null);
  const atLimit = computed(
    () => attachments.value.length >= MAX_ATTACHMENTS_PER_NOTE,
  );

  // Bumped on every note change; an action whose captured value differs from
  // the current one belongs to a note that is no longer shown.
  let generation = 0;

  async function load(id: string, current: number): Promise<void> {
    loading.value = true;
    try {
      const list = await listAttachments(id);
      if (current === generation) attachments.value = list;
    } catch (caught) {
      if (current === generation) error.value = errorDetail(caught);
    } finally {
      if (current === generation) loading.value = false;
    }
  }

  watch(
    () => toValue(noteId),
    (id) => {
      generation += 1;
      attachments.value = [];
      error.value = null;
      loading.value = false;
      uploading.value = false;
      removingId.value = null;
      downloadingId.value = null;
      if (id) void load(id, generation);
    },
    { immediate: true },
  );

  async function upload(files: File[]): Promise<void> {
    const id = toValue(noteId);
    if (!id) return;

    const current = generation;
    error.value = null;
    const messages: string[] = [];
    const accepted: File[] = [];

    for (const file of files) {
      const rejection = rejectionFor(file);
      if (rejection) {
        messages.push(rejection);
      } else if (
        attachments.value.length + accepted.length >=
        MAX_ATTACHMENTS_PER_NOTE
      ) {
        if (!messages.includes(LIMIT_MESSAGE)) messages.push(LIMIT_MESSAGE);
      } else {
        accepted.push(file);
      }
    }

    uploading.value = accepted.length > 0;
    try {
      for (const file of accepted) {
        const created = await uploadAttachment(id, file);
        if (current !== generation) return;
        attachments.value = [...attachments.value, created];
      }
    } catch (caught) {
      if (current !== generation) return;
      messages.push(errorDetail(caught));
    } finally {
      if (current === generation) uploading.value = false;
    }

    if (current === generation && messages.length > 0) {
      error.value = messages.join(" ");
    }
  }

  async function remove(attachmentId: number): Promise<void> {
    const id = toValue(noteId);
    if (!id) return;

    const current = generation;
    error.value = null;
    removingId.value = attachmentId;
    try {
      await deleteAttachment(id, attachmentId);
      if (current !== generation) return;
      attachments.value = attachments.value.filter(
        (attachment) => attachment.id !== attachmentId,
      );
    } catch (caught) {
      if (current === generation) error.value = errorDetail(caught);
    } finally {
      if (current === generation) removingId.value = null;
    }
  }

  async function download(attachment: AttachmentDTO): Promise<void> {
    const id = toValue(noteId);
    if (!id) return;

    const current = generation;
    error.value = null;
    downloadingId.value = attachment.id;
    try {
      const blob = await downloadAttachment(id, attachment.id);
      saveBlob(blob, attachment.filename);
    } catch (caught) {
      if (current === generation) error.value = errorDetail(caught);
    } finally {
      if (current === generation) downloadingId.value = null;
    }
  }

  return {
    attachments,
    loading,
    uploading,
    error,
    removingId,
    downloadingId,
    atLimit,
    upload,
    remove,
    download,
  };
}
