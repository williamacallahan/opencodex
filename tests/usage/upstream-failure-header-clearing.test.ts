import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAccountNeedsReauth, clearAccountQuota, clearMainAccountInfoCache } from "../../src/codex/auth-api";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { resolveCodexAuthContext } from "../../src/codex/auth-context";
import { resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { MAIN_CODEX_ACCOUNT_ID, setMainAccountPlan } from "../../src/codex/main-account";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../src/codex/catalog/native-models";
import type { ProviderAdapter } from "../../src/adapters/base";
import { saveConfig } from "../../src/config";
import { runWithImageBridge } from "../../src/images/loop";
import type { ImageBridgePlan } from "../../src/images/types";
import { NativeHarnessRefusal } from "../../src/lib/native-harness";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { OutboundCredentialRegistry, setOutboundCredentialRegistryForTests } from "../../src/lib/outbound-credential-registry";
import { SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import { clearAuthStoreCacheForTests, saveCredential } from "../../src/oauth/store";
import { createAdapterPhysicalSend } from "../../src/adapters/physical-send";
import {
  RequestPacingQueueOverloadError,
  resetProviderRequestPacingForTest,
  setProviderRequestPacingLimitsForTest,
} from "../../src/providers/request-pacing";
import { parseRequest } from "../../src/responses/parser";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { codexAccountSelectionForTurn, tryAdmitTurn } from "../../src/server/lifecycle";
import {
  addFinalRequestLog,
  beginRequestAttempt,
  clearRequestLogsForTests,
  getRequestLogEntries,
  notePendingUpstreamResponseHeaders,
  type RequestLogContext,
  type RequestLogEntry,
} from "../../src/server/request-log";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { retryCodexPoolOnAlternateAccount } from "../../src/server/responses/core-codex-account";
import { providerFetch } from "../../src/server/responses/fetch-helpers";
import type { OcxConfig } from "../../src/types";
import { runWithWebSearch } from "../../src/web-search/loop";
import { fakeChatGptJwt } from "../helpers/agent-task-recovery";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  resetProviderRequestPacingForTest();
  clearRequestLogsForTests();
});

function withEnvHomes(): { ocxHome: string; codexHome: string } {
  const root = mkdtempSync(join(tmpdir(), "ocx-hdr-clear-"));
  const ocxHome = join(root, "ocx");
  const codexHome = join(root, "codex");
  mkdirSync(ocxHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  const prevOcx = process.env.OPENCODEX_HOME;
  const prevCodex = process.env.CODEX_HOME;
  process.env.OPENCODEX_HOME = ocxHome;
  process.env.CODEX_HOME = codexHome;
  const releaseSpend = acquireOwnedSpendHome();
  const restoreRegistry = setOutboundCredentialRegistryForTests(new OutboundCredentialRegistry());
  cleanups.push(() => {
    restoreRegistry();
    releaseSpend();
    if (prevOcx === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevOcx;
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    removeTreeWithRetry(root);
  });
  return { ocxHome, codexHome };
}

function captureUpstreamWarnings() {
  const lines: string[] = [];
  const orig = console.warn;
  console.warn = ((line: string) => { lines.push(String(line)); }) as typeof console.warn;
  return {
    stop() {
      console.warn = orig;
      return lines.filter(line => line.includes("level=warn upstream failure"));
    },
  };
}

describe("upstream failure header clearing across transports and retry owners", () => {
  test("notePendingUpstreamResponseHeaders(undefined) and providerFetch throw hooks clear stale response headers", async () => {
    withEnvHomes();
    const attempt = beginRequestAttempt(1, "gw", "gpt-5.4", "openai-responses");
    const logCtx: RequestLogContext = {
      model: "gpt-5.4",
      provider: "gw",
      route: "/v1/responses",
      workload: "test:unit-clear",
      activeAttempt: attempt,
      attempts: [attempt],
    };

    const provider = {
      adapter: "openai-responses" as const,
      authMode: "key" as const,
      apiKey: ["sk", "unit", "test", "key"].join("-"),
      baseUrl: "https://gw.invalid/v1",
    };

    notePendingUpstreamResponseHeaders(logCtx, new Headers({ "x-lgw-request-id": "lgw-manual-1" }));
    notePendingUpstreamResponseHeaders(logCtx, undefined);
    attempt.status = 429;

    let row: RequestLogEntry | undefined;
    const cap = captureUpstreamWarnings();
    try {
      addFinalRequestLog("ocx-unit-clear-1", Date.now(), logCtx, 429, undefined, entry => { row = entry; });
    } finally {
      const warns = cap.stop();
      expect(warns).toHaveLength(1);
      expect(warns[0]).not.toContain("upstream_request_id=");
      expect(row?.upstreamRequestId).toBeUndefined();
    }

    // providerFetch throws in waitForPacing and beforeDispatch must clear Send 1 headers via onResponseHeaders(undefined).
    notePendingUpstreamResponseHeaders(logCtx, new Headers({ "x-lgw-request-id": "lgw-before-throw" }));
    const failingDispatch = providerFetch(provider, undefined, {
      providerName: "gw",
      modelId: "gpt-5.4",
      onResponseHeaders: headers => notePendingUpstreamResponseHeaders(logCtx, headers),
      beforeDispatch: () => {
        throw new Error("local dispatch refusal");
      },
    });
    await expect(failingDispatch("https://gw.invalid/v1/responses", { method: "POST" })).rejects.toThrow("local dispatch refusal");

    notePendingUpstreamResponseHeaders(logCtx, new Headers({ "x-lgw-request-id": "lgw-before-pacing" }));
    setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
    const pacedProvider = { ...provider, requestPacing: { enabled: true, minIntervalMs: 100 } };
    const failingPacing = providerFetch(pacedProvider, undefined, {
      providerName: "gw",
      modelId: "gpt-5.4",
      onResponseHeaders: headers => notePendingUpstreamResponseHeaders(logCtx, headers),
    });
    await expect(failingPacing("https://gw.invalid/v1/responses", { method: "POST" })).rejects.toBeInstanceOf(RequestPacingQueueOverloadError);

    let afterFetchThrow: RequestLogEntry | undefined;
    const cap2 = captureUpstreamWarnings();
    try {
      addFinalRequestLog("ocx-unit-clear-2", Date.now(), logCtx, 429, undefined, entry => { afterFetchThrow = entry; });
    } finally {
      const warns = cap2.stop();
      expect(warns).toHaveLength(1);
      expect(warns[0]).not.toContain("upstream_request_id=");
      expect(afterFetchThrow?.upstreamRequestId).toBeUndefined();
    }
  });

  test("adapter-dispatch omits Send 1 x-lgw-request-id when Send 2 fails local pacing before dispatch", async () => {
    withEnvHomes();
    let calls = 0;
    const upstream = createServer((_req, res) => {
      calls += 1;
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "0",
        "x-lgw-request-id": "lgw-adapter-stale-1",
      });
      res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "rate limited" } }));
      setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    cleanups.push(async () => {
      upstream.closeAllConnections?.();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    });

    const cfg = {
      port: 0,
      defaultProvider: "anth",
      providers: {
        anth: {
          adapter: "anthropic",
          authMode: "key",
          apiKey: ["sk", "ant", "adapter", "fixture"].join("-"),
          baseUrl: `http://127.0.0.1:${port}`,
          allowPrivateNetwork: true,
          models: ["claude-sonnet-4-6"],
          defaultModel: "claude-sonnet-4-6",
          retryOn429: { enabled: true, attempts: 1, intervalMs: 100, maxIntervalMs: 100 },
          requestPacing: { enabled: true, minIntervalMs: 100 },
        },
      },
    } as unknown as OcxConfig;
    await saveConfig(cfg);

    const logCtx: RequestLogContext = {
      model: "",
      provider: "",
      inboundProtocol: "responses",
      route: "/v1/responses",
      workload: "codex-cli:adapter-retry",
    };
    let row: RequestLogEntry | undefined;
    const cap = captureUpstreamWarnings();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "anth/claude-sonnet-4-6", input: "hello", stream: false }),
      }), cfg, logCtx);
      const bodyText = await response.text();
      expect(calls).toBe(1);
      expect(response.status).toBe(429);
      expect(bodyText).toContain("rate_limit_error");
      addFinalRequestLog("ocx-adapter-refusal", Date.now(), logCtx, response.status, undefined, entry => { row = entry; });
    } finally {
      const warns = cap.stop();
      expect(warns.length).toBeGreaterThanOrEqual(1);
      for (const line of warns) {
        expect(line).toContain("route=/v1/responses");
        expect(line).not.toContain("lgw-adapter-stale-1");
        expect(line).not.toContain("upstream_request_id=");
      }
      expect(row?.upstreamRequestId).toBeUndefined();
    }
  });

  test("chat-native omits Send 1 x-lgw-request-id when same-attempt 429 retry fails local pacing pre-dispatch", async () => {
    withEnvHomes();
    let calls = 0;
    const upstream = createServer((_req, res) => {
      calls += 1;
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "0",
        "x-lgw-request-id": "lgw-chat-stale-1",
      });
      res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "rate limited" } }));
      setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    cleanups.push(async () => {
      upstream.closeAllConnections?.();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    });

    const cfg = {
      port: 0,
      defaultProvider: "chatprov",
      providers: {
        chatprov: {
          adapter: "openai-chat",
          authMode: "key",
          apiKey: ["sk", "chat", "fixture", "key"].join("-"),
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          allowPrivateNetwork: true,
          models: ["fixture-chat"],
          defaultModel: "fixture-chat",
          retryOn429: { enabled: true, attempts: 1, intervalMs: 100, maxIntervalMs: 100 },
          requestPacing: { enabled: true, minIntervalMs: 100 },
        },
      },
    } as unknown as OcxConfig;
    await saveConfig(cfg);

    const logCtx: RequestLogContext = {
      model: "",
      provider: "",
      inboundProtocol: "chat",
      route: "/v1/chat/completions",
      workload: "codex-cli:chat-clear",
    };
    const cap = captureUpstreamWarnings();
    try {
      const response = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "chatprov/fixture-chat", messages: [{ role: "user", content: "hi" }], stream: false }),
      }), cfg, logCtx, { requestId: "ocx-chat-clear", start: Date.now() });
      const text = await response.text();
      expect(calls).toBe(1);
      expect(response.status).toBe(429);
      expect(text).toContain("rate_limit_error");
      expect(getRequestLogEntries().at(-1)?.upstreamRequestId).toBeUndefined();
    } finally {
      const warns = cap.stop();
      expect(warns.length).toBeGreaterThanOrEqual(1);
      for (const line of warns) {
        expect(line).toContain("route=/v1/chat/completions");
        expect(line).not.toContain("lgw-chat-stale-1");
        expect(line).not.toContain("upstream_request_id=");
      }
    }
  });

  test("messages-native omits Send 1 x-lgw-request-id when same-attempt 429 retry fails local pacing pre-dispatch", async () => {
    withEnvHomes();
    let calls = 0;
    const upstream = createServer((_req, res) => {
      calls += 1;
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "0",
        "x-lgw-request-id": "lgw-msg-stale-1",
      });
      res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "rate limited" } }));
      setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    cleanups.push(async () => {
      upstream.closeAllConnections?.();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    });

    const cfg = {
      port: 0,
      defaultProvider: "anth",
      providers: {
        anth: {
          adapter: "anthropic",
          authMode: "key",
          apiKey: ["sk", "anth", "msg", "fixture"].join("-"),
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          allowPrivateNetwork: true,
          models: ["claude-sonnet-4-6"],
          defaultModel: "claude-sonnet-4-6",
          retryOn429: { enabled: true, attempts: 1, intervalMs: 100, maxIntervalMs: 100 },
          requestPacing: { enabled: true, minIntervalMs: 100 },
        },
      },
      protocols: { rollout: { managedMessagesNative: true } },
      claudeCode: {
        modelMap: { "claude-sonnet-4-6": "anth/claude-sonnet-4-6" },
      },
    } as unknown as OcxConfig;
    await saveConfig(cfg);

    const logCtx: RequestLogContext = {
      model: "",
      provider: "",
      inboundProtocol: "messages",
      route: "/v1/messages",
      workload: "claude-code:native-clear",
    };
    const cap = captureUpstreamWarnings();
    try {
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, stream: false, messages: [{ role: "user", content: "hi" }] }),
      }), cfg, logCtx, { requestId: "ocx-msg-clear", start: Date.now() });
      const text = await response.text();
      expect(calls).toBe(1);
      expect(response.status).toBe(429);
      expect(text).toContain("rate_limit_error");
      expect(getRequestLogEntries().at(-1)?.upstreamRequestId).toBeUndefined();
    } finally {
      const warns = cap.stop();
      expect(warns.length).toBeGreaterThanOrEqual(1);
      for (const line of warns) {
        expect(line).toContain("route=/v1/messages");
        expect(line).not.toContain("lgw-msg-stale-1");
        expect(line).not.toContain("upstream_request_id=");
      }
    }
  });

  test("retryCodexPoolOnAlternateAccount clears on transport refusal, retains firstResponse on no-alternate fallback, and tracks rotated attempts", async () => {
    const { codexHome } = withEnvHomes();
    const POOL_1 = "pool-clear-1";
    const POOL_2 = "pool-clear-2";
    const originalFetch = globalThis.fetch;
    const originalWs = globalThis.WebSocket;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWs;
      clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
      clearAccountNeedsReauth(POOL_1);
      clearAccountNeedsReauth(POOL_2);
      clearAccountQuota();
      clearMainAccountInfoCache();
      clearCodexUpstreamHealth();
      clearThreadAccountMap();
      resetMainCodexAccountIdentityTrackingForTests();
      setMainAccountPlan(null);
    });

    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
      tokens: {
        access_token: fakeChatGptJwt("acct-main-clear", { exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: "refresh-main-clear",
        account_id: "acct-main-clear",
      },
    }));
    saveCodexAccountCredential(POOL_1, {
      accessToken: "fixture-pool-access-1", refreshToken: "fixture-pool-grant-1",
      chatgptAccountId: "acct-pool-1", expiresAt: Date.now() + 3_600_000,
    });
    saveCodexAccountCredential(POOL_2, {
      accessToken: "fixture-pool-access-2", refreshToken: "fixture-pool-grant-2",
      chatgptAccountId: "acct-pool-2", expiresAt: Date.now() + 3_600_000,
    });
    globalThis.WebSocket = function refusedWebSocket() {
      throw new Error("unexpected WebSocket dial");
    } as unknown as typeof WebSocket;

    const makeCfg = (paced = false): OcxConfig => ({
      defaultProvider: "openai",
      activeCodexAccountId: POOL_1,
      autoSwitchThreshold: 0,
      accountPoolStrategy: "fill-first",
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          codexAccountMode: "pool",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          upstreamWebsocket: false,
          ...(paced ? { requestPacing: { enabled: true, minIntervalMs: 100 } } : {}),
        },
      },
      codexAccounts: [
        { id: POOL_1, label: "pool-1", poolReserve: true, plan: "pro" },
        { id: POOL_2, label: "pool-2", poolReserve: true, plan: "pro" },
      ],
    } as OcxConfig);

    // Case A: pre-dispatch pacing rejection yields { kind: "transport" } and omits firstResponse's lgw-pool-1.
    setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
    const turnA = tryAdmitTurn()!;
    const acA = new AbortController();
    const cfgPaced = makeCfg(true);
    const headersA = new Headers();
    const authA = await resolveCodexAuthContext(headersA, cfgPaced, "pool", {
      modelId: "gpt-5.5", signal: acA.signal, beginCodexAccountSelection: codexAccountSelectionForTurn(turnA),
    });
    const attemptA = beginRequestAttempt(1, "openai", "gpt-5.5", "openai-responses");
    attemptA.sendCount = 1;
    const logA: RequestLogContext = {
      model: "gpt-5.5", provider: "openai", route: "/v1/responses", workload: "codex-cli:pool-transport",
      activeAttempt: attemptA, attempts: [attemptA],
    };
    const firstRespA = new Response("upstream 503", { status: 503, headers: { "x-lgw-request-id": "lgw-pool-1" } });
    notePendingUpstreamResponseHeaders(logA, firstRespA.headers);
    const retryA = await retryCodexPoolOnAlternateAccount({
      callerAuthHeaders: headersA, config: cfgPaced, firstAuthCtx: authA, firstResponse: firstRespA,
      outcomeStatus: 503, route: { providerName: "openai", modelId: "gpt-5.5", provider: cfgPaced.providers.openai! },
      parsed: parseRequest({ model: "gpt-5.5", input: "hi", stream: false }),
      logCtx: logA,
      options: { abortSignal: acA.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turnA, dispatchReceipt: turnA.dispatchReceipt },
      upstream: acA, connectMs: 10_000, stream: false, httpOnly: true,
    });
    expect(retryA.kind).toBe("transport");
    let rowA: RequestLogEntry | undefined;
    const capA = captureUpstreamWarnings();
    addFinalRequestLog("ocx-pool-transport", Date.now(), logA, 502, { terminalStatus: "failed", closeReason: "terminal" }, e => { rowA = e; });
    const warnsA = capA.stop();
    expect(warnsA).toHaveLength(1);
    expect(warnsA[0]).not.toContain("lgw-pool-1");
    expect(warnsA[0]).not.toContain("upstream_request_id=");
    expect(rowA?.upstreamRequestId).toBeUndefined();
    resetProviderRequestPacingForTest();
    turnA.release();

    // Case B: stale reserve seat exhausts inside sendReserveSeat -> { kind: "no-alternate" } preserves firstResponse headers.
    const turnB = tryAdmitTurn()!;
    const acB = new AbortController();
    const cfgB = makeCfg(false);
    const headersB = new Headers();
    const authB = await resolveCodexAuthContext(headersB, cfgB, "pool", {
      modelId: "gpt-5.5", signal: acB.signal, beginCodexAccountSelection: codexAccountSelectionForTurn(turnB),
    });
    const attemptB = beginRequestAttempt(1, "openai", "gpt-5.5", "openai-responses");
    attemptB.sendCount = 1;
    const logB: RequestLogContext = {
      model: "gpt-5.5", provider: "openai", route: "/v1/responses", workload: "codex-cli:pool-noalt",
      activeAttempt: attemptB, attempts: [attemptB],
    };
    const firstRespB = new Response("quota", { status: 429, headers: { "x-lgw-request-id": "lgw-pool-noalt-1" } });
    notePendingUpstreamResponseHeaders(logB, firstRespB.headers);
    const retryB = await retryCodexPoolOnAlternateAccount({
      callerAuthHeaders: headersB, config: cfgB, firstAuthCtx: authB, firstResponse: firstRespB,
      outcomeStatus: 429, route: { providerName: "openai", modelId: "gpt-5.5", provider: cfgB.providers.openai! },
      parsed: parseRequest({ model: "gpt-5.5", input: "hi", stream: false }),
      logCtx: logB,
      options: { abortSignal: acB.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turnB, dispatchReceipt: turnB.dispatchReceipt, poolCapacityIntent: "reserve-only" },
      upstream: acB, connectMs: 10_000, stream: false, httpOnly: true,
      reserveWalk: { remaining: new Set([POOL_2]), transientRetries: 0, movesSent: 0 },
      reserveDeadline: Date.now() + 2000,
    });
    expect(retryB.kind).toBe("no-alternate");
    let rowB: RequestLogEntry | undefined;
    const capB = captureUpstreamWarnings();
    addFinalRequestLog("ocx-pool-noalt", Date.now(), logB, 429, { terminalStatus: "failed", closeReason: "terminal" }, e => { rowB = e; });
    const warnsB = capB.stop();
    expect(warnsB).toHaveLength(1);
    expect(warnsB[0]).toContain("upstream_request_id=lgw-pool-noalt-1");
    expect(rowB?.upstreamRequestId).toBe("lgw-pool-noalt-1");
    turnB.release();

    // Case C: successful cross-account rotation keeps Attempt 1 lgw-key-1 and emits Attempt 2 lgw-key-2.
    clearCodexUpstreamHealth();
    clearAccountQuota();
    globalThis.fetch = (async () =>
      new Response("alt failed", { status: 502, headers: { "x-lgw-request-id": "lgw-key-2" } })) as unknown as typeof fetch;
    const turnC = tryAdmitTurn()!;
    const acC = new AbortController();
    const headersC = new Headers();
    const authC = await resolveCodexAuthContext(headersC, cfgB, "pool", {
      modelId: "gpt-5.5", signal: acC.signal, beginCodexAccountSelection: codexAccountSelectionForTurn(turnC),
    });
    const attemptC = beginRequestAttempt(1, "openai", "gpt-5.5", "openai-responses");
    attemptC.sendCount = 1;
    const logC: RequestLogContext = {
      model: "gpt-5.5", provider: "openai", route: "/v1/responses", workload: "codex-cli:pool-rotate",
      activeAttempt: attemptC, attempts: [attemptC],
    };
    const firstRespC = new Response("upstream 503", { status: 503, headers: { "x-lgw-request-id": "lgw-key-1" } });
    notePendingUpstreamResponseHeaders(logC, firstRespC.headers);
    const retryC = await retryCodexPoolOnAlternateAccount({
      callerAuthHeaders: headersC, config: cfgB, firstAuthCtx: authC, firstResponse: firstRespC,
      outcomeStatus: 503, route: { providerName: "openai", modelId: "gpt-5.5", provider: cfgB.providers.openai! },
      parsed: parseRequest({ model: "gpt-5.5", input: "hi", stream: false }),
      logCtx: logC,
      options: { abortSignal: acC.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turnC, dispatchReceipt: turnC.dispatchReceipt },
      upstream: acC, connectMs: 10_000, stream: false, httpOnly: true,
    });
    expect(retryC.kind).toBe("retried");
    if (retryC.kind === "retried") logC.activeAttempt!.status = retryC.upstreamResponse.status;
    let rowC: RequestLogEntry | undefined;
    const capC = captureUpstreamWarnings();
    addFinalRequestLog("ocx-pool-rotate", Date.now(), logC, 502, { terminalStatus: "failed", closeReason: "terminal" }, e => { rowC = e; });
    const warnsC = capC.stop();
    expect(warnsC).toHaveLength(2);
    expect(warnsC[0]).toContain("attempt=1");
    expect(warnsC[0]).toContain("upstream_request_id=lgw-key-1");
    expect(warnsC[1]).toContain("attempt=2");
    expect(warnsC[1]).toContain("upstream_request_id=lgw-key-2");
    expect(rowC?.upstreamRequestId).toBe("lgw-key-2");
    turnC.release();
  });

  test("compact 401 replay catch clears discarded 401 headers on local replay refusal", async () => {
    const { codexHome } = withEnvHomes();
    const POOL_COMPACT = "pool-compact-401";
    const originalFetch = globalThis.fetch;
    const originalWs = globalThis.WebSocket;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWs;
      clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
      clearAccountNeedsReauth(POOL_COMPACT);
      clearAccountQuota();
      clearMainAccountInfoCache();
      clearCodexUpstreamHealth();
      clearThreadAccountMap();
      resetMainCodexAccountIdentityTrackingForTests();
      setMainAccountPlan(null);
    });

    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
      tokens: {
        access_token: fakeChatGptJwt("acct-main-compact", { exp: 1 }),
        refresh_token: "refresh-main-compact",
        account_id: "acct-main-compact",
      },
    }));
    saveCodexAccountCredential(POOL_COMPACT, {
      accessToken: "fixture-compact-pool-401",
      refreshToken: "fixture-compact-pool-grant",
      chatgptAccountId: "acct-pool-compact",
      expiresAt: Date.now() + 3_600_000,
    });
    globalThis.WebSocket = function refusedWebSocket() {
      throw new Error("unexpected WebSocket dial");
    } as unknown as typeof WebSocket;

    let compactCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://auth.openai.com/oauth/token") {
        setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
        return Response.json({ access_token: fakeChatGptJwt("acct-main-compact", { exp: Math.floor(Date.now() / 1000) + 3600 }), refresh_token: "rotated-main-compact", expires_in: 3600 });
      }
      compactCalls += 1;
      return new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
        status: 401,
        headers: { "content-type": "application/json", "x-lgw-request-id": "lgw-compact-401" },
      });
    }) as unknown as typeof fetch;

    const cfg = {
      port: 0,
      defaultProvider: "openai",
      activeCodexAccountId: POOL_COMPACT,
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          codexAccountMode: "pool",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          upstreamWebsocket: false,
          requestPacing: { enabled: true, minIntervalMs: 100 },
        },
      },
      codexAccounts: [{ id: POOL_COMPACT, label: "compact-pool" }],
    } as unknown as OcxConfig;
    await saveConfig(cfg);

    const turn = tryAdmitTurn()!;
    const logCtx: RequestLogContext = {
      model: "",
      provider: "",
      inboundProtocol: "responses",
      route: "/v1/responses/compact",
      workload: "codex-cli:compact-401",
    };
    let row: RequestLogEntry | undefined;
    let warns: string[] = [];
    const cap = captureUpstreamWarnings();
    let response: Response;
    try {
      response = await handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.4", input: [{ role: "user", content: "hi" }] }),
      }), cfg, logCtx, turn);
      addFinalRequestLog("ocx-compact-401", Date.now(), logCtx, response.status, { terminalStatus: "failed", closeReason: "terminal" }, e => { row = e; });
    } finally {
      turn.release();
      warns = cap.stop();
    }
    expect(compactCalls).toBeGreaterThanOrEqual(1);
    expect({ status: response.status, text: await response.text() }).toEqual({
      status: 429,
      text: expect.stringContaining("request pacing queue"),
    });
    expect(warns.length).toBeGreaterThanOrEqual(1);
    for (const line of warns) {
      expect(line).not.toContain("lgw-compact-401");
      expect(line).not.toContain("upstream_request_id=");
    }
    expect(row?.upstreamRequestId).toBeUndefined();
  });

  test("passthrough-dispatch and adapter-dispatch clear Send 1 x-lgw-request-id when OAuth 401 refresh fails locally", async () => {
    withEnvHomes();
    const originalFetch = globalThis.fetch;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
      clearAuthStoreCacheForTests();
    });

    for (const mode of ["passthrough", "adapter"] as const) {
      clearAuthStoreCacheForTests();
      await saveCredential("xai", {
        access: "xai-access-fixture",
        refresh: "xai-refresh-fixture",
        expires: Date.now() + 86_400_000,
        accountId: "xai-acct-1",
        source: "local-cli",
      });
      let calls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/responses") || url.includes("/chat/completions")) {
          calls += 1;
          return new Response(JSON.stringify({ error: { message: "expired oauth token", type: "authentication_error" } }), {
            status: 401,
            headers: { "content-type": "application/json", "x-lgw-request-id": "lgw-oauth-401" },
          });
        }
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }) as unknown as typeof fetch;

      const cfg = {
        port: 0,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: mode === "passthrough" ? "openai-responses" : "openai-chat",
            authMode: "oauth",
            baseUrl: "https://api.x.ai/v1",
            models: ["grok-3"],
            defaultModel: "grok-3",
          },
        },
      } as unknown as OcxConfig;
      await saveConfig(cfg);

      const logCtx: RequestLogContext = {
        model: "",
        provider: "",
        inboundProtocol: "responses",
        route: "/v1/responses",
        workload: `codex-cli:oauth-${mode}`,
      };
      let row: RequestLogEntry | undefined;
      let warns: string[] = [];
      let res: Response;
      let resText = "";
      const cap = captureUpstreamWarnings();
      try {
        res = await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "xai/grok-3", input: "hello", stream: false }),
        }), cfg, logCtx);
        resText = await res.text();
        addFinalRequestLog(`ocx-oauth-${mode}`, Date.now(), logCtx, res.status, { terminalStatus: "failed", closeReason: "terminal" }, e => { row = e; });
      } finally {
        warns = cap.stop();
      }
      expect({ mode, calls, status: res.status, resText }).toEqual({ mode, calls: 1, status: 401, resText: expect.any(String) });
      expect(warns.length).toBeGreaterThanOrEqual(1);
      for (const line of warns) {
        expect(line).not.toContain("lgw-oauth-401");
        expect(line).not.toContain("upstream_request_id=");
      }
      expect(row?.upstreamRequestId).toBeUndefined();
    }
  });

  test("sidecar loops clear discarded headers on pre-stream failures and preserve retained 403 headers on retainRefusal", async () => {
    withEnvHomes();

    const makeLoopParsed = () => ({
      modelId: "claude-sonnet-4-6",
      stream: true,
      options: { maxOutputTokens: 64 },
      context: { systemPrompt: [], messages: [{ role: "user" as const, content: "hi", timestamp: 1 }], tools: [] },
    });

    // 1. runWithWebSearch: discarded 429 then buildRequest throws NativeHarnessRefusal -> clears lgw-ws-discarded-1.
    const wsLog: RequestLogContext = { model: "claude-sonnet-4-6", provider: "ws-prov", route: "/v1/responses", workload: "test:ws-discard" };
    const wsProvider = { adapter: "anthropic" as const, authMode: "key" as const, apiKey: ["sk", "ws", "1"].join("-"), baseUrl: "https://ws.invalid" };
    const wsPrimaryAdapter: ProviderAdapter = {
      name: "anthropic",
      buildRequest: async () => ({ url: "https://ws.invalid/v1/messages", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (req, ctx) => createAdapterPhysicalSend(ctx)({
        url: req.url,
        dispatch: () => providerFetch(wsProvider, undefined, {
          providerName: "ws-prov",
          modelId: "claude-sonnet-4-6",
          onResponseHeaders: headers => notePendingUpstreamResponseHeaders(wsLog, headers),
          dispatchOverride: async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), {
            status: 429,
            headers: { "content-type": "application/json", "x-lgw-request-id": "lgw-ws-discarded-1" },
          }),
        })(req.url, { method: req.method, headers: req.headers, body: req.body }),
      }),
      async *parseStream() {},
    };
    const wsRefusalAdapter: ProviderAdapter = {
      name: "anthropic",
      buildRequest: async () => { throw new NativeHarnessRefusal("harness blocked"); },
      async *parseStream() {},
    };
    const wsRes = await runWithWebSearch({
      parsed: makeLoopParsed(),
      adapter: wsPrimaryAdapter,
      backend: "exa",
      exaApiKey: "fixture-exa",
      hostedTool: { type: "web_search" },
      settings: { model: "claude-sonnet-4-6", reasoning: "low", timeoutMs: 1000 },
      maxSearches: 1,
      selectedForwardHeaders: new Headers(),
      incomingMeta: { headers: new Headers(), translatorBudget: createTranslatorBudget(), providerName: "ws-prov" },
      onUpstreamHeaders: headers => notePendingUpstreamResponseHeaders(wsLog, headers),
      on429: async () => ({ adapter: wsRefusalAdapter, recoveryKind: "oauth-account-429" }),
    });
    expect(wsRes.status).toBe(400);
    let wsRow: RequestLogEntry | undefined;
    const wsCap = captureUpstreamWarnings();
    addFinalRequestLog("ocx-ws-discard", Date.now(), wsLog, 400, { terminalStatus: "failed", closeReason: "terminal" }, e => { wsRow = e; });
    const wsWarns = wsCap.stop();
    expect(wsWarns).toHaveLength(1);
    expect(wsWarns[0]).not.toContain("lgw-ws-discarded-1");
    expect(wsWarns[0]).not.toContain("upstream_request_id=");
    expect(wsRow?.upstreamRequestId).toBeUndefined();

    // 2. runWithWebSearch: google-antigravity 403 retainRefusal preserves lgw-ag-403 when replacement fetch fails.
    const agLog: RequestLogContext = { model: "gemini-2.5-pro", provider: "google-antigravity", route: "/v1/responses", workload: "test:ag-403" };
    const agProvider = { adapter: "google" as const, authMode: "oauth" as const, apiKey: "ag-tok", baseUrl: "https://ag.invalid" };
    const agPrimaryAdapter: ProviderAdapter = {
      name: "google",
      buildRequest: async () => ({ url: "https://ag.invalid/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (req, ctx) => createAdapterPhysicalSend(ctx)({
        url: req.url,
        dispatch: () => providerFetch(agProvider, undefined, {
          providerName: "google-antigravity",
          modelId: "gemini-2.5-pro",
          onResponseHeaders: headers => notePendingUpstreamResponseHeaders(agLog, headers),
          dispatchOverride: async () => new Response(JSON.stringify({ error: { message: "validation blocked" } }), {
            status: 403,
            headers: { "content-type": "application/json", "x-lgw-request-id": "lgw-ag-403" },
          }),
        })(req.url, { method: req.method, headers: req.headers, body: req.body }),
      }),
      async *parseStream() {},
    };
    const agReplacementAdapter: ProviderAdapter = {
      name: "google",
      buildRequest: async () => ({ url: "https://ag.invalid/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (req, ctx) => createAdapterPhysicalSend(ctx)({
        url: req.url,
        dispatch: () => providerFetch(agProvider, undefined, {
          providerName: "google-antigravity",
          modelId: "gemini-2.5-pro",
          onResponseHeaders: headers => notePendingUpstreamResponseHeaders(agLog, headers),
          beforeDispatch: () => { throw new Error("sibling transport unavailable"); },
        })(req.url, { method: req.method, headers: req.headers, body: req.body }),
      }),
      async *parseStream() {},
    };
    const agRes = await runWithWebSearch({
      parsed: { ...makeLoopParsed(), modelId: "gemini-2.5-pro" },
      adapter: agPrimaryAdapter,
      backend: "exa",
      exaApiKey: "fixture-exa",
      hostedTool: { type: "web_search" },
      settings: { model: "gemini-2.5-pro", reasoning: "low", timeoutMs: 1000 },
      maxSearches: 1,
      selectedForwardHeaders: new Headers(),
      incomingMeta: { headers: new Headers(), translatorBudget: createTranslatorBudget(), providerName: "google-antigravity" },
      onUpstreamHeaders: headers => notePendingUpstreamResponseHeaders(agLog, headers),
      on429: async () => ({ adapter: agReplacementAdapter, recoveryKind: "oauth-account-403" }),
    });
    expect(agRes.status).toBe(403);
    let agRow: RequestLogEntry | undefined;
    const agCap = captureUpstreamWarnings();
    addFinalRequestLog("ocx-ag-retain-403", Date.now(), agLog, 403, { terminalStatus: "failed", closeReason: "terminal" }, e => { agRow = e; });
    const agWarns = agCap.stop();
    expect(agWarns).toHaveLength(1);
    expect(agWarns[0]).toContain("upstream_request_id=lgw-ag-403");
    expect(agRow?.upstreamRequestId).toBe("lgw-ag-403");

    // 3. runWithImageBridge: discarded 429 then buildRequest throws SendBudgetExhaustedError -> clears lgw-img-discarded-1.
    const imgLog: RequestLogContext = { model: "claude-sonnet-4-6", provider: "img-prov", route: "/v1/responses", workload: "test:img-discard" };
    const imgPrimaryAdapter: ProviderAdapter = {
      name: "anthropic",
      buildRequest: async () => ({ url: "https://img.invalid/v1/messages", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (req, ctx) => createAdapterPhysicalSend(ctx)({
        url: req.url,
        dispatch: () => providerFetch(wsProvider, undefined, {
          providerName: "img-prov",
          modelId: "claude-sonnet-4-6",
          onResponseHeaders: headers => notePendingUpstreamResponseHeaders(imgLog, headers),
          dispatchOverride: async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), {
            status: 429,
            headers: { "content-type": "application/json", "x-lgw-request-id": "lgw-img-discarded-1" },
          }),
        })(req.url, { method: req.method, headers: req.headers, body: req.body }),
      }),
      async *parseStream() {},
    };
    const imgBudgetAdapter: ProviderAdapter = {
      name: "anthropic",
      buildRequest: async () => { throw new SendBudgetExhaustedError("img.invalid"); },
      async *parseStream() {},
    };
    const imgRes = await runWithImageBridge({
      parsed: makeLoopParsed(),
      adapter: imgPrimaryAdapter,
      plan: { provider: {} as never, auth: { baseUrl: "https://images.test", token: "fixture" }, model: "fixture-image", toolNames: new Set(["image_gen"]) } as ImageBridgePlan,
      incomingMeta: { headers: new Headers(), translatorBudget: createTranslatorBudget(), providerName: "img-prov" },
      onUpstreamHeaders: headers => notePendingUpstreamResponseHeaders(imgLog, headers),
      on429: async () => ({ adapter: imgBudgetAdapter, recoveryKind: "oauth-account-429" }),
    });
    expect(imgRes.status).toBe(429);
    let imgRow: RequestLogEntry | undefined;
    const imgCap = captureUpstreamWarnings();
    addFinalRequestLog("ocx-img-discard", Date.now(), imgLog, 429, { terminalStatus: "failed", closeReason: "terminal" }, e => { imgRow = e; });
    const imgWarns = imgCap.stop();
    expect(imgWarns).toHaveLength(1);
    expect(imgWarns[0]).not.toContain("lgw-img-discarded-1");
    expect(imgWarns[0]).not.toContain("upstream_request_id=");
    expect(imgRow?.upstreamRequestId).toBeUndefined();
  });

  test("core-codex-account entitlement probe and unexpected auth-context throws clear firstResponse headers", async () => {
    const { codexHome } = withEnvHomes();
    const POOL_E = "pool-clear-err";
    cleanups.push(() => {
      clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
      clearAccountNeedsReauth(POOL_E);
      clearAccountQuota();
      clearMainAccountInfoCache();
      clearCodexUpstreamHealth();
      clearThreadAccountMap();
      resetMainCodexAccountIdentityTrackingForTests();
      setMainAccountPlan(null);
    });
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
      tokens: {
        access_token: fakeChatGptJwt("acct-main-err", { exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: "refresh-main-err",
        account_id: "acct-main-err",
      },
    }));
    saveCodexAccountCredential(POOL_E, {
      accessToken: "fixture-pool-access-e", refreshToken: "fixture-pool-grant-e",
      chatgptAccountId: "acct-pool-e", expiresAt: Date.now() + 3_600_000,
    });
    const cfg = {
      defaultProvider: "openai",
      activeCodexAccountId: POOL_E,
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          codexAccountMode: "pool",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          upstreamWebsocket: false,
        },
      },
      codexAccounts: [{ id: POOL_E, label: "pool-e" }],
    } as OcxConfig;

    // 1. resolveCodexRetryModelEntitlements catch (:808) clears firstResponse headers.
    const gatedModel = [...ACCOUNT_GATED_NATIVE_OPENAI_MODELS][0]!;
    const turn808 = tryAdmitTurn()!;
    const ac808 = new AbortController();
    const headers808 = new Headers();
    const auth808 = await resolveCodexAuthContext(headers808, cfg, "pool", {
      modelId: "gpt-5.5", signal: ac808.signal, beginCodexAccountSelection: codexAccountSelectionForTurn(turn808),
    });
    const attempt808 = beginRequestAttempt(1, "openai", gatedModel, "openai-responses");
    attempt808.sendCount = 1;
    const log808: RequestLogContext = {
      model: gatedModel, provider: "openai", route: "/v1/responses", workload: "codex-cli:err-808",
      activeAttempt: attempt808, attempts: [attempt808],
    };
    const resp808 = new Response("model refused", { status: 400, headers: { "x-lgw-request-id": "lgw-pool-808" } });
    notePendingUpstreamResponseHeaders(log808, resp808.headers);
    await expect(retryCodexPoolOnAlternateAccount({
      callerAuthHeaders: headers808, config: cfg, firstAuthCtx: auth808, firstResponse: resp808,
      outcomeStatus: 400, route: { providerName: "openai", modelId: gatedModel, provider: cfg.providers.openai! },
      parsed: parseRequest({ model: gatedModel, input: "hi", stream: false }),
      logCtx: log808,
      options: {
        abortSignal: ac808.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turn808, dispatchReceipt: turn808.dispatchReceipt,
        resolveCodexModelEntitlements: async () => { throw new Error("entitlement probe failed"); },
      },
      upstream: ac808, connectMs: 10_000, stream: false, httpOnly: true,
    })).rejects.toThrow("entitlement probe failed");
    let row808: RequestLogEntry | undefined;
    const cap808 = captureUpstreamWarnings();
    addFinalRequestLog("ocx-err-808", Date.now(), log808, 502, { terminalStatus: "failed", closeReason: "terminal" }, e => { row808 = e; });
    const warns808 = cap808.stop();
    expect(warns808).toHaveLength(1);
    expect(warns808[0]).not.toContain("lgw-pool-808");
    expect(warns808[0]).not.toContain("upstream_request_id=");
    expect(row808?.upstreamRequestId).toBeUndefined();
    turn808.release();

    // 2. unexpectedRetryError in resolveCodexAuthContext catch (:879) clears firstResponse headers.
    const turn879 = tryAdmitTurn()!;
    const ac879 = new AbortController();
    const headers879 = new Headers();
    const auth879 = await resolveCodexAuthContext(headers879, cfg, "pool", {
      modelId: "gpt-5.5", signal: ac879.signal, beginCodexAccountSelection: codexAccountSelectionForTurn(turn879),
    });
    const attempt879 = beginRequestAttempt(1, "openai", "gpt-5.5", "openai-responses");
    attempt879.sendCount = 1;
    const log879: RequestLogContext = {
      model: "gpt-5.5", provider: "openai", route: "/v1/responses", workload: "codex-cli:err-879",
      activeAttempt: attempt879, attempts: [attempt879],
    };
    const resp879 = new Response("rate limited", { status: 429, headers: { "x-lgw-request-id": "lgw-pool-879" } });
    notePendingUpstreamResponseHeaders(log879, resp879.headers);
    const throwingPolicy = new Proxy({}, {
      get() { throw new Error("unexpected auth store failure"); },
    }) as OcxConfig;
    await expect(retryCodexPoolOnAlternateAccount({
      callerAuthHeaders: headers879, config: cfg, firstAuthCtx: auth879, firstResponse: resp879,
      outcomeStatus: 429, route: { providerName: "openai", modelId: "gpt-5.5", provider: cfg.providers.openai! },
      parsed: parseRequest({ model: "gpt-5.5", input: "hi", stream: false }),
      logCtx: log879,
      options: {
        abortSignal: ac879.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turn879, dispatchReceipt: turn879.dispatchReceipt,
        codexAuthPolicy: throwingPolicy,
      },
      upstream: ac879, connectMs: 10_000, stream: false, httpOnly: true,
    })).rejects.toThrow("unexpected auth store failure");
    let row879: RequestLogEntry | undefined;
    const cap879 = captureUpstreamWarnings();
    addFinalRequestLog("ocx-err-879", Date.now(), log879, 502, { terminalStatus: "failed", closeReason: "terminal" }, e => { row879 = e; });
    const warns879 = cap879.stop();
    expect(warns879).toHaveLength(1);
    expect(warns879[0]).not.toContain("lgw-pool-879");
    expect(warns879[0]).not.toContain("upstream_request_id=");
    expect(row879?.upstreamRequestId).toBeUndefined();
    turn879.release();
  });
});
