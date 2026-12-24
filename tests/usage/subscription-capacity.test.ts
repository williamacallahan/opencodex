import { describe, expect, test } from "bun:test";
import { repoPath } from "../helpers/repo-root";
import calibrationFile from "../../src/usage/subscription-capacity.calibration.json";
import {
  estimateCapacity, fitCapacity, TOKEN_CLASSES, WEEKS_PER_MONTH,
  type Calibration, type CapacityProvider, type ProviderCalibration, type Reading, type TokenClass, type TokenMix, type UsageRow,
} from "../../src/usage/subscription-capacity";

const calibration = calibrationFile as Calibration;
const MIXES: TokenMix[] = [
  calibration.standardMix,
  { newInput: 1, cachedInput: 0, output: 0 }, { newInput: 0, cachedInput: 1, output: 0 }, { newInput: 0, cachedInput: 0, output: 1 },
  { newInput: 0.3, cachedInput: 0.6, output: 0.1 },
];
const weekOf = (provider: CapacityProvider, plan: string, model: string, options = {}) => estimateCapacity(calibration, provider, plan, model, options).week.total;

/** Round numbers: a 1,000-unit week for $100, a capped reference model and one charged half as much. */
const source: ProviderCalibration = {
  apiPriceSource: "test",
  classRates: { input: 1, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2, output: 5 },
  newInputClass: "cacheWrite5m",
  headlessRate: { value: 1.5, stderr: 0 },
  plans: { seat: { label: "Seat", monthlyPriceUsd: 100, weeklyUnits: { value: 1_000, stderr: 30 } } },
  models: [
    { models: ["big"], label: "Big", basis: "reference", input: { value: 10, stderr: 0 }, weeklyShareCap: 0.5, apiPrice: { newInput: 10, cachedInput: 1, output: 50 } },
    { models: ["small"], label: "Small", basis: "measured", input: { value: 4, stderr: 0.16 }, apiPrice: { newInput: 4, cachedInput: 0.4, output: 20 } },
  ],
  promotions: [{ name: "Half", source: "test", from: "2026-06-10T00:00:00Z", to: "2026-06-20T00:00:00Z", usageMultiplier: 0.5 }],
};
const small: Calibration = { asOf: "2026-06-01", standardMix: { newInput: 0.1, cachedInput: 0.8, output: 0.1 }, providers: { openai: source, anthropic: source, antigravity: source } };

const HOUR = 3_600_000, START = Date.parse("2026-06-01T00:00:00Z");
const iso = (hour: number, start = START) => new Date(start + hour * HOUR).toISOString();
const row = (seat: string, at: string, model: string, tokens: Partial<Record<TokenClass, number>>, headless?: boolean): UsageRow =>
  ({ seat, at, model, input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, ...tokens, ...(headless ? { headless } : {}) });
const reading = (seat: string, hour: number, percent: number, extra: Partial<Reading> = {}): Reading =>
  ({ seat, plan: "seat", meter: "weekly", at: iso(hour), percent, windowStart: iso(0), ...extra });

/** Seats whose meter follows known charges, spending a different mix of models and classes every hour. */
function simulate(week: number, charges: { small: number; headless: number }, start = START, multiplier = 1) {
  const readings: Reading[] = [], usage: UsageRow[] = [];
  let seed = 11;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (const seat of ["a", "b", "c", "d"]) {
    let used = 0;
    for (let hour = 1; hour <= 40; hour++) {
      const model = random() < 0.5 ? "big" : "small", headless = random() < 0.3, tokenClass = TOKEN_CLASSES[Math.floor(random() * TOKEN_CLASSES.length)]!;
      const units = week * (0.01 + random() * 0.015);
      const charge = (model === "big" ? 10 : charges.small) * source.classRates[tokenClass] * (headless ? charges.headless : 1) * multiplier;
      usage.push(row(seat, iso(hour, start), model, { [tokenClass]: units / charge * 1e6 }, headless));
      used += units;
      readings.push(reading(seat, 0, used / week * 100, { at: iso(hour, start), windowStart: iso(0, start) }));
    }
  }
  return { readings, usage: [...usage, settled(start)] };
}
/** A last row long after every reading, so all of them count as settled. */
const settled = (start = START) => row("later", iso(60, start), "big", { input: 1 });

describe("subscription capacity estimates", () => {
  test("a cheaper model never buys fewer tokens than a dearer one at the same mix", () => {
    for (const mix of MIXES) {
      const claude = ["claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2"].map(model => weekOf("anthropic", "max_20x", model, { mix }));
      expect(claude).toEqual([...claude].sort((a, b) => b - a));
      const gpt = ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"].map(model => weekOf("openai", "pro", model, { mix }));
      expect(gpt).toEqual([...gpt].sort((a, b) => b - a));
    }
  });

  test("Terra buys exactly twice the tokens of GPT-6.1 Sol at every mix", () => {
    for (const mix of MIXES) for (const plan of ["pro", "promax"])
      expect(weekOf("openai", plan, "gpt-6.1-terra", { mix }) / weekOf("openai", plan, "gpt-6.1-sol", { mix })).toBeCloseTo(2, 9);
  });

  test("tokens and prices follow each class's own charge", () => {
    // Per million tokens at 10% new, 80% cached, 10% output: 4 x (0.1x1.25 + 0.8x0.1 + 0.1x5) = 2.82 units.
    const estimate = estimateCapacity(small, "openai", "seat", "small");
    expect(estimate.week.total).toBeCloseTo(1_000 / 2.82 * 1e6, 0);
    expect(estimate.week.output).toBeCloseTo(100 / 2.82 * 1e6, 0);
    expect(estimate.monthTotal).toBeCloseTo(estimate.week.total * WEEKS_PER_MONTH, 0);
    const perUnit = 100 / (1_000 * WEEKS_PER_MONTH);
    expect(estimate.effectivePrice.uncachedInput).toBeCloseTo(4 * perUnit, 9);
    expect(estimate.effectivePrice.cacheWrite).toBeCloseTo(5 * perUnit, 9);
    expect(estimate.effectivePrice.cacheRead).toBeCloseTo(0.4 * perUnit, 9);
    expect(estimate.effectivePrice.output).toBeCloseTo(20 * perUnit, 9);
    // Buying the month's tokens at the effective price costs exactly the subscription.
    expect(estimate.effectivePrice.blended * estimate.monthTotal / 1e6).toBeCloseTo(100, 6);
    expect(estimate.apiMultiple).toBeCloseTo((0.4 + 0.32 + 2) / estimate.effectivePrice.blended, 6);
    expect(estimate.relativeError).toBeCloseTo(0.05, 9);
  });

  test("the reference model's error reaches published charges, which are sized in its units", () => {
    const measured = structuredClone(small), [big, other] = measured.providers.openai.models;
    big!.input.stderr = 0.4;
    other!.basis = "published";
    expect(estimateCapacity(measured, "openai", "seat", "small").relativeError).toBeCloseTo(Math.hypot(0.03, 0.04, 0.04), 9);
    expect(estimateCapacity(measured, "openai", "seat", "big").relativeError).toBeCloseTo(0.03, 9);
    other!.untested = true;
    expect(estimateCapacity(measured, "openai", "seat", "small").relativeError).toBeUndefined();
  });

  test("a model's own class rate replaces the provider's", () => {
    const luna = calibration.providers.openai.models.find(entry => entry.models.includes("gpt-6-luna"))!;
    const cachedOnly = { mix: { newInput: 0, cachedInput: 1, output: 0 } };
    expect(weekOf("openai", "pro", "gpt-6-luna", cachedOnly)).toBeCloseTo(calibration.providers.openai.plans.pro!.weeklyUnits.value / (luna.input.value * 0.1) * 1e6, 0);
  });

  test("a model with its own cap gets that share of the week, and headless runs cost more", () => {
    expect(estimateCapacity(small, "openai", "seat", "big", { mix: { newInput: 0, cachedInput: 1, output: 0 } }).week.total).toBeCloseTo(500e6, 0);
    expect(estimateCapacity(small, "openai", "seat", "small").week.total / estimateCapacity(small, "openai", "seat", "small", { headless: true }).week.total).toBeCloseTo(1.5, 9);
    expect(() => estimateCapacity(small, "openai", "seat", "absent")).toThrow("absent");
    expect(() => estimateCapacity(small, "openai", "absent", "small")).toThrow("absent");
  });

  test("a week without caching pays the uncached rate for the whole prompt", () => {
    // 90% prompt at 4 units and 10% output at 20 units per million.
    expect(estimateCapacity(small, "openai", "seat", "small").uncachedWeekTotal).toBeCloseTo(1_000 / 5.6 * 1e6, 0);
    const during = estimateCapacity(small, "openai", "seat", "small", { atMs: Date.parse("2026-06-11T00:00:00Z") });
    expect(during.uncachedWeekTotal).toBeCloseTo(2_000 / 5.6 * 1e6, 0);
  });

  test("a model with an allowance of its own is sized and priced by that one", () => {
    const apart = structuredClone(small);
    apart.providers.openai.models[1]!.ownWeeklyUnits = { value: 100, stderr: 5 };
    const own = estimateCapacity(apart, "openai", "seat", "small"), shared = estimateCapacity(small, "openai", "seat", "small");
    expect(own.week.total / shared.week.total).toBeCloseTo(0.1, 9);
    expect(own.effectivePrice.cacheRead / shared.effectivePrice.cacheRead).toBeCloseTo(10, 9);
    expect(estimateCapacity(apart, "openai", "seat", "big").week.total).toBe(estimateCapacity(small, "openai", "seat", "big").week.total);
    expect(own.relativeError).toBeCloseTo(Math.hypot(0.05, 0.04), 9);
  });

  test("a promotion counts only for the hours it runs", () => {
    const at = (time?: string) => estimateCapacity(small, "openai", "seat", "small", time ? { atMs: Date.parse(time) } : {});
    const week = (time: string) => at(time).week.total / at().week.total, month = (time: string) => at(time).monthTotal / at().monthTotal;
    expect(week("2026-06-11T00:00:00Z")).toBeCloseTo(2, 9);
    // One hour, then five of the month's 30.4375 days, are left in the promotion.
    expect(week("2026-06-19T23:00:00Z")).toBeCloseTo(1 + 1 / 168, 9);
    expect(week("2026-06-20T00:00:00Z")).toBeCloseTo(1, 9);
    expect(month("2026-06-15T00:00:00Z")).toBeCloseTo(1 + 5 / 30.4375, 9);
    expect(at().effectivePrice.output / at("2026-06-15T00:00:00Z").effectivePrice.output).toBeCloseTo(1 + 5 / 30.4375, 9);
  });

  test("every mix and class rate in the calibration is usable", () => {
    expect(Object.values(calibration.standardMix).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    for (const provider of Object.values(calibration.providers)) expect(provider.models.filter(entry => entry.basis === "reference")).toHaveLength(1);
  });
});

describe("subscription capacity fit", () => {
  test("recovers charges it was not told, from seats whose model and class mixes differ", () => {
    const { readings, usage } = simulate(2_500, { small: 7, headless: 1.2 });
    const result = fitCapacity(small, "openai", readings, usage);
    expect(result.factors["plan:seat"]!.value).toBeCloseTo(2_500, 2);
    expect(result.factors["model:Small"]!.value).toBeCloseTo(7, 5);
    expect(result.factors.headless!.value).toBeCloseTo(1.2, 5);
    expect(result.heldOutMedianError).toBeLessThan(1e-6);
    for (const check of Object.values(result.checks)) expect(check.value).toBeCloseTo(1, 5);
    expect(result.unchecked).toEqual([]);
    expect(Object.keys(result.checks).sort()).toEqual(["class:cacheRead", "class:cacheWrite1h", "class:cacheWrite5m", "class:output"]);
  });

  test("a class rate that no longer holds shows up in the checks", () => {
    const { readings, usage } = simulate(2_500, { small: 4, headless: 1.5 });
    const wrong = structuredClone(small);
    wrong.providers.openai.classRates.cacheRead = 0.05;
    expect(fitCapacity(wrong, "openai", readings, usage).checks["class:cacheRead"]!.value).toBeCloseTo(2, 3);
  });

  test("a promotion week fits the same ordinary week", () => {
    const { readings, usage } = simulate(2_500, { small: 4, headless: 1.5 }, Date.parse("2026-06-12T00:00:00Z"), 0.5);
    expect(fitCapacity(small, "openai", readings, usage).factors["plan:seat"]!.value).toBeCloseTo(2_500, 2);
  });

  const steady = (seat: string, model: "big" | "small") => Array.from({ length: 10 }, (_, i) => row(seat, iso(i + 1), model, { input: (model === "big" ? 10 : 25) * 1e6 }));
  const twoSeats = { readings: ["a", "b"].flatMap(seat => [reading(seat, 5, 50), reading(seat, 10, 100)]), usage: [...steady("a", "big"), ...steady("b", "small"), settled()] };

  test("a step is charged only spend that finished inside it", () => {
    const result = fitCapacity(small, "openai", twoSeats.readings,
      [...twoSeats.usage, row("a", iso(0), "big", { input: 9e9 }), row("a", iso(10.01), "big", { input: 9e9 }), row("z", iso(3), "big", { input: 9e9 })]);
    expect(result).toMatchObject({ steps: 4, seats: 2, unsettledReadings: 0, stepsWithoutSpend: 0, missedByTenth: 0, unchecked: [] });
    expect(result.factors["plan:seat"]!.value).toBeCloseTo(1_000, 4);
    expect(result.factors["model:Small"]!.value).toBeCloseTo(4, 6);
  });

  test("a percent that first shows is half a point less than it says", () => {
    const crossed = twoSeats.readings.map(entry => ({ ...entry, percent: entry.percent === 100 ? 100 : 50.5, crossed: entry.percent !== 100 }));
    expect(fitCapacity(small, "openai", crossed, twoSeats.usage).factors["plan:seat"]!.value).toBeCloseTo(1_000, 4);
  });

  test("a window the provider refilled is measured on from the refill, however small the step before it", () => {
    for (const before of [reading("a", 5, 50), reading("a", 1, 4)]) {
      const refilled = [...twoSeats.readings.filter(entry => entry.seat === "b"), before, reading("a", 6, 0), reading("a", 10, 40)];
      const result = fitCapacity(small, "openai", refilled, twoSeats.usage);
      expect(result.steps).toBe(before.percent === 50 ? 4 : 3);
      expect(result.factors["plan:seat"]!.value).toBeCloseTo(1_000, 4);
    }
  });

  test("a new window starts from zero, and file order does not matter", () => {
    const second = [reading("a", 25, 50, { windowStart: iso(20) }), reading("a", 30, 100, { windowStart: iso(20) })];
    const usage = [...twoSeats.usage, ...Array.from({ length: 10 }, (_, i) => row("a", iso(21 + i), "big", { input: 10e6 }))];
    const result = fitCapacity(small, "openai", [...twoSeats.readings, ...second].reverse(), usage.reverse());
    expect(result.steps).toBe(6);
    expect(result.factors["plan:seat"]!.value).toBeCloseTo(1_000, 4);
    expect(result.medianError).toBeLessThan(1e-9);
  });

  test("the smallest step sets how finely a window is cut", () => {
    const fine = ["a", "b"].flatMap(seat => Array.from({ length: 10 }, (_, i) => reading(seat, i + 1, (i + 1) * 10)));
    const stepsAt = (minStep?: number) => fitCapacity(small, "openai", fine, twoSeats.usage, minStep === undefined ? {} : { minStep }).steps;
    expect([stepsAt(), stepsAt(20), stepsAt(50)]).toEqual([20, 10, 4]);
    expect(() => stepsAt(0)).toThrow("above 0");
  });

  test("a reading taken before its spend could be logged is left out", () => {
    const late = twoSeats.usage.filter(entry => entry.seat !== "later");
    expect(fitCapacity(small, "openai", [...twoSeats.readings, reading("a", 4, 40)], late)).toMatchObject({ steps: 3, unsettledReadings: 2 });
  });

  test("unlogged spend is found by the hour, at the promotion's rate while it runs", () => {
    const leaky = structuredClone(small);
    leaky.providers.openai.unloggedUnitsPerHour = { value: 1, stderr: 0 };
    leaky.providers.openai.promotions = [{ ...source.promotions[0]!, from: iso(5), to: iso(100) }];
    // Two units an hour leak, half of that after hour 5: a busy seat and one that barely runs.
    const leak = (hour: number) => 2 * (Math.min(hour, 5) + Math.max(0, hour - 5) / 2);
    const readings: Reading[] = [], usage: UsageRow[] = [settled()];
    for (const [seat, perHour] of [["a", 90], ["b", 45], ["c", 8]] as const) for (let hour = 1; hour <= 10; hour++) {
      usage.push(row(seat, iso(hour), "big", { input: perHour / 10 * (hour < 5 ? 1 : 2) * 1e6 }));
      readings.push(reading(seat, hour, (perHour * hour + leak(hour)) / 10));
    }
    const result = fitCapacity(leaky, "openai", readings, usage);
    expect(result.factors.unlogged!.value).toBeCloseTo(2, 5);
    expect(result.factors["plan:seat"]!.value).toBeCloseTo(1_000, 3);
  });

  test("noise widens the errors, and a changed allowance shows by day", () => {
    const { readings, usage } = simulate(2_500, { small: 4, headless: 1.5 });
    const clean = fitCapacity(small, "openai", readings, usage), rounded = fitCapacity(small, "openai", readings.map(entry => ({ ...entry, percent: Math.round(entry.percent) })), usage);
    expect(clean.factors["plan:seat"]!.stderr).toBeLessThan(0.01);
    expect(rounded.factors["plan:seat"]!.stderr).toBeGreaterThan(1);
    expect(rounded.heldOutMedianError).toBeGreaterThan(0.001);
    // After hour 24 the same spend moves the meter twice as far.
    const shrunk = readings.map(entry => { const hour = (Date.parse(entry.at) - START) / HOUR; return hour <= 24 ? { ...entry, percent: entry.percent / 2 } : entry; }).filter(entry => entry.percent <= 100);
    const byDay = fitCapacity(small, "openai", shrunk, usage).errorByDay;
    expect(byDay["2026-06-01"]! * byDay["2026-06-02"]!).toBeLessThan(0);
  });

  test("the capped model's own meter counts only that model against its share", () => {
    // Seat c spent 250 units on each model: half its week, and half of the capped model's half.
    const capped = [reading("a", 5, 100, { meter: "model-cap" }), reading("c", 5, 50), reading("c", 5, 50, { meter: "model-cap" })];
    const usage = [...twoSeats.usage.filter(entry => entry.seat !== "a"), ...steady("a", "big"), row("c", iso(2), "big", { input: 25e6 }), row("c", iso(2), "small", { input: 62.5e6 })];
    const result = fitCapacity(small, "openai", [...twoSeats.readings, ...capped], usage);
    expect(result.steps).toBe(7);
    expect(result.medianError).toBeLessThan(1e-6);
  });

  test("spend from an allowance of its own does not move the plan's meter", () => {
    const apart = structuredClone(small);
    apart.providers.openai.models.push({ ...source.models[1]!, models: ["apart"], label: "Apart", basis: "published", ownWeeklyUnits: { value: 50, stderr: 1 } });
    const result = fitCapacity(apart, "openai", twoSeats.readings, [...twoSeats.usage, row("a", iso(3), "apart", { input: 9e9 })]);
    expect(result.factors["plan:seat"]!.value).toBeCloseTo(1_000, 4);
  });

  test("a finer meter lets small steps count for more", () => {
    // Seat a's small steps say the week is 10% bigger than its one large step does.
    const mixed = [...[1, 2, 3, 4, 5].map(hour => reading("a", hour, hour * 10 / 1.1)), reading("a", 10, 50 / 1.1 + 50), reading("b", 10, 100)];
    const weekWith = (meterStep: number) => {
      const metered = structuredClone(small);
      metered.providers.openai.meterStep = meterStep;
      return fitCapacity(metered, "openai", mixed, twoSeats.usage).factors["plan:seat"]!.value;
    };
    expect(weekWith(0.001)).toBeGreaterThan(weekWith(1));
  });

  test("the fit reports what it could not check and which steps it cannot explain", () => {
    const trace = fitCapacity(small, "openai", twoSeats.readings, [...twoSeats.usage, row("a", iso(3), "big", { cacheRead: 1_000 })]);
    expect(trace.unchecked).toEqual(["class:cacheRead"]);
    expect(trace.checks).toEqual({});
    const { readings, usage } = simulate(2_500, { small: 4, headless: 1.5 });
    const jumped = readings.map(entry => entry.seat === "a" && entry.at >= iso(20) ? { ...entry, percent: Math.min(100, entry.percent + 8) } : entry);
    const result = fitCapacity(small, "openai", jumped, usage);
    expect(result.missedByTenth).toBeGreaterThan(0);
    expect(result.missedByTenth).toBeLessThan(0.1);
  });

  test("the held-out error judges seats the fit never saw", () => {
    const { readings, usage } = simulate(2_500, { small: 4, headless: 1.5 });
    // Seat a alone records too much output, so only a fit that includes it can bend toward it.
    const odd = usage.map(entry => entry.seat === "a" ? { ...entry, output: entry.output * 1.5 } : entry);
    const result = fitCapacity(small, "openai", readings, odd);
    expect(result.heldOutMedianError).toBeGreaterThan(result.medianError);
  });

  test("rows it cannot use are refused, not dropped", () => {
    const fit = (extra: { reading?: Reading; usage?: UsageRow }) => () => fitCapacity(small, "openai", [...twoSeats.readings, ...(extra.reading ? [extra.reading] : [])], [...twoSeats.usage, ...(extra.usage ? [extra.usage] : [])]);
    expect(fit({ usage: row("a", iso(2), "gpt-9", { input: 1 }) })).toThrow("gpt-9");
    expect(fit({ usage: row("a", "yesterday", "big", { input: 1 }) })).toThrow("ISO time");
    expect(fit({ usage: row("a", iso(2), "big", { input: Number.NaN }) })).toThrow("token count");
    expect(fit({ reading: reading("a", 3, 101) })).toThrow("between 0 and 100");
    expect(fit({ reading: reading("a", 3, 10, { plan: "absent" }) })).toThrow("absent");
    expect(fit({ reading: reading("a", 3, 10, { meter: "daily" as Reading["meter"] }) })).toThrow("Unknown meter");
    expect(fit({ reading: reading("nobody", 3, 10) })).toThrow("no usage");
    const twoPlans = structuredClone(small);
    twoPlans.providers.openai.plans.larger = source.plans.seat!;
    expect(() => fitCapacity(twoPlans, "openai", [...twoSeats.readings, reading("a", 6, 60, { plan: "larger" })], twoSeats.usage)).toThrow("two plans");
    expect(() => fitCapacity(small, "openai", [], twoSeats.usage)).toThrow("readings file is empty");
    expect(() => fitCapacity(small, "openai", twoSeats.readings.filter(entry => entry.seat === "a"), twoSeats.usage)).toThrow("two seats");
  });
});

describe("subscription capacity command", () => {
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, repoPath("scripts/subscription-capacity.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  };

  test("prints the library's own numbers at the mix it was given", async () => {
    const { out, code } = await run("--json", "--cached", "0.9", "--output", "0.01", "--at", "2026-12-25", "--headless");
    expect(code).toBe(0);
    const rows = JSON.parse(out) as { provider: CapacityProvider; plan: string; model: string; week: { total: number } }[];
    const opus = rows.find(entry => entry.model === "claude-opus-5-6")!;
    expect(opus.week.total).toBeCloseTo(weekOf("anthropic", "max_20x", "claude-opus-5-6", { mix: { newInput: 0.099, cachedInput: 0.891, output: 0.01 }, atMs: Date.parse("2026-12-25"), headless: true }), 0);
    expect(rows.map(entry => entry.model)).not.toContain("gpt-6.2-astra");
  });

  test("refuses flags it cannot honor", async () => {
    const refused = await Promise.all([["--cached", ""], ["--cached", "1.2"], ["--at", "5"], ["--provider", "openai"], ["fit", "--headless"], ["fit", "extra"], ["fit", "--provider", "openai"]].map(args => run(...args)));
    expect(refused.map(({ code }) => code)).toEqual(refused.map(() => 1));
    expect(refused[0]!.err).toContain("from 0 to 1");
    expect(refused[3]!.err).toContain("does not apply");
  });
});
