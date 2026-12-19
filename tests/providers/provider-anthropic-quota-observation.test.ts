/**
 * A pool account read as spent gets no request, so its reading cannot change until the window
 * resets even when upstream restores it earlier. `POST /api/oauth/accounts/quota-observations`
 * takes the reading another reader measured for it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { captureConfigGeneration } from "../../src/lib/state-store-sweeper";
import { ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS, anthropicFamilyQuotaGeneration, anthropicFamilyRejected, observeAnthropicFamilyQuota } from "../../src/oauth/anthropic-model-quota";
import { resolveAnthropicAccountForSession, anthropicRoutingFor, clearAnthropicAccountPoolState } from "../../src/oauth/anthropic-routing";
import { flushAccountQuotaPersistence, readPersistedAccountQuotas } from "../../src/providers/account-quota-disk";
import { clearAccountQuotaCache, getCachedProviderAccountQuota, recordAnthropicAccountQuotaFromHeaders, recordAnthropicAccountQuotaFromHeadersForInstance, recordAnthropicAccountResetGrantObservation, setCachedProviderAccountQuotaForTests } from "../../src/providers/quota/account-cache";
import { isProviderQuotaResetGrantCurrent } from "../../src/providers/quota/anthropic-cedar-ember-parse";
import { handleOauthAccountRoutes } from "../../src/server/management/oauth-account-routes";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const HOUR = 3_600_000;
const SPENT = "spent@example.com";
const config: OcxConfig = {
  port: 0,
  defaultProvider: "anthropic",
  providers: { anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" } },
  anthropicAccountPool: { enabled: true },
};
let home: TempHome;

beforeEach(() => {
  home = createTempHome("ocx-anthropic-quota-observation-");
  clearAnthropicAccountPoolState(); clearAccountQuotaCache();
  // Setup tokens: an email, no refresh grant, so no usage probe can read them.
  const accounts = [["spent-seat", SPENT], ["other-seat", "other@example.com"]].map(([id, email]) => ({
    id, credential: { access: `synthetic-access-${id}`, refresh: "", expires: Date.now() + 24 * HOUR, email },
  }));
  writeFileSync(home.path("auth.json"), JSON.stringify({ anthropic: { activeAccountId: "other-seat", accounts } }), { mode: 0o600 });
});
afterEach(() => { clearAnthropicAccountPoolState(); clearAccountQuotaCache(); home.remove(); });

async function relay(observations: unknown, provider = "anthropic") {
  const req = new Request("http://localhost/api/oauth/accounts/quota-observations", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider, observations }),
  });
  const response = await handleOauthAccountRoutes({ req, url: new URL(req.url), config, deps: {}, principal: "admin-token" } as never);
  if (!response) throw new Error("Missing route");
  const text = await response.text();
  expect(text).not.toContain("example.com");
  return { status: response.status, statuses: (JSON.parse(text).results ?? []).map((result: { status: string }) => result.status) as string[] };
}

function weeklyRefusal(resetAt: number): Headers {
  return new Headers({
    "anthropic-ratelimit-unified-7d-status": "rejected",
    "anthropic-ratelimit-unified-7d-reset": String(Math.floor(resetAt / 1000)),
  });
}

test("a newer relayed reading replaces a spent reading whose window has not reset", async () => {
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", { weeklyPercent: 100, weeklyResetAt, updatedAt: now - 10 * HOUR });

  const relayed = await relay([{ email: " Spent@Example.com ", observedAt: now - 60_000, weeklyPercent: 0, weeklyResetAt }]);

  expect(relayed).toEqual({ status: 200, statuses: ["recorded"] });
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")).toMatchObject({ weeklyPercent: 0, weeklyResetAt, updatedAt: now - 60_000 });
});

test("a reading no newer than the stored one is ignored", async () => {
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", { weeklyPercent: 40, weeklyResetAt, updatedAt: now - 60_000 });

  const relayed = await relay([{ email: SPENT, observedAt: now - HOUR, weeklyPercent: 0, weeklyResetAt }]);

  expect(relayed.statuses).toEqual(["stale"]);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")).toMatchObject({ weeklyPercent: 40, updatedAt: now - 60_000 });
});

test("a reading taken after a weekly refusal lifts its cooldown only when the week reads open", async () => {
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  routing.recordAnthropicAccount429(config, "spent-seat", "72000", now - 10 * HOUR, weeklyRefusal(weeklyResetAt));
  expect(routing.getEligibleAnthropicAccounts()).not.toContain("spent-seat");

  // Measured before the refusal: it describes the account the refusal already superseded.
  await relay([{ email: SPENT, observedAt: now - 11 * HOUR, weeklyPercent: 0, weeklyResetAt }]);
  expect(routing.getEligibleAnthropicAccounts()).not.toContain("spent-seat");
  await relay([{ email: SPENT, observedAt: now - 2 * HOUR, weeklyPercent: 100, weeklyResetAt }]);
  expect(routing.getEligibleAnthropicAccounts()).not.toContain("spent-seat");

  expect((await relay([{ email: SPENT, observedAt: now - 60_000, weeklyPercent: 3, weeklyResetAt }])).statuses).toEqual(["recorded"]);
  expect(routing.getEligibleAnthropicAccounts()).toContain("spent-seat");
});

test("no reading lifts a refusal that named no window", async () => {
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const resetAt = now + 20 * HOUR;
  routing.recordAnthropicAccount429(config, "spent-seat", null, now - 10 * HOUR, new Headers({
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": String(Math.floor(resetAt / 1000)),
  }));
  expect(routing.getEligibleAnthropicAccounts()).not.toContain("spent-seat");

  const relayed = await relay([{
    email: SPENT, observedAt: now - 60_000, weeklyPercent: 3, weeklyResetAt: resetAt, fiveHourPercent: 0, fiveHourResetAt: now + HOUR,
  }]);

  expect(relayed.statuses).toEqual(["recorded"]);
  expect(routing.getEligibleAnthropicAccounts()).not.toContain("spent-seat");
});

test("a relayed Fable reading holds a spent seat for Fable only, and a newer open reading lifts the hold", async () => {
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  const fableResetAt = now + 30 * HOUR;
  const reading = (email: string, observedAt: number, fablePercent: number) =>
    ({ email, observedAt, weeklyPercent: 50, weeklyResetAt, fablePercent, fableResetAt });

  expect((await relay([reading(SPENT, now - 120_000, 100), reading("other@example.com", now - 120_000, 30)])).statuses)
    .toEqual(["recorded", "recorded"]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual(["other-seat"]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-opus-5-5")).toEqual(["spent-seat", "other-seat"]);

  await relay([reading("other@example.com", now - 60_000, 100)]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual([]);
  expect(routing.anthropicPoolCooldownError(now, null, "claude-fable-5-2").usageLimit).toEqual({ resetsAt: fableResetAt });

  await relay([reading(SPENT, now - 30_000, 20)]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual(["spent-seat"]);
});

test("a Fable reading lands on an account whose row a newer served response already advanced", async () => {
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  // The account kept serving Opus after cswap read it: the shared row is newer than the reading.
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", { weeklyPercent: 60, weeklyResetAt, updatedAt: now - 30_000 });
  const reading = (observedAt: number, fablePercent: number) =>
    ({ email: SPENT, observedAt, weeklyPercent: 50, weeklyResetAt, fablePercent, fableResetAt: now + 30 * HOUR });

  expect((await relay([reading(now - 120_000, 100)])).statuses).toEqual(["recorded"]);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")).toMatchObject({ weeklyPercent: 60, updatedAt: now - 30_000 });
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual(["other-seat"]);
  // The same reading sent again, or an older one, changes nothing.
  expect((await relay([reading(now - 120_000, 100), reading(now - 180_000, 0)])).statuses).toEqual(["stale", "stale"]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual(["other-seat"]);
});

test("malformed, future-dated and unmatched entries change nothing", async () => {
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;

  const relayed = await relay([
    { email: SPENT, observedAt: now + HOUR, weeklyPercent: 0, weeklyResetAt },
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 0 },
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 0, weeklyResetAt: now - 2 * HOUR },
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 140, weeklyResetAt },
    { email: SPENT, observedAt: now - 60_000 },
    // A reset further away than the window is long would keep the percent past its window.
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 100, weeklyResetAt: now + 30 * 24 * HOUR },
    { email: SPENT, observedAt: now - 60_000, fiveHourPercent: 100, fiveHourResetAt: 9e15 },
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 0, weeklyResetAt, fablePercent: 100 },
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 0, weeklyResetAt, fablePercent: 101, fableResetAt: weeklyResetAt },
    { email: "absent@example.com", observedAt: now - 60_000, weeklyPercent: 0, weeklyResetAt },
  ]);

  expect(relayed.statuses).toEqual(["invalid", "invalid", "invalid", "invalid", "invalid", "invalid", "invalid", "invalid", "invalid", "unknown_account"]);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")).toBeNull();
  expect((await relay([], "openai")).status).toBe(400);
  expect((await relay("not-a-list")).status).toBe(400);
});

test("a relayed Fable hold persists past the 30-minute passive ceiling until its known reset", async () => {
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const fableResetAt = now + 4 * HOUR;
  const reading = {
    email: SPENT,
    observedAt: now - ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS - 15 * 60_000,
    weeklyPercent: 50,
    weeklyResetAt: now + 20 * HOUR,
    fablePercent: 100,
    fableResetAt,
  };
  expect((await relay([reading])).statuses).toEqual(["recorded"]);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", now)).toBe(true);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual(["other-seat"]);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", fableResetAt)).toBe(false);
  expect(routing.getEligibleAnthropicAccounts(fableResetAt, "claude-fable-5-2")).toEqual(["spent-seat", "other-seat"]);
});

test("a newer headerless 2xx clears Fable and fences older relayed exhausted readings as stale", async () => {
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const fableResetAt = now + 6 * HOUR;
  const reading = (observedAt: number, fablePercent: number) => ({
    email: SPENT, observedAt, weeklyPercent: 50, weeklyResetAt: now + 20 * HOUR, fablePercent, fableResetAt,
  });

  expect((await relay([reading(now - 60_000, 100)])).statuses).toEqual(["recorded"]);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", now)).toBe(true);

  // Owned 2xx without 7d_oi headers clears the spent Fable hold + cached 100% customWindow and fences older relays.
  recordAnthropicAccountQuotaFromHeaders("spent-seat", new Headers(), captureConfigGeneration(), 200, "claude-fable-5-2");
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", Date.now())).toBe(false);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.customWindows?.some(w => w.label === "Fable")).toBeFalsy();
  expect(routing.getEligibleAnthropicAccounts(Date.now(), "claude-fable-5-2")).toEqual(["spent-seat", "other-seat"]);

  // Delayed relayed exhausted readings cannot re-hold the seat even when shared bars advance;
  // completely superseded delays return "stale", while a newer observation after 2xx holds again.
  expect((await relay([reading(now - 20_000, 100)])).statuses).toEqual(["recorded"]);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", Date.now())).toBe(false);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.customWindows?.some(w => w.label === "Fable")).toBeFalsy();
  expect((await relay([reading(now - 30_000, 100)])).statuses).toEqual(["stale"]);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", Date.now())).toBe(false);
  await Bun.sleep(10);
  const afterClearNow = Date.now() - 1;
  expect((await relay([
    { email: SPENT, observedAt: afterClearNow, weeklyPercent: 55, weeklyResetAt: now + 20 * HOUR, fablePercent: 100, fableResetAt: afterClearNow + 4 * HOUR },
  ])).statuses).toEqual(["recorded"]);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", Date.now())).toBe(true);
});

test("relayed Fable holds hydrate into spentFamilies across a cold restart", async () => {
  const now = Date.now();
  const fableResetAt = now + 6 * HOUR;
  expect((await relay([
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 50, weeklyResetAt: now + 20 * HOUR, fablePercent: 100, fableResetAt },
    { email: "other@example.com", observedAt: now - 60_000, weeklyPercent: 40, weeklyResetAt: now + 20 * HOUR, fablePercent: 100, fableResetAt },
  ])).statuses).toEqual(["recorded", "recorded"]);
  await flushAccountQuotaPersistence();

  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();

  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", now)).toBe(true);
  const routing = anthropicRoutingFor("anthropic");
  expect(resolveAnthropicAccountForSession("cold-restart-fable", config, now, null, "claude-fable-5-2").reason).toBe("all-cooled");
  expect(routing.anthropicPoolCooldownError(now, null, "claude-fable-5-2").usageLimit?.resetsAt).toBe(fableResetAt);
});

test("headerless Fable clear persists to disk inside the header touch cooldown", async () => {
  const t0 = Date.now();
  const fiveHourReset = String(Math.floor((t0 + 2 * HOUR) / 1000));
  const weeklyReset = String(Math.floor((t0 + 20 * HOUR) / 1000));
  const sharedHeaders = new Headers({
    "anthropic-ratelimit-unified-5h-utilization": "0.10",
    "anthropic-ratelimit-unified-5h-reset": fiveHourReset,
    "anthropic-ratelimit-unified-7d-utilization": "0.20",
    "anthropic-ratelimit-unified-7d-reset": weeklyReset,
  });

  recordAnthropicAccountQuotaFromHeaders("spent-seat", sharedHeaders, captureConfigGeneration(), 200, "claude-sonnet-4-5");
  await flushAccountQuotaPersistence();
  await Bun.sleep(15);
  const relayAt = Date.now() - 1;

  expect((await relay([
    { email: SPENT, observedAt: relayAt, weeklyPercent: 20, weeklyResetAt: t0 + 20 * HOUR, fablePercent: 100, fableResetAt: t0 + 6 * HOUR },
  ])).statuses).toEqual(["recorded"]);
  await flushAccountQuotaPersistence();

  // Owned header-carrying 200 on Fable with unchanged 5h/7d bars and no 7d_oi within 60s must strip and persist Fable removal.
  recordAnthropicAccountQuotaFromHeaders("spent-seat", sharedHeaders, captureConfigGeneration(), 200, "claude-fable-5-2");
  await flushAccountQuotaPersistence();

  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.customWindows?.some(w => w.label === "Fable")).toBeFalsy();
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", Date.now())).toBe(false);
});

test("count_tokens 2xx (allowFamilyClear=false) leaves Fable 100% hold intact without fencing external relays, while cache-only inference 200 bumps family generation", async () => {
  const now = Date.now();
  const fableResetAt = now + 4 * HOUR;
  expect((await relay([
    { email: SPENT, observedAt: now - 30_000, weeklyPercent: 20, weeklyResetAt: now + 20 * HOUR, fablePercent: 100, fableResetAt },
  ])).statuses).toEqual(["recorded"]);

  recordAnthropicAccountQuotaFromHeadersForInstance("anthropic", "spent-seat", new Headers(), captureConfigGeneration(), 200, "claude-fable-5-2", undefined, false);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", now)).toBe(true);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.customWindows?.some(w => w.label === "Fable" && w.rejected)).toBe(true);
  // Not poisoned by familyClearedAt: a newer relay right after count_tokens (observedAt > previous relay, even <= count_tokens call) still records normally.
  expect((await relay([
    { email: SPENT, observedAt: now - 10_000, weeklyPercent: 20, weeklyResetAt: now + 20 * HOUR, fablePercent: 10, fableResetAt },
  ])).statuses).toEqual(["recorded"]);
  expect(anthropicFamilyRejected("spent-seat", "claude-fable-5-2", now)).toBe(false);

  // Cache/exhaustedWindows-only 100% Fable (non-rejected): inference 200 without headers must strip cache AND bump familyQuotaGeneration.
  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();
  observeAnthropicFamilyQuota("spent-seat", [{ label: "Fable", scope: "model", percent: 100 }], now);
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", {
    fiveHourPercent: 10, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
  });
  const beforeGen = anthropicFamilyQuotaGeneration("spent-seat");
  recordAnthropicAccountQuotaFromHeadersForInstance("anthropic", "spent-seat", new Headers(), captureConfigGeneration(), 200, "claude-fable-5-2", undefined, true);
  expect(anthropicFamilyQuotaGeneration("spent-seat")).toBeGreaterThan(beforeGen);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.customWindows?.some(w => w.label === "Fable")).toBeFalsy();
});

test("relayed resetGrant status persists across header updates and cold restart until expiry", async () => {
  const now = Date.now();
  const validUntil = now + 12 * HOUR;
  expect((await relay([
    {
      email: SPENT,
      observedAt: now - 30_000,
      resetGrant: {
        eligible: true,
        remaining_count: 2,
        total_count: 3,
        valid_until: new Date(validUntil).toISOString(),
        grants: [{ id: "g-1", expires_at: new Date(validUntil).toISOString(), status: "available" }],
      },
    },
  ])).statuses).toEqual(["recorded"]);

  // Stale resetGrant observation is ignored without overwriting newer count.
  expect((await relay([
    { email: SPENT, observedAt: now - 60_000, resetGrant: { eligible: false, remaining_count: 0 } },
  ])).statuses).toEqual(["stale"]);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.resetGrant).toMatchObject({
    eligible: true,
    remainingCount: 2,
    totalCount: 3,
    validUntil,
    source: "relay",
  });

  // Subsequent /v1/messages headers without resetGrant preserve the recorded grant.
  const fiveHourReset = String(Math.floor((now + 2 * HOUR) / 1000));
  const weeklyReset = String(Math.floor((now + 20 * HOUR) / 1000));
  recordAnthropicAccountQuotaFromHeaders("spent-seat", new Headers({
    "anthropic-ratelimit-unified-5h-utilization": "0.15",
    "anthropic-ratelimit-unified-5h-reset": fiveHourReset,
    "anthropic-ratelimit-unified-7d-utilization": "0.25",
    "anthropic-ratelimit-unified-7d-reset": weeklyReset,
  }), captureConfigGeneration(), 200, "claude-sonnet-4-5");
  await flushAccountQuotaPersistence();

  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();

  const hydrated = getCachedProviderAccountQuota("anthropic", "spent-seat");
  expect(hydrated?.fiveHourPercent).toBe(15);
  expect(hydrated?.resetGrant).toMatchObject({
    eligible: true,
    remainingCount: 2,
    totalCount: 3,
    validUntil,
  });

  // Expired validUntil strips resetGrant automatically while leaving valid bars intact.
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", {
    fiveHourPercent: 15,
    fiveHourResetAt: now + 2 * HOUR,
    resetGrant: { eligible: true, remainingCount: 1, observedAt: now - 2 * HOUR, validUntil: now - 1_000, source: "intercept" },
    updatedAt: now - 1_000,
  });
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.resetGrant).toBeUndefined();
});

test("a reset grant observed in the future is not current", () => {
  const now = Date.now();
  expect(isProviderQuotaResetGrantCurrent({ eligible: true, observedAt: now + HOUR }, now)).toBe(false);
  expect(isProviderQuotaResetGrantCurrent({ eligible: true, observedAt: now - 60_000 }, now)).toBe(true);
});

test("a future-dated reset grant on disk is dropped on load while a past one survives", () => {
  const now = Date.now();
  const bars = { updatedAt: now - 60_000, fiveHourPercent: 10, fiveHourResetAt: now + HOUR };
  writeFileSync(home.path("provider-account-quota-cache.json"), JSON.stringify({ version: 1, rows: {
    "anthropic\u0000spent-seat": { ...bars, resetGrant: { eligible: true, remainingCount: 2, observedAt: now + HOUR } },
    "anthropic\u0000other-seat": { ...bars, resetGrant: { eligible: true, remainingCount: 1, observedAt: now - 60_000 } },
  } }), { mode: 0o600 });

  const rows = readPersistedAccountQuotas(now);

  expect(rows.get("anthropic\u0000spent-seat")?.fiveHourPercent).toBe(10);
  expect(rows.get("anthropic\u0000spent-seat")?.resetGrant).toBeUndefined();
  expect(rows.get("anthropic\u0000other-seat")?.resetGrant).toMatchObject({ remainingCount: 1 });
});

test("a future-dated reset grant observation is refused and cannot block a live one", () => {
  const now = Date.now();
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", {
    fiveHourPercent: 10, fiveHourResetAt: now + HOUR, updatedAt: now - 60_000,
    resetGrant: { eligible: false, remainingCount: 0, observedAt: now + HOUR, source: "relay" },
  });

  expect(recordAnthropicAccountResetGrantObservation("anthropic", "spent-seat",
    { eligible: true, remainingCount: 5, observedAt: now + 10 * 60_000, source: "intercept" }, captureConfigGeneration(), now)).toBe(false);
  expect(recordAnthropicAccountResetGrantObservation("anthropic", "spent-seat",
    { eligible: true, remainingCount: 2, observedAt: now - 1_000, source: "intercept" }, captureConfigGeneration(), now)).toBe(true);

  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.resetGrant).toMatchObject({ eligible: true, remainingCount: 2, observedAt: now - 1_000 });
});

test("a relayed Claude Code reset cache reads holdsUnusedReset as one reset or none", async () => {
  const checkedAt = Date.now() - 60_000;
  const validUntil = checkedAt + 86_400_000;
  const cache = (holdsUnusedReset: boolean) => ({ accountUuid: "acct-test", holdsUnusedReset, checkedAt, validUntil });

  expect((await relay([
    { email: SPENT, observedAt: checkedAt, unusedLimitResetStatusCache: cache(true) },
    { email: "other@example.com", observedAt: checkedAt, resetGrant: cache(false) },
  ])).statuses).toEqual(["recorded", "recorded"]);

  const held = getCachedProviderAccountQuota("anthropic", "spent-seat");
  expect(held?.resetGrant).toMatchObject({ eligible: true, remainingCount: 1, validUntil, observedAt: checkedAt });
  expect(getCachedProviderAccountQuota("anthropic", "other-seat")?.resetGrant).toMatchObject({ eligible: false, remainingCount: 0 });
  expect(JSON.stringify(held)).not.toContain("acct-test");
});

test("a relayed reading older than a stored reset grant keeps that grant", async () => {
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  const grantObservedAt = now - 60_000;
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", {
    weeklyPercent: 40, weeklyResetAt, updatedAt: now - 10 * 60_000,
    resetGrant: { eligible: true, remainingCount: 1, observedAt: grantObservedAt, source: "intercept" },
  });

  expect((await relay([{ email: SPENT, observedAt: now - 5 * 60_000, weeklyPercent: 50, weeklyResetAt }])).statuses).toEqual(["recorded"]);

  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")).toMatchObject({
    weeklyPercent: 50, resetGrant: { remainingCount: 1, observedAt: grantObservedAt },
  });
});

test("a relayed weekly-only observation clears a previously cached fiveHourPercent when 5h no longer applies", async () => {
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  setCachedProviderAccountQuotaForTests("anthropic", "spent-seat", {
    fiveHourPercent: 85,
    fiveHourResetAt: now + HOUR,
    weeklyPercent: 40,
    weeklyResetAt,
    updatedAt: now - 10 * 60_000,
  });

  expect((await relay([{ email: SPENT, observedAt: now - 60_000, weeklyPercent: 42, weeklyResetAt }])).statuses)
    .toEqual(["recorded"]);

  const updated = getCachedProviderAccountQuota("anthropic", "spent-seat");
  expect(updated).toMatchObject({ weeklyPercent: 42, weeklyResetAt });
  expect(updated?.fiveHourPercent).toBeUndefined();
  expect(updated?.fiveHourResetAt).toBeUndefined();
});

test("relayed 100% shared windows hold spent seats against retry alternates, survive cold restart, and lift on open relays", async () => {
  const { projectStoredOAuthAccountHealth } = await import("../../src/oauth/health");
  const { getAccountSet } = await import("../../src/oauth/store");
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const weeklyResetAt = now + 20 * HOUR;
  const fableResetAt = now + 30 * HOUR;

  // Relay 100% weekly on spent-seat, while other-seat hits 100% Fable: strict retry must NOT advertise spent-seat as an alternate.
  expect((await relay([
    { email: SPENT, observedAt: now - 60_000, weeklyPercent: 100, weeklyResetAt, fablePercent: 40, fableResetAt },
    { email: "other@example.com", observedAt: now - 60_000, weeklyPercent: 60, weeklyResetAt, fablePercent: 100, fableResetAt },
  ])).statuses).toEqual(["recorded", "recorded"]);

  expect(routing.getEligibleAnthropicAccounts(now)).toEqual(["other-seat"]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual([]);
  expect(routing.anthropicRetryHasAlternate(now, null, "claude-fable-5-2", "other-seat", 1_000)).toBe(false);

  const spentAccount = getAccountSet("anthropic")!.accounts.find(row => row.id === "spent-seat")!;
  expect(projectStoredOAuthAccountHealth("anthropic", spentAccount, now)).toMatchObject({
    status: "cooldown",
    reason: "quota",
    until: new Date(weeklyResetAt).toISOString(),
  });

  // Repeat 100% relay with a newer observedAt and unchanged resetAt keeps the hold without churning cooldownGeneration.
  const firstClaim = routing.captureAnthropicCooldownRecovery("spent-seat", now);
  expect(firstClaim).not.toBeNull();
  expect((await relay([
    { email: SPENT, observedAt: now - 30_000, weeklyPercent: 100, weeklyResetAt },
  ])).statuses).toEqual(["recorded"]);
  expect(routing.captureAnthropicCooldownRecovery("spent-seat", now)?.cooldownGeneration).toBe(firstClaim?.cooldownGeneration);

  // Cold restart hydrates both the relayed shared hold and the relayed Fable hold from disk.
  await flushAccountQuotaPersistence();
  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();

  expect(routing.getEligibleAnthropicAccounts(now)).toEqual(["other-seat"]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual([]);
  expect(routing.anthropicPoolCooldownError(now, null, "claude-fable-5-2")).toMatchObject({
    usageLimit: { resetsAt: weeklyResetAt },
    modelFamilyExhausted: "Fable",
  });

  // Newer open relay lifts the shared hold.
  expect((await relay([
    { email: SPENT, observedAt: now - 10_000, weeklyPercent: 15, weeklyResetAt },
  ])).statuses).toEqual(["recorded"]);
  expect(routing.getEligibleAnthropicAccounts(now)).toEqual(["spent-seat", "other-seat"]);
  expect(routing.getEligibleAnthropicAccounts(now, "claude-fable-5-2")).toEqual(["spent-seat"]);
});

test("429 shared rejection headers record 100% when utilization is omitted and overlay 100% across live 429 holds on sub-100% headers", () => {
  const { overlayAnthropicQuotaHold } = require("../../src/providers/quota/account-cache") as typeof import("../../src/providers/quota/account-cache");
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const fiveHourResetSec = Math.floor((now + HOUR) / 1000);
  const weeklyResetSec = Math.floor((now + 24 * HOUR) / 1000);

  // Utilization omitted on a rejected 429 records 100% directly into accountQuotaCache.
  const omittedUtilHeaders = new Headers({
    "anthropic-ratelimit-unified-5h-status": "rejected",
    "anthropic-ratelimit-unified-5h-reset": String(fiveHourResetSec),
  });
  recordAnthropicAccountQuotaFromHeaders("other-seat", omittedUtilHeaders, captureConfigGeneration(), 429, "claude-fable-5-2");
  expect(getCachedProviderAccountQuota("anthropic", "other-seat")).toMatchObject({
    fiveHourPercent: 100,
    fiveHourResetAt: fiveHourResetSec * 1000,
  });

  // Utilization present ("0.99") preserves raw measured utilization in accountQuotaCache while live 429 hold overlays 100% for pool capacity/headroom.
  const rejectedHeaders = new Headers({
    "anthropic-ratelimit-unified-5h-status": "rejected",
    "anthropic-ratelimit-unified-5h-utilization": "0.99",
    "anthropic-ratelimit-unified-5h-reset": String(fiveHourResetSec),
    "anthropic-ratelimit-unified-7d-utilization": "0.75",
    "anthropic-ratelimit-unified-7d-reset": String(weeklyResetSec),
  });
  recordAnthropicAccountQuotaFromHeaders("spent-seat", rejectedHeaders, captureConfigGeneration(), 429, "claude-fable-5-2");
  routing.recordAnthropicAccount429(config, "spent-seat", null, now, rejectedHeaders);
  expect(getCachedProviderAccountQuota("anthropic", "spent-seat")?.fiveHourPercent).toBe(99);
  expect(overlayAnthropicQuotaHold(
    getCachedProviderAccountQuota("anthropic", "spent-seat"),
    routing.peekAnthropicQuotaHold("spent-seat", now),
  )?.fiveHourPercent).toBe(100);
});

test("multi-window holds prune individually reopened or expired windows and drop across in-place credential replacements", async () => {
  const { overlayAnthropicQuotaHold } = await import("../../src/providers/quota/account-cache");
  const routing = anthropicRoutingFor("anthropic");
  const now = Date.now();
  const fiveHourResetAt = now + HOUR;
  const weeklyResetAt = now + 5 * 24 * HOUR;

  // Relay both 5h and weekly at 100% on spent-seat.
  expect((await relay([{
    email: SPENT,
    observedAt: now - 60_000,
    fiveHourPercent: 100,
    fiveHourResetAt,
    weeklyPercent: 100,
    weeklyResetAt,
  }])).statuses).toEqual(["recorded"]);
  expect(routing.peekAnthropicQuotaHold("spent-seat", now)).toMatchObject({
    until: weeklyResetAt,
    windows: ["five-hour", "weekly"],
  });

  // Once 5h naturally passes while weekly remains active, 5h is excluded from the hold and never inherits the 5-day weekly reset.
  const afterFiveHour = fiveHourResetAt + 1_000;
  expect(routing.peekAnthropicQuotaHold("spent-seat", afterFiveHour)).toMatchObject({
    until: weeklyResetAt,
    windows: ["weekly"],
    windowResets: { weekly: weeklyResetAt },
  });
  const overlaidAfterFiveHour = overlayAnthropicQuotaHold(
    { weeklyPercent: 100, weeklyResetAt, updatedAt: afterFiveHour },
    routing.peekAnthropicQuotaHold("spent-seat", afterFiveHour),
    afterFiveHour,
  );
  expect(overlaidAfterFiveHour?.fiveHourPercent).toBeUndefined();
  expect(overlaidAfterFiveHour?.fiveHourResetAt).toBeUndefined();

  // Conversely, if weekly reopens early (e.g. reset grant) while 5h is still 100%, cooldownUntil shortens from 5d to the 5h reset.
  const secondBurstResetAt = now + 2 * HOUR;
  expect((await relay([{
    email: SPENT,
    observedAt: now - 10_000,
    fiveHourPercent: 100,
    fiveHourResetAt: secondBurstResetAt,
    weeklyPercent: 10,
    weeklyResetAt,
  }])).statuses).toEqual(["recorded"]);
  expect(routing.getAnthropicAccountHealthSnapshot("spent-seat", now)).toMatchObject({
    cooldownUntil: secondBurstResetAt,
    cooldownSource: "reset-derived",
  });
  expect(routing.peekAnthropicQuotaHold("spent-seat", now)).toMatchObject({
    until: secondBurstResetAt,
    windows: ["five-hour"],
  });

  // Same-identity refresh rotation preserves the live hold; an in-place replacement credential clears it.
  const { credentialGeneration, getAccountCredential, mergeAccountCredential, saveAccountCredential } = await import("../../src/oauth/store");
  const beforeRefresh = getAccountCredential("anthropic", "spent-seat")!;
  await mergeAccountCredential("anthropic", "spent-seat", {
    ...beforeRefresh,
    access: "anthropic-spent-refreshed-access",
    expires: now + 2 * HOUR,
  }, { expectedGeneration: credentialGeneration(beforeRefresh) });
  expect(routing.peekAnthropicQuotaHold("spent-seat", now)).not.toBeNull();

  await saveAccountCredential("anthropic", "spent-seat", {
    access: "anthropic-spent-replaced-login",
    refresh: "",
    expires: now + 24 * HOUR,
    email: SPENT,
    accountId: "org-spent-replacement",
  });
  expect(routing.peekAnthropicQuotaHold("spent-seat", now)).toBeNull();
  expect(routing.getAnthropicAccountHealthSnapshot("spent-seat", now)).toBeNull();
});
