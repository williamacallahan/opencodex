/**
 * Which account a session's next request goes to after a commit that did not serve it from its
 * own binding. Each case reads the binding back through the resolver, the way the next request does.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { resolveNativeOAuthBindingForInstance } from "../../../src/server/messages-native-oauth";
import { handleResponses } from "../../../src/server/responses";
import { clearResponseStateForTests, flushResponseState } from "../../../src/responses/state";
import { saveConfig } from "../../../src/config";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { captureOAuthAccountSelection, getAccountCredential, getAccountSet, saveAccountCredential, saveCredential, setActiveAccount, upsertCredentialByEmailSlot, upsertCredentialByIdentity } from "../../../src/oauth/store";
import {
  anthropicRoutingFor, bindAnthropicSessionAffinity, clearAnthropicAccountPoolState, promoteAnthropicActiveAccount,
  recordAnthropicAccount429, resetAnthropicRoutingForManualSelection, resolveAnthropicAccountForSession, type AnthropicCommitIntent,
} from "../../../src/oauth/anthropic-routing";
import { clearPoolRotationState } from "../../../src/codex/pool-rotation";
import { rotateAnthropicAccountOn429 } from "../../helpers/anthropic-shared-quota";
import { anthropicRatePauseUntil } from "../../../src/oauth/anthropic-rate-limit-policy";
import { flushAnthropicSessionAffinity } from "../../../src/oauth/anthropic-session-affinity-store";
import { resolveAnthropicModelRoute, type AnthropicRouteDecision } from "../../../src/oauth/anthropic-model-routes";
import { clearAccountQuotaCache, setCachedProviderAccountQuotaForTests } from "../../../src/providers/quota";
import type { OcxConfig } from "../../../src/types";

const originalHome = process.env.OPENCODEX_HOME;
const SESSION = "session-binding-characterization";
const MINUTE = 60_000;
let home: string;
let clock: ReturnType<typeof spyOn> | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-session-binding-"));
  process.env.OPENCODEX_HOME = home;
  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();
});

afterEach(async () => {
  clock?.mockRestore();
  clock = undefined;
  await flushAnthropicSessionAffinity();
  clearAnthropicAccountPoolState();
  clearPoolRotationState();
  clearAccountQuotaCache();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

async function seed(count: number): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", {
      access: `binding-access-${index}`, refresh: `binding-refresh-${index}`,
      expires: Date.now() + 3_600_000, accountId: `binding-account-${index}`,
    });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

function poolConfig(pool: NonNullable<OcxConfig["anthropicAccountPool"]>): OcxConfig {
  return {
    port: 0, defaultProvider: "anthropic",
    providers: { anthropic: { adapter: "anthropic", baseUrl: "https://anthropic-binding.test", authMode: "oauth", models: ["claude-sonnet-4-5"] } },
    anthropicAccountPool: pool,
  };
}

/** Commit `accountId` for the session the way a request served by it would, without its own binding. */
async function commitFor(accountId: string, config: OcxConfig, options: { model?: string; routeDecision?: AnthropicRouteDecision; intent?: AnthropicCommitIntent } = {}) {
  return promoteAnthropicActiveAccount(accountId, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: SESSION, ...options,
  });
}

// Weekly window, 5-hour window exhausted, weekly usage unknown, bound account idle past the 1 h cache
// lifetime and rate-paused: a detour commit keeps the binding on A. The commit-time threshold clause
// (preservePausedAffinity) reads "weekly usage unknown" as `!hasKnownUsage` and so as under threshold,
// while the resolver's leavesIdle reads the same account through isActiveUnderFillFirstThreshold, whose
// weekly-window check on the exhausted 5-hour window returns false first. With weekly usage known the
// clause is false, so the commit rebinds to B. The resolve below runs after A's 5-hour window reopens,
// so the binding alone, not leavesIdle, decides the answer. A place commit (the resolver left the idle
// account) now binds the account that served, whatever the weekly reading; a serve commit (a detour)
// keeps the surviving binding.
test.each([
  { weekly: "unknown", weeklyPercent: undefined, intent: "serve", binding: "A" },
  { weekly: "unknown", weeklyPercent: undefined, intent: "place", binding: "B" },
  { weekly: "known", weeklyPercent: 50, intent: "place", binding: "B" },
] as const)("weekly window, 5 h exhausted, weekly usage $weekly: a $intent commit after an idle hour leaves the session on $binding", async ({ weeklyPercent, intent, binding }) => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 80, quotaWindow: "weekly" });
  const now = Date.now();
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 100, ...(weeklyPercent === undefined ? {} : { weeklyPercent }) });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 1, weeklyPercent: 30 });
  bindAnthropicSessionAffinity(SESSION, a!, now - 90 * MINUTE);
  recordAnthropicAccount429(config, a!, "30", now);
  const pausedUntil = anthropicRatePauseUntil(a!)!;
  expect(await commitFor(b!, config, { intent })).not.toBeNull();

  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 10, ...(weeklyPercent === undefined ? {} : { weeklyPercent }) });
  expect(resolveAnthropicAccountForSession(SESSION, config, pausedUntil + 1_000).accountId).toBe(binding === "A" ? a! : b!);
});

test("a detour commit that lands after the pause has expired leaves the session bound", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 0 });
  const now = Date.now();
  bindAnthropicSessionAffinity(SESSION, a!, now);
  recordAnthropicAccount429(config, a!, "30", now);
  const pausedUntil = anthropicRatePauseUntil(a!)!;
  // The sibling's credential arrives after the pause is over but inside the 5 minute detour grace.
  clock = spyOn(Date, "now").mockImplementation(() => pausedUntil + 1_000);
  expect(await commitFor(b!, config, { intent: "serve" })).not.toBeNull();
  expect(resolveAnthropicAccountForSession(SESSION, config).accountId).toBe(a!);
});

test("a route-excluded bound account keeps its binding across a commit for a routed account", async () => {
  const ids = await seed(3);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 0, routes: [{ name: "sonnet", match: "claude-sonnet-*", accounts: [ids[1]!, ids[2]!] }] });
  bindAnthropicSessionAffinity(SESSION, ids[0]!);
  const route = resolveAnthropicModelRoute(config, "claude-sonnet-4-5").decision!;
  const routed = resolveAnthropicAccountForSession(SESSION, config, Date.now(), route);
  expect(route.accounts).toContain(routed.accountId!);
  expect(await commitFor(routed.accountId!, config, { routeDecision: route, intent: "serve" })).not.toBeNull();
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: ids[0], reason: "affinity" });
});

// Measured exhaustion of the bound account outranks a recent throttle: the commit rebinds even though
// the bound account was rate-paused moments ago, and even when the request is a serve commit.
test.each([
  { throttled: false, intent: "place" }, { throttled: true, intent: "place" },
  { throttled: false, intent: "serve" }, { throttled: true, intent: "serve" },
] as const)("a $intent commit for a model-exhausted bound account rebinds (earlier throttle: $throttled)", async ({ throttled, intent }) => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 0 });
  const model = "claude-opus-5-5";
  bindAnthropicSessionAffinity(SESSION, a!);
  if (throttled) {
    const start = Date.now();
    recordAnthropicAccount429(config, a!, "0.01", start);
    clock = spyOn(Date, "now").mockImplementation(() => start + 50);
  }
  setCachedProviderAccountQuotaForTests("anthropic", a!, { customWindows: [{ label: "Opus", scope: "model", percent: 100 }] });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10 });
  const selected = resolveAnthropicAccountForSession(SESSION, config, Date.now(), null, model);
  expect(selected.accountId).toBe(b!);
  expect(await commitFor(b!, config, { model, intent })).not.toBeNull();
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 0 });
  expect(resolveAnthropicAccountForSession(SESSION, config, Date.now(), null, model)).toMatchObject({ accountId: b!, reason: "affinity" });
});

test("imported OAuth credentials mint loginId on insert, preserve on refresh, and persist affinity across reload", async () => {
  expect(await upsertCredentialByIdentity("anthropic", {
    access: "imp-access-1", refresh: "imp-refresh-1", expires: Date.now() + 3_600_000, accountId: "imp-acct-1", email: "one@example.test",
  })).toBe("inserted");
  const firstRow = getAccountSet("anthropic")!.accounts[0]!;
  expect(firstRow.loginId).toMatch(/^[0-9a-f-]{36}$/i);
  expect(await upsertCredentialByIdentity("anthropic", {
    access: "imp-access-2", refresh: "imp-refresh-2", expires: Date.now() + 3_600_000, accountId: "imp-acct-1", email: "one@example.test",
  })).toBe("updated");
  expect(getAccountSet("anthropic")!.accounts[0]!.loginId).toBe(firstRow.loginId);
  expect(await upsertCredentialByEmailSlot("anthropic", {
    access: "email-access-1", refresh: "email-refresh-1", expires: Date.now() + 3_600_000, email: "two@example.test",
  }, () => true)).toBe("inserted");
  expect(getAccountSet("anthropic")!.accounts[1]!.loginId).toMatch(/^[0-9a-f-]{36}$/i);

  const config = poolConfig({ enabled: true, autoSwitchThreshold: 0 });
  bindAnthropicSessionAffinity(SESSION, firstRow.id);
  await flushAnthropicSessionAffinity();
  clearAnthropicAccountPoolState();
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: firstRow.id, reason: "affinity" });
});

test("readOnly resolution follows warm parent affinity without touching or mutating it, and unconfirmed Turn-1 binds release cleanly", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 0 });
  const routing = anthropicRoutingFor("anthropic");
  expect(await commitFor(a!, config, { intent: "place" })).not.toBeNull();
  expect(resolveAnthropicAccountForSession(SESSION, config, Date.now(), null, undefined, { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity" });
  expect(routing.releaseUnconfirmedAnthropicSessionAffinity(SESSION, a!)).toBe(true);
  expect(resolveAnthropicAccountForSession(SESSION, config).reason).not.toBe("affinity");

  // Once confirmed on 2xx (or directly bound), releaseUnconfirmedAnthropicSessionAffinity is a no-op.
  expect(await commitFor(b!, config, { intent: "place" })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(SESSION, b!);
  expect(routing.releaseUnconfirmedAnthropicSessionAffinity(SESSION, b!)).toBe(false);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, reason: "affinity" });

  // A Turn-1 detour (e.g. 529 retry from a -> b) rebinds to the seat that answered 200.
  const detourSession = `${SESSION}-detour-rebind`;
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: detourSession, intent: "place",
  })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(detourSession, b!);
  expect(resolveAnthropicAccountForSession(detourSession, config)).toMatchObject({ accountId: b!, reason: "affinity" });
  expect(routing.releaseUnconfirmedAnthropicSessionAffinity(detourSession, a!)).toBe(false);
});

test("parent model-family exhaustion moves the whole session once while subagents isolate per-family bindings", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 0 });
  const now = Date.now();
  bindAnthropicSessionAffinity(SESSION, a!, now);
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 20,
    customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });

  // Subagent isolates on a per-family override without moving parent base affinity.
  const subPick = resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true,
  });
  expect(subPick).toMatchObject({
    accountId: b!,
    detour: true,
    familyAffinityBind: true,
    poolMove: { fromAccountId: a!, cause: "pool_usage_limit" },
  });
  expect(resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity" });

  // Parent Fable exhaustion moves and rebinds the whole session (no family detour) so Sonnet follows to b.
  const fablePick = resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2");
  expect(fablePick).toMatchObject({
    accountId: b!,
    reason: "lowest-usage",
    poolMove: { fromAccountId: a!, cause: "pool_usage_limit" },
  });
  expect(fablePick.detour).toBeUndefined();
  expect(fablePick.familyAffinityBind).toBeUndefined();
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  expect(resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5"))
    .toMatchObject({ accountId: b!, reason: "affinity" });

  // Account-wide 5-hour exhaustion on b also moves and rebinds the whole session back to a.
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 100, weeklyPercent: 20 });
  const wholeMove = resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5");
  expect(wholeMove.accountId).toBe(a!);
  expect(wholeMove.detour).toBeUndefined();
  expect(wholeMove.poolMove).toEqual({ fromAccountId: b!, cause: "pool_usage_limit" });
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 0, weeklyPercent: 0 });
  expect(resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5"))
    .toMatchObject({ accountId: a!, reason: "affinity" });
});

test("idle over-threshold move attaches pool_usage_limit provenance even past the cache lifetime", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 80, quotaWindow: "five-hour" });
  const now = Date.now();
  // Seed Turn-1 placement so startup manualPreference is consumed as in a real multi-turn pool.
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), { config, sessionKey: "seed-turn-1", model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 90 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10 });
  bindAnthropicSessionAffinity(SESSION, a!, now - 90 * MINUTE);
  const pick = resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5");
  expect(pick.accountId).toBe(b!);
  expect(pick.detour).toBeUndefined();
  expect(pick.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });
});

test("transient throttle on family affinity keeps family binding, returning home clears detour, and leavesIdle moves whole session", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, autoSwitchThreshold: 80, quotaWindow: "five-hour" });
  const now = Date.now();
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 10, weeklyPercent: 10 });
  anthropicRoutingFor("anthropic").bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", b!, now);

  // Transient throttle on subagent family override B picks C without clobbering B's family affinity.
  recordAnthropicAccount429(config, b!, "30", now);
  const transientDetour = resolveAnthropicAccountForSession(SESSION, config, now + 1000, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true, recordDetour: true,
  });
  expect(transientDetour.accountId).toBe(c!);
  expect(transientDetour.detour).toBe(true);
  expect(transientDetour.familyAffinityBind).toBeUndefined();
  expect(transientDetour.poolMove).toEqual({ fromAccountId: b!, cause: "pool_transient_detour" });
  const afterCooldown = now + 35_000;
  expect(resolveAnthropicAccountForSession(SESSION, config, afterCooldown, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true,
  })).toMatchObject({ accountId: b!, reason: "affinity", poolMove: { fromAccountId: c!, cause: "pool_transient_detour" } });

  // Subagent returning home to baseAffined A after B retires clears detour without self-looping familyRows.
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", c!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  const returnedHome = resolveAnthropicAccountForSession(SESSION, config, afterCooldown, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true,
  });
  expect(returnedHome.accountId).toBe(a!);
  expect(returnedHome.detour).toBeUndefined();
  expect(returnedHome.familyAffinityBind).toBeUndefined();
  expect(returnedHome.poolMove).toEqual({ fromAccountId: b!, cause: "pool_usage_limit" });

  // leavesIdle whole-session place commit overrides boundFamilyExhausted so base affinity moves cleanly.
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 90, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  bindAnthropicSessionAffinity(SESSION, a!, afterCooldown - 90 * MINUTE);
  const idlePick = resolveAnthropicAccountForSession(SESSION, config, afterCooldown, null, "claude-fable-5-2");
  expect(idlePick.accountId).toBe(b!);
  expect(idlePick.detour).toBeUndefined();
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  expect(resolveAnthropicAccountForSession(SESSION, config, afterCooldown, null, "claude-sonnet-4-5"))
    .toMatchObject({ accountId: b!, reason: "affinity" });
});

test("in-place slot re-login invalidates family affinity, and detour origins isolate per model and readOnly", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true });
  const now = Date.now();
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  const { recordAnthropicDetourOrigin, confirmAnthropicSessionAffinity } = anthropicRoutingFor("anthropic");

  // Per-model detour origins: Opus 2xx does not erase Sonnet's detour return provenance.
  recordAnthropicDetourOrigin(SESSION, a!, b!, "pool_transient_detour", "claude-sonnet-4-5");
  recordAnthropicDetourOrigin(SESSION, a!, b!, "pool_transient_detour", "claude-opus-4-5");
  confirmAnthropicSessionAffinity(SESSION, a!, now, "claude-opus-4-5");
  const readOnlySonnet = resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5", { readOnly: true });
  expect(readOnlySonnet.poolMove).toEqual({ fromAccountId: b!, cause: "pool_transient_detour" });
  expect(resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-opus-4-5").poolMove).toBeUndefined();

  // In-place loginId rotation invalidates subagent familyRows without wiping intact base affinity.
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  anthropicRoutingFor("anthropic").bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", b!, now);
  const prevLoginId = getAccountSet("anthropic")!.accounts.find(account => account.id === b!)!.loginId;
  await saveCredential("anthropic", {
    access: "binding-access-rotated", refresh: "binding-refresh-rotated",
    expires: now + 3_600_000, accountId: "binding-account-1",
  });
  expect(getAccountSet("anthropic")!.accounts.find(account => account.id === b!)!.loginId).not.toBe(prevLoginId);
  const afterRelogin = resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", {
    readOnly: true, allowFamilyAffinityBind: true,
  });
  expect(afterRelogin.poolMove?.fromAccountId).toBe(a!);
});

test("resolveNativeOAuthBindingForInstance records detour origin and poolMove across 529 recovery retries", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true });
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  const { resolveNativeOAuthBindingForInstance } = await import("../../../src/server/messages-native-oauth");
  const selection = captureOAuthAccountSelection("anthropic");
  const detourBinding = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-sonnet-4-5", candidateAccountId: b!, previousAccountId: a!,
    expectedRecoverySelection: selection, expectedRecoveryRouteDecision: null,
  });
  expect(detourBinding.snapshot.accountId).toBe(b!);
  expect(detourBinding.poolMove).toEqual({ fromAccountId: a!, cause: "pool_transient_detour" });
  const returnBinding = resolveAnthropicAccountForSession(SESSION, config, Date.now(), null, "claude-sonnet-4-5", { readOnly: true });
  expect(returnBinding).toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: b!, cause: "pool_transient_detour" } });

  // Multi-hop detour preserves original home account A and returning home clears detour origin.
  const { recordAnthropicDetourOrigin } = anthropicRoutingFor("anthropic");
  recordAnthropicDetourOrigin(SESSION, b!, c!, "pool_transient_detour", "claude-sonnet-4-5");
  expect(resolveAnthropicAccountForSession(SESSION, config, Date.now(), null, "claude-sonnet-4-5", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: c!, cause: "pool_transient_detour" } });
  recordAnthropicDetourOrigin(SESSION, c!, a!, "pool_transient_detour", "claude-sonnet-4-5");
  expect(resolveAnthropicAccountForSession(SESSION, config, Date.now(), null, "claude-sonnet-4-5", { readOnly: true }).poolMove)
    .toBeUndefined();

  // Retiring familyRows preserves poolMove in single-pass resolveNativeOAuthBindingForInstance,
  // same-account session affinity bind preserves surviving families, and self-loop family bind is suppressed.
  const now = Date.now();
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  anthropicRoutingFor("anthropic").confirmAnthropicSessionAffinity(SESSION, a!, now);
  anthropicRoutingFor("anthropic").bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", b!, now);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: b!, reason: "affinity" });
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  const retiredReturn = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", readOnlyAffinity: true, allowFamilyAffinityBind: true,
  });
  expect(retiredReturn.snapshot.accountId).toBe(a!);
  expect(retiredReturn.poolMove).toEqual({ fromAccountId: b!, cause: "pool_usage_limit" });

  // Under round-robin strategy, skipStoreCommit is false for detour picks yet recovery still records detourOrigin.
  const rrConfig = poolConfig({ enabled: true, strategy: "round-robin" });
  const rrSel = captureOAuthAccountSelection("anthropic");
  const rrDetour = await resolveNativeOAuthBindingForInstance("anthropic", rrConfig, {
    sessionKey: SESSION, model: "claude-sonnet-4-5", candidateAccountId: c!, previousAccountId: a!,
    expectedRecoverySelection: rrSel, expectedRecoveryRouteDecision: null,
  });
  expect(rrDetour.poolMove).toEqual({ fromAccountId: a!, cause: "pool_transient_detour" });
  expect(resolveAnthropicAccountForSession(SESSION, rrConfig, Date.now(), null, "claude-sonnet-4-5", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: c!, cause: "pool_transient_detour" } });
});

test("subagent readOnlyAffinity preserves detour provenance per agentId while leaving parent affinity and count_tokens read-only", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true });
  const now = Date.now();
  const routing = anthropicRoutingFor("anthropic");
  expect(await commitFor(a!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  const selection = captureOAuthAccountSelection("anthropic");

  // count_tokens (readOnlyAffinity without recordDetour) never records detour origins.
  const countTokensDetour = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", candidateAccountId: b!, previousAccountId: a!,
    expectedRecoverySelection: selection, expectedRecoveryRouteDecision: null,
    readOnlyAffinity: true,
  });
  expect(countTokensDetour.poolMove).toEqual({ fromAccountId: a!, cause: "pool_transient_detour" });
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", { readOnly: true }).poolMove).toBeUndefined();

  // A real subagent turn detours a -> b via 529 recovery with isolated agentId provenance.
  const subDetour = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", candidateAccountId: b!, previousAccountId: a!,
    expectedRecoverySelection: selection, expectedRecoveryRouteDecision: null,
    readOnlyAffinity: true, recordDetour: true, detourAgentId: "sub-1",
  });
  expect(subDetour.poolMove).toEqual({ fromAccountId: a!, cause: "pool_transient_detour" });

  // Concurrent parent 2xx and sibling subagent detour on a! do not erase sub-1's detour provenance.
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now, "claude-fable-5-2");
  routing.recordAnthropicDetourOrigin(SESSION, a!, c!, "pool_transient_detour", "claude-fable-5-2", now, "sub-2");
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now, "claude-fable-5-2", "sub-2");

  const sub1Return = routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-1",
  });
  expect(sub1Return).toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: b!, cause: "pool_transient_detour" } });
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", { readOnly: true }).poolMove).toBeUndefined();

  // Subagent 2xx confirmation clears only sub-1 without clearing parent's warm seat.
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now, "claude-fable-5-2", "sub-1");
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-1",
  }).poolMove).toBeUndefined();

  // Subagent 429 family-quota inline recovery preserves pool_usage_limit return provenance B -> A when A resets.
  const fableRecovery = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", candidateAccountId: b!, previousAccountId: a!,
    expectedRecoverySelection: selection, expectedRecoveryRouteDecision: null,
    recoveryStatus: 429,
    recoveryHeaders: new Headers({ "anthropic-ratelimit-unified-7d_oi-status": "rejected", "retry-after": "60" }),
    readOnlyAffinity: true, recordDetour: true, detourAgentId: "sub-family-429",
  });
  expect(fableRecovery.snapshot.accountId).toBe(b!);
  expect(fableRecovery.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-family-429",
  })).toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: b!, cause: "pool_usage_limit" } });

  // Whole-account quota exhaustion on initial subagent dispatch also preserves pool_usage_limit return provenance B -> A.
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 100, weeklyPercent: 20 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  const acctDetour = routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-acct-quota",
  });
  expect(acctDetour.accountId).toBe(b!);
  expect(acctDetour.detour).toBeUndefined();
  expect(acctDetour.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 10, weeklyPercent: 10 });
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-sonnet-4-5", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-acct-quota",
  })).toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: b!, cause: "pool_usage_limit" } });

  // Subagent dispatch retiring familyRows[b] back to baseAffined[a] leaves familyRows on b and records b -> a return provenance.
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "serve" })).not.toBeNull();
  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", b!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  const familyRetireSub = routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-fam-retire",
  });
  expect(familyRetireSub.accountId).toBe(a!);
  expect(familyRetireSub.poolMove).toEqual({ fromAccountId: b!, cause: "pool_usage_limit" });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-fam-retire",
  })).toMatchObject({ accountId: b!, reason: "affinity", poolMove: { fromAccountId: a!, cause: "pool_usage_limit" } });

  // Empty-string agentId behaves identically to parent (undefined) for both confirmAnthropicSessionAffinity and detourOrigins.
  routing.recordAnthropicDetourOrigin(SESSION, b!, c!, "pool_transient_detour", "claude-fable-5-2", now, "");
  routing.confirmAnthropicSessionAffinity(SESSION, b!, now, undefined, "");
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", { readOnly: true }).poolMove).toBeUndefined();
});

test("subagent 429 recovery keeps family binding for family quota and detourOrigins for 5h quota", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true });
  const now = Date.now();
  const routing = anthropicRoutingFor("anthropic");
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  const selection = captureOAuthAccountSelection("anthropic");

  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 10, weeklyPercent: 10 });
  const subFamilyBindRecovery = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", candidateAccountId: c!, previousAccountId: a!,
    expectedRecoverySelection: selection, expectedRecoveryRouteDecision: null,
    recoveryStatus: 429,
    recoveryHeaders: new Headers({ "anthropic-ratelimit-unified-7d_oi-status": "rejected", "retry-after": "60" }),
    readOnlyAffinity: true, allowFamilyAffinityBind: true, recordDetour: true, detourAgentId: "sub-family-bind-429",
  });
  expect(subFamilyBindRecovery.snapshot.accountId).toBe(c!);
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: c!, reason: "affinity" });
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-sonnet-4-5", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity" });

  setCachedProviderAccountQuotaForTests("anthropic", a!, { fiveHourPercent: 20, weeklyPercent: 20 });
  const recoveryNow = now + 2;
  const sub5hRecovery = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-sonnet-4-5", candidateAccountId: b!, previousAccountId: a!,
    expectedRecoverySelection: selection, expectedRecoveryRouteDecision: null,
    recoveryStatus: 429,
    recoveryHeaders: new Headers({ "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "60" }),
    readOnlyAffinity: true, allowFamilyAffinityBind: true, recordDetour: true, detourAgentId: "sub-5h-429",
  });
  expect(sub5hRecovery.snapshot.accountId).toBe(b!);
  expect(sub5hRecovery.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });
  expect(routing.resolveAnthropicAccountForSession(SESSION, config, recoveryNow, null, "claude-sonnet-4-5", {
    readOnly: true, recordDetour: true, detourAgentId: "sub-5h-429",
  })).toMatchObject({ accountId: a!, reason: "affinity", poolMove: { fromAccountId: b!, cause: "pool_usage_limit" } });
});

test("429 quota cooldown on familyRows preserves pool_usage_limit, lets subagents retire/pin familyRows, and flags unusable seats", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "fill-first", autoSwitchThreshold: 80, stickyLimit: 1 });
  const now = Date.now();
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 15, weeklyPercent: 15 });

  // Main session owns `a` and subagent Fable family binding sits on `b`.
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  anthropicRoutingFor("anthropic").bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", b!, now);
  expect(resolveAnthropicAccountForSession(SESSION, config, now, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: b!, reason: "affinity" });

  // Usage-limit 429 cools `b`, and even if `familyRows` still points at `b` (`stillUsable === false`),
  // count_tokens readOnly must NOT drop `pool_usage_limit` or downgrade to `transient`.
  expect(recordAnthropicAccount429(config, b!, "120", now, new Headers({ "anthropic-ratelimit-unified-5h-status": "rejected" }))).toBe(true);
  anthropicRoutingFor("anthropic").bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", b!, now);
  const countTokensPick = resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-fable-5-2", { readOnly: true });
  expect(countTokensPick).toMatchObject({
    accountId: c!, detour: true, familyAffinityBind: true,
    poolMove: { fromAccountId: b!, cause: "pool_usage_limit" },
  });
  const { describeAnthropicSelectionAffinity } = await import("../../../src/server/request-log-account-rotation");
  expect(describeAnthropicSelectionAffinity(countTokensPick, c!, true)).toEqual({
    affinity: "detour", affinityReason: "quota_headroom",
  });

  // Subagent (`readOnly: true, allowFamilyAffinityBind: true`) retires exhausted `b` and pins `c` without moving base affinity `a`.
  const { resolveNativeOAuthBindingForInstance } = await import("../../../src/server/messages-native-oauth");
  const subBinding = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", readOnlyAffinity: true, allowFamilyAffinityBind: true,
  });
  expect(subBinding.snapshot.accountId).toBe(c!);
  expect(subBinding.affinityMove).toBe("detour");
  expect(subBinding.affinityReason).toBe("quota_headroom");
  expect(subBinding.poolMove).toEqual({ fromAccountId: b!, cause: "pool_usage_limit" });

  // Next Fable turn reuses pinned `c` directly while Sonnet stays on untouched parent seat `a`.
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 2, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: c!, reason: "affinity" });
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 2, null, "claude-sonnet-4-5", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity" });

  // An expired unrefreshable local-cli family seat (`reason: "credential"`) sets `unusable: true` and never masquerades as transient.
  await setActiveAccount("anthropic", a!);
  const credC = getAccountCredential("anthropic", c!)!;
  expect(await saveAccountCredential("anthropic", c!, { ...credC, source: "local-cli", expires: 0 })).toBe(true);
  const unusablePick = resolveAnthropicAccountForSession(SESSION, config, now + 3, null, "claude-fable-5-2", { readOnly: true });
  expect(unusablePick).toMatchObject({ accountId: a!, unusable: true });
  expect(unusablePick.poolMove).toBeUndefined();
  expect(describeAnthropicSelectionAffinity(unusablePick, unusablePick.accountId!, true)).toEqual({
    affinity: "rebound", affinityReason: "unusable",
  });
});

test("subagent family detour binds missing family affinity without moving base affinity, while count_tokens stays read-only", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "fill-first", autoSwitchThreshold: 80, quotaWindow: "max-utilization" });
  const now = Date.now();
  const { resolveNativeOAuthBindingForInstance } = await import("../../../src/server/messages-native-oauth");
  // Bind parent session to A, then advance store active to B as in production fill-first.
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  expect(await promoteAnthropicActiveAccount(b!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: "other-session", model: "claude-sonnet-4-5", intent: "place",
  })).not.toBeNull();
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 70,
    customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 19, weeklyPercent: 78 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 20, weeklyPercent: 23 });

  // count_tokens (allowFamilyAffinityBind: false) never binds family affinity.
  const countBinding = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", readOnlyAffinity: true, allowFamilyAffinityBind: false,
  });
  expect(countBinding.snapshot.accountId).toBe(b!);
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 85, weeklyPercent: 78 });
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 1000, null, "claude-fable-5-2", { readOnly: true }).accountId).toBe(c!);

  // Restore B under threshold: a real subagent (allowFamilyAffinityBind: true) binds Fable -> B
  // without mutating base affinity (A) or the active pointer.
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 19, weeklyPercent: 78 });
  const subagentBinding = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", readOnlyAffinity: true, allowFamilyAffinityBind: true,
  });
  expect(subagentBinding.snapshot.accountId).toBe(b!);

  // Even after B crosses the 80% threshold, sibling subagents and the parent stay pinned on B for Fable,
  // while Sonnet stays pinned on A.
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 85, weeklyPercent: 78 });
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 2000, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: b!, reason: "affinity" });
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 2000, null, "claude-sonnet-4-5", { readOnly: true }))
    .toMatchObject({ accountId: a!, reason: "affinity" });

  // A concurrent racing bind for another account preserves the healthy recent family seat B,
  // but once B's Fable window is exhausted, C replaces it cleanly.
  const { bindAnthropicFamilyAffinity } = anthropicRoutingFor("anthropic");
  bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", c!, now + 2500);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 2600, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: b!, reason: "affinity" });

  setCachedProviderAccountQuotaForTests("anthropic", b!, {
    fiveHourPercent: 85, weeklyPercent: 78,
    customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", c!, now + 3000);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 3100, null, "claude-fable-5-2", { readOnly: true }))
    .toMatchObject({ accountId: c!, reason: "affinity" });
});

test("strategy quota reroutes parent session off Fable-exhausted seat to highest-headroom seat and rolls back unconfirmed moves before 2xx", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "quota", autoSwitchThreshold: 80, quotaWindow: "max-utilization" });
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  // Confirm initial binding on `a`, and make `b` active under threshold (70% < 80%) with less headroom than `c` (20%).
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now);
  await setActiveAccount("anthropic", b!);
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 30,
    customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 25, weeklyPercent: 70 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 15, weeklyPercent: 20 });

  // Rerouting under strategy "quota" skips active seat `b` (< threshold) and chooses `c` (most headroom).
  const reroute = resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-fable-5-2");
  expect(reroute.accountId).toBe(c!);
  expect(reroute.reason).toBe("lowest-usage");
  expect(reroute.detour).toBeUndefined();
  expect(reroute.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });

  // Unconfirmed whole-session move `a -> b -> c` restores `a` (not `b`) if released before any 2xx.
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  expect(await commitFor(c!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  expect(routing.releaseUnconfirmedAnthropicSessionAffinity(SESSION, c!)).toBe(true);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 2, null, "claude-sonnet-4-5"))
    .toMatchObject({ accountId: a!, reason: "affinity" });

  // Pre-existing subagent family binding on `b` is ignored by parent turns and passes nativeOAuthBindingIsCurrent.
  routing.bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", b!, now + 3);
  const parentBinding = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2",
  });
  expect(parentBinding.snapshot.accountId).toBe(c!);
  expect(parentBinding.poolMove).toEqual({ fromAccountId: a!, cause: "pool_usage_limit" });
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 4, null, "claude-sonnet-4-5"))
    .toMatchObject({ accountId: c!, reason: "affinity" });
});

test("strict subagent count_tokens preserves bound family seat without 409 while parent count_tokens ignores familyRows", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "quota", autoSwitchThreshold: 80, quotaWindow: "max-utilization" });
  config.providers.anthropic!.models = ["claude-sonnet-4-5", "claude-fable-5-2"];
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now);
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 30,
    customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 20 });
  setCachedProviderAccountQuotaForTests("anthropic", c!, { fiveHourPercent: 10, weeklyPercent: 10 });
  routing.bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", b!, now + 1);

  const subCount = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", readOnlyAffinity: true, allowFamilyAffinityBind: false,
  });
  expect(subCount.snapshot.accountId).toBe(b!);
  expect(subCount.subagentFamily).toBe(true);
  expect(subCount.requiresAffinity).toBe(true);

  const parentCount = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-fable-5-2", readOnlyAffinity: true, allowFamilyAffinityBind: false, ignoreFamilyAffinity: true,
  });
  expect(parentCount.snapshot.accountId).toBe(c!);
  expect(parentCount.subagentFamily).toBeUndefined();
});

test("clearAnthropicSessionAffinityForAccount restores valid prior base binding and blocks replaced loginFence or cleared A", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig({ enabled: true, strategy: "quota", autoSwitchThreshold: 80 });
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();

  // Case 1: B fails via clearAnthropicSessionAffinityForAccount(B) -> restores confirmed A.
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now);
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 30,
    customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  routing.clearAnthropicSessionAffinityForAccount(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-sonnet-4-5"))
    .toMatchObject({ accountId: a!, reason: "affinity" });

  // Case 2: Re-login of A updates A's loginFence, so clearing unconfirmed B does NOT reattach to A's new login.
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  await saveCredential("anthropic", {
    access: "binding-access-a-relogin", refresh: "binding-refresh-a-relogin",
    expires: now + 3_600_000, accountId: "binding-account-0",
  });
  routing.clearAnthropicSessionAffinityForAccount(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 2, null, "claude-sonnet-4-5").reason).not.toBe("affinity");

  // Case 3: Clearing A while unconfirmed B is pending strips previousBinding so later failure on B cannot restore A.
  const sess2 = `${SESSION}-cleared-a`;
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: sess2, model: "claude-sonnet-4-5", intent: "place",
  })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(sess2, a!, now + 3);
  expect(await promoteAnthropicActiveAccount(b!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: sess2, model: "claude-fable-5-2", intent: "place",
  })).not.toBeNull();
  routing.clearAnthropicSessionAffinityForAccount(a!);
  expect(routing.releaseUnconfirmedAnthropicSessionAffinity(sess2, b!)).toBe(true);
  expect(resolveAnthropicAccountForSession(sess2, config, now + 4, null, "claude-sonnet-4-5").reason).not.toBe("affinity");
});

test("Responses non-2xx and thrown upstream errors roll back unconfirmed whole-session move back to prior confirmed account", async () => {
  const releaseSpendHome = acquireOwnedSpendHome();
  try {
    const [a, b] = await seed(2);
    const now = Date.now();
    const routing = anthropicRoutingFor("anthropic");
    let mode: "500" | "throw" = "500";
    const config = poolConfig({ enabled: true, strategy: "quota", autoSwitchThreshold: 80 });
    config.providers.anthropic = {
      adapter: "anthropic", baseUrl: "https://anthropic-binding.test", authMode: "oauth",
      models: ["claude-sonnet-4-5", "claude-fable-5-2"],
      fetch: (async () => {
        if (mode === "throw") throw new Error("synthetic network failure");
        return Response.json({ type: "error", error: { type: "api_error", message: "boom" } }, { status: 500 });
      }) as unknown as typeof fetch,
    } as typeof config.providers.anthropic & { fetch: typeof fetch };
    saveConfig(config);

    expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
    routing.confirmAnthropicSessionAffinity(SESSION, a!, now);
    setCachedProviderAccountQuotaForTests("anthropic", a!, {
      fiveHourPercent: 20, weeklyPercent: 30,
      customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
    });
    setCachedProviderAccountQuotaForTests("anthropic", b!, { fiveHourPercent: 10, weeklyPercent: 10 });

    const req = () => new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "x-claude-code-session-id": SESSION },
      body: JSON.stringify({ model: "anthropic/claude-fable-5-2", input: "hi", stream: false }),
    });
    const res500 = await handleResponses(req(), config, { model: "claude-fable-5-2", provider: "anthropic" });
    expect(res500.status).toBe(500);
    expect(resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-sonnet-4-5"))
      .toMatchObject({ accountId: a!, reason: "affinity" });

    mode = "throw";
    const resThrow = await handleResponses(req(), config, { model: "claude-fable-5-2", provider: "anthropic" });
    expect(resThrow.ok).toBe(false);
    expect(resThrow.status).toBeGreaterThanOrEqual(500);
    expect(resolveAnthropicAccountForSession(SESSION, config, now + 2, null, "claude-sonnet-4-5"))
      .toMatchObject({ accountId: a!, reason: "affinity" });
  } finally {
    await flushResponseState();
    clearResponseStateForTests();
    releaseSpendHome();
  }
});

test("parent recovery honors eligible manualPreference, preserves fallback manualPreference, and skips RR detour store commit", async () => {
  clearPoolRotationState();
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "round-robin", autoSwitchThreshold: 80, stickyLimit: 1 });
  const now = Date.now();
  const routing = anthropicRoutingFor("anthropic");

  // Confirm SESSION on `a`, then set manualPreference -> `c`.
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now);
  await setActiveAccount("anthropic", c!);
  resetAnthropicRoutingForManualSelection(c!);

  // 429 recovery picks eligible manualPreference `c` over sibling `b`, and non-manual fallback `b` skips store commit.
  expect(rotateAnthropicAccountOn429(config, a!, "30", SESSION)).toBe(c!);
  await setActiveAccount("anthropic", c!);
  resetAnthropicRoutingForManualSelection(c!);
  const binding = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: SESSION, model: "claude-sonnet-4-5", candidateAccountId: b!, previousAccountId: a!,
    expectedRecoverySelection: captureOAuthAccountSelection("anthropic"), expectedRecoveryRouteDecision: null,
  });
  expect(binding.snapshot.accountId).toBe(b!);
  expect(captureOAuthAccountSelection("anthropic")?.accountId).toBe(c!);
  expect(resolveAnthropicAccountForSession("unbound-manual-check", config, now + 1)).toMatchObject({ accountId: c!, reason: "manual" });
});

test("round-robin transient detour skips store commit and does not advance the RR ring", async () => {
  clearPoolRotationState();
  const [a, , c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "round-robin", autoSwitchThreshold: 80, stickyLimit: 1 });
  const now = Date.now();
  expect(await promoteAnthropicActiveAccount(c!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: "consume-manual", model: "claude-sonnet-4-5", intent: "place",
  })).not.toBeNull();
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: "seed-rr-cursor", model: "claude-sonnet-4-5", reason: "round-robin", intent: "place",
  })).not.toBeNull();
  const expectedNext = resolveAnthropicAccountForSession("peek-next-rr", config, now + 1, null, "claude-sonnet-4-5", { readOnly: true }).accountId;
  bindAnthropicSessionAffinity("rr-detour-session", a!, now + 1);
  recordAnthropicAccount429(config, a!, "30", now + 1);
  const detour = await resolveNativeOAuthBindingForInstance("anthropic", config, {
    sessionKey: "rr-detour-session", model: "claude-sonnet-4-5",
  });
  expect(detour.snapshot.accountId).not.toBe(a!);
  expect(captureOAuthAccountSelection("anthropic")?.accountId).toBe(a!);
  expect(resolveAnthropicAccountForSession("peek-next-rr", config, now + 2, null, "claude-sonnet-4-5", { readOnly: true }).accountId).toBe(expectedNext);
});

test("parent intent serve recovery binds base past surviving subagent familyRows, and unconfirmed rollback preserves familyRows/detourOrigins", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig({ enabled: true, strategy: "quota", autoSwitchThreshold: 80 });
  const now = Date.now();
  const routing = anthropicRoutingFor("anthropic");
  expect(await commitFor(a!, config, { model: "claude-sonnet-4-5", intent: "place" })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(SESSION, a!, now);
  routing.bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", c!, now);
  routing.recordAnthropicDetourOrigin(SESSION, a!, c!, "pool_transient_detour", "claude-sonnet-4-5", now, "agent-detour");

  // Unconfirmed move `a -> b` then rollback preserves both subagent familyRows (`c`) and detourOrigins (`c -> a`) until 2xx confirmation.
  setCachedProviderAccountQuotaForTests("anthropic", a!, {
    fiveHourPercent: 20, weeklyPercent: 30, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  expect(routing.releaseUnconfirmedAnthropicSessionAffinity(SESSION, b!)).toBe(true);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-fable-5-2", { readOnly: true })).toMatchObject({ accountId: c!, reason: "affinity" });
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 1, null, "claude-sonnet-4-5", {
    readOnly: true, recordDetour: true, detourAgentId: "agent-detour",
  })).toMatchObject({ accountId: a!, poolMove: { fromAccountId: c!, cause: "pool_transient_detour" } });

  // Confirmed 2xx clears stale familyRows/detourOrigins; afterwards clearAnthropicSessionAffinityForAccount(a) + ignoreFamilyAffinity binds serve recovery -> b.
  expect(await commitFor(b!, config, { model: "claude-fable-5-2", intent: "place" })).not.toBeNull();
  routing.confirmAnthropicSessionAffinity(SESSION, b!, now + 2, "claude-fable-5-2");
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 3, null, "claude-fable-5-2", { readOnly: true }).accountId).toBe(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 3, null, "claude-sonnet-4-5", {
    readOnly: true, recordDetour: true, detourAgentId: "agent-detour",
  }).poolMove).toBeUndefined();

  routing.bindAnthropicFamilyAffinity(SESSION, "claude-fable-5-2", c!, now + 3);
  routing.clearAnthropicSessionAffinityForAccount(b!);
  expect(await promoteAnthropicActiveAccount(a!, captureOAuthAccountSelection("anthropic"), {
    config, sessionKey: SESSION, model: "claude-fable-5-2", intent: "serve", ignoreFamilyAffinity: true,
  })).not.toBeNull();
  expect(resolveAnthropicAccountForSession(SESSION, config, now + 4, null, "claude-sonnet-4-5")).toMatchObject({ accountId: a!, reason: "affinity" });
});
