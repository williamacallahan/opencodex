import { describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { resetRuntimeTelemetryForTests, snapshotRuntimeTelemetryCounters } from "../../src/lib/runtime-telemetry-store";
import { jsonUtf8Bytes } from "../../src/lib/json-byte-size";
import { countCjk } from "../../src/lib/token-estimate";
import { TurnStringSizes } from "../../src/lib/turn-string-sizes";
import {
  DecompressedBodyTooLargeError,
  decodeRequestBody,
  MAX_CONCURRENT_DECODES,
  describeInboundBodyRefusal,
  MAX_DECOMPRESSED_BODY_BYTES,
  MAX_CONFIGURABLE_INBOUND_BODY_BYTES,
  MIN_CONFIGURABLE_INBOUND_BODY_BYTES,
  readBoundedJsonRequestBody,
  readBoundedStrictMessagesBody,
  readJsonRequestBody,
  resolveInboundBodyLimitBytes,
  UnsupportedContentEncodingError,
} from "../../src/server/request-decompress";
import { markAdmittedHttpBody } from "../../src/server/inbound-body-budget";
import { MANAGEMENT_JSON_BODY_MAX_BYTES } from "../../src/server/management/body";
import { OCCUPIED_DECODE_SLOT_BYTES, occupyEveryDecodeSlot } from "../helpers/decode-slots";
import { handleManagementAPI } from "../../src/server/management-api";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { decodeRequestErrorResponse } from "../../src/server/responses/core";
import { serializedJsonByteLength } from "../../src/server/json-serialized-bytes";
import type { OcxConfig } from "../../src/types";

const PAYLOAD = { model: "gpt-5.5", input: "hello", stream: true };
const PAYLOAD_BYTES = new TextEncoder().encode(JSON.stringify(PAYLOAD));

async function captureBodyTooLarge(run: () => unknown): Promise<DecompressedBodyTooLargeError> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof DecompressedBodyTooLargeError)) throw error;
    return error;
  }
  throw new Error("Expected body admission to reject");
}

async function expectBodyLimitResponse(error: DecompressedBodyTooLargeError, message: string): Promise<void> {
  expect(error.message).toBe(message);
  expect(message.length).toBeLessThan(200);
  // The thrown message carries measurement provenance for the log; the client-facing message
  // is the operator-directed one, and the two are deliberately not the same string (#3573).
  const clientMessage = describeInboundBodyRefusal(error);
  for (const label of ["responses", "responses-compact"]) {
    const response = decodeRequestErrorResponse(error, label);
    expect(response.status).toBe(413);
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.json()).toEqual({
      error: { message: clientMessage, type: "invalid_request_error", code: "inbound_body_too_large" },
    });
  }
}

interface TrackedBodyStats {
  pulls: number;
  cancelled: number;
  sentinelPulled: boolean;
}

function trackedBodyStream(
  chunks: readonly Uint8Array[],
  options: {
    sentinel?: Uint8Array;
    cancel?: (reason: unknown) => void | Promise<void>;
  } = {},
): { body: ReadableStream<Uint8Array>; stats: TrackedBodyStats } {
  const pending = [...chunks];
  const stats: TrackedBodyStats = { pulls: 0, cancelled: 0, sentinelPulled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      stats.pulls += 1;
      const chunk = pending.shift();
      if (!chunk) {
        controller.close();
        return;
      }
      if (chunk === options.sentinel) stats.sentinelPulled = true;
      controller.enqueue(chunk);
    },
    cancel(reason) {
      stats.cancelled += 1;
      return options.cancel?.(reason);
    },
  }, { highWaterMark: 0 });
  return { body, stats };
}

describe("body phase telemetry", () => {
  test("separates a delayed receive from JSON preparation and omits unfinished phases", async () => {
    resetRuntimeTelemetryForTests();
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      let finish!: () => void;
      const body = new ReadableStream<Uint8Array>({
        start(controller) { finish = () => { controller.enqueue(PAYLOAD_BYTES); controller.close(); }; },
      });
      const incoming = new Request("http://localhost/", { method: "POST", body });
      markAdmittedHttpBody(incoming);
      const pending = readBoundedJsonRequestBody(incoming, 1024);
      now = 3000;
      finish();
      expect(await pending).toEqual(PAYLOAD);
      const success = snapshotRuntimeTelemetryCounters().bodyPhaseDuration;
      expect(success.wire_receive.count).toBe(1);
      expect(success.wire_receive.sum).toBe(3);
      expect(success.json_prepare.count).toBe(1);
      expect(success.json_prepare.sum).toBe(0);
      expect(success.content_decode.count).toBe(0);

      const abort = new AbortController();
      const stalled = new ReadableStream<Uint8Array>({ start() {} });
      const stalledUpload = new Request("http://localhost/", { method: "POST", body: stalled });
      markAdmittedHttpBody(stalledUpload);
      const aborted = readBoundedJsonRequestBody(stalledUpload, 1024, undefined, { signal: abort.signal });
      abort.abort(new Error("cancelled"));
      await expect(aborted).rejects.toThrow("cancelled");
      expect(snapshotRuntimeTelemetryCounters().bodyPhaseDuration).toEqual(success);

      const syntheticRetry = new Request("http://localhost/", { method: "POST", body: PAYLOAD_BYTES });
      expect(await readBoundedJsonRequestBody(syntheticRetry, 1024)).toEqual(PAYLOAD);
      expect(snapshotRuntimeTelemetryCounters().bodyPhaseDuration).toEqual(success);

      const compressed = new Uint8Array(gzipSync(PAYLOAD_BYTES));
      const compressedUpload = new Request("http://localhost/", { method: "POST", headers: { "content-encoding": "gzip" }, body: compressed });
      markAdmittedHttpBody(compressedUpload);
      expect(await readBoundedJsonRequestBody(compressedUpload, 8 * 1024 * 1024, undefined, { offThread: true })).toEqual(PAYLOAD);
      const phases = snapshotRuntimeTelemetryCounters().bodyPhaseDuration;
      expect(phases.content_decode.count).toBe(1);
      expect(phases.codec_wait.count).toBe(1);
      expect(phases.identity_wait.count).toBe(0);
      expect(phases.parse_wait.count).toBe(1);
      expect(phases.parse_resume.count).toBe(1);
      expect(phases.json_prepare.count).toBe(2);
    } finally {
      clock.mockRestore();
      resetRuntimeTelemetryForTests();
    }
  });
});

describe("DecompressedBodyTooLargeError", () => {
  test("preserves one- and two-argument constructors without guessing measurement provenance", async () => {
    const legacy = new DecompressedBodyTooLargeError(268435457);
    expect(legacy).toMatchObject({ bytes: 268435457, limit: 268435456, measurement: null });
    await expectBodyLimitResponse(legacy, "Decompressed request body exceeds 268435456 bytes");
    const custom = new DecompressedBodyTooLargeError(6, 5);
    expect(custom).toMatchObject({ bytes: 6, limit: 5, measurement: null });
    await expectBodyLimitResponse(custom, "Decompressed request body exceeds 5 bytes");
  });

  test("keeps untyped categories and non-finite numbers out of the message", async () => {
    const untyped: DecompressedBodyTooLargeError = Reflect.construct(DecompressedBodyTooLargeError, [
      6, 5, "private-header-context window".repeat(100),
    ]);
    expect(untyped.measurement).toBeNull();
    await expectBodyLimitResponse(untyped, "Decompressed request body exceeds 5 bytes");
    for (const bytes of [NaN, Infinity, -Infinity, -1]) {
      const error = new DecompressedBodyTooLargeError(bytes, 5, "declared_wire");
      await expectBodyLimitResponse(error, "Decompressed request body exceeds 5 bytes");
    }
    for (const limit of [NaN, Infinity, -Infinity]) {
      const error = new DecompressedBodyTooLargeError(6, limit, "declared_wire");
      await expectBodyLimitResponse(error, "Decompressed request body exceeds unknown bytes");
    }
    const huge = new DecompressedBodyTooLargeError(Number.MAX_VALUE, 5, "declared_wire");
    await expectBodyLimitResponse(huge,
      "Decompressed request body exceeds 5 bytes [measurement=declared_wire; bytes=1.7976931348623157e+308]");
  });
});

describe("decodeRequestBody", () => {
  test("passes identity and absent encodings through untouched", async () => {
    expect((await decodeRequestBody(PAYLOAD_BYTES, null))).toBe(PAYLOAD_BYTES);
    expect((await decodeRequestBody(PAYLOAD_BYTES, ""))).toBe(PAYLOAD_BYTES);
    expect((await decodeRequestBody(PAYLOAD_BYTES, "identity"))).toBe(PAYLOAD_BYTES);
  });

  test("allows identity bodies exactly at the shared byte cap", async () => {
    const exact = new Uint8Array(MAX_DECOMPRESSED_BODY_BYTES);
    expect((await decodeRequestBody(exact, "identity"))).toBe(exact);
    expect((await decodeRequestBody(exact, null))).toBe(exact);
  });

  test("rejects identity bodies over the shared byte cap", async () => {
    const over = new Uint8Array(MAX_DECOMPRESSED_BODY_BYTES + 1);
    await expect(decodeRequestBody(over, "identity")).rejects.toThrow(DecompressedBodyTooLargeError);
    await expect(decodeRequestBody(over, null)).rejects.toThrow(DecompressedBodyTooLargeError);
  });

  test("round-trips zstd (the codex enable_request_compression encoding)", async () => {
    const compressed = Bun.zstdCompressSync(PAYLOAD_BYTES);
    expect(new TextDecoder().decode((await decodeRequestBody(compressed, "zstd")))).toBe(JSON.stringify(PAYLOAD));
  });

  test("round-trips gzip and x-gzip", async () => {
    const compressed = Bun.gzipSync(PAYLOAD_BYTES);
    expect(new TextDecoder().decode((await decodeRequestBody(compressed, "gzip")))).toBe(JSON.stringify(PAYLOAD));
    expect(new TextDecoder().decode((await decodeRequestBody(compressed, "x-gzip")))).toBe(JSON.stringify(PAYLOAD));
  });

  test("round-trips Brotli and bounds inflated output", async () => {
    const compressed = brotliCompressSync(PAYLOAD_BYTES);
    expect(new TextDecoder().decode((await decodeRequestBody(compressed, "br")))).toBe(JSON.stringify(PAYLOAD));
    await expect(decodeRequestBody(compressed, "br", PAYLOAD_BYTES.length - 1)).rejects.toThrow(DecompressedBodyTooLargeError);
  });

  for (const [label, compress] of [["wrapped", deflateSync], ["raw", deflateRawSync], ["Bun raw", (input: Uint8Array<ArrayBuffer>) => Bun.deflateSync(input)]] as const) {
    test(`round-trips ${label} deflate`, async () => {
      expect(new TextDecoder().decode((await decodeRequestBody(compress(PAYLOAD_BYTES), "deflate")))).toBe(JSON.stringify(PAYLOAD));
    });
  }

  test("is case/whitespace tolerant on the encoding token", async () => {
    const compressed = Bun.zstdCompressSync(PAYLOAD_BYTES);
    expect(new TextDecoder().decode((await decodeRequestBody(compressed, "  ZSTD ")))).toBe(JSON.stringify(PAYLOAD));
  });

  test("rejects unknown and multi-codings instead of guessing", async () => {
    await expect(decodeRequestBody(PAYLOAD_BYTES, "unknown-coding")).rejects.toThrow(UnsupportedContentEncodingError);
    await expect(decodeRequestBody(PAYLOAD_BYTES, "zstd, gzip")).rejects.toThrow(UnsupportedContentEncodingError);
  });

  test("throws on garbage compressed input", async () => {
    await expect(decodeRequestBody(new TextEncoder().encode("not zstd"), "zstd")).rejects.toThrow();
  });

  test("caps decompressed size", async () => {
    // A highly compressible body larger than the cap after inflation.
    const big = new Uint8Array(MAX_DECOMPRESSED_BODY_BYTES + 1024);
    const compressed = Bun.zstdCompressSync(big);
    await expect(decodeRequestBody(compressed, "zstd")).rejects.toThrow(DecompressedBodyTooLargeError);
  });

  test("reports exact identity size at the decoder boundary", async () => {
    for (const encoding of [null, "", "identity"]) {
      const error = await captureBodyTooLarge(() => decodeRequestBody(Uint8Array.of(1, 2, 3, 4, 5, 6), encoding, 5));
      expect(error).toMatchObject({ bytes: 6, limit: 5, measurement: "decoded_exact" });
      await expectBodyLimitResponse(error, "Decompressed request body exceeds 5 bytes [measurement=decoded_exact; bytes=6]");
    }
  });

  test("aborts DURING inflation and reports only a decoded lower bound for every codec", async () => {
    // Review finding (PR #96): the cap must fire inside zlib, not after full allocation.
    // A small injected cap keeps the test cheap while exercising the exact
    // ERR_BUFFER_TOO_LARGE -> DecompressedBodyTooLargeError path.
    const CAP = 1024;
    const inflates64k = new Uint8Array(64 * 1024);
    for (const [encoding, compressed] of [
      ["zstd", Bun.zstdCompressSync(inflates64k)],
      ["gzip", Bun.gzipSync(inflates64k)],
      ["x-gzip", Bun.gzipSync(inflates64k)],
      ["deflate", deflateSync(inflates64k)],
      ["deflate", deflateRawSync(inflates64k)],
      ["deflate", Bun.deflateSync(inflates64k)],
      ["br", brotliCompressSync(inflates64k)],
    ] as const) {
      expect(compressed.byteLength).toBeLessThan(CAP);
      // Exercise the streaming reader too: these invalid-JSON bytes must be
      // rejected by inflation before text decoding or JSON parsing.
      const req = new Request("http://localhost/v1/responses/compact", {
        method: "POST", headers: { "content-encoding": encoding }, body: Uint8Array.from(compressed),
      });
      const error = await captureBodyTooLarge(() => readBoundedJsonRequestBody(req, CAP));
      expect(error).toMatchObject({ bytes: 1025, limit: 1024, measurement: "decoded_lower_bound" });
      await expectBodyLimitResponse(error,
        "Decompressed request body exceeds 1024 bytes [measurement=decoded_lower_bound; bytes=1025]");
    }
  });

  test("injected cap still admits bodies within the limit", async () => {
    const CAP = 1024 * 1024;
    const compressed = Bun.zstdCompressSync(PAYLOAD_BYTES);
    expect(new TextDecoder().decode((await decodeRequestBody(compressed, "zstd", CAP)))).toBe(JSON.stringify(PAYLOAD));
  });

  test("decodes image-heavy bodies that exceed the old 64MB cap (regression)", async () => {
    // The reported "Invalid JSON body" failure: ~12 screenshots inflate past the former 64MB cap.
    // 100MB is over the old limit and under the current one, so it must now decode.
    const OLD_CAP = 64 * 1024 * 1024;
    const between = new Uint8Array(OLD_CAP + 36 * 1024 * 1024); // ~100MB, < MAX_DECOMPRESSED_BODY_BYTES
    expect(between.byteLength).toBeGreaterThan(OLD_CAP);
    expect(between.byteLength).toBeLessThan(MAX_DECOMPRESSED_BODY_BYTES);
    const compressed = Bun.zstdCompressSync(between);
    expect((await decodeRequestBody(compressed, "zstd")).byteLength).toBe(between.byteLength);
  });
});

describe("configurable inbound body limit (Issue #3573)", () => {
  test("an unconfigured proxy keeps the 256 MiB default", () => {
    expect(resolveInboundBodyLimitBytes(undefined)).toBe(MAX_DECOMPRESSED_BODY_BYTES);
    expect(resolveInboundBodyLimitBytes(0)).toBe(MAX_DECOMPRESSED_BODY_BYTES);
    // A hand edit the schema degraded, or a config built without the schema at all.
    expect(resolveInboundBodyLimitBytes(-1)).toBe(MAX_DECOMPRESSED_BODY_BYTES);
    expect(resolveInboundBodyLimitBytes(Number.NaN)).toBe(MAX_DECOMPRESSED_BODY_BYTES);
    expect(resolveInboundBodyLimitBytes(Number.POSITIVE_INFINITY)).toBe(MAX_DECOMPRESSED_BODY_BYTES);
  });

  test("the opt-in raises the limit for the 922k-context case", () => {
    // The value #3573 asked for: 512 MiB, which is also the ceiling.
    expect(resolveInboundBodyLimitBytes(512 * 1024 * 1024)).toBe(512 * 1024 * 1024);
    expect(resolveInboundBodyLimitBytes(300 * 1024 * 1024)).toBe(300 * 1024 * 1024);
    expect(resolveInboundBodyLimitBytes(300 * 1024 * 1024)).toBeGreaterThan(MAX_DECOMPRESSED_BODY_BYTES);
  });

  test("the ceiling is a hard bound, not a suggestion", () => {
    // An unbounded inbound cap is a memory DoS: the reader materializes the body several
    // times over, so no configured value may exceed the ceiling.
    for (const requested of [
      MAX_CONFIGURABLE_INBOUND_BODY_BYTES + 1,
      4 * 1024 * 1024 * 1024,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(resolveInboundBodyLimitBytes(requested)).toBe(MAX_CONFIGURABLE_INBOUND_BODY_BYTES);
    }
    expect(MAX_CONFIGURABLE_INBOUND_BODY_BYTES).toBe(512 * 1024 * 1024);
  });

  test("a floor keeps a fat-fingered small value from refusing ordinary turns", () => {
    expect(resolveInboundBodyLimitBytes(1)).toBe(MIN_CONFIGURABLE_INBOUND_BODY_BYTES);
    expect(resolveInboundBodyLimitBytes(1024)).toBe(MIN_CONFIGURABLE_INBOUND_BODY_BYTES);
    expect(resolveInboundBodyLimitBytes(1.9 * 1024 * 1024)).toBe(Math.floor(1.9 * 1024 * 1024));
  });

  test("readJsonRequestBody admits and refuses against the resolved limit, not the default", async () => {
    const body = JSON.stringify(PAYLOAD);
    const request = () => new Request("http://localhost/v1/responses", { method: "POST", body });

    expect(await readJsonRequestBody(request(), undefined, resolveInboundBodyLimitBytes(1024 * 1024)))
      .toEqual(PAYLOAD);

    // Proves the limit is threaded through rather than ignored, without allocating 256 MiB.
    const error = await captureBodyTooLarge(() => readJsonRequestBody(request(), undefined, 8));
    expect(error).toMatchObject({ limit: 8 });
  });

  test("an inbound refusal is distinguishable from the upstream 413 of #4112", async () => {
    const error = new DecompressedBodyTooLargeError(300 * 1024 * 1024, MAX_DECOMPRESSED_BODY_BYTES, "declared_wire");
    const response = decodeRequestErrorResponse(error, "responses");
    expect(response.status).toBe(413);
    const payload = await response.json() as { error: { message: string; code: string } };
    // #4112 classifies the UPSTREAM 413 on this same surface as context_length_exceeded.
    expect(payload.error.code).toBe("inbound_body_too_large");
    expect(payload.error.code).not.toBe("context_length_exceeded");
    // The diagnostic has to say whose limit it is and which key moves it, or the operator
    // cannot tell the two 413s apart or find the lever.
    expect(payload.error.message).toContain("maxInboundBodyBytes");
    expect(payload.error.message).toContain("local proxy limit");
    expect(payload.error.message).toContain("300.0 MB");
    expect(payload.error.message).toContain("256.0 MB");
  });

  test("a lower-bound measurement is not reported as an exact size", () => {
    const exact = new DecompressedBodyTooLargeError(600, 500, "decoded_exact");
    expect(describeInboundBodyRefusal(exact)).not.toContain("at least");
    for (const measurement of ["observed_wire_lower_bound", "decoded_lower_bound"] as const) {
      const lower = new DecompressedBodyTooLargeError(600, 500, measurement);
      expect(describeInboundBodyRefusal(lower)).toContain("at least");
    }
  });

  test("non-finite and untyped inputs stay out of the client-facing diagnostic", () => {
    // Same rule the thrown message already follows: legacy callers can supply anything.
    for (const bytes of [Number.NaN, Infinity, -Infinity, -1, Number.MAX_VALUE]) {
      const message = describeInboundBodyRefusal(new DecompressedBodyTooLargeError(bytes, 500, "declared_wire"));
      expect(message).not.toContain("NaN");
      expect(message).not.toContain("Infinity");
      expect(message).toContain("maxInboundBodyBytes");
    }
    for (const limit of [Number.NaN, Infinity, -Infinity]) {
      const message = describeInboundBodyRefusal(new DecompressedBodyTooLargeError(600, limit, "declared_wire"));
      expect(message).not.toContain("NaN");
      expect(message).not.toContain("Infinity");
      expect(message).toContain("inbound admission limit");
    }
    const untyped: DecompressedBodyTooLargeError = Reflect.construct(DecompressedBodyTooLargeError, [
      600, 500, "private-header-context window".repeat(100),
    ]);
    expect(describeInboundBodyRefusal(untyped)).not.toContain("private-header");
  });
});

describe("readJsonRequestBody", () => {
  const accountingBodies = [
    ["Unicode and escaped surrogates", new TextEncoder().encode('{"text":"中文😀é","escaped":"\\ud800\\udc00\\ud800x\\udc00"}')],
    ["numeric normalization and duplicate keys", new TextEncoder().encode(' { "n": 1e20, "small": 1e-7, "zero": -0, "dup": 1, "dup": 2 } ')],
    ["replacement decoding and BOM", Uint8Array.from([0xef, 0xbb, 0xbf, 0x22, 0xff, 0x22])],
  ] as const;

  for (const encoding of ["identity", "zstd", "gzip", "deflate"] as const) {
    for (const [label, decoded] of accountingBodies) {
      test(`keeps exact request-copy accounting for ${encoding}: ${label}`, async () => {
        const wire = encoding === "identity" ? decoded
          : encoding === "zstd" ? Bun.zstdCompressSync(decoded)
          : encoding === "gzip" ? Bun.gzipSync(decoded)
          : deflateSync(decoded);
        const text = new TextDecoder().decode(decoded);
        const expected = JSON.parse(text);
        const textBytes = new TextEncoder().encode(text).byteLength;
        const parsedBytes = new TextEncoder().encode(JSON.stringify(expected)).byteLength;
        // Accepted request copies remain observed even when they exceed the translator cap.
        const budget = createTranslatorBudget({ maxTurnBytes: 1 });
        try {
          const request = new Request("http://localhost/v1/responses", {
            method: "POST",
            headers: { "content-encoding": encoding, "content-length": String(wire.byteLength) },
            body: Uint8Array.from(wire),
          });
          expect(await readJsonRequestBody(request, budget)).toEqual(expected);
          expect(budget.snapshot()).toMatchObject({
            currentBytes: parsedBytes,
            highWaterBytes: Math.max(wire.byteLength + (encoding === "identity" ? 0 : decoded.byteLength),
              decoded.byteLength + textBytes, parsedBytes),
            overflows: 0,
          });
        } finally {
          budget.dispose();
        }
        expect(budget.snapshot().currentBytes).toBe(0);
      });
    }
  }

  test("request-copy accounting avoids allocating UTF-8 copies of the body", async () => {
    const text = JSON.stringify({ input: "x".repeat(256 * 1024) });
    const wire = new TextEncoder().encode(text);
    const request = new Request("http://localhost/v1/responses", { method: "POST", body: wire });
    const budget = createTranslatorBudget();
    const encode = spyOn(TextEncoder.prototype, "encode");
    try {
      expect(await readJsonRequestBody(request, budget)).toEqual(JSON.parse(text));
      expect(budget.snapshot().currentBytes).toBe(wire.byteLength);
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
      budget.dispose();
    }
  });

  test("releases observed request copies after malformed JSON and empty-body fallback", async () => {
    for (const text of ['{"input":', "  \n"]) {
      const budget = createTranslatorBudget();
      const request = new Request("http://localhost/v1/responses", { method: "POST", body: text });
      try {
        const pending = readBoundedJsonRequestBody(request, 1024, budget, { emptyBodyFallback: null });
        if (text.trim() === "") expect(await pending).toBeNull();
        else await expect(pending).rejects.toBeInstanceOf(SyntaxError);
        expect(budget.snapshot().currentBytes).toBe(0);
      } finally {
        budget.dispose();
      }
    }
  });

  test("reports a compressed declaration without reading or echoing request metadata", async () => {
    const { body, stats } = trackedBodyStream([Bun.gzipSync(PAYLOAD_BYTES)]);
    const req = new Request("http://localhost/v1/responses/compact?private-query", {
      method: "POST",
      headers: { "content-length": "00001025", "content-encoding": "gzip", "x-private-marker": "private-header" },
      body,
    });
    const error = await captureBodyTooLarge(() => readBoundedJsonRequestBody(req, 1024));
    expect(error).toMatchObject({ bytes: 1025, limit: 1024, measurement: "declared_wire" });
    await expectBodyLimitResponse(error,
      "Decompressed request body exceeds 1024 bytes [measurement=declared_wire; bytes=1025]");
    expect(stats).toEqual({ pulls: 0, cancelled: 1, sentinelPulled: false });
  });

  test("rejects and cancels declared over-cap bodies before reading", async () => {
    const { body, stats } = trackedBodyStream([PAYLOAD_BYTES]);
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-length": String(MAX_DECOMPRESSED_BODY_BYTES + 1) },
      body,
    });

    const error = await captureBodyTooLarge(() => readJsonRequestBody(req));
    expect(error).toMatchObject({ bytes: 268435457, limit: 268435456, measurement: "declared_wire" });
    await expectBodyLimitResponse(error,
      "Decompressed request body exceeds 268435456 bytes [measurement=declared_wire; bytes=268435457]");
    expect(stats.pulls).toBe(0);
    expect(stats.cancelled).toBe(1);
  });

  for (const [label, headers] of [
    ["missing Content-Length", { "content-type": "application/json" }],
    ["a lying low Content-Length", { "content-type": "application/json", "content-length": "1" }],
  ] as const) {
    test(`stops and cancels at the wire-byte cap with ${label}`, async () => {
      const sentinel = Uint8Array.of(0x7f);
      const { body, stats } = trackedBodyStream([
        new Uint8Array([1, 2, 3]),
        new Uint8Array([4, 5, 6]),
        sentinel,
      ], { sentinel });
      const req = new Request("http://localhost/api/optional", { method: "POST", headers, body });

      const error = await captureBodyTooLarge(() => readBoundedJsonRequestBody(req, 5, undefined, { emptyBodyFallback: {} }));
      expect(error).toMatchObject({ bytes: 6, limit: 5, measurement: "observed_wire_lower_bound" });
      await expectBodyLimitResponse(error,
        "Decompressed request body exceeds 5 bytes [measurement=observed_wire_lower_bound; bytes=6]");
      expect(stats).toEqual({ pulls: 2, cancelled: 1, sentinelPulled: false });
    });
  }

  test("accepts an exactly capped fragmented wire body after EOF", async () => {
    const encoded = new TextEncoder().encode('{"x":1}');
    const { body, stats } = trackedBodyStream(Array.from(encoded, byte => Uint8Array.of(byte)));
    const req = new Request("http://localhost/api/optional", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    expect(await readBoundedJsonRequestBody(req, encoded.byteLength)).toEqual({ x: 1 });
    expect(stats.cancelled).toBe(0);
  });

  test("does not await a stream cancellation that never settles", async () => {
    const sentinel = Uint8Array.of(0x7f);
    const { body, stats } = trackedBodyStream([
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5, 6]),
      sentinel,
    ], {
      sentinel,
      cancel: () => new Promise<void>(() => {}),
    });
    const req = new Request("http://localhost/api/optional", { method: "POST", body });
    const result = readBoundedJsonRequestBody(req, 5).then(
      () => "resolved",
      error => error instanceof DecompressedBodyTooLargeError ? "oversized" : "wrong-error",
    );

    expect(await Promise.race([result, Bun.sleep(250).then(() => "timed-out")])).toBe("oversized");
    expect(stats).toEqual({ pulls: 2, cancelled: 1, sentinelPulled: false });
  });

  test("preserves the original abort reason when cancellation settles a pending read as EOF", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        markStarted();
      },
      cancel() {
        cancelled += 1;
      },
    }, { highWaterMark: 0 });
    const controller = new AbortController();
    const req = new Request("http://localhost/api/optional", {
      method: "POST",
      body,
      signal: controller.signal,
    });
    const pending = readBoundedJsonRequestBody(req, 5);
    await started;
    const reason = new Error("stop request body read");
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(cancelled).toBe(1);
  });

  test("management routes reject a lying declaration when the buffered body exceeds 4 MiB", async () => {
    const body = JSON.stringify({ codexAutoStart: "x".repeat(MANAGEMENT_JSON_BODY_MAX_BYTES) });
    const req = new Request("http://localhost/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json", "content-length": "1", host: "localhost" },
      body,
    });
    const config: OcxConfig = { port: 0, defaultProvider: "mock", providers: { mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1" } } };
    const response = await handleManagementAPI(req, new URL(req.url), config);
    expect(response?.status).toBe(413);
    expect(await response?.json()).toEqual({ error: "request body too large" });
  });

  test("rejects oversized compressed wire bytes without a Content-Length before inflation", async () => {
    const gzipMember = Bun.gzipSync(new TextEncoder().encode(" "));
    const oversizedWireBody = new Uint8Array(gzipMember.byteLength * 100);
    for (let index = 0; index < 100; index++) {
      oversizedWireBody.set(gzipMember, index * gzipMember.byteLength);
    }
    expect(oversizedWireBody.byteLength).toBeGreaterThan(1024);
    const req = new Request("http://localhost/api/optional", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: oversizedWireBody,
    });
    expect(req.headers.get("content-length")).toBeNull();
    const error = await captureBodyTooLarge(() => readBoundedJsonRequestBody(req, 1024, undefined, { emptyBodyFallback: {} }));
    expect(error).toMatchObject({ bytes: oversizedWireBody.byteLength, limit: 1024, measurement: "observed_wire_lower_bound" });
    await expectBodyLimitResponse(error,
      `Decompressed request body exceeds 1024 bytes [measurement=observed_wire_lower_bound; bytes=${oversizedWireBody.byteLength}]`);
  });

  test("parses an uncompressed request without touching arrayBuffer path", async () => {
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(PAYLOAD),
    });
    expect(await readJsonRequestBody(req)).toEqual(PAYLOAD);
  });

  for (const [encoding, compress] of [
    ["zstd", () => Bun.zstdCompressSync(PAYLOAD_BYTES)], ["gzip", () => Bun.gzipSync(PAYLOAD_BYTES)],
    ["deflate", () => deflateSync(PAYLOAD_BYTES)], ["br", () => brotliCompressSync(PAYLOAD_BYTES)],
  ] as const) {
    test(`parses a ${encoding} request through the bounded reader`, async () => {
      const req = new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-encoding": encoding }, body: Uint8Array.from(compress()),
      });
      expect(await readBoundedJsonRequestBody(req, 1024)).toEqual(PAYLOAD);
    });
  }

  test("zstd decoding yields to a 5 ms interval", async () => {
    const plain = new Uint8Array(128 * 1024 * 1024);
    const compressed = Bun.zstdCompressSync(plain);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    try {
      const decoded = await decodeRequestBody(compressed, "zstd", plain.byteLength);
      expect(decoded.byteLength).toBe(plain.byteLength);
      expect(ticks).toBeGreaterThan(0);
    } finally { clearInterval(timer); }
  });

  test("parses a zstd-compressed request (codex HTTP fallback under Design B)", async () => {
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "zstd" },
      body: Uint8Array.from(Bun.zstdCompressSync(PAYLOAD_BYTES)),
    });
    expect(await readJsonRequestBody(req)).toEqual(PAYLOAD);
  });

  test("parses a gzip-compressed request", async () => {
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: Bun.gzipSync(PAYLOAD_BYTES),
    });
    expect(await readJsonRequestBody(req)).toEqual(PAYLOAD);
  });

  test("returns an explicit fallback only for an empty optional body", async () => {
    const fallback = {};
    const req = new Request("http://localhost/api/optional", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: Bun.gzipSync(new TextEncoder().encode("  \n")),
    });
    expect(await readBoundedJsonRequestBody(req, 1024, undefined, { emptyBodyFallback: fallback }))
      .toBe(fallback);
  });

  test("does not turn malformed JSON into the optional-body fallback", async () => {
    const req = new Request("http://localhost/api/optional", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    await expect(readBoundedJsonRequestBody(req, 1024, undefined, { emptyBodyFallback: {} }))
      .rejects.toBeInstanceOf(SyntaxError);
  });

  test("surfaces UnsupportedContentEncodingError for unknown encodings", async () => {
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "unknown-coding" },
      body: PAYLOAD_BYTES,
    });
    await expect(readJsonRequestBody(req)).rejects.toBeInstanceOf(UnsupportedContentEncodingError);
  });

  test("surfaces DecompressedBodyTooLargeError (mapped to 413, not a generic 400) for oversized bodies", async () => {
    const big = Bun.zstdCompressSync(new Uint8Array(MAX_DECOMPRESSED_BODY_BYTES + 1024));
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "zstd" },
      body: Uint8Array.from(big),
    });
    await expect(readJsonRequestBody(req)).rejects.toBeInstanceOf(DecompressedBodyTooLargeError);
  });

  test("surfaces DecompressedBodyTooLargeError for oversized identity bodies too", async () => {
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array(MAX_DECOMPRESSED_BODY_BYTES + 1),
    });
    await expect(readJsonRequestBody(req)).rejects.toBeInstanceOf(DecompressedBodyTooLargeError);
  });

  test("preserves SyntaxError for malformed identity JSON", async () => {
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{\"model\":",
    });
    await expect(readJsonRequestBody(req)).rejects.toBeInstanceOf(SyntaxError);
  });

  test("preserves SyntaxError for malformed compressed JSON", async () => {
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "zstd" },
      body: Uint8Array.from(Bun.zstdCompressSync(new TextEncoder().encode("{\"model\":"))),
    });
    await expect(readJsonRequestBody(req)).rejects.toBeInstanceOf(SyntaxError);
  });
});

describe("large JSON wire buffers", () => {
  const threshold = 2 * 1024 * 1024;
  const text = "a".repeat(threshold + 73);
  const bytes = new TextEncoder().encode(JSON.stringify({ text }));
  function request(length: number) {
    let offset = 0;
    return new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-length": String(length) },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) return controller.close();
          controller.enqueue(bytes.subarray(offset, offset + 65537));
          offset += 65537;
        },
      }),
    });
  }

  test("reads exactly the delivered bytes even when growth crosses the declaration", async () => {
    for (const length of [threshold, bytes.length, bytes.length + 4096]) {
      expect(await readBoundedJsonRequestBody(request(length), 3 * threshold)).toEqual({ text });
    }
    await expect(readBoundedJsonRequestBody(request(threshold), threshold))
      .rejects.toBeInstanceOf(DecompressedBodyTooLargeError);
  });

  test("finalizes resizable wire buffers as fixed-length before zlib decompression", async () => {
    const data = randomBytes(2_200_000).toString("base64");
    const jsonBytes = new TextEncoder().encode(JSON.stringify({ model: "claude-opus-5-5", data }));
    const encodedRequest = (encoding: "identity" | "zstd" | "gzip" | "deflate" | "br", wire: Uint8Array, declaredLength: number) => {
      let offset = 0;
      return new Request("http://localhost/hybrid/v1/messages", {
        method: "POST",
        headers: {
          ...(encoding === "identity" ? {} : { "content-encoding": encoding }),
          "content-length": String(declaredLength),
        },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= wire.byteLength) return controller.close();
            controller.enqueue(wire.subarray(offset, offset + 65536));
            offset += 65536;
          },
        }),
      });
    };

    for (const [encoding, wire] of [
      ["identity", jsonBytes],
      ["zstd", Bun.zstdCompressSync(jsonBytes)],
      ["gzip", Uint8Array.from(gzipSync(jsonBytes))],
      ["deflate", Uint8Array.from(deflateSync(jsonBytes))],
      ["br", Uint8Array.from(brotliCompressSync(jsonBytes))],
    ] as const) {
      expect(wire.byteLength).toBeGreaterThanOrEqual(threshold);
      for (const declaredLength of [wire.byteLength, wire.byteLength + 4096]) {
        const strict = await readBoundedStrictMessagesBody(
          encodedRequest(encoding, wire, declaredLength),
          16 * 1024 * 1024,
        );
        try {
          expect(strict.scan.model).toBe("claude-opus-5-5");
          expect(strict.wire.buffer.resizable).toBe(false);
          expect(strict.decoded.buffer.resizable).toBe(false);
        } finally {
          strict.releaseDecodedObservation();
        }
        const parsed = await readBoundedJsonRequestBody(
          encodedRequest(encoding, wire, declaredLength),
          16 * 1024 * 1024,
        ) as { model: string; data: string };
        expect(parsed.model).toBe("claude-opus-5-5");
        expect(parsed.data.length).toBe(data.length);
      }
    }
  });
});

describe("serializedJsonByteLength", () => {
  test("counts long strings without losing escape or surrogate semantics", () => {
    const prefix = "A".repeat(2 * 1024 * 1024);
    for (const suffix of ["", "é漢字😀", "\ud800", "\udc00", "\u0000\n", '"', "\\"]) {
      const value = [prefix + suffix];
      expect(serializedJsonByteLength(value)).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"));
    }
  });

  test("matches the UTF-8 length of JSON.stringify for parsed JSON", () => {
    const sources = [
      "null", "true", "false", "0", "-0", "1e20", "1e400", "-1e400", "0.1", "1.5e-7", "123456789012345678901234567890",
      "\"\"", "\"plain\"", "\"\\ud800\"", "\"\\udc00x\\ud83d\\ude00\"", "\"\\u0000\\u001f\\u007f\"", "\"é漢字\\\"\\\\\\n\"",
      "[]", "{}", "[[]]", "[{}]", "{\"a\":{}}", "[[],[[]],{}]", "[1,\"x\",null,true,[2,3],{\"k\":[]}]",
      "{\"__proto__\":{\"x\":1},\"constructor\":[1]}", "{\"a\":1,\"a\":2}", "{\"2\":1,\"1\":2,\"b\":3,\"a\":4}",
      "{\"\\ud800\":\"\\udfff\",\"é\":\"漢\"}", JSON.stringify({ input: [{ role: "user", content: "x".repeat(1000) }] }),
    ];
    for (const source of sources) {
      const parsed: unknown = JSON.parse(source);
      expect([source, serializedJsonByteLength(parsed)]).toEqual([source, Buffer.byteLength(JSON.stringify(parsed), "utf8")]);
    }
  });

  test("measures nesting deeper than a recursive serializer can walk", () => {
    const depth = 500_000;
    const parsed: unknown = JSON.parse("[".repeat(depth) + "]".repeat(depth));
    expect(() => JSON.stringify(parsed)).toThrow(RangeError);
    expect(serializedJsonByteLength(parsed)).toBe(2 * depth);
  });

  test("measures wide and mixed containers without JSON.stringify allocations", () => {
    const stringify = spyOn(JSON, "stringify");
    try {
      const wide = JSON.parse("[" + Array(100_000).fill("0").join(",") + "]");
      const mixed = { a: Array.from({ length: 10_000 }, (_, i) => ({ [`k${i}\"\n`]: [i, "é😀\ud800", -0, true, false, null] })) };
      const wideMeasured = serializedJsonByteLength(wide);
      const mixedMeasured = serializedJsonByteLength(mixed);
      expect(stringify).not.toHaveBeenCalled();
      expect(wideMeasured).toBe(Buffer.byteLength(JSON.stringify(wide), "utf8"));
      expect(mixedMeasured).toBe(Buffer.byteLength(JSON.stringify(mixed), "utf8"));
    } finally {
      stringify.mockRestore();
    }
  });
});

describe("decode jobs run under a bounded concurrency", () => {
  test("a small decode started behind a larger one does not wait for it", async () => {
    const large = gzipSync(Buffer.alloc(48 * 1024 * 1024));
    const small = gzipSync(Buffer.from("tiny"));
    const finished: string[] = [];
    const first = decodeRequestBody(large, "gzip").then(bytes => { finished.push("large"); return bytes.byteLength; });
    const second = decodeRequestBody(small, "gzip").then(bytes => { finished.push("small"); return bytes.byteLength; });
    expect(await Promise.all([first, second])).toEqual([48 * 1024 * 1024, 4]);
    expect(finished).toEqual(["small", "large"]);
  });

  test("a decode beyond the cap starts only when a running one finishes", async () => {
    const large = gzipSync(Buffer.alloc(24 * 1024 * 1024));
    const finished: string[] = [];
    const blockers = Array.from({ length: MAX_CONCURRENT_DECODES }, () => decodeRequestBody(large, "gzip").then(() => { finished.push("large"); }));
    const beyond = decodeRequestBody(gzipSync(Buffer.from("tiny")), "gzip").then(() => { finished.push("small"); });
    await Promise.all([...blockers, beyond]);
    expect(finished[0]).toBe("large");
    expect(finished).toHaveLength(MAX_CONCURRENT_DECODES + 1);
  });

  test("a failed decode does not stop the next one", async () => {
    const failing = decodeRequestBody(new Uint8Array([1, 2, 3]), "gzip");
    const following = decodeRequestBody(gzipSync(Buffer.from("ok")), "gzip");
    await expect(failing).rejects.toThrow();
    expect(new TextDecoder().decode(await following)).toBe("ok");
  });
});

describe("a request cancelled during its decode is not admitted", () => {
  test("the read rejects with the abort reason instead of returning the parsed body", async () => {
    // The large jobs occupy every decode slot, so the request's own decode is pending while it is aborted.
    const blockers = occupyEveryDecodeSlot();
    const controller = new AbortController();
    const request = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: gzipSync(Buffer.from(JSON.stringify(PAYLOAD))),
    });
    const read = readBoundedJsonRequestBody(request, MAX_DECOMPRESSED_BODY_BYTES, undefined, { signal: controller.signal });
    const outcome = read.then(() => "parsed" as const, (error: unknown) => error);
    await Bun.sleep(5);
    const reason = new Error("client went away");
    controller.abort(reason);
    expect(await outcome).toBe(reason);
    await Promise.all(blockers);
  });
});

describe("a decode whose caller cancelled is not waited for", () => {
  test("an aborted queued request rejects before the head decode ends with its abort reason, and the queue goes on", async () => {
    let headsDone = 0;
    const heads = occupyEveryDecodeSlot().map(head => head.then(bytes => { headsDone += 1; return bytes; }));
    const controller = new AbortController();
    const reason = new Error("client went away");
    // These bytes are not gzip: decoding them would reject with a decode error, not the abort reason.
    const queued = decodeRequestBody(new Uint8Array([1, 2, 3, 4]), "gzip", undefined, controller.signal)
      .then(() => "decoded" as const, (error: unknown) => error);
    const following = decodeRequestBody(gzipSync(Buffer.from("ok")), "gzip");
    await Bun.sleep(5);
    controller.abort(reason);
    expect(await queued).toBe(reason);
    expect(headsDone).toBe(0);
    expect(new TextDecoder().decode(await following)).toBe("ok");
    for (const head of heads) expect((await head).byteLength).toBe(OCCUPIED_DECODE_SLOT_BYTES);
  });

  test("a request aborted before it is queued rejects with its reason", async () => {
    const reason = new Error("already gone");
    const outcome = await decodeRequestBody(gzipSync(Buffer.from("ok")), "gzip", undefined, AbortSignal.abort(reason))
      .then(() => "decoded" as const, (error: unknown) => error);
    expect(outcome).toBe(reason);
  });
});

describe("a Messages body read with a per-turn string-size table", () => {
  test("the parsed-copy charge equals the serialized size and the table answers the repeated strings' sizes", async () => {
    const repeated = '"quoted" \\ back\n\u0001 \u2028 中文 😀 '.repeat(40);
    const other = `${repeated}tail`;
    const body = { system: repeated, messages: [{ role: "user", content: [{ type: "text", text: repeated }, { type: "text", text: other }] }], n: 1e21 };
    const wire = JSON.stringify(body);
    const budget = createTranslatorBudget({ maxTurnBytes: 1 });
    const sizes = new TurnStringSizes();
    try {
      const parsed = await readBoundedJsonRequestBody(
        new Request("http://localhost/v1/messages", { method: "POST", body: wire }), 4 * wire.length, budget, { sizes });
      const parsedOracle = Buffer.byteLength(JSON.stringify(parsed), "utf8");
      // The wire and the text copy are released; the parsed copy is what remains charged.
      expect(budget.snapshot().currentBytes).toBe(parsedOracle);
      for (const text of [repeated, other]) {
        const quoted = JSON.stringify(text);
        expect(sizes.lookup(text)).toEqual({ bytes: Buffer.byteLength(quoted, "utf8"), chars: quoted.length, cjk: countCjk(text) });
      }
      expect(jsonUtf8Bytes(parsed, undefined, sizes)).toBe(parsedOracle);
    } finally {
      budget.dispose();
    }
  });
});

describe("a request body this proxy fails to read", () => {
  const config = { port: 10100, defaultProvider: "none", providers: {}, claudeCode: { enabled: true } } as OcxConfig;
  const context = () => ({ model: "unknown", provider: "unknown" });
  // The caller's bytes are valid; the read fails the way a rejected node:zlib argument did for 2-16 MiB uploads.
  const faulting = (path: string) => new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({ pull(controller) { controller.error(new TypeError("The \"in\" argument is not usable")); } }),
  });
  const corrupt = (path: string) => new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: "these bytes are not gzip",
  });
  const surfaces: Array<[string, (request: (path: string) => Request) => Promise<Response>]> = [
    ["hybrid Messages", request => handleClaudeMessages(request("/hybrid/v1/messages"), config, context(), undefined, config, { hybridMessages: true })],
    ["strict Messages", request => {
      const strict = { ...config, claudeCode: { enabled: true, strictPassthrough: true } } as OcxConfig;
      return handleClaudeMessages(request("/strict/v1/messages"), strict, context());
    }],
    ["translated Messages", request => handleClaudeMessages(request("/v1/messages"), config, context())],
    ["Chat Completions", request => handleChatCompletions(request("/v1/chat/completions"), config, context())],
    ["Responses", async request => {
      const error = await readJsonRequestBody(request("/v1/responses")).then(() => undefined, (reason: unknown) => reason);
      return decodeRequestErrorResponse(error, "responses");
    }],
  ];
  for (const [surface, answer] of surfaces) {
    test(`${surface} answers a server error and logs the cause, while corrupt input stays the caller's error`, async () => {
      const log = spyOn(console, "error").mockImplementation(() => {});
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const fault = await answer(faulting);
        expect(fault.status).toBe(500);
        const message = (await fault.json() as { error: { message: string } }).error.message;
        expect(message).toContain("OpenCodex could not read this request because of an internal error");
        expect(message).not.toContain("argument");
        expect(log.mock.calls.flat().join("\n")).toContain("internal read fault: TypeError: The \"in\" argument is not usable");
        log.mockClear();
        expect((await answer(corrupt)).status).toBe(400);
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
    });
  }
});
