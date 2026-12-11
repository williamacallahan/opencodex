import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadConfig, saveConfig } from "../../src/config";
import { saveCredential } from "../../src/oauth/store";
import { clearGenericFailoverHealth } from "../../src/oauth/generic-account-failover";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { clearAccountQuotaCache } from "../../src/providers/quota";
import { resetAgyAccountState } from "../../src/server/agy-passthrough-accounts";
import { observeAgyUsage, setAgyUsageDrainGraceMsForTests } from "../../src/server/agy-passthrough-usage";
import { clearRequestLogsForTests, getRequestLogEntries, type RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const hubKey = `ocx_data_${"a".repeat(40)}`;
const metadata = { promptTokenCount: 4096, candidatesTokenCount: 123, cachedContentTokenCount: 2048 };
const event = (usage?: object) => `data: ${JSON.stringify({ response: usage ? { usageMetadata: usage } : { candidates: [] } })}\r\n\r\n`;

describe("agy generation usage", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let savedFetch: typeof fetch;
  let release: () => void;
  let upstream: ReturnType<typeof Bun.serve>;
  let proxy: ReturnType<typeof import("../../src/server").startServer>;
  let reply: () => Response;
  let info: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-agy-usage-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    release = acquireOwnedSpendHome();
    clearRequestLogsForTests();
    clearGenericFailoverHealth(); clearPoolRotationState(); resetAgyAccountState(); clearAccountQuotaCache();
    await saveCredential("google-antigravity", { access: "synthetic-access", refresh: "synthetic-refresh", expires: Date.now() + 3_600_000,
      accountId: "synthetic-account", projectId: "synthetic-project" });
    reply = () => new Response(event(), { headers: { "content-type": "text/event-stream" } });
    upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => reply() });
    savedFetch = globalThis.fetch;
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === upstream.url.origin || (proxy && url.origin === `http://127.0.0.1:${proxy.port}`)) return savedFetch(input, init);
      throw new Error("fixture blocked unexpected network");
    }, { preconnect() {} }) as typeof fetch;
    const config: OcxConfig = {
      port: 0, hostname: "0.0.0.0", defaultProvider: "google-antigravity", nativeHarnessOnly: true,
      apiKeys: [{ id: "agy", name: "fixture", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z" }],
      providers: { "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin,
        allowPrivateNetwork: true, googleMode: "cloud-code-assist", models: ["gemini-3.8-flash"], liveModels: false } },
      clientIntegrations: { codex: false }, checkForUpdates: false, syncResumeHistory: false,
    } as OcxConfig;
    saveConfig(config);
    proxy = (await import("../../src/server")).startServer(0);
    info = spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(async () => {
    await proxy?.stop(true);
    await upstream?.stop(true);
    info?.mockRestore();
    await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
    globalThis.fetch = savedFetch;
    clearGenericFailoverHealth(); clearPoolRotationState(); resetAgyAccountState(); clearAccountQuotaCache();
    release?.();
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
    removeTreeWithRetry(home);
  });

  async function send(method = "streamGenerateContent", requestBody = '{"sessionId":"123"}', interrupted = false, onBytes?: (bytes: Buffer) => void) {
    const response = await new Promise<{ bytes: Buffer; headers: import("node:http").IncomingHttpHeaders; status: number }>((resolve, reject) => {
      const outgoing = request({ host: "127.0.0.1", port: proxy.port, path: `/agy/v1internal:${method}?alt=sse`, method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "content-type": "application/json", "accept-encoding": "gzip", "user-agent": "antigravity/cli/1.5.12", authorization: "Bearer caller" } }, message => {
        const chunks: Buffer[] = [];
        message.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.from(chunk));
          onBytes?.(Buffer.concat(chunks));
        });
        const finish = () => resolve({ bytes: Buffer.concat(chunks), headers: message.headers, status: message.statusCode ?? 0 });
        message.on("end", finish);
        if (interrupted) message.on("error", finish);
      });
      outgoing.on("error", error => interrupted ? resolve({ bytes: Buffer.alloc(0), headers: {}, status: 0 }) : reject(error));
      outgoing.end(`{"project":"synthetic-project","request":${requestBody}}`);
    });
    for (let wait = 0; wait < 200 && getRequestLogEntries().length === 0; wait++) await Bun.sleep(10);
    const row = getRequestLogEntries()[0];
    if (!row) throw new Error("no finished request log");
    const line = info.mock.calls.map((call: unknown[]) => String(call[0])).find((text: string) => text.includes("event=prompt_cache.outcome"));
    return { ...response, row, line };
  }

  test("records final SSE usage and preserves the response bytes", async () => {
    const body = event({ promptTokenCount: 9, candidatesTokenCount: 1 }) + event(metadata);
    reply = () => new Response(body, { headers: { "content-type": "text/event-stream", "x-fixture": "kept" } });
    const answer = await send();
    expect(answer.status).toBe(200);
    expect(answer.bytes).toEqual(Buffer.from(body));
    expect(answer.headers["x-fixture"]).toBe("kept");
    expect(answer.row.usage).toMatchObject({ inputTokens: 4096, outputTokens: 123, cachedInputTokens: 2048 });
    expect(answer.line).toContain("telemetry=reported cache_eligible=true prompt_tokens=4096 cached_tokens=2048");
  });

  test("judges cache reuse only when the response names its serving model", async () => {
    // The lane logs the RPC method as its model, so without a model two models' turns would share one history.
    reply = () => new Response(event(metadata), { headers: { "content-type": "text/event-stream" } });
    expect((await send()).line).toContain("reuse_expectation=unknown");

    clearRequestLogsForTests();
    info.mockClear();
    const named = `data: ${JSON.stringify({ response: { usageMetadata: metadata, modelVersion: "gemini-3.8-flash" } })}\r\n\r\n`;
    reply = () => new Response(named, { headers: { "content-type": "text/event-stream" } });
    const judged = await send();
    expect(judged.line).toContain("reuse_expectation=fill reuse_reason=no_observed_predecessor");
    // The request log still names the RPC method, which operators read to prove an account served.
    expect(judged.row.model).toBe("streamGenerateContent");
    // The cache line names the model the response reported, so its per-model floor applies.
    expect(judged.line).toContain("served_model=gemini-3.8-flash");
  });

  test.each([
    { status: 200, encoding: undefined, diagnostic: "agy_usage_observation=no_usage_observed" },
    { status: 200, encoding: "br", diagnostic: "agy_usage_observation=unsupported_encoding" },
    { status: 400, encoding: undefined, diagnostic: undefined },
  ])("distinguishes missing usage on an Antigravity response with status $status and encoding $encoding", async ({ status, encoding, diagnostic }) => {
    const body = event();
    reply = () => new Response(body, { status, headers: {
      "content-type": "text/event-stream", ...(encoding ? { "content-encoding": encoding } : {}),
    } });
    const answer = await send();
    expect(answer.status).toBe(status);
    expect(answer.bytes).toEqual(Buffer.from(body));
    expect(answer.row.usage).toBeUndefined();
    expect(answer.line).toContain("telemetry=missing cache_eligible=false prompt_tokens=0 cached_tokens=0");
    expect(answer.line).toContain(`succeeded=${status === 200} usage_status=unreported`);
    if (diagnostic) expect(answer.line).toContain(diagnostic);
    else expect(answer.line).not.toContain("agy_usage_observation=");
  });

  test("reports an incomplete observation when the relay fails after a usage frame", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const frame = Buffer.from(event(metadata));
    let receivedFrame = false;
    let upstreamResponse: import("node:http").ServerResponse | undefined;
    const failingUpstream = createServer((_req, res) => {
      upstreamResponse = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame);
    });
    try {
      await new Promise<void>(resolve => failingUpstream.listen(0, "127.0.0.1", resolve));
      const address = failingUpstream.address();
      if (!address || typeof address === "string") throw new Error("no fixture address");
      const config = loadConfig();
      config.providers["google-antigravity"]!.baseUrl = `http://127.0.0.1:${address.port}`;
      saveConfig(config);
      await proxy.stop(true);
      proxy = (await import("../../src/server")).startServer(0);
      const answer = await send("streamGenerateContent", '{"sessionId":"123"}', true, bytes => {
        if (bytes.includes(frame)) {
          receivedFrame = true;
          upstreamResponse?.destroy();
        }
      });
      expect(receivedFrame).toBe(true);
      expect(answer.row.status).toBe(502);
      expect(answer.row.usage).toBeUndefined();
      expect(answer.line).toContain("telemetry=missing cache_eligible=false prompt_tokens=0 cached_tokens=0");
      expect(answer.line).toContain("succeeded=false usage_status=unreported agy_usage_observation=stream_incomplete");
      expect(warning.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes("[agy-passthrough] upstream failure") && String(call[0]).includes('"phase":"body"'),
      )).toBe(true);
    } finally {
      try {
        upstreamResponse?.destroy();
        if (failingUpstream.listening) await new Promise<void>((resolve, reject) => failingUpstream.close(error => error ? reject(error) : resolve()));
      } finally {
        warning.mockRestore();
      }
    }
  });

  test("records usage without a cache counter as a measured zero", async () => {
    reply = () => new Response(event({ promptTokenCount: 4096, candidatesTokenCount: 123 }), { headers: { "content-type": "text/event-stream" } });
    const answer = await send();
    expect(answer.row.usage).toMatchObject({ inputTokens: 4096, outputTokens: 123, cachedInputTokens: 0 });
    expect(answer.line).toContain("telemetry=reported cache_eligible=true prompt_tokens=4096 cached_tokens=0");
  });

  test("keeps a cold subagent cascade out of its parent's cache history", async () => {
    const root = "11111111-1111-4111-8111-111111111111";
    const child = "22222222-2222-4222-8222-222222222222";
    const requestFor = (cascadeId: string) => JSON.stringify({
      labels: { trajectory_id: "33333333-3333-4333-8333-333333333333", cascade_id: cascadeId, root_cascade_id: root },
      contents: [{ role: "user", parts: [{ text: cascadeId }] }],
    });
    // Every response names the model but omits the cache counter, which this lane reads as a miss.
    reply = () => new Response(
      `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash",
        usageMetadata: { promptTokenCount: 131072, candidatesTokenCount: 1 } } })}\r\n\r\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
    expect((await send("streamGenerateContent", requestFor(root))).line).toContain("reuse_expectation=fill");
    clearRequestLogsForTests();
    info.mockClear();
    const firstChild = await send("streamGenerateContent", requestFor(child));
    expect(firstChild.row.harnessAgentId).toBe(child);
    expect(firstChild.line).toContain("reuse_expectation=fill reuse_reason=no_observed_predecessor");
    expect(firstChild.line).not.toContain("lost_cached_tokens=");
  });

  test("applies the serving model's minimum cacheable prompt", async () => {
    const small = `data: ${JSON.stringify({ response: { usageMetadata: { promptTokenCount: 2048, candidatesTokenCount: 1 }, modelVersion: "gemini-3.8-flash" } })}\r\n\r\n`;
    reply = () => new Response(small, { headers: { "content-type": "text/event-stream" } });
    expect((await send()).line)
      .toContain("telemetry=reported cache_eligible=false prompt_tokens=2048 cached_tokens=0");
  });

  test("treats a present zero cache counter as reported", async () => {
    reply = () => new Response(event({ ...metadata, cachedContentTokenCount: 0 }), { headers: { "content-type": "text/event-stream" } });
    const answer = await send();
    expect(answer.row.usage?.cachedInputTokens).toBe(0);
    expect(answer.line).toContain("telemetry=reported cache_eligible=true prompt_tokens=4096 cached_tokens=0");
  });

  test("observes gzip usage while relaying the compressed bytes unchanged", async () => {
    const compressed = gzipSync(Buffer.from(event(metadata)));
    reply = () => new Response(compressed, { headers: { "content-type": "text/event-stream", "content-encoding": "gzip" } });
    const answer = await send();
    expect(answer.bytes).toEqual(compressed);
    expect(answer.headers["content-encoding"]).toBe("gzip");
    expect(answer.row.usage).toMatchObject({ inputTokens: 4096, outputTokens: 123, cachedInputTokens: 2048 });
  });

  test("reads the last wrapped response in a JSON array", async () => {
    const body = JSON.stringify([{ response: { usageMetadata: { promptTokenCount: 1 } } }, { response: { usageMetadata: metadata } }]);
    reply = () => new Response(body, { headers: { "content-type": "application/json" } });
    const answer = await send("generateContent");
    expect(answer.bytes).toEqual(Buffer.from(body));
    expect(answer.row.usage).toMatchObject({ inputTokens: 4096, outputTokens: 123, cachedInputTokens: 2048 });
  });

  test.each(["identity", "gzip"])("reports the JSON observation limit for %s without changing the reply", async encoding => {
    const json = Buffer.from(JSON.stringify([{ response: { candidates: [{ text: "x".repeat(600 * 1024) }] } }, { response: { usageMetadata: metadata } }]));
    const body = encoding === "gzip" ? gzipSync(json) : json;
    reply = () => new Response(body, { headers: { "content-type": "application/json", "content-encoding": encoding } });
    const oversized = await send("generateContent");
    expect(oversized.status).toBe(200);
    expect(oversized.headers["content-encoding"]).toBe(encoding);
    expect(oversized.bytes).toEqual(body);
    expect(oversized.row.usage).toBeUndefined();
    expect(oversized.line).toContain("agy_usage_observation=json_body_too_large");
  });

  test("does not observe a response that is neither SSE nor JSON", async () => {
    const text = event(metadata);
    reply = () => new Response(text, { headers: { "content-type": "text/plain" } });
    const plain = await send();
    expect(plain.bytes).toEqual(Buffer.from(text));
    expect(plain.row.usage).toBeUndefined();
  });

  test.each(["identity", "gzip"] as const)("skips >64 KiB SSE lines in O(1) memory and still captures trailing usageMetadata (%s)", async encoding => {
    const oversizedToolChunk = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", candidates: [{ content: { parts: [{ text: "x".repeat(120_000) }] } }] } })}\r\n\r\n`;
    const trailingUsage = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", usageMetadata: metadata } })}\r\n\r\n`;
    const raw = Buffer.from(oversizedToolChunk + trailingUsage);
    const wire = encoding === "gzip" ? gzipSync(raw) : raw;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Irregular slices guarantee the >64 KiB line and its terminating LF cross chunk boundaries.
        for (let offset = 0; offset < wire.byteLength; offset += 16_381) {
          controller.enqueue(wire.subarray(offset, Math.min(offset + 16_381, wire.byteLength)));
        }
        controller.close();
      },
    });
    reply = () => new Response(stream, {
      headers: { "content-type": "text/event-stream", ...(encoding === "gzip" ? { "content-encoding": "gzip" } : {}) },
    });
    const answer = await send();
    expect(answer.status).toBe(200);
    expect(answer.bytes).toEqual(wire);
    expect(answer.row.usage).toMatchObject({ inputTokens: 4096, outputTokens: 123, cachedInputTokens: 2048 });
    expect(answer.line).toContain("telemetry=reported cache_eligible=true prompt_tokens=4096 cached_tokens=2048");
    expect(answer.line).toContain("served_model=gemini-3.8-flash");
    expect(answer.line).not.toContain("agy_usage_observation=");
  });

  test("reports sse_line_too_large when an oversized SSE line leaves no usage observed", async () => {
    const body = `data: ${JSON.stringify({ response: { candidates: [{ text: "x".repeat(100_000) }], usageMetadata: metadata } })}\r\n\r\n`;
    reply = () => new Response(body, { headers: { "content-type": "text/event-stream" } });
    const answer = await send();
    expect(answer.bytes).toEqual(Buffer.from(body));
    expect(answer.row.usage).toBeUndefined();
    expect(answer.line).toContain("agy_usage_observation=sse_line_too_large");
  });

  test("reports distinct typed causes for decoder_error, backpressure, drain_timeout, and stream_incomplete", async () => {
    // 1. Corrupt gzip payload triggers decoder_error while relaying raw bytes untouched.
    const corruptGzip = Buffer.from("not-valid-gzip-bytes");
    reply = () => new Response(corruptGzip, { headers: { "content-type": "text/event-stream", "content-encoding": "gzip" } });
    const decodedFail = await send();
    expect(decodedFail.status).toBe(200);
    expect(decodedFail.bytes).toEqual(corruptGzip);
    expect(decodedFail.row.usage).toBeUndefined();
    expect(decodedFail.line).toContain("agy_usage_observation=decoder_error");

    const baseCtx = (): RequestLogContext => ({ model: "streamGenerateContent", provider: "google-antigravity" });

    // 2. Flooded gzip decoder queue records backpressure.
    const backpressureCtx = baseCtx();
    const backpressureObserver = observeAgyUsage("text/event-stream", "gzip", backpressureCtx)!;
    const smallPart = gzipSync(Buffer.from(event(metadata)));
    for (let i = 0; i < 300; i++) backpressureObserver.observe(smallPart);
    await backpressureObserver.finish(true);
    expect(backpressureCtx.agyUsageObservation).toBe("backpressure");

    // 3. Unfinished stream records stream_incomplete without emitting usage.
    const incompleteCtx = baseCtx();
    const incompleteObserver = observeAgyUsage("text/event-stream", null, incompleteCtx)!;
    incompleteObserver.observe(Buffer.from(event(metadata)));
    await incompleteObserver.finish(false);
    expect(incompleteCtx.agyUsageObservation).toBe("stream_incomplete");
    expect(incompleteCtx.usage).toBeUndefined();

    // 4. Slow gzip drain exceeding drain grace window records drain_timeout.
    const drainCtx = baseCtx();
    setAgyUsageDrainGraceMsForTests(0);
    try {
      const drainObserver = observeAgyUsage("text/event-stream", "gzip", drainCtx)!;
      drainObserver.observe(gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x61)));
      await drainObserver.finish(true);
      expect(drainCtx.agyUsageObservation).toBe("drain_timeout");
    } finally {
      setAgyUsageDrainGraceMsForTests(undefined);
    }
  });

  test("preserves an earlier cached token count when a trailing SSE chunk omits cachedContentTokenCount", async () => {
    const firstChunk = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash",
      usageMetadata: { promptTokenCount: 150_000, candidatesTokenCount: 10, cachedContentTokenCount: 120_000 } } })}\r\n\r\n`;
    const trailingChunk = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash",
      usageMetadata: { promptTokenCount: 150_000, candidatesTokenCount: 42 } } })}\r\n\r\n`;
    reply = () => new Response(firstChunk + trailingChunk, { headers: { "content-type": "text/event-stream" } });
    const answer = await send("streamGenerateContent");
    expect(answer.row.usage).toMatchObject({ inputTokens: 150_000, outputTokens: 42, cachedInputTokens: 120_000 });
    expect(answer.line).toContain("cached_tokens=120000");
  });

  test("does not turn cache reads larger than the whole Google prompt into an eligible denominator", async () => {
    reply = () => new Response(event({ ...metadata, cachedContentTokenCount: 8192 }), { headers: { "content-type": "text/event-stream" } });
    const answer = await send();
    expect(answer.row.usage).toMatchObject({ inputTokens: 4096, outputTokens: 123 });
    expect(answer.row.usage?.cachedInputTokens).toBeUndefined();
    expect(answer.line).toContain("telemetry=missing cache_eligible=false prompt_tokens=4096 cached_tokens=0");
  });

  test("does not retain an invalid cache count across partial SSE updates", async () => {
    const invalid = event({ promptTokenCount: 4096, candidatesTokenCount: 1, cachedContentTokenCount: 8192 });
    const partial = event({ promptTokenCount: 16384, candidatesTokenCount: 42 });
    reply = () => new Response(invalid + partial, { headers: { "content-type": "text/event-stream" } });
    const missing = await send();
    expect(missing.row.usage).toMatchObject({ inputTokens: 16384, outputTokens: 42 });
    expect(missing.row.usage?.cachedInputTokens).toBeUndefined();
    expect(missing.line).toContain("telemetry=missing cache_eligible=false prompt_tokens=16384 cached_tokens=0");

    clearRequestLogsForTests();
    info.mockClear();
    reply = () => new Response(invalid + partial + event({ cachedContentTokenCount: 8192 }), { headers: { "content-type": "text/event-stream" } });
    const valid = await send();
    expect(valid.row.usage?.cachedInputTokens).toBe(8192);
    expect(valid.line).toContain("telemetry=reported cache_eligible=true prompt_tokens=16384 cached_tokens=8192");
  });

  test("preserves modelVersion and trailing usageMetadata across hundreds of skipped delta chunks", async () => {
    const modelChunk = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", candidates: [{ content: { parts: [{ text: "start" }] } }] } })}\n\n`;
    const deltas = Array.from({ length: 300 }, (_, i) =>
      `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", candidates: [{ content: { parts: [{ text: `tok-${i}` }] } }] } })}\n\n`,
    ).join("");
    const finalChunk = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", usageMetadata: metadata } })}\n\n`;
    const body = modelChunk + deltas + finalChunk;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split across small irregular byte slices so SSE lines cross chunk boundaries.
        const bytes = new TextEncoder().encode(body);
        for (let offset = 0; offset < bytes.byteLength; offset += 53) {
          controller.enqueue(bytes.subarray(offset, Math.min(offset + 53, bytes.byteLength)));
        }
        controller.close();
      },
    });
    reply = () => new Response(stream, { headers: { "content-type": "text/event-stream" } });
    const answer = await send("streamGenerateContent");
    expect(answer.row.usage).toMatchObject({ inputTokens: 4096, outputTokens: 123, cachedInputTokens: 2048 });
    expect(answer.line).toContain("served_model=gemini-3.8-flash");
  });

  test("skips prompt_cache.outcome telemetry for agy_rpc metadata calls such as loadCodeAssist", async () => {
    reply = () => new Response(JSON.stringify({ cloudaicompanionProject: "synthetic-project" }), {
      headers: { "content-type": "application/json" },
    });
    const answer = await send("loadCodeAssist");
    expect(answer.status).toBe(200);
    expect(answer.row.model).toBe("loadCodeAssist");
    expect(answer.line).toBeUndefined();
  });

  test("preserves prompt, output, cached, and thought counts across partial or zeroed trailing streamGenerateContent chunks", async () => {
    const chunk1 = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash",
      usageMetadata: { promptTokenCount: 24_000, cachedContentTokenCount: 20_480, candidatesTokenCount: 15, thoughtsTokenCount: 300 } } })}\n\n`;
    const chunk2 = `data: ${JSON.stringify({ response: {
      usageMetadata: { candidatesTokenCount: 48 } } })}\n\n`;
    const chunk3 = `data: ${JSON.stringify({ response: {
      usageMetadata: { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 48 } } })}\n\n`;
    reply = () => new Response(chunk1 + chunk2 + chunk3, { headers: { "content-type": "text/event-stream" } });
    const turn1 = await send("streamGenerateContent", '{"sessionId":"777001"}');
    expect(turn1.row.usage).toMatchObject({ inputTokens: 24_000, outputTokens: 48, cachedInputTokens: 20_480, reasoningOutputTokens: 300 });
    expect(turn1.line).toContain("prompt_tokens=24000 cached_tokens=20480");

    // Turn 2 reads the warm prefix cached on Turn 1 without losing continuity to a zeroed prompt_tokens.
    clearRequestLogsForTests();
    info.mockClear();
    await Bun.sleep(3);
    const nextChunk = `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash",
      usageMetadata: { promptTokenCount: 24_500, cachedContentTokenCount: 23_936, candidatesTokenCount: 20 } } })}\n\n`;
    reply = () => new Response(nextChunk, { headers: { "content-type": "text/event-stream" } });
    const turn2 = await send("streamGenerateContent", '{"sessionId":"777001"}');
    expect(turn2.line).toContain("reuse_expectation=reuse reuse_reason=token_continuity");
    expect(turn2.line).toContain("expected_cached_tokens=23936");
  });
});
