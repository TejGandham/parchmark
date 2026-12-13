<script setup lang="ts">
import { computed, ref } from "vue";

import { PaperclipIcon, PlusIcon, XIcon } from "@/design-system/icons";
import { ALLOWED_ATTACHMENT_EXTENSIONS } from "@/services/attachments";

import { formatMegabytes, type AttachmentsController } from "./useAttachments";

interface NoteAttachmentsProps {
  /** The active note's attachment state, shared with the note's other panel. */
  controller: AttachmentsController;
  editable: boolean;
}

const props = defineProps<NoteAttachmentsProps>();

const attachments = computed(() => props.controller.attachments.value);
const limits = computed(() => props.controller.limits.value);
const loading = computed(() => props.controller.loading.value);
const uploading = computed(() => props.controller.uploading.value);
const progress = computed(() => props.controller.progress.value);
const retrying = computed(() => props.controller.retrying.value);
const error = computed(() => props.controller.error.value);
const removingIds = computed(() => props.controller.removingIds.value);
const downloadingIds = computed(() => props.controller.downloadingIds.value);
const atLimit = computed(() => props.controller.atLimit.value);

const fileInput = ref<HTMLInputElement | null>(null);
const accept = ALLOWED_ATTACHMENT_EXTENSIONS.map(
  (extension) => `.${extension}`,
).join(",");

// Read mode shows the panel only when there is something to show; edit mode
// always shows it so files can be attached.
const visible = computed(
  () =>
    props.editable ||
    attachments.value.length > 0 ||
    progress.value !== null ||
    error.value !== null,
);

/** Whole percent of the file in flight; 100 only once every byte is sent. */
const percent = computed(() => {
  const current = progress.value;
  if (current === null || current.totalBytes <= 0) return 0;
  return Math.floor((current.sentBytes / current.totalBytes) * 100);
});

const FILE_TYPES_HINT = "PDF, Office, text, image and archive files.";

const hint = computed(() => {
  if (limits.value === null) return FILE_TYPES_HINT;
  if (atLimit.value) {
    return `This note has the maximum of ${limits.value.maxFilesPerNote} attachments.`;
  }
  return `Up to ${formatMegabytes(limits.value.maxFileBytes)} MB each. ${FILE_TYPES_HINT}`;
});

/** Bytes as `812 B`, `48 KB` or `1.2 MB` (1 KB = 1024 B). */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function openPicker() {
  fileInput.value?.click();
}

function handleFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  // Clearing the value lets the same file be chosen again.
  input.value = "";
  if (files.length > 0) void props.controller.upload(files);
}
</script>

<template>
  <section
    v-if="visible"
    class="note-attachments"
    :class="{ 'is-editable': editable }"
    aria-labelledby="note-attachments-title"
  >
    <div class="note-attachments__head">
      <h2 id="note-attachments-title">Attachments</h2>
      <span v-if="attachments.length">{{ attachments.length }}</span>
    </div>

    <ul v-if="attachments.length" class="note-attachments__list">
      <li
        v-for="attachment in attachments"
        :key="attachment.id"
        class="note-attachments__row"
      >
        <PaperclipIcon class="note-attachments__icon" :ariaHidden="true" />
        <button
          class="note-attachments__name"
          type="button"
          :disabled="downloadingIds.has(attachment.id)"
          :title="`Download ${attachment.filename}`"
          @click="controller.download(attachment)"
        >
          {{ attachment.filename }}
        </button>
        <span class="note-attachments__size">
          {{ formatSize(attachment.size) }}
        </span>
        <button
          v-if="editable"
          class="note-attachments__remove"
          type="button"
          :disabled="removingIds.has(attachment.id)"
          :aria-label="`Remove ${attachment.filename}`"
          @click="controller.remove(attachment.id)"
        >
          <XIcon :ariaHidden="true" />
        </button>
      </li>
    </ul>
    <p
      v-else-if="editable && !loading && !error"
      class="note-attachments__empty"
    >
      No attachments yet.
    </p>

    <div v-if="progress" class="note-attachments__progress">
      <div class="note-attachments__progress-text">
        <span class="note-attachments__progress-name">{{ progress.name }}</span>
        <span class="note-attachments__percent">{{ percent }}%</span>
      </div>
      <progress
        class="note-attachments__bar"
        max="100"
        :value="percent"
        :aria-label="`Uploading ${progress.name}`"
      >
        {{ percent }}%
      </progress>
      <!-- Rendered for the whole upload so screen readers know the live region
           before its text appears; the text changes only with the retry. -->
      <p class="note-attachments__retrying" role="status" aria-live="polite">
        <template v-if="retrying">Upload interrupted. Trying again…</template>
      </p>
    </div>

    <p v-if="error" class="note-attachments__error" role="alert">
      {{ error }}
    </p>

    <div v-if="editable" class="note-attachments__actions">
      <input
        ref="fileInput"
        class="sr-only"
        type="file"
        multiple
        tabindex="-1"
        aria-hidden="true"
        :accept="accept"
        @change="handleFiles"
      />
      <button
        class="note-attachments__attach"
        type="button"
        :disabled="loading || uploading || atLimit"
        @click="openPicker"
      >
        <PlusIcon :ariaHidden="true" />
        <span>{{ uploading ? "Uploading…" : "Attach files" }}</span>
      </button>
      <p class="note-attachments__hint">{{ hint }}</p>
    </div>
  </section>
</template>

<style scoped>
.note-attachments {
  display: grid;
  /* minmax(0, …) lets the column shrink below a long filename so the name
     truncates with an ellipsis instead of widening the panel. */
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  margin-top: 28px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
}

.note-attachments.is-editable {
  margin: 0 0 18px;
  padding: 14px;
  background: var(--surface);
  border: 1px solid var(--line-2);
  border-radius: var(--r);
  box-shadow: var(--shadow-sm);
}

.note-attachments__head {
  display: flex;
  gap: 10px;
  align-items: baseline;
  justify-content: space-between;
}

.note-attachments__head h2 {
  margin: 0;
  color: var(--text);
  font-size: 13px;
  font-weight: 700;
}

.note-attachments__head span,
.note-attachments__empty,
.note-attachments__hint,
.note-attachments__size {
  color: var(--muted);
  font-size: 12px;
}

.note-attachments__empty,
.note-attachments__hint,
.note-attachments__error {
  margin: 0;
}

.note-attachments__error {
  color: var(--danger);
  font-size: 12px;
}

.note-attachments__list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.note-attachments__row {
  display: flex;
  gap: 8px;
  align-items: center;
  min-height: 30px;
}

.note-attachments__icon {
  flex: none;
  color: var(--muted);
}

.note-attachments__name {
  min-width: 0;
  padding: 2px 4px;
  overflow: hidden;
  color: var(--accent-600);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: none;
  border: 0;
  border-radius: var(--segment-item-radius);
  cursor: pointer;
}

.note-attachments__name:hover:not(:disabled) {
  color: var(--accent);
  text-decoration: underline;
}

.note-attachments__size {
  flex: none;
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

.note-attachments__remove {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  color: var(--muted);
  background: none;
  border: 1px solid transparent;
  border-radius: 999px;
  cursor: pointer;
}

.note-attachments__remove:hover:not(:disabled) {
  color: var(--danger);
  background: var(--danger-surface);
}

.note-attachments__name:focus-visible,
.note-attachments__remove:focus-visible,
.note-attachments__attach:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--focus-ring);
}

.note-attachments__name:disabled,
.note-attachments__remove:disabled,
.note-attachments__attach:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.note-attachments__progress {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
}

.note-attachments__progress-text {
  display: flex;
  gap: 8px;
  align-items: baseline;
  color: var(--muted);
  font-size: 12px;
}

.note-attachments__progress-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.note-attachments__retrying {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
}
/* The empty live region stays in the page; this takes back the grid gap. */
.note-attachments__retrying:empty {
  margin-top: -4px;
}
.note-attachments__percent {
  flex: none;
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

.note-attachments__bar {
  width: 100%;
  height: 6px;
  overflow: hidden;
  background: var(--line);
  border: 0;
  border-radius: 999px;
  appearance: none;
}

.note-attachments__bar::-webkit-progress-bar {
  background: var(--line);
  border-radius: 999px;
}

.note-attachments__bar::-webkit-progress-value {
  background: var(--accent);
  border-radius: 999px;
}

.note-attachments__bar::-moz-progress-bar {
  background: var(--accent);
  border-radius: 999px;
}

.note-attachments__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
}

.note-attachments__attach {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  min-height: var(--tool-size);
  padding: 0 14px;
  color: var(--surface);
  font: inherit;
  font-size: 13px;
  font-weight: 650;
  background: var(--accent);
  border: 1px solid var(--accent);
  border-radius: var(--segment-item-radius);
  cursor: pointer;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
