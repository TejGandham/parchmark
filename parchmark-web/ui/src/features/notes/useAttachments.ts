import {
  computed,
  onScopeDispose,
  ref,
  shallowReactive,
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

/** The files of one `upload()` call, running on the note it started on. */
interface Batch {
  controller: AbortController;
  progress: Ref<UploadProgressState | null>;
  /** A request of the file in flight failed and is being tried again. */
  retrying: Ref<boolean>;
}

function errorDetail(caught: unknown): string {
  return caught instanceof ApiError ? caught.detail : String(caught);
}

function isPerFileRejection(caught: unknown): caught is ApiError {
  return (
    caught instanceof ApiError &&
    PER_FILE_REJECTION_STATUSES.includes(caught.status)
  );
}

/** The message for a failure that ends a batch: the file, then the files not tried. */
function batchFailureMessage(
  file: File,
  caught: unknown,
  untried: readonly File[],
): string {
  const message = `"${file.name}": ${errorDetail(caught)}`;
  if (untried.length === 0) return message;
  const names = untried.map((skipped) => `"${skipped.name}"`).join(", ");
  return `${message} Not uploaded: ${names}.`;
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
 * server. Removing and downloading remember the note they started on and drop
 * their result when another note has become active since.
 *
 * An upload batch belongs to its note and goes on while another note is
 * shown; `uploading`, `progress` and `retrying` describe the batch of the
 * shown note.
 * Messages of a batch that ends while its note is hidden are shown the next
 * time that note is. When the calling scope is disposed (the shell unmounts
 * on sign-out), every running batch is aborted and no state changes after.
 */
export function useAttachments(noteId: MaybeRefOrGetter<string | null>) {
  const attachments = ref<AttachmentDTO[]>([]);
  const limits = ref<AttachmentLimitsDTO | null>(null);
  const loading = ref(false);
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
  let disposed = false;

  /** Running batches by note id. */
  const batches = shallowReactive(new Map<string, Batch>());
  /** Messages of batches that ended while their note was hidden, by note id. */
  const heldMessages = new Map<string, string>();

  const shownBatch = computed(() => {
    const id = toValue(noteId);
    return id ? (batches.get(id) ?? null) : null;
  });
  const uploading = computed(() => shownBatch.value !== null);
  const progress = computed(() => shownBatch.value?.progress.value ?? null);
  const retrying = computed(() => shownBatch.value?.retrying.value ?? false);

  function isShown(id: string): boolean {
    return !disposed && toValue(noteId) === id;
  }

  onScopeDispose(() => {
    disposed = true;
    generation += 1;
    for (const batch of batches.values()) {
      batch.retrying.value = false;
      batch.controller.abort(
        new DOMException("The attachments panel closed.", "AbortError"),
      );
    }
  });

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
      removingIds.value = new Set();
      downloadingIds.value = new Set();
      if (!id) return;
      const held = heldMessages.get(id);
      if (held !== undefined) {
        error.value = held;
        heldMessages.delete(id);
      }
      void load(id, generation);
    },
    { immediate: true },
  );

  /**
   * Reload the list after a stored file. A failure shows the list's error
   * and leaves the batch going: the file is stored either way.
   */
  async function reloadAfterUpload(id: string): Promise<void> {
    const current = generation;
    try {
      const list = await listAttachments(id);
      if (current === generation) attachments.value = list;
    } catch (caught) {
      if (current === generation) error.value = errorDetail(caught);
    }
  }

  async function upload(files: File[]): Promise<void> {
    const id = toValue(noteId);
    if (!id || disposed || batches.has(id)) return;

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

    if (accepted.length > 0) {
      await runBatch(id, accepted, messages);
      // Disposal aborts the batch; nothing is reported after it.
      if (disposed) return;
    }
    if (messages.length === 0) return;

    const text = messages.join(" ");
    if (isShown(id)) {
      error.value = text;
    } else {
      const held = heldMessages.get(id);
      heldMessages.set(id, held === undefined ? text : `${held} ${text}`);
    }
  }

  /** Upload `files` to note `id` one at a time, adding their messages to `messages`. */
  async function runBatch(
    id: string,
    files: readonly File[],
    messages: string[],
  ): Promise<void> {
    const batch: Batch = {
      controller: new AbortController(),
      progress: ref(null),
      retrying: ref(false),
    };
    const { signal } = batch.controller;
    batches.set(id, batch);
    try {
      for (const [index, file] of files.entries()) {
        // Disposal can land while the list reloads between two files.
        if (signal.aborted) return;
        batch.progress.value = {
          name: file.name,
          sentBytes: 0,
          totalBytes: file.size,
        };
        try {
          await uploadAttachment(
            id,
            file,
            (sentBytes, totalBytes) => {
              if (signal.aborted) return;
              batch.progress.value = { name: file.name, sentBytes, totalBytes };
            },
            signal,
            (retrying) => {
              if (signal.aborted) return;
              batch.retrying.value = retrying;
            },
          );
        } catch (caught) {
          if (signal.aborted) return;
          // A rejection of this one file is recorded and the batch goes on;
          // any other failure ends the batch.
          if (isPerFileRejection(caught)) {
            messages.push(`"${file.name}": ${caught.detail}`);
            continue;
          }
          messages.push(
            batchFailureMessage(file, caught, files.slice(index + 1)),
          );
          return;
        } finally {
          batch.retrying.value = false;
        }
        // The upload returns no attachment; the server's list has it. A
        // hidden note's list loads when the note is shown again.
        if (isShown(id)) await reloadAfterUpload(id);
      }
    } finally {
      if (!signal.aborted) batches.delete(id);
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
    retrying,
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
