import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { TurnStringSizes } from "../../src/lib/turn-string-sizes";
import { decodeRequestBody, DuplicateJsonKeyError, MAX_DECOMPRESSED_BODY_BYTES, readBoundedJsonRequestBody } from "../../src/server/request-decompress";
import { didRunOptionalShutdownHooks, resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { parseJsonBodyBytes } from "../../src/server/json-body-parse";
import { createInboundBodyBudget, INBOUND_BODY_QUEUE_TIMEOUT_MS } from "../../src/server/inbound-body-budget";
import { requestPreparationMetrics, MAX_CONFIGURABLE_INBOUND_BODY_BYTES, RequestBodyUploadTimeoutError, setRequestBodyUploadTimeoutsForTests } from "../../src/server/request-decompress";
import { OFF_THREAD_PARSE_MIN_BYTES, offThreadParseStateForTests as offThreadParseStats, parseJsonBodyOffThread, setOffThreadWorkerLimitForTests, type JsonParseJob, type JsonParseReply } from "../../src/server/request-json-offload";

const MAX = 64 * 1024 * 1024;
const parseOptions = { allowEmpty: false, rejectDuplicateTopLevelKeys: false, collectSizes: false };
// A preceding lifecycle test may have shut down its proxy, including the process-wide worker pool.
beforeAll(() => { if (didRunOptionalShutdownHooks()) resetOptionalShutdownHooksForTests(); });
afterAll(() => { runOptionalShutdownHooks(); resetOptionalShutdownHooksForTests(); });

/** Stop the worker through the shutdown hook, then let a new one start. */
function stopWorkerNow(): void {
  runOptionalShutdownHooks();
  resetOptionalShutdownHooksForTests();
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 5000 && !done(); i++) await Bun.sleep(1);
  expect(done()).toBe(true);
}

/** A Messages-shaped body of at least `minBytes` with large, escaped, non-ASCII and numeric content. */
function messagesBody(minBytes: number): Record<string, unknown> {
  const messages: unknown[] = [];
  let size = 0;
  for (let i = 0; size < minBytes; i++) {
    const text = `turn ${i} ` + "héllo \"quoted\" 日本語 ".repeat(200) + String(i);
    messages.push({ role: i % 2 ? "assistant" : "user", content: [{ type: "text", text, n: 1e21, z: -0 }] });
    size += text.length + 60;
  }
  return { model: "claude-x", max_tokens: 1, messages };
}

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/v1/messages", { method: "POST", body, headers });
}

async function read(body: Uint8Array<ArrayBuffer>, offThread: boolean, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const budget = createTranslatorBudget();
  const sizes = TurnStringSizes.open(budget);
  const wire: number[] = [];
  const value = await readBoundedJsonRequestBody(post(body, headers), MAX, budget, {
    offThread, sizes, onRead: bytes => wire.push(bytes), ...extra,
  });
  const snapshot = budget.snapshot();
  budget.dispose();
  return { value, wire, sizes: sizes.snapshot(), snapshot };
}

describe("large JSON request bodies parse off the serving thread", () => {
  // JSON.stringify writes -0 as 0, so spell it out to prove the sign survives the worker hand-off.
  const bytes = new TextEncoder().encode(JSON.stringify(messagesBody(OFF_THREAD_PARSE_MIN_BYTES + 4096)).replaceAll('"z":0', '"z":-0'));

  test("a large body goes through the worker and matches the inline parse, size table and accounting", async () => {
    expect(bytes.byteLength).toBeGreaterThanOrEqual(OFF_THREAD_PARSE_MIN_BYTES);
    const before = offThreadParseStats();
    const inline = await read(bytes, false);
    expect(offThreadParseStats()).toEqual(before);
    const offloaded = await read(bytes, true);
    expect(offThreadParseStats().offloaded).toBe(before.offloaded + 1);
    expect(offloaded.value).toEqual(inline.value);
    expect(Object.is(((offloaded.value as any).messages[0].content[0] as any).z, -0)).toBe(true);
    expect(offloaded.wire).toEqual(inline.wire);
    expect(offloaded.sizes).toEqual(inline.sizes);
    expect(offloaded.sizes.length).toBeGreaterThan(0);
    expect(offloaded.snapshot.highWaterBytes).toBeGreaterThanOrEqual(inline.snapshot.highWaterBytes);
  });

  test("a compressed large body and a retained wire copy survive the hand-off", async () => {
    const retained: Uint8Array[] = [];
    const { value } = await read(gzipSync(bytes), true, { retainWire: (wire: Uint8Array) => retained.push(wire) }, { "content-encoding": "gzip" });
    expect(value).toEqual(JSON.parse(new TextDecoder().decode(bytes)));
    expect(retained).toHaveLength(1);
    const plain: Uint8Array[] = [];
    const before = offThreadParseStats().offloaded;
    await read(bytes, true, { retainWire: (wire: Uint8Array) => plain.push(wire) });
    expect(offThreadParseStats().offloaded).toBe(before + 1);
    expect(plain[0]!.byteLength).toBe(bytes.byteLength);
    expect(plain[0]!.every((byte, i) => byte === bytes[i])).toBe(true);
  });

  test("invalid JSON and a repeated top-level key keep their inline errors", async () => {
    const broken = new Uint8Array(bytes.byteLength);
    broken.set(bytes);
    broken[broken.byteLength - 1] = 0x7d;
    broken[broken.byteLength - 2] = 0x2c;
    const inlineError = await read(broken, false).then(() => undefined, error => error);
    const offError = await read(broken, true).then(() => undefined, error => error);
    expect(inlineError).toBeInstanceOf(SyntaxError);
    expect(offError).toBeInstanceOf(SyntaxError);
    expect((offError as Error).message).toBe((inlineError as Error).message);

    const text = new TextDecoder().decode(bytes);
    const repeated = new TextEncoder().encode(`${text.slice(0, -1)},"model":"again"}`);
    const duplicate = await read(repeated, true, { rejectDuplicateTopLevelKeys: true }).then(() => undefined, error => error);
    expect(duplicate).toBeInstanceOf(DuplicateJsonKeyError);
    expect((duplicate as DuplicateJsonKeyError).key).toBe("model");
  });

  test("an empty large body honors the empty-body fallback only when asked", async () => {
    const blanks = new TextEncoder().encode(" ".repeat(OFF_THREAD_PARSE_MIN_BYTES + 1));
    expect((await read(blanks, true, { emptyBodyFallback: { empty: true } })).value).toEqual({ empty: true });
    expect(await read(blanks, true).then(() => undefined, error => error)).toBeInstanceOf(SyntaxError);
  });

  test("small bodies and bodies that opt out stay on the serving thread", async () => {
    const small = new TextEncoder().encode(JSON.stringify({ model: "m", messages: [] }));
    const before = offThreadParseStats();
    expect((await read(small, true)).value).toEqual({ model: "m", messages: [] });
    await read(bytes, false);
    expect(offThreadParseStats()).toEqual(before);
  });

  test("a cancelled native decode keeps its reservation until the codec settles", async () => {
    const budget = createInboundBodyBudget(MAX);
    const controller = new AbortController();
    const lease = await budget.acquire(MAX, controller.signal);
    const wire = gzipSync(bytes);
    const reading = decodeRequestBody(wire, "gzip", MAX, controller.signal, () => lease ?? undefined)
      .catch(error => error);
    await Promise.resolve(); // The native codec has started; its completion requires a later turn.
    controller.abort(new Error("reader disconnected"));
    expect(await reading).toBe(controller.signal.reason);
    expect(budget.snapshot().reservedBytes).toBe(MAX);
    const next = await budget.acquire(MAX, new AbortController().signal, 3000);
    expect(next).not.toBeNull();
    next?.release();
    expect(budget.snapshot().reservedBytes).toBe(0);
  });

  test("large uploads waiting for parse space stop pulling without blocking independent codecs", async () => {
    const chunk = new Uint8Array(OFF_THREAD_PARSE_MIN_BYTES).fill(32);
    const hold = (signal: AbortSignal) => {
      const atCapacity = Promise.withResolvers<void>();
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (++pulls === 1) controller.enqueue(chunk);
        else atCapacity.resolve();
      } }, { highWaterMark: 0 });
      const result = readBoundedJsonRequestBody(post(body), MAX_DECOMPRESSED_BODY_BYTES, undefined,
        { offThread: true, signal }).catch(error => error);
      return { result, reading: atCapacity.promise, pulls: () => pulls };
    };
    const cancel = new AbortController();
    const first = hold(cancel.signal), second = hold(cancel.signal);
    const third = new AbortController();
    try {
      await Promise.all([first.reading, second.reading]);
      const waiting = hold(third.signal);
      for (const [coding, wire] of [["gzip", gzipSync(Buffer.from('"ok"'))], ["zstd", Bun.zstdCompressSync(Buffer.from('"ok"'))]] as const) {
        const tiny = await readBoundedJsonRequestBody(post(Uint8Array.from(wire), { "content-encoding": coding }),
          MAX_DECOMPRESSED_BODY_BYTES, undefined, { offThread: true, signal: AbortSignal.timeout(1000) });
        expect(tiny).toBe("ok");
      }
      expect(waiting.pulls()).toBe(1);
      third.abort(new Error("queued upload cancelled"));
      expect(await waiting.result).toBe(third.signal.reason);
    } finally {
      third.abort();
      cancel.abort();
      await Promise.all([first.result, second.result]);
    }
  });

  for (const queue of ["identity", "parse"] as const) {
    test(`an expired ${queue} reservation reports its own stage, not a stalled wire`, async () => {
      const controller = new AbortController();
      const input = queue === "identity" ? new Uint8Array(OFF_THREAD_PARSE_MIN_BYTES).fill(32) : gzipSync(Buffer.from('"ok"'));
      const readBody = () => readBoundedJsonRequestBody(post(input, queue === "parse" ? { "content-encoding": "gzip" } : {}),
        MAX_CONFIGURABLE_INBOUND_BODY_BYTES, undefined, { offThread: true, signal: controller.signal }).catch(error => error);
      // Let both readers reach admission before the native codec can finish on a later event-loop turn.
      jest.useFakeTimers();
      setRequestBodyUploadTimeoutsForTests(2 * INBOUND_BODY_QUEUE_TIMEOUT_MS, 2 * INBOUND_BODY_QUEUE_TIMEOUT_MS);
      const holder = readBody(), waiter = readBody();
      try {
        const depth = () => requestPreparationMetrics()[`${queue}_queued_requests`];
        for (let step = 0; step < 40 && depth() === 0; step++) await Promise.resolve();
        expect(depth()).toBe(1);
        jest.advanceTimersByTime(INBOUND_BODY_QUEUE_TIMEOUT_MS + 1);
        expect(depth()).toBe(0);
        const error = await waiter;
        expect(error).toBeInstanceOf(RequestBodyUploadTimeoutError);
        expect(error).toMatchObject({ stage: `${queue}-admission` });
      } finally {
        setRequestBodyUploadTimeoutsForTests(undefined);
        jest.useRealTimers();
        controller.abort();
        await Promise.all([holder, waiter]);
        await until(() => requestPreparationMetrics().codec_active === 0);
      }
    });
  }

  test("a worker stopped mid-job falls back to the serving thread with the same result", async () => {
    const large = new TextEncoder().encode(JSON.stringify(messagesBody(8 * 1024 * 1024)));
    const before = offThreadParseStats();
    const pending = read(large, true);
    await until(() => offThreadParseStats().inFlight === 1);
    stopWorkerNow();
    const result = await pending;
    expect(result.value).toEqual(JSON.parse(new TextDecoder().decode(large)));
    expect(offThreadParseStats().inline).toBe(before.inline + 1);
    expect(offThreadParseStats().offloaded).toBe(before.offloaded);
  });

  const large = new TextEncoder().encode(JSON.stringify(messagesBody(8 * 1024 * 1024)));
  const readWithSignal = (body: Uint8Array<ArrayBuffer>, signal: AbortSignal) =>
    readBoundedJsonRequestBody(post(body), MAX, undefined, { offThread: true, signal });

  test("a request aborted while its job is on the worker rejects at once and its reply is discarded", async () => {
    const before = offThreadParseStats();
    const controller = new AbortController();
    const pending = readWithSignal(large, controller.signal);
    await until(() => offThreadParseStats().inFlight === 1);
    controller.abort(new Error("client gone"));
    expect(await pending.catch(error => error)).toBe(controller.signal.reason);
    // The worker finishes the job it already holds; nothing is resolved from it.
    await until(() => offThreadParseStats().inFlight === 0);
    expect(offThreadParseStats().offloaded).toBe(before.offloaded);
    expect(offThreadParseStats().posted).toBe(before.posted + 1);
  });

  test("queued head, middle and tail aborts never post and surviving parses finish in FIFO order", async () => {
    stopWorkerNow();
    setOffThreadWorkerLimitForTests(1);
    try {
      const before = offThreadParseStats();
      const encoder = new TextEncoder();
      const finishOrder: unknown[] = [];
      const submit = (label: string, signal?: AbortSignal) =>
        parseJsonBodyOffThread(encoder.encode(JSON.stringify(label)), parseOptions, signal).then(reply => {
          finishOrder.push(reply && !reply.empty ? reply.value : undefined);
        });
      const head = new AbortController();
      const middle = new AbortController();
      const tail = new AbortController();

      // Submit and abort in one event-loop turn, before any worker reply can release the slot.
      const running = submit("running");
      const dropHead = submit("head", head.signal);
      const first = submit("first");
      const dropMiddle = submit("middle", middle.signal);
      const second = submit("second");
      const dropTail = submit("tail", tail.signal);
      expect(offThreadParseStats().queued).toBe(5);
      expect(offThreadParseStats().posted).toBe(before.posted + 1);
      const reason = new Error("queued client gone");
      const dropped = Promise.allSettled([dropHead, dropMiddle, dropTail]);
      for (const controller of [head, middle, tail]) controller.abort(reason);
      expect(offThreadParseStats().queued).toBe(2);
      const last = submit("last");
      for (const outcome of await dropped) expect(outcome).toEqual({ status: "rejected", reason });
      await Promise.all([running, first, second, last]);
      expect(finishOrder).toEqual(["running", "first", "second", "last"]);
      expect(offThreadParseStats().queued).toBe(0);
      expect(offThreadParseStats().posted).toBe(before.posted + 4);
      expect(offThreadParseStats().offloaded).toBe(before.offloaded + 4);
    } finally {
      setOffThreadWorkerLimitForTests(undefined);
    }
  });

  test("concurrent large bodies are posted one at a time when capped and run in parallel across workers by default", async () => {
    stopWorkerNow();
    setOffThreadWorkerLimitForTests(1);
    try {
      const before = offThreadParseStats();
      // Submit both jobs in one event-loop turn so the worker cannot finish `a`
      // before `b` enters the queue under parallel test-suite load.
      const a = parseJsonBodyOffThread(large, parseOptions);
      const b = parseJsonBodyOffThread(bytes, parseOptions);
      expect(offThreadParseStats().inFlight).toBe(1);
      expect(offThreadParseStats().queued).toBe(1);
      expect(offThreadParseStats().posted).toBe(before.posted + 1);
      await Promise.all([a, b]);
      expect(offThreadParseStats().posted).toBe(before.posted + 2);
      expect(offThreadParseStats().offloaded).toBe(before.offloaded + 2);
    } finally {
      setOffThreadWorkerLimitForTests(undefined);
    }

    const beforeParallel = offThreadParseStats();
    const p1 = readWithSignal(large, new AbortController().signal);
    const p2 = readWithSignal(bytes, new AbortController().signal);
    const p3 = readWithSignal(bytes, new AbortController().signal);
    const results = await Promise.all([p1, p2, p3]);
    expect(results).toHaveLength(3);
    expect(offThreadParseStats().offloaded).toBe(beforeParallel.offloaded + 3);
  });

  test("keeps bodies below the 4 MiB threshold inline even when offThread is enabled", async () => {
    expect(OFF_THREAD_PARSE_MIN_BYTES).toBe(4 * 1024 * 1024);
    const small = new TextEncoder().encode(JSON.stringify(messagesBody(1024 * 1024)));
    expect(small.byteLength).toBeLessThan(OFF_THREAD_PARSE_MIN_BYTES);
    const before = offThreadParseStats();
    const parsed = await read(small, true);
    expect(parsed.value).toEqual(JSON.parse(new TextDecoder().decode(small)));
    expect(offThreadParseStats()).toEqual(before);
  });

  test("queued jobs fall back inline instead of hanging if the last worker recycles during spawn backoff", async () => {
    stopWorkerNow();
    const OrigWorker = globalThis.Worker;
    let shouldFailSpawn = false;
    let holdInFlight: (() => void) | undefined;
    let postCount = 0;

    class MockWorker {
      onmessage: ((event: MessageEvent<JsonParseReply>) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor() {
        if (shouldFailSpawn) throw new Error("spawn refused");
      }
      addEventListener() {}
      terminate() {}
      postMessage({ id, bytes, request }: JsonParseJob) {
        postCount += 1;
        const reply: JsonParseReply = { id, ok: true, result: parseJsonBodyBytes(bytes, request) };
        const deliver = () => this.onmessage?.(new MessageEvent("message", { data: reply }));
        if (postCount === 250) holdInFlight = deliver;
        else queueMicrotask(deliver);
      }
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;
    setOffThreadWorkerLimitForTests(2);
    try {
      const tiny = new Uint8Array([123, 125]);
      for (let i = 0; i < 249; i++) {
        await parseJsonBodyOffThread(tiny, parseOptions);
      }
      const recyclingJob = parseJsonBodyOffThread(tiny, parseOptions);
      await until(() => holdInFlight !== undefined);

      // The waiting requests cannot start a second worker during spawn backoff.
      shouldFailSpawn = true;
      const beforeInline = offThreadParseStats().inline;
      const queuedFirst = parseJsonBodyOffThread(tiny, parseOptions);
      const queuedSecond = parseJsonBodyOffThread(tiny, parseOptions);
      expect(offThreadParseStats().queued).toBe(2);

      // Slot 1 completes its 250th job and recycles to 0 slots while retryAt blocks respawn.
      holdInFlight!();
      expect(await recyclingJob).toEqual({ empty: false, textBytes: 2, parsedBytes: 2, sizes: [], value: {} });
      expect(await Promise.all([queuedFirst, queuedSecond])).toEqual([undefined, undefined]);
      expect(offThreadParseStats().queued).toBe(0);
      expect(offThreadParseStats().inline).toBe(beforeInline + 2);
    } finally {
      globalThis.Worker = OrigWorker;
      setOffThreadWorkerLimitForTests(undefined);
      stopWorkerNow();
    }
  });
});
