import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { isUnavailableTurnOwner } from "../../src/codex/account-cooldown-response";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { clearThreadAccountMap } from "../../src/codex/routing/thread-affinity";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget } from "../../src/combos";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import { clearResponseStateForTests, flushResponseState, responseStatePersistPendingForTests } from "../../src/responses/state";
import { resetSharedPoolBackpressureForTests } from "../../src/routing/probe-lease";
import { startServer } from "../../src/server";
import { handleResponses } from "../../src/server/responses";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { resetTurnStateHandlesForTests } from "../../src/server/turn-state-handles";
import type { OcxConfig } from "../../src/types";
import { agentMessage, codexHeaders, fakeChatGptJwt, FERNET_TASK, originalFetch, ROUTING_ENVELOPE } from "../helpers/agent-task-recovery";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const logs = captureConsoleEachTest(["log", "info", "warn", "error"]);
const EXPECTED_LOGS = [
  /^\[opencodex\] /,
  /^\[combo\] /,
  /^\[local-control\] socket path is too long; /,
  /^Codex affinity persistence unavailable; continuing in memory\.$/,
];

type Handler = (url: string, body: Record<string, unknown>, headers: Headers) => Response | Promise<Response>;
type WsListener = (event: unknown) => void;
type WsSendHandler = (frame: Record<string, unknown>, emit: (payload: unknown) => void) => void;

const inspectNativeCodexOwnership = ownedServiceHomeInspection("luna-409-abort-replay fixture");
const RealWebSocket = globalThis.WebSocket;
const SEAT_A = "luna-replay-seat-a";
let now = 1_770_000_000_000;
let home = "";
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let release: (() => void) | undefined;
let native: Handler = (_url, body) => sseResponse(String(body.model), [{ type: "message", id: "msg_default", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }]);
let relay: Handler = (_url, body) => sseResponse(String(body.model), [{ type: "message", id: "msg_relay", role: "assistant", status: "completed", content: [{ type: "output_text", text: "relay", annotations: [] }] }]);
let calls: Array<{ target: string; body: Record<string, unknown>; headers: Headers }> = [];
let wsTurnState = "upstream-ws-turn-1";
let wsFrames: Array<Record<string, unknown>> = [];
let wsSendHandler: WsSendHandler = () => {};

class FakeCodexSocket {
  readyState = 0;
  private readonly listeners = new Map<string, WsListener[]>();
  constructor(_url: string, _options?: unknown) {
    const token = wsTurnState;
    queueMicrotask(() => {
      this.emit("handshake", { data: { statusCode: 101, rawHeaders: ["x-codex-turn-state", token] } });
      this.readyState = 1;
      this.emit("open", {});
    });
  }
  addEventListener(type: string, listener: WsListener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: WsListener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(value => value !== listener));
  }
  private emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: string) {
    const frame = JSON.parse(data) as Record<string, unknown>;
    wsFrames.push(frame);
    const token = wsTurnState;
    queueMicrotask(() => {
      const emit = (payload: unknown) => {
        const lane = frame.stream_id;
        this.emit("message", {
          data: JSON.stringify(
            lane !== undefined && payload && typeof payload === "object"
              ? { stream_id: lane, ...payload as Record<string, unknown> }
              : payload,
          ),
        });
      };
      emit({ type: "codex.response.metadata", headers: { "x-codex-turn-state": token } });
      wsSendHandler(frame, emit);
    });
  }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
  ref() {}
  unref() {}
}

function sseResponse(
  model: string,
  output: Array<Record<string, unknown>>,
  options?: { status?: "completed" | "incomplete" },
): Response {
  const status = options?.status ?? "completed";
  const resp = { id: `resp_${model}_${calls.length}`, object: "response", status, model, output };
  const events = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: resp.id, object: "response", status: "in_progress", model } })}\n\n`,
    ...output.map((item, output_index) =>
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index, item })}\n\n`),
    `event: response.${status}\ndata: ${JSON.stringify({ type: `response.${status}`, response: resp })}\n\n`,
  ].join("");
  return new Response(events, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function makeConfig(
  targets: NonNullable<NonNullable<OcxConfig["combos"]>["luna"]>["targets"] = [
    { provider: "relay", model: "gpt-6-luna" },
    { provider: "openai", model: "gpt-6-luna" },
  ],
  options: { upstreamWebsocket?: boolean } = {},
): OcxConfig {
  const upstreamWebsocket = options.upstreamWebsocket ?? false;
  return {
    port: 0,
    defaultProvider: "openai",
    ...(upstreamWebsocket ? { websockets: true } : {}),
    codexAccounts: [
      { id: SEAT_A, email: `${SEAT_A}@example.test`, isMain: false, plan: "pro" },
    ],
    providers: {
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        upstreamWebsocket,
        models: ["gpt-6-luna"],
      },
      relay: {
        adapter: "openai-responses",
        authMode: "key",
        apiKey: "relay-key",
        baseUrl: "https://relay.example.test/backend-api/codex",
        upstreamWebsocket: false,
        models: ["gpt-6-luna"],
      },
    },
    combos: {
      luna: {
        strategy: "failover",
        waitForCooldownMs: 0,
        targets,
      },
    },
  };
}

function seedSeat(): void {
  clearAccountNeedsReauth(SEAT_A);
  saveCodexAccountCredential(SEAT_A, {
    accessToken: fakeChatGptJwt(SEAT_A),
    refreshToken: `fixture-refresh-${SEAT_A}`,
    chatgptAccountId: SEAT_A,
    expiresAt: now + 86_400_000,
  });
  updateAccountQuota(SEAT_A, 15, now + 86_400_000);
}

async function postResponses(
  cfg: OcxConfig,
  raw: Record<string, unknown>,
  extraHeaders: HeadersInit = {},
  abortSignal?: AbortSignal,
): Promise<Response> {
  const headers = new Headers(extraHeaders);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return handleResponses(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "combo/luna", store: false, ...raw }),
    }),
    cfg,
    { model: "", provider: "" },
    { admission: { kind: "loopback", source: "loopback" }, abortSignal },
  );
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-luna-409-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "codex");
  release = acquireOwnedSpendHome();
  now = 1_770_000_000_000;
  calls = [];
  wsFrames = [];
  wsTurnState = "upstream-ws-turn-1";
  wsSendHandler = () => {};
  native = (_url, body) => sseResponse(String(body.model), [{ type: "message", id: "msg_native", role: "assistant", status: "completed", content: [{ type: "output_text", text: "native ok", annotations: [] }] }]);
  relay = (_url, body) => sseResponse(String(body.model), [{ type: "message", id: "msg_relay", role: "assistant", status: "completed", content: [{ type: "output_text", text: "relay ok", annotations: [] }] }]);
  clearComboSelectionState();
  clearComboRecallForTests();
  clearComboTargetCooldowns();
  clearKeyCooldowns();
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearPoolRotationState();
  resetQuotaQueryBackoffForTests();
  resetSharedPoolBackpressureForTests();
  clearResponseStateForTests();
  clearReasoningReplayCacheForTests();
  resetTurnStateHandlesForTests();
  spyOn(Date, "now").mockImplementation(() => now);
  globalThis.WebSocket = new Proxy(RealWebSocket, {
    construct(target, args) {
      return String(args[0]).startsWith("wss://chatgpt.com/")
        ? new FakeCodexSocket(String(args[0]), args[1])
        : Reflect.construct(target, args);
    },
  });
  spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (url.startsWith("https://chatgpt.com/backend-api/codex/responses")) {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push({ target: "openai", body, headers });
      return native(url, body, headers);
    }
    if (url.startsWith("https://relay.example.test/backend-api/codex/")) {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push({ target: "relay", body, headers });
      return relay(url, body, headers);
    }
    return originalFetch(input, init);
  }) as typeof fetch);
  seedSeat();
});

afterEach(async () => {
  mock.restore();
  globalThis.WebSocket = RealWebSocket;
  try { runOptionalShutdownHooks(); } catch {}
  await settleBackgroundWork();
  resetSharedPoolBackpressureForTests();
  release?.();
  release = undefined;
  let responseStatePending = true;
  try {
    await flushResponseState();
    responseStatePending = responseStatePersistPendingForTests();
  } finally {
    clearResponseStateForTests();
    clearReasoningReplayCacheForTests();
    resetTurnStateHandlesForTests();
    clearAccountQuota();
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearPoolRotationState();
    resetQuotaQueryBackoffForTests();
    clearComboSelectionState();
    clearComboRecallForTests();
    clearComboTargetCooldowns();
    clearKeyCooldowns();
    await flushConfigDirHardeningForTests();
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    removeTreeWithRetry(home);
  }
  expect(unexpectedLines(
    [...logs.lines("log"), ...logs.lines("info"), ...logs.lines("warn"), ...logs.lines("error")],
    EXPECTED_LOGS,
  )).toEqual([]);
  expect(responseStatePending).toBe(false);
});

describe("combo/luna subagent Fernet spawn and aborted/incomplete reasoning replay", () => {
  test("admits subagent Fernet spawn without agentTaskRecovery when canonical OpenAI target can decrypt", async () => {
    const cfg = makeConfig();
    expect(cfg.agentTaskRecovery).toBeUndefined();

    const input = agentMessage([
      { type: "input_text", text: ROUTING_ENVELOPE },
      { type: "encrypted_content", encrypted_content: FERNET_TASK },
    ]);
    const headers = codexHeaders("acct-caller");
    headers.set("thread-id", "subagent-fernet-spawn");

    const res = await postResponses(cfg, { input, stream: false }, headers);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(calls.map(c => c.target)).toEqual(["openai"]);
    expect(JSON.stringify(calls[0]!.body)).toContain(FERNET_TASK);
  });

  test("still blocks Fernet spawn when canonical OpenAI target is disabled", async () => {
    const disabledCfg = makeConfig();
    disabledCfg.providers.openai!.disabled = true;
    const input = agentMessage([
      { type: "input_text", text: ROUTING_ENVELOPE },
      { type: "encrypted_content", encrypted_content: FERNET_TASK },
    ]);
    const resDisabled = await postResponses(disabledCfg, { input, stream: false }, codexHeaders("acct-caller"));
    expect(resDisabled.status).toBe(409);
    expect(resDisabled.headers.get("x-should-retry")).toBe("false");
    expect(calls).toEqual([]);

    // Combo without any canonical OpenAI target cannot decode FERNET_TASK and must not forward it to relay.
    const relayOnlyCfg = makeConfig([{ provider: "relay", model: "gpt-6-luna" }]);
    const resRelayOnly = await postResponses(relayOnlyCfg, { input, stream: false }, codexHeaders("acct-caller"));
    expect([400, 409]).toContain(resRelayOnly.status);
    expect(calls).toEqual([]);

    // Canonical OpenAI target in active cooldown with fallback disallowed must refuse rather than leaking to relay.
    const cooldownCfg = makeConfig([
      { provider: "openai", model: "gpt-6-luna" },
      { provider: "relay", model: "gpt-6-luna" },
    ]);
    cooldownCfg.fallback = { provider: false };
    native = () => new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "rate limited" } }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "60" },
    });
    const resSeed = await postResponses(cooldownCfg, { input: [{ role: "user", content: "seed cooldown" }], stream: false }, codexHeaders("acct-caller"));
    expect(resSeed.status).toBe(429);
    const callsAfterSeed = calls.length;
    const resCooldown = await postResponses(cooldownCfg, { input, stream: false }, codexHeaders("acct-caller"));
    expect([400, 409, 429, 503]).toContain(resCooldown.status);
    expect(calls.slice(callsAfterSeed)).toEqual([]);
  });

  async function seedMeteredTurnState(): Promise<Headers> {
    const headers = codexHeaders("acct-caller");
    wsSendHandler = (frame, emit) => {
      const message = { type: "message", id: "msg_seed", role: "assistant", status: "completed", content: [{ type: "output_text", text: "seeded", annotations: [] }] };
      emit({ type: "response.created", response: { id: "resp_seed", object: "response", status: "in_progress", model: frame.model } });
      emit({ type: "response.output_item.done", output_index: 0, item: message });
      emit({ type: "response.completed", response: { id: "resp_seed", object: "response", status: "completed", model: frame.model, output: [message] } });
    };
    const seed = await postResponses(makeConfig([{ provider: "openai", model: "gpt-6-luna" }], { upstreamWebsocket: true }), {
      input: [{ role: "user", content: "seed turn state" }], stream: true,
    }, headers);
    expect(seed.status).toBe(200);
    const turnState = seed.headers.get("x-codex-turn-state");
    await seed.text();
    expect(turnState).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
    headers.set("x-codex-turn-state", turnState!);
    calls = [];
    return headers;
  }

  test("requires consent for a metered Fernet target with usable turn state", async () => {
    const headers = await seedMeteredTurnState();
    const cfg = makeConfig([
      { provider: "relay", model: "gpt-6-luna" },
      { provider: "openai", model: "gpt-6-luna", metered: true },
    ]);
    const input = agentMessage([
      { type: "input_text", text: ROUTING_ENVELOPE },
      { type: "encrypted_content", encrypted_content: FERNET_TASK },
    ]);
    const refused = await postResponses(cfg, { input, stream: false }, headers);
    expect(refused.status).toBe(409);
    expect(isUnavailableTurnOwner(refused)).toBe(true);
    const refusedText = await refused.text();
    expect(refusedText).toContain("needs allowMeteredTargets consent");
    expect(refusedText).not.toContain("usable turn state");
    expect(calls).toEqual([]);

    cfg.combos!.luna!.allowMeteredTargets = true;
    const allowed = await postResponses(cfg, { input, stream: false }, headers);
    expect(allowed.status, await allowed.clone().text()).toBe(200);
    expect(calls.map(call => call.target)).toEqual(["openai"]);
    expect(JSON.stringify(calls[0]!.body)).toContain(FERNET_TASK);
  });

  test("a metered target in cooldown keeps the turn-owner message instead of the consent message", async () => {
    const headers = await seedMeteredTurnState();
    const cfg = makeConfig([
      { provider: "relay", model: "gpt-6-luna" },
      { provider: "openai", model: "gpt-6-luna", metered: true },
    ]);
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { cooldownMs: 60_000 });
    const input = agentMessage([
      { type: "input_text", text: ROUTING_ENVELOPE },
      { type: "encrypted_content", encrypted_content: FERNET_TASK },
    ]);
    const refused = await postResponses(cfg, { input, stream: false }, headers);
    const text = await refused.text();
    expect(text).not.toContain("allowMeteredTargets");
    expect(calls).toEqual([]);
  });

  test("still blocks Fernet spawn when an earlier foreign encrypted reasoning item lacks a summary", async () => {
    const cfg = makeConfig();
    const input = [
      { type: "reasoning", id: "rs_foreign_no_summary", encrypted_content: "foreign-cipher-blob", summary: [] },
      ...agentMessage([
        { type: "input_text", text: ROUTING_ENVELOPE },
        { type: "encrypted_content", encrypted_content: FERNET_TASK },
      ]),
    ];
    const headers = codexHeaders("acct-caller");
    headers.set("thread-id", "subagent-mixed-foreign");

    const res = await postResponses(cfg, { input, stream: false }, headers);
    expect(res.status).toBe(409);
    expect(calls).toEqual([]);
  });

  test("records reasoning provenance on response.output_item.done before a 499 client abort with turn-state handle", async () => {
    const cfg = makeConfig([{ provider: "openai", model: "gpt-6-luna" }], { upstreamWebsocket: true });
    saveConfig(cfg);
    const server = startServer(0, { inspectNativeCodexOwnership });
    const reasoningItem = {
      type: "reasoning",
      id: "rs_aborted_turn1",
      encrypted_content: "opaque-turn1-cipher",
      summary: [],
    };

    wsSendHandler = (frame, emit) => {
      if (wsFrames.length === 1) {
        emit({ type: "response.created", response: { id: "resp_ws_1", object: "response", status: "in_progress", model: frame.model } });
        emit({ type: "response.output_item.done", output_index: 0, item: reasoningItem });
        // Keep Turn 1 open without response.completed so client abort produces 499 mid-stream.
        return;
      }
      const msg = { type: "message", id: "msg_ws_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "continued ok", annotations: [] }] };
      emit({ type: "response.created", response: { id: "resp_ws_2", object: "response", status: "in_progress", model: frame.model } });
      emit({ type: "response.output_item.done", output_index: 0, item: msg });
      emit({ type: "response.completed", response: { id: "resp_ws_2", object: "response", status: "completed", model: frame.model, output: [msg] } });
    };

    try {
      const abortController = new AbortController();
      const res1 = await originalFetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "thread-id": "abort-ws-replay-thread" },
        body: JSON.stringify({ model: "combo/luna", store: false, input: [{ role: "user", content: "start turn 1" }], stream: true }),
        signal: abortController.signal,
      });
      expect(res1.status).toBe(200);
      expect(wsFrames.length).toBeGreaterThanOrEqual(1);
      const clientTurnState = res1.headers.get("x-codex-turn-state");
      expect(clientTurnState).toMatch(/^ocx-ts-[0-9a-f]{32}$/);
      const reader = res1.body!.getReader();
      const decoder = new TextDecoder();
      let seen = "";
      while (!seen.includes("rs_aborted_turn1")) {
        const { done, value } = await reader.read();
        if (done) break;
        seen += decoder.decode(value, { stream: true });
      }
      expect(seen).toContain("rs_aborted_turn1");
      abortController.abort();
      await reader.cancel().catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 25));

      const res2 = await originalFetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "thread-id": "abort-ws-replay-thread", "x-codex-turn-state": clientTurnState! },
        body: JSON.stringify({ model: "combo/luna", store: false, input: [reasoningItem, { role: "user", content: "continue" }], stream: true }),
      });
      const text2 = await res2.text();
      expect(res2.status, text2).toBe(200);
      expect(text2).toContain("response.completed");
      expect(wsFrames).toHaveLength(2);
      expect(wsFrames[1]!.input).toContainEqual(reasoningItem);

      // A forged/foreign reasoning item with the same handleOwner still fails closed with 409.
      const forgedRes = await originalFetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "thread-id": "abort-ws-replay-thread", "x-codex-turn-state": clientTurnState! },
        body: JSON.stringify({
          model: "combo/luna",
          store: false,
          input: [{ type: "reasoning", id: "rs_forged", encrypted_content: "forged-blob", summary: [] }, { role: "user", content: "continue" }],
          stream: true,
        }),
      });
      expect(forgedRes.status).toBe(409);
      expect(wsFrames).toHaveLength(2);
    } finally {
      await server.stop(true);
    }
  });

  test("records reasoning provenance across HTTP tee 499 abort and response.incomplete SSE/JSON", async () => {
    const cfg = makeConfig([{ provider: "openai", model: "gpt-6-luna" }], { upstreamWebsocket: false });
    const encoder = new TextEncoder();
    const nonRebuildableTools = [{ type: "web_search" }];
    const abortItem = {
      type: "reasoning",
      id: "rs_http_abort",
      encrypted_content: "opaque-http-abort",
      summary: [],
    };
    let releaseAbortStream: (() => void) | undefined;
    native = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_http_1", object: "response", status: "in_progress", model: "gpt-6-luna" } })}\n\n`
          + `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: abortItem })}\n\n`,
        ));
        releaseAbortStream = () => { try { controller.close(); } catch {} };
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });

    const abortController = new AbortController();
    const resAbort1 = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [{ role: "user", content: "http turn 1" }],
      stream: true,
    }, { "thread-id": "abort-http-replay-thread" }, abortController.signal);
    expect(resAbort1.status).toBe(200);
    const reader = resAbort1.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("rs_http_abort")) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    abortController.abort();
    releaseAbortStream?.();
    await reader.cancel().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 25));

    native = (_url, body) => sseResponse(String(body.model), [{ type: "message", id: "msg_http_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "http continued", annotations: [] }] }]);
    const resAbort2 = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [abortItem, { role: "user", content: "continue" }],
      stream: true,
    }, { "thread-id": "abort-http-replay-thread" });
    expect(resAbort2.status, await resAbort2.clone().text()).toBe(200);
    expect(calls.filter(c => c.target === "openai").at(-1)!.body.input).toContainEqual(
      expect.objectContaining({ type: "reasoning", encrypted_content: abortItem.encrypted_content }),
    );

    // Unknown/forged reasoning item on the same lane must be stripped or rejected, never forwarded upstream.
    const forgedAbort = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [{ type: "reasoning", id: "rs_forged_http", encrypted_content: "forged-http", summary: [] }, { role: "user", content: "forged" }],
      stream: true,
    }, { "thread-id": "abort-http-replay-thread" });
    if (forgedAbort.status === 200) {
      expect(JSON.stringify(calls.at(-1)!.body)).not.toContain("forged-http");
    } else {
      expect(forgedAbort.status).toBe(409);
    }

    // response.incomplete on HTTP SSE
    const sseIncItem = {
      type: "reasoning",
      id: "rs_incomplete_sse",
      encrypted_content: "opaque-incomplete-sse",
      summary: [],
    };
    const sseMsg = { type: "message", id: "msg_inc_partial", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "partial", annotations: [] }] };
    native = (_url, body) => sseResponse(String(body.model), [sseIncItem, sseMsg], { status: "incomplete" });
    const sseTurn1 = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [{ role: "user", content: "turn 1" }],
      stream: true,
    }, { "thread-id": "incomplete-sse-thread" });
    expect(sseTurn1.status).toBe(200);
    expect(await sseTurn1.text()).toContain("response.incomplete");

    native = (_url, body) => sseResponse(String(body.model), [{ type: "message", id: "msg_inc2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }]);
    const sseTurn2 = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [sseIncItem, { role: "user", content: "turn 2" }],
      stream: true,
    }, { "thread-id": "incomplete-sse-thread" });
    expect(sseTurn2.status, await sseTurn2.clone().text()).toBe(200);
    expect(calls.filter(c => c.target === "openai").at(-1)!.body.input).toContainEqual(
      expect.objectContaining({ type: "reasoning", encrypted_content: sseIncItem.encrypted_content }),
    );

    const forgedSse = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [{ type: "reasoning", id: "rs_forged_sse", encrypted_content: "forged-sse", summary: [] }, { role: "user", content: "forged" }],
      stream: true,
    }, { "thread-id": "incomplete-sse-thread" });
    if (forgedSse.status === 200) {
      expect(JSON.stringify(calls.at(-1)!.body)).not.toContain("forged-sse");
    } else {
      expect(forgedSse.status).toBe(409);
    }

    // response.incomplete on buffered JSON
    const jsonIncItem = {
      type: "reasoning",
      id: "rs_incomplete_json",
      encrypted_content: "opaque-incomplete-json",
      summary: [],
    };
    const jsonMsg = { type: "message", id: "msg_inc_json_partial", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "partial", annotations: [] }] };
    native = (_url, body) => sseResponse(String(body.model), [jsonIncItem, jsonMsg], { status: "incomplete" });
    const jsonTurn1 = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [{ role: "user", content: "json turn 1" }],
      stream: false,
    }, { "thread-id": "incomplete-json-thread" });
    expect(jsonTurn1.status).toBe(200);
    expect(await jsonTurn1.text()).toContain("incomplete");

    native = (_url, body) => sseResponse(String(body.model), [{ type: "message", id: "msg_inc_json2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }]);
    const jsonTurn2 = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [jsonIncItem, { role: "user", content: "json turn 2" }],
      stream: false,
    }, { "thread-id": "incomplete-json-thread" });
    expect(jsonTurn2.status, await jsonTurn2.clone().text()).toBe(200);
    expect(calls.filter(c => c.target === "openai").at(-1)!.body.input).toContainEqual(
      expect.objectContaining({ type: "reasoning", encrypted_content: jsonIncItem.encrypted_content }),
    );

    const forgedJson = await postResponses(cfg, {
      tools: nonRebuildableTools,
      input: [{ type: "reasoning", id: "rs_forged_json", encrypted_content: "forged-json", summary: [] }, { role: "user", content: "forged" }],
      stream: false,
    }, { "thread-id": "incomplete-json-thread" });
    if (forgedJson.status === 200) {
      expect(JSON.stringify(calls.at(-1)!.body)).not.toContain("forged-json");
    } else {
      expect(forgedJson.status).toBe(409);
    }
  });

  test("records reasoning provenance on nativeControl WS steering stream before abort", async () => {
    const cfg: OcxConfig = {
      ...makeConfig([{ provider: "openai", model: "gpt-6-luna" }], { upstreamWebsocket: true }),
      codexNativeSteering: true,
    };
    cfg.providers.openai!.codexAccountMode = "direct";
    saveConfig(cfg);
    const server = startServer(0, { inspectNativeCodexOwnership });
    const nativeCtrlItem = {
      type: "reasoning",
      id: "rs_native_ctrl_abort",
      encrypted_content: "opaque-native-ctrl-abort",
      summary: [],
    };
    wsSendHandler = (frame, emit) => {
      if (wsFrames.length === 1) {
        emit({ type: "response.created", response: { id: "resp_ctrl_1", object: "response", status: "in_progress", model: frame.model } });
        emit({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: nativeCtrlItem.id } });
        emit({ type: "response.output_item.done", output_index: 0, item: nativeCtrlItem });
        return;
      }
      const msg = { type: "message", id: "msg_ctrl_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ctrl ok", annotations: [] }] };
      emit({ type: "response.created", response: { id: "resp_ctrl_2", object: "response", status: "in_progress", model: frame.model } });
      emit({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: msg.id } });
      emit({ type: "response.output_item.done", output_index: 0, item: msg });
      emit({ type: "response.completed", response: { id: "resp_ctrl_2", object: "response", status: "completed", model: frame.model, output: [msg] } });
    };
    try {
      const wsClient = new RealWebSocket(`ws://127.0.0.1:${server.port}/v1/responses`, {
        headers: { "thread-id": "native-ctrl-thread", session_id: "native-ctrl-thread", authorization: `Bearer ${fakeChatGptJwt(SEAT_A)}` },
      } as unknown as string[]);
      const seenFrames: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`nativeControl WS timeout (seen=${JSON.stringify(seenFrames)}, wsFrames=${wsFrames.length})`)), 2000);
        wsClient.addEventListener("open", () => {
          wsClient.send(JSON.stringify({ type: "response.create", model: "gpt-6-luna", store: false, input: [{ role: "user", content: "start ctrl" }], stream: true }));
        });
        wsClient.addEventListener("message", event => {
          const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
          seenFrames.push(parsed);
          if (parsed.type === "error") {
            clearTimeout(timer);
            reject(new Error(`nativeControl WS error frame: ${JSON.stringify(parsed)}`));
            return;
          }
          if (parsed.type === "response.output_item.done") {
            clearTimeout(timer);
            resolve();
          }
        });
        wsClient.addEventListener("close", ev => {
          clearTimeout(timer);
          reject(new Error(`nativeControl WS closed code=${ev.code} reason=${ev.reason} seen=${JSON.stringify(seenFrames)}`));
        });
        wsClient.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("nativeControl WS error"));
        });
      });
      wsClient.close();
      await new Promise(resolve => setTimeout(resolve, 25));

      const res2 = await originalFetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "thread-id": "native-ctrl-thread", session_id: "native-ctrl-thread", authorization: `Bearer ${fakeChatGptJwt(SEAT_A)}` },
        body: JSON.stringify({ model: "gpt-6-luna", store: false, tools: [{ type: "web_search" }], input: [nativeCtrlItem, { role: "user", content: "continue" }], stream: true }),
      });
      const text2 = await res2.text();
      expect(res2.status, text2).toBe(200);
      expect(wsFrames.at(-1)!.input).toContainEqual(
        expect.objectContaining({ type: "reasoning", encrypted_content: nativeCtrlItem.encrypted_content }),
      );
    } finally {
      await server.stop(true);
    }
  });
});
