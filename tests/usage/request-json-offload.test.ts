import { afterAll, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { TurnStringSizes } from "../../src/lib/turn-string-sizes";
import { DuplicateJsonKeyError, readBoundedJsonRequestBody } from "../../src/server/request-decompress";
import { OFF_THREAD_PARSE_MIN_BYTES, offThreadParseStats, stopOffThreadParse } from "../../src/server/request-json-offload";

const MAX = 64 * 1024 * 1024;
afterAll(() => stopOffThreadParse());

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
    for (let i = 0; i < 2000 && offThreadParseStats().inFlight === 0; i++) await Bun.sleep(0);
    expect(offThreadParseStats().inFlight).toBe(1);
    stopOffThreadParse();
    const result = await pending;
    expect(result.value).toEqual(JSON.parse(new TextDecoder().decode(large)));
    expect(offThreadParseStats().inline).toBe(before.inline + 1);
    expect(offThreadParseStats().offloaded).toBe(before.offloaded);
  });

  test("a request aborted while its body waits for the worker rejects with the abort reason", async () => {
    const controller = new AbortController();
    const pending = readBoundedJsonRequestBody(post(bytes), MAX, undefined, { offThread: true, signal: controller.signal });
    queueMicrotask(() => controller.abort(new Error("client gone")));
    await expect(pending).rejects.toThrow("client gone");
  });
});
