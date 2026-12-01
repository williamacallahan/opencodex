import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OcxConfig } from "../../src/types";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { CODEX_RESPONSES_HTTP_URL } from "../../src/server/responses/codex-ws-request";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, setAccountQuotaFromParsed, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget, isComboTargetInCooldown } from "../../src/combos";
import { clearComboRecallForTests, reconcileComboRecall } from "../../src/server/responses/combo-session-recall";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { DataPlaneAdmission } from "../../src/server/auth-cors";
import type { RequestLogContext } from "../../src/server/request-log";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { sharedPoolBackpressure, configureSharedPoolBackpressure, DEFAULT_POOL_BACKPRESSURE_POLICY, resetSharedPoolBackpressureForTests } from "../../src/routing/probe-lease";

const A = "luna-order-a";
const B = "luna-order-b";
const local: DataPlaneAdmission = { kind: "loopback", source: "loopback" };
let home = "";
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let release: (() => void) | undefined;
let now = 0;
type Call = string;
let calls: Call[] = [];
let nativeHints: (string | null)[] = [];
let nativeAccounts: (string | null)[] = [];
const standardRelayUrl = "https://relay.example.test/backend-api/codex/v1/responses";
let relayUrl: string;
let relay: (request: Request, body: { model: string }) => Response | Promise<Response>;
let native: (body: { model: string }) => Response | Promise<Response>;
let metered: () => Response;

function sse(model: string, frames: "ok" | "created-then-fail" | "created-then-quota" | "output-then-quota", quotaCode = "usage_limit_reached", rootCode?: string): Response {
  const created = { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", model, output: [] } };
  const delta = { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hi" };
  const body = frames === "ok" ? [created, delta,
    { type: "response.completed", response: { ...created.response, status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hi", annotations: [] }] }] } }]
    : [created, ...(frames === "output-then-quota" ? [delta] : []), { type: "response.failed", code: rootCode, response: { ...created.response, status: "failed",
      error: frames === "created-then-fail" ? { code: "server_error", message: "boom" } : { code: quotaCode, message: "Limit reached" } } }];
  return new Response(body.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
const reserveRefused = () => Response.json({ error: { code: "usage_limit_reached", message: "Limit reached" } }, { status: 429, headers: { "retry-after": "3600" } });
const refusedConnect = () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }); };

function issuedReasoning(model: string, item: Record<string, unknown>): Response {
  const response = { id: "resp_proof", object: "response", status: "completed", model, output: [item] };
  return new Response(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`
    + `data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "content-type": "text/event-stream" } });
}
function config(extraProviders: OcxConfig["providers"] = {}, targets?: NonNullable<OcxConfig["combos"]>[string]["targets"]): OcxConfig {
  return {
    port: 0, defaultProvider: "openai", codexMainAccountHardLock: false, accountPoolStrategy: "quota", autoSwitchThreshold: 0,
    activeCodexAccountId: A, creditCodexAccountIds: [],
    codexAccounts: [A, B].map(id => ({ id, email: `${id}@example.test`, isMain: false, plan: "pro" as const })),
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool", upstreamWebsocket: false },
      relay: { adapter: "openai-responses", authMode: "key", apiKey: "relay-key", baseUrl: "https://relay.example.test/backend-api/codex" },
      metered: { adapter: "openai-responses", authMode: "key", apiKey: "metered-key", baseUrl: "https://metered.example.test/v1" },
      ...extraProviders,
    },
    combos: { luna: { strategy: "failover", allowMeteredTargets: true, targets: targets ?? [
      { provider: "openai", model: "gpt-6-luna" }, { provider: "relay", model: "gpt-6-luna" },
      { provider: "metered", model: "gpt-6-luna", metered: true },
    ] } },
  };
}
/** B is depleted but holds a fresh Reserve grant, A still has included Luna usage. */
function seats(reserveOnB = true) {
  updateAccountQuota(A, 40, now + 86_400_000); updateAccountQuota(B, 100, now + 86_400_000);
  setAccountQuotaFromParsed(B, { customWindows: [{ label: "Luna Reserve", percent: reserveOnB ? 25 : 100, resetAt: now + 604_800_000, observedAt: now }] });
}
async function post(cfg: OcxConfig, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}, signal?: AbortSignal,
  { logCtx = { model: "", provider: "" }, sendBudget }: { logCtx?: RequestLogContext; sendBudget?: ReturnType<typeof createRequestExecutionBudget> } = {}) {
  const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST", signal,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "combo/luna", input: "ping", stream: true, prompt_cache_key: "luna-order", ...extra }) }),
    cfg, logCtx, { admission: local, sendBudget, ...(signal ? { abortSignal: signal } : {}) });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME; previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-luna-order-"));
  process.env.OPENCODEX_HOME = home; process.env.CODEX_HOME = home;
  now = Date.now(); spyOn(Date, "now").mockImplementation(() => now);
  const acl = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => acl); setAsyncIcaclsRunnerForTests(async () => acl);
  release = acquireOwnedSpendHome();
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState(); resetQuotaQueryBackoffForTests();
  clearComboSelectionState(); clearComboRecallForTests(); clearComboTargetCooldowns();
  for (const id of [A, B]) {
    clearAccountNeedsReauth(id);
    saveCodexAccountCredential(id, { accessToken: `fixture-access-${id}`, refreshToken: `fixture-refresh-${id}`,
      chatgptAccountId: `fixture-workspace-${id}`, expiresAt: now + 86_400_000 });
  }
  clearAccountNeedsReauth("__main__");
  calls = []; nativeHints = []; nativeAccounts = [];
  native = body => sse(body.model, "ok");
  relayUrl = standardRelayUrl;
  relay = () => sse("gpt-6-luna", "ok");
  metered = () => sse("gpt-6-luna", "ok");
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = await request.clone().json() as { model: string };
    if (request.url === CODEX_RESPONSES_HTTP_URL) { calls.push(`native:${body.model}`); nativeHints.push(request.headers.get("x-codex-routing-hint")); nativeAccounts.push(request.headers.get("chatgpt-account-id")); return native(body); }
    if (request.url === relayUrl) { calls.push(`relay:${body.model}`); return relay(request, body); }
    if (request.url === "https://metered.example.test/v1/responses") { calls.push(`metered:${body.model}`); return metered(); }
    throw new Error(`unexpected upstream ${request.url}`);
  }, { preconnect() {} }));
});
afterEach(async () => {
  mock.restore(); resetSharedPoolBackpressureForTests(); release?.(); release = undefined;
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState(); resetQuotaQueryBackoffForTests();
  clearComboSelectionState(); clearComboRecallForTests(); clearComboTargetCooldowns();
  await flushConfigDirHardeningForTests(); setIcaclsRunnerForTests(null); setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(home);
});

describe("combo Luna leg order: native Reserve, relay, native ordinary, metered", () => {
  function threeSpentSeats(): OcxConfig {
    const cfg = config();
    const third = "luna-order-c";
    cfg.codexAccounts!.push({ id: third, email: `${third}@example.test`, isMain: false, plan: "pro" });
    clearAccountNeedsReauth(third);
    saveCodexAccountCredential(third, { accessToken: `fixture-access-${third}`, refreshToken: `fixture-refresh-${third}`,
      chatgptAccountId: `fixture-workspace-${third}`, expiresAt: now + 86_400_000 });
    for (const id of [A, B, third]) {
      updateAccountQuota(id, 100, now + 86_400_000);
      setAccountQuotaFromParsed(id, { customWindows: [{ label: "Luna Reserve", percent: 25, resetAt: now + 604_800_000, observedAt: now }] });
    }
    return cfg;
  }

  const ownerItem = { type: "reasoning", id: "rs_fixture", encrypted_content: "opaque-fixture", summary: [] };
  const ownerLane = { "thread-id": "owner-refusal-fixture" };
  async function issueOwner(cfg: OcxConfig, owner: "native" | "relay" = "native") {
    seats(false);
    relay = owner === "relay" ? (_request, body) => issuedReasoning(body.model, ownerItem) : refusedConnect;
    native = body => issuedReasoning(body.model, ownerItem);
    expect((await post(cfg, {}, ownerLane)).text).toContain(ownerItem.encrypted_content);
    clearComboTargetCooldowns("luna", ["relay/gpt-6-luna"]); calls.length = 0; nativeAccounts.length = 0;
    relay = (_request, body) => sse(body.model, "ok");
  }
  const ownerDelta = { input: [ownerItem, { role: "user", content: "continue" }] };

  test.each([false, true])("native-only owner refusal ports only a portable turn (bound: %s)", async bound => {
    const cfg = config({}, [{ provider: "openai", model: "gpt-6-luna" }]);
    await issueOwner(cfg);
    updateAccountQuota(A, 100, now + 86_400_000);
    updateAccountQuota(B, 40, now + 86_400_000);
    recordCodexUpstreamOutcome(cfg, A, 429, { modelId: "gpt-reserve", poolReserve: true, now });
    native = body => sse(body.model, "ok");
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const result = await post(cfg, bound ? { ...ownerDelta, prompt: { id: "pmpt_fixture" } } : ownerDelta, ownerLane, undefined, { logCtx });
    expect(result.status).toBe(bound ? 429 : 200);
    expect(calls).toEqual(bound ? [] : ["native:gpt-6-luna"]);
    if (!bound) {
      expect(nativeAccounts).toEqual([`fixture-workspace-${B}`]);
      expect(logCtx.attempts?.[0]).toMatchObject({ status: 429, sendCount: 0 });
    }
  });

  test("a relay refusal preserves this request's native Reserve cooldown probe", async () => {
    const cfg = config({}, [{ provider: "openai", model: "gpt-6-luna", lastResort: true }, { provider: "relay", model: "gpt-6-luna" }]);
    cfg.combos!.luna!.cooldownWaitPolicy = "before-last-resort";
    cfg.combos!.luna!.cooldownReprobe = { enabled: true };
    seats(true);
    for (const provider of ["openai", "relay"]) coolComboTarget("luna", { provider, model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 60_000 });
    relay = reserveRefused;
    expect((await post(cfg, { store: false })).text).toContain("response.completed");
    expect(calls).toEqual(["relay:gpt-6-luna", "native:gpt-reserve"]);
  });

  test("a safe relay refusal waits for normal native ordinary Luna before an emergency target", async () => {
    const cfg = config();
    cfg.combos!.luna!.cooldownWaitPolicy = "before-last-resort";
    cfg.combos!.luna!.waitForCooldownMs = 500;
    cfg.combos!.luna!.targets[2]!.lastResort = true;
    seats(true);
    native = body => body.model === "gpt-reserve"
      ? new Response("Reserve unavailable", { status: 503, headers: { "x-should-retry": "false" } })
      : sse(body.model, "ok");
    relay = () => {
      coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
      setTimeout(() => { now += 150; }, 10);
      return reserveRefused();
    };
    expect((await post(cfg, { store: false })).text).toContain("response.completed");
    expect(calls).toEqual(["native:gpt-reserve", "relay:gpt-6-luna", "native:gpt-6-luna"]);
  });

  test("relay start when native target is cooling re-enters strict Reserve once native cooldown lifts, and never when Reserve is empty", async () => {
    // 1. Reserve seats exist, openai starts cooled so relay runs first, openai recovers before relay fails 429 -> enters strict Reserve.
    const cfg = threeSpentSeats();
    cfg.combos!.luna!.waitForCooldownMs = 0;
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
    relay = () => { now += 150; return reserveRefused(); };
    native = body => nativeAccounts.length < 3 ? reserveRefused() : sse(body.model, "ok");
    const recovered = await post(cfg, { store: false });
    expect(recovered.status).toBe(200);
    expect(calls).toEqual(["relay:gpt-6-luna", "native:gpt-reserve", "native:gpt-reserve", "native:gpt-reserve"]);
    expect(new Set(nativeAccounts).size).toBe(3);

    // 2. Zero Reserve seats + relay 500 -> expired native cooldown skips Reserve & ordinary-only.
    clearComboTargetCooldowns(); calls.length = 0; nativeAccounts.length = 0;
    const noReserveCfg = config(); noReserveCfg.combos!.luna!.waitForCooldownMs = 0; seats(false);
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
    relay = () => { now += 150; return new Response("upstream error", { status: 500 }); };
    const skipped = await post(noReserveCfg, { store: false });
    expect(skipped.status).toBe(200);
    expect(calls).toEqual(["relay:gpt-6-luna", "relay:gpt-6-luna", "relay:gpt-6-luna", "metered:gpt-6-luna"]);
    expect(nativeAccounts).toEqual([]);

    // 3. Zero Reserve seats + relay 429 -> enters ordinary-only cleanly (no 0-send reserve error).
    clearComboTargetCooldowns(); calls.length = 0; nativeAccounts.length = 0;
    native = body => sse(body.model, "ok");
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
    relay = () => { now += 150; return reserveRefused(); };
    expect((await post(noReserveCfg, { store: false })).status).toBe(200);
    expect(calls).toEqual(["relay:gpt-6-luna", "native:gpt-6-luna"]);
    expect(nativeAccounts).toEqual([`fixture-workspace-${A}`]);

    // 4. Reserve seats + waitForCooldownMs > 0 + relay 429 -> waits for strict Reserve instead of ordinary Luna.
    clearComboTargetCooldowns(); clearAccountQuota(); clearCodexUpstreamHealth();
    calls.length = 0; nativeAccounts.length = 0;
    const waitCfg = config(); waitCfg.combos!.luna!.waitForCooldownMs = 500; seats(true);
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
    relay = () => { now += 50; setTimeout(() => { now += 60; }, 10); return reserveRefused(); };
    expect((await post(waitCfg, { store: false })).status).toBe(200);
    expect(calls).toEqual(["relay:gpt-6-luna", "native:gpt-reserve"]);
    expect(nativeAccounts).toEqual([`fixture-workspace-${B}`]);

    // 5. Cooling Reserve seat recovers during relay -> reserveWalk refreshes instead of 0-send Reserve error.
    clearComboTargetCooldowns(); clearAccountQuota(); clearCodexUpstreamHealth();
    calls.length = 0; nativeAccounts.length = 0;
    const recoverCfg = config(); recoverCfg.combos!.luna!.waitForCooldownMs = 0; seats(true);
    updateAccountQuota(A, 100, now + 86_400_000);
    recordCodexUpstreamOutcome(recoverCfg, B, 429, { modelId: "gpt-reserve", poolReserve: true, now, retryAfter: "1" });
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
    relay = () => { now += 1_500; return reserveRefused(); };
    expect((await post(recoverCfg, { store: false })).status).toBe(200);
    expect(calls).toEqual(["relay:gpt-6-luna", "native:gpt-reserve"]);
    expect(nativeAccounts).toEqual([`fixture-workspace-${B}`]);

    clearComboTargetCooldowns(); clearAccountQuota(); clearCodexUpstreamHealth();
    calls.length = 0; nativeAccounts.length = 0; seats(true);
    const waitEmpty = config({}, waitCfg.combos!.luna!.targets.slice(0, 2));
    waitEmpty.combos!.luna!.waitForCooldownMs = 500;
    recordCodexUpstreamOutcome(waitEmpty, B, 429, { modelId: "gpt-reserve", poolReserve: true, now, retryAfter: "1" });
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
    relay = () => { setTimeout(() => { now += 1_500; }, 10); return reserveRefused(); };
    expect((await post(waitEmpty, { store: false })).status).toBe(200);
    expect(calls).toEqual(["relay:gpt-6-luna", "native:gpt-reserve"]);

    // A newly available Reserve seat must not jump ahead of a ready normal target when native is marked last resort.
    clearComboTargetCooldowns(); clearAccountQuota(); clearCodexUpstreamHealth();
    calls.length = 0; nativeAccounts.length = 0; seats(true);
    const lastResort = config();
    lastResort.combos!.luna!.cooldownWaitPolicy = "before-last-resort";
    Object.assign(lastResort.combos!.luna!.targets[0]!, { lastResort: true });
    relay = reserveRefused;
    expect((await post(lastResort, { store: false })).text).toContain("response.completed");
    expect(calls).toEqual(["relay:gpt-6-luna", "metered:gpt-6-luna"]);

    // 6. Pre-Luna target failing into relay 500 keeps lunaStage="relay" so native Luna never replays 500.
    clearComboTargetCooldowns(); clearAccountQuota(); clearCodexUpstreamHealth();
    calls.length = 0; nativeAccounts.length = 0; seats(true);
    const otherFetch = globalThis.fetch;
    const preCfg = config(
      { other: { adapter: "openai-responses", authMode: "key", apiKey: "other-key", baseUrl: "https://other.example.test/v1" } },
      [{ provider: "other", model: "gpt-5" }, { provider: "openai", model: "gpt-6-luna" }, { provider: "relay", model: "gpt-6-luna" }, { provider: "metered", model: "gpt-6-luna", metered: true }],
    );
    preCfg.combos!.luna!.waitForCooldownMs = 0;
    coolComboTarget("luna", { provider: "openai", model: "gpt-6-luna" }, { now, status: 503, cooldownMs: 100 });
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url === "https://other.example.test/v1/responses") { calls.push("other:gpt-5"); return new Response("other err", { status: 500 }); }
      return otherFetch(input, init);
    }, { preconnect() {} });
    relay = () => { now += 150; return new Response("relay err", { status: 500 }); };
    expect((await post(preCfg, { store: false })).status).toBe(200);
    expect(calls).toEqual(["other:gpt-5", "other:gpt-5", "other:gpt-5", "relay:gpt-6-luna", "relay:gpt-6-luna", "metered:gpt-6-luna"]);
    expect(nativeAccounts).toEqual([]);
  });
});
