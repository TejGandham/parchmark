import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setAuthHooks } from "./http";
import {
  NOTE_EVENTS_IDLE_TIMEOUT_MS,
  openNoteEventStream,
  type NoteEvent,
} from "./noteEvents";

/** Build a 200 SSE response whose body streams the given chunks then closes. */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

/** Build a 200 SSE response whose body emits one chunk and never closes. */
function openSseResponse(firstChunk: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(firstChunk));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

/** A 200 SSE response whose body the test feeds and ends by hand. */
function controlledSseResponse(): {
  response: Response;
  push: (chunk: string) => void;
  end: () => void;
  fail: (error: unknown) => void;
} {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
    push: (chunk) => controller.enqueue(encoder.encode(chunk)),
    end: () => controller.close(),
    fail: (error) => controller.error(error),
  };
}

/** A fetch stub whose request stays pending until its signal aborts. */
function pendingFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
}

/** Let pending promise callbacks run without moving fake time forward. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

/** Resolve the RequestInit the stubbed fetch was called with. */
function calledInit(fetchMock: ReturnType<typeof vi.fn>): RequestInit {
  return (fetchMock.mock.calls[0][1] ?? {}) as RequestInit;
}

describe("openNoteEventStream", () => {
  beforeEach(() => {
    setAuthHooks({
      getToken: () => "access-token",
      onRefresh: vi.fn().mockResolvedValue(true),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("parses data frames into note events and ignores heartbeat/blank frames", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        sseResponse([
          ":heartbeat\n\n",
          'data: {"kind":"created","note_id":"abc"}\n\n',
          'data: {"kind":"updated","note_id":123}\n\n',
          "\n\n",
          'data: {"kind":"deleted","note_id":"abc"}\n\n',
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const events: NoteEvent[] = [];
    openNoteEventStream({ onEvent: (event) => events.push(event) });

    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events).toEqual([
      { kind: "created", note_id: "abc" },
      { kind: "updated", note_id: "123" },
      { kind: "deleted", note_id: "abc" },
    ]);
  });

  it("handles data frames split across read chunks", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        sseResponse(['data: {"kind":"crea', 'ted","note_id":"x"}\n\n']),
      );
    vi.stubGlobal("fetch", fetchMock);

    const events: NoteEvent[] = [];
    openNoteEventStream({ onEvent: (event) => events.push(event) });

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ kind: "created", note_id: "x" });
  });

  it("ignores malformed data payloads without throwing or emitting", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        sseResponse([
          "data: not-json\n\n",
          'data: {"note_id":"no-kind"}\n\n',
          'data: {"kind":"created","note_id":"ok"}\n\n',
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const events: NoteEvent[] = [];
    const onError = vi.fn();
    openNoteEventStream({ onEvent: (event) => events.push(event), onError });

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ kind: "created", note_id: "ok" });
    expect(onError).not.toHaveBeenCalled();
  });

  it("sends the bearer token when opening the stream", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([]));
    vi.stubGlobal("fetch", fetchMock);

    openNoteEventStream({ onEvent: vi.fn() });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const headers = new Headers(
      calledInit(fetchMock).headers as HeadersInit | undefined,
    );
    expect(headers.get("Authorization")).toBe("Bearer access-token");
  });

  it("aborts the underlying request cleanly on close without surfacing an error", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        openSseResponse('data: {"kind":"created","note_id":"a"}\n\n'),
      );
    vi.stubGlobal("fetch", fetchMock);

    const events: NoteEvent[] = [];
    const onError = vi.fn();
    const handle = openNoteEventStream({
      onEvent: (event) => events.push(event),
      onError,
    });

    await vi.waitFor(() => expect(events).toHaveLength(1));
    const signal = calledInit(fetchMock).signal as AbortSignal;
    expect(signal.aborted).toBe(false);

    handle.close();
    expect(signal.aborted).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not open the stream when an already-aborted signal is supplied", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([]));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    controller.abort();

    openNoteEventStream({ onEvent: vi.fn() }, { signal: controller.signal });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect((calledInit(fetchMock).signal as AbortSignal).aborted).toBe(true);
  });

  it("surfaces an open failure to onError", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: "stream boom" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const onError = vi.fn();
    openNoteEventStream({ onEvent: vi.fn(), onError });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0][0]).toMatchObject({ status: 500 });
  });

  it("calls onOpen once when the response opens, before any event", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          sseResponse(['data: {"kind":"created","note_id":"a"}\n\n']),
        ),
    );

    const calls: string[] = [];
    openNoteEventStream({
      onOpen: () => calls.push("open"),
      onEvent: () => calls.push("event"),
      onEnd: () => calls.push("end"),
    });

    await vi.waitFor(() => expect(calls).toContain("end"));
    expect(calls).toEqual(["open", "event", "end"]);
  });

  it("does not call onOpen when the open fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("boom", { status: 500 })),
    );

    const onOpen = vi.fn();
    const onError = vi.fn();
    openNoteEventStream({ onEvent: vi.fn(), onOpen, onError });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("calls onEnd and not onError when the server ends the body", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sseResponse([])));

    const onEnd = vi.fn();
    const onError = vi.fn();
    openNoteEventStream({ onEvent: vi.fn(), onEnd, onError });

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
    expect(onError).not.toHaveBeenCalled();
  });

  it("calls onEnd when the response has no body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 200 })),
    );

    const onOpen = vi.fn();
    const onEnd = vi.fn();
    openNoteEventStream({ onEvent: vi.fn(), onOpen, onEnd });

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledTimes(1));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("calls onError when reading the body fails", async () => {
    const body = controlledSseResponse();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(body.response));

    const onOpen = vi.fn();
    const onEnd = vi.fn();
    const onError = vi.fn();
    openNoteEventStream({ onEvent: vi.fn(), onOpen, onEnd, onError });
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));

    const failure = new Error("connection reset");
    body.fail(failure);

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledWith(failure);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("reports no end and no error when the body ends after close", async () => {
    const body = controlledSseResponse();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(body.response));

    const onOpen = vi.fn();
    const onEnd = vi.fn();
    const onError = vi.fn();
    const handle = openNoteEventStream({
      onEvent: vi.fn(),
      onOpen,
      onEnd,
      onError,
    });
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));

    handle.close();
    body.end();
    await settle();

    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports no error when the body fails after close", async () => {
    const body = controlledSseResponse();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(body.response));

    const onOpen = vi.fn();
    const onEnd = vi.fn();
    const onError = vi.fn();
    const handle = openNoteEventStream({
      onEvent: vi.fn(),
      onOpen,
      onEnd,
      onError,
    });
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));

    handle.close();
    body.fail(new Error("aborted"));
    await settle();

    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports nothing when the external signal aborts", async () => {
    const body = controlledSseResponse();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(body.response));
    const external = new AbortController();

    const onOpen = vi.fn();
    const onEnd = vi.fn();
    const onError = vi.fn();
    openNoteEventStream(
      { onEvent: vi.fn(), onOpen, onEnd, onError },
      { signal: external.signal },
    );
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));

    external.abort();
    body.end();
    await settle();

    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  describe("idle limit", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("is two and a half heartbeat intervals", () => {
      expect(NOTE_EVENTS_IDLE_TIMEOUT_MS).toBe(75_000);
    });

    it("aborts the request and calls onError when the open gets no reply in time", async () => {
      const fetchMock = pendingFetch();
      vi.stubGlobal("fetch", fetchMock);

      const onError = vi.fn();
      openNoteEventStream(
        { onEvent: vi.fn(), onError },
        { idleTimeoutMs: 1000 },
      );
      await settle();

      await vi.advanceTimersByTimeAsync(999);
      expect(onError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await settle();

      expect(onError).toHaveBeenCalledTimes(1);
      const idleError = onError.mock.calls[0][0] as Error;
      expect(idleError).toBeInstanceOf(Error);
      expect(idleError.message).toMatch(/idle/i);
      expect((calledInit(fetchMock).signal as AbortSignal).aborted).toBe(true);
    });

    it("counts the idle limit from the request, not from the response opening", async () => {
      const body = controlledSseResponse();
      let respond!: (response: Response) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              respond = resolve;
            }),
        ),
      );

      const onOpen = vi.fn();
      const onError = vi.fn();
      openNoteEventStream(
        { onEvent: vi.fn(), onOpen, onError },
        { idleTimeoutMs: 1000 },
      );
      await settle();
      await vi.advanceTimersByTimeAsync(600);
      respond(body.response);
      await settle();
      expect(onOpen).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(400);
      await settle();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it("calls onError when an open stream sends no bytes in time", async () => {
      const body = controlledSseResponse();
      const fetchMock = vi.fn().mockResolvedValue(body.response);
      vi.stubGlobal("fetch", fetchMock);

      const onOpen = vi.fn();
      const onEnd = vi.fn();
      const onError = vi.fn();
      openNoteEventStream(
        { onEvent: vi.fn(), onOpen, onEnd, onError },
        { idleTimeoutMs: 1000 },
      );
      await settle();
      expect(onOpen).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      await settle();
      expect(onError).toHaveBeenCalledTimes(1);
      expect((onError.mock.calls[0][0] as Error).message).toMatch(/idle/i);
      expect((calledInit(fetchMock).signal as AbortSignal).aborted).toBe(true);

      // The body ending afterwards adds no second terminal callback.
      body.end();
      await settle();
      expect(onEnd).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it("restarts the idle limit on every chunk of bytes, heartbeats included", async () => {
      const body = controlledSseResponse();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(body.response));

      const onError = vi.fn();
      openNoteEventStream(
        { onEvent: vi.fn(), onError },
        { idleTimeoutMs: 1000 },
      );
      await settle();

      await vi.advanceTimersByTimeAsync(800);
      body.push(":heartbeat\n\n");
      await settle();
      await vi.advanceTimersByTimeAsync(800);
      body.push(":hea");
      await settle();
      await vi.advanceTimersByTimeAsync(800);
      expect(onError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(200);
      await settle();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it("clears the idle timer when the server ends the body", async () => {
      const body = controlledSseResponse();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(body.response));

      const onEnd = vi.fn();
      const onError = vi.fn();
      openNoteEventStream(
        { onEvent: vi.fn(), onEnd, onError },
        { idleTimeoutMs: 1000 },
      );
      await settle();
      body.end();
      await settle();

      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(onError).not.toHaveBeenCalled();
    });

    it("clears the idle timer when the open fails", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("boom", { status: 500 })),
      );

      const onError = vi.fn();
      openNoteEventStream(
        { onEvent: vi.fn(), onError },
        { idleTimeoutMs: 1000 },
      );
      await settle();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("clears the idle timer on close and reports nothing", async () => {
      vi.stubGlobal("fetch", pendingFetch());

      const onError = vi.fn();
      const handle = openNoteEventStream(
        { onEvent: vi.fn(), onError },
        { idleTimeoutMs: 1000 },
      );
      await settle();
      handle.close();
      await settle();

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(onError).not.toHaveBeenCalled();
    });

    it("clears the idle timer when the external signal aborts", async () => {
      vi.stubGlobal("fetch", pendingFetch());
      const external = new AbortController();

      const onError = vi.fn();
      openNoteEventStream(
        { onEvent: vi.fn(), onError },
        { idleTimeoutMs: 1000, signal: external.signal },
      );
      await settle();
      external.abort();
      await settle();

      expect(vi.getTimerCount()).toBe(0);
      expect(onError).not.toHaveBeenCalled();
    });

    it("sets no idle timer without idleTimeoutMs", async () => {
      vi.stubGlobal("fetch", pendingFetch());

      openNoteEventStream({ onEvent: vi.fn() });
      await settle();

      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
