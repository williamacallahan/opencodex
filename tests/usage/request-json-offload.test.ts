import { afterAll, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { TurnStringSizes } from "../../src/lib/turn-string-sizes";
import { DuplicateJsonKeyError, readBoundedJsonRequestBody } from "../../src/server/request-decompress";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { OFF_THREAD_PARSE_MIN_BYTES, offThreadParseStateForTests as offThreadParseStats, parseJsonBodyOffThread, setOffThreadWorkerLimitForTests } from "../../src/server/request-json-offload";

const MAX = 64 * 1024 * 1024;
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

async function read(body: Uint8Array, offThread: boolean, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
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
  const readWithSignal = (body: Uint8Array, signal: AbortSignal) =>
    readBoundedJsonRequestBody(post(body), MAX, undefined, { offThread: true, signal });

  test("a request aborted while its job is on the worker rejects at once and its reply is discarded", async () => {
    const before = offThreadParseStats();
    const controller = new AbortController();
    const pending = readWithSignal(large, controller.signal);
    await until(() => offThreadParseStats().inFlight === 1);
    controller.abort(new Error("client gone"));
    await expect(pending).rejects.toThrow("client gone");
    // The worker finishes the job it already holds; nothing is resolved from it.
    await until(() => offThreadParseStats().inFlight === 0);
    expect(offThreadParseStats().offloaded).toBe(before.offloaded);
    expect(offThreadParseStats().posted).toBe(before.posted + 1);
  });

  test("a job queued behind another and aborted before its turn is never posted", async () => {
    setOffThreadWorkerLimitForTests(1);
    try {
      const before = offThreadParseStats();
      const first = new AbortController();
      const second = new AbortController();
      const running = readWithSignal(large, first.signal);
      await until(() => offThreadParseStats().inFlight === 1);
      const waiting = readWithSignal(bytes, second.signal);
      await until(() => offThreadParseStats().queued === 1);
      expect(offThreadParseStats().posted).toBe(before.posted + 1);
      second.abort(new Error("queued client gone"));
      await expect(waiting).rejects.toThrow("queued client gone");
      expect(offThreadParseStats().queued).toBe(0);
      expect(((await running) as { messages: unknown[] }).messages.length).toBeGreaterThan(0);
      expect(offThreadParseStats().posted).toBe(before.posted + 1);
      expect(offThreadParseStats().offloaded).toBe(before.offloaded + 1);
    } finally {
      setOffThreadWorkerLimitForTests(undefined);
    }
  });

  test("concurrent large bodies are posted one at a time when capped and run in parallel across workers by default", async () => {
    setOffThreadWorkerLimitForTests(1);
    try {
      const before = offThreadParseStats();
      const a = readWithSignal(large, new AbortController().signal);
      await until(() => offThreadParseStats().inFlight === 1);
      const b = readWithSignal(bytes, new AbortController().signal);
      await until(() => offThreadParseStats().queued === 1);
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
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor() {
        if (shouldFailSpawn) throw new Error("spawn refused");
      }
      addEventListener() {}
      terminate() {}
      postMessage(data: { id: number; bytes: Uint8Array }) {
        postCount += 1;
        const reply = { id: data.id, ok: true, result: { value: { ok: true }, byteLength: data.bytes.byteLength, stringSizes: [] } };
        if (postCount === 250) {
          holdInFlight = () => this.onmessage?.({ data: reply } as MessageEvent);
        } else {
          queueMicrotask(() => this.onmessage?.({ data: reply } as MessageEvent));
        }
      }
    }

    globalThis.Worker = MockWorker as unknown as typeof Worker;
    setOffThreadWorkerLimitForTests(2);
    try {
      const tiny = new Uint8Array([123, 125]);
      for (let i = 0; i < 249; i++) {
        await parseJsonBodyOffThread(tiny, { maxBytes: 1024 });
      }
      const recyclingJob = parseJsonBodyOffThread(tiny, { maxBytes: 1024 });
      await until(() => holdInFlight !== undefined);

      // Next request sees live slot 1, enters queue, triggers spawnSlot() on slot 2 -> fails -> retryAt backoff.
      shouldFailSpawn = true;
      const beforeInline = offThreadParseStats().inline;
      const queuedBehind = parseJsonBodyOffThread(tiny, { maxBytes: 1024 });
      await until(() => offThreadParseStats().queued === 1);

      // Slot 1 completes its 250th job and recycles to 0 slots while retryAt blocks respawn.
      holdInFlight!();
      expect(await recyclingJob).toBeDefined();
      expect(await queuedBehind).toBeUndefined();
      expect(offThreadParseStats().queued).toBe(0);
      expect(offThreadParseStats().inline).toBe(beforeInline + 1);
    } finally {
      globalThis.Worker = OrigWorker;
      setOffThreadWorkerLimitForTests(undefined);
      stopWorkerNow();
    }
  });
});
