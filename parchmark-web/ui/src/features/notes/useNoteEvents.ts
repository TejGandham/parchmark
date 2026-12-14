import { getCurrentInstance, onUnmounted, readonly, ref } from "vue";

import { ApiError } from "../../services/http";
import {
  NOTE_EVENTS_IDLE_TIMEOUT_MS,
  openNoteEventStream,
  type NoteEvent,
  type NoteEventStreamHandle,
} from "../../services/noteEvents";

/**
 * Waits, in milliseconds, before each reopen of a stream that ended or
 * failed. The n-th reopen in a row uses the n-th value and the last value
 * repeats without end; the position starts over when a stream opens.
 */
export const NOTE_EVENTS_RETRY_DELAYS_MS: readonly number[] = [
  1000, 2000, 5000, 10000, 30000,
];

/** Options for {@link useNoteEvents}. */
export interface UseNoteEventsOptions {
  /** Called for each note-change event while the stream is open. */
  onEvent: (event: NoteEvent) => void;
  /**
   * Called once each time a stream opens after an earlier stream of the same
   * {@link start} ended or failed, so changes missed while it was down can be
   * loaded. Not called for the first open after `start()`.
   */
  onReconnect?: () => void;
}

/** True for a failure that a reopen cannot fix: the session is not allowed. */
function isAuthFailure(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 401 || error.status === 403)
  );
}

/**
 * Composable that manages the lifecycle of the authenticated note-events
 * stream. It does not auto-connect: the caller decides when to {@link start}
 * (e.g. after the initial notes load, while authenticated) and {@link stop}
 * (on logout). The stream is also torn down automatically on component unmount.
 *
 * While started, a stream that ends or fails is reopened after a delay from
 * {@link NOTE_EVENTS_RETRY_DELAYS_MS}, without limit. A 401 or 403 stops the
 * reopening; the next `start()` opens a stream again. At most one stream is
 * open at a time, and callbacks from a stream that was closed or replaced are
 * ignored.
 *
 * `connected` is true only while a stream is open. `error` holds the last
 * failure until a stream opens. A stream error never touches the notes list.
 *
 * Unlike `useAuth`/`useNotes`, this is intentionally NOT a module singleton —
 * each caller owns one stream bound to its own component lifetime.
 */
export function useNoteEvents(options: UseNoteEventsOptions) {
  const connected = ref(false);
  const error = ref<unknown>(null);

  let handle: NoteEventStreamHandle | null = null;
  // Identity of the current stream; callbacks from any other stream are stale.
  let current: object | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryIndex = 0;
  let dropped = false;

  function open(): void {
    const stream = {};
    current = stream;
    const isCurrent = (): boolean => current === stream;

    const drop = (): void => {
      handle = null;
      current = null;
      connected.value = false;
    };

    handle = openNoteEventStream(
      {
        onEvent: (event) => {
          if (isCurrent()) {
            options.onEvent(event);
          }
        },
        onOpen: () => {
          if (!isCurrent()) {
            return;
          }
          connected.value = true;
          error.value = null;
          retryIndex = 0;
          if (dropped) {
            dropped = false;
            options.onReconnect?.();
          }
        },
        onEnd: () => {
          if (!isCurrent()) {
            return;
          }
          drop();
          scheduleReopen();
        },
        onError: (caught) => {
          if (!isCurrent()) {
            return;
          }
          drop();
          error.value = caught;
          if (!isAuthFailure(caught)) {
            scheduleReopen();
          }
        },
      },
      { idleTimeoutMs: NOTE_EVENTS_IDLE_TIMEOUT_MS },
    );
  }

  function scheduleReopen(): void {
    dropped = true;
    const lastIndex = NOTE_EVENTS_RETRY_DELAYS_MS.length - 1;
    const delay = NOTE_EVENTS_RETRY_DELAYS_MS[Math.min(retryIndex, lastIndex)];
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open();
    }, delay);
  }

  /**
   * Open the stream. Does nothing while a stream is open or a reopen is
   * pending.
   */
  function start(): void {
    if (handle || retryTimer) {
      return;
    }
    retryIndex = 0;
    dropped = false;
    error.value = null;
    open();
  }

  /** Close the open stream and cancel a pending reopen. Idempotent. */
  function stop(): void {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    handle?.close();
    handle = null;
    current = null;
    connected.value = false;
  }

  // Tear down on unmount when used inside a component setup. Guarded so direct
  // (non-component) callers in tests don't trigger a lifecycle-hook warning.
  if (getCurrentInstance()) {
    onUnmounted(stop);
  }

  return {
    connected: readonly(connected),
    error: readonly(error),
    start,
    stop,
  };
}
