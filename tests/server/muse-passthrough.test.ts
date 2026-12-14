/**
 * The `/muse` and product `/muse-code/*` pass-through lanes through the real public HTTP listener
 * against a loopback upstream.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { saveConfig } from "../../src/config";
import { captureGatherFlight } from "../../src/codex/catalog/gather-capture";
import { bindNativeHarnessConfig, MUSE_PROVIDER_ID } from "../../src/lib/native-harness";
import { clearAccountQuotaCache, getCachedProviderAccountQuota } from "../../src/providers/quota";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { routeModel } from "../../src/router";
import { abortAndReleaseAllTurns, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { runProviderCompletionTest } from "../../src/server/management/provider-completion-test";
import { resetMusePassthroughKeyStateForTests } from "../../src/server/muse-passthrough-keys";
import { dispatchPublicPassthrough } from "../../src/server/passthrough-dispatch";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { managementFetch } from "../helpers/management-auth";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Captured = { method: string; path: string; query: string; headers: Headers; bytes: Uint8Array };
type RawReply = { status: number; headers: Record<string, string | string[] | undefined>; text: string };

const consoleLogs = captureConsoleEachTest(["log", "info", "warn", "error"]);
afterEach(() => {
  expect(consoleLogs.lines("log")).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("info"), [
    /^\[opencodex\] level=info event=prompt_cache\.outcome /,
    /^\[openai-provider-migration\] Preserved rollback snapshot at /,
  ])).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("warn"), [
    /^\[local-control\] socket path is too long; ocx link status will use the TCP listener$/,
    /^\[muse-passthrough\] upstream failure \{/,
    /^\[opencodex\] level=warn upstream failure request=\S+ caller=\S+ route=\/(?:muse|v1\/chat\/completions|v1\/responses|v1\/messages) /,
    /^⚠️ {2}config\.json provider "meta-muse": configured baseUrl /,
  ])).toEqual([]);
  expect(consoleLogs.lines("error")).toEqual([]);
});

const hubKey = `ocx_data_${"m".repeat(40)}`;
const museScopedKey = `ocx_data_${"s".repeat(40)}`;
const museModelScopedKey = `ocx_data_${"a".repeat(40)}`;
const modelOnlyKey = `ocx_data_${"b".repeat(40)}`;
const otherKey = `ocx_data_${"o".repeat(40)}`;
const meteredKey = "meta-metered-key-1";
const museTokenOne = `LLM|${"1".repeat(8)}|syntheticMuseTokenOne`;
const museTokenTwo = `LLM|${"2".repeat(8)}|syntheticMuseTokenTwo`;
const museUa = "muse-build/1.4.28 (non-interactive; macos-aarch64; build 6e0a20b82fdab9e08ea5fa21cb894d1ef1d7e14c)";

const resetTs = 1_797_150_000;
const weeklyResetTs = 1_797_750_000;

const responsesSseBody = [
  'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress","model":"muse-spark-1.3","output":[]}}\n\n',
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"OK"}\n\n',
  `event: response.subscription_usage\ndata: {"type":"response.subscription_usage","subscription":{"window":{"used_percent":35,"window_duration_mins":300,"resets_at":${resetTs}},"weekly":{"used_percent":12,"resets_at":${weeklyResetTs}}}}\n\n`,
  'event: response.completed\ndata: {"type":"response.completed","sequence_number":2,"response":{"id":"resp_1","object":"response","status":"completed","model":"muse-spark-1.3","output":[],"usage":{"input_tokens":20,"output_tokens":5,"input_tokens_details":{"cached_tokens":4},"output_tokens_details":{"reasoning_tokens":2},"total_tokens":25}}}\n\n',
].join("");

const chatSseBody = [
  'data: {"id":"cmpl-1","choices":[{"delta":{"content":"OK"}}]}\n\n',
  'data: {"id":"cmpl-1","choices":[],"usage":{"prompt_tokens":14,"completion_tokens":3,"total_tokens":17,"prompt_tokens_details":{"cached_tokens":6}}}\n\n',
  "data: [DONE]\n\n",
].join("");

describe("muse pass-through public HTTP lane", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let savedFetch: typeof fetch;
  let release: (() => void) | undefined;
  let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;
  let upstream: ReturnType<typeof Bun.serve> | undefined;
  let calls: Captured[];
  let reply: (captured: Captured) => Response;
  let unexpected: number;

  beforeEach(async () => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-muse-passthrough-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    release = acquireOwnedSpendHome();
    calls = [];
    unexpected = 0;
    clearAccountQuotaCache();
    resetMusePassthroughKeyStateForTests();
    clearRequestLogsForTests();
    reply = captured => {
      if (captured.path === "/v1/responses") {
        return new Response(responsesSseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-muse-upstream": "kept" },
        });
      }
      if (captured.path === "/v1/chat/completions") {
        return new Response(chatSseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-muse-upstream": "kept" },
        });
      }
      if (captured.path === "/muse-code/models") {
        return Response.json({
          object: "list",
          data: [{ id: "muse-spark-1.3", object: "model", owned_by: "meta" }],
        }, { headers: { "x-muse-upstream": "kept" } });
      }
      if (captured.path === "/muse-code/search") {
        return Response.json({
          results: [{ url: "https://example.com", title: "Example", snippet: "Test snippet" }],
        }, { headers: { "x-muse-upstream": "kept" } });
      }
      if (captured.path === "/muse-code/browser_open") {
        return Response.json({
          success: true,
          augmented_context: "Example content",
          outlinks: [],
        }, { headers: { "x-muse-upstream": "kept" } });
      }
      return Response.json({ ok: true, path: captured.path, query: captured.query }, {
        status: 200,
        headers: { "x-muse-upstream": "kept" },
      });
    };
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const captured = {
          method: req.method,
          path: url.pathname,
          query: url.search,
          headers: req.headers,
          bytes: new Uint8Array(await req.arrayBuffer()),
        };
        calls.push(captured);
        return reply(captured);
      },
    });
    savedFetch = globalThis.fetch;
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === upstream?.url.origin || (proxy && url.origin === `http://127.0.0.1:${proxy.port}`)) {
        return savedFetch(input, init);
      }
      unexpected++;
      throw new Error(`muse fixture blocked unexpected network: ${url.origin}`);
    }, { preconnect() {} }) as typeof fetch;
  });

  afterEach(async () => {
    try {
      await proxy?.stop(true);
      proxy = undefined;
      await upstream?.stop(true);
      upstream = undefined;
      resetLifecycleDrainStateForTests();
      await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
      expect(unexpected).toBe(0);
    } finally {
      globalThis.fetch = savedFetch;
      bindNativeHarnessConfig(null);
      clearAccountQuotaCache();
      resetMusePassthroughKeyStateForTests();
      clearRequestLogsForTests();
      release?.();
      release = undefined;
      if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      removeTreeWithRetry(home);
    }
  });

  async function enrollMuseAccounts(tokens: readonly string[]): Promise<void> {
    for (let i = 0; i < tokens.length; i++) {
      await saveCredential(MUSE_PROVIDER_ID, {
        access: tokens[i]!,
        refresh: tokens[i]!,
        expires: Number.MAX_SAFE_INTEGER,
        email: `muse-user-${i + 1}@example.test`,
        source: "manual",
      });
    }
  }

  async function launch(options: {
    nativeHarnessOnly?: boolean;
    allowedProviders?: string[];
    enrollTokens?: readonly string[];
    disableProvider?: boolean;
  } = {}) {
    const nativeOnly = options.nativeHarnessOnly ?? true;
    if (options.enrollTokens?.length) {
      await enrollMuseAccounts(options.enrollTokens);
    }
    const config = {
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: "meta-model",
      nativeHarnessOnly: nativeOnly,
      apiKeys: [
        {
          id: "muse-unscoped",
          name: "fixture-muse-unscoped",
          key: hubKey,
          createdAt: "2026-01-01T00:00:00.000Z",
          ...(options.allowedProviders ? { allowedProviders: options.allowedProviders } : {}),
        },
        {
          id: "muse-dedicated",
          name: "fixture-muse-dedicated",
          key: museScopedKey,
          createdAt: "2026-01-01T00:00:00.000Z",
          allowedProviders: [MUSE_PROVIDER_ID],
        },
        {
          id: "muse-model-scoped",
          name: "fixture-muse-model-scoped",
          key: museModelScopedKey,
          createdAt: "2026-01-01T00:00:00.000Z",
          allowedProviders: [MUSE_PROVIDER_ID],
          allowedModels: ["muse-spark-1.3"],
        },
        {
          id: "model-only",
          name: "fixture-model-only",
          key: modelOnlyKey,
          createdAt: "2026-01-01T00:00:00.000Z",
          allowedModels: ["muse-spark-1.3"],
        },
        {
          id: "other-key",
          name: "other",
          key: otherKey,
          createdAt: "2026-01-01T00:00:00.000Z",
          allowedProviders: ["meta-model"],
        },
      ],
      providers: {
        "meta-model": {
          adapter: "openai-responses",
          authMode: "key",
          apiKey: meteredKey,
          baseUrl: upstream!.url.origin,
          allowPrivateNetwork: true,
          liveModels: false,
          models: ["muse-spark-1.3"],
        },
        [MUSE_PROVIDER_ID]: {
          adapter: "openai-responses",
          authMode: "oauth",
          baseUrl: `${upstream!.url.origin}/v1`,
          allowPrivateNetwork: true,
          ...(options.disableProvider ? { disabled: true } : {}),
        },
      },
      clientIntegrations: { codex: false },
      webSearchSidecar: { enabled: false },
    } as unknown as OcxConfig;
    saveConfig(config);
    const { startServer } = await import("../../src/server");
    proxy = startServer(0);
    return config;
  }

  function rawRequest(method: string, path: string, headers: Record<string, string> = {}, body?: string | Uint8Array): Promise<RawReply> {
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1",
        port: proxy!.port,
        path,
        method,
        headers,
      }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          headers: res.headers as Record<string, string | string[] | undefined>,
          text: Buffer.concat(chunks).toString("utf8"),
        }));
      });
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  test("returns clean 503 before hitting upstream when zero meta-muse OAuth accounts are enrolled", async () => {
    await launch();

    const resp = await fetch(`http://127.0.0.1:${proxy!.port}/muse/v1/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubKey}`,
        "content-type": "application/json",
        "user-agent": museUa,
      },
      body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
    });
    expect(resp.status).toBe(503);
    expect(await resp.text()).toContain("no Meta Muse OAuth account is configured");

    const searchResp = await fetch(`http://127.0.0.1:${proxy!.port}/muse-code/search`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubKey}`,
        "content-type": "application/json",
        "user-agent": museUa,
      },
      body: JSON.stringify({ query: "test" }),
    });
    expect(searchResp.status).toBe(503);

    const dedicatedModels = await fetch(`http://127.0.0.1:${proxy!.port}/muse-code/models`, {
      headers: {
        authorization: `Bearer ${museScopedKey}`,
        "user-agent": museUa,
      },
    });
    expect(dedicatedModels.status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test("accepts resolveApiAuth headers on /muse-code/models consistently with dispatch while requiring Bearer elsewhere", async () => {
    await launch({ enrollTokens: [museTokenOne] });

    const dedicatedHeaderModels = await rawRequest("GET", "/muse-code/models", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
    });
    expect(dedicatedHeaderModels.status).toBe(200);
    expect(JSON.parse(dedicatedHeaderModels.text).data.map((row: { id: string }) => row.id)).toEqual(["muse-spark-1.3"]);

    const dedicatedApiKeyModels = await rawRequest("GET", "/muse-code/models", {
      "x-api-key": museScopedKey,
      "user-agent": museUa,
    });
    expect(dedicatedApiKeyModels.status).toBe(200);
    expect(JSON.parse(dedicatedApiKeyModels.text).data.map((row: { id: string }) => row.id)).toEqual(["muse-spark-1.3"]);

    const postOriginModels405 = await rawRequest("POST", "/muse-code/models", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
    }, "{}");
    expect(postOriginModels405.status).toBe(405);
    expect(postOriginModels405.headers.allow).toBe("GET");

    expect((await rawRequest("GET", "/muse/v1/models", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
    })).status).toBe(401);
    expect((await rawRequest("POST", "/muse-code/search", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
      "content-type": "application/json",
    }, "{}")).status).toBe(401);
    expect(calls).toHaveLength(2);
  });

  test("forwards Muse Responses/Chat/models/search/browser_open byte-for-byte, swaps Authorization, records usage and passive quota", async () => {
    await launch({ enrollTokens: [museTokenOne] });
    const rawPayload = '{"model":"muse-spark-1.3","stream":true,"input":[{"type":"message","role":"user","content":"ping"}]}';

    const resp = await fetch(`http://127.0.0.1:${proxy!.port}/muse/v1/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubKey}`,
        "content-type": "application/json",
        "user-agent": museUa,
        "x-client-id": "tbh:exec",
        "x-tbh-session-id": "01a26e22-1c4a-7e41-be45-d6a14aa496af",
        "x-tbh-root-session-id": "01a26e22-1c4a-7e41-be45-d6a14aa496af",
        "x-tbh-thread-id": "01a26e22-1c4a-7e41-be45-d6a14aa496af",
        "x-tbh-agent-role": "main",
        "x-meta-ai-gateway-session-id": "01a26e22-1c4a-7e41-be45-d6a14aa496af",
        traceparent: "00-01a26e221f7e7a22a401b203e576f535-d610e860fb80937a-01",
        "x-affinity": "session-1",
        "x-opencodex-internal": "strip-me",
        "x-forwarded-for": "10.0.0.5",
        cookie: "session=secret",
      },
      body: rawPayload,
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("x-muse-upstream")).toBe("kept");
    expect(await resp.text()).toBe(responsesSseBody);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/v1/responses");
    expect(new TextDecoder().decode(call.bytes)).toBe(rawPayload);
    expect(call.headers.get("authorization")).toBe(`Bearer ${museTokenOne}`);
    expect(call.headers.get("user-agent")).toBe(museUa);
    expect(call.headers.get("x-client-id")).toBe("tbh:exec");
    expect(call.headers.get("x-tbh-session-id")).toBe("01a26e22-1c4a-7e41-be45-d6a14aa496af");
    expect(call.headers.get("x-tbh-root-session-id")).toBe("01a26e22-1c4a-7e41-be45-d6a14aa496af");
    expect(call.headers.get("x-tbh-agent-role")).toBe("main");
    expect(call.headers.get("x-meta-ai-gateway-session-id")).toBe("01a26e22-1c4a-7e41-be45-d6a14aa496af");
    expect(call.headers.get("traceparent")).toBe("00-01a26e221f7e7a22a401b203e576f535-d610e860fb80937a-01");
    expect(call.headers.get("x-affinity")).toBeNull();
    expect(call.headers.get("x-opencodex-internal")).toBeNull();
    expect(call.headers.get("x-forwarded-for")).toBeNull();
    expect(call.headers.get("cookie")).toBeNull();

    // Passive quota from response.subscription_usage must be recorded on the serving account.
    const accountId = getAccountSet(MUSE_PROVIDER_ID)!.accounts[0]!.id;
    const cachedQuota = getCachedProviderAccountQuota(MUSE_PROVIDER_ID, accountId);
    expect(cachedQuota?.fiveHourPercent).toBe(35);
    expect(cachedQuota?.fiveHourResetAt).toBe(resetTs * 1000);
    expect(cachedQuota?.weeklyPercent).toBe(12);
    expect(cachedQuota?.weeklyResetAt).toBe(weeklyResetTs * 1000);

    // Chat completions + slashless + embeddings + audio + origin-root /muse-code/* + /muse/muse-code/*
    const chatResp = await fetch(`http://127.0.0.1:${proxy!.port}/muse/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubKey}`,
        "content-type": "application/json",
        "user-agent": museUa,
      },
      body: JSON.stringify({ model: "muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatResp.status).toBe(200);
    expect(await chatResp.text()).toBe(chatSseBody);

    const searchPayload = JSON.stringify({ query: "test", request_id: "req-1", iteration_index: 0 });
    const searchResp = await fetch(`http://127.0.0.1:${proxy!.port}/muse-code/search`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubKey}`,
        "content-type": "application/json",
        "user-agent": museUa,
        "x-api-version": "1.0.0",
        "x-client-id": "tbh:exec",
      },
      body: searchPayload,
    });
    expect(searchResp.status).toBe(200);
    expect(calls.at(-1)?.path).toBe("/muse-code/search");
    expect(calls.at(-1)?.headers.get("x-api-version")).toBe("1.0.0");

    const browserOpenResp = await fetch(`http://127.0.0.1:${proxy!.port}/muse-code/browser_open`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubKey}`,
        "content-type": "application/json",
        "user-agent": museUa,
      },
      body: JSON.stringify({ url: "https://example.com" }),
    });
    expect(browserOpenResp.status).toBe(200);
    expect(calls.at(-1)?.path).toBe("/muse-code/browser_open");

    const slashless = await fetch(`http://127.0.0.1:${proxy!.port}/muse/models`, {
      headers: { authorization: `Bearer ${hubKey}`, "user-agent": museUa },
    });
    expect(slashless.status).toBe(200);
    expect(calls.at(-1)?.path).toBe("/v1/models");

    const prefixedMuseCode = await fetch(`http://127.0.0.1:${proxy!.port}/muse/muse-code/models`, {
      headers: { authorization: `Bearer ${hubKey}`, "user-agent": museUa },
    });
    expect(prefixedMuseCode.status).toBe(200);
    expect(calls.at(-1)?.path).toBe("/muse-code/models");

    // Origin-root /muse-code/models preserves /v1/models for unscoped keys, while dedicated meta-muse keys hit upstream /muse-code/models.
    const countBeforeOriginModels = calls.length;
    const unscopedOriginModels = await fetch(`http://127.0.0.1:${proxy!.port}/muse-code/models`, {
      headers: { authorization: `Bearer ${hubKey}`, "user-agent": museUa },
    });
    expect(unscopedOriginModels.status).toBe(200);
    const unscopedPayload = await unscopedOriginModels.json() as { data: { id: string }[] };
    expect(unscopedPayload.data.some(row => row.id === "meta-model/muse-spark-1.3")).toBe(true);
    expect(calls.length).toBe(countBeforeOriginModels);

    const dedicatedOriginModels = await fetch(`http://127.0.0.1:${proxy!.port}/muse-code/models`, {
      headers: { authorization: `Bearer ${museScopedKey}`, "user-agent": museUa },
    });
    expect(dedicatedOriginModels.status).toBe(200);
    const dedicatedPayload = await dedicatedOriginModels.json() as { data: { id: string }[] };
    expect(dedicatedPayload.data.map(row => row.id)).toEqual(["muse-spark-1.3"]);
    expect(calls.length).toBe(countBeforeOriginModels + 1);
    expect(calls.at(-1)?.path).toBe("/muse-code/models");

    const embeddings = await fetch(`http://127.0.0.1:${proxy!.port}/muse/v1/embeddings`, {
      method: "POST",
      headers: { authorization: `Bearer ${hubKey}`, "content-type": "application/json", "user-agent": museUa },
      body: JSON.stringify({ model: "muse-embed", input: "hello" }),
    });
    expect(embeddings.status).toBe(200);
    expect(calls.at(-1)?.path).toBe("/v1/embeddings");

    const audio = await fetch(`http://127.0.0.1:${proxy!.port}/muse/v1/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${hubKey}`, "content-type": "multipart/form-data; boundary=abc", "user-agent": museUa },
      body: "--abc--\r\n",
    });
    expect(audio.status).toBe(200);
    expect(calls.at(-1)?.path).toBe("/v1/audio/transcriptions");

    const logs = getRequestLogEntries().filter(entry => entry.provider === MUSE_PROVIDER_ID);
    const responsesLog = logs.find(entry => entry.model === "muse-spark-1.3" && entry.usage?.totalTokens === 25);
    const chatLog = logs.find(entry => entry.model === "muse-spark-1.3" && entry.usage?.totalTokens === 17);
    expect(responsesLog?.usage?.cachedInputTokens).toBe(4);
    expect(responsesLog?.accountLogLabel).toMatch(/^o[a-f0-9]{6}$/);
    expect(chatLog?.usage?.cachedInputTokens).toBe(6);
  });

  test("rejects unknown paths, wrong methods, traversal, bad auth, browser origins, non-Muse UAs, disabled provider, and disabled nativeHarnessOnly", async () => {
    const config = await launch({ enrollTokens: [museTokenOne] });

    expect((await rawRequest("GET", "/muse/v1/unknown")).status).toBe(404);
    expect((await rawRequest("GET", "/muse/muse-code/key")).status).toBe(404);
    expect((await rawRequest("GET", "/muse-code/key")).status).toBe(404);
    expect((await rawRequest("GET", "/muse/v1/models/%2e%2e")).status).toBe(404);
    expect((await rawRequest("GET", "/muse/v1/models/.", { authorization: `Bearer ${hubKey}`, "user-agent": museUa })).status).toBe(404);
    expect((await rawRequest("GET", "/muse-code/models/.", { authorization: `Bearer ${hubKey}`, "user-agent": museUa })).status).toBe(404);
    expect((await rawRequest("GET", "/muse-code/models/.", { authorization: `Bearer ${museScopedKey}`, "user-agent": museUa })).status).toBe(404);
    expect((await rawRequest("POST", "/muse-code/search/.", { authorization: `Bearer ${hubKey}`, "user-agent": museUa, "content-type": "application/json" }, "{}")).status).toBe(404);
    expect((await rawRequest("GET", "/muse/v1/models/%00")).status).toBe(400);

    // Unnormalized single-dot /muse-code/ paths are caught before codexCompatibleUrl rewrites to /v1/models.
    for (const rawTarget of ["/muse-code/./models", "/muse-code/%2e/models"]) {
      for (const key of [hubKey, museScopedKey]) {
        const unnormalizedReq = new Request("http://127.0.0.1/placeholder", {
          method: "GET",
          headers: { authorization: `Bearer ${key}`, "user-agent": museUa },
        });
        Object.defineProperty(unnormalizedReq, "url", { value: `http://127.0.0.1${rawTarget}` });
        const dotResp = await dispatchPublicPassthrough(unnormalizedReq, {
          ingress: "public",
          config,
          policy: config,
          draining: false,
        });
        expect(dotResp?.status).toBe(404);
      }
    }

    // Wrong method on authenticated valid path -> 405 with Allow header; unauthenticated -> 401.
    expect((await rawRequest("GET", "/muse/v1/responses", { "user-agent": museUa })).status).toBe(401);
    const method405 = await rawRequest("GET", "/muse/v1/responses", {
      authorization: `Bearer ${hubKey}`,
      "user-agent": museUa,
    });
    expect(method405.status).toBe(405);
    expect(method405.headers.allow).toBe("POST");

    const searchMethod405 = await rawRequest("GET", "/muse-code/search", {
      authorization: `Bearer ${hubKey}`,
      "user-agent": museUa,
    });
    expect(searchMethod405.status).toBe(405);
    expect(searchMethod405.headers.allow).toBe("POST");

    // Non-Muse User-Agent -> 403
    expect((await rawRequest("GET", "/muse/v1/models", {
      authorization: `Bearer ${hubKey}`,
      "user-agent": "curl/8.0",
    })).status).toBe(403);

    // Browser CORS / preflight -> 403
    expect((await rawRequest("OPTIONS", "/muse/v1/responses", {
      origin: "https://evil.example",
      "user-agent": museUa,
    })).status).toBe(403);
    expect((await rawRequest("POST", "/muse-code/search", {
      authorization: `Bearer ${hubKey}`,
      "user-agent": museUa,
      "sec-fetch-mode": "cors",
    }, "{}")).status).toBe(403);

    // Key scoped away from meta-muse -> 403
    expect((await rawRequest("GET", "/muse/v1/models", {
      authorization: `Bearer ${otherKey}`,
      "user-agent": museUa,
    })).status).toBe(403);
    expect(calls).toHaveLength(0);

    await proxy!.stop(true);
    await launch({ nativeHarnessOnly: false, enrollTokens: [museTokenOne] });
    expect((await rawRequest("GET", "/muse/v1/models", {
      authorization: `Bearer ${hubKey}`,
      "user-agent": museUa,
    })).status).toBe(503);

    await proxy!.stop(true);
    await launch({ nativeHarnessOnly: true, disableProvider: true, enrollTokens: [museTokenOne] });
    expect((await rawRequest("GET", "/muse/v1/models", {
      authorization: `Bearer ${hubKey}`,
      "user-agent": museUa,
    })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test("accepts resolveApiAuth headers on /muse-code/models consistently with dispatch while requiring Bearer elsewhere", async () => {
    await launch({ enrollTokens: [museTokenOne] });

    const dedicatedHeaderModels = await rawRequest("GET", "/muse-code/models", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
    });
    expect(dedicatedHeaderModels.status).toBe(200);
    expect(JSON.parse(dedicatedHeaderModels.text).data.map((row: { id: string }) => row.id)).toEqual(["muse-spark-1.3"]);

    const dedicatedApiKeyModels = await rawRequest("GET", "/muse-code/models", {
      "x-api-key": museScopedKey,
      "user-agent": museUa,
    });
    expect(dedicatedApiKeyModels.status).toBe(200);
    expect(JSON.parse(dedicatedApiKeyModels.text).data.map((row: { id: string }) => row.id)).toEqual(["muse-spark-1.3"]);

    const postOriginModels405 = await rawRequest("POST", "/muse-code/models", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
    }, "{}");
    expect(postOriginModels405.status).toBe(405);
    expect(postOriginModels405.headers.allow).toBe("GET");

    expect((await rawRequest("GET", "/muse/v1/models", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
    })).status).toBe(401);
    expect((await rawRequest("POST", "/muse-code/search", {
      "x-opencodex-api-key": museScopedKey,
      "user-agent": museUa,
      "content-type": "application/json",
    }, "{}")).status).toBe(401);
    expect(calls).toHaveLength(2);
  });

  test("reserves meta-muse under nativeHarnessOnly while keeping metered meta-model active", async () => {
    const config = await launch({ enrollTokens: [museTokenTwo] });
    const headers = { authorization: `Bearer ${hubKey}`, "content-type": "application/json" };

    for (const [path, body] of [
      ["/v1/chat/completions", { model: "meta-muse/muse-spark-1.3", messages: [{ role: "user", content: "hi" }] }],
      ["/v1/responses", { model: "meta-muse/muse-spark-1.3", input: "hi" }],
      ["/v1/messages", { model: "meta-muse/muse-spark-1.3", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }],
    ] as const) {
      const resp = await fetch(`http://127.0.0.1:${proxy!.port}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect(resp.status).toBe(400);
      expect(await resp.text()).toContain("nativeHarnessOnly");
    }

    const providersResp = await managementFetch(`http://127.0.0.1:${proxy!.port}/api/providers`);
    expect(providersResp.status).toBe(200);
    const providersPayload = await providersResp.json() as Array<{ name: string; nativeHarness?: string }>;
    expect(providersPayload.find(row => row.name === MUSE_PROVIDER_ID)?.nativeHarness).toBe("muse");
    expect(providersPayload.find(row => row.name === "meta-model")?.nativeHarness).toBeUndefined();

    const staticDiscoveryResp = await managementFetch(`http://127.0.0.1:${proxy!.port}/api/providers/test?name=${encodeURIComponent(MUSE_PROVIDER_ID)}`, {
      method: "POST",
    });
    expect(staticDiscoveryResp.status).toBe(200);
    expect(await staticDiscoveryResp.json()).toMatchObject({ applicable: false, reason: "static_catalog" });

    // When liveModels overrides the static registry default, nativeHarnessOnly blocks discovery tests before sending.
    const liveModelsOverride = {
      ...config,
      providers: {
        ...config.providers,
        [MUSE_PROVIDER_ID]: { ...config.providers[MUSE_PROVIDER_ID]!, liveModels: true },
      },
    } as unknown as OcxConfig;
    await proxy!.stop(true);
    saveConfig(liveModelsOverride);
    const { startServer } = await import("../../src/server");
    proxy = startServer(0);
    const discoveryTestResp = await managementFetch(`http://127.0.0.1:${proxy!.port}/api/providers/test?name=${encodeURIComponent(MUSE_PROVIDER_ID)}`, {
      method: "POST",
    });
    expect(discoveryTestResp.status).toBe(200);
    expect(await discoveryTestResp.json()).toMatchObject({ applicable: false, reason: "native_harness_only" });

    expect(await runProviderCompletionTest({ config, name: MUSE_PROVIDER_ID, model: "muse-spark-1.3" })).toEqual({
      applicable: false,
      reason: "unsupported_transport",
      detail: "native_harness_only",
    });

    // Bare routing skips meta-muse in favor of metered meta-model.
    expect(routeModel(config, "muse-spark-1.3").providerName).toBe("meta-model");

    // Catalog discovery excludes meta-muse while keeping meta-model.
    const gather = captureGatherFlight(config, () => () => ({ auth: { kind: "key", key: "ignored" } }));
    expect(gather.providers.some(entry => entry.name === MUSE_PROVIDER_ID)).toBe(false);
    expect(gather.providers.some(entry => entry.name === "meta-model")).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("enforces allowedModels scope across non-inference routes, unnamed payloads, and /muse-code/models", async () => {
    await launch({ enrollTokens: [museTokenOne] });

    // allowedProviders: ["meta-muse"] + allowedModels stays on filtered /v1/models, never unfiltered /muse-code/models passthrough.
    const scopedOriginModels = await rawRequest("GET", "/muse-code/models", {
      authorization: `Bearer ${museModelScopedKey}`,
      "user-agent": museUa,
    });
    expect(scopedOriginModels.status).toBe(200);
    expect(JSON.parse(scopedOriginModels.text).data).toEqual([]);
    expect(calls).toHaveLength(0);

    for (const key of [museModelScopedKey, modelOnlyKey]) {
      const searchDenial = await rawRequest("POST", "/muse-code/search", {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": museUa,
      }, JSON.stringify({ query: "test" }));
      expect(searchDenial.status).toBe(403);
      expect(JSON.parse(searchDenial.text).error).toMatchObject({
        type: "model_not_allowed_for_key",
        model: "(unnamed)",
      });

      const browserOpenDenial = await rawRequest("POST", "/muse-code/browser_open", {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": museUa,
      }, JSON.stringify({ url: "https://example.com" }));
      expect(browserOpenDenial.status).toBe(403);
      expect(JSON.parse(browserOpenDenial.text).error.model).toBe("(unnamed)");

      const modelsDenial = await rawRequest("GET", "/muse/v1/models", {
        authorization: `Bearer ${key}`,
        "user-agent": museUa,
      });
      expect(modelsDenial.status).toBe(403);
      expect(JSON.parse(modelsDenial.text).error.model).toBe("(unnamed)");

      const omittedEmbeddings = await rawRequest("POST", "/muse/v1/embeddings", {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": museUa,
      }, JSON.stringify({ input: "hello" }));
      expect(omittedEmbeddings.status).toBe(403);
      expect(JSON.parse(omittedEmbeddings.text).error.model).toBe("(unnamed)");

      const nonStringEmbeddings = await rawRequest("POST", "/muse/v1/embeddings", {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": museUa,
      }, JSON.stringify({ model: 123, input: "hello" }));
      expect(nonStringEmbeddings.status).toBe(403);
      expect(JSON.parse(nonStringEmbeddings.text).error.model).toBe("(unnamed)");

      const oversizedDecoded = gzipSync(Buffer.from(JSON.stringify({ model: "muse-spark-1.3", input: "x".repeat(4_500_000) })));
      const largeCompressedEmbeddings = await rawRequest("POST", "/muse/v1/embeddings", {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "content-encoding": "gzip",
        "user-agent": museUa,
      }, oversizedDecoded);
      expect(largeCompressedEmbeddings.status).toBe(403);
      expect(JSON.parse(largeCompressedEmbeddings.text).error.model).toBe("(unnamed)");
    }
    expect(calls).toHaveLength(0);

    // Naming an allowed model explicitly still reaches upstream.
    const allowedEmbeddings = await rawRequest("POST", "/muse/v1/embeddings", {
      authorization: `Bearer ${museModelScopedKey}`,
      "content-type": "application/json",
      "user-agent": museUa,
    }, JSON.stringify({ model: "muse-spark-1.3", input: "hello" }));
    expect(allowedEmbeddings.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/v1/embeddings");
  });

  test("forced restart after dispatch returns 429 with x-should-retry: false before headers and during compressed error body stall", async () => {
    await launch({ enrollTokens: [museTokenOne] });

    reply = () => new Promise<Response>(() => {}) as unknown as Response;
    const preHeaderPending = rawRequest("POST", "/muse/v1/responses", {
      authorization: `Bearer ${museScopedKey}`,
      "content-type": "application/json",
      "user-agent": museUa,
    }, '{"model":"muse-spark-1.3","input":"hi","stream":true}');
    while (calls.length === 0) await Bun.sleep(5);
    abortAndReleaseAllTurns();
    const preHeaderRes = await preHeaderPending;
    expect(preHeaderRes.status).toBe(429);
    expect(preHeaderRes.headers["x-should-retry"]).toBe("false");
    expect(preHeaderRes.headers["retry-after"]).toBeUndefined();
    expect(calls).toHaveLength(1);

    resetLifecycleDrainStateForTests();
    calls = [];
    reply = () => new Response(
      new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([0x1f, 0x8b])); } }),
      { status: 400, headers: { "content-type": "application/json", "content-encoding": "gzip" } },
    );
    const bodyStallPending = rawRequest("POST", "/muse/v1/responses", {
      authorization: `Bearer ${museScopedKey}`,
      "content-type": "application/json",
      "user-agent": museUa,
    }, '{"model":"muse-spark-1.3","input":"hi","stream":true}');
    while (calls.length === 0) await Bun.sleep(5);
    await Bun.sleep(100);
    abortAndReleaseAllTurns();
    const bodyStallRes = await bodyStallPending;
    expect(bodyStallRes.status).toBe(429);
    expect(bodyStallRes.headers["x-should-retry"]).toBe("false");
    expect(bodyStallRes.headers["retry-after"]).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
