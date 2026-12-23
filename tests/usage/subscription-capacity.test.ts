import { describe, expect, test } from "bun:test";
import calibrationFile from "../../scripts/subscription-capacity.calibration.json";
import {
  estimateCapacity, fitCapacity, publishedUnits, WEEKS_PER_MONTH,
  type Calibration, type CapacityProvider, type Reading, type TokenCounts, type UsageRow,
} from "../../scripts/lib/subscription-capacity";

const calibration: Calibration = calibrationFile;
const HOUR = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** Seats that burn a known week at varied model mixes, so a correct fit must recover the known values. */
function simulate(provider: CapacityProvider, truth: { plans: Record<string, number>; weights: Record<string, number> }, start: string) {
  const source = calibration.providers[provider];
  const readings: Reading[] = [], usage: UsageRow[] = [];
  let seed = 7;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const windowStart = Date.parse(start);
  for (const plan of Object.keys(truth.plans)) for (let n = 0; n < 12; n++) {
    const seat = `${plan}-${n}`, percent = 60 + Math.floor(random() * 41);
    const parts = source.models.map(() => random() ** 2);
    const total = parts.reduce((a, b) => a + b, 0);
    source.models.forEach((entry, i) => {
      const weight = truth.weights[entry.label] ?? entry.weight.value;
      const perToken = publishedUnits(provider, source, entry.models[0]!, entry.tokenMix) * weight;
      const at = windowStart + (1 + i) * HOUR;
      const promotion = source.promotions.find(p => at >= Date.parse(p.from) && at < Date.parse(p.to))?.usageMultiplier ?? 1;
      const tokens = truth.plans[plan]! * percent / 100 * parts[i]! / total / perToken / promotion;
      const mix = entry.tokenMix;
      usage.push({ seat, at: iso(at), model: entry.models[0]!, input: mix.input * tokens, cacheRead: mix.cacheRead * tokens,
        cacheWrite5m: mix.cacheWrite5m * tokens, cacheWrite1h: mix.cacheWrite1h * tokens, output: mix.output * tokens });
    });
    readings.push({ seat, plan, meter: "weekly", at: iso(windowStart + 24 * HOUR), percent, windowStart: iso(windowStart) });
    // Spend after the reading must not be charged to it.
    usage.push({ ...usage.at(-1)!, at: iso(windowStart + 30 * HOUR) });
  }
  return { readings, usage };
}

/** One plan of 1,000 units; a capped reference model, a model charged at half its rate, and round rates. */
const small: Calibration = (() => {
  const provider = {
    unit: "test units",
    rates: { capped: { input: 10, cacheRead: 1, cacheWrite: 10, output: 100 }, halved: { input: 10, cacheRead: 1, cacheWrite: 10, output: 100 } },
    plans: { seat: { label: "Seat", weeklyUnits: { value: 1_000, stderr: 30 } } },
    models: [
      { models: ["capped"], label: "Capped", basis: "reference" as const, weight: { value: 1, stderr: 0 }, weeklyShareCap: 0.5, tokenMix: { input: 0, cacheRead: 1, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 } },
      { models: ["halved"], label: "Halved", basis: "measured" as const, weight: { value: 0.5, stderr: 0.02 }, tokenMix: { input: 0.1, cacheRead: 0.5, cacheWrite5m: 0.1, cacheWrite1h: 0.1, output: 0.2 } },
    ],
    promotions: [],
  };
  return { asOf: "2026-12-23", providers: { openai: provider, anthropic: provider } };
})();
const NONE: TokenCounts = { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 };
const spend = (seat: string, at: string, model: string, cacheRead: number): UsageRow => ({ ...NONE, seat, at, model, cacheRead });
const weekly = (seat: string, percent: number, at = "2026-12-05T00:00:00Z"): Reading => ({ seat, plan: "seat", meter: "weekly", at, percent, windowStart: "2026-12-01T00:00:00Z" });
const DAY2 = "2026-12-02T00:00:00Z";
/** Three seats at 100% on known spend: 1M cached tokens are 1 unit, half that on the halved model. */
const full = {
  readings: [weekly("a", 100), weekly("b", 100), weekly("c", 100), weekly("d", 100)],
  usage: [spend("a", DAY2, "capped", 1e9), spend("b", DAY2, "halved", 2e9), spend("c", DAY2, "capped", 5e8), spend("c", DAY2, "halved", 1e9), spend("d", DAY2, "capped", 2e8), spend("d", DAY2, "halved", 1.6e9)],
};

describe("subscription capacity", () => {
  test("tokens per week follow the rate, the weight, the mix and the model's cap", () => {
    // Per million tokens: 0.1x10 + 0.5x1 + 0.1x10 + 0.1x16 (1-hour write) + 0.2x100 = 24.1 units, half charged.
    const halved = estimateCapacity(small, "openai", "seat", "halved");
    expect(halved.weeklyTokens).toBeCloseTo(1_000 / 12.05 * 1e6, 0);
    expect(halved.weeklyOutputTokens).toBeCloseTo(200 / 12.05 * 1e6, 0);
    expect(halved.relativeError).toBeCloseTo(0.05, 9);
    expect(estimateCapacity(small, "openai", "seat", "capped").weeklyTokens).toBeCloseTo(500e6, 0);
    expect(() => estimateCapacity(small, "openai", "seat", "absent")).toThrow("absent");
    const unpriced = structuredClone(small);
    delete unpriced.providers.openai.rates.halved;
    expect(() => estimateCapacity(unpriced, "openai", "seat", "halved")).toThrow("No rate");
  });

  test("a reading is charged only its own window's spend, up to its earliest highest percent", () => {
    const { readings, usage } = full;
    const noisy = fitCapacity(small, "openai",
      [...readings, weekly("a", 60, "2026-12-03T00:00:00Z"), weekly("a", 100, "2026-12-06T00:00:00Z"), weekly("a", 10, "2026-12-01T01:00:00Z"),
        // Too little of this window was used to measure anything.
        { ...weekly("a", 20), windowStart: "2026-12-01T12:00:00Z" }],
      [...usage, spend("a", "2026-11-30T23:59:59Z", "capped", 9e9), spend("a", "2026-12-05T00:00:00Z", "capped", 9e9), spend("z", DAY2, "capped", 9e9)]);
    expect(noisy.windows).toBe(4);
    expect(noisy.plans.seat!.value).toBeCloseTo(1_000, 3);
    expect(noisy.weights.Halved!.value).toBeCloseTo(0.5, 6);
    expect(Object.keys(noisy.errorByStartDay)).toEqual(["2026-12-01"]);
  });

  test("the capped model's own meter counts only that model against its share of the week", () => {
    const { readings, usage } = full;
    const result = fitCapacity(small, "openai", [...readings, { ...weekly("d", 80), meter: "model-cap" }],
      usage.map(row => row.seat === "d" && row.model === "capped" ? { ...row, cacheRead: 4e8 } : row.seat === "d" ? { ...row, cacheRead: 1.2e9 } : row));
    expect(result.windows).toBe(5);
    expect(result.plans.seat!.value).toBeCloseTo(1_000, 3);
    expect(result.medianError).toBeLessThan(1e-6);
  });

  test("a model only one seat used still fits", () => {
    const { readings, usage } = full;
    const result = fitCapacity(small, "openai", readings, usage.map(row => row.seat === "b" ? row : { ...row, model: "capped", cacheRead: row.model === "halved" ? row.cacheRead / 2 : row.cacheRead }));
    expect(result.weights.Halved!.value).toBeCloseTo(0.5, 6);
  });

  test("windows before the start date are left out, and malformed rows are refused", () => {
    const { readings, usage } = full;
    const fit = (extra: { readings?: Reading[]; usage?: UsageRow[] }) => fitCapacity(small, "openai", [...readings, ...extra.readings ?? []], [...usage, ...extra.usage ?? []], { sinceMs: Date.parse("2026-11-30T00:00:00Z") });
    expect(fit({ readings: [{ ...weekly("a", 100), windowStart: "2026-11-20T00:00:00Z" }] }).windows).toBe(4);
    expect(() => fit({ usage: [spend("a", "yesterday", "capped", 1)] })).toThrow("ISO time");
    expect(() => fit({ usage: [spend("a", DAY2, "capped", Number.NaN)] })).toThrow("token count");
    expect(() => fit({ readings: [weekly("a", 101)] })).toThrow("between 0 and 100");
  });

  test("the fit recovers plan sizes and model weights it was not told", () => {
    const { readings, usage } = simulate("openai", { plans: { pro: 40_000, promax: 90_000 }, weights: { "GPT-6.3 Astra": 0.8, "GPT-6.2 Astra": 0.6 } }, "2026-12-03T00:00:00Z");
    const result = fitCapacity(calibration, "openai", readings, usage);
    expect(result.plans.pro!.value).toBeCloseTo(40_000, 0);
    expect(result.plans.promax!.value).toBeCloseTo(90_000, 0);
    expect(result.weights["GPT-6.3 Astra"]!.value).toBeCloseTo(0.8, 4);
    expect(result.weights["GPT-6.2 Astra"]!.value).toBeCloseTo(0.6, 4);
    expect(result.heldOutMedianError).toBeLessThan(1e-6);
  });

  test("a promotion week fits the same ordinary week", () => {
    const { readings, usage } = simulate("anthropic", { plans: { max_20x: 2_000 }, weights: { "Claude Opus 5.6": 0.5, "Claude Sonnet 5.6": 0.9 } }, "2026-12-23T00:00:00Z");
    const result = fitCapacity(calibration, "anthropic", readings, usage);
    expect(result.plans.max_20x!.value).toBeCloseTo(2_000, 1);
    expect(result.weights["Claude Opus 5.6"]!.value).toBeCloseTo(0.5, 4);
    expect(result.weights["Claude Sonnet 5.6"]!.value).toBeCloseTo(0.9, 4);
  });

  test("spend on a model the calibration does not know is refused, not dropped", () => {
    const { readings, usage } = simulate("openai", { plans: { pro: 40_000, promax: 90_000 }, weights: {} }, "2026-12-03T00:00:00Z");
    expect(() => fitCapacity(calibration, "openai", readings, [...usage, { ...usage[0]!, model: "gpt-9" }])).toThrow("gpt-9");
  });

  test("Terra buys twice the tokens of Sol at one token mix, and a month is 4.35 weeks", () => {
    const sol = calibration.providers.openai.models.find(entry => entry.models.includes("gpt-6.2-sol"))!;
    const sameMix = structuredClone(calibration);
    sameMix.providers.openai.models.find(entry => entry.models.includes("gpt-6.1-terra"))!.tokenMix = sol.tokenMix;
    const terra = estimateCapacity(sameMix, "openai", "pro", "gpt-6.1-terra");
    expect(terra.weeklyTokens / estimateCapacity(sameMix, "openai", "pro", "gpt-6.2-sol").weeklyTokens).toBeCloseTo(2, 6);
    expect(terra.monthlyTokens / terra.weeklyTokens).toBeCloseTo(WEEKS_PER_MONTH, 9);
  });

  test("the holiday promotion doubles Claude only while it runs", () => {
    const at = (time?: string) => estimateCapacity(calibration, "anthropic", "max_20x", "claude-opus-5-6", time ? { atMs: Date.parse(time) } : {});
    expect(at("2026-12-25T00:00:00Z").weeklyTokens / at().weeklyTokens).toBeCloseTo(2, 9);
    expect(at("2027-01-04T00:00:00Z").weeklyTokens).toBe(at().weeklyTokens);
    // Ten of the month's 30.4375 days are left in the promotion.
    expect(at("2026-12-25T00:00:00Z").monthlyTokens / at().monthlyTokens).toBeCloseTo(1 + 10 / 30.4375, 9);
  });

  test("less cached input buys fewer tokens", () => {
    const at = (cachedShare: number) => estimateCapacity(calibration, "anthropic", "max_20x", "claude-opus-5-6", { cachedShare }).weeklyTokens;
    expect(at(0.9)).toBeLessThan(at(0.98));
    expect(() => at(1.2)).toThrow("between 0 and 1");
  });

  test("every calibrated token mix sums to one", () => {
    for (const provider of Object.values(calibration.providers)) for (const entry of provider.models)
      expect(Object.values(entry.tokenMix).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 4);
  });
});
