import { requestStream } from "./http";

/** Path of the backend Server-Sent Events stream, relative to the API base. */
export const NOTE_EVENTS_PATH = "/notes/events";

/**
 * Longest wait, in milliseconds, for any bytes on the note-events stream
 * before the stream counts as dead. The backend sends a `:heartbeat` frame
 * every 30 seconds, so two and a half intervals pass without bytes only when
 * the connection is gone, for example half-open after a laptop sleeps or the
 * network changes, a case that reports no error and no end on its own.
 */
export const NOTE_EVENTS_IDLE_TIMEOUT_MS = 75_000;

/** Change kinds the backend emits for a note. Any future kind is also allowed. */
export type NoteEventKind = "created" | "updated" | "deleted";

/**
 * A single note-change event parsed from an SSE `data:` frame. Mirrors the
 * backend payload `{ kind, note_id }`; `note_id` is normalized to a string.
 */
export interface NoteEvent {
  kind: NoteEventKind | (string & {});
  note_id: string;
}

/**
 * Callbacks invoked as the stream opens, produces events and stops. Each
 * stream calls at most one terminal callback (`onError` or `onEnd`), and none
 * after the caller closes it or aborts its external signal.
 */
export interface NoteEventStreamHandlers {
  /** Called once per parsed note event (heartbeats are filtered out). */
  onEvent: (event: NoteEvent) => void;
  /** Called once when the response has opened, before the body is read. */
  onOpen?: () => void;
  /** Called when the server ends the body. */
  onEnd?: () => void;
  /**
   * Called when the open fails, reading the body fails, or no bytes arrive
   * within the idle limit.
   */
  onError?: (error: unknown) => void;
}

/** Options for {@link openNoteEventStream}. */
export interface NoteEventStreamOptions {
  /** Aborting this signal closes the stream, like the handle's `close`. */
  signal?: AbortSignal;
  /**
   * Longest wait, in milliseconds, for any bytes, counted from when the
   * request is sent and again from each chunk received. When it passes, the
   * stream aborts its request and reports an idle `Error` to `onError`.
   * Without it, the stream waits for bytes without limit.
   */
  idleTimeoutMs?: number;
}

/** Handle returned by {@link openNoteEventStream} for explicit teardown. */
export interface NoteEventStreamHandle {
  /** Abort the underlying request and stop reading the stream. */
  close: () => void;
}

/**
 * Parse one SSE frame (the text between blank-line separators) into a
 * {@link NoteEvent}, or `null` when the frame carries no usable note event.
 * Comment frames (lines starting with `:`, e.g. the `:heartbeat` keep-alive),
 * blank frames, and non-`data` fields are ignored, as are malformed payloads.
 */
function parseFrame(frame: string): NoteEvent | null {
  const dataLines: string[] = [];

  for (const rawLine of frame.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line === "" || line.startsWith(":")) {
      continue; // blank line or comment frame (heartbeat) — ignore
    }
    if (line.startsWith("data:")) {
      // Per the SSE spec, strip a single optional leading space after the colon.
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    // Other SSE fields (event:, id:, retry:) are not used by this stream.
  }

  if (dataLines.length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(dataLines.join("\n")) as {
      kind?: unknown;
      note_id?: unknown;
    };
    if (typeof parsed.kind !== "string") {
      return null;
    }
    if (
      typeof parsed.note_id !== "string" &&
      typeof parsed.note_id !== "number"
    ) {
      return null;
    }
    return { kind: parsed.kind, note_id: String(parsed.note_id) };
  } catch {
    return null; // non-JSON data payload — ignore rather than throw
  }
}

/**
 * Read an open SSE response body, splitting it into frames on the blank-line
 * separator and forwarding each parsed {@link NoteEvent} to `onEvent`. Calls
 * `onBytes` for every chunk read. Resolves when the server ends the body and
 * rejects when a read fails; terminal callbacks are left to the caller.
 */
async function consumeStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: NoteEvent) => void,
  onBytes: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      onBytes();
      buffer += decoder.decode(value, { stream: true });

      let separator = buffer.indexOf("\n\n");
      while (separator !== -1) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const event = parseFrame(frame);
        if (event) {
          onEvent(event);
        }
        separator = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Open the authenticated note-events stream and forward parsed change events to
 * the supplied handlers. Uses {@link requestStream} so the bearer token and the
 * single refresh-and-retry policy from `http.ts` apply to the stream open.
 *
 * `onOpen` runs once the response opens. The stream then ends in exactly one
 * of these ways: the server ends the body (`onEnd`), the open or a read fails
 * (`onError`), no bytes arrive within `idleTimeoutMs` (the request is aborted
 * and `onError` gets an idle `Error`), or the caller stops it through the
 * returned handle's {@link NoteEventStreamHandle.close} or the external
 * `signal` (no callback). The idle timer is cleared on every one of them.
 */
export function openNoteEventStream(
  handlers: NoteEventStreamHandlers,
  options: NoteEventStreamOptions = {},
): NoteEventStreamHandle {
  const controller = new AbortController();
  const { idleTimeoutMs } = options;
  let finished = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  /** Mark the stream finished; true only for the first caller. */
  const finish = (): boolean => {
    if (finished) {
      return false;
    }
    finished = true;
    clearIdleTimer();
    return true;
  };

  const close = (): void => {
    finish();
    controller.abort();
  };

  const armIdleTimer = (): void => {
    if (idleTimeoutMs === undefined || finished) {
      return;
    }
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (finish()) {
        controller.abort();
        handlers.onError?.(
          new Error(`Note events stream idle for ${idleTimeoutMs} ms`),
        );
      }
    }, idleTimeoutMs);
  };

  if (options.signal) {
    if (options.signal.aborted) {
      close();
    } else {
      options.signal.addEventListener("abort", close, { once: true });
    }
  }

  const run = async (): Promise<void> => {
    try {
      armIdleTimer();
      const response = await requestStream(NOTE_EVENTS_PATH, {
        signal: controller.signal,
      });
      if (finished) {
        return;
      }
      armIdleTimer();
      handlers.onOpen?.();
      if (response.body) {
        await consumeStream(response.body, handlers.onEvent, armIdleTimer);
      }
      if (finish()) {
        handlers.onEnd?.();
      }
    } catch (error) {
      if (finish()) {
        handlers.onError?.(error);
      }
    }
  };

  void run();

  return { close };
}
