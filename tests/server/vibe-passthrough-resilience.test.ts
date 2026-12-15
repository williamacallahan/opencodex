/**
 * Resilience, LRU affinity eviction, 429 cooldowns, persistent next-month-UTC 402 parks,
 * and bounded single pre-output retry on /vibe.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { saveConfig } from "../../src/config";
import { bindNativeHarnessConfig, VIBE_PROVIDER_ID } from "../../src/lib/native-harness";
import { clearKeyCooldowns } from "../../src/providers/api-key-cooldowns";
import { clearRequestLogsForTests } from "../../src/server/request-log";
import { createPassthroughPayloadObserver } from "../../src/server/agy-passthrough-send";
import {
  chooseVibeKey,
  flushVibeKeyCooldownWritesForTests,
  isVibeBudgetExhausted402,
  nextMonthUtcTimestamp,
  parkVibeKeyUntilNextMonthUtc,
  recordVibe429Cooldown,
  rememberVibeAffinity,
  resetVibePassthroughKeyStateForTests,
} from "../../src/server/vibe-passthrough-keys";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
const consoleLogs = captureConsoleEachTest(["log", "info", "warn", "error"]);
afterEach(() => {
  expect(consoleLogs.lines("log")).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("info"), [
    /^\[opencodex\] level=info event=prompt_cache\.outcome /,
    /^\[openai-provider-migration\] Preserved rollback snapshot at /,
  ])).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("warn"), [
    /^\[vibe-passthrough\] upstream failure \{/,
    /^\[local-control\] socket path is too long; ocx link status will use the TCP listener$/,
    /^\[opencodex\] level=warn upstream failure request=\S+ caller=\S+ route=\/vibe /,
  ])).toEqual([]);
  expect(consoleLogs.lines("error")).toEqual([]);
});

const hubKey = `ocx_data_${"r".repeat(40)}`;
const vibeUa = "mistral-client-python/Mistral-Vibe/3.1.4";

describe("vibe pass-through key pool resilience", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let savedFetch: typeof fetch;
  let release: (() => void) | undefined;
  let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;
  let upstream: ReturnType<typeof Bun.serve> | undefined;

  beforeEach(() => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-vibe-resilience-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    release = acquireOwnedSpendHome();
    resetVibePassthroughKeyStateForTests();
    clearRequestLogsForTests();
    savedFetch = globalThis.fetch;
  });

  afterEach(async () => {
    try {
      await proxy?.stop(true);
      proxy = undefined;
      await upstream?.stop(true);
      upstream = undefined;
      await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
    } finally {
      globalThis.fetch = savedFetch;
      bindNativeHarnessConfig(null);
      resetVibePassthroughKeyStateForTests();
      clearRequestLogsForTests();
      release?.();
      release = undefined;
      if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      removeTreeWithRetry(home);
    }
  });

  test("inspects SSE lines through the exact size boundary at newline and EOF", () => {
    for (const size of [65_535, 65_536]) {
      for (const ending of ["\n", ""]) {
        const prefix = 'data: {"usage":{"prompt_tokens":7},"padding":"';
        const suffix = '"}';
        const line = prefix + "x".repeat(size - prefix.length - suffix.length) + suffix;
        const payloads: unknown[] = [];
        const observer = createPassthroughPayloadObserver("text/event-stream", null, 512 * 1024, payload => payloads.push(payload));
        observer.observe(new TextEncoder().encode(line + ending));
        observer.finish();
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).toMatchObject({ usage: { prompt_tokens: 7 } });
      }
    }
  });

  test("enforces bounded O(1) LRU affinity eviction above 2048 entries", () => {
    resetVibePassthroughKeyStateForTests();
    const provider: OcxProviderConfig = {
      adapter: "openai-chat",
      authMode: "key",
      baseUrl: "https://api.mistral.ai/v1",
      apiKeyPool: [
        { id: "k1", key: "secret-1" },
        { id: "k2", key: "secret-2" },
      ],
    };
    const now = Date.UTC(2026, 10, 23, 12, 0, 0);
    rememberVibeAffinity("hot-session", "k2", now);
    rememberVibeAffinity("evicted-session", "k2", now + 1);
    for (let i = 0; i < 2046; i++) {
      rememberVibeAffinity(`session-${i}`, "k1", now + 2 + i);
    }
    // Promote hot-session via lookup right before adding 10 more sessions to overflow 2048.
    const hit = chooseVibeKey(provider, "hot-session", undefined, now + 3000);
    expect(hit.kind === "key" && hit.key.id).toBe("k2");

    for (let i = 0; i < 10; i++) {
      rememberVibeAffinity(`overflow-${i}`, "k1", now + 4000 + i);
    }
    // hot-session was promoted and stays pinned to k2; evicted-session was evicted and falls back to round-robin (k1).
    const stillPinned = chooseVibeKey(provider, "hot-session", undefined, now + 5000);
    expect(stillPinned.kind === "key" && stillPinned.key.id).toBe("k2");
    const evictedFallback = chooseVibeKey(provider, "evicted-session", undefined, now + 5001);
    expect(evictedFallback.kind === "key" && evictedFallback.key.id).toBe("k1");
    const nextRoundRobin = chooseVibeKey(provider, "evicted-session", undefined, now + 5002);
    expect(nextRoundRobin.kind === "key" && nextRoundRobin.key.id).toBe("k2");
  });

  test("computes next-month UTC boundary, persists 402 parks across resets, and clears on manual cooldown clear", async () => {
    const midMonth = Date.UTC(2026, 1, 14, 18, 30, 0); // Feb 14, 2026
    expect(nextMonthUtcTimestamp(midMonth)).toBe(Date.UTC(2026, 2, 1, 0, 0, 0));

    expect(isVibeBudgetExhausted402(402, new TextEncoder().encode(JSON.stringify({
      error: { message: "Vibe budget exhausted", code: "billing_vibe_budget_exhausted" },
    })))).toBe(true);
    expect(isVibeBudgetExhausted402(402, new TextEncoder().encode(JSON.stringify({ code: 2304 })))).toBe(true);
    expect(isVibeBudgetExhausted402(402, new TextEncoder().encode(JSON.stringify({ code: "card_declined" })))).toBe(false);

    const provider: OcxProviderConfig = {
      adapter: "openai-chat",
      authMode: "key",
      baseUrl: "https://api.mistral.ai/v1",
      apiKeyPool: [
        { id: "k1", key: "secret-1" },
        { id: "k2", key: "secret-2" },
      ],
    };

    const futureParkNow = Date.now();
    parkVibeKeyUntilNextMonthUtc("k1", futureParkNow);
    await flushVibeKeyCooldownWritesForTests();

    const diskPath = join(home, "vibe-key-cooldowns.json");
    expect(existsSync(diskPath)).toBe(true);
    const saved = JSON.parse(readFileSync(diskPath, "utf8")) as { version: number; parks: Record<string, number> };
    expect(saved.version).toBe(1);
    expect(saved.parks.k1).toBe(nextMonthUtcTimestamp(futureParkNow));

    // Simulate process restart by resetting in-memory caches while keeping disk file intact.
    resetVibePassthroughKeyStateForTests();

    for (let i = 0; i < 4; i++) {
      const choice = chooseVibeKey(provider, null, undefined, futureParkNow + 1000);
      expect(choice.kind === "key" && choice.key.id).toBe("k2");
    }

    // Production key management clear removes persisted park from both memory and disk.
    clearKeyCooldowns(VIBE_PROVIDER_ID);
    await flushVibeKeyCooldownWritesForTests();
    const clearedSaved = JSON.parse(readFileSync(diskPath, "utf8")) as { version: number; parks: Record<string, number> };
    expect(clearedSaved.parks).toEqual({});
    const pickedIds = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const choice = chooseVibeKey(provider, null, undefined, futureParkNow + 2000);
      if (choice.kind === "key") pickedIds.add(choice.key.id);
    }
    expect(pickedIds.has("k1")).toBe(true);
  });

  test("clamps 429 cooldowns between 5s and 3600s and fails over once before output on 402/429 without mutating request bytes", async () => {
    const provider: OcxProviderConfig = {
      adapter: "openai-chat",
      authMode: "key",
      baseUrl: "https://api.mistral.ai/v1",
      apiKeyPool: [{ id: "k1", key: "secret-1" }],
    };
    const t0 = Date.UTC(2026, 10, 23, 12, 0, 0);
    expect(recordVibe429Cooldown("k1", new Headers({ "retry-after": "2" }), t0)).toBe(t0 + 5_000);
    expect(recordVibe429Cooldown("k1", new Headers({ "retry-after": "999999" }), t0)).toBe(t0 + 3_600_000);
    expect(recordVibe429Cooldown("k1", new Headers(), t0)).toBe(t0 + 60_000);

    resetVibePassthroughKeyStateForTests();
    const sentBodies: string[] = [];
    const sentBearers: string[] = [];
    let mode: "fail-first-402" | "all-429" = "fail-first-402";
    let attemptIndex = 0;
    let callsInStorm = 0;
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (mode === "all-429") {
          callsInStorm++;
          await req.arrayBuffer();
          return new Response(JSON.stringify({ error: "rate limit" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "30" },
          });
        }
        attemptIndex++;
        sentBodies.push(await req.text());
        sentBearers.push(req.headers.get("authorization") ?? "");
        if (attemptIndex === 1) {
          return new Response(JSON.stringify({ code: "billing_vibe_budget_exhausted", message: "monthly limit hit" }), {
            status: 402,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ id: "ok", choices: [{ message: { role: "assistant", content: "healthy sibling" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => savedFetch(input, init), {
      preconnect() {},
    }) as typeof fetch;

    const config = {
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: VIBE_PROVIDER_ID,
      nativeHarnessOnly: true,
      apiKeys: [{ id: "vibe", name: "vibe", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z" }],
      providers: {
        [VIBE_PROVIDER_ID]: {
          adapter: "openai-chat",
          authMode: "key",
          apiKey: "vibe-k1",
          apiKeyPool: [
            { id: "vibe-k1", key: "vibe-k1" },
            { id: "vibe-k2", key: "vibe-k2" },
            { id: "vibe-k3", key: "vibe-k3" },
          ],
          baseUrl: `${upstream.url.origin}/v1`,
          allowPrivateNetwork: true,
          liveModels: false,
        },
      },
      clientIntegrations: { codex: false },
      checkForUpdates: false,
      syncResumeHistory: false,
    } as OcxConfig;
    saveConfig(config);
    bindNativeHarnessConfig(config);
    proxy = (await import("../../src/server")).startServer(0);

    const exactPayload = '{"model":"devstral-latest","messages":[{"role":"user","content":"exact bytes"}],"stream":false}';
    const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port: proxy!.port,
        path: "/vibe/v1/chat/completions",
        method: "POST",
        headers: {
          authorization: `Bearer ${hubKey}`,
          "user-agent": vibeUa,
          "content-type": "application/json",
          "x-affinity": "retry-session",
          "x-opencodex-max-sends": "1",
        },
      }, message => {
        let text = "";
        message.setEncoding("utf8");
        message.on("data", chunk => { text += chunk; });
        message.on("end", () => resolve({ status: message.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end(exactPayload);
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).choices[0].message.content).toBe("healthy sibling");
    expect(sentBodies).toEqual([exactPayload, exactPayload]);
    expect(new Set(sentBearers).size).toBe(2);

    // Bounded to at most 1 retry even when multiple sibling keys return 429.
    mode = "all-429";
    callsInStorm = 0;
    const stormRes = await new Promise<{ status: number }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port: proxy!.port,
        path: "/vibe/v1/chat/completions",
        method: "POST",
        headers: { authorization: `Bearer ${hubKey}`, "user-agent": vibeUa, "content-type": "application/json" },
      }, message => {
        message.resume();
        message.on("end", () => resolve({ status: message.statusCode ?? 0 }));
      });
      req.on("error", reject);
      req.end(exactPayload);
    });
    expect(stormRes.status).toBe(429);
    expect(callsInStorm).toBe(2);

    // All keys now in cooldown (vibe-k1 parked for month, k2 & k3 cooled down) -> local 429 before any upstream call.
    callsInStorm = 0;
    const exhaustedRes = await new Promise<{ status: number; retryAfter: string | string[] | undefined }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port: proxy!.port,
        path: "/vibe/v1/chat/completions",
        method: "POST",
        headers: { authorization: `Bearer ${hubKey}`, "user-agent": vibeUa, "content-type": "application/json" },
      }, message => {
        message.resume();
        message.on("end", () => resolve({ status: message.statusCode ?? 0, retryAfter: message.headers["retry-after"] }));
      });
      req.on("error", reject);
      req.end(exactPayload);
    });
    expect(exhaustedRes.status).toBe(429);
    expect(Number(exhaustedRes.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(callsInStorm).toBe(0);
    await flushVibeKeyCooldownWritesForTests();
  });

  test("handles compressed 402 budget failover, untruncated non-budget 402, 401/drop settlement, and concurrent/oversized SSE streams", async () => {
    resetVibePassthroughKeyStateForTests();
    let scenario: "gzip-budget-402" | "non-budget-402-small" | "non-budget-402-large" | "fail-401" | "fail-429" | "server-error" | "sse-utf8-oversize" = "gzip-budget-402";
    let upstreamCalls = 0;
    let errorStatus = 502;
    const largeNonBudgetPayload = JSON.stringify({ error: { code: "payment_required", detail: "p".repeat(80 * 1024) } });

    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.arrayBuffer();
        upstreamCalls++;
        if (scenario === "gzip-budget-402") {
          if (upstreamCalls === 1) {
            return new Response(gzipSync(Buffer.from(JSON.stringify({ type: "billing_vibe_budget_exhausted" }))), {
              status: 402,
              headers: { "content-type": "application/json", "content-encoding": "gzip" },
            });
          }
          return new Response(JSON.stringify({ id: "ok-gzip" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (scenario === "non-budget-402-small") {
          return new Response(JSON.stringify({ code: "card_declined" }), {
            status: 402,
            headers: { "content-type": "application/json" },
          });
        }
        if (scenario === "non-budget-402-large") {
          const bytes = new TextEncoder().encode(largeNonBudgetPayload);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (let off = 0; off < bytes.byteLength; off += 16 * 1024) {
                controller.enqueue(bytes.subarray(off, Math.min(bytes.byteLength, off + 16 * 1024)));
              }
              controller.close();
            },
          });
          return new Response(stream, { status: 402, headers: { "content-type": "application/json" } });
        }
        if (scenario === "server-error") return new Response("upstream failed", { status: errorStatus });
        if (scenario === "fail-429") return new Response("rate limited", { status: 429 });
        if (scenario === "fail-401") {
          if (upstreamCalls === 1) return new Response('{"error":"bad key"}', { status: 401 });
          return new Response(JSON.stringify({ id: "ok-401-failover" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        const splitIndex = Buffer.from('data: {"choices":[{"delta":{"content":"🚀').length - 2;
        const sseFirst = Buffer.from('data: {"choices":[{"delta":{"content":"🚀"}}]}\n\n');
        const oversizedLine = `data: {"padding":"${"z".repeat(70_000)}","usage":{"prompt_tokens":999,"completion_tokens":1}}\n\n`;
        const usageLine = 'data: {"choices":[],"usage":{"prompt_tokens":19,"completion_tokens":5,"total_tokens":24}}\n\ndata: [DONE]\n\n';
        const isStreamA = req.headers.get("x-stream-role") === "utf8-split";
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            if (isStreamA) {
              controller.enqueue(sseFirst.subarray(0, splitIndex));
              await Bun.sleep(25);
              controller.enqueue(sseFirst.subarray(splitIndex));
              controller.enqueue(Buffer.from(usageLine));
            } else {
              controller.enqueue(Buffer.from(oversizedLine.slice(0, 40_000)));
              await Bun.sleep(10);
              controller.enqueue(Buffer.from(oversizedLine.slice(40_000)));
              if (req.headers.get("x-stream-role") !== "oversized-only") controller.enqueue(Buffer.from(usageLine));
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => savedFetch(input, init), {
      preconnect() {},
    }) as typeof fetch;

    const config = {
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: VIBE_PROVIDER_ID,
      nativeHarnessOnly: true,
      apiKeys: [{ id: "vibe", name: "vibe", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: [VIBE_PROVIDER_ID, VIBE_PROVIDER_ID] }],
      providers: {
        [VIBE_PROVIDER_ID]: {
          adapter: "openai-chat",
          authMode: "key",
          apiKey: "vibe-k1",
          apiKeyPool: [
            { id: "vibe-k1", key: "vibe-k1" },
            { id: "vibe-k2", key: "vibe-k2" },
          ],
          baseUrl: `${upstream.url.origin}/v1`,
          allowPrivateNetwork: true,
          liveModels: false,
        },
      },
      clientIntegrations: { codex: false },
      checkForUpdates: false,
      syncResumeHistory: false,
    } as OcxConfig;
    saveConfig(config);
    bindNativeHarnessConfig(config);
    proxy = (await import("../../src/server")).startServer(0);

    const postVibe = (extraHeaders: Record<string, string> = {}) => new Promise<{ status: number; text: string; requestId: string | string[] | undefined }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port: proxy!.port,
        path: "/vibe/v1/chat/completions",
        method: "POST",
        headers: { authorization: `Bearer ${hubKey}`, "user-agent": vibeUa, "content-type": "application/json", ...extraHeaders },
      }, message => {
        let text = "";
        message.setEncoding("utf8");
        message.on("data", chunk => { text += chunk; });
        message.on("end", () => resolve({ status: message.statusCode ?? 0, text, requestId: message.headers["x-opencodex-request-id"] }));
      });
      req.on("error", reject);
      req.end('{"model":"devstral-latest","messages":[]}');
    });

    const gzipRes = await postVibe();
    expect(gzipRes.status).toBe(200);
    expect(upstreamCalls).toBe(2);

    clearKeyCooldowns(VIBE_PROVIDER_ID);
    await flushVibeKeyCooldownWritesForTests();

    scenario = "non-budget-402-small";
    upstreamCalls = 0;
    const small402 = await postVibe();
    expect(small402.status).toBe(402);
    expect(JSON.parse(small402.text)).toEqual({ code: "card_declined" });
    expect(upstreamCalls).toBe(1);

    scenario = "non-budget-402-large";
    upstreamCalls = 0;
    const large402 = await postVibe();
    expect(large402.status).toBe(402);
    expect(large402.text).toBe(largeNonBudgetPayload);
    expect(upstreamCalls).toBe(1);

    scenario = "fail-401";
    upstreamCalls = 0;
    const res401 = await postVibe();
    expect(res401.status).toBe(200);
    expect(upstreamCalls).toBe(2);

    for (const failed of ["gzip-budget-402", "fail-401", "fail-429"] as const) {
      clearKeyCooldowns(VIBE_PROVIDER_ID);
      scenario = failed;
      upstreamCalls = 0;
      const single = await postVibe({ "x-opencodex-max-sends": "1" });
      expect(single.status).toBe(failed === "gzip-budget-402" ? 402 : failed === "fail-401" ? 401 : 429);
      expect(upstreamCalls).toBe(1);
    }

    for (const status of [502, 503, 504]) {
      clearKeyCooldowns(VIBE_PROVIDER_ID);
      scenario = "server-error";
      errorStatus = status;
      upstreamCalls = 0;
      const single = await postVibe({ "x-opencodex-max-sends": "1" });
      expect(single.status).toBe(status);
      expect(upstreamCalls).toBe(1);
    }

    clearKeyCooldowns(VIBE_PROVIDER_ID);
    scenario = "sse-utf8-oversize";
    clearRequestLogsForTests();
    const [sseA, sseB] = await Promise.all([
      postVibe({ "x-stream-role": "utf8-split" }),
      postVibe({ "x-stream-role": "oversized-line" }),
    ]);
    expect(sseA.status).toBe(200);
    expect(sseA.text).toContain("🚀");
    expect(sseB.status).toBe(200);
    expect(sseB.text).toContain('"total_tokens":24');

    const logs = (await import("../../src/server/request-log")).getRequestLogEntries();
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const entry of logs.slice(-2)) {
      expect(entry.usage?.inputTokens).toBe(19);
      expect(entry.usage?.outputTokens).toBe(5);
      expect(entry.usage?.totalTokens).toBe(24);
    }

    const oversizedOnly = await postVibe({ "x-stream-role": "oversized-only" });
    expect(oversizedOnly.text).toContain('"prompt_tokens":999');
    const oversizedLog = (await import("../../src/server/request-log")).getRequestLogEntries().find(entry => entry.requestId === oversizedOnly.requestId);
    expect(oversizedLog).toBeDefined();
    expect(oversizedLog?.usage).toBeUndefined();

    // Raw TCP server that truncates a 402 body mid-stream -> must settle 502 without leaking ActiveTurnLease.
    let dropSends = 0;
    const dropServer = createNetServer(socket => {
      socket.once("data", bytes => {
        dropSends++;
        if (bytes.toString().includes("x-stream-role: no-headers")) {
          socket.destroy();
        } else if (bytes.toString().includes("x-stream-role: broken-success")) {
          socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 500\r\n\r\ndata: {\"choices\":[]}\n\n");
          setTimeout(() => socket.end(), 50);
        } else if (bytes.toString().includes("x-stream-role: broken-gzip-error")) {
          socket.write("HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: 500\r\n\r\n");
          socket.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
          setTimeout(() => socket.destroy(), 20);
        } else {
          socket.write("HTTP/1.1 402 Payment Required\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"partial\":");
          socket.destroy();
        }
      });
    });
    await new Promise<void>(resolve => dropServer.listen(0, "127.0.0.1", () => resolve()));
    const dropPort = (dropServer.address() as { port: number }).port;
    const dropConfig = {
      ...config,
      metricsExport: { enabled: true },
      providers: {
        [VIBE_PROVIDER_ID]: {
          adapter: "openai-chat",
          authMode: "key",
          apiKey: "drop-key-one",
          apiKeyPool: [{ id: "drop-one", key: "drop-key-one" }, { id: "drop-two", key: "drop-key-two" }],
          baseUrl: `http://127.0.0.1:${dropPort}/v1`,
          allowPrivateNetwork: true,
          liveModels: false,
        },
      },
    } as OcxConfig;
    await proxy!.stop(true);
    const savedAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    const dropAdminToken = `ocx_admin_${"a".repeat(43)}`;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = dropAdminToken;
    saveConfig(dropConfig);
    bindNativeHarnessConfig(dropConfig);
    proxy = (await import("../../src/server")).startServer(0);

    try {
      const dropRes = await postVibe({ "x-opencodex-max-sends": "1" });
      expect(dropRes.status).toBe(502);
      expect(dropSends).toBe(1);
      const dropLog = (await import("../../src/server/request-log")).getRequestLogEntries().find(entry => entry.requestId === dropRes.requestId);
      expect(dropLog?.spend?.sends).toBe(1);
      expect((await import("../../src/server/lifecycle")).getActiveTurnCount()).toBe(0);

      // Mid-stream TCP reset while scrubbing a compressed non-2xx body must settle cleanly (502, logged, metrics, no lease leak).
      const brokenGzipRes = await postVibe({ "x-opencodex-max-sends": "1", "x-stream-role": "broken-gzip-error" });
      expect(brokenGzipRes.status).toBe(502);
      const brokenGzipLog = (await import("../../src/server/request-log")).getRequestLogEntries().find(entry => entry.requestId === brokenGzipRes.requestId);
      expect(brokenGzipLog?.status).toBe(502);
      expect((await import("../../src/server/lifecycle")).getActiveTurnCount()).toBe(0);
      const metricsResp = await fetch(new URL("/api/metrics", proxy!.url), {
        headers: { "x-opencodex-api-key": dropAdminToken },
      });
      expect(metricsResp.status).toBe(200);
      const metricsText = await metricsResp.text();
      expect(metricsText).toContain('opencodex_logical_requests_total{protocol="vibe",result="failed"} 2');
      await new Promise<void>(resolve => {
        const req = request({ host: "127.0.0.1", port: proxy!.port, path: "/vibe/v1/chat/completions", method: "POST",
          headers: { authorization: `Bearer ${hubKey}`, "user-agent": vibeUa, "x-stream-role": "broken-success" } }, message => {
          message.resume();
          message.on("aborted", () => resolve());
          message.on("error", () => resolve());
        });
        req.on("error", () => resolve());
        req.end('{"model":"broken-stream-test","messages":[]}');
      });
      const brokenLogs = (await import("../../src/server/request-log")).getRequestLogEntries();
      const brokenLog = brokenLogs.find(entry => entry.model === "broken-stream-test");
      expect(brokenLog?.status).toBe(502);
      expect(brokenLog?.attempts?.[0]?.streamAborted).toBe(true);
      const ambiguous = await postVibe({ "x-opencodex-max-sends": "1", "x-stream-role": "no-headers" });
      const ambiguousLog = (await import("../../src/server/request-log")).getRequestLogEntries().find(entry => entry.requestId === ambiguous.requestId);
      expect(ambiguousLog?.spend?.sends).toBe(1);
      expect(ambiguousLog?.failureCause).toBe("transport-ambiguous");
      await new Promise<void>(resolve => dropServer.close(() => resolve()));

      const connectionRes = await postVibe({ "x-opencodex-max-sends": "1" });
      expect(connectionRes.status).toBe(503);
      const connectionLog = (await import("../../src/server/request-log")).getRequestLogEntries().find(entry => entry.requestId === connectionRes.requestId);
      expect(connectionLog?.spend?.sends).toBe(0);
    } finally {
      if (savedAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = savedAdminToken;
    }
  });

  test("scans past multiple 402 billing_vibe_budget_exhausted keys, records cached tokens, and preserves sibling parks across key management", async () => {
    await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
    await proxy?.stop(true);
    proxy = undefined;
    await upstream?.stop(true);
    upstream = undefined;
    resetVibePassthroughKeyStateForTests();
    clearKeyCooldowns();

    let calls = 0;
    const seenBearers: string[] = [];
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        calls++;
        await req.arrayBuffer();
        const auth = req.headers.get("authorization") ?? "";
        seenBearers.push(auth);
        if (auth !== "Bearer vibe-k4") {
          return new Response(JSON.stringify({ code: "billing_vibe_budget_exhausted", message: "monthly limit hit" }), {
            status: 402,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "ok-4",
            choices: [{ message: { role: "assistant", content: "healthy fourth key" } }],
            usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130, prompt_tokens_details: { cached_tokens: 96 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const config: OcxConfig = {
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: VIBE_PROVIDER_ID,
      nativeHarnessOnly: true,
      apiKeys: [{ id: "vibe", name: "vibe", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z" }],
      providers: {
        [VIBE_PROVIDER_ID]: {
          adapter: "openai-chat",
          authMode: "key",
          apiKey: "vibe-k1",
          apiKeyPool: [
            { id: "vibe-k1", key: "vibe-k1" },
            { id: "vibe-k2", key: "vibe-k2" },
            { id: "vibe-k3", key: "vibe-k3" },
            { id: "vibe-k4", key: "vibe-k4" },
          ],
          baseUrl: `${upstream.url.origin}/v1`,
          allowPrivateNetwork: true,
          liveModels: false,
        },
      },
      clientIntegrations: { codex: false },
      checkForUpdates: false,
      syncResumeHistory: false,
    } as OcxConfig;
    const adminToken = `ocx_admin_${"k".repeat(43)}`;
    const savedTestAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    try {
      process.env.OPENCODEX_ADMIN_AUTH_TOKEN = adminToken;
      saveConfig(config);
      bindNativeHarnessConfig(config);
      proxy = (await import("../../src/server")).startServer(0);

      const postVibe = (headers: Record<string, string> = {}) => new Promise<{ status: number; text: string; requestId: string }>((resolve, reject) => {
        const req = request({
          host: "127.0.0.1",
          port: proxy!.port,
          path: "/vibe/v1/chat/completions",
          method: "POST",
          headers: { authorization: `Bearer ${hubKey}`, "user-agent": vibeUa, "content-type": "application/json", ...headers },
        }, res => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", chunk => { text += chunk; });
          res.on("end", () => resolve({
            status: res.statusCode ?? 0,
            text,
            requestId: String(res.headers["x-opencodex-request-id"] ?? ""),
          }));
        });
        req.on("error", reject);
        req.end('{"model":"devstral-latest","messages":[{"role":"user","content":"hi"}],"stream":false}');
      });

      clearRequestLogsForTests();
      const okRes = await postVibe();
      expect(okRes.status).toBe(200);
      expect(JSON.parse(okRes.text).choices[0].message.content).toBe("healthy fourth key");
      expect(calls).toBe(4);
      expect(new Set(seenBearers).size).toBe(4);
      await flushVibeKeyCooldownWritesForTests();

      const logEntry = (await import("../../src/server/request-log")).getRequestLogEntries().find(entry => entry.requestId === okRes.requestId);
      expect(logEntry?.usage).toEqual({
        inputTokens: 120,
        outputTokens: 10,
        totalTokens: 130,
        cachedInputTokens: 96,
        cacheReadInputTokens: 96,
      });

      // Adding, activating, pausing/unpausing, or removing another pooled key must NOT wipe parked 402 sibling keys on disk.
      const addRes = await fetch(new URL("/api/providers/keys", proxy.url), {
        method: "POST",
        headers: { "x-opencodex-api-key": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ name: VIBE_PROVIDER_ID, key: "vibe-k5", label: "fifth" }),
      });
      expect(addRes.status).toBe(201);
      const { id: fifthId } = await addRes.json() as { id: string };

      const useRes = await fetch(new URL("/api/providers/keys/active", proxy.url), {
        method: "PUT",
        headers: { "x-opencodex-api-key": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ name: VIBE_PROVIDER_ID, id: fifthId }),
      });
      expect(useRes.status).toBe(200);

      const pauseRes = await fetch(new URL("/api/providers/keys/pause", proxy.url), {
        method: "PUT",
        headers: { "x-opencodex-api-key": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ name: VIBE_PROVIDER_ID, id: fifthId, paused: true }),
      });
      expect(pauseRes.status).toBe(200);

      const resumeRes = await fetch(new URL("/api/providers/keys/pause", proxy.url), {
        method: "PUT",
        headers: { "x-opencodex-api-key": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ name: VIBE_PROVIDER_ID, id: fifthId, paused: false }),
      });
      expect(resumeRes.status).toBe(200);

      const delRes = await fetch(new URL(`/api/providers/keys?name=${VIBE_PROVIDER_ID}&id=${encodeURIComponent(fifthId)}`, proxy.url), {
        method: "DELETE",
        headers: { "x-opencodex-api-key": adminToken },
      });
      expect(delRes.status).toBe(200);

      await flushVibeKeyCooldownWritesForTests();
      const persisted = JSON.parse(readFileSync(join(home, "vibe-key-cooldowns.json"), "utf8")) as { parks: Record<string, number> };
      expect(Object.keys(persisted.parks).sort()).toEqual(["vibe-k1", "vibe-k2", "vibe-k3"]);

      // Pre-hydration key-scoped clear of a parked key (vibe-k1) must remove it from both memory and disk while keeping vibe-k2/k3 parked.
      resetVibePassthroughKeyStateForTests();
      const { clearKeyCooldown } = await import("../../src/providers/api-key-cooldowns");
      clearKeyCooldown(VIBE_PROVIDER_ID, "vibe-k1");
      await flushVibeKeyCooldownWritesForTests();
      const afterPreHydrationClear = JSON.parse(readFileSync(join(home, "vibe-key-cooldowns.json"), "utf8")) as { parks: Record<string, number> };
      expect(Object.keys(afterPreHydrationClear.parks).sort()).toEqual(["vibe-k2", "vibe-k3"]);
      const unparkedChoice = chooseVibeKey(config.providers[VIBE_PROVIDER_ID], null, new Set(["vibe-k4"]));
      expect(unparkedChoice.kind === "key" && unparkedChoice.key.id).toBe("vibe-k1");

      // Key scoped only to mistral-vibe honoring x-opencodex-max-sends: 1 still fails fast on 1 send.
      await proxy.stop(true);
      resetVibePassthroughKeyStateForTests();
      clearKeyCooldowns();
      const singleKeyConfig: OcxConfig = {
        ...config,
        apiKeys: [{ id: "vibe-only", name: "vibe-only", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: [VIBE_PROVIDER_ID] }],
        providers: {
          [VIBE_PROVIDER_ID]: {
            adapter: "openai-chat",
            authMode: "key",
            apiKey: "vibe-k1",
            apiKeyPool: [
              { id: "vibe-k1", key: "vibe-k1" },
              { id: "vibe-k2", key: "vibe-k2" },
            ],
            baseUrl: `${upstream.url.origin}/v1`,
            allowPrivateNetwork: true,
            liveModels: false,
          },
        },
      };
      saveConfig(singleKeyConfig);
      bindNativeHarnessConfig(singleKeyConfig);
      proxy = (await import("../../src/server")).startServer(0);
      calls = 0;
      const fastFail = await postVibe({ "x-opencodex-max-sends": "1" });
      expect(fastFail.status).toBe(402);
      expect(calls).toBe(1);

      // Bounded 402 failover stops at 1 + MAX_VIBE_BUDGET_EXHAUSTED_FAILOVERS (13 sends) across 14 keys.
      await proxy.stop(true);
      resetVibePassthroughKeyStateForTests();
      clearKeyCooldowns();
      const fourteenPool = Array.from({ length: 14 }, (_, idx) => ({ id: `k-${idx + 1}`, key: `vibe-m-${idx + 1}` }));
      const fourteenConfig: OcxConfig = {
        ...config,
        providers: {
          [VIBE_PROVIDER_ID]: {
            adapter: "openai-chat",
            authMode: "key",
            apiKey: fourteenPool[0]!.key,
            apiKeyPool: fourteenPool,
            baseUrl: `${upstream.url.origin}/v1`,
            allowPrivateNetwork: true,
            liveModels: false,
          },
        },
      };
      saveConfig(fourteenConfig);
      bindNativeHarnessConfig(fourteenConfig);
      proxy = (await import("../../src/server")).startServer(0);
      calls = 0;
      const capped402 = await postVibe();
      expect(capped402.status).toBe(402);
      expect(calls).toBe(13);
    } finally {
      if (savedTestAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = savedTestAdminToken;
    }
  });
});
