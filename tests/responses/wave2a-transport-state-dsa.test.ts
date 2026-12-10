import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
  sanitizeEncryptedContentCopyOnWrite,
  stripAgentMessageCiphertextCopyOnWrite,
} from "../../src/server/responses/encrypted-payload";
import { relaySseWithPayloadRewrite } from "../../src/server/sse-payload-rewrite";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import {
  compressUpstreamRequestBody,
  setUpstreamRequestCompressionForTests,
} from "../../src/server/responses/request-compression";
import { computeProviderBatchDiff } from "../../src/server/management/provider-batch-diff";
import { measureResidentItemsBytes } from "../../src/responses/state/item-size";
import {
  AgySessionAffinityStore,
  MAX_AGY_AFFINITY_ENTRIES,
  agyAffinityPath,
  agySessionDigest,
} from "../../src/server/agy-session-affinity-store";
import {
  AnthropicSessionAffinityStore,
  MAX_AFFINITY_ENTRIES,
  anthropicAffinityDigest,
  anthropicAffinityPath,
} from "../../src/oauth/anthropic-session-affinity-store";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxProviderConfig } from "../../src/types";

const tempHomes: string[] = [];
// SQLite-backed stores hold their database open; Windows refuses to remove the home until they close.
const openStores: { resetMemory(): void }[] = [];
let prevHome: string | undefined;

function isolatedHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-wave2a-"));
  tempHomes.push(dir);
  prevHome ??= process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = dir;
  return dir;
}

afterEach(() => {
  setUpstreamRequestCompressionForTests({ compressor: null, maxBodyBytes: null });
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  prevHome = undefined;
  for (const store of openStores.splice(0)) store.resetMemory();
  for (const dir of tempHomes.splice(0)) removeTreeWithRetry(dir);
});

describe("Wave 2A transport, copy-on-write, provider diff, item sizing, and affinity LRU", () => {
  test("copy-on-write encrypted payload helpers return identical references when clean and preserve caller input on mutation", () => {
    const cleanInput = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "plain prompt" }] },
    ];
    const cleanSanitized = sanitizeEncryptedContentCopyOnWrite(cleanInput);
    expect(cleanSanitized.count).toBe(0);
    expect(cleanSanitized.input).toBe(cleanInput);

    const cleanStripped = stripAgentMessageCiphertextCopyOnWrite(cleanInput);
    expect(cleanStripped.count).toBe(0);
    expect(cleanStripped.input).toBe(cleanInput);

    const dirtyInput = [
      {
        type: "message",
        role: "user",
        content: [{ type: "encrypted_content", encrypted_content: "plain-non-fernet-slot" }],
      },
    ];
    const dirtySanitized = sanitizeEncryptedContentCopyOnWrite(dirtyInput);
    expect(dirtySanitized.count).toBe(1);
    expect(dirtySanitized.input).not.toBe(dirtyInput);
    expect((dirtyInput[0]!.content[0] as { type: string }).type).toBe("encrypted_content");
  });

  test("relaySseWithPayloadRewrite forwards unchanged complete chunks verbatim and rewrites changed payloads accurately", async () => {
    const rawChunk = new TextEncoder().encode("event: response.output_text.delta\ndata: {\"delta\":\"hello\"}\n\n");
    const makeStream = (chunk: Uint8Array) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });

    const passthrough = relaySseWithPayloadRewrite(
      makeStream(rawChunk),
      payload => payload,
      createTestTranslatorBudget(),
    );
    const reader = passthrough.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toBe(rawChunk);
    expect((await reader.read()).done).toBe(true);

    const rewritten = relaySseWithPayloadRewrite(
      makeStream(rawChunk),
      payload => payload.replace("hello", "world"),
      createTestTranslatorBudget(),
    );
    const rewrittenText = await new Response(rewritten).text();
    expect(rewrittenText).toBe("event: response.output_text.delta\ndata: {\"delta\":\"world\"}\n\n");

    // Split multi-byte UTF-8 across chunk boundaries must never corrupt or duplicate carried lead bytes.
    const fullUtf8 = new TextEncoder().encode("data: a\n\n\u00a2data: b\n\n\u00a2");
    const split1 = fullUtf8.slice(0, 10); // ends on lead byte 0xC2 after "data: a\n\n"
    const split2 = fullUtf8.slice(10, 20); // starts with 0xA2, ends on lead byte 0xC2 after "data: b\n\n"
    const split3 = fullUtf8.slice(20); // final 0xA2
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(split1);
        controller.enqueue(split2);
        controller.enqueue(split3);
        controller.close();
      },
    });
    const splitRelayed = relaySseWithPayloadRewrite(splitStream, p => p, createTestTranslatorBudget());
    expect(await new Response(splitRelayed).text()).toBe("data: a\n\n\u00a2data: b\n\n\u00a2");
  });

  test("compressUpstreamRequestBody compresses zstd via fast path, memoizes retries, and resets memo in tests", () => {
    const target = "https://chatgpt.com/backend-api/codex/responses";
    const body = JSON.stringify({ model: "gpt-5.4", input: "x".repeat(2048) });
    const first = compressUpstreamRequestBody(target, body, new Headers(), "zstd");
    expect(first).not.toBeNull();
    expect(first!.encoding).toBe("zstd");
    expect(zstdDecompressSync(first!.body).toString("utf8")).toBe(body);

    let calls = 0;
    setUpstreamRequestCompressionForTests({
      compressor: (mode, input) => {
        calls += 1;
        return Buffer.from(`${mode}:${input.length}`, "utf8");
      },
    });
    const r1 = compressUpstreamRequestBody(target, body, new Headers(), "gzip");
    const r2 = compressUpstreamRequestBody(target, body, new Headers(), "gzip");
    expect(calls).toBe(1);
    expect(r1!.body).not.toBe(r2!.body);
    expect(r1!.body.equals(r2!.body)).toBe(true);

    setUpstreamRequestCompressionForTests({
      compressor: (mode, input) => {
        calls += 1;
        return Buffer.from(`${mode}:${input.length}`, "utf8");
      },
    });
    compressUpstreamRequestBody(target, body, new Headers(), "gzip");
    expect(calls).toBe(2);
  });

  test("computeProviderBatchDiff scopes DNS validation and Codex invalidation strictly to changed providers", () => {
    const base: Record<string, OcxProviderConfig> = {
      alpha: { baseUrl: "https://alpha.example.com/v1", apiKey: "k1", models: ["m1"] },
      openai: { baseUrl: "https://api.openai.com/v1", apiKey: "k2", models: ["gpt-5.4"] },
    };
    expect(computeProviderBatchDiff(base, { ...base })).toEqual({
      destinationChanged: [],
      changedProviders: [],
      codexAffected: false,
    });

    const nextModelsOnly: Record<string, OcxProviderConfig> = {
      ...base,
      alpha: { ...base.alpha!, models: ["m1", "m2"] },
    };
    expect(computeProviderBatchDiff(base, nextModelsOnly)).toEqual({
      destinationChanged: [],
      changedProviders: ["alpha"],
      codexAffected: false,
    });

    const nextOpenAiUrl: Record<string, OcxProviderConfig> = {
      ...base,
      openai: { ...base.openai!, baseUrl: "https://proxy.example.com/v1" },
    };
    expect(computeProviderBatchDiff(base, nextOpenAiUrl)).toEqual({
      destinationChanged: ["openai"],
      changedProviders: ["openai"],
      codexAffected: true,
    });
  });

  test("measureResidentItemsBytes matches exact UTF-8 JSON byte length across Unicode and reused objects", () => {
    const shared = { type: "message", role: "user", text: "Hello 世界 🚀 \"quoted\"" };
    const items = [shared, 42, null, undefined, "plain", shared];
    const expected = Buffer.byteLength(JSON.stringify(items), "utf8");
    expect(measureResidentItemsBytes(items)).toBe(expected);
    // Second measurement exercises WeakMap cache hits on `shared`.
    expect(measureResidentItemsBytes(items)).toBe(expected);
  });

  test("AgySessionAffinityStore and AnthropicSessionAffinityStore maintain O(1) LRU eviction, out-of-order fallback, and byte-equality write skip", async () => {
    const dir = isolatedHome();
    const now = Date.now();
    const agySnapshot = {
      activeAccountId: "acc-1",
      accounts: [{ id: "acc-1", credential: { access: "a", refresh: "r", expires: now + 3_600_000, accountId: "login-1" } }],
    };
    const agyStore = new AgySessionAffinityStore();
    openStores.push(agyStore);
    const firstDigest = agySessionDigest("session-0");
    agyStore.set(firstDigest, "acc-1", agySnapshot as never, now - 10_000);
    for (let i = 1; i <= MAX_AGY_AFFINITY_ENTRIES; i += 1) {
      agyStore.set(agySessionDigest(`session-${i}`), "acc-1", agySnapshot as never, now - 10_000 + i);
    }
    expect(agyStore.get(firstDigest, agySnapshot as never, now)).toBeUndefined();
    expect(agyStore.get(agySessionDigest(`session-${MAX_AGY_AFFINITY_ENTRIES}`), agySnapshot as never, now)?.accountId).toBe("acc-1");

    // Out-of-order timestamp fallback still evicts the lowest lastUsedAt entry.
    const oldestBackdated = agySessionDigest("session-backdated");
    agyStore.set(oldestBackdated, "acc-1", agySnapshot as never, now - 20_000);
    expect(agyStore.get(oldestBackdated, agySnapshot as never, now)).toBeUndefined();

    await agyStore.flush();
    const agyFile = agyAffinityPath(dir);
    const agyIno1 = statSync(agyFile).ino;
    // Reloading clean file and forcing a no-op flush skips rewriting identical bytes.
    agyStore.resetMemory();
    const keepDigest = agySessionDigest(`session-${MAX_AGY_AFFINITY_ENTRIES}`);
    const loaded = agyStore.get(keepDigest, agySnapshot as never, now);
    expect(loaded?.accountId).toBe("acc-1");
    await agyStore.flush();
    expect(statSync(agyFile).ino).toBe(agyIno1);

    const anthSnapshot = {
      activeAccountId: "anth-1",
      accounts: [{ id: "anth-1", loginId: "login-anth-1", credential: { access: "a", refresh: "r", expires: now + 3_600_000 } }],
    };
    const anthStore = new AnthropicSessionAffinityStore("anthropic");
    openStores.push(anthStore);
    const anthFirst = anthropicAffinityDigest("anthropic", "s-0");
    anthStore.set(anthFirst, { accountId: "anth-1", lastUsedAt: now - 10_000 }, anthSnapshot as never);
    for (let i = 1; i <= MAX_AFFINITY_ENTRIES; i += 1) {
      anthStore.set(anthropicAffinityDigest("anthropic", `s-${i}`), { accountId: "anth-1", lastUsedAt: now - 10_000 + i }, anthSnapshot as never);
    }
    expect(anthStore.get(anthFirst, anthSnapshot as never, now)).toBeUndefined();
    expect(anthStore.size).toBe(MAX_AFFINITY_ENTRIES);

    await anthStore.flush();
    const anthFile = anthropicAffinityPath(dir, "anthropic");
    const anthIno1 = statSync(anthFile).ino;
    anthStore.resetMemory();
    expect(anthStore.get(anthropicAffinityDigest("anthropic", `s-${MAX_AFFINITY_ENTRIES}`), anthSnapshot as never, now)?.accountId).toBe("anth-1");
    await anthStore.flush();
    expect(statSync(anthFile).ino).toBe(anthIno1);
  });
});
