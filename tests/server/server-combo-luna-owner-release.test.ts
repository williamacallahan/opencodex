import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget, getCombo, pickComboTargetWithWait } from "../../src/combos";
import { routeConcreteModel } from "../../src/router";
import { portLunaConversationTarget } from "../../src/server/responses/combo-luna-legs";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, setAccountQuotaFromParsed, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { issueTurnStateHandle, noteTurnStateCaller, resetTurnStateHandlesForTests, runTurnStateCallerScope, TURN_STATE_HEADER, turnStateBinding } from "../../src/server/turn-state-handles";
import { encodeCompactionSummary } from "../../src/responses/compaction";
import { handleResponses } from "../../src/server/responses";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { CODEX_RESPONSES_HTTP_URL } from "../../src/server/responses/codex-ws-request";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { createTempHome } from "../helpers/temp-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const clientFetch = globalThis.fetch;
const model = "gpt-6-luna", seat = "owner-release-seat";
const native = { provider: "openai", model }, relay = { provider: "relay", model };
const relayUrl = "https://relay.example.test/backend-api/codex";
const config: OcxConfig = {
  port: 0, defaultProvider: "openai", codexMainAccountHardLock: false, accountPoolStrategy: "quota", autoSwitchThreshold: 0,
  activeCodexAccountId: seat, codexAccounts: [{ id: seat, email: "owner@example.test", isMain: false, plan: "pro" }],
  providers: {
    openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool", upstreamWebsocket: false },
    relay: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-relay", baseUrl: relayUrl, upstreamWebsocket: false },
  },
  combos: { luna: { strategy: "failover", waitForCooldownMs: 0, targets: [native, relay] } },
};
const question = { role: "user", content: "Run both lookups" };
const reasoning = (issuer: string) => ({ type: "reasoning", id: `rs_${issuer}`, encrypted_content: `${issuer}-cipher`, summary: [] });
const call = (issuer: string) => ({ type: "function_call", call_id: `call_${issuer}`, name: "lookup", arguments: "{}" });
const output = (issuer: string) => ({ type: "function_call_output", call_id: `call_${issuer}`, output: `found ${issuer}` });
const nativeHistory = [question, reasoning("native"), call("native"), output("native")];
// Omitting `store` leaves a summary-less reasoning transcript bound to its owner; `store: false` makes it portable.
const ownerBound = { store: undefined };

function completed(issuer: string, items: unknown[]) {
  const frames = items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item }));
  const terminal = { type: "response.completed", response: { id: `resp_${issuer}`, object: "response", model, status: "completed", output: items } };
  return new Response([...frames, terminal].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
let nativeReply: () => Response;
let nativeRequest: Request | undefined;
let nativeBody: { input: { type?: string; call_id?: string }[]; client_metadata?: Record<string, string> } | undefined;
let relayReply: () => Response;
let relayInput: { type?: string; call_id?: string }[];
let cleanup: () => void;
function reset() {
  clearComboRecallForTests(); clearComboSelectionState(); clearComboTargetCooldowns();
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap();
}
beforeEach(() => {
  const home = createTempHome(), release = acquireOwnedSpendHome(); reset();
  const expiry = Date.now() + 86_400_000;
  saveCodexAccountCredential(seat, { accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-owner", expiresAt: expiry });
  updateAccountQuota(seat, 100, expiry);
  setAccountQuotaFromParsed(seat, { customWindows: [{ label: "Luna Reserve", percent: 25, resetAt: expiry, observedAt: Date.now() }] });
  nativeReply = () => completed("native", [reasoning("native"), call("native")]);
  relayReply = () => completed("relay", [reasoning("relay"), call("relay")]);
  relayInput = [];
  nativeRequest = undefined; nativeBody = undefined;
  const upstream = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === CODEX_RESPONSES_HTTP_URL) {
      nativeRequest = request;
      nativeBody = await request.clone().json();
      return nativeReply();
    }
    if (request.url !== `${relayUrl}/v1/responses`) throw new Error(`unexpected upstream ${request.url}`);
    relayInput = (await request.json()).input;
    return relayReply();
  }, { preconnect() {} }));
  cleanup = () => { upstream.mockRestore(); reset(); release(); home.remove(); };
});
afterEach(() => cleanup());

async function post(input: unknown[], log: RequestLogContext = { provider: "", model: "" }, headers: Record<string, string> = {}, extra = {}, routing = config) {
  const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
    headers: { "content-type": "application/json", "thread-id": "luna-owner-release", ...headers },
    body: JSON.stringify({ model: "combo/luna", input, store: false, stream: true,
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }], ...extra }),
  }), routing, log, { admission: { kind: "loopback", source: "loopback" } });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

function expectRelayHistory(issuers: string[]) {
  const { id: _localId, ...portedRelay } = reasoning("relay");
  expect(relayInput.filter(entry => entry.type === "reasoning")).toEqual(issuers.includes("relay") ? [portedRelay] : []);
  expect(relayInput.filter(entry => entry.call_id)).toEqual(issuers.flatMap(issuer => [call(issuer), output(issuer)]));
}

test("a cooling native owner releases an owner-bound tool turn", async () => {
  expect((await post([question], undefined, {}, ownerBound)).text).toContain(reasoning("native").encrypted_content);
  coolComboTarget("luna", native, { status: 503, retryAfter: "120" });
  coolComboTarget("luna", relay, { status: 503, retryAfter: "60" });
  const held = await post(nativeHistory, undefined, {}, ownerBound);
  expect(held.status).toBe(503);
  expect(held.text).toContain("conversation owner is cooling down");
  clearComboTargetCooldowns("luna", [`relay/${model}`]);
  const log: RequestLogContext = { provider: "", model: "" };
  const result = await post(nativeHistory, log, {}, ownerBound);
  expect(result.status).toBe(200);
  expect(result.text).toContain("response.completed");
  expectRelayHistory(["native"]);
  expect(log.routeDecision?.selected.reason).toBe("luna-owner-spent-ported");
  expect(log.attempts?.map(({ provider, sendCount }) => [provider, sendCount])).toEqual([["relay", 1]]);
});

test("a second tool result on the replacement store does not replay the old owner's reasoning", async () => {
  expect((await post([question])).text).toContain(reasoning("native").encrypted_content);
  nativeReply = () => Response.json({ error: { code: "usage_limit_reached", message: "Limit reached" } }, { status: 429 });
  const move: RequestLogContext = { provider: "", model: "" };
  expect((await post(nativeHistory, move)).text).toContain(reasoning("relay").encrypted_content);
  expect(move.routeDecision?.selected.reason).toBe("luna-reserve-first");
  expectRelayHistory(["native"]);
  relayReply = () => completed("final", []);
  const mixed = [...nativeHistory, reasoning("relay"), call("relay"), output("relay")];
  expect((await post([{ type: "item_reference", id: "msg_bound" }, ...mixed])).status).toBe(409);
  const result = await post(mixed);
  expect(result.status).toBe(200);
  expect(result.text).toContain("response.completed");
  expectRelayHistory(["native", "relay"]);
});

test.each(["expired header", "expired metadata", "live but unavailable"] as const)(
  "Luna starts a fresh Reserve turn with complete tool history (%s)", async mode => {
    expect((await post([question])).text).toContain(reasoning("native").encrypted_content);
    const handle = issueTurnStateHandle("fixture-turn-state", turnStateBinding("openai",
      new Headers({ authorization: "Bearer fixture-other-access", "chatgpt-account-id": "fixture-other-seat" })));
    if (mode !== "live but unavailable") resetTurnStateHandlesForTests();
    clearThreadAccountMap();
    nativeReply = () => completed("replacement", []);
    const log: RequestLogContext = { provider: "", model: "" };
    const headers: Record<string, string> = mode !== "expired metadata" ? { [TURN_STATE_HEADER]: handle } : {};
    const extra = mode === "expired metadata" ? { client_metadata: { [TURN_STATE_HEADER]: handle, keep: "client-value" } } : {};
    const result = await post(nativeHistory, log, headers, extra);
    expect(result.status).toBe(200);
    expect(result.text).toContain("resp_replacement");
    expect(log.attempts?.filter(attempt => attempt.sendCount).map(attempt => attempt.wireModel)).toEqual(["gpt-reserve"]);
    expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();
    expect(nativeBody?.client_metadata?.[TURN_STATE_HEADER]).toBeUndefined();
    expect(nativeBody?.input.filter(entry => entry.type === "reasoning")).toEqual([]);
    expect(nativeBody?.input.filter(entry => entry.call_id)).toEqual([call("native"), output("native")]);
  },
);

// Without a turn-state handle a store:false transcript is portable, so Reserve takes it directly instead of rebuilding it.
test.each(["owner recall kept", "owner recall lost"] as const)("Luna sends a handle-less store:false tool history straight to Reserve (%s)", async mode => {
  expect((await post([question])).text).toContain(reasoning("native").encrypted_content);
  if (mode === "owner recall lost") clearComboRecallForTests();
  clearThreadAccountMap();
  nativeReply = () => completed("replacement", []);
  const log: RequestLogContext = { provider: "", model: "" };
  const result = await post(nativeHistory, log);
  expect(result.status).toBe(200);
  expect(result.text).toContain("resp_replacement");
  expect(log.attempts?.filter(attempt => attempt.sendCount).map(attempt => attempt.wireModel)).toEqual(["gpt-reserve"]);
  expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();
  const { id: _localId, ...portedNative } = reasoning("native");
  expect(nativeBody?.input.filter(entry => entry.type === "reasoning")).toEqual([portedNative]);
  expect(nativeBody?.input.filter(entry => entry.call_id)).toEqual([call("native"), output("native")]);
});

test("a store:false turn lands on the only configured Reserve seat with a single send", async () => {
  const oneSeat: OcxConfig = { ...config, combos: { luna: { strategy: "failover", targets: [native] } } };
  expect((await post([question], undefined, {}, {}, oneSeat)).status).toBe(200);
  clearThreadAccountMap();
  const log: RequestLogContext = { provider: "", model: "" };
  nativeReply = () => completed("single_seat", []);
  const result = await post(nativeHistory, log, {}, {}, oneSeat);
  expect(result.status).toBe(200);
  expect(result.text).toContain("resp_single_seat");
  expect(log.attempts?.map(attempt => [attempt.sendCount, attempt.wireModel]))
    .toEqual([[1, "gpt-reserve"]]);
});

test("a store:false orphan result with no handle or owner is terminal, and the complete pair starts on Reserve", async () => {
  const orphan = await post([question, reasoning("native"), output("native")]);
  expect(orphan.status).toBe(409);
  expect(orphan.headers.get("x-should-retry")).toBe("false");
  expect(nativeRequest).toBeUndefined();
  expect(relayInput).toEqual([]);
  nativeReply = () => completed("paired", []);
  const log: RequestLogContext = { provider: "", model: "" };
  const paired = await post(nativeHistory, log);
  expect(paired.status).toBe(200);
  expect(paired.text).toContain("resp_paired");
  expect(log.attempts?.filter(attempt => attempt.sendCount).map(attempt => attempt.wireModel)).toEqual(["gpt-reserve"]);
});

const shell = { type: "local_shell_call", call_id: "call_shell", action: { type: "exec", command: ["ls"] }, status: "completed" };
const shellResult = { type: "function_call_output", call_id: "call_shell", output: "found shell" };
const secondResult = { ...output("native"), output: "found native later" };
test.each([
  ["a local shell call answered by function_call_output", [question, reasoning("native"), shell, shellResult], [shell, shellResult]],
  ["two results for one call, the second after another complete pair",
    [question, reasoning("native"), call("native"), output("native"), call("other"), output("other"), secondResult],
    [call("native"), output("native"), call("other"), output("other"), secondResult]],
  ["a keyless function_call_output carrying external task input",
    [question, reasoning("native"), { type: "function_call_output", output: "external task" }, call("native"), output("native")],
    [call("native"), output("native")]],
  ["a call with no result yet", [question, reasoning("native"), call("native")], [call("native")]],
] as const)("a handle-less store:false transcript with %s starts on Reserve", async (_, input, pairs) => {
  expect((await post([question])).text).toContain(reasoning("native").encrypted_content);
  clearThreadAccountMap();
  nativeReply = () => completed("lenient", []);
  const log: RequestLogContext = { provider: "", model: "" };
  const result = await post([...input], log);
  expect(result.status).toBe(200);
  expect(result.text).toContain("resp_lenient");
  expect(log.attempts?.filter(attempt => attempt.sendCount).map(attempt => attempt.wireModel)).toEqual(["gpt-reserve"]);
  expect(nativeBody?.input.filter(entry => entry.call_id)).toEqual(pairs);
});

test("a live but unavailable owner refused with no send retries the only seat once as Reserve", async () => {
  const oneSeat: OcxConfig = { ...config, combos: { luna: { strategy: "failover", targets: [native] } } };
  expect((await post([question], undefined, {}, {}, oneSeat)).status).toBe(200);
  const handle = issueTurnStateHandle("fixture-turn-state", turnStateBinding("openai",
    new Headers({ authorization: "Bearer fixture-other-access", "chatgpt-account-id": "fixture-other-seat" })));
  clearThreadAccountMap();
  nativeReply = () => completed("single_seat_handle", []);
  const log: RequestLogContext = { provider: "", model: "" };
  const result = await post(nativeHistory, log, { [TURN_STATE_HEADER]: handle }, {}, oneSeat);
  expect(result.status).toBe(200);
  expect(result.text).toContain("resp_single_seat_handle");
  expect(log.attempts?.map(attempt => [attempt.sendCount, attempt.wireModel])).toEqual([[0, undefined], [1, "gpt-reserve"]]);
  expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();
});

test("missing owner and an incomplete tool history are terminal even without a turn handle", async () => {
  const result = await post([question, reasoning("native"), output("native")], undefined, {}, ownerBound);
  expect(result.status).toBe(409);
  expect(result.headers.get("x-should-retry")).toBe("false");
  expect(nativeRequest).toBeUndefined();
  expect(relayInput).toEqual([]);
});

test("HTTP resumes a Pi tool turn after both owner records are lost", async () => {
  saveConfig(config);
  const server = startServer(0);
  const request = (input: unknown[]) => clientFetch(new URL("/v1/responses", server.url), { method: "POST",
    headers: { "content-type": "application/json", "thread-id": "pi-luna-restart" },
    body: JSON.stringify({ model: "combo/luna", store: false, input, stream: true,
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }),
  });
  try {
    expect(await (await request([question])).text()).toContain(reasoning("native").encrypted_content);
    clearComboRecallForTests(); clearThreadAccountMap();
    nativeReply = () => completed("http_replacement", []);
    const response = await request(nativeHistory);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("resp_http_replacement");
    expect(nativeBody?.input.filter(entry => entry.call_id)).toEqual([call("native"), output("native")]);
  } finally { await server.stop(true); }
});

test.each([
  ["stored turn", nativeHistory, { store: true }],
  ["unresolved response id", nativeHistory, { previous_response_id: "resp_missing" }],
  ["item reference", [...nativeHistory, { type: "item_reference", id: "msg_missing" }], {}],
  ["two results for one call", [...nativeHistory, secondResult], {}],
  ["orphan result", [question, output("native")], {}],
  ["pending tool call", [question, call("native")], {}],
  ["missing tool arguments", [question, { ...call("native"), arguments: undefined }, output("native")], {}],
  ["missing tool output", [question, call("native"), { ...output("native"), output: undefined }], {}],
  ["provider-hosted tool", nativeHistory, { tools: [{ type: "code_interpreter", container: "cn_fixture" }] }],
  ["uploaded file", [...nativeHistory, { type: "message", role: "user", content: [{ type: "input_file", file_id: "file_fixture" }] }], {}],
  ["encrypted agent message", [question, { type: "agent_message", content: [{ type: "encrypted_content", encrypted_content: "secret-task" }] }], {}],
  ["Fernet-encrypted agent task", [question, { type: "agent_message", content: [{ type: "input_text", text: `${Buffer.concat([Buffer.from([0x80]), Buffer.alloc(72, 1)]).toString("base64url")}==` }] }], {}],
  ["non-portable compaction item", [question, { type: "compaction", encrypted_content: "native-opaque-compaction" }], {}],
  ["in-progress web search call", [question, { type: "web_search_call", status: "in_progress" }], {}],
  ["file search hosted tool", nativeHistory, { tools: [{ type: "file_search", vector_store_ids: ["vs_fixture"] }] }],
  ["mcp hosted tool", nativeHistory, { tools: [{ type: "mcp", server_label: "fixture-mcp" }] }],
  ["prototype-key item type", [question, { type: "toString" }], {}],
  ["orphan tool_search_output", [question, { type: "tool_search_output", call_id: "call_missing", tools: [] }], {}],
  ["pending tool_search_call", [question, { type: "tool_search_call", call_id: "call_pending", execution: "client" }], {}],
  ["keyless orphan tool_search_output", [question, { type: "tool_search_output", tools: [] }], {}],
  ["keyless pending tool_search_call", [question, { type: "tool_search_call", execution: "client" }], {}],
] as const)("Luna never sends a fresh turn with a %s", async (_, input, extra) => {
  const handle = issueTurnStateHandle("fixture-turn-state", turnStateBinding("openai", new Headers()));
  resetTurnStateHandlesForTests();
  const result = await post([...input], undefined, { [TURN_STATE_HEADER]: handle }, extra);
  expect(result.status).toBe(409);
  expect(result.headers.get("x-should-retry")).toBe("false");
  expect(result.text).toContain("Resend the full conversation");
  expect(nativeRequest).toBeUndefined();
  expect(relayInput).toEqual([]);
});

test.each(["expired handle", "live unavailable owner"] as const)(
  "Codex CLI 0.175 stateless history (namespace, tool_search, web_search, local_shell, plaintext agent_message, portable compaction) recovers on %s",
  async mode => {
    const handle = issueTurnStateHandle("fixture-turn-state", turnStateBinding("openai",
      new Headers({ authorization: "Bearer fixture-other-access", "chatgpt-account-id": "fixture-other-seat" })));
    if (mode === "expired handle") resetTurnStateHandlesForTests();
    nativeReply = () => completed("codex_0175_recovered", []);
    const portableCheckpoint = { type: "compaction", encrypted_content: encodeCompactionSummary("Summary of prior turns") };
    const codex0175Tools = [
      { type: "namespace", name: "functions", tools: [{ type: "function", name: "exec_command", parameters: { type: "object", properties: {} } }] },
      { type: "tool_search", execution: "client" },
      { type: "web_search" },
      { type: "local_shell" },
    ];
    const codex0175Input = [
      { type: "agent_message", author: "user", recipient: "main", internal_chat_message_metadata_passthrough: { source: "cli" }, content: [{ type: "input_text", text: "Inspect repo and continue" }] },
      portableCheckpoint,
      reasoning("native"),
      shell,
      shellResult,
      { type: "tool_search_call", call_id: "call_search_1", execution: "client", arguments: { query: "agent" } },
      { type: "tool_search_output", call_id: "call_search_1", execution: "client", tools: [{ type: "function", name: "extra_helper" }] },
      { type: "web_search_call", status: "completed", action: { type: "search", query: "opencodex" } },
      { type: "custom_tool_call", call_id: "call_custom_1", name: "apply_patch", input: "*** Begin Patch\n*** End Patch\n" },
      { type: "custom_tool_call_output", call_id: "call_custom_1", output: [{ type: "text", text: "patched" }] },
    ];
    const log: RequestLogContext = { provider: "", model: "" };
    const result = await post(codex0175Input, log, { [TURN_STATE_HEADER]: handle }, { tools: codex0175Tools, client_metadata: { [TURN_STATE_HEADER]: handle } });
    expect(result.status).toBe(200);
    expect(result.text).toContain("resp_codex_0175_recovered");
    expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();
    expect(nativeBody?.client_metadata?.[TURN_STATE_HEADER]).toBeUndefined();
    expect(nativeBody?.input.filter(entry => entry.type === "reasoning")).toEqual([]);
  },
);

test("non-Luna failover combo recovers on lost handle, alternate pool seat, relay fallback, and cooling live-handle owner", async () => {
  const solModel = "gpt-6.2-sol";
  const solNative = { provider: "openai", model: solModel };
  const solRelay = { provider: "relay", model: solModel };
  const seatB = "owner-release-seat-b";
  const solCfg: OcxConfig = {
    ...config,
    codexAccounts: [
      { id: seat, email: "owner@example.test", isMain: false, plan: "pro" },
      { id: seatB, email: "seatb@example.test", isMain: false, plan: "pro" },
    ],
    combos: { sol: { strategy: "failover", waitForCooldownMs: 0, targets: [solNative, solRelay] } },
  };
  saveCodexAccountCredential(seatB, { accessToken: "fixture-access-b", refreshToken: "fixture-refresh-b", chatgptAccountId: "fixture-owner-b", expiresAt: Date.now() + 86_400_000 });
  updateAccountQuota(seat, 20, Date.now() + 86_400_000);
  updateAccountQuota(seatB, 20, Date.now() + 86_400_000);

  const postSol = async (headers: Record<string, string>) => {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "thread-id": "sol-recovery-thread", ...headers },
      body: JSON.stringify({ model: "combo/sol", input: nativeHistory, store: false, stream: true,
        tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }),
    }), solCfg, { provider: "", model: "" }, { admission: { kind: "loopback", source: "loopback" } });
    return { status: response.status, text: await response.text() };
  };

  // 1. Lost handle on non-Luna combo rebuilds and serves on native pool.
  const lostHandle = issueTurnStateHandle("lost-sol", turnStateBinding("openai", new Headers({ authorization: "Bearer lost", "chatgpt-account-id": "lost" })));
  resetTurnStateHandlesForTests();
  nativeReply = () => completed("sol_lost", []);
  expect((await postSol({ [TURN_STATE_HEADER]: lostHandle })).status).toBe(200);
  expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();

  // 2. Live handle bound to unavailable third seat rebuilds and retries alternate healthy pool seat.
  const unavailHandle = issueTurnStateHandle("unavail-sol", turnStateBinding("openai", new Headers({ authorization: "Bearer other", "chatgpt-account-id": "missing-seat" })));
  nativeReply = () => completed("sol_pool_alt", []);
  nativeRequest = undefined;
  expect((await postSol({ [TURN_STATE_HEADER]: unavailHandle })).status).toBe(200);
  expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();

  // 3. Empty pool on non-Luna combo rebuilds and fails over to relay.
  const emptyPoolCfg: OcxConfig = {
    ...solCfg,
    activeCodexAccountId: null,
    codexAccounts: [],
    combos: { sol: solCfg.combos!.sol },
  };
  const emptyPoolHandle = issueTurnStateHandle("empty-sol", turnStateBinding("openai", new Headers({ authorization: "Bearer other", "chatgpt-account-id": "missing-seat" })));
  relayReply = () => completed("sol_empty_relay", []);
  relayInput = [];
  nativeRequest = undefined;
  const emptyPoolRes = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "thread-id": "sol-recovery-empty-pool", [TURN_STATE_HEADER]: emptyPoolHandle },
    body: JSON.stringify({ model: "combo/sol", input: nativeHistory, store: false, stream: true,
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }),
  }), emptyPoolCfg, { provider: "", model: "" }, { admission: { kind: "loopback", source: "loopback" } });
  expect(emptyPoolRes.status).toBe(200);
  expect(await emptyPoolRes.text()).toContain("resp_sol_empty_relay");
  expect(nativeRequest).toBeUndefined();
  expect(relayInput.filter(entry => entry.call_id)).toEqual([call("native"), output("native")]);

  // 4. Cooling owner target with live handle bound to seat ports pre-dispatch to relay.
  const coolHandle = issueTurnStateHandle("cool-sol", turnStateBinding("openai", new Headers({ authorization: "Bearer fixture-access", "chatgpt-account-id": "fixture-owner" })));
  coolComboTarget("sol", solNative, { status: 503, retryAfter: "60" });
  relayReply = () => completed("sol_cool_relay", []);
  relayInput = [];
  nativeRequest = undefined;
  expect((await postSol({ [TURN_STATE_HEADER]: coolHandle })).status).toBe(200);
  expect(nativeRequest).toBeUndefined();
  expect(relayInput.filter(entry => entry.call_id)).toEqual([call("native"), output("native")]);
});

test("direct Pool route recovers on lost handle or paused seat, while keeping cross-caller and stored turns at 409", async () => {
  updateAccountQuota(seat, 20, Date.now() + 86_400_000);
  const directCfg: OcxConfig = {
    ...config,
    apiKeys: [
      { id: "caller-a", name: "a", key: "ocx_a", createdAt: "2026-11-03T00:00:00.000Z" },
      { id: "caller-b", name: "b", key: "ocx_b", createdAt: "2026-11-03T00:00:00.000Z" },
    ],
  };
  const sendDirect = async (callerId: string, headers: Record<string, string>, extra: Record<string, unknown> = {}) => {
    const reqHeaders = { "content-type": "application/json", "thread-id": "direct-pool-recovery", ...headers };
    const response = await runTurnStateCallerScope(() => {
      noteTurnStateCaller({ kind: "configured", contextPrincipalId: callerId });
      return handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({ model: "openai/gpt-6.2-sol", input: nativeHistory, store: false, stream: true,
          tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }], ...extra }),
      }), directCfg, { provider: "", model: "" }, { admission: { kind: "configured", source: "x-opencodex-api-key", keyId: callerId, contextPrincipalId: callerId } });
    });
    return { status: response.status, text: await response.text() };
  };

  // 1. Expired handle on direct Pool route rebuilds and scrubs turn-state headers/metadata.
  const expired = runTurnStateCallerScope(() => {
    noteTurnStateCaller({ kind: "configured", contextPrincipalId: "caller-a" });
    return issueTurnStateHandle("direct-expired", turnStateBinding("openai", new Headers({ authorization: "Bearer fixture-access", "chatgpt-account-id": "fixture-owner" })));
  });
  resetTurnStateHandlesForTests();
  nativeReply = () => completed("direct_lost", []);
  const resLost = await sendDirect("caller-a", { [TURN_STATE_HEADER]: expired }, { client_metadata: { [TURN_STATE_HEADER]: expired } });
  expect(resLost.status).toBe(200);
  expect(resLost.text).toContain("resp_direct_lost");
  expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();
  expect(nativeBody?.client_metadata?.[TURN_STATE_HEADER]).toBeUndefined();

  // 2. Live same-caller handle whose owning seat is missing/paused rebuilds onto healthy pool seat.
  const liveUnavail = runTurnStateCallerScope(() => {
    noteTurnStateCaller({ kind: "configured", contextPrincipalId: "caller-a" });
    return issueTurnStateHandle("direct-unavail", turnStateBinding("openai", new Headers({ authorization: "Bearer stale", "chatgpt-account-id": "paused-or-missing-seat" })));
  });
  nativeReply = () => completed("direct_alt", []);
  nativeRequest = undefined;
  const resUnavail = await sendDirect("caller-a", { [TURN_STATE_HEADER]: liveUnavail });
  expect(resUnavail.status).toBe(200);
  expect(resUnavail.text).toContain("resp_direct_alt");
  expect(nativeRequest?.headers.get(TURN_STATE_HEADER)).toBeNull();

  // 3. Cross-caller live handle stays fail-closed 409 without upstream send.
  nativeRequest = undefined;
  const resCross = await sendDirect("caller-b", { [TURN_STATE_HEADER]: liveUnavail });
  expect(resCross.status).toBe(409);
  expect(resCross.text).toContain("does not own a usable turn state");
  expect(nativeRequest).toBeUndefined();

  // 4. Stored turn (store: true) stays fail-closed 409 without upstream send.
  nativeRequest = undefined;
  const resStored = await sendDirect("caller-a", { [TURN_STATE_HEADER]: liveUnavail }, { store: true });
  expect(resStored.status).toBe(409);
  expect(nativeRequest).toBeUndefined();
});

test("disabled primary with live same-caller handle rebuilds onto relay, and pinned-seat combo skips hopeless same-target retry", async () => {
  const disabledPrimaryCfg: OcxConfig = {
    ...config,
    apiKeys: [
      { id: "caller-a", name: "a", key: "ocx_a", createdAt: "2026-11-03T00:00:00.000Z" },
      { id: "caller-b", name: "b", key: "ocx_b", createdAt: "2026-11-03T00:00:00.000Z" },
    ],
    providers: {
      ...config.providers,
      openai: { ...config.providers.openai!, disabled: true },
    },
  };
  const liveHandle = runTurnStateCallerScope(() => {
    noteTurnStateCaller({ kind: "configured", contextPrincipalId: "caller-a" });
    return issueTurnStateHandle("live-disabled-owner", turnStateBinding("openai", new Headers({ authorization: "Bearer fixture-access", "chatgpt-account-id": "fixture-owner" })));
  });
  const sendDisabled = (callerId: string) => runTurnStateCallerScope(() => {
    noteTurnStateCaller({ kind: "configured", contextPrincipalId: callerId });
    return handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "thread-id": "disabled-primary-thread", [TURN_STATE_HEADER]: liveHandle },
      body: JSON.stringify({ model: "combo/luna", input: nativeHistory, store: false, stream: true,
        tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }),
    }), disabledPrimaryCfg, { provider: "", model: "" }, { admission: { kind: "configured", source: "x-opencodex-api-key", keyId: callerId, contextPrincipalId: callerId } });
  });
  relayReply = () => completed("disabled_primary_relay", []);
  relayInput = [];
  const resDisabled = await sendDisabled("caller-a");
  expect(resDisabled.status).toBe(200);
  expect(await resDisabled.text()).toContain("resp_disabled_primary_relay");
  expect(relayInput.filter(entry => entry.call_id)).toEqual([call("native"), output("native")]);
  relayInput = [];
  const resCrossDisabled = await sendDisabled("caller-b");
  expect(resCrossDisabled.status).toBe(409);
  expect(relayInput).toEqual([]);

  // Pinned-seat pool target skips hopeless same-pool retry and goes straight to relay.
  const seatB = "owner-release-seat-b";
  saveCodexAccountCredential(seatB, { accessToken: "fixture-access-b", refreshToken: "fixture-refresh-b", chatgptAccountId: "fixture-owner-b", expiresAt: Date.now() + 86_400_000 });
  updateAccountQuota(seatB, 20, Date.now() + 86_400_000);
  const pinnedCfg: OcxConfig = {
    ...config,
    codexAccounts: [
      { id: seat, email: "owner@example.test", isMain: false, plan: "pro", paused: true },
      { id: seatB, email: "seatb@example.test", isMain: false, plan: "pro" },
    ],
    combos: {
      pinned: { strategy: "failover", waitForCooldownMs: 0, targets: [{ provider: "openai", model: "gpt-6.2-sol" }, { provider: "relay", model: "gpt-6.2-sol" }] },
    },
  };
  const selected = await portLunaConversationTarget({
    config: pinnedCfg,
    comboId: "pinned",
    combo: getCombo(pinnedCfg, "pinned")!,
    fromTarget: { provider: "openai", model: "gpt-6.2-sol" },
    native: undefined,
    scopedRoute: target => ({ ...routeConcreteModel(pinnedCfg, `${target.provider}/${target.model}`), ...(target.provider === "openai" ? { codexAccountId: seat } : {}) }),
    eligible: () => true,
    hopAllowed: () => true,
    pickTarget: opts => pickComboTargetWithWait(pinnedCfg, "pinned", opts),
    alreadyReserveOnly: false,
    noOwnerSend: true,
    now: Date.now(),
  });
  expect(selected?.pick.target).toMatchObject({ provider: "relay", model: "gpt-6.2-sol" });
  expect(selected?.retryReserve).toBe(false);
});

test("rebuild anchors fallback checks to handleTarget over stale lane owner, and pre-dispatch skips scope-excluded targets", async () => {
  const seedCfg: OcxConfig = {
    ...config,
    providers: {
      ...config.providers,
      openai: { ...config.providers.openai!, disabled: true },
    },
  };
  const noFallbackCfg: OcxConfig = {
    ...seedCfg,
    fallback: { provider: false },
  };
  // Seed lane recall on `relay` first while fallback is permitted.
  relayReply = () => completed("seed_relay", []);
  expect((await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "thread-id": "p2-lane-thread" },
    body: JSON.stringify({ model: "combo/luna", input: [question], store: false, stream: true }),
  }), seedCfg, { provider: "", model: "" }, {
    admission: { kind: "loopback", source: "loopback" },
    claudeBridgePoolSession: "p2-stale-lane",
  })).status).toBe(200);

  // Sending a live `openai` handle on the same lane must anchor fallback checks at `openai`, not stale `relay`.
  const openaiHandle = issueTurnStateHandle("p2-live-openai", turnStateBinding("openai", new Headers({ authorization: "Bearer fixture-access", "chatgpt-account-id": "fixture-owner" })));
  relayInput = [];
  const resBlocked = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "thread-id": "p2-lane-thread", [TURN_STATE_HEADER]: openaiHandle },
    body: JSON.stringify({ model: "combo/luna", input: nativeHistory, store: false, stream: true,
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }),
  }), noFallbackCfg, { provider: "", model: "" }, {
    admission: { kind: "loopback", source: "loopback" },
    claudeBridgePoolSession: "p2-stale-lane",
  });
  expect(resBlocked.status).toBe(503);
  expect(relayInput).toEqual([]);

  // Pre-dispatch cooling handle-owner skips scope-excluded intermediate target and serves on `relay`.
  const scopedCfg: OcxConfig = {
    ...config,
    providers: {
      ...config.providers,
      blocked: { adapter: "openai-responses", authMode: "key", apiKey: "blocked-key", baseUrl: relayUrl, upstreamWebsocket: false },
    },
    combos: {
      scoped: { strategy: "failover", waitForCooldownMs: 0, targets: [
        { provider: "openai", model: "gpt-6.2-sol" },
        { provider: "blocked", model: "gpt-6.2-sol" },
        { provider: "relay", model: "gpt-6.2-sol" },
      ] },
    },
  };
  updateAccountQuota(seat, 20, Date.now() + 86_400_000);
  coolComboTarget("scoped", { provider: "openai", model: "gpt-6.2-sol" }, { status: 503, retryAfter: "60" });
  relayReply = () => completed("scoped_relay", []);
  relayInput = [];
  const resScoped = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "thread-id": "p3-scoped-thread", [TURN_STATE_HEADER]: openaiHandle },
    body: JSON.stringify({ model: "combo/scoped", input: nativeHistory, store: false, stream: true,
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }),
  }), scopedCfg, { provider: "", model: "" }, {
    admission: { kind: "loopback", source: "loopback" },
    admissionScope: { providers: ["openai", "relay"], models: [] },
  });
  expect(resScoped.status).toBe(200);
  expect(await resScoped.text()).toContain("resp_scoped_relay");
});
