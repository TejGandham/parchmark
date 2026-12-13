/**
 * Drives `uploadAttachment` through the real tus-js-client browser build, with
 * a fake `XMLHttpRequest` standing in for the server and jsdom's
 * `localStorage` holding the resume records. The other test files replace
 * tus-js-client with a stub; this one checks what the library does with the
 * callbacks the service passes it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { uploadAttachment } from "./attachments";
import { ApiError, resetAuthHooks, setAuthHooks } from "./http";

// Under Vitest the bare import resolves to the Node build, which has no URL
// storage and no XHR. The browser build is the one the app bundles.
vi.mock(
  "tus-js-client",
  // @ts-expect-error The browser build has no declaration file of its own;
  // it exports the same API the package's types describe.
  () => import("tus-js-client/lib.esm/browser/index.js"),
);

/**
 * What the fake server answers: a response, a request that fails without an
 * answer, or a request that stays in flight.
 */
type Reply =
  | { status: number; headers?: Record<string, string>; body?: string }
  | "network-error"
  | "no-answer-yet";

interface SentRequest {
  method: string;
  /** Path after `/api`. */
  path: string;
  headers: Record<string, string>;
  bodyBytes: number;
}

/** setImmediate before any fake timers are installed. */
const realSetImmediate = globalThis.setImmediate;

let sent: SentRequest[] = [];
/** Requests whose XHR was aborted, in the order of the abort() calls. */
let abortedRequests: SentRequest[] = [];
let server: (request: SentRequest) => Reply = () => "network-error";

/** The parts of `XMLHttpRequest` the tus browser HTTP stack uses. */
class FakeXMLHttpRequest {
  status = 0;
  responseText = "";
  upload = { onprogress: null as unknown };
  onload: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private method = "";
  private url = "";
  private requestHeaders: Record<string, string> = {};
  private responseHeaders: Record<string, string> = {};
  private aborted = false;
  private request: SentRequest | null = null;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.requestHeaders[name] = value;
  }

  getResponseHeader(name: string): string | null {
    const key = Object.keys(this.responseHeaders).find(
      (candidate) => candidate.toLowerCase() === name.toLowerCase(),
    );
    return key === undefined ? null : this.responseHeaders[key];
  }

  send(body: Blob | null): void {
    const request: SentRequest = {
      method: this.method,
      path: this.url.replace(/^.*\/api/, ""),
      headers: { ...this.requestHeaders },
      bodyBytes: body?.size ?? 0,
    };
    this.request = request;
    sent.push(request);
    realSetImmediate(() => {
      // A real XHR fires neither load nor error after abort().
      if (this.aborted) return;
      const reply = server(request);
      if (reply === "no-answer-yet") return;
      if (reply === "network-error") {
        this.onerror?.(new Event("error"));
        return;
      }
      this.status = reply.status;
      this.responseHeaders = reply.headers ?? {};
      this.responseText = reply.body ?? "";
      this.onload?.();
    });
  }

  abort(): void {
    this.aborted = true;
    if (this.request) abortedRequests.push(this.request);
  }
}

const UPLOAD_PATH = "/notes/n1/attachments/uploads/5";

function created(path = UPLOAD_PATH): Reply {
  return { status: 201, headers: { Location: `/api${path}` } };
}

function offset(value: number, length: number): Reply {
  return {
    status: 200,
    headers: {
      "Upload-Offset": String(value),
      "Upload-Length": String(length),
    },
  };
}

function accepted(value: number): Reply {
  return { status: 204, headers: { "Upload-Offset": String(value) } };
}

function resumeRecords(): Record<string, string | null> {
  return Object.fromEntries(
    Object.keys(localStorage)
      .filter((key) => key.startsWith("tus::"))
      .map((key) => [key, localStorage.getItem(key)]),
  );
}

function methods(): string[] {
  return sent.map((request) => request.method);
}

/** How long, in real time, a test waits for a state before it fails. */
const REAL_WAIT_MS = 4000;

/**
 * Let real I/O (XHR replies, hashing) and fake time run until `ready()` holds.
 * The wait is bounded in real time, not in turns of the event loop: hashing a
 * file is real work on other threads, and a busy machine needs more turns for
 * it than any fixed count allows.
 */
async function until(ready: () => boolean, fakeStepMs = 10): Promise<void> {
  const deadline = Date.now() + REAL_WAIT_MS;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("The awaited state never came.");
    await new Promise((resolve) => realSetImmediate(resolve));
    await vi.advanceTimersByTimeAsync(fakeStepMs);
  }
}

/** Let fake time and real I/O run until `promise` settles. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  await until(() => done, 250);
  return promise;
}

/**
 * The state after the first PATCH got no answer: the offset request that tus
 * tries at once failed too, and the next try waits on its one-second timer.
 */
function waitingForSecondRetry(): boolean {
  return sent.length === 3 && vi.getTimerCount() === 1;
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return settle(promise).then(
    () => {
      throw new Error("The upload was expected to fail.");
    },
    (caught: unknown) => caught,
  );
}

function pdf(content: string, lastModified = 1000): File {
  return new File([content], "report.pdf", {
    type: "application/pdf",
    lastModified,
  });
}

/**
 * Upload `file` to `noteId` while the network drops every request after the
 * creation POST, so a resume record stays behind. Clears the request log.
 */
async function interruptedUpload(file: File, noteId = "n1"): Promise<void> {
  server = (request) =>
    request.method === "POST"
      ? created(`/notes/${noteId}/attachments/uploads/5`)
      : "network-error";
  await failure(uploadAttachment(noteId, file));
  expect(Object.keys(resumeRecords())).toHaveLength(1);
  sent = [];
}

describe("uploadAttachment with the real tus-js-client", () => {
  let token: string | null;
  let refreshWorks: boolean;
  let refreshCalls: number;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);
    localStorage.clear();
    sent = [];
    abortedRequests = [];
    token = "first-token";
    refreshWorks = true;
    refreshCalls = 0;
    setAuthHooks({
      getToken: () => token,
      onRefresh: async () => {
        refreshCalls += 1;
        token = refreshWorks ? "fresh-token" : null;
        return refreshWorks;
      },
    });
  });

  afterEach(() => {
    resetAuthHooks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
  });

  it("continues an interrupted upload from the server's offset without creating a new one, then drops the record", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    server = (request) =>
      request.method === "HEAD" ? offset(2, 4) : accepted(4);

    await settle(uploadAttachment("n1", file));

    expect(methods()).toEqual(["HEAD", "PATCH"]);
    expect(sent[0].path).toBe(UPLOAD_PATH);
    expect(sent[1].headers["Upload-Offset"]).toBe("2");
    expect(sent[1].bodyBytes).toBe(2);
    expect(resumeRecords()).toEqual({});
  });

  it("tries an offset request answered 5xx again and does not restart the upload", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    let heads = 0;
    server = (request) => {
      if (request.method !== "HEAD") return accepted(4);
      heads += 1;
      return heads <= 2 ? { status: 503 } : offset(2, 4);
    };

    await settle(uploadAttachment("n1", file));

    expect(methods()).toEqual(["HEAD", "HEAD", "HEAD", "PATCH"]);
    expect(sent[3].headers["Upload-Offset"]).toBe("2");
  });

  it("ends the upload and keeps the record when an offset request gets 401 and the refresh fails", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    const records = resumeRecords();
    refreshWorks = false;
    server = (request) =>
      request.method === "HEAD" ? { status: 401 } : created();

    const caught = await failure(uploadAttachment("n1", file));

    expect(methods()).toEqual(["HEAD"]);
    expect(refreshCalls).toBe(1);
    expect(resumeRecords()).toEqual(records);
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ status: 401 });
  });

  it("ends the upload with status 403 and keeps the record when every offset request is refused with 403", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    const records = resumeRecords();
    server = (request) =>
      request.method === "HEAD" ? { status: 403 } : created();

    const caught = await failure(uploadAttachment("n1", file));

    expect(methods()).not.toContain("POST");
    expect(methods().every((method) => method === "HEAD")).toBe(true);
    expect(methods().length).toBeGreaterThan(1);
    expect(resumeRecords()).toEqual(records);
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({
      status: 403,
      detail:
        "The upload stopped (HTTP 403). Choose the file again to continue it.",
    });
  });

  it("starts a new upload from zero when the offset request says the upload is gone (404)", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    server = (request) => {
      if (request.method === "HEAD") return { status: 404 };
      if (request.method === "POST")
        return created("/notes/n1/attachments/uploads/9");
      return accepted(4);
    };

    await settle(uploadAttachment("n1", file));

    expect(methods()).toEqual(["HEAD", "POST", "PATCH"]);
    expect(sent[2].path).toBe("/notes/n1/attachments/uploads/9");
    expect(sent[2].headers["Upload-Offset"]).toBe("0");
    expect(sent[2].bodyBytes).toBe(4);
    expect(resumeRecords()).toEqual({});
  });

  it("refreshes once after a PATCH gets 401, asks for the offset, then sends the PATCH with the new token", async () => {
    server = (request) => {
      if (request.method === "POST") return created();
      if (request.method === "HEAD") return offset(0, 4);
      return request.headers.Authorization === "Bearer fresh-token"
        ? accepted(4)
        : { status: 401 };
    };

    const reports: boolean[] = [];

    await settle(
      uploadAttachment("n1", pdf("abcd"), undefined, undefined, (retrying) =>
        reports.push(retrying),
      ),
    );

    // A request repeated after a renewed sign-in is not an interruption.
    expect(reports).toEqual([]);
    expect(refreshCalls).toBe(1);
    expect(methods()).toEqual(["POST", "PATCH", "HEAD", "PATCH"]);
    expect(sent[1].headers.Authorization).toBe("Bearer first-token");
    expect(sent[2].headers.Authorization).toBe("Bearer fresh-token");
    expect(sent[3].headers.Authorization).toBe("Bearer fresh-token");
    expect(sent[3].headers["Upload-Offset"]).toBe("0");
  });

  it("starts a new upload for the same file on another note", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file, "n1");
    server = (request) =>
      request.method === "POST"
        ? created("/notes/n2/attachments/uploads/6")
        : accepted(4);

    await settle(uploadAttachment("n2", file));

    expect(methods()).toEqual(["POST", "PATCH"]);
    expect(sent[0].path).toBe("/notes/n2/attachments/uploads");
  });

  it("starts a new upload for a different file with the same name, type, size and modification time", async () => {
    await interruptedUpload(pdf("abcd"));
    server = (request) => {
      if (request.method === "HEAD") return offset(2, 4);
      if (request.method === "POST")
        return created("/notes/n1/attachments/uploads/7");
      return accepted(4);
    };

    await settle(uploadAttachment("n1", pdf("wxyz")));

    expect(methods()).toEqual(["POST", "PATCH"]);
    expect(sent[1].headers["Upload-Offset"]).toBe("0");
  });

  it("stops on abort: rejects with the signal's reason, keeps the record and sends nothing more", async () => {
    server = (request) =>
      request.method === "POST" ? created() : "network-error";
    const controller = new AbortController();
    const reason = new DOMException("Signed out", "AbortError");

    const upload = uploadAttachment(
      "n1",
      pdf("abcd"),
      undefined,
      controller.signal,
    );
    let outcome: unknown = "pending";
    upload.then(
      () => (outcome = "resolved"),
      (caught: unknown) => (outcome = caught),
    );
    await until(waitingForSecondRetry);
    expect(methods()).toEqual(["POST", "PATCH", "HEAD"]);
    const records = resumeRecords();
    expect(Object.keys(records)).toHaveLength(1);

    controller.abort(reason);
    for (let step = 0; step < 50; step += 1) {
      await new Promise((resolve) => realSetImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(outcome).toBe(reason);
    expect(methods()).toEqual(["POST", "PATCH", "HEAD"]);
    expect(resumeRecords()).toEqual(records);
  });

  it("aborts the request in flight: its XHR is aborted, the record stays and nothing more is sent", async () => {
    server = (request) =>
      request.method === "POST" ? created() : "no-answer-yet";
    const controller = new AbortController();
    const reason = new DOMException("Signed out", "AbortError");
    const upload = uploadAttachment(
      "n1",
      pdf("abcd"),
      undefined,
      controller.signal,
    );
    upload.catch(() => undefined);
    await until(() => sent.length === 2);
    expect(methods()).toEqual(["POST", "PATCH"]);
    expect(abortedRequests).toEqual([]);
    const records = resumeRecords();
    expect(Object.keys(records)).toHaveLength(1);

    controller.abort(reason);
    for (let step = 0; step < 50; step += 1) {
      await new Promise((resolve) => realSetImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1000);
    }

    await expect(upload).rejects.toBe(reason);
    expect(abortedRequests.map((request) => request.method)).toEqual(["PATCH"]);
    expect(methods()).toEqual(["POST", "PATCH"]);
    expect(resumeRecords()).toEqual(records);
  });

  it("sends nothing when the abort lands after a retry has started but before its request", async () => {
    server = (request) =>
      request.method === "POST" ? created() : "network-error";
    const controller = new AbortController();
    const reason = new DOMException("Signed out", "AbortError");
    const upload = uploadAttachment(
      "n1",
      pdf("abcd"),
      undefined,
      controller.signal,
    );
    upload.catch(() => undefined);
    await until(waitingForSecondRetry);

    // Fire the retry timer: tus begins its start() and waits on promises.
    vi.advanceTimersByTime(1000);
    controller.abort(reason);
    for (let step = 0; step < 20; step += 1) {
      await new Promise((resolve) => realSetImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1000);
    }

    await expect(upload).rejects.toBe(reason);
    expect(methods()).toEqual(["POST", "PATCH", "HEAD"]);
  });

  it("rides out a 45-second outage: continues from the stored offset with no new upload and no error", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    let down = true;
    setTimeout(() => (down = false), 45_000);
    server = (request) => {
      if (down) return { status: 503 };
      if (request.method === "HEAD") return offset(2, 4);
      if (request.method === "POST") return created();
      return accepted(4);
    };

    await settle(uploadAttachment("n1", file));

    expect(methods()).not.toContain("POST");
    expect(methods().slice(-2)).toEqual(["HEAD", "PATCH"]);
    expect(sent.at(-1)!.headers["Upload-Offset"]).toBe("2");
    expect(sent.at(-1)!.bodyBytes).toBe(2);
    expect(resumeRecords()).toEqual({});
  });

  it("reports the retry over as soon as the retried offset request is answered, before the PATCH after it", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    let heads = 0;
    server = (request) => {
      if (request.method !== "HEAD") return "no-answer-yet";
      heads += 1;
      return heads === 1 ? { status: 503 } : offset(2, 4);
    };
    const controller = new AbortController();
    const reports: boolean[] = [];

    const upload = uploadAttachment(
      "n1",
      file,
      undefined,
      controller.signal,
      (retrying) => reports.push(retrying),
    );
    upload.catch(() => undefined);
    await until(() => methods().includes("PATCH"));

    expect(methods()).toEqual(["HEAD", "HEAD", "PATCH"]);
    expect(reports).toEqual([true, false]);
    controller.abort(new DOMException("Done", "AbortError"));
  });

  it("reports the retry again when a PATCH fails after a good offset request, and its end at the next good answer", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    let heads = 0;
    let patches = 0;
    server = (request) => {
      if (request.method === "HEAD") {
        heads += 1;
        return heads === 1 ? { status: 503 } : offset(2, 4);
      }
      patches += 1;
      return patches === 1 ? "network-error" : accepted(4);
    };
    const reports: boolean[] = [];

    await settle(
      uploadAttachment("n1", file, undefined, undefined, (retrying) =>
        reports.push(retrying),
      ),
    );

    expect(methods()).toEqual(["HEAD", "HEAD", "PATCH", "HEAD", "PATCH"]);
    expect(reports).toEqual([true, false, true, false]);
  });

  it("reports the retry over when an abort stops the upload during a retry", async () => {
    server = (request) =>
      request.method === "POST" ? created() : "network-error";
    const controller = new AbortController();
    const reports: boolean[] = [];
    const upload = uploadAttachment(
      "n1",
      pdf("abcd"),
      undefined,
      controller.signal,
      (retrying) => reports.push(retrying),
    );
    upload.catch(() => undefined);
    await until(waitingForSecondRetry);
    expect(reports).toEqual([true]);

    controller.abort(new DOMException("Signed out", "AbortError"));

    expect(reports).toEqual([true, false]);
  });

  it("reports the retry over when a retried offset request finds the file already complete", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    let heads = 0;
    server = () => {
      heads += 1;
      return heads === 1 ? { status: 503 } : offset(4, 4);
    };
    const reports: boolean[] = [];

    await settle(
      uploadAttachment("n1", file, undefined, undefined, (retrying) =>
        reports.push(retrying),
      ),
    );

    expect(methods()).toEqual(["HEAD", "HEAD"]);
    expect(reports).toEqual([true, false]);
  });

  it("ends with the existing error and keeps the record after an outage longer than every retry", async () => {
    const file = pdf("abcd");
    await interruptedUpload(file);
    const records = resumeRecords();
    server = () => ({ status: 503 });
    const reports: boolean[] = [];

    const caught = await failure(
      uploadAttachment("n1", file, undefined, undefined, (retrying) =>
        reports.push(retrying),
      ),
    );

    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({
      status: 503,
      detail:
        "The upload stopped (HTTP 503). Choose the file again to continue it.",
    });
    // The first offset request and one more for each of the nine waits.
    expect(methods()).toEqual(Array.from({ length: 10 }, () => "HEAD"));
    expect(resumeRecords()).toEqual(records);
    expect(reports).toEqual([true, false]);
  });

  it("ends with status 0 and keeps the record when no request gets an answer", async () => {
    server = (request) =>
      request.method === "POST" ? created() : "network-error";

    const caught = await failure(uploadAttachment("n1", pdf("abcd")));

    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({
      status: 0,
      detail:
        "The upload could not reach the server. Choose the file again to continue it.",
    });
    // One upload is created; every later try asks for its offset.
    expect(methods().slice(0, 2)).toEqual(["POST", "PATCH"]);
    expect(
      methods()
        .slice(2)
        .every((method) => method === "HEAD"),
    ).toBe(true);
    expect(methods().length).toBeGreaterThan(2);
    expect(Object.keys(resumeRecords())).toHaveLength(1);
  });
});
