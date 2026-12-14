import { mount } from "@vue/test-utils";
import { defineComponent } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../services/http";
import {
  NOTE_EVENTS_IDLE_TIMEOUT_MS,
  type NoteEvent,
  type NoteEventStreamHandlers,
} from "../../services/noteEvents";
import { NOTE_EVENTS_RETRY_DELAYS_MS, useNoteEvents } from "./useNoteEvents";

const { openNoteEventStreamMock } = vi.hoisted(() => ({
  openNoteEventStreamMock: vi.fn(),
}));

vi.mock("../../services/noteEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/noteEvents")>()),
  openNoteEventStream: openNoteEventStreamMock,
}));

/** Read back the handlers the composable passed to the mocked service. */
function passedHandlers(call = 0): NoteEventStreamHandlers {
  return openNoteEventStreamMock.mock.calls[call][0] as NoteEventStreamHandlers;
}

describe("useNoteEvents", () => {
  beforeEach(() => {
    openNoteEventStreamMock.mockReset();
    openNoteEventStreamMock.mockReturnValue({ close: vi.fn() });
  });

  it("does not connect until start is called", () => {
    const { connected } = useNoteEvents({ onEvent: vi.fn() });

    expect(connected.value).toBe(false);
    expect(openNoteEventStreamMock).not.toHaveBeenCalled();
  });

  it("opens the stream on start and marks connected once it opens", () => {
    const { connected, start } = useNoteEvents({ onEvent: vi.fn() });

    start();

    expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);
    expect(connected.value).toBe(false);

    passedHandlers().onOpen?.();
    expect(connected.value).toBe(true);
  });

  it("passes the idle limit to the stream", () => {
    const { start } = useNoteEvents({ onEvent: vi.fn() });

    start();

    expect(openNoteEventStreamMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ idleTimeoutMs: NOTE_EVENTS_IDLE_TIMEOUT_MS }),
    );
  });

  it("does not open a second stream when start is called twice", () => {
    const { start } = useNoteEvents({ onEvent: vi.fn() });

    start();
    start();

    expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);
  });

  it("forwards parsed events to the provided onEvent handler", () => {
    const onEvent = vi.fn();
    const { start } = useNoteEvents({ onEvent });

    start();
    const event: NoteEvent = { kind: "created", note_id: "n1" };
    passedHandlers().onEvent(event);

    expect(onEvent).toHaveBeenCalledWith(event);
  });

  it("closes the stream and disconnects on stop", () => {
    const handle = { close: vi.fn() };
    openNoteEventStreamMock.mockReturnValue(handle);
    const { connected, start, stop } = useNoteEvents({ onEvent: vi.fn() });

    start();
    stop();

    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(connected.value).toBe(false);
  });

  it("stop is a no-op when the stream was never started", () => {
    const { stop, connected } = useNoteEvents({ onEvent: vi.fn() });

    expect(() => stop()).not.toThrow();
    expect(connected.value).toBe(false);
  });

  it("records a stream error as non-blocking status without clearing handlers", () => {
    const { connected, error, start, stop } = useNoteEvents({
      onEvent: vi.fn(),
    });

    start();
    const boom = new Error("stream down");
    passedHandlers().onError?.(boom);

    expect(error.value).toBe(boom);
    expect(connected.value).toBe(false);
    stop();
  });

  it("tears the stream down on component unmount", () => {
    const handle = { close: vi.fn() };
    openNoteEventStreamMock.mockReturnValue(handle);

    const Host = defineComponent({
      setup() {
        const events = useNoteEvents({ onEvent: vi.fn() });
        events.start();
        return () => null;
      },
    });

    const wrapper = mount(Host);
    expect(handle.close).not.toHaveBeenCalled();

    wrapper.unmount();
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  describe("reconnect", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("uses growing retry delays that end at 30 seconds", () => {
      expect(NOTE_EVENTS_RETRY_DELAYS_MS).toEqual([
        1000, 2000, 5000, 10000, 30000,
      ]);
    });

    it("reopens the stream after the first delay when the server ends it", () => {
      const { connected, start } = useNoteEvents({ onEvent: vi.fn() });
      start();
      passedHandlers(0).onOpen?.();

      passedHandlers(0).onEnd?.();
      expect(connected.value).toBe(false);

      vi.advanceTimersByTime(999);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(2);
    });

    it("reopens the stream after an error and keeps the error until a stream opens", () => {
      const { connected, error, start } = useNoteEvents({ onEvent: vi.fn() });
      start();
      passedHandlers(0).onOpen?.();
      const failure = new Error("stream down");

      passedHandlers(0).onError?.(failure);
      expect(connected.value).toBe(false);
      expect(error.value).toBe(failure);

      vi.advanceTimersByTime(1000);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(2);
      expect(error.value).toBe(failure);

      passedHandlers(1).onOpen?.();
      expect(error.value).toBeNull();
      expect(connected.value).toBe(true);
    });

    it("waits longer after each failure and repeats the last delay", () => {
      const { start } = useNoteEvents({ onEvent: vi.fn() });
      start();

      const delays = [1000, 2000, 5000, 10000, 30000, 30000, 30000];
      delays.forEach((delay, index) => {
        passedHandlers(index).onError?.(new Error("down"));
        vi.advanceTimersByTime(delay - 1);
        expect(openNoteEventStreamMock).toHaveBeenCalledTimes(index + 1);
        vi.advanceTimersByTime(1);
        expect(openNoteEventStreamMock).toHaveBeenCalledTimes(index + 2);
      });
    });

    it("starts the delays over once a stream opens", () => {
      const { start } = useNoteEvents({ onEvent: vi.fn() });
      start();

      passedHandlers(0).onError?.(new Error("down"));
      vi.advanceTimersByTime(1000);
      passedHandlers(1).onError?.(new Error("down"));
      vi.advanceTimersByTime(2000);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(3);

      passedHandlers(2).onOpen?.();
      passedHandlers(2).onEnd?.();
      vi.advanceTimersByTime(1000);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(4);
    });

    it.each([401, 403])(
      "does not reopen after a %i and opens again on a later start",
      (status) => {
        const { connected, error, start } = useNoteEvents({
          onEvent: vi.fn(),
        });
        start();
        const denied = new ApiError(status, "denied");

        passedHandlers(0).onError?.(denied);
        vi.advanceTimersByTime(60_000);

        expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(connected.value).toBe(false);
        expect(error.value).toBe(denied);

        start();
        expect(openNoteEventStreamMock).toHaveBeenCalledTimes(2);
      },
    );

    it("keeps the delay position across stop and start until a stream opens", () => {
      const { start, stop } = useNoteEvents({ onEvent: vi.fn() });
      start();
      passedHandlers(0).onError?.(new Error("down"));
      vi.advanceTimersByTime(1000);
      passedHandlers(1).onError?.(new Error("down"));

      stop();
      start();
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(3);
      passedHandlers(2).onError?.(new Error("down"));

      vi.advanceTimersByTime(4999);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(1);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(4);
    });

    it("reopens after an API error that is not 401 or 403", () => {
      const { start } = useNoteEvents({ onEvent: vi.fn() });
      start();

      passedHandlers(0).onError?.(new ApiError(503, "unavailable"));
      vi.advanceTimersByTime(1000);

      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(2);
    });

    it("calls onReconnect when a stream opens after a drop, not on the first open or at the drop", () => {
      const onReconnect = vi.fn();
      const { start } = useNoteEvents({ onEvent: vi.fn(), onReconnect });
      start();

      passedHandlers(0).onOpen?.();
      expect(onReconnect).not.toHaveBeenCalled();

      passedHandlers(0).onEnd?.();
      expect(onReconnect).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      passedHandlers(1).onError?.(new Error("down"));
      vi.advanceTimersByTime(2000);
      expect(onReconnect).not.toHaveBeenCalled();

      passedHandlers(2).onOpen?.();
      expect(onReconnect).toHaveBeenCalledTimes(1);

      passedHandlers(2).onEnd?.();
      vi.advanceTimersByTime(1000);
      passedHandlers(3).onOpen?.();
      expect(onReconnect).toHaveBeenCalledTimes(2);
    });

    it("does not call onReconnect for the first open of a new start", () => {
      const onReconnect = vi.fn();
      const { start } = useNoteEvents({ onEvent: vi.fn(), onReconnect });
      start();
      passedHandlers(0).onError?.(new ApiError(401, "expired"));

      start();
      passedHandlers(1).onOpen?.();

      expect(onReconnect).not.toHaveBeenCalled();
    });

    it("does not open a second stream when start is called while a reopen is pending", () => {
      const { start } = useNoteEvents({ onEvent: vi.fn() });
      start();
      passedHandlers(0).onEnd?.();

      start();
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1000);
      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(2);
    });

    it("cancels a pending reopen on stop", () => {
      const { connected, start, stop } = useNoteEvents({ onEvent: vi.fn() });
      start();
      passedHandlers(0).onEnd?.();

      stop();
      vi.advanceTimersByTime(60_000);

      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(connected.value).toBe(false);
    });

    it("cancels a pending reopen on component unmount", () => {
      const Host = defineComponent({
        setup() {
          const events = useNoteEvents({ onEvent: vi.fn() });
          events.start();
          return () => null;
        },
      });
      const wrapper = mount(Host);
      passedHandlers(0).onError?.(new Error("down"));

      wrapper.unmount();
      vi.advanceTimersByTime(60_000);

      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);
    });

    it("ignores late callbacks from a stream that was stopped", () => {
      const onEvent = vi.fn();
      const onReconnect = vi.fn();
      const { connected, error, start, stop } = useNoteEvents({
        onEvent,
        onReconnect,
      });
      start();
      const stale = passedHandlers(0);
      stop();

      stale.onOpen?.();
      stale.onEvent({ kind: "created", note_id: "n1" });
      stale.onError?.(new Error("late"));
      stale.onEnd?.();
      vi.advanceTimersByTime(60_000);

      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(1);
      expect(connected.value).toBe(false);
      expect(error.value).toBeNull();
      expect(onEvent).not.toHaveBeenCalled();
      expect(onReconnect).not.toHaveBeenCalled();
    });

    it("ignores late callbacks from a stream that was replaced", () => {
      const first = { close: vi.fn() };
      const second = { close: vi.fn() };
      openNoteEventStreamMock
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second);
      const { connected, start } = useNoteEvents({ onEvent: vi.fn() });
      start();
      const stale = passedHandlers(0);
      stale.onEnd?.();
      vi.advanceTimersByTime(1000);
      passedHandlers(1).onOpen?.();

      stale.onError?.(new Error("late"));
      stale.onEnd?.();
      vi.advanceTimersByTime(60_000);

      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(2);
      expect(connected.value).toBe(true);
      expect(second.close).not.toHaveBeenCalled();
    });

    it("never has two streams open at once across stop and start", () => {
      const first = { close: vi.fn() };
      const second = { close: vi.fn() };
      openNoteEventStreamMock
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second);
      const { start, stop } = useNoteEvents({ onEvent: vi.fn() });
      start();
      passedHandlers(0).onEnd?.();

      stop();
      start();
      vi.advanceTimersByTime(60_000);

      expect(openNoteEventStreamMock).toHaveBeenCalledTimes(2);
      expect(second.close).not.toHaveBeenCalled();
    });
  });
});
