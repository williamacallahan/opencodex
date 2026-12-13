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
import { clearThreadAccountMap } from "../../src/codex/routing/thread-affinity";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { handleResponses } from "../../src/server/responses/core";
import { currentAdvisoryTurnStateKey, resetTurnStateHandlesForTests, TURN_STATE_MISMATCH_NOTICE, withAdvisoryTurnStateKey } from "../../src/server/turn-state-handles";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";

const inspectNativeCodexOwnership = ownedServiceHomeInspection("turn-state handle e2e fixture");

/**
 * End to end: the proxy obtains a turn-state token from a (mock) ChatGPT Codex WebSocket upstream,
 * hands the client a handle, and maps the handle back when the same client sends it on its next
 * request, over HTTP and over WebSocket. Only the upstream socket is faked; the server, its
 * admission, routing and the client's own sockets are real.
 */

type Listener = (event: unknown) => void;
const sentFrames: Array<Record<string, unknown>> = [];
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
  constructor(_url: string, _options?: unknown) {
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
    sentFrames.push(frame);
    const id = `resp_${sentFrames.length}`;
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

const RealWebSocket = globalThis.WebSocket;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const savedEnv: Record<string, string | undefined> = {};
let home = "";

const KEYS = { a: "ocx_data_turn_state_caller_a", b: "ocx_data_turn_state_caller_b" } as const;
const logs = captureConsoleEachTest(["log", "info", "warn", "error"]);
// Operator log lines these tests provoke on purpose; any other line fails the test that printed it.
const EXPECTED_LOGS = [
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
  /^\[opencodex\] level=warn upstream failure request=ocx-[0-9a-f]+ /,
  /^\[local-control\] socket path is too long; /,
  /^\[upstream-retry\] transient \d+ \(chatgpt\.com\) — retrying \(\d+\/\d+\)$/,
  /^\[opencodex\] turn_state_binding_mismatch: a turn-state handle was not forwarded$/,
  // The fixture stores no Pool account, so a request can fall back to the caller's own credential and say so.
  /^\[codex\] Pool used caller-owned main credential: no selectable stored account\.$/,
  /^\[openai-provider-migration\] Preserved rollback snapshot at /,
  /^Codex affinity persistence unavailable; continuing in memory\.$/,
];
let checkDeferredPrefixes = false;
afterEach(() => {
  const info = logs.lines("info");
  // A tracked turn whose origin finishes first emits one later verdict for that same request.
  const deferredIds = checkDeferredPrefixes ? info.flatMap(line =>
    /^\[opencodex\] level=info event=prompt_cache\.outcome .* succeeded=true /.test(line)
      ? line.match(/ request_id=(ocx-[0-9a-f]{32})$/)?.slice(1) ?? [] : []) : [];
  expect(unexpectedLines(info, EXPECTED_LOGS).sort()).toEqual(deferredIds.sort().map(id => expect.stringMatching(
    new RegExp(`^\\[opencodex\\] level=info event=prompt_cache\\.prefix request_id=${id} (?:outbound_items=\\d+ )?outbound_prefix=(?:first|match|changed|shorter|truncated|uncomparable)$`),
  )));
  expect(unexpectedLines([...logs.lines("log"), ...logs.lines("warn"), ...logs.lines("error")], EXPECTED_LOGS)).toEqual([]);
});
const bearer = `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "turn-state-fixture", exp: Math.floor(Date.now() / 1000) + 3600 })}`;

beforeEach(() => {
  checkDeferredPrefixes = false;
  for (const key of [...PROXY_ENV_KEYS, "OPENCODEX_HOME"]) savedEnv[key] = process.env[key];
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "ocx-turn-state-e2e-"));
  process.env.OPENCODEX_HOME = home;
  sentFrames.length = 0;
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
      return String(args[0]).startsWith("wss://chatgpt.com/") ? new FakeCodexSocket(String(args[0]), args[1]) : Reflect.construct(target, args);
    },
  });
  saveFixtureConfig();
});

/** A loopback proxy admits every local caller as one session; a public bind admits each key as its own caller. */
function saveFixtureConfig(hostname?: string): void {
  saveConfig({
    port: 0, defaultProvider: "openai", websockets: true, ...(hostname ? { hostname } : {}),
    apiKeys: [
      { id: "caller-a", name: "caller a", key: KEYS.a, createdAt: "2026-11-03T00:00:00.000Z" },
      { id: "caller-b", name: "caller b", key: KEYS.b, createdAt: "2026-11-03T00:00:00.000Z" },
    ],
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
  } as unknown as OcxConfig);
}

afterEach(async () => {
  await settleBackgroundWork();
  clearCodexQuotaPrimeState();
  resetPoolQuotaAttemptsForTests();
  clearAccountQuota();
  globalThis.WebSocket = RealWebSocket;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  removeTreeWithRetry(home);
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

const forwardedTurnState = (index: number) => (sentFrames[index]?.client_metadata as Record<string, unknown> | undefined)?.["x-codex-turn-state"];

describe("a turn-state handle obtained from an upstream response is redeemed on the next request", () => {
  test("HTTP: the handle in the response header maps back to the upstream token", async () => {
    const server = startServer(0, { inspectNativeCodexOwnership });
    try {
      const handle = await httpTurn(server, "a", "first");
      // Non-vacuous: the upstream answered and the client received a handle, not the token.
      expect(sentFrames).toHaveLength(1);
      expect(handle).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      expect(handle).not.toContain("upstream-turn");
      await httpTurn(server, "a", "second", handle!);
      expect(sentFrames).toHaveLength(2);
      expect(forwardedTurnState(1)).toBe("upstream-turn-first");
    } finally { await server.stop(true); }
  });

  test.each([true, false])("reopening affinity keeps the serving identity and its handles (store available at startup: %s)", async durable => {
    checkDeferredPrefixes = true;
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
      expect(sentFrames).toHaveLength(4);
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
      expect(sentFrames).toHaveLength(1);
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

  test("WebSocket: the handle in the relayed metadata frame maps back to the upstream token", async () => {
    const server = startServer(0, { inspectNativeCodexOwnership });
    try {
      const [first] = await wsTurns(server, "a", [{ input: "first" }]);
      expect(sentFrames).toHaveLength(1);
      expect(first).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      await wsTurns(server, "a", [{ input: "second", turnState: first }]);
      expect(sentFrames).toHaveLength(2);
      expect(forwardedTurnState(1)).toBe("upstream-turn-first");
    } finally { await server.stop(true); }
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
      expect(sentFrames).toHaveLength(2);
      expect(handleA).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      expect(handleB).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      expect(handleA).not.toBe(handleB);
      // Concurrently: each caller redeems its own handle, and caller b presents caller a's handle too.
      await Promise.all([
        httpTurn(server, "a", "next-a", handleA!),
        httpTurn(server, "b", "next-b", handleB!),
        httpTurn(server, "b", "foreign-handle", handleA!, { expectedStatus: direct ? 200 : 409 }),
      ]);
      expect(sentFrames).toHaveLength(direct ? 5 : 4);
      const byInput = new Map(sentFrames.map(frame => [turnInputText(frame), (frame.client_metadata as Record<string, unknown> | undefined)?.["x-codex-turn-state"]]));
      expect(byInput.get("next-a")).toBe("upstream-turn-turn-a");
      expect(byInput.get("next-b")).toBe("upstream-turn-turn-b");
      expect(byInput.has("foreign-handle")).toBe(direct);
      expect(byInput.get("foreign-handle")).toBeUndefined();
      expect(logs.lines("warn").filter(line => line === TURN_STATE_MISMATCH_NOTICE)).toHaveLength(direct ? 1 : 0);
    } finally {
      await server.stop(true);
    }
  });

  test("translated Claude /v1/messages retains WS 101 and HTTP x-codex-turn-state per session, misses silently across accounts, and leaves native /v1/responses untouched", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const poolCfg = loadConfig();
    poolCfg.codexRoutingStrategy = "manual";
    poolCfg.activeCodexAccountId = "seat-a";
    poolCfg.codexAccounts = [
      { id: "seat-a", email: "a@example.com", logLabel: "pa11111", addedAt: "2026-11-01T00:00:00.000Z" },
      { id: "seat-b", email: "b@example.com", logLabel: "pb22222", addedAt: "2026-11-01T00:00:00.000Z" },
    ];
    poolCfg.claudeCode = { ...(poolCfg.claudeCode ?? {}), modelMap: { "claude-sonnet-4-6": "openai/gpt-5.5" } };
    poolCfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool", models: ["gpt-5.5"] };
    saveConfig(poolCfg);
    saveCodexAccountCredential("seat-a", {
      accessToken: fakeChatGptJwt({ chatgpt_account_id: "acct-a", exp }), refreshToken: "ra", expiresAt: exp * 1000, chatgptAccountId: "acct-a",
    });
    saveCodexAccountCredential("seat-b", {
      accessToken: fakeChatGptJwt({ chatgpt_account_id: "acct-b", exp }), refreshToken: "rb", expiresAt: exp * 1000, chatgptAccountId: "acct-b",
    });
    clearThreadAccountMap();
    const prevAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "turn-state-test-admin";
    const originalFetch = globalThis.fetch;
    // Keep startup pool quota priming from hitting live OpenAI/ChatGPT endpoints or spilling across sub-phases.
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.startsWith("http://")) return originalFetch(input, init);
      return new Response("unexpected external fetch in turn-state ws fixture", { status: 503 });
    }, { preconnect() {} });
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
      expect(forwardedTurnState(0)).toBeUndefined();

      // Turn 2 on the same session and account echoes the retained token; per-response metadata refreshes it.
      nextUpgradeTurnState = undefined;
      suppressMetadataTurnState = false;
      const second = await claudePost("claude-turn-2");
      expect(second.status).toBe(200);
      await second.text();
      expect(forwardedTurnState(1)).toBe("upgrade-turn-state-1");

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
      expect(forwardedTurnState(4)).toBe("upstream-turn-claude-turn-2");

      // Native /v1/responses on the same session headers never borrows the translated advisory token.
      await httpTurn(server, "a", "native-no-echo", undefined, { threadId: "claude-sess-1" });
      expect(forwardedTurnState(5)).toBeUndefined();

      // Switching the outbound account on the same translated session misses silently without turn_state_binding_mismatch.
      const pauseResponse = await fetch(new URL("/api/codex-auth/accounts/pause", server.url), {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: server.url.origin,
          authorization: "Bearer turn-state-test-admin",
        },
        body: JSON.stringify({ id: "seat-a", paused: true }),
      });
      expect(pauseResponse.status, await pauseResponse.text()).toBe(200);
      const moved = await claudePost("claude-turn-moved");
      expect(moved.status).toBe(200);
      await moved.text();
      expect(forwardedTurnState(6)).toBeUndefined();
      expect(logs.lines("warn")).not.toContain(TURN_STATE_MISMATCH_NOTICE);

      // Internal decision calls never inherit a parent translated session's advisory key.
      let seenInsideDecision: string | undefined = "not-cleared";
      await withAdvisoryTurnStateKey("parent-advisory", async () => {
        await handleResponses(new Request(new URL("/v1/responses", server.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-5.5", input: "check" }),
        }), poolCfg, { model: "", provider: "" }, {
          inboundWire: "anthropic",
          internalDecisionCall: true,
          preParsedBody: { model: "gpt-5.5", input: "check" },
          onRequestBodyRead: () => { seenInsideDecision = currentAdvisoryTurnStateKey(); },
        }).catch(() => undefined);
      });
      expect(seenInsideDecision).toBeUndefined();
    } finally {
      if (prevAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = prevAdminToken;
      clearThreadAccountMap();
      await server.stop(true);
      await settleBackgroundWork();
      clearCodexQuotaPrimeState();
      resetPoolQuotaAttemptsForTests();
      clearAccountQuota();
      globalThis.fetch = originalFetch;
    }

    // HTTP SSE transport fallback/response headers also retain and replay x-codex-turn-state.
    saveFixtureConfig();
    const httpCfg = loadConfig();
    httpCfg.websockets = false;
    httpCfg.codexRoutingStrategy = "manual";
    httpCfg.activeCodexAccountId = "seat-a";
    httpCfg.codexAccounts = [
      { id: "seat-a", email: "a@example.com", logLabel: "pa11111", addedAt: "2026-11-01T00:00:00.000Z" },
    ];
    httpCfg.claudeCode = { ...(httpCfg.claudeCode ?? {}), modelMap: { "claude-sonnet-4-6": "openai/gpt-5.5" } };
    httpCfg.providers.openai = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      codexAccountMode: "pool",
      models: ["gpt-5.5"],
      upstreamWebsocket: false,
    };
    saveConfig(httpCfg);
    globalThis.WebSocket = RealWebSocket;
    const seenHeaders: Array<{ url: string; turnState: string | null }> = [];
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.startsWith("http://")) return originalFetch(input, init);
      if (target !== "https://chatgpt.com/backend-api/codex/responses") {
        return new Response("unexpected external fetch in turn-state http fixture", { status: 503 });
      }
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seenHeaders.push({ url: target, turnState: headers.get("x-codex-turn-state") });
      const sse = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_http","object":"response","status":"in_progress","output":[]}}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_http","object":"response","model":"gpt-5.5","status":"completed","output":[]}}\n\n',
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream", "x-codex-turn-state": `http-ts-${seenHeaders.length}` } });
    }, { preconnect() {} });
    const httpServer = startServer(0, { inspectNativeCodexOwnership });
    try {
      const postHttp = (content: string) => originalFetch(new URL("/v1/messages", httpServer.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEYS.a, "x-opencodex-api-key": KEYS.a, "session-id": "claude-http-1" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 64, stream: true, messages: [{ role: "user", content }] }),
      });
      const r1 = await postHttp("first");
      expect(r1.status).toBe(200);
      await r1.text();
      const r2 = await postHttp("second");
      expect(r2.status).toBe(200);
      await r2.text();
      expect(seenHeaders).toEqual([
        { url: "https://chatgpt.com/backend-api/codex/responses", turnState: null },
        { url: "https://chatgpt.com/backend-api/codex/responses", turnState: "http-ts-1" },
      ]);
    } finally {
      clearThreadAccountMap();
      await httpServer.stop(true);
      await settleBackgroundWork();
      globalThis.fetch = originalFetch;
    }
  });

  test("clean restart preserves advisory turn-state tokens encrypted at rest", async () => {
    saveFixtureConfig();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const httpCfg = loadConfig();
    httpCfg.websockets = false;
    httpCfg.codexRoutingStrategy = "manual";
    httpCfg.activeCodexAccountId = "seat-a";
    httpCfg.codexAccounts = [
      { id: "seat-a", email: "a@example.com", logLabel: "pa11111", addedAt: "2026-11-01T00:00:00.000Z" },
    ];
    httpCfg.claudeCode = { ...(httpCfg.claudeCode ?? {}), modelMap: { "claude-sonnet-4-6": "openai/gpt-5.5" } };
    httpCfg.providers.openai = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      codexAccountMode: "pool",
      models: ["gpt-5.5"],
      upstreamWebsocket: false,
    };
    saveConfig(httpCfg);
    saveCodexAccountCredential("seat-a", {
      accessToken: fakeChatGptJwt({ chatgpt_account_id: "acct-a", exp }),
      refreshToken: "ra",
      expiresAt: exp * 1000,
      chatgptAccountId: "acct-a",
    });
    clearThreadAccountMap();
    globalThis.WebSocket = RealWebSocket;
    const originalFetch = globalThis.fetch;
    const seenHeaders: Array<{ url: string; turnState: string | null }> = [];
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.startsWith("http://")) return originalFetch(input, init);
      if (target !== "https://chatgpt.com/backend-api/codex/responses") {
        return new Response("unexpected external fetch in advisory restart fixture", { status: 503 });
      }
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seenHeaders.push({ url: target, turnState: headers.get("x-codex-turn-state") });
      const sse = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_adv","object":"response","status":"in_progress","output":[]}}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_adv","object":"response","model":"gpt-5.5","status":"completed","output":[]}}\n\n',
      ].join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream", "x-codex-turn-state": `advisory-secret-${seenHeaders.length}` } });
    }, { preconnect() {} });
    const postHttp = async (server: { url: URL }, content: string) => {
      const res = await originalFetch(new URL("/v1/messages", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEYS.a, "x-opencodex-api-key": KEYS.a, "session-id": "claude-restart-1" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 64, stream: true, messages: [{ role: "user", content }] }),
      });
      expect(res.status).toBe(200);
      await res.text();
    };
    try {
      const server1 = startServer(0, { inspectNativeCodexOwnership });
      try {
        await postHttp(server1, "first");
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
      resetTurnStateHandlesForTests();
      const server2 = startServer(0, { inspectNativeCodexOwnership });
      try {
        await postHttp(server2, "second");
      } finally {
        await server2.stop(true);
      }
      expect(seenHeaders).toEqual([
        { url: "https://chatgpt.com/backend-api/codex/responses", turnState: null },
        { url: "https://chatgpt.com/backend-api/codex/responses", turnState: "advisory-secret-1" },
      ]);
    } finally {
      clearThreadAccountMap();
      await settleBackgroundWork();
      clearCodexQuotaPrimeState();
      resetPoolQuotaAttemptsForTests();
      clearAccountQuota();
      globalThis.fetch = originalFetch;
    }
  });
});
