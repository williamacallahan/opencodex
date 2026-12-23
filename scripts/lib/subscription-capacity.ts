/**
 * How many tokens one subscription seat's weekly allowance buys, per model.
 *
 * A provider reports only the percent of a week used. Dividing the priced tokens a seat spent by that
 * percent gives the size of the week. The meter does not charge every model at its published rate, so
 * each model also carries a measured `weight`: allowance charged / (tokens x published rate).
 *
 *   share of week used = sum over models(weight x tokens x rate) / weekly units of the plan
 *
 * OpenAI rates are the Codex credit card and its units are credits. Anthropic publishes no credit
 * card, so its rates start from API list prices and its units are list dollars of the reference model.
 * Its meter charges Opus and Sonnet cached reads about half their list price (fitted ratio 0.46, 95%
 * interval 0.36-0.62), so those two rates are halved. The rates stay in the calibration, apart from the
 * repository's price table, because plan sizes and weights hold only for the rates they were fitted with.
 *
 * Any use the ledger missed makes a week look smaller, so every plan size is a lower bound.
 */
import { calculateCost } from "../../src/usage/cost";
import type { Cost4 } from "../../src/usage/expected-prices";

export type CapacityProvider = "openai" | "anthropic";
export interface TokenCounts { input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number }
interface Measured { value: number; stderr: number }
export interface ModelCalibration {
  /** Models that share one weight; the first is the one reported. */
  models: string[];
  label: string;
  weight: Measured;
  /** `published`: taken from the rate card because too little usage was observed to measure it. */
  basis: "measured" | "reference" | "published";
  /** Share of each token class in observed traffic; sums to 1. */
  tokenMix: TokenCounts;
  /** Largest share of the week this model may use. */
  weeklyShareCap?: number;
  /** What a reader must know about this row, printed with it. */
  note?: string;
  /** Needed to fit other models, but superseded and left out of reports. */
  superseded?: boolean;
}
export interface Promotion { name: string; source: string; from: string; to: string; usageMultiplier: number }
export interface ProviderCalibration {
  unit: string;
  /** Units per million tokens. `cacheWrite` is the 5-minute rate; a 1-hour write costs 1.6x it. */
  rates: Record<string, Cost4>;
  plans: Record<string, { label: string; weeklyUnits: Measured }>;
  models: ModelCalibration[];
  promotions: Promotion[];
}
export interface Calibration { asOf: string; providers: Record<CapacityProvider, ProviderCalibration> }

export interface CapacityEstimate {
  provider: CapacityProvider; plan: string; model: string; label: string;
  weeklyTokens: number; monthlyTokens: number; weeklyOutputTokens: number;
  /** One standard error of the fit, as a fraction, or undefined when the model's weight was not measured. */
  relativeError?: number;
}

/** One percent reading of one meter of one seat, `percent` counted from `windowStart`. */
export interface Reading { seat: string; plan: string; meter: "weekly" | "model-cap"; at: string; percent: number; windowStart: string }
/** Tokens one seat spent on one model around `at`; any granularity from one request to one hour. */
export interface UsageRow extends TokenCounts { seat: string; at: string; model: string }
export interface FitResult {
  windows: number;
  plans: Record<string, Measured>;
  weights: Record<string, Measured>;
  medianError: number;
  /** Median signed error by the day a window opened; a run of one sign means the allowance changed. */
  errorByStartDay: Record<string, number>;
  /** Median error on each seat when that seat was left out of the fit. */
  heldOutMedianError: number;
}

export const WEEKS_PER_MONTH = 365.25 / 12 / 7;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const TOKEN_CLASSES = ["input", "cacheRead", "cacheWrite5m", "cacheWrite1h", "output"] as const;

function rateOf(provider: CapacityProvider, calibration: ProviderCalibration, model: string): Cost4 {
  const rate = calibration.rates[model];
  if (!rate) throw new Error(`No rate for ${provider} model ${model}; add it to the calibration's rates`);
  return rate;
}

/** Rate-card units (credits or list dollars) of these tokens, before the model's meter weight. */
export function publishedUnits(provider: CapacityProvider, calibration: ProviderCalibration, model: string, tokens: TokenCounts): number {
  return calculateCost({
    input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite5m + tokens.cacheWrite1h, cacheWrite1h: tokens.cacheWrite1h,
  }, rateOf(provider, calibration, model)).total;
}

/** Product of every promotion multiplier in force at `atMs`; 1 outside promotions. */
export function usageMultiplierAt(calibration: ProviderCalibration, atMs: number): number {
  return calibration.promotions.reduce((product, promotion) =>
    atMs >= Date.parse(promotion.from) && atMs < Date.parse(promotion.to) ? product * promotion.usageMultiplier : product, 1);
}

/** Allowance a month from `fromMs` holds relative to an ordinary month, counting each promotion only while it runs. */
export function monthlyBoost(calibration: ProviderCalibration, fromMs: number): number {
  const toMs = fromMs + WEEKS_PER_MONTH * WEEK_MS;
  const edges = [fromMs, toMs, ...calibration.promotions.flatMap(promotion => [Date.parse(promotion.from), Date.parse(promotion.to)])]
    .filter(edge => edge >= fromMs && edge <= toMs).sort((a, b) => a - b);
  return edges.slice(1).reduce((sum, edge, i) => sum + (edge - edges[i]!) / usageMultiplierAt(calibration, edges[i]!), 0) / (toMs - fromMs);
}

/** `cachedShare` replaces the observed cached share of prompt tokens, keeping the other proportions. */
export function mixWithCachedShare(mix: TokenCounts, cachedShare: number): TokenCounts {
  if (!(cachedShare >= 0 && cachedShare <= 1)) throw new Error("cached share must be between 0 and 1");
  const uncached = mix.input + mix.cacheWrite5m + mix.cacheWrite1h;
  const prompt = uncached + mix.cacheRead;
  const scale = uncached > 0 ? prompt * (1 - cachedShare) / uncached : 0;
  return {
    input: mix.input * scale, cacheWrite5m: mix.cacheWrite5m * scale, cacheWrite1h: mix.cacheWrite1h * scale,
    cacheRead: prompt * cachedShare, output: mix.output,
  };
}

/** Tokens one full week buys when the seat runs only this model (up to the model's own weekly cap). */
export function estimateCapacity(
  calibration: Calibration, provider: CapacityProvider, plan: string, model: string,
  options: { atMs?: number; cachedShare?: number; mix?: TokenCounts } = {},
): CapacityEstimate {
  const source = calibration.providers[provider];
  const seat = source.plans[plan];
  const entry = source.models.find(candidate => candidate.models.includes(model));
  if (!seat) throw new Error(`No calibration for ${provider} plan ${plan}`);
  if (!entry) throw new Error(`No calibration for ${provider} model ${model}`);
  const baseMix = options.mix ?? entry.tokenMix;
  const mix = options.cachedShare === undefined ? baseMix : mixWithCachedShare(baseMix, options.cachedShare);
  const ordinaryWeek = seat.weeklyUnits.value * (entry.weeklyShareCap ?? 1) / (publishedUnits(provider, source, model, mix) * entry.weight.value);
  const weeklyTokens = options.atMs === undefined ? ordinaryWeek : ordinaryWeek / usageMultiplierAt(source, options.atMs);
  return {
    provider, plan, model, label: entry.label, weeklyTokens,
    monthlyTokens: ordinaryWeek * WEEKS_PER_MONTH * (options.atMs === undefined ? 1 : monthlyBoost(source, options.atMs)),
    weeklyOutputTokens: weeklyTokens * mix.output,
    ...(entry.basis === "published" ? {} : {
      relativeError: Math.hypot(seat.weeklyUnits.stderr / seat.weeklyUnits.value, entry.weight.stderr / entry.weight.value),
    }),
  };
}

interface FitWindow { seat: string; plan: string; startDay: string; share: number; cap: number; units: number[] }

function timeOf(text: string, field: string): number {
  const at = Date.parse(text);
  if (Number.isNaN(at)) throw new Error(`${field} is not an ISO time: ${JSON.stringify(text)}`);
  return at;
}

/** The latest usable reading of each window and meter, with the priced spend that led to it. */
function fitWindows(
  provider: CapacityProvider, source: ProviderCalibration, readings: readonly Reading[], usage: readonly UsageRow[],
  minPercent: number, sinceMs: number,
): FitWindow[] {
  const spendBySeat = Map.groupBy(usage.map(row => {
    const model = source.models.findIndex(entry => entry.models.includes(row.model));
    if (model < 0) throw new Error(`No calibration entry for ${provider} model ${row.model}; its spend would be lost`);
    for (const key of TOKEN_CLASSES) if (!(Number.isFinite(row[key]) && row[key] >= 0)) throw new Error(`usage ${key} at ${row.at} is not a token count`);
    const at = timeOf(row.at, "usage at");
    return { seat: row.seat, at, model, units: publishedUnits(provider, source, row.model, row) * usageMultiplierAt(source, at) };
  }), row => row.seat);
  const best = new Map<string, { reading: Reading; from: number; to: number }>();
  for (const reading of readings) {
    if (!(reading.percent >= 0 && reading.percent <= 100)) throw new Error(`reading percent at ${reading.at} is not between 0 and 100`);
    const from = timeOf(reading.windowStart, "reading windowStart"), to = timeOf(reading.at, "reading at");
    if (reading.percent < minPercent || from < sinceMs) continue;
    const key = `${reading.seat}\0${reading.meter}\0${from}`;
    const current = best.get(key);
    // The earliest reading at the highest percent: later ones repeat it while spend may go on.
    if (!current || reading.percent > current.reading.percent || (reading.percent === current.reading.percent && to < current.to)) best.set(key, { reading, from, to });
  }
  return [...best.values()].flatMap(({ reading, from, to }) => {
    const capped = reading.meter === "model-cap";
    const cap = capped ? source.models.find(entry => entry.weeklyShareCap !== undefined)?.weeklyShareCap : 1;
    if (cap === undefined) throw new Error(`${provider} has no model with its own weekly cap`);
    const units = source.models.map(() => 0);
    for (const spend of spendBySeat.get(reading.seat) ?? []) {
      if (spend.at < from || spend.at >= to || (capped && source.models[spend.model]!.weeklyShareCap === undefined)) continue;
      units[spend.model]! += spend.units;
    }
    return units.some(value => value > 0)
      ? [{ seat: reading.seat, plan: reading.plan, startDay: new Date(from).toISOString().slice(0, 10), share: reading.percent / 100, cap, units }] : [];
  });
}

function solve(matrix: number[][], vector: number[]): number[] {
  const rows = matrix.map((row, i) => [...row, vector[i]!]);
  for (let column = 0; column < rows.length; column++) {
    let pivot = column;
    for (let i = column + 1; i < rows.length; i++) if (Math.abs(rows[i]![column]!) > Math.abs(rows[pivot]![column]!)) pivot = i;
    if (Math.abs(rows[pivot]![column]!) < 1e-12) throw new Error("The windows do not separate these plans and models; collect more varied usage");
    [rows[column], rows[pivot]] = [rows[pivot]!, rows[column]!];
    for (let i = 0; i < rows.length; i++) {
      if (i === column) continue;
      const factor = rows[i]![column]! / rows[column]![column]!;
      for (let k = column; k <= rows.length; k++) rows[i]![k]! -= factor * rows[column]![k]!;
    }
  }
  return rows.map((row, i) => row[rows.length]! / row[i]!);
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** Robust Gauss-Newton on relative error over log(plan units) and log(free weights), so both stay positive. */
function fitParameters(source: ProviderCalibration, windows: readonly FitWindow[], plans: readonly string[], free: readonly number[], outlier: number) {
  const parameters = [...plans.map(plan => Math.log(source.plans[plan]!.weeklyUnits.value)), ...free.map(i => Math.log(source.models[i]!.weight.value))];
  const evaluate = (window: FitWindow) => {
    const planIndex = plans.indexOf(window.plan);
    const charged = window.units.map((units, i) => {
      const slot = free.indexOf(i);
      return units * (slot < 0 ? source.models[i]!.weight.value : Math.exp(parameters[plans.length + slot]!));
    });
    const predicted = charged.reduce((sum, units) => sum + units, 0) / (Math.exp(parameters[planIndex]!) * window.cap) / window.share;
    const scale = predicted / charged.reduce((sum, units) => sum + units, 0);
    return { error: predicted - 1, slope: [...plans.map((_, i) => i === planIndex ? -predicted : 0), ...free.map(i => charged[i]! * scale)] };
  };
  const normal = () => {
    const matrix = parameters.map(() => parameters.map(() => 0)), gradient = parameters.map(() => 0);
    const seatGradients = new Map<string, number[]>();
    for (const window of windows) {
      const { error, slope } = evaluate(window);
      const trust = 1 / (1 + (error / outlier) ** 2);
      const seat = seatGradients.get(window.seat) ?? parameters.map(() => 0);
      seatGradients.set(window.seat, seat);
      slope.forEach((a, i) => {
        gradient[i]! += trust * a * error; seat[i]! += trust * a * error;
        slope.forEach((b, k) => { matrix[i]![k]! += trust * a * b; });
      });
    }
    return { matrix, gradient, seatGradients: [...seatGradients.values()] };
  };
  for (let round = 0; round < 200; round++) {
    const { matrix, gradient } = normal();
    const step = solve(matrix, gradient);
    step.forEach((change, i) => { parameters[i]! -= Math.max(-0.5, Math.min(0.5, change)); });
    if (Math.max(...step.map(Math.abs)) < 1e-9) break;
    if (round === 199) throw new Error("The capacity fit did not converge");
  }
  const { matrix, seatGradients } = normal();
  // One seat's windows share its habits and gaps, so the error is taken across seats, not windows.
  const measured = (i: number): Measured => {
    const row = solve(matrix, parameters.map((_, k) => (k === i ? 1 : 0)));
    const variance = seatGradients.reduce((sum, seat) => sum + seat.reduce((dot, slope, k) => dot + slope * row[k]!, 0) ** 2, 0);
    const value = Math.exp(parameters[i]!);
    return { value, stderr: value * Math.sqrt(variance * seatGradients.length / Math.max(1, seatGradients.length - 1)) };
  };
  return { measured, errorOf: (window: FitWindow) => evaluate(window).error };
}

/** Re-measure plan sizes and every `measured` weight; `reference` and `published` weights stay fixed. */
export function fitCapacity(
  calibration: Calibration, provider: CapacityProvider, readings: readonly Reading[], usage: readonly UsageRow[],
  options: { minPercent?: number; outlier?: number; sinceMs?: number } = {},
): FitResult {
  const source = calibration.providers[provider];
  const windows = fitWindows(provider, source, readings, usage, options.minPercent ?? 50, options.sinceMs ?? -Infinity);
  const plans = [...new Set(windows.map(window => window.plan))].sort();
  for (const plan of plans) if (!source.plans[plan]) throw new Error(`No calibration for ${provider} plan ${plan}`);
  const free = source.models.flatMap((entry, i) => entry.basis === "measured" && windows.some(window => window.units[i]! > 0) ? [i] : []);
  if (windows.length <= plans.length + free.length) throw new Error(`${windows.length} windows cannot fit ${plans.length + free.length} parameters`);
  const outlier = options.outlier ?? 0.1;
  const fitted = fitParameters(source, windows, plans, free, outlier);
  const heldOut = [...new Set(windows.map(window => window.seat))].flatMap(seat => {
    const training = windows.filter(window => window.seat !== seat);
    // A seat that alone shows a plan or a model cannot be predicted from the others.
    if (plans.some(plan => !training.some(window => window.plan === plan)) || free.some(i => !training.some(window => window.units[i]! > 0))
      || training.length <= plans.length + free.length) return [];
    const withoutSeat = fitParameters(source, training, plans, free, outlier);
    return windows.filter(window => window.seat === seat).map(window => Math.abs(withoutSeat.errorOf(window)));
  });
  return {
    windows: windows.length,
    plans: Object.fromEntries(plans.map((plan, i) => [plan, fitted.measured(i)])),
    weights: Object.fromEntries(free.map((index, i) => [source.models[index]!.label, fitted.measured(plans.length + i)])),
    errorByStartDay: Object.fromEntries([...Map.groupBy(windows, window => window.startDay)].sort(([a], [b]) => a < b ? -1 : 1)
      .map(([day, opened]) => [day, median(opened.map(window => fitted.errorOf(window)))])),
    medianError: median(windows.map(window => Math.abs(fitted.errorOf(window)))),
    heldOutMedianError: heldOut.length ? median(heldOut) : Number.NaN,
  };
}

/** Observed share of each token class, for refreshing a model's `tokenMix`. */
export function tokenMixOf(rows: readonly TokenCounts[]): TokenCounts {
  const sum = (key: typeof TOKEN_CLASSES[number]) => rows.reduce((total, row) => total + row[key], 0);
  const total = TOKEN_CLASSES.reduce((all, key) => all + sum(key), 0);
  return { input: sum("input") / total, cacheRead: sum("cacheRead") / total, cacheWrite5m: sum("cacheWrite5m") / total, cacheWrite1h: sum("cacheWrite1h") / total, output: sum("output") / total };
}
