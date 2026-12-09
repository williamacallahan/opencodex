/**
 * A pool account read as spent gets no request, so its reading cannot change until the window
 * resets even when upstream restores it earlier. `POST /api/oauth/accounts/quota-observations`
 * takes the reading another reader measured for it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { anthropicRoutingFor, clearAnthropicAccountPoolState } from "../../src/oauth/anthropic-routing";
import { clearAccountQuotaCache, getCachedProviderAccountQuota, setCachedProviderAccountQuotaForTests } from "../../src/providers/quota";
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
