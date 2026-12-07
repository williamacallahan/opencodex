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
import { saveConfig } from "../../src/config";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { OutboundCredentialRegistry, setOutboundCredentialRegistryForTests } from "../../src/lib/outbound-credential-registry";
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
import { handleResponses } from "../../src/server/responses";
import { retryCodexPoolOnAlternateAccount } from "../../src/server/responses/core-codex-account";
import { providerFetch } from "../../src/server/responses/fetch-helpers";
import type { OcxConfig } from "../../src/types";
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
      options: { abortSignal: acA.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turnA },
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
      options: { abortSignal: acB.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turnB, poolCapacityIntent: "reserve-only" },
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
      options: { abortSignal: acC.signal, translatorBudget: createTranslatorBudget(), turnAdmissionLease: turnC },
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
});
