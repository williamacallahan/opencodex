/**
 * Anthropic pool 429 behavior across combo targets (Responses bridge & native Messages):
 * 1. Headerless (`request-scoped-unknown`), steered, and rate-paused 429s from an Anthropic pool
 *    account stay account/request-scoped and never park the combo target, while the pool's own
 *    "all accounts cooled" local 429 still cools the target for local fallback recovery.
 * 2. Multiple combo targets touching the same Anthropic pool in one client request share one
 *    refusal strike key so one turn supplies at most one strike per account and one session move.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComboSelectionState } from "../../../src/combos/resolve";
import { clearComboTargetCooldowns, isComboTargetInCooldown } from "../../../src/combos/failover";
import { anthropicRatePolicyFor } from "../../../src/oauth/anthropic-rate-limit-policy";
import {
  bindAnthropicSessionAffinity,
  clearAnthropicAccountPoolState,
  forgetAnthropicFailoverQuorum,
  resolveAnthropicAccountForSession,
} from "../../../src/oauth/anthropic-routing";
import { flushAnthropicSessionAffinity } from "../../../src/oauth/anthropic-session-affinity-store";
import { clearGenericFailoverHealth } from "../../../src/oauth/generic-account-failover";
import { resolveAnthropicModelRouteForInstance } from "../../../src/oauth/anthropic-model-routes";
import { getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, resetProviderQuotaReconcileStateForTests } from "../../../src/providers/quota";
import { clearResponseStateForTests, flushResponseState } from "../../../src/responses/state";
import { handleClaudeMessages } from "../../../src/server/claude-messages";
import { handleResponses } from "../../../src/server/responses";
import { clearComboRecallForTests } from "../../../src/server/responses/combo-session-recall";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { captureConsoleEachTest, unexpectedLines } from "../../helpers/captured-console";
const consoleLogs = captureConsoleEachTest(["log", "info", "warn", "error"]);
afterEach(() => {
  expect(consoleLogs.lines("log")).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("info"), [
    /^\[opencodex\] level=info event=prompt_cache\.outcome /,
    /^\[anthropic-pool\] route:#\d+ (manual|affinity|active)$/,
  ])).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("warn"), [
    /^\[opencodex\] level=warn upstream failure request=combo-steer-\S+ caller=/,
    /^\[combo\] combo \S+: target \d+ \(anthropic\) failed with \d+ after \d+ms: rate_limited$/,
    /^\[anthropic-pool\] /,
  ])).toEqual([]);
  expect(consoleLogs.lines("error")).toEqual([]);
});

const SONNET = "claude-sonnet-4-5";
const HAIKU = "claude-haiku-4-5";
const OPUS = "claude-opus-4-5";
const BACKUP_MODEL = "fallback";
const originalHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;

let home = "";
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  globalThis.fetch = (async () => {
    throw new Error("Unexpected network fetch in Anthropic combo steering test");
  }) as typeof fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-combo-steering-"));
  process.env.OPENCODEX_HOME = home;
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearComboRecallForTests();
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearGenericFailoverHealth();
  clearAccountQuotaCache();
  resetProviderQuotaReconcileStateForTests();
  clearResponseStateForTests();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(async () => {
  try {
    await flushResponseState();
    await flushAnthropicSessionAffinity();
  } finally {
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    clearComboSelectionState();
    clearComboTargetCooldowns();
    clearComboRecallForTests();
    clearAccountQuotaCache();
    clearAnthropicAccountPoolState();
    forgetAnthropicFailoverQuorum();
    clearGenericFailoverHealth();
    resetProviderQuotaReconcileStateForTests();
    clearResponseStateForTests();
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
    if (home) removeTreeWithRetry(home);
  }
});

async function seed(count: number): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", {
      access: `combo-steer-access-${index}`,
      refresh: `combo-steer-refresh-${index}`,
      expires: Date.now() + 3_600_000,
      accountId: `combo-steer-account-${index}`,
    });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

function accountIndexFromAuth(init?: RequestInit): number {
  const match = /combo-steer-access-(\d+)$/.exec(new Headers(init?.headers).get("authorization") ?? "");
  return match ? Number(match[1]) : -1;
}

function headerless429(): Response {
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "synthetic headerless 429" } },
    { status: 429 },
  );
}

function retryAfter429(seconds: string): Response {
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "synthetic transient rate limit" } },
    { status: 429, headers: { "retry-after": seconds } },
  );
}

function backupResponse(wire: "responses" | "messages"): Response {
  if (wire === "messages") {
    return Response.json({
      id: "msg_backup", type: "message", role: "assistant", model: BACKUP_MODEL,
      content: [{ type: "text", text: "backup answer" }], stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 2 },
    });
  }
  return Response.json({
    id: "resp_backup", object: "response", status: "completed", model: BACKUP_MODEL,
    output: [{ id: "msg_backup", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "backup answer", annotations: [] }] }],
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
  });
}

function makeConfig(options: {
  onAnthropic: (accountIndex: number) => Response;
  routes?: NonNullable<OcxConfig["anthropicAccountPool"]>["routes"];
  targets: { provider: string; model: string }[];
  backupWire?: "responses" | "messages";
  managedMessagesNative?: boolean;
}): OcxConfig {
  const anthropicFetch = (async (_input: unknown, init?: RequestInit) => options.onAnthropic(accountIndexFromAuth(init))) as typeof fetch;
  const backupFetch = (async () => backupResponse(options.backupWire ?? "responses")) as typeof fetch;
  const anthropic: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic",
    baseUrl: options.managedMessagesNative ? "https://api.anthropic.com" : "https://anthropic-combo-steer.test",
    authMode: "oauth",
    models: [SONNET, HAIKU, OPUS],
    fetch: anthropicFetch,
  };
  const backup: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "openai-responses", baseUrl: "https://backup-combo-steer.test/v1", authMode: "key",
    apiKey: "backup-key", models: [BACKUP_MODEL], fetch: backupFetch,
  };
  return {
    port: 0,
    defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: true, ...(options.routes ? { routes: options.routes } : {}) },
    providers: { anthropic, backup },
    combos: { waterfall: { strategy: "failover", targets: options.targets } },
    ...(options.managedMessagesNative
      ? { protocols: { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } } }
      : {}),
  };
}

async function sendCombo(wire: "responses" | "messages", config: OcxConfig, sessionId: string, model = "combo/waterfall"): Promise<Response> {
  if (wire === "messages") {
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer fixture-admission",
        "x-api-key": "fixture-caller",
        session_id: sessionId,
      },
      body: JSON.stringify({
        model,
        max_tokens: 64,
        messages: [{ role: "user", content: "Answer briefly" }],
        stream: false,
      }),
    }), config, { model: "", provider: "" }, { requestId: `combo-steer-${crypto.randomUUID()}`, start: Date.now() });
    await response.text();
    return response;
  }
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", session_id: sessionId },
    body: JSON.stringify({ model, input: "Answer briefly", stream: false }),
  }), config, { model: "", provider: "" });
  await response.text();
  return response;
}

describe("Anthropic combo target cooldowns and shared strike counting", () => {
  for (const wire of ["responses", "messages"] as const) {
    test(`${wire}: headerless 429 (first strike and steered) and transient Retry-After never park the Anthropic combo target`, async () => {
      const [a, b] = await seed(2);
      const target = { provider: "anthropic", model: SONNET };
      let mode: "headerless" | "retry-after" = "headerless";
      const config = makeConfig({
        managedMessagesNative: wire === "messages",
        routes: [{ name: "strict-a", match: SONNET, accounts: [a!] }],
        targets: [target, { provider: "backup", model: BACKUP_MODEL }],
        onAnthropic: () => mode === "headerless" ? headerless429() : retryAfter429("60"),
      });

      // Strike 1 (headerless, no steer/pause/health entry yet): must fall back to backup without cooling target.
      expect((await sendCombo(wire, config, `${wire}-hdr-1`)).status).toBe(200);
      expect(isComboTargetInCooldown("waterfall", target)).toBe(false);
      expect(anthropicRatePolicyFor("anthropic").anthropicSteerUntil(a!)).toBeUndefined();

      // Strike 2 (steered headerless): must still leave the combo target uncooled.
      expect((await sendCombo(wire, config, `${wire}-hdr-2`)).status).toBe(200);
      expect(anthropicRatePolicyFor("anthropic").anthropicSteerUntil(a!)).toBeGreaterThan(Date.now());
      expect(isComboTargetInCooldown("waterfall", target)).toBe(false);

      // Transient Retry-After pauses account a only (`b` stays healthy): combo target stays uncooled.
      mode = "retry-after";
      expect((await sendCombo(wire, config, `${wire}-transient`)).status).toBe(200);
      expect(anthropicRatePolicyFor("anthropic").anthropicRatePauseUntil(a!)).toBeGreaterThan(Date.now());
      expect(isComboTargetInCooldown("waterfall", target)).toBe(false);

      // When EVERY pool account is held so the pool refuses locally before choosing one, target still cools.
      anthropicRatePolicyFor("anthropic").pauseAnthropicRateAdmission(b!, Date.now() + 60_000);
      expect((await sendCombo(wire, config, `${wire}-all-held`)).status).toBe(200);
      expect(isComboTargetInCooldown("waterfall", target)).toBe(true);
      expect(consoleLogs.lines("warn").some(line => /^\[combo\] combo \S+: target \d+ \(anthropic\) failed with \d+ after \d+ms: rate_limited$/.test(line))).toBe(true);
    });

    test(`${wire}: two Anthropic combo targets in one client request count as one strike and avoid premature steering/move`, async () => {
      const [a, b] = await seed(2);
      const sessionId = `${wire}-shared-strike`;
      let aAnswers = true;
      let bAnswers = false;
      let sonnetHitsOnA = 0;
      let haikuHitsOnA = 0;
      let totalHitsOnA = 0;
      let totalHitsOnB = 0;
      const bodyModel = (init?: RequestInit): string => {
        const raw = typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? Buffer.from(init.body).toString("utf8")
            : "";
        if (!raw) return "";
        try { return String((JSON.parse(raw) as { model?: unknown }).model ?? ""); } catch { return ""; }
      };
      const baseConfig = makeConfig({
        managedMessagesNative: wire === "messages",
        routes: [{ name: "prefer-a", match: OPUS, accounts: [a!], fallback: true }],
        targets: [{ provider: "anthropic", model: SONNET }, { provider: "anthropic", model: HAIKU }],
        onAnthropic: () => Response.json({ error: { message: "unused" } }, { status: 500 }),
      });
      const anthropicFetch = (async (_input: unknown, init?: RequestInit) => {
        const index = accountIndexFromAuth(init);
        const model = bodyModel(init);
        if (index === 0) {
          totalHitsOnA += 1;
          if (model === SONNET) sonnetHitsOnA += 1;
          else if (model === HAIKU) haikuHitsOnA += 1;
          return aAnswers
            ? Response.json({
              id: "msg_a", type: "message", role: "assistant", model: model || SONNET,
              content: [{ type: "text", text: "ok-a" }], stop_reason: "end_turn", stop_sequence: null,
              usage: { input_tokens: 3, output_tokens: 1 },
            })
            : headerless429();
        }
        totalHitsOnB += 1;
        if (bAnswers) {
          return Response.json({
            id: "msg_b", type: "message", role: "assistant", model: model || HAIKU,
            content: [{ type: "text", text: "ok-b" }], stop_reason: "end_turn", stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 1 },
          });
        }
        return Response.json({ error: { type: "overloaded_error", message: "synthetic b unavailable" } }, { status: 503 });
      }) as typeof fetch;
      const config: OcxConfig = {
        ...baseConfig,
        providers: {
          ...baseConfig.providers,
          anthropic: { ...baseConfig.providers.anthropic!, fetch: anthropicFetch } as OcxProviderConfig,
        },
      };

      // Turn 0 binds `sessionId` onto `a` through the real ingress key.
      expect((await sendCombo(wire, config, sessionId)).status).toBe(200);
      expect(totalHitsOnA).toBe(1);

      // Turn 1 hits BOTH combo targets (Sonnet + Haiku) on account `a` with headerless 429s before b fails 503.
      // Because both targets belong to one logical request, `a` receives ONE strike (no steer yet) and
      // `sessionId` stays bound to `a`.
      aAnswers = false;
      sonnetHitsOnA = 0;
      haikuHitsOnA = 0;
      const opusRoute = resolveAnthropicModelRouteForInstance("anthropic", config, OPUS).decision;
      const turn1 = await sendCombo(wire, config, sessionId);
      expect(turn1.status).toBeGreaterThanOrEqual(400);
      expect(sonnetHitsOnA).toBeGreaterThanOrEqual(1);
      expect(haikuHitsOnA).toBeGreaterThanOrEqual(1);
      expect(anthropicRatePolicyFor("anthropic").anthropicSteerUntil(a!)).toBeUndefined();
      expect(resolveAnthropicAccountForSession(`${wire}-fresh-after-1`, config, Date.now(), opusRoute, OPUS).accountId).toBe(a!);

      // Turn 2: `a` still refuses with headerless 429 while sibling `b` answers 200 -> Turn 2 still starts
      // on bound `a` (not prematurely moved on Turn 1), reaches strike 2, steers new sessions to `b`, and
      // moves `sessionId` onto `b` once `b` serves 200.
      bAnswers = true;
      const aBeforeTurn2 = totalHitsOnA;
      expect((await sendCombo(wire, config, sessionId)).status).toBe(200);
      expect(totalHitsOnA).toBeGreaterThan(aBeforeTurn2);
      expect(anthropicRatePolicyFor("anthropic").anthropicSteerUntil(a!)).toBeGreaterThan(Date.now());
      expect(resolveAnthropicAccountForSession(`${wire}-fresh-after-2`, config, Date.now(), opusRoute, OPUS).accountId).toBe(b!);

      // Turn 3: even with `a` healthy again, `sessionId` is now bound to `b` and hits `b` with zero sends to `a`.
      aAnswers = true;
      const aBeforeTurn3 = totalHitsOnA;
      const bBeforeTurn3 = totalHitsOnB;
      expect((await sendCombo(wire, config, sessionId)).status).toBe(200);
      expect(totalHitsOnA).toBe(aBeforeTurn3);
      expect(totalHitsOnB).toBeGreaterThan(bBeforeTurn3);
    });

    test(`${wire}: a strict combo leg lacking a sibling does not consume the later leg's session move credit`, async () => {
      const [a, b] = await seed(2);
      const sessionId = `${wire}-strict-then-fallback-move`;
      let aAnswers = true;
      let bAnswers = false;
      let totalHitsOnA = 0;
      let totalHitsOnB = 0;
      const sonnetTarget = { provider: "anthropic", model: SONNET };
      const haikuTarget = { provider: "anthropic", model: HAIKU };
      const baseConfig = makeConfig({
        managedMessagesNative: wire === "messages",
        routes: [
          { name: "strict-sonnet", match: SONNET, accounts: [a!] },
        ],
        targets: [sonnetTarget, haikuTarget],
        onAnthropic: () => Response.json({ error: { message: "unused" } }, { status: 500 }),
      });
      const anthropicFetch = (async (_input: unknown, init?: RequestInit) => {
        const index = accountIndexFromAuth(init);
        if (index === 0) {
          totalHitsOnA += 1;
          return aAnswers
            ? Response.json({
              id: "msg_a", type: "message", role: "assistant", model: SONNET,
              content: [{ type: "text", text: "ok-a" }], stop_reason: "end_turn", stop_sequence: null,
              usage: { input_tokens: 3, output_tokens: 1 },
            })
            : headerless429();
        }
        totalHitsOnB += 1;
        return bAnswers
          ? Response.json({
            id: "msg_b", type: "message", role: "assistant", model: HAIKU,
            content: [{ type: "text", text: "ok-b" }], stop_reason: "end_turn", stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 1 },
          })
          : Response.json({ error: { type: "overloaded_error", message: "synthetic b unavailable" } }, { status: 503 });
      }) as typeof fetch;
      const config: OcxConfig = {
        ...baseConfig,
        providers: {
          ...baseConfig.providers,
          anthropic: { ...baseConfig.providers.anthropic!, fetch: anthropicFetch } as OcxProviderConfig,
        },
      };

      expect((await sendCombo(wire, config, sessionId)).status).toBe(200);
      aAnswers = false;
      // Turn 1: Target 1 (strict Sonnet) takes the request's single strike without an alternate (`alternate = null`).
      // Target 2 (Haiku with fallback) has an alternate (`b`), so it must still record this request's first move count.
      expect((await sendCombo(wire, config, sessionId)).status).toBeGreaterThanOrEqual(400);
      // Turn 2: Second refused request reaches two move tallies on Target 2; `b` answers 200 and claims the session.
      clearComboTargetCooldowns();
      bAnswers = true;
      expect((await sendCombo(wire, config, sessionId)).status).toBe(200);
      // Turn 3: `a` recovers, yet `sessionId` stays moved onto `b` on the unrouted Haiku target with zero new hits on `a`.
      aAnswers = true;
      const aBeforeTurn3 = totalHitsOnA;
      const bBeforeTurn3 = totalHitsOnB;
      expect(resolveAnthropicAccountForSession(sessionId, config, Date.now(), null, HAIKU).accountId).toBe(b!);
      expect((await sendCombo(wire, config, sessionId, HAIKU)).status).toBe(200);
      expect(totalHitsOnA).toBe(aBeforeTurn3);
      expect(totalHitsOnB).toBeGreaterThan(bBeforeTurn3);
    });
  }

  test("responses + web_search sidecar: Strike-1 headerless 429 carries refusal ownership across LoopError and never cools the combo target", async () => {
    const [a] = await seed(2);
    const target = { provider: "anthropic", model: SONNET };
    const base = makeConfig({
      routes: [{ name: "strict-a", match: SONNET, accounts: [a!] }],
      targets: [target, { provider: "backup", model: BACKUP_MODEL }],
      onAnthropic: () => headerless429(),
    });
    const config: OcxConfig = {
      ...base,
      webSearchSidecar: { backend: "exa", exaApiKey: "fixture-search-key" },
    };
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", session_id: "ws-sidecar-strike-1" },
      body: JSON.stringify({ model: "combo/waterfall", input: "Answer briefly", tools: [{ type: "web_search" }], stream: false }),
    }), config, { model: "", provider: "" });
    await response.text();
    expect(response.status).toBe(200);
    expect(anthropicRatePolicyFor("anthropic").anthropicSteerUntil(a!)).toBeUndefined();
    expect(isComboTargetInCooldown("waterfall", target)).toBe(false);
  });
});
