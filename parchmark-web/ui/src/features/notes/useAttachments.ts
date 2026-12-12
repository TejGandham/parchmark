import {
  computed,
  ref,
  toValue,
  watch,
  type MaybeRefOrGetter,
  type Ref,
} from "vue";

import {
  ALLOWED_ATTACHMENT_EXTENSIONS,
  deleteAttachment,
  downloadAttachment,
  getAttachmentLimits,
  listAttachments,
  uploadAttachment,
  type AttachmentDTO,
  type AttachmentLimitsDTO,
} from "../../services/attachments";
import { ApiError } from "../../services/http";

/** Statuses the server uses to reject one file; the batch goes on after them. */
const PER_FILE_REJECTION_STATUSES: readonly number[] = [400, 413, 415];

/** The file being uploaded and how far it has got. */
export interface UploadProgressState {
  name: string;
  sentBytes: number;
  totalBytes: number;
}

function errorDetail(caught: unknown): string {
  return caught instanceof ApiError ? caught.detail : String(caught);
}

/** Bytes as whole megabytes (`10`) or with one decimal (`2.5`); 1 MB = 1048576 B. */
export function formatMegabytes(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return Number.isInteger(megabytes) ? String(megabytes) : megabytes.toFixed(1);
}

function limitMessage(maxFilesPerNote: number): string {
  return `This note already has the maximum of ${maxFilesPerNote} attachments.`;
}

/** A copy of `ids` with `id` added or removed, so a ref holding it changes identity. */
function withId(ids: ReadonlySet<number>, id: number): ReadonlySet<number> {
  return new Set(ids).add(id);
}

function withoutId(ids: ReadonlySet<number>, id: number): ReadonlySet<number> {
  const next = new Set(ids);
  next.delete(id);
  return next;
}

function extensionOf(filename: string): string | null {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : null;
}

function rejectionFor(
  file: File,
  limits: AttachmentLimitsDTO | null,
): string | null {
  const extension = extensionOf(file.name);
  if (
    extension === null ||
    !ALLOWED_ATTACHMENT_EXTENSIONS.includes(extension)
  ) {
    return `"${file.name}" is not an allowed file type.`;
  }
  if (file.size === 0) {
    return `"${file.name}" is empty.`;
  }
  if (limits && file.size > limits.maxFileBytes) {
    return `"${file.name}" is larger than ${formatMegabytes(limits.maxFileBytes)} MB.`;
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
 * call, so every panel showing the same note should share one controller.
 * The server's upload limits are read once, when the controller is created;
 * until they arrive (or if they cannot be read) size and count are left to the
 * server. Every action remembers the note it started on and drops its result
 * when another note has become active since.
 */
export function useAttachments(noteId: MaybeRefOrGetter<string | null>) {
  const attachments = ref<AttachmentDTO[]>([]);
  const limits = ref<AttachmentLimitsDTO | null>(null);
  const loading = ref(false);
  const uploading = ref(false);
  const progress = ref<UploadProgressState | null>(null);
  const error = ref<string | null>(null);
  const removingIds: Ref<ReadonlySet<number>> = ref(new Set<number>());
  const downloadingIds: Ref<ReadonlySet<number>> = ref(new Set<number>());
  const atLimit = computed(
    () =>
      limits.value !== null &&
      attachments.value.length >= limits.value.maxFilesPerNote,
  );

  getAttachmentLimits().then(
    (value) => {
      limits.value = value;
    },
    () => {
      // Without limits the UI skips its own size and count checks and shows
      // the server's rejection instead.
    },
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
      progress.value = null;
      removingIds.value = new Set();
      downloadingIds.value = new Set();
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

    const currentLimits = limits.value;
    for (const file of files) {
      const rejection = rejectionFor(file, currentLimits);
      if (rejection) {
        messages.push(rejection);
      } else if (
        currentLimits &&
        attachments.value.length + accepted.length >=
          currentLimits.maxFilesPerNote
      ) {
        const message = limitMessage(currentLimits.maxFilesPerNote);
        if (!messages.includes(message)) messages.push(message);
      } else {
        accepted.push(file);
      }
    }

    uploading.value = accepted.length > 0;
    try {
      for (const file of accepted) {
        progress.value = {
          name: file.name,
          sentBytes: 0,
          totalBytes: file.size,
        };
        try {
          await uploadAttachment(id, file, (sentBytes, totalBytes) => {
            if (current !== generation) return;
            progress.value = { name: file.name, sentBytes, totalBytes };
          });
        } catch (caught) {
          // A rejection of this one file is recorded and the batch goes on;
          // any other failure ends the batch.
          if (
            !(caught instanceof ApiError) ||
            !PER_FILE_REJECTION_STATUSES.includes(caught.status)
          ) {
            throw caught;
          }
          if (current !== generation) return;
          messages.push(`"${file.name}": ${caught.detail}`);
          continue;
        }
        // The upload returns no attachment; the server's list has it.
        if (current !== generation) return;
        const list = await listAttachments(id);
        if (current !== generation) return;
        attachments.value = list;
      }
    } catch (caught) {
      if (current !== generation) return;
      messages.push(errorDetail(caught));
    } finally {
      if (current === generation) {
        uploading.value = false;
        progress.value = null;
      }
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
    removingIds.value = withId(removingIds.value, attachmentId);
    try {
      await deleteAttachment(id, attachmentId);
      if (current !== generation) return;
      attachments.value = attachments.value.filter(
        (attachment) => attachment.id !== attachmentId,
      );
    } catch (caught) {
      if (current === generation) error.value = errorDetail(caught);
    } finally {
      if (current === generation) {
        removingIds.value = withoutId(removingIds.value, attachmentId);
      }
    }
  }

  async function download(attachment: AttachmentDTO): Promise<void> {
    const id = toValue(noteId);
    if (!id) return;

    const current = generation;
    error.value = null;
    downloadingIds.value = withId(downloadingIds.value, attachment.id);
    try {
      const blob = await downloadAttachment(id, attachment.id);
      saveBlob(blob, attachment.filename);
    } catch (caught) {
      if (current === generation) error.value = errorDetail(caught);
    } finally {
      if (current === generation) {
        downloadingIds.value = withoutId(downloadingIds.value, attachment.id);
      }
    }
  }

  return {
    attachments,
    limits,
    loading,
    uploading,
    progress,
    error,
    removingIds,
    downloadingIds,
    atLimit,
    upload,
    remove,
    download,
  };
}

/** One note's attachment state and actions, shared by every panel that shows the note. */
export type AttachmentsController = ReturnType<typeof useAttachments>;
