/**
 * Pre-parent subagent family-affinity preservation:
 * - A subagent arriving before the parent binds `baseAffined` keeps its per-family override
 *   (e.g. Fable -> B) across the parent's initial base bind (base -> A) and collapses only
 *   redundant family overrides matching the newly bound base account.
 * - Pre-parent family-seat transient detours and family-quota retires preserve `familyRows`
 *   without mutating base affinity or corrupting detour origins.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../../src/config";
import { clearPoolSeatReleases } from "../../../src/lib/pool-seat-release";
import { clearAnthropicRatePauses } from "../../../src/oauth/anthropic-rate-limit-policy";
import {
  anthropicRoutingFor, bindAnthropicFamilyAffinity, bindAnthropicSessionAffinity,
  clearAnthropicAccountPoolState, forgetAnthropicFailoverQuorum,
  formatAnthropicProviderForLog, hasAnthropicSessionBinding, promoteAnthropicActiveAccount,
  recordAnthropicAccount429, resetAnthropicRoutingForManualSelection, resolveAnthropicAccountForSession,
} from "../../../src/oauth/anthropic-routing";
import { flushAnthropicSessionAffinity } from "../../../src/oauth/anthropic-session-affinity-store";
import { captureOAuthAccountSelection, getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, setCachedProviderAccountQuotaForTests } from "../../../src/providers/quota";
import { handleClaudeCountTokens, handleClaudeMessages } from "../../../src/server/claude-messages";
import { resolveNativeOAuthBindingForInstance } from "../../../src/server/messages-native-oauth";
import type { RequestLogContext } from "../../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
const MINUTE = 60_000;
let home = "";
let originalFetch: typeof globalThis.fetch;
let unexpectedFetches = 0;
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-subagent-family-"));
  process.env.OPENCODEX_HOME = home;
  originalFetch = globalThis.fetch;
  unexpectedFetches = 0;
  globalThis.fetch = (async () => {
    unexpectedFetches += 1;
    throw new Error("unexpected global fetch in subagent family affinity test");
  }) as unknown as typeof fetch;
  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();
  clearPoolSeatReleases();
  forgetAnthropicFailoverQuorum();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  try {
    expect(unexpectedFetches).toBe(0);
  } finally {
    await flushAnthropicSessionAffinity();
    clearAnthropicAccountPoolState();
    clearAccountQuotaCache();
    clearPoolSeatReleases();
    forgetAnthropicFailoverQuorum();
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
    if (home) removeTreeWithRetry(home);
  }
});

async function seed(count = 3): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", {
      access: `synthetic-subfam-access-${index}`,
      refresh: `synthetic-subfam-refresh-${index}`,
      expires: Date.now() + 3_600_000,
      accountId: `synthetic-subfam-account-${index}`,
      email: `subfam-${index}@example.test`,
      source: "oauth",
    });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  forgetAnthropicFailoverQuorum();
  return ids;
}

function poolConfig(pool: NonNullable<OcxConfig["anthropicAccountPool"]> = { enabled: true }): OcxConfig {
  return {
    port: 0,
    defaultProvider: "anthropic",
    providers: {
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://anthropic-subfam.test",
        authMode: "oauth",
        models: ["claude-sonnet-4-5", "claude-fable-5-2"],
      },
    },
    anthropicAccountPool: pool,
  };
}

test("pre-parent subagent 429 family-quota bind survives parent initial base bind, and clears only on later base move", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "fill-first", autoSwitchThreshold: 80 });
  const now = Date.now();
  const session = "pre-parent-subagent-429";
  const selection = captureOAuthAccountSelection("anthropic");

  // Subagent arrives first before parent binds baseAffined, hits 429 family-quota on A, and recovers to B.
  const subRecovery = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: session,
    model: "claude-fable-5-2",
    candidateAccountId: b!,
    previousAccountId: a!,
    expectedRecoverySelection: selection,
    expectedRecoveryRouteDecision: null,
    recoveryStatus: 429,
    recoveryHeaders: new Headers({ "anthropic-ratelimit-unified-7d_oi-status": "rejected", "retry-after": "60" }),
    readOnlyAffinity: true,
    allowFamilyAffinityBind: true,
    recordDetour: true,
    detourAgentId: "sub-pre-parent",
  });
  expect(subRecovery.snapshot.accountId).toBe(b!);
  expect(subRecovery.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });

  // Base affinity remains unbound for Sonnet while Fable is pinned to B (even if B exceeds threshold).
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 90, weeklyPercent: 90 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 10, weeklyPercent: 10 });
  expect(resolveAnthropicAccountForSession(session, config, now + 1, null, "claude-sonnet-4-5", { readOnly: true }).reason).not.toBe("affinity");
  expect(resolveAnthropicAccountForSession(session, config, now + 1, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: b!, reason: "affinity" });

  // Parent now binds base affinity to A: pre-parent Fable -> B override must survive.
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: session, model: "claude-sonnet-4-5", intent: "place",
  })).not.toBeNull();
  expect(resolveAnthropicAccountForSession(session, config, now + 2, null, "claude-sonnet-4-5", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity" });
  expect(resolveAnthropicAccountForSession(session, config, now + 2, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: b!, reason: "affinity" });

  // Moving from an EXISTING base binding (A -> C) still clears old family overrides.
  bindAnthropicSessionAffinity(session, c!, now + 3);
  expect(resolveAnthropicAccountForSession(session, config, now + 4, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: c!, reason: "affinity" });
});

test("pre-parent family binding matching eventual base account collapses cleanly without idle self-loop", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 80, quotaWindow: "five-hour" });
  const now = Date.now();
  const session = "pre-parent-same-account";

  // Seed Turn-1 placement on another chat so startup manualPreference is consumed as in a real pool.
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: "seed-turn-1", model: "claude-sonnet-4-5", intent: "place",
  })).not.toBeNull();

  // Pre-parent subagent binds Fable -> A, then parent binds base -> A.
  bindAnthropicFamilyAffinity(session, "claude-fable-5-2", a!, now - 90 * MINUTE);
  bindAnthropicSessionAffinity(session, a!, now - 90 * MINUTE);

  // Idle > 1h over-threshold A with healthy B under threshold must move base session to B, not family-detour.
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 90, weeklyPercent: 20 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 20 });
  const moved = resolveAnthropicAccountForSession(session, config, now, null, "claude-fable-5-2");
  expect(moved.accountId).toBe(b!);
  expect(moved.detour).toBeUndefined();
  expect(moved.familyAffinityBind).toBeUndefined();
  expect(moved.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });
});

test("pre-parent family seat transient throttle and family exhaustion preserve familyRows without base affinity", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "fill-first", autoSwitchThreshold: 80 });
  const now = Date.now();
  const session = "pre-parent-family-seat-moves";

  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 20, weeklyPercent: 20 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 15, weeklyPercent: 15 });
  bindAnthropicFamilyAffinity(session, "claude-fable-5-2", b!, now);

  // Transient rate pause on B while baseAffined is undefined keeps Fable -> B and records detour provenance.
  recordAnthropicAccount429(config, b!, "30", now);
  const transientPick = resolveAnthropicAccountForSession(session, config, now + 1_000, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true, recordDetour: true, detourAgentId: "sub-transient",
  });
  expect(transientPick.detour).toBe(true);
  expect(transientPick.familyAffinityBind).toBeUndefined();
  expect(transientPick.poolMove).toEqual({ fromAccountId: b!, cause: "pool_transient_detour" });
  expect(transientPick.accountId).not.toBe(b!);

  // After pause expires and parent binds base -> A, both Fable -> B and B -> C detour return provenance survive.
  clearAnthropicRatePauses();
  bindAnthropicSessionAffinity(session, a!, now + 35_000);
  const returned = resolveAnthropicAccountForSession(session, config, now + 35_001, null, "claude-fable-5-2", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-transient",
  });
  expect(returned).toMatchObject({
    accountId: b!,
    reason: "affinity",
    poolMove: { fromAccountId: transientPick.accountId!, cause: "pool_transient_detour" },
  });

  // Family-only exhaustion on pre-parent Fable seat B (with baseAffined cleared) re-pins Fable -> C cleanly.
  const preParentRetireSession = "pre-parent-family-retire";
  bindAnthropicFamilyAffinity(preParentRetireSession, "claude-fable-5-2", b!, now);
  setCachedProviderAccountQuotaForTests("anthropic", b!, {
    fiveHourPercent: 10, weeklyPercent: 10, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 20, weeklyPercent: 20 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 15, weeklyPercent: 15 });
  const retired = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: preParentRetireSession,
    model: "claude-fable-5-2",
    readOnlyAffinity: true,
    allowFamilyAffinityBind: true,
    recordDetour: true,
    detourAgentId: "sub-retire",
  });
  expect(retired.snapshot.accountId).toBe(a!);
  expect(retired.poolMove).toEqual({ fromAccountId: b!, cause: "pool_usage_limit" });
  expect(resolveAnthropicAccountForSession(preParentRetireSession, config, now + 1, null, "claude-sonnet-4-5", { readOnly: true }).reason)
    .not.toBe("affinity");
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 90, weeklyPercent: 90 });
  expect(resolveAnthropicAccountForSession(preParentRetireSession, config, now + 2, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity" });
});

test("native Messages: pre-parent subagent detour + parent initial bind preserve family affinity and 5h detour provenance end-to-end", async () => {
  const ids = await seed(3);
  const [a, b, c] = [ids[0]!, ids[1]!, ids[2]!];
  const pA = formatAnthropicProviderForLog("anthropic", a);
  let sendIndex = 0;
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic",
    baseUrl: "https://api.anthropic.com",
    authMode: "oauth",
    models: ["claude-sonnet-4-5", "claude-fable-5-2"],
    fetch: (async (_input, init) => {
      sendIndex += 1;
      const body = JSON.parse(String(init?.body)) as { model?: string };
      if (sendIndex === 1) {
        return Response.json(
          { type: "error", error: { type: "rate_limit_error", message: "fable limit" } },
          { status: 429, headers: { "anthropic-ratelimit-unified-7d_oi-status": "rejected", "retry-after": "60" } },
        );
      }
      return Response.json({
        id: `msg_${sendIndex}`,
        type: "message",
        role: "assistant",
        model: body.model ?? "claude-sonnet-4-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: 4 },
      });
    }) as typeof fetch,
  };
  const config: OcxConfig = {
    port: 0,
    defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: true, strategy: "fill-first", autoSwitchThreshold: 80 },
    protocols: { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } },
    providers: { anthropic: provider },
  };
  saveConfig(config);
  setCachedProviderAccountQuotaForTests("anthropic", a, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", b, { fiveHourPercent: 20, weeklyPercent: 20 });
  setCachedProviderAccountQuotaForTests("anthropic", c, { fiveHourPercent: 50, weeklyPercent: 50 });

  const session = `native-pre-parent-${crypto.randomUUID()}`;
  const sendMsg = async (model: string, agentId?: string) => {
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.0",
        "x-claude-code-session-id": session,
        ...(agentId ? { "x-claude-code-agent-id": agentId } : {}),
      },
      body: JSON.stringify({ model, max_tokens: 32, stream: false, messages: [{ role: "user", content: "turn" }] }),
    }), config, logCtx, { requestId: crypto.randomUUID(), start: Date.now() });
    expect(response.status).toBe(200);
    await response.text();
    return logCtx;
  };

  // 1. Pre-parent subagent hits 429 family-quota on A -> recovers to a sibling Fable seat and pins it.
  const sub1 = await sendMsg("claude-fable-5-2", "sub-1");
  const fableSeat = ids.find(id => formatAnthropicProviderForLog("anthropic", id) === sub1.provider)!;
  const pFable = formatAnthropicProviderForLog("anthropic", fableSeat);
  const otherSeat = ids.find(id => id !== a && id !== fableSeat)!;
  expect(fableSeat).not.toBe(a);
  expect(sub1.poolMove).toEqual({ from: pA, to: pFable, cause: "pool_usage_limit" });

  // 2. count_tokens never binds base affinity; Parent Sonnet binds base affinity to A without wiping Fable seat.
  const countRes = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "claude-cli/2.1.0",
      "x-claude-code-session-id": session,
    },
    body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "count" }] }),
  }), config);
  expect(countRes.status).toBe(200);
  await countRes.text();
  expect(hasAnthropicSessionBinding(session, "claude-sonnet-4-5")).toBe(false);
  expect(anthropicRoutingFor("anthropic").hasAnthropicSessionBinding(session, "claude-fable-5-2")).toBe(true);
  const parentSonnet = await sendMsg("claude-sonnet-4-5");
  expect(parentSonnet.provider).toBe(pA);
  expect(parentSonnet.affinity).toBe("new_bind");

  // 3. Even after fableSeat rises above threshold while otherSeat is lower, sibling subagent stays on fableSeat
  //    and parent Sonnet stays on A until the parent itself hits Fable on A and moves the whole session once.
  setCachedProviderAccountQuotaForTests("anthropic", fableSeat, { fiveHourPercent: 90, weeklyPercent: 90 });
  setCachedProviderAccountQuotaForTests("anthropic", otherSeat, { fiveHourPercent: 5, weeklyPercent: 5 });
  const sub2Fable = await sendMsg("claude-fable-5-2", "sub-2");
  expect(sub2Fable.provider).toBe(pFable);
  expect(sub2Fable.affinity).toBe("reused");
  const parentSonnetAgain = await sendMsg("claude-sonnet-4-5");
  expect(parentSonnetAgain.provider).toBe(pA);
  expect(parentSonnetAgain.affinity).toBe("reused");
  const pOther = formatAnthropicProviderForLog("anthropic", otherSeat);
  const parentFable = await sendMsg("claude-fable-5-2");
  expect(parentFable.provider).toBe(pOther);
  expect(parentFable.poolMove).toEqual({ from: pA, to: pOther, cause: "pool_usage_limit" });
  const parentSonnetAfterMove = await sendMsg("claude-sonnet-4-5");
  expect(parentSonnetAfterMove.provider).toBe(pOther);
  expect(parentSonnetAfterMove.affinity).toBe("reused");

  // 4. Pre-parent 5h detour origin also survives parent's first base bind.
  const detourSession = `pre-parent-5h-${crypto.randomUUID()}`;
  const sub5h = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: detourSession,
    model: "claude-sonnet-4-5",
    candidateAccountId: b,
    previousAccountId: a,
    expectedRecoverySelection: captureOAuthAccountSelection("anthropic"),
    expectedRecoveryRouteDecision: null,
    recoveryStatus: 429,
    recoveryHeaders: new Headers({ "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "60" }),
    readOnlyAffinity: true,
    allowFamilyAffinityBind: true,
    recordDetour: true,
    detourAgentId: "sub-5h",
  });
  expect(sub5h.poolMove).toEqual({ fromAccountId: a, cause: "pool_usage_limit" });
  bindAnthropicSessionAffinity(detourSession, a);
  expect(resolveAnthropicAccountForSession(detourSession, config, Date.now(), null, "claude-sonnet-4-5", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-5h",
  })).toMatchObject({ accountId: a, reason: "affinity", poolMove: { fromAccountId: b, cause: "pool_usage_limit" } });
});

test("commitAnthropicSelectionRouting serve keeps base unbound across pre-parent family detour/retire, and Turn-1 release preserves family/detour state", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "round-robin", autoSwitchThreshold: 80 });
  const now = Date.now();
  const session = `serve-pre-parent-${crypto.randomUUID()}`;

  // Seed startup manualPreference elsewhere so place/serve commits behave as a steady pool.
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: "seed-rr", model: "claude-sonnet-4-5", intent: "place",
  })).not.toBeNull();

  // 1. Pre-parent Fable -> B detours transiently to C: serve commit must NOT promote C to baseAffined.
  bindAnthropicFamilyAffinity(session, "claude-fable-5-2", b!, now);
  expect(await promoteAnthropicActiveAccount(c!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: session, model: "claude-fable-5-2", intent: "serve", reason: "round-robin",
  })).not.toBeNull();
  expect(hasAnthropicSessionBinding(session, "claude-sonnet-4-5")).toBe(false);
  expect(resolveAnthropicAccountForSession(session, config, now + 1, null, "claude-fable-5-2", { readOnly: true }).accountId).toBe(b!);

  // 2. Pre-parent Fable retires (familyAffinityBind: true): serve commit re-pins Fable -> C without binding baseAffined.
  setCachedProviderAccountQuotaForTests("anthropic", b!, {
    fiveHourPercent: 10,
    weeklyPercent: 10,
    customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  expect(await promoteAnthropicActiveAccount(c!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: session, model: "claude-fable-5-2", intent: "serve", familyAffinityBind: true,
  })).not.toBeNull();
  expect(hasAnthropicSessionBinding(session, "claude-sonnet-4-5")).toBe(false);
  expect(resolveAnthropicAccountForSession(session, config, now + 2, null, "claude-fable-5-2", { readOnly: true }).accountId).toBe(c!);

  // 3. Parent Turn 1 places base -> A while C detours briefly -> releaseUnconfirmed preserves Fable -> C and detour origin.
  const detourSel = resolveAnthropicAccountForSession(session, config, now + 3, null, "claude-fable-5-2", { readOnly: true });
  expect(detourSel.accountId).toBe(c!);
  anthropicRoutingFor("anthropic").recordAnthropicDetourOrigin(session, a!, c!, "pool_transient_detour", "claude-sonnet-4-5", now + 3, "agent-detour");
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: session, model: "claude-sonnet-4-5", intent: "place",
  })).not.toBeNull();
  expect(anthropicRoutingFor("anthropic").releaseUnconfirmedAnthropicSessionAffinity(session, a!)).toBe(true);
  expect(hasAnthropicSessionBinding(session, "claude-sonnet-4-5")).toBe(false);
  expect(hasAnthropicSessionBinding(session, "claude-fable-5-2")).toBe(true);
  expect(resolveAnthropicAccountForSession(session, config, now + 4, null, "claude-fable-5-2", { readOnly: true })).toMatchObject({
    accountId: c!, reason: "affinity",
  });
  bindAnthropicSessionAffinity(session, a!, now + 5);
  expect(resolveAnthropicAccountForSession(session, config, now + 6, null, "claude-sonnet-4-5", {
    readOnly: true, recordDetour: true, detourAgentId: "agent-detour",
  })).toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: c!, cause: "pool_transient_detour" } });
});

test("non-Fable 7d_oi refusal records detour instead of family bind, and retired family seat does not block manualPreference", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "fill-first", autoSwitchThreshold: 80 });
  const now = Date.now();
  const nonFableSession = `non-fable-7doi-${crypto.randomUUID()}`;

  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 20, weeklyPercent: 20 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 30, weeklyPercent: 30 });

  const recovery = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: nonFableSession,
    model: "claude-sonnet-4-5",
    candidateAccountId: b!,
    previousAccountId: a!,
    expectedRecoverySelection: captureOAuthAccountSelection("anthropic"),
    expectedRecoveryRouteDecision: null,
    recoveryStatus: 429,
    recoveryHeaders: new Headers({ "anthropic-ratelimit-unified-7d_oi-status": "rejected" }),
    readOnlyAffinity: true,
    allowFamilyAffinityBind: true,
    recordDetour: true,
    detourAgentId: "sub-sonnet",
  });
  expect(recovery.snapshot.accountId).toBe(b!);
  expect(hasAnthropicSessionBinding(nonFableSession, "claude-sonnet-4-5")).toBe(false);
  expect(resolveAnthropicAccountForSession(nonFableSession, config, now + 1, null, "claude-sonnet-4-5", {
    readOnly: true,
  }).reason).not.toBe("affinity");

  // Healthy subagent validFamilyAffined wins over manualPreference; retired validFamilyAffined yields to manualPreference.
  const manualSession = `manual-vs-family-${crypto.randomUUID()}`;
  bindAnthropicFamilyAffinity(manualSession, "claude-fable-5-2", b!, now);
  await setActiveAccount("anthropic", c!);
  resetAnthropicRoutingForManualSelection(c!);
  expect(resolveAnthropicAccountForSession(manualSession, config, now + 2, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true,
  })).toMatchObject({
    accountId: b!, reason: "affinity",
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, {
    fiveHourPercent: 10, weeklyPercent: 10, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  expect(resolveAnthropicAccountForSession(manualSession, config, now + 3, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true,
  })).toMatchObject({
    accountId: c!, reason: "manual",
  });
});

test("a subagent keeps its model-family account across a restart, and a retired one stays retired", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "quota", autoSwitchThreshold: 80 });
  const session = "family-restart", fable = "claude-fable-5-2";
  const now = Date.now();
  // The parent's account has no Fable allowance left, so its Fable subagents live on `b`. `c` is the emptiest seat,
  // which is where a subagent with no saved binding would be placed.
  setCachedProviderAccountQuotaForTests("anthropic", a!, { weeklyPercent: 10, customWindows: [{ label: "Fable", scope: "model", percent: 100 }] });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { weeklyPercent: 50, customWindows: [{ label: "Fable", scope: "model", percent: 50 }] });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { weeklyPercent: 1, customWindows: [{ label: "Fable", scope: "model", percent: 1 }] });
  bindAnthropicSessionAffinity(session, a!, now);
  bindAnthropicFamilyAffinity(session, fable, b!, now);
  const subagent = (at: number) => resolveAnthropicAccountForSession(session, config, at, null, fable, { readOnly: true, allowFamilyAffinityBind: true });
  expect(subagent(now + 1)).toMatchObject({ accountId: b!, reason: "affinity" });

  await flushAnthropicSessionAffinity();
  clearAnthropicAccountPoolState();
  expect(subagent(now + 2)).toMatchObject({ accountId: b!, reason: "affinity" });
  expect(resolveAnthropicAccountForSession(session, config, now + 2, null, "claude-sonnet-4-5")).toMatchObject({ accountId: a!, reason: "affinity" });

  // The parent moving to another account drops the override, and the restart must not bring it back.
  bindAnthropicSessionAffinity(session, c!, now + 3);
  await flushAnthropicSessionAffinity();
  clearAnthropicAccountPoolState();
  expect(subagent(now + 4)).toMatchObject({ accountId: c!, reason: "affinity" });
});
