import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import { codexPoolAffinityKey } from "../../src/codex/auth-context";
import { isPlainObject } from "../../src/lib/plain-data";
import { resolveResponsesApiAuth, contextPrincipalIdOf } from "../../src/server/auth-cors";
import { resolveClaudeBridgePoolSession } from "../../src/server/claude-bridge-pool-session";
import { recallComboTargetForLane } from "../../src/server/responses/combo-session-recall";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearCodexQuotaPrimeState } from "../../src/codex/auth-api/pool-mode-gate";
import { resetPoolQuotaAttemptsForTests } from "../../src/codex/auth-api/pool-quota-probe";
import { clearAccountQuota } from "../../src/codex/quota";
import { clearCodexAccountCooldown } from "../../src/codex/routing/health-store";
import { clearThreadAccountMap } from "../../src/codex/routing/thread-affinity";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { createServerTracker } from "../helpers/leftover-servers";
import { managementHeaders } from "../helpers/management-auth";
import { currentServerFixtureConfig } from "../helpers/current-server-fixture-config";
import { handleResponses } from "../../src/server/responses/core";
import { currentAdvisoryTurnStateKey, resetTurnStateHandlesForTests, TURN_STATE_MISMATCH_NOTICE, withAdvisoryTurnStateKey } from "../../src/server/turn-state-handles";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
import { registerUpstreamRewriter } from "../../src/plugins/upstream-hooks";

const { startServer, stopLeftoverServers } = createServerTracker();
const inspectNativeCodexOwnership = ownedServiceHomeInspection("turn-state handle e2e fixture");

/**
 * End to end: the proxy obtains a turn-state token from a (mock) ChatGPT Codex WebSocket upstream,
 * hands the client a handle, and maps the handle back when the same client sends it on its next
 * request, over HTTP and over WebSocket. Only the upstream socket is faked; the server, its
 * admission, routing and the client's own sockets are real.
 */

type Listener = (event: unknown) => void;
const sentTurns: Array<{ frame: Record<string, unknown>; accountId?: string }> = [];
let nextUpgradeTurnState: string | undefined;
let suppressMetadataTurnState = false;
let nextWsMode: "normal" | "error_frame" | "response_failed" = "normal";

/** The Codex backend receives input as a message list, even when the client sends a string. */
function turnInputText(frame: Record<string, unknown>): string | undefined {
  const message: unknown = Array.isArray(frame.input) ? frame.input[0] : undefined;
  if (!isPlainObject(message) || message.type !== "message" || message.role !== "user" || !Array.isArray(message.content)) return;
  const block: unknown = message.content[0];
  if (isPlainObject(block) && block.type === "input_text" && typeof block.text === "string") return block.text;
}

class FakeCodexSocket {
  readyState = 0;
  private readonly listeners = new Map<string, Listener[]>();
  private readonly accountId: string | undefined;
  constructor(options: unknown) {
    const id = isPlainObject(options) && isPlainObject(options.headers) ? options.headers["chatgpt-account-id"] : undefined;
    this.accountId = typeof id === "string" ? id : undefined;
    const upgradeTurnState = nextUpgradeTurnState;
    queueMicrotask(() => {
      if (upgradeTurnState !== undefined) {
        this.emit("handshake", { data: { statusCode: 101, rawHeaders: ["x-codex-turn-state", upgradeTurnState] } });
      }
      this.readyState = 1;
      this.emit("open", {});
    });
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(value => value !== listener));
  }
  private emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: string) {
    const frame = JSON.parse(data) as Record<string, unknown>;
    sentTurns.push({ frame, accountId: this.accountId });
    const id = `resp_${sentTurns.length}`;
    const mode = nextWsMode;
    queueMicrotask(() => {
      const text = turnInputText(frame);
      if (mode === "error_frame") {
        this.emit("message", { data: JSON.stringify({
          type: "error",
          status: 400,
          headers: { "x-codex-turn-state": `poison-${text}` },
          error: { type: "invalid_request_error", message: "bad request" },
        }) });
        return;
      }
      this.emit("message", { data: JSON.stringify({ type: "codex.response.metadata",
        headers: text === undefined || suppressMetadataTurnState ? {} : { "x-codex-turn-state": `upstream-turn-${text}` },
      }) });
      this.emit("message", { data: JSON.stringify({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } }) });
      if (mode === "response_failed") {
        this.emit("message", { data: JSON.stringify({ type: "response.failed", response: { id, object: "response", model: frame.model, status: "failed", error: { type: "server_error", message: "failed upstream" } } }) });
        return;
      }
      this.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id, object: "response", model: frame.model, status: "completed", output: [] } }) });
    });
  }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
  ref() {}
  unref() {}
}

let originalFetch: typeof globalThis.fetch;
const RealWebSocket = globalThis.WebSocket;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const savedEnv: Record<string, string | undefined> = {};
let home = "";

const KEYS = { a: "ocx_data_turn_state_caller_a", b: "ocx_data_turn_state_caller_b" } as const;
const logs = captureConsoleEachTest(["log", "info", "warn", "error"]);
// Operator log lines these tests provoke on purpose; any other line fails the test that printed it.
const DISCARDED_CHILD_WARNING = /^\[combo\] combo 1: target 1 \(openai\) failed with 502 after \d+ms: upstream_failed$/;
const EXPECTED_LOGS = [
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
  /^\[opencodex\] level=warn upstream failure request=ocx-[0-9a-f]+ /,
  /^\[local-control\] socket path is too long; /,
  /^\[opencodex\] turn_state_binding_mismatch: a turn-state handle was not forwarded$/,
  // The fixture stores no Pool account, so a request can fall back to the caller's own credential and say so.
  /^\[codex\] Pool used caller-owned main credential: no selectable stored account\.$/,
  /^Codex affinity persistence unavailable; continuing in memory\.$/,
];
// These cases check handles, not cache-event counts. The unread-eager HTTP test correlates
// the exact origin and verdict with the request ID returned to the client.
const TRACKED_TURN_INFO = [...EXPECTED_LOGS,
  /^\[opencodex\] level=info event=prompt_cache\.prefix request_id=ocx-[0-9a-f]{32} (?:outbound_items=\d+ )?outbound_prefix=(?:first|match|shorter|truncated|uncomparable|changed(?: inbound_prefix=(?:match|changed|shorter|uncomparable))?)$/,
];
let expectedInfo = EXPECTED_LOGS;
let expectedWarnings = EXPECTED_LOGS;
afterEach(() => {
  expect(unexpectedLines(logs.lines("info"), expectedInfo)).toEqual([]);
  expect(unexpectedLines([...logs.lines("log"), ...logs.lines("warn"), ...logs.lines("error")], expectedWarnings)).toEqual([]);
});
const bearer = `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "turn-state-fixture", exp: Math.floor(Date.now() / 1000) + 3600 })}`;

beforeEach(() => {
  expectedInfo = EXPECTED_LOGS;
  expectedWarnings = EXPECTED_LOGS;
  for (const key of [...PROXY_ENV_KEYS, "OPENCODEX_HOME"]) savedEnv[key] = process.env[key];
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
  originalFetch = globalThis.fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-turn-state-e2e-"));
  process.env.OPENCODEX_HOME = home;
  sentTurns.length = 0;
  nextUpgradeTurnState = undefined;
  suppressMetadataTurnState = false;
  nextWsMode = "normal";
  resetTurnStateHandlesForTests();
  clearCodexQuotaPrimeState();
  resetPoolQuotaAttemptsForTests();
  clearAccountQuota();
  // Only the ChatGPT Codex upstream socket is faked; the test's own client sockets are real.
  globalThis.WebSocket = new Proxy(RealWebSocket, {
    construct(target, args) {
      return String(args[0]).startsWith("wss://chatgpt.com/") ? new FakeCodexSocket(args[1]) : Reflect.construct(target, args);
    },
  });
  saveFixtureConfig();
});

/** A loopback proxy admits every local caller as one session; a public bind admits each key as its own caller. */
function saveFixtureConfig(hostname?: string): void {
  saveConfig(currentServerFixtureConfig({
    port: 0, defaultProvider: "openai", websockets: true, ...(hostname ? { hostname } : {}),
    apiKeys: [
      { id: "caller-a", name: "caller a", key: KEYS.a, createdAt: "2026-11-03T00:00:00.000Z" },
      { id: "caller-b", name: "caller b", key: KEYS.b, createdAt: "2026-11-03T00:00:00.000Z" },
    ],
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
  }));
}

afterEach(async () => {
  try {
    await stopLeftoverServers();
    await settleBackgroundWork();
    clearThreadAccountMap();
    clearCodexQuotaPrimeState();
    resetPoolQuotaAttemptsForTests();
    clearAccountQuota();
    removeTreeWithRetry(home);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = RealWebSocket;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

/** One HTTP turn; returns the turn-state value the client received. */
async function httpTurn(server: { url: URL }, caller: keyof typeof KEYS, input: string, turnState?: string,
  { expectedStatus = 200, threadId, model = "gpt-5.5" }: { expectedStatus?: number; threadId?: string; model?: string } = {}): Promise<string | null> {
  const response = await fetch(new URL("/v1/responses", server.url), {
    method: "POST",
    headers: {
      "content-type": "application/json", authorization: bearer, "x-opencodex-api-key": KEYS[caller],
      ...(turnState ? { "x-codex-turn-state": turnState } : {}), ...(threadId ? { "thread-id": threadId, "session-id": threadId } : {}),
    },
    body: JSON.stringify({ model, input, stream: true }),
  });
  const text = await response.text();
  expect(response.status).toBe(expectedStatus);
  if (expectedStatus === 200) expect(text).toContain("response.completed");
  return response.headers.get("x-codex-turn-state");
}

/** One WebSocket turn per frame on a single connection; returns the handle each metadata frame carried. */
async function wsTurns(server: { url: URL }, caller: keyof typeof KEYS, turns: Array<{ input: string; turnState?: string }>): Promise<Array<string | undefined>> {
  const ws = new WebSocket(new URL("/v1/responses", server.url).href.replace(/^http/, "ws"), {
    headers: { authorization: bearer, "x-opencodex-api-key": KEYS[caller] },
  } as unknown as string[]);
  const handles: Array<string | undefined> = [];
  let resolveTurn: (() => void) | undefined;
  let current: string | undefined;
  ws.onmessage = event => {
    const frame = JSON.parse(String(event.data)) as { type?: string; headers?: Record<string, string> };
    if (frame.type === "codex.response.metadata") current = frame.headers?.["x-codex-turn-state"];
    if (frame.type === "response.completed") { handles.push(current); current = undefined; resolveTurn?.(); }
  };
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("websocket error")); });
  for (const turn of turns) {
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no terminal frame")), 10_000);
      resolveTurn = () => { clearTimeout(timer); resolve(); };
    });
    ws.send(JSON.stringify({ type: "response.create", model: "gpt-5.5", input: turn.input,
      ...(turn.turnState ? { client_metadata: { "x-codex-turn-state": turn.turnState } } : {}) }));
    await done;
  }
  ws.close();
  return handles;
}

const forwardedTurnState = (index: number) => (sentTurns[index]?.frame.client_metadata as Record<string, unknown> | undefined)?.["x-codex-turn-state"];

function configureAdvisoryPool(transport: "websocket" | "http"): OcxConfig {
  const config = loadConfig();
  config.activeCodexAccountId = "seat-a";
  config.activeCodexAccountPinned = "seat-a";
  const seats = transport === "websocket" ? ["a", "b"] : ["a"];
  config.codexAccounts = seats.map(seat => ({ id: `seat-${seat}`, email: `${seat}@example.com`, isMain: false }));
  config.claudeCode = { ...config.claudeCode, modelMap: { "claude-sonnet-4-6": "openai/gpt-5.5" } };
  config.websockets = transport === "websocket";
  config.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward", codexAccountMode: "pool", models: ["gpt-5.5"], upstreamWebsocket: config.websockets };
  saveConfig(config);
  const exp = Math.floor(Date.now() / 1000) + 3600;
  for (const seat of seats) {
    const chatgptAccountId = `acct-${seat}`;
    saveCodexAccountCredential(`seat-${seat}`, { accessToken: fakeChatGptJwt({ chatgpt_account_id: chatgptAccountId, exp }),
      refreshToken: `r${seat}`, expiresAt: exp * 1000, chatgptAccountId });
  }
  return config;
}

/** Only the upstream is simulated. Quota reads and successful turns are not transient failures. */
function installPoolUpstream(respondToHttpTurn?: (request: Request) => Response): void {
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol === "http:" && ["127.0.0.1", "localhost", "0.0.0.0", "[::1]"].includes(url.hostname)) return originalFetch(input, init);
    if (url.href === "https://chatgpt.com/backend-api/wham/usage") {
      return Response.json({ rate_limit: { allowed: true, primary_window: { used_percent: 0, limit_window_seconds: 18_000 } } });
    }
    if (respondToHttpTurn && url.href === "https://chatgpt.com/backend-api/codex/responses") return respondToHttpTurn(new Request(input, init));
    throw new Error(`Unexpected upstream request: ${url.origin}${url.pathname}`);
  }, { preconnect() {} });
}

type HttpTurnEnd = "response.failed" | "usage_limit_reached" | "upstream_stall_timeout" | "max_output_tokens" | "named-failure" | "named-delta";
function codexHttpTurn(turn: number, end?: HttpTurnEnd): Response {
  const id = `resp_http_${turn}`;
  const response = { id, object: "response", model: "gpt-5.5", output: [] };
  const terminal = end === "response.failed"
    ? { type: "response.failed", response: { ...response, status: "failed", error: { type: "server_error", message: "fixture upstream failed" } } }
    : !end || end === "named-failure" || end === "named-delta"
      ? { type: "response.completed", response: { ...response, status: "completed" } }
      : { type: "response.incomplete", response: { ...response, status: "incomplete", incomplete_details: { reason: end } } };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress" } },
    ...(end === "max_output_tokens" ? [] : [{ type: "response.output_text.delta", item_id: "msg_http", output_index: 0, content_index: 0, delta: "hello" }]),
    terminal,
  ];
  const terminalName = end === "named-failure" ? "response.failed" : end === "named-delta" ? "response.output_text.delta" : terminal.type;
  return new Response(events.map(event => `event: ${event === terminal ? terminalName : event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", "x-codex-turn-state": `fixture-http-turn-${turn}` },
  });
}

async function postHttpMessages(server: { url: URL }, content: string, model = "claude-sonnet-4-6", stream = true) {
  return originalFetch(new URL("/v1/messages", server.url), {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEYS.a, "x-opencodex-api-key": KEYS.a, "session-id": "claude-http-failed" },
    body: JSON.stringify({ model, max_tokens: 64, stream, messages: [{ role: "user", content }] }),
  });
}

test("teardown stops the remaining servers and does not carry a stop failure into the next case", async () => {
  const tracker = createServerTracker();
  const failure = new Error("fixture listener failed to stop");
  const failedServer = tracker.track({ stop: async () => { throw failure; } });
  let otherServerStopped = false;
  tracker.track({ stop: async () => { otherServerStopped = true; } });

  await expect(tracker.stopLeftoverServers()).rejects.toBe(failure);
  expect(otherServerStopped).toBe(true);
  await expect(failedServer.stop()).rejects.toBe(failure);
  await tracker.stopLeftoverServers();
});

describe("a turn-state handle obtained from an upstream response is redeemed on the next request", () => {
  test("HTTP: the handle in the response header maps back to the upstream token", async () => {
    const server = startServer(0, { inspectNativeCodexOwnership });
    try {
      const handle = await httpTurn(server, "a", "first");
      // Non-vacuous: the upstream answered and the client received a handle, not the token.
      expect(sentTurns).toHaveLength(1);
      expect(handle).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      expect(handle).not.toContain("upstream-turn");
      await httpTurn(server, "a", "second", handle!);
      expect(sentTurns).toHaveLength(2);
      expect(forwardedTurnState(1)).toBe("upstream-turn-first");
    } finally { await server.stop(true); }
  });

  test("native Responses with an HTTP upstream returns a handle that redeems on the next turn", async () => {
    expectedInfo = TRACKED_TURN_INFO;
    configureAdvisoryPool("http");
    const seen: Array<string | null> = [];
    installPoolUpstream(request => {
      seen.push(request.headers.get("x-codex-turn-state"));
      return codexHttpTurn(seen.length);
    });
    const server = startServer(0, { inspectNativeCodexOwnership });
    try {
      const handle = await httpTurn(server, "a", "first");
      expect(handle !== null && /^ocx-ts-[0-9a-f]{32}$/.test(handle), "the HTTP response must carry a proxy handle").toBe(true);
      await httpTurn(server, "a", "second", handle!);
      expect(seen.length === 2 && seen[0] === null && seen[1] === "fixture-http-turn-1",
        "the next HTTP send must carry the first upstream turn-state token").toBe(true);
    } finally { await server.stop(true); }
  });

  test("native HTTP does not redeem a handle for credentials changed by a rewrite", async () => {
    const config = configureAdvisoryPool("http");
    config.providers.openai!.codexAccountMode = "direct";
    saveConfig(config);
    const seen: Array<{ account: string | null; state: string | null }> = [];
    installPoolUpstream(request => {
      seen.push({ account: request.headers.get("chatgpt-account-id"), state: request.headers.get("x-codex-turn-state") });
      return codexHttpTurn(seen.length);
    });
    const server = startServer(0, { inspectNativeCodexOwnership });
    try {
      const handle = await httpTurn(server, "a", "first");
      expect(handle?.startsWith("ocx-ts-")).toBe(true);
      const unregister = registerUpstreamRewriter("fixture-credential-rewrite", target => {
        if (target.transport === "http" && target.url === "https://chatgpt.com/backend-api/codex/responses") {
          target.headers.set("chatgpt-account-id", "rewritten-account");
          target.headers.set("authorization", "Bearer fixture-b");
        }
      });
      try { await httpTurn(server, "a", "second", handle!); } finally { unregister(); }
      expect(seen[1]?.account).toBe("rewritten-account");
      expect(seen[1]?.state === null, "the rewritten HTTP send must not carry state from the original account").toBe(true);
    } finally { await server.stop(true); }
  });

  test.each([
    ["response.failed", true], ["usage_limit_reached", true], ["upstream_stall_timeout", true],
    ["usage_limit_reached", false], ["named-failure", true], ["named-delta", true], ["max_output_tokens", true],
  ] as const)("translated HTTP advisory state after %s (stream: %s)", async (end, stream) => {
    expectedInfo = TRACKED_TURN_INFO;
    configureAdvisoryPool("http");
    const seen: Array<string | null> = [];
    installPoolUpstream(request => {
      seen.push(request.headers.get("x-codex-turn-state"));
      return codexHttpTurn(seen.length, seen.length === 2 ? end : undefined);
    });
    const server = startServer(0, { inspectNativeCodexOwnership });
    try {
      const first = await postHttpMessages(server, "first");
      expect(first.status).toBe(200);
      expect(await first.text()).toContain("event: message_stop");
      const failed = await postHttpMessages(server, "failed", undefined, stream);
      const failureText = await failed.text();
      if (end === "response.failed") expect(failureText).toContain("event: error");
      if (end === "usage_limit_reached") {
        // Retention must survive the same account becoming usable again after a quota refusal.
        clearCodexAccountCooldown("seat-a");
        clearAccountQuota();
      }
      const third = await postHttpMessages(server, "third");
      expect(third.status).toBe(200);
      expect(await third.text()).toContain("event: message_stop");
      expect(seen.length).toBe(3);
      expect(seen[0]).toBeNull();
      expect(seen[1] === "fixture-http-turn-1", "the second send must carry the first token").toBe(true);
      const expectedTurn = end === "max_output_tokens" ? 2 : 1;
      expect(seen[2] === `fixture-http-turn-${expectedTurn}`, "only an intentional output limit may replace the first token").toBe(true);
    } finally { await server.stop(true); }
  });

  test("translated Messages does not retain state from a discarded combo child", async () => {
    expectedInfo = TRACKED_TURN_INFO;
    expectedWarnings = [...EXPECTED_LOGS, DISCARDED_CHILD_WARNING];
    const config = configureAdvisoryPool("http");
    config.claudeCode!.modelMap!["claude-haiku-4-5"] = "combo/turn-state-failover";
    config.combos = { "turn-state-failover": { targets: [{ provider: "openai", model: "gpt-5.5" }, { provider: "openai", model: "gpt-5.5-mini" }] } };
    config.providers.openai!.models = ["gpt-5.5", "gpt-5.5-mini"];
    saveConfig(config);
    const seen: Array<string | null> = [];
    installPoolUpstream(request => {
      seen.push(request.headers.get("x-codex-turn-state"));
      return codexHttpTurn(seen.length, seen.length === 2 ? "max_output_tokens" : undefined);
    });
    const server = startServer(0, { inspectNativeCodexOwnership });
    try {
      expect(await (await postHttpMessages(server, "first")).text()).toContain("event: message_stop");
      expect(await (await postHttpMessages(server, "combo", "claude-haiku-4-5")).text()).toContain("event: message_stop");
      expect(await (await postHttpMessages(server, "third")).text()).toContain("event: message_stop");
      expect(seen.length).toBe(4);
      expect(seen[2] === "fixture-http-turn-1", "the winning child must not inherit a discarded child's state").toBe(true);
      expect(seen[3] === "fixture-http-turn-3", "the next turn must carry the winning child's token").toBe(true);
      expect(logs.lines("warn").filter(line => DISCARDED_CHILD_WARNING.test(line))).toHaveLength(1);
    } finally { await server.stop(true); }
  });

  test.each([true, false])("reopening affinity keeps the serving identity and its handles (store available at startup: %s)", async durable => {
    expectedInfo = TRACKED_TURN_INFO;
    saveFixtureConfig("0.0.0.0");
    const config = loadConfig();
    config.combos = { pair: { targets: [{ provider: "openai", model: "gpt-5.5" }] } };
    saveConfig(config);
    const path = join(home, "codex-affinity.sqlite");
    if (!durable) mkdirSync(path);
    const server = startServer(0, { inspectNativeCodexOwnership });
    const threadId = "fixture-thread";
    const headers = new Headers({ "x-opencodex-api-key": KEYS.a, "thread-id": threadId, "session-id": threadId });
    const req = new Request(new URL("/v1/responses", server.url), { headers });
    const identity = () => {
      const admission = resolveResponsesApiAuth(req, config)!;
      const principal = contextPrincipalIdOf(admission);
      const transcript = resolveClaudeBridgePoolSession({ ingress: headers, replay: headers, admission });
      expect(!!principal && !!transcript).toBe(true);
      return { principal, transcript };
    };
    try {
      const before = identity();
      await httpTurn(server, "a", "pin", undefined, { threadId, model: "combo/pair" });
      if (!durable) rmdirSync(path);
      const missingHome = spyOn(realpathSync, "native").mockImplementation(() => { throw new Error("fixture home unavailable"); });
      try { codexPoolAffinityKey(headers); } finally { missingHome.mockRestore(); }
      const gap = identity();
      // Admission happens before this turn's affinity lookup reopens the store.
      const handle = await httpTurn(server, "a", "gap", undefined, { threadId });
      expect(handle).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      await httpTurn(server, "a", "redeem", handle!, { threadId });
      expect(forwardedTurnState(2)).toBe("upstream-turn-gap");
      const reopened = identity();
      expect(gap.principal === before.principal && reopened.principal === before.principal).toBe(true);
      expect(gap.transcript === before.transcript && reopened.transcript === before.transcript).toBe(true);
      expect(recallComboTargetForLane(config, reopened.transcript, "pair")).toEqual({ provider: "openai", model: "gpt-5.5" });
    } finally { await server.stop(true); }
    const native = new Database(path, { readonly: true });
    try { expect(native.query("SELECT value FROM meta WHERE name='clean'").get()).toEqual({ value: 1 }); }
    finally { native.close(); }
    expect(existsSync(join(home, "codex-combo-affinity.sqlite"))).toBe(durable);
    expect(existsSync(join(home, "codex-turn-state.sqlite"))).toBe(durable);
  });

  test("clean restart persists HTTP and WebSocket handles encrypted at rest, consumes once, and isolates callers", async () => {
    saveFixtureConfig("0.0.0.0");
    const server1 = startServer(0, { inspectNativeCodexOwnership });
    let httpHandle: string | null = null;
    let wsHandle: string | undefined;
    try {
      httpHandle = await httpTurn(server1, "a", "http-first");
      expect(httpHandle).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      [wsHandle] = await wsTurns(server1, "a", [{ input: "ws-first" }]);
      expect(wsHandle).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
    } finally {
      await server1.stop(true);
    }

    const turnStateDbPath = join(home, "codex-turn-state.sqlite");
    expect(existsSync(turnStateDbPath)).toBe(true);
    const rawSnapshotBytes = Buffer.concat([
      readFileSync(turnStateDbPath),
      ...(existsSync(`${turnStateDbPath}-wal`) ? [readFileSync(`${turnStateDbPath}-wal`)] : []),
    ]);
    expect(rawSnapshotBytes.includes(Buffer.from("upstream-turn-http-first"))).toBe(false);
    expect(rawSnapshotBytes.includes(Buffer.from("upstream-turn-ws-first"))).toBe(false);
    const snapshotDb = new Database(turnStateDbPath, { readonly: true });
    try {
      expect(snapshotDb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM turn_state_handles").get()?.n).toBe(2);
    } finally {
      snapshotDb.close();
    }

    resetTurnStateHandlesForTests();
    const server2 = startServer(0, { inspectNativeCodexOwnership });
    try {
      const afterStartDb = new Database(turnStateDbPath, { readonly: true });
      try {
        expect(afterStartDb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM turn_state_handles").get()?.n).toBe(0);
      } finally {
        afterStartDb.close();
      }
      await httpTurn(server2, "a", "http-second", httpHandle!);
      expect(forwardedTurnState(2)).toBe("upstream-turn-http-first");
      await wsTurns(server2, "a", [{ input: "ws-second", turnState: wsHandle }]);
      expect(forwardedTurnState(3)).toBe("upstream-turn-ws-first");
      await httpTurn(server2, "b", "cross-caller", httpHandle!, { expectedStatus: 409 });
      expect(sentTurns).toHaveLength(4);
      expect(forwardedTurnState(4)).toBeUndefined();
    } finally {
      await server2.stop(true);
    }
  });

  test.each(["unclean", "v1-rollback"] as const)("turn-state snapshot is discarded on %s without breaking v1 affinity schema", async scenario => {
    saveFixtureConfig("0.0.0.0");
    const server1 = startServer(0, { inspectNativeCodexOwnership });
    let handle: string | null = null;
    try {
      handle = await httpTurn(server1, "a", "crash-first");
      expect(handle).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
    } finally {
      await server1.stop(true);
    }

    const affinityDb = new Database(join(home, "codex-affinity.sqlite"));
    try {
      expect(affinityDb.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      expect(affinityDb.query("SELECT name FROM sqlite_master ORDER BY name").values().flat()).toEqual([
        "issuers", "meta", "sqlite_autoindex_issuers_1", "sqlite_autoindex_meta_1", "sqlite_autoindex_threads_1", "threads",
      ]);
      affinityDb.exec("BEGIN IMMEDIATE; UPDATE meta SET value=0 WHERE name='clean'; COMMIT");
      if (scenario === "v1-rollback") {
        affinityDb.exec("BEGIN IMMEDIATE; UPDATE meta SET value=1 WHERE name='clean'; COMMIT");
      }
    } finally {
      affinityDb.close();
    }

    resetTurnStateHandlesForTests();
    const server2 = startServer(0, { inspectNativeCodexOwnership });
    try {
      const turnStateDb = new Database(join(home, "codex-turn-state.sqlite"), { readonly: true });
      try {
        expect(turnStateDb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM turn_state_handles").get()?.n).toBe(0);
      } finally {
        turnStateDb.close();
      }
      await httpTurn(server2, "a", "after-crash", handle!, { expectedStatus: 409 });
      expect(sentTurns).toHaveLength(1);
      expect(forwardedTurnState(1)).toBeUndefined();
    } finally {
      await server2.stop(true);
    }
  });

  test("a native-issued handle reaches neither carrier on a keyed relay send", async () => {
    const config = loadConfig();
    const baseUrl = "https://relay.example.test/backend-api/codex";
    config.providers.relay = { adapter: "openai-responses", authMode: "key", baseUrl, apiKey: "fixture-relay-key", models: ["m"], liveModels: false };
    saveConfig(config);
    const originalFetch = globalThis.fetch;
    const sends: { stateHeader: string | null; stateInBody: boolean; session: string | null; thread: string | null }[] = [];
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input) !== `${baseUrl}/v1/responses`) return originalFetch(input, init);
      const request = new Request(input, init);
      const body: { client_metadata?: { [name: string]: string } } = await request.json();
      sends.push({ stateHeader: request.headers.get("x-codex-turn-state"), stateInBody: Object.hasOwn(body.client_metadata ?? {}, "x-codex-turn-state"),
        session: request.headers.get("session_id"), thread: request.headers.get("thread-id") });
      return Response.json({ id: "resp_relay", object: "response", model: "m", status: "completed", output: [] });
    }, { preconnect() {} });
    try {
      const server = startServer(0, { inspectNativeCodexOwnership });
      try {
        const handle = await httpTurn(server, "a", "native");
        expect(handle).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
        const response = await fetch(new URL("/v1/responses", server.url), { method: "POST",
          headers: { "content-type": "application/json", "x-opencodex-api-key": KEYS.a, "session-id": "session-a", "thread-id": "thread-a", "x-codex-turn-state": handle! },
          body: JSON.stringify({ model: "relay/m", input: "next", stream: false, client_metadata: { "x-codex-turn-state": handle } }),
        });
        expect(response.status, await response.text()).toBe(200);
        expect(sends).toEqual([{ stateHeader: null, stateInBody: false, session: "session-a", thread: "thread-a" }]);
      } finally { await server.stop(true); }
    } finally { globalThis.fetch = originalFetch; }
  });

  test.each(["no rewriter", "header-only rewriter"] as const)("WebSocket handle maps back to the upstream token with %s", async setup => {
    const server = startServer(0, { inspectNativeCodexOwnership });
    let rewroteDial = false;
    const unregister = setup === "header-only rewriter" ? registerUpstreamRewriter("fixture-header-only", target => {
      if (target.transport !== "websocket") return;
      target.headers.set("x-fixture-added", "present");
      rewroteDial = true;
    }) : undefined;
    try {
      const [first] = await wsTurns(server, "a", [{ input: "first" }]);
      expect(sentTurns).toHaveLength(1);
      expect(first).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      await wsTurns(server, "a", [{ input: "second", turnState: first }]);
      expect(sentTurns).toHaveLength(2);
      expect(rewroteDial).toBe(setup === "header-only rewriter");
      expect(forwardedTurnState(1) === "upstream-turn-first", "the next WebSocket frame must carry the first token").toBe(true);
    } finally {
      unregister?.();
      await server.stop(true);
    }
  });

  test.each(["separate keys", "same key id", "same key id in direct mode"])("two principals redeem only their own handles: %s", async setup => {
    // API keys admit as distinct callers only where admission is required, which a public bind makes it.
    saveFixtureConfig("0.0.0.0");
    const direct = setup === "same key id in direct mode";
    if (setup !== "separate keys") {
      const config = loadConfig();
      if (direct) config.providers.openai!.codexAccountMode = "direct";
      const current = config.apiKeys![0]!;
      config.apiKeys = [{ ...current, pendingRotation: { id: "fixture-pending", key: KEYS.b,
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() } }];
      saveConfig(config);
    }
    const server = startServer(0, { inspectNativeCodexOwnership });

    try {
      const [handleA, handleB] = await Promise.all([httpTurn(server, "a", "turn-a"), httpTurn(server, "b", "turn-b")]);
      expect(sentTurns).toHaveLength(2);
      expect(handleA).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      expect(handleB).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      expect(handleA).not.toBe(handleB);
      // Concurrently: each caller redeems its own handle, and caller b presents caller a's handle too.
      await Promise.all([
        httpTurn(server, "a", "next-a", handleA!),
        httpTurn(server, "b", "next-b", handleB!),
        httpTurn(server, "b", "foreign-handle", handleA!, { expectedStatus: direct ? 200 : 409 }),
      ]);
      expect(sentTurns).toHaveLength(direct ? 5 : 4);
      const byInput = new Map(sentTurns.map(({ frame }) => [turnInputText(frame), (frame.client_metadata as Record<string, unknown> | undefined)?.["x-codex-turn-state"]]));
      expect(byInput.get("next-a")).toBe("upstream-turn-turn-a");
      expect(byInput.get("next-b")).toBe("upstream-turn-turn-b");
      expect(byInput.has("foreign-handle")).toBe(direct);
      expect(byInput.get("foreign-handle")).toBeUndefined();
      expect(logs.lines("warn").filter(line => line === TURN_STATE_MISMATCH_NOTICE)).toHaveLength(direct ? 1 : 0);
    } finally {
      await server.stop(true);
    }
  });

  test("translated Claude WebSocket turns retain the handshake token per session, miss silently across accounts, and leave native turns untouched", async () => {
    expectedInfo = TRACKED_TURN_INFO;
    configureAdvisoryPool("websocket");
    installPoolUpstream();
    const server = startServer(0, { inspectNativeCodexOwnership });
    const claudePost = (text: string, sessionId = "claude-sess-1") => originalFetch(new URL("/v1/messages", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": KEYS.a,
        "x-opencodex-api-key": KEYS.a,
        "session-id": sessionId,
        "thread-id": sessionId,
      },
      body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 64, stream: true, messages: [{ role: "user", content: text }] }),
    });
    try {
      // Turn 1 over WS captures x-codex-turn-state from the 101 upgrade handshake when metadata frames carry none.
      nextUpgradeTurnState = "upgrade-turn-state-1";
      suppressMetadataTurnState = true;
      const first = await claudePost("claude-turn-1");
      expect(first.status).toBe(200);
      await first.text();
      expect(sentTurns[0]?.accountId).toBe("acct-a");
      expect(forwardedTurnState(0)).toBeUndefined();

      nextUpgradeTurnState = undefined;
      suppressMetadataTurnState = false;
      const otherSession = await claudePost("other-session", "claude-sess-2");
      expect(otherSession.status, await otherSession.text()).toBe(200);
      expect(sentTurns[1]?.accountId).toBe("acct-a");
      expect(forwardedTurnState(1)).toBeUndefined();

      // The intervening session must not overwrite the original session's token either.
      const second = await claudePost("claude-turn-2");
      expect(second.status).toBe(200);
      await second.text();
      expect(forwardedTurnState(2)).toBe("upgrade-turn-state-1");

      // WS 4xx error frames and failed streams never overwrite an existing healthy advisory token.
      nextWsMode = "error_frame";
      const errResp = await claudePost("claude-err-400");
      await errResp.text();
      nextWsMode = "response_failed";
      nextUpgradeTurnState = "poison-upgrade";
      suppressMetadataTurnState = true;
      const failedResp = await claudePost("claude-err-failed");
      await failedResp.text();
      nextWsMode = "normal";
      nextUpgradeTurnState = undefined;
      suppressMetadataTurnState = false;
      const recovered = await claudePost("claude-turn-3");
      expect(recovered.status).toBe(200);
      await recovered.text();
      expect(forwardedTurnState(5)).toBe("upstream-turn-claude-turn-2");

      // Native /v1/responses on the same session headers never borrows the translated advisory token.
      await httpTurn(server, "a", "native-no-echo", undefined, { threadId: "claude-sess-1" });
      expect(forwardedTurnState(6)).toBeUndefined();

      // Switching the outbound account on the same translated session misses silently without turn_state_binding_mismatch.
      const pauseResponse = await fetch(new URL("/api/codex-auth/accounts/pause", server.url), {
        method: "PUT",
        headers: managementHeaders({ "content-type": "application/json", origin: server.url.origin }),
        body: JSON.stringify({ id: "seat-a", paused: true }),
      });
      expect(pauseResponse.status, await pauseResponse.text()).toBe(200);
      const moved = await claudePost("claude-turn-moved");
      expect(moved.status).toBe(200);
      await moved.text();
      expect(sentTurns[7]?.accountId).toBe("acct-b");
      expect(forwardedTurnState(7)).toBeUndefined();
      expect(logs.lines("warn")).not.toContain(TURN_STATE_MISMATCH_NOTICE);
    } finally { await server.stop(true); }
  });

  test("translated Claude HTTP turns retain response headers before and after a clean restart, encrypted at rest", async () => {
    expectedInfo = TRACKED_TURN_INFO;
    const config = configureAdvisoryPool("http");
    const seenHeaders: Array<{ url: string; turnState: string | null }> = [];
    installPoolUpstream(request => {
      seenHeaders.push({ url: request.url, turnState: request.headers.get("x-codex-turn-state") });
      const sse = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_adv","object":"response","status":"in_progress","output":[]}}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_adv","object":"response","model":"gpt-5.5","status":"completed","output":[]}}\n\n',
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream", "x-codex-turn-state": `advisory-secret-${seenHeaders.length}` } });
    });
    const postHttp = async (server: { url: URL }, content: string) => {
      const res = await originalFetch(new URL("/v1/messages", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEYS.a, "x-opencodex-api-key": KEYS.a, "session-id": "claude-restart-1" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 64, stream: true, messages: [{ role: "user", content }] }),
      });
      expect(res.status).toBe(200);
      await res.text();
    };
    const server1 = startServer(0, { inspectNativeCodexOwnership });
    try {
      await postHttp(server1, "first");
      await postHttp(server1, "second");
    } finally {
      await server1.stop(true);
    }
    const turnStateDbPath = join(home, "codex-turn-state.sqlite");
    expect(existsSync(turnStateDbPath)).toBe(true);
    const rawBytes = Buffer.concat([
      readFileSync(turnStateDbPath),
      ...(existsSync(`${turnStateDbPath}-wal`) ? [readFileSync(`${turnStateDbPath}-wal`)] : []),
    ]);
    expect(rawBytes.includes(Buffer.from("advisory-secret-1"))).toBe(false);
    expect(rawBytes.includes(Buffer.from("advisory-secret-2"))).toBe(false);
    resetTurnStateHandlesForTests();
    const server2 = startServer(0, { inspectNativeCodexOwnership });
    try {
      await postHttp(server2, "third");
      // Internal decision calls never inherit a parent translated session's advisory key.
      let seenInsideDecision: string | undefined = "not-cleared";
      await withAdvisoryTurnStateKey("parent-advisory", async () => {
        const response = await handleResponses(new Request(new URL("/v1/responses", server2.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-5.5", input: "check" }),
        }), config, { model: "", provider: "" }, {
          inboundWire: "anthropic",
          internalDecisionCall: true,
          preParsedBody: { model: "gpt-5.5", input: "check" },
          onRequestBodyRead: () => { seenInsideDecision = currentAdvisoryTurnStateKey(); },
        });
        expect(response.status, await response.text()).toBe(200);
      });
      expect(seenInsideDecision).toBeUndefined();
    } finally {
      await server2.stop(true);
    }
    expect(seenHeaders).toEqual([
      { url: "https://chatgpt.com/backend-api/codex/responses", turnState: null },
      { url: "https://chatgpt.com/backend-api/codex/responses", turnState: "advisory-secret-1" },
      { url: "https://chatgpt.com/backend-api/codex/responses", turnState: "advisory-secret-2" },
      { url: "https://chatgpt.com/backend-api/codex/responses", turnState: null },
    ]);
  });
});
