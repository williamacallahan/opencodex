import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, setAccountQuotaFromParsed, type StoredAccountQuota } from "../../src/codex/quota";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { deleteAllScopedHealth, setScopedHealth } from "../../src/codex/routing/health-store";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { loopbackAdmission } from "../helpers/combo-recall-admission";

const originalFetch = globalThis.fetch;
let home: string;
let codexHome: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

type SeenRequest = {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
};

function makeFakeJwt(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    sub: "user_fixture",
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url");
  return `${header}.${payload}.signature`;
}

function responsesSseReply(model: string, text: string): Response {
  const events = [
    { type: "response.created", response: { id: "resp_inbound_fallback", model, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_text.done", output_index: 0, content_index: 0, text },
    { type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } },
    { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } },
    {
      type: "response.completed",
      response: {
        id: "resp_inbound_fallback",
        model,
        status: "completed",
        output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
      },
    },
  ];
  const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function chatCompletionsSseReply(model: string, text: string): Response {
  const chunks = [
    { id: "chatcmpl_fallback", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    {
      id: "chatcmpl_fallback",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    },
  ];
  const body = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function observeMain(quota: Omit<StoredAccountQuota, "updatedAt">): void {
  const writer = captureMainQuotaWriter("hardlock-inbound-main");
  if (!writer) throw new Error("main quota identity was not observed");
  setAccountQuotaFromParsed("__main__", quota, undefined, writer);
}

function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    defaultProvider: "openai",
    claudeCode: { enabled: true },
    apiSurfaces: { messages: { enabled: true } },
    codexMainAccountHardLock: true,
    codexMainAccountHardLockFallback: { enabled: true, model: "codex-lb/sol" },
    providers: {
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        codexAccountMode: "pool",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      },
      "codex-lb": {
        adapter: "openai-responses",
        authMode: "key",
        apiKey: "codex-lb-key",
        baseUrl: "https://codex-lb.example/v1",
      },
      chatgw: {
        adapter: "openai-chat",
        authMode: "key",
        apiKey: "chatgw-key",
        baseUrl: "https://chatgw.example/v1",
        reasoningEfforts: [],
      },
      anthropic: {
        adapter: "anthropic",
        authMode: "key",
        apiKey: "ant-key",
        baseUrl: "https://api.anthropic.com",
      },
    },
    codexAccounts: [],
    ...overrides,
  } as OcxConfig;
}

function captureUpstream(replyText = "fallback-ok"): SeenRequest[] {
  const seen: SeenRequest[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seen.push({ url, headers, body });
    if (url.includes("/chat/completions")) {
      if (body.stream === true) return chatCompletionsSseReply(String(body.model ?? "fallback-chat"), replyText);
      return Response.json({
        id: "chatcmpl_fallback",
        object: "chat.completion",
        model: String(body.model ?? "fallback-chat"),
        choices: [{ index: 0, message: { role: "assistant", content: replyText }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      });
    }
    if (body.stream === true) return responsesSseReply(String(body.model ?? "sol"), replyText);
    return Response.json({
      id: "resp_inbound_fallback",
      status: "completed",
      model: String(body.model ?? "sol"),
      output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }],
      usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
    });
  }) as typeof fetch;
  return seen;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-hardlock-inbound-"));
  codexHome = join(home, "codex");
  mkdirSync(codexHome, { recursive: true });
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = codexHome;
  releaseSpendHome = acquireOwnedSpendHome();
  clearAccountQuota();
  clearMainAccountInfoCache();
  deleteAllScopedHealth("pool-a");
  clearComboRecallForTests();
  observeMainQuotaIdentity("hardlock-inbound-main");
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  clearAccountQuota();
  clearMainAccountInfoCache();
  deleteAllScopedHealth("pool-a");
  clearComboRecallForTests();
  await drainAndRemoveFixtureRoots({
    roots: [{ path: home }],
    restoreEnvironment: () => {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    },
  });
});

describe("hard-lock fallback across non-responses inbound wires", () => {
  test("/v1/messages with ocx-claude-native--gpt-6.2-sol[1m] falls back cleanly in non-streaming mode", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream("fallback-nonstream-ok");
    const cfg = baseConfig();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer ocx-placeholder-key",
        "chatgpt-account-id": "stale-caller-acct",
      },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol[1m]",
        max_tokens: 128,
        stream: false,
        messages: [{ role: "user", content: "Reply with ok" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, logCtx, undefined, cfg);
    expect(response.status).toBe(200);
    const payload = await response.json() as {
      type: string;
      model: string;
      content: Array<{ type: string; text: string }>;
    };
    expect(payload.type).toBe("message");
    expect(payload.model).toBe("ocx-claude-native--gpt-6.2-sol[1m]");
    expect(payload.content[0]?.text).toBe("fallback-nonstream-ok");

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://codex-lb.example/v1/responses");
    expect(seen[0]!.body.model).toBe("sol");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer codex-lb-key");
    expect(seen[0]!.headers.get("chatgpt-account-id")).toBeNull();
    expect(logCtx.requestedModel).toBe("gpt-6.2-sol");
    expect(logCtx.provider).toBe("codex-lb");
    expect(logCtx.model).toBe("sol");
  });

  test("/v1/messages with ocx-claude-native--gpt-6.2-sol falls back cleanly in streaming mode", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream("fallback-stream-ok");
    const cfg = baseConfig();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol",
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: "Reply with ok" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, logCtx, undefined, cfg);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await response.text();
    expect(sseText).toContain("event: message_start");
    expect(sseText).toContain('"model":"ocx-claude-native--gpt-6.2-sol"');
    expect(sseText).toContain("fallback-stream-ok");
    expect(sseText).toContain("event: message_stop");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://codex-lb.example/v1/responses");
  });

  test("/v1/messages still returns 429 when codexMainAccountHardLockFallback is disabled", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream();
    const cfg = baseConfig({
      codexMainAccountHardLockFallback: { enabled: false, model: "codex-lb/sol" },
    });
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol[1m]",
        max_tokens: 128,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, { model: "", provider: "" }, undefined, cfg);
    expect(response.status).toBe(429);
    const errBody = await response.json() as { type: string; error: { message: string } };
    expect(errBody.type).toBe("error");
    expect(errBody.error.message).toContain("Codex main account is blocked");
    expect(seen).toHaveLength(0);
  });

  test("/v1/messages stays on canonical openai and strips canonical-only sampling controls when an eligible pool account exists", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream("pool-ok");
    saveCodexAccountCredential("pool-a", {
      accessToken: makeFakeJwt("acct-pool-a"),
      refreshToken: "refresh-pool-a",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });
    const cfg = baseConfig({
      codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, plan: "pro" }],
    });
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol",
        max_tokens: 128,
        temperature: 0.4,
        top_p: 0.9,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, { model: "", provider: "" }, undefined, cfg);
    expect(response.status).toBe(200);
    await response.text();
    const responsesCalls = seen.filter(item => item.url.endsWith("/responses"));
    expect(responsesCalls).toHaveLength(1);
    expect(responsesCalls[0]!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(responsesCalls[0]!.body.model).toBe("gpt-6.2-sol");
    expect(responsesCalls[0]!.body.temperature).toBeUndefined();
    expect(responsesCalls[0]!.body.top_p).toBeUndefined();
    expect(seen.every(item => item.url.startsWith("https://chatgpt.com/"))).toBe(true);
  });

  test("/v1/messages preserves temperature/top_p and strips unsupported reasoning.effort for openai-chat fallback targets", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream("chat-fallback-ok");
    const cfg = baseConfig({
      codexMainAccountHardLockFallback: { enabled: true, model: "chatgw/fallback-chat", reasoningEffort: "low" },
    });
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol",
        max_tokens: 128,
        temperature: 0.45,
        top_p: 0.85,
        thinking: { type: "enabled", budget_tokens: 1024 },
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, { model: "", provider: "" }, undefined, cfg);
    expect(response.status).toBe(200);
    await response.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://chatgw.example/v1/chat/completions");
    expect(seen[0]!.body.model).toBe("fallback-chat");
    expect(seen[0]!.body.temperature).toBe(0.45);
    expect(seen[0]!.body.top_p).toBe(0.85);
    expect(seen[0]!.body.reasoning_effort).toBeUndefined();
  });

  test("/v1/messages honors OCX-11 fallback.provider = false refusal with zero fallback sends", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream();
    const cfg = baseConfig({
      fallback: { provider: false },
    });
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, { model: "", provider: "" }, undefined, cfg);
    expect(response.status).toBe(429);
    const body = await response.json() as { error: { type: string } };
    expect(body.error.type).toBe("rate_limit_error");
    expect(seen).toHaveLength(0);
  });

  test("/v1/messages falls back in Direct mode when stored main is locked for proxy bearer admission", async () => {
    const mainJwt = makeFakeJwt("hardlock-inbound-main");
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
      tokens: {
        access_token: mainJwt,
        refresh_token: "refresh-main",
        account_id: "hardlock-inbound-main",
      },
    }));
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream("direct-fallback-ok");
    const cfg = baseConfig({
      apiKeys: [{ id: "k1", name: "k1", key: "ocx_data_fixture_direct", createdAt: "2026-01-01T00:00:00.000Z" }],
      providers: {
        ...baseConfig().providers,
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          codexAccountMode: "direct",
          baseUrl: "https://chatgpt.com/backend-api/codex",
        },
      },
    });
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer ocx-proxy-bearer-secret",
      },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, { model: "", provider: "" }, {
      requestId: "req_direct_msg",
      start: Date.now(),
      admission: { kind: "configured", keyId: "k1", source: "bearer" },
    }, cfg);
    expect(response.status).toBe(200);
    await response.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://codex-lb.example/v1/responses");
  });

  test("/v1/messages with x-api-key admission falls back when all configured pool accounts are exhausted", async () => {
    observeMain({ weeklyPercent: 100 });
    saveCodexAccountCredential("pool-a", {
      accessToken: makeFakeJwt("acct-pool-a"),
      refreshToken: "refresh-pool-a",
      expiresAt: Date.now() + 5 * 60_000,
      chatgptAccountId: "acct-pool-a",
    });
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 100 });
    const now = Date.now();
    setScopedHealth("pool-a", "shared", {
      consecutiveFailures: 0,
      lastFailureStatus: 429,
      lastFailureAt: now,
      cooldownUntil: now + 60_000,
      cooldownSince: now,
      cooldownSource: "reset-derived",
      cooldownGeneration: 1,
    });
    const seen = captureUpstream("exhausted-pool-ok");
    const cfg = baseConfig({
      apiKeys: [{ id: "k-xapi", name: "k-xapi", key: "ocx_data_fixture_xapi", createdAt: "2026-01-01T00:00:00.000Z" }],
      codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, plan: "pro" }],
    });
    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "ocx_data_fixture_xapi",
      },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol[1m]",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const response = await handleClaudeMessages(req, cfg, { model: "", provider: "" }, {
      requestId: "req_pool_xapi",
      start: Date.now(),
      admission: { kind: "configured", keyId: "k-xapi", source: "x-api-key" },
    }, cfg);
    expect(response.status).toBe(200);
    await response.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://codex-lb.example/v1/responses");
    expect(seen[0]!.body.model).toBe("sol");
  });

  test("/hybrid/v1/messages allows codex-lb fallback and refuses falling back onto Anthropic", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream("hybrid-ok");
    const allowedCfg = baseConfig();
    const allowedReq = new Request("http://localhost/hybrid/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const allowedRes = await handleClaudeMessages(allowedReq, allowedCfg, { model: "", provider: "" }, undefined, allowedCfg, {
      hybridMessages: true,
    });
    expect(allowedRes.status).toBe(200);
    await allowedRes.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://codex-lb.example/v1/responses");

    const blockedCfg = baseConfig({
      codexMainAccountHardLockFallback: { enabled: true, model: "anthropic/claude-sonnet-4-6" },
    });
    const blockedReq = new Request("http://localhost/hybrid/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "ocx-claude-native--gpt-6.2-sol",
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const blockedRes = await handleClaudeMessages(blockedReq, blockedCfg, { model: "", provider: "" }, undefined, blockedCfg, {
      hybridMessages: true,
    });
    expect(blockedRes.status).toBe(429);
    expect(seen).toHaveLength(1);
  });

  test("/v1/chat/completions also applies codexMainAccountHardLockFallback and retains disabled 429 behavior", async () => {
    observeMain({ weeklyPercent: 100 });
    const seen = captureUpstream("chat-wire-ok");
    const cfg = baseConfig();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        temperature: 0.3,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const okRes = await handleChatCompletions(req, cfg, logCtx, {
      requestId: "req_chat_fallback",
      start: Date.now(),
      admission: loopbackAdmission,
    });
    expect(okRes.status).toBe(200);
    const body = await okRes.json() as { model: string; choices: Array<{ message: { content: string } }> };
    expect(body.model).toBe("gpt-6.2-sol");
    expect(body.choices[0]?.message.content).toBe("chat-wire-ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://codex-lb.example/v1/responses");
    expect(seen[0]!.body.model).toBe("sol");
    expect(logCtx.requestedModel).toBe("gpt-6.2-sol");
    expect(logCtx.provider).toBe("codex-lb");

    const disabledCfg = baseConfig({
      codexMainAccountHardLockFallback: { enabled: false, model: "codex-lb/sol" },
    });
    const disabledRes = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    }), disabledCfg, { model: "", provider: "" });
    expect(disabledRes.status).toBe(429);
    expect(seen).toHaveLength(1);
  });
});
