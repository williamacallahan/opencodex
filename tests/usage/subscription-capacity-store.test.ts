import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  applyFit as applyFitAt, BUNDLED_CALIBRATION, pricesDue, recordFits, recordResetChecks, resetChecks, SUBSCRIPTION_CAPACITY_FILE,
  subscriptionPriceReport,
} from "../../src/usage/subscription-capacity-store";
import type { CapacityProvider, Measured } from "../../src/usage/subscription-capacity";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const DAY = 86_400_000;
const AT = Date.parse("2027-02-01T00:00:00Z");
const applyFit = (...args: Parameters<typeof applyFitAt> extends [...infer Head, number] ? Head : never) => applyFitAt(...args, AT);
let home: TempHome;
const spies: Array<{ mockRestore(): void }> = [];
let lines: string[];

beforeEach(() => {
  home = createTempHome("ocx-subscription-capacity-");
  lines = [];
  for (const method of ["log", "warn"] as const) {
    spies.push(spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); }));
  }
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  home.remove();
});

const sol = BUNDLED_CALIBRATION.providers.openai.models.find(entry => entry.basis === "measured")!;
const pro = BUNDLED_CALIBRATION.providers.openai.plans.pro!;

/** A fit as the runner posts it: one factor per named value, each a tenth above the bundled one. */
function fit(provider: CapacityProvider, factors: Record<string, Measured> = {}) {
  const [plan, entry] = Object.entries(BUNDLED_CALIBRATION.providers[provider].plans)[0]!;
  return {
    steps: 40, seats: 4, medianError: 0.02, heldOutMedianError: null,
    factors: { [`plan:${plan}`]: { value: entry.weeklyUnits.value * 1.1, stderr: 1 }, ...factors },
  };
}
const fits = () => ({ openai: fit("openai"), anthropic: fit("anthropic"), antigravity: fit("antigravity") });
const weekOf = (report: ReturnType<typeof subscriptionPriceReport>, provider: CapacityProvider, label: string) =>
  report.rows.find(row => row.provider === provider && row.label === label)!.week.total;

test("applyFit replaces measured values and keeps everything the fit does not carry", () => {
  const applied = applyFit(BUNDLED_CALIBRATION, "openai", fit("openai", {
    [`model:${sol.label}`]: { value: sol.input.value * 2, stderr: sol.input.value * 0.4 },
    // A published charge is the provider's own: a fit cannot move it.
    "model:GPT-6.1 Terra": { value: 1, stderr: 0 },
  }))!;
  const source = applied.calibration.providers.openai;
  expect(source.plans.pro!.weeklyUnits.value).toBeCloseTo(pro.weeklyUnits.value * 1.1, 6);
  expect(source.plans.promax).toEqual(BUNDLED_CALIBRATION.providers.openai.plans.promax);
  expect(source.models.find(entry => entry.label === sol.label)!.input.value).toBe(sol.input.value * 2);
  expect(source.models.find(entry => entry.label === "GPT-6.1 Terra")!.input.value).toBe(25);
  expect(Object.keys(applied.fit.factors).sort()).toEqual([`model:${sol.label}`, "plan:pro"].sort());
  // The bundled calibration itself is untouched.
  expect(sol.input.value).not.toBe(source.models.find(entry => entry.label === sol.label)!.input.value);

  // Unlogged spend has no ratio or error limit.
  for (const value of [0, 100]) {
    expect(applyFit(BUNDLED_CALIBRATION, "anthropic", fit("anthropic", { unlogged: { value, stderr: 50 } }))!
      .calibration.providers.anthropic.unloggedUnitsPerHour!.value).toBe(value);
  }
});

test("applyFit rejects the whole fit for each kind of bad value", () => {
  const base = sol.input.value;
  const model = (value: unknown, stderr: unknown = 0) => fit("openai", { [`model:${sol.label}`]: { value, stderr } as Measured });
  const bad: unknown[] = [
    model(Number.NaN), model(Number.POSITIVE_INFINITY), model(null), model("36"), model(0), model(-base),
    model(base * 2.01), model(base * 0.49), model(base, base * 0.21), model(base, Number.NaN), model(base, -1),
    { ...fit("openai"), seats: 1 }, { ...fit("openai"), steps: 0 }, { ...fit("openai"), medianError: null }, { ...fit("openai"), medianError: 0.051 },
    { ...fit("openai"), heldOutMedianError: 0.051 }, { ...fit("openai"), stepsWithoutSpend: 5 }, { ...fit("openai"), stepsWithoutSpend: "0" },
    { ...fit("openai"), factors: { [`model:${sol.label}`]: { value: base, stderr: 0 } } }, { ...fit("openai"), factors: [] }, null,
  ];
  for (const candidate of bad) expect(applyFit(BUNDLED_CALIBRATION, "openai", candidate)).toBeNull();
  for (const value of [-0.1, null]) {
    expect(applyFit(BUNDLED_CALIBRATION, "anthropic", fit("anthropic", { unlogged: { value, stderr: 0 } as Measured }))).toBeNull();
  }
});

test("each provider's fit is accepted on its own, persisted and read back", () => {
  const bundled = subscriptionPriceReport("ordinary", AT);
  const measured = new Date(BUNDLED_CALIBRATION.asOf).toISOString();
  expect(bundled.updates.openai).toEqual({ calculatedAt: measured, source: "bundled", stale: true, quality: null });
  expect(bundled.rows.some(row => row.label === "GPT-6.2 Astra")).toBe(false);
  expect(bundled.rows.every(row => row.planLabel && (row.relativeError === null || row.relativeError >= 0))).toBe(true);

  const bad = { ...fit("antigravity"), seats: 1 };
  expect(recordFits({ antigravity: bad }, AT)).toBe("fit_rejected");
  expect(existsSync(home.path(SUBSCRIPTION_CAPACITY_FILE))).toBe(false);

  // One rejected and one missing provider keep their numbers and their date; the accepted one moves on.
  expect(recordFits({ openai: fit("openai"), antigravity: bad }, AT)).toBe("recorded");
  const partial = subscriptionPriceReport("ordinary", AT);
  expect(partial.updates.openai).toEqual({
    calculatedAt: new Date(AT).toISOString(), source: "recalculated", stale: false,
    quality: { steps: 40, seats: 4, medianError: 0.02, heldOutMedianError: null },
  });
  expect(partial.updates.anthropic).toEqual(bundled.updates.anthropic);
  expect(partial.updates.antigravity).toEqual(bundled.updates.antigravity);
  expect(weekOf(partial, "openai", sol.label) / weekOf(bundled, "openai", sol.label)).toBeGreaterThan(1.05);
  expect(partial.rows.filter(row => row.provider !== "openai")).toEqual(bundled.rows.filter(row => row.provider !== "openai"));

  // A later run that rejects ChatGPT leaves its accepted numbers alone.
  const later = AT + DAY;
  expect(recordFits({ ...fits(), openai: { ...fit("openai"), steps: 0 } }, later)).toBe("recorded");
  const report = subscriptionPriceReport("ordinary", later);
  expect(report.updates.openai.calculatedAt).toBe(new Date(AT).toISOString());
  expect(report.updates.anthropic.calculatedAt).toBe(new Date(later).toISOString());
  expect(weekOf(report, "openai", sol.label)).toBe(weekOf(partial, "openai", sol.label));
  expect(subscriptionPriceReport("ordinary", later + 2 * DAY + 1).updates.anthropic.stale).toBe(true);

  const first = home;
  const saved = readFileSync(first.path(SUBSCRIPTION_CAPACITY_FILE), "utf8");
  home = createTempHome("ocx-subscription-capacity-reload-");
  copyFileSync(first.path(SUBSCRIPTION_CAPACITY_FILE), home.path(SUBSCRIPTION_CAPACITY_FILE));
  expect(subscriptionPriceReport("ordinary", later)).toEqual(report);
  expect(readFileSync(home.path(SUBSCRIPTION_CAPACITY_FILE), "utf8")).toBe(saved);
  home.remove();
  home = first;
});

test("a series of fits cannot walk out of the range around the bundled values, and a restart changes nothing", () => {
  const plan = (factor: number, extra: Record<string, unknown> = {}) => ({
    ...fit("anthropic"), factors: { "plan:max_20x": { value: BUNDLED_CALIBRATION.providers.anthropic.plans.max_20x!.weeklyUnits.value * factor, stderr: 1 }, ...extra },
  });
  expect(recordFits({ anthropic: plan(1.9, { headless: { value: 1.5, stderr: 0.01 } }) }, AT)).toBe("recorded");
  expect(recordFits({ anthropic: plan(3.6) }, AT + DAY)).toBe("fit_rejected");
  expect(recordFits({ anthropic: plan(1.8) }, AT + 2 * DAY)).toBe("recorded");
  const served = subscriptionPriceReport("ordinary", AT + 2 * DAY);

  const first = home;
  home = createTempHome("ocx-subscription-capacity-restart-");
  copyFileSync(first.path(SUBSCRIPTION_CAPACITY_FILE), home.path(SUBSCRIPTION_CAPACITY_FILE));
  expect(subscriptionPriceReport("ordinary", AT + 2 * DAY)).toEqual(served);
  home.remove();
  home = first;
});

test("prices are due a day after the last accepted fit, and at once when there is none", () => {
  expect(pricesDue(AT)).toBe(true);
  recordFits({ openai: fit("openai") }, AT);
  expect(pricesDue(AT + DAY - 1)).toBe(false);
  expect(pricesDue(AT + DAY)).toBe(true);
  recordFits({ openai: null }, AT + DAY);
  expect(pricesDue(AT + DAY)).toBe(true);
});

test("a corrupt or out-of-range file means the bundled calibration, said once", () => {
  writeFileSync(home.path(SUBSCRIPTION_CAPACITY_FILE), "{ not json");
  expect(subscriptionPriceReport("ordinary").updates.openai.source).toBe("bundled");
  expect(subscriptionPriceReport("now").updates.openai.source).toBe("bundled");
  expect(resetChecks()).toEqual({});
  expect(lines.filter(line => line.includes("unreadable"))).toHaveLength(1);

  const corrupt = home;
  home = createTempHome("ocx-subscription-capacity-range-");
  writeFileSync(home.path(SUBSCRIPTION_CAPACITY_FILE), JSON.stringify({
    fits: { anthropic: { ...fit("anthropic"), fittedAt: 1 }, openai: { ...fit("openai", { "plan:pro": { value: 1, stderr: 0 } }), fittedAt: 1 } },
    resets: { kept: { status: "none", checkedAt: 5, validUntil: 9 }, dropped: { status: "maybe", checkedAt: 5, validUntil: 9 }, endless: { status: "none", checkedAt: 5 } },
  }));
  const { updates } = subscriptionPriceReport("ordinary");
  expect([updates.openai.source, updates.anthropic.source]).toEqual(["bundled", "recalculated"]);
  expect(resetChecks(6)).toEqual({ kept: { status: "none", checkedAt: 5, validUntil: 9 } });
  home.remove();
  home = corrupt;
});

test("period=now prices the running promotion, ordinary ignores it", () => {
  const promotion = BUNDLED_CALIBRATION.providers.anthropic.promotions[0]!;
  const during = Date.parse(promotion.from) + DAY;
  const ordinary = subscriptionPriceReport("ordinary", during);
  const now = subscriptionPriceReport("now", during);
  const claude = ordinary.rows.find(row => row.provider === "anthropic")!.label;
  expect(ordinary.promotion).toEqual({ provider: "anthropic", name: promotion.name, endsAt: new Date(promotion.to).toISOString(), usageMultiplier: promotion.usageMultiplier });
  expect(now.promotion).toEqual(ordinary.promotion);
  expect(weekOf(now, "anthropic", claude) / weekOf(ordinary, "anthropic", claude)).toBeCloseTo(1 / promotion.usageMultiplier, 6);
  expect(weekOf(now, "openai", sol.label)).toBeCloseTo(weekOf(ordinary, "openai", sol.label), 0);

  const after = Date.parse(promotion.to);
  expect(subscriptionPriceReport("now", after).promotion).toBeNull();
  expect(weekOf(subscriptionPriceReport("now", after), "anthropic", claude)).toBeCloseTo(weekOf(ordinary, "anthropic", claude), 0);
});

test("reset checks rewrite the file only when one of them changes", () => {
  const check = { status: "available" as const, checkedAt: 10, validUntil: 20 };
  recordResetChecks(new Map([["account", check]]));
  expect(JSON.parse(readFileSync(home.path(SUBSCRIPTION_CAPACITY_FILE), "utf8"))).toEqual({ fits: {}, resets: { account: check } });
  rmSync(home.path(SUBSCRIPTION_CAPACITY_FILE));
  recordResetChecks(new Map([["account", { ...check }]]));
  expect(existsSync(home.path(SUBSCRIPTION_CAPACITY_FILE))).toBe(false);
  const later = { status: "none" as const, checkedAt: 11, validUntil: 21 };
  recordResetChecks(new Map([["account", later]]));
  expect(resetChecks(20)).toEqual({ account: later });
  // Past its limit an answer is gone, in either direction.
  expect(resetChecks(21)).toEqual({});
  expect(existsSync(home.path(SUBSCRIPTION_CAPACITY_FILE))).toBe(true);
});
