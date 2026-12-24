/**
 * What a ChatGPT, Claude or Google AI subscription charges against its weekly allowance, per token class and model.
 *
 * A provider shows only the percent of a week used. Matching the tokens a seat spent between two readings
 * to the percent that passed gives the charge of each token class, in allowance units per million tokens:
 *
 *   charge = the model's input charge x the class rate x the launch rate
 *   percent used = sum(tokens x charge) / weekly units of the plan
 *
 * Classes must stay apart. New input, cached input and output differ by up to 200x, and a model's traffic
 * has its own mix of them, so one average per model measures the mix as much as the model.
 */
export type CapacityProvider = "openai" | "anthropic" | "antigravity";
export const TOKEN_CLASSES = ["input", "cacheRead", "cacheWrite5m", "cacheWrite1h", "output"] as const;
export type TokenClass = typeof TOKEN_CLASSES[number];
export type TokenCounts = Record<TokenClass, number>;
export interface Measured { value: number; stderr: number }
/** Shares of all tokens; they sum to 1. New input is prompt text the provider had not cached. */
export interface TokenMix { newInput: number; cachedInput: number; output: number }

export interface ModelCalibration {
  /** Models charged alike; the first is the one reported. */
  models: string[];
  label: string;
  /** Allowance units per million uncached input tokens. */
  input: Measured;
  /**
   * `reference`: the heavily used model every other charge is measured against, so a fit keeps it still.
   * `published`: the provider's own rate; a fit keeps it too, and reports in `checks` whether usage agrees.
   */
  basis: "reference" | "measured" | "published";
  /** Class rates that differ from the provider's. */
  classRates?: Partial<TokenCounts>;
  /**
   * API list dollars per million tokens, for comparison only. Claude's `newInput` is the price of its cache
   * writes at the recorded split of 5-minute writes (1.25x input) and 1-hour writes (2x input).
   */
  apiPrice: TokenMix;
  /** Largest share of the week this model may use. */
  weeklyShareCap?: number;
  /** Units of a weekly allowance apart from the plan's own; a fit of the plan's meter leaves this model out. */
  ownWeeklyUnits?: Measured;
  note?: string;
  /** How the charge was measured, for a reader who asks. */
  method?: string;
  /** A published charge with too little use behind it to test; reports show no error for it. */
  untested?: boolean;
  /** Needed to fit other models, but left out of reports. */
  superseded?: boolean;
}
export interface PlanCalibration { label: string; monthlyPriceUsd: number; weeklyUnits: Measured }
export interface Promotion { name: string; source: string; from: string; to: string; usageMultiplier: number }
export interface ProviderCalibration {
  apiPriceSource: string;
  /** How this provider's charges were measured, for a reader who asks. */
  method?: string;
  /** Charge of each class relative to uncached input. */
  classRates: TokenCounts;
  /** The class the provider's coding client puts new prompt text in. */
  newInputClass: TokenClass;
  /** Extra charge of runs started without a terminal (`claude -p`, SDK). */
  headlessRate?: Measured;
  /** Smallest step of the provider's percent meter, in points; 1 when it shows whole percents. */
  meterStep?: number;
  /** Units an hour spent on each seat that no ledger recorded, charged as the capped model. */
  unloggedUnitsPerHour?: Measured;
  plans: Record<string, PlanCalibration>;
  models: ModelCalibration[];
  promotions: Promotion[];
}
export interface Calibration { asOf: string; standardMix: TokenMix; providers: Record<CapacityProvider, ProviderCalibration> }

export interface CapacityEstimate {
  provider: CapacityProvider; plan: string; model: string; label: string;
  /** Tokens of one full week, or of the model's weekly cap, spent on this model alone. */
  week: TokenMix & { total: number };
  /** The same week when no prompt token comes from the cache or is written to it. */
  uncachedWeekTotal: number;
  monthTotal: number;
  /** Subscription dollars per million tokens when the allowance is fully used. */
  effectivePrice: { uncachedInput: number; cacheWrite: number; cacheRead: number; output: number; blended: number };
  /** API list dollars for the same tokens, divided by the effective price. */
  apiMultiple: number;
  /** One standard error of the token count from the measured charges, or undefined for an untested one. */
  relativeError?: number;
}

/**
 * One percent reading, counted from `windowStart`. `crossed` marks the moment the percent first showed;
 * meters round to the nearest percent, so it means half a point less than it says.
 */
export interface Reading { seat: string; plan: string; meter: "weekly" | "model-cap"; at: string; percent: number; windowStart: string; crossed?: boolean }
/** Tokens one seat finished spending at `at`, at minute granularity or finer. */
export interface UsageRow extends TokenCounts { seat: string; at: string; model: string; headless?: boolean }
export interface FitResult {
  steps: number; seats: number;
  /** Readings left out because spend from just before them may not have reached the ledger yet. */
  unsettledReadings: number;
  /** Steps whose percent rose with no recorded spend: more than a few mean the usage file is incomplete. */
  stepsWithoutSpend: number;
  /** Fitted values by factor: `plan:<id>`, `model:<label>`, `headless`, `unlogged`. */
  factors: Record<string, Measured>;
  medianError: number;
  /** Median error on steps of seats that were left out of the fit. */
  heldOutMedianError: number;
  /** Share of steps that miss by more than a tenth. */
  missedByTenth: number;
  /** Each fixed constant freed by itself, relative to its calibrated value: 1 means the data agree with it. */
  checks: Record<string, Measured>;
  /** Fixed constants with too little spend behind them to check. */
  unchecked: string[];
  /** Median signed error by the day a step began; a run of one sign means the allowance changed. */
  errorByDay: Record<string, number>;
}

const HOUR_MS = 3_600_000;
/** Requests still running when a reading was taken are logged only once they end. */
const SETTLE_MS = HOUR_MS / 2;
const HELD_OUT_GROUPS = 10;
const WEEK_MS = 168 * HOUR_MS;
export const WEEKS_PER_MONTH = 365.25 / 12 / 7;

function modelOf(provider: CapacityProvider, source: ProviderCalibration, model: string): ModelCalibration {
  const entry = source.models.find(candidate => candidate.models.includes(model));
  if (!entry) throw new Error(`No calibration for ${provider} model ${model}`);
  return entry;
}
const classRate = (source: ProviderCalibration, entry: ModelCalibration, tokenClass: TokenClass): number =>
  entry.classRates?.[tokenClass] ?? source.classRates[tokenClass];

/** Product of every promotion multiplier in force at `atMs`; 1 outside promotions. */
export function usageMultiplierAt(source: ProviderCalibration, atMs: number): number {
  return source.promotions.reduce((product, promotion) =>
    atMs >= Date.parse(promotion.from) && atMs < Date.parse(promotion.to) ? product * promotion.usageMultiplier : product, 1);
}

/** Integral over [fromMs, toMs] of `weigh(multiplier)`, splitting at every promotion edge. */
function overPromotions(source: ProviderCalibration, fromMs: number, toMs: number, weigh: (multiplier: number) => number): number {
  const edges = [fromMs, toMs, ...source.promotions.flatMap(promotion => [Date.parse(promotion.from), Date.parse(promotion.to)])]
    .filter(edge => edge >= fromMs && edge <= toMs).sort((a, b) => a - b);
  return edges.slice(1).reduce((sum, edge, i) => sum + (edge - edges[i]!) * weigh(usageMultiplierAt(source, edges[i]!)), 0);
}

/** What one full week of one plan buys on one model, and what its tokens cost at the subscription price. */
export function estimateCapacity(
  calibration: Calibration, provider: CapacityProvider, plan: string, model: string,
  options: { mix?: TokenMix; atMs?: number; headless?: boolean } = {},
): CapacityEstimate {
  const source = calibration.providers[provider];
  const seat = source.plans[plan];
  if (!seat) throw new Error(`No calibration for ${provider} plan ${plan}`);
  const entry = modelOf(provider, source, model);
  // Week sizes are measured in the reference model's charge, so its error is a published charge's error too.
  const reference = source.models.find(candidate => candidate.basis === "reference") ?? entry;
  const relative = (measured: Measured) => measured.stderr / measured.value;
  const mix = options.mix ?? calibration.standardMix;
  const { atMs } = options;
  const launch = options.headless ? source.headlessRate?.value ?? 1 : 1;
  const charge = (tokenClass: TokenClass) => entry.input.value * classRate(source, entry, tokenClass) * launch;
  const units: TokenMix = { newInput: charge(source.newInputClass), cachedInput: charge("cacheRead"), output: charge("output") };
  const weeklyUnits = entry.ownWeeklyUnits ?? seat.weeklyUnits;
  const perMillion = (rates: TokenMix) => mix.newInput * rates.newInput + mix.cachedInput * rates.cachedInput + mix.output * rates.output;
  const weekAt = (unitsPerMillion: number) => weeklyUnits.value * (entry.weeklyShareCap ?? 1) / unitsPerMillion * 1e6;
  const ordinaryWeek = weekAt(perMillion(units));
  /** How much further the allowance goes over the span that starts at `atMs`, promotions included. */
  const boostOver = (spanMs: number) => atMs === undefined ? 1 : overPromotions(source, atMs, atMs + spanMs, multiplier => 1 / multiplier) / spanMs;
  const weekBoost = boostOver(WEEK_MS), total = ordinaryWeek * weekBoost, monthBoost = boostOver(WEEKS_PER_MONTH * WEEK_MS);
  const dollarsPerUnit = seat.monthlyPriceUsd / (weeklyUnits.value * WEEKS_PER_MONTH * monthBoost);
  const blended = perMillion(units) * dollarsPerUnit;
  return {
    provider, plan, model, label: entry.label,
    week: { total, newInput: total * mix.newInput, cachedInput: total * mix.cachedInput, output: total * mix.output },
    uncachedWeekTotal: weekAt((1 - mix.output) * charge("input") + mix.output * units.output) * weekBoost,
    monthTotal: ordinaryWeek * WEEKS_PER_MONTH * monthBoost,
    effectivePrice: {
      uncachedInput: charge("input") * dollarsPerUnit, cacheWrite: charge("cacheWrite5m") * dollarsPerUnit,
      cacheRead: units.cachedInput * dollarsPerUnit, output: units.output * dollarsPerUnit, blended,
    },
    apiMultiple: perMillion(entry.apiPrice) / blended,
    ...(entry.untested ? {} : {
      relativeError: Math.hypot(relative(weeklyUnits), entry === reference ? 0 : relative(entry.input), entry.basis === "published" && !entry.ownWeeklyUnits ? relative(reference.input) : 0),
    }),
  };
}

/** Tokens of one kind inside a step, and the factors whose product is their charge. */
interface Spend { units: number; factors: readonly string[] }
interface Step { seat: string; plan: string; day: string; share: number; sigma: number; spend: Spend[] }

function timeOf(text: string, field: string): number {
  const at = Date.parse(text);
  if (Number.isNaN(at)) throw new Error(`${field} is not an ISO time: ${JSON.stringify(text)}`);
  return at;
}

interface Span { seat: string; from: number; to: number; cappedOnly: boolean }

/** Spend that finished after each span's start and by its end, from one walk over the sorted rows. */
function spendOver(provider: CapacityProvider, source: ProviderCalibration, usage: readonly UsageRow[], spans: readonly Span[]): Spend[][] {
  const kinds = source.models.flatMap(entry => [false, true].flatMap(headless => TOKEN_CLASSES.map(tokenClass => ({ entry, headless, tokenClass }))));
  const rowsBySeat = Map.groupBy(usage.map(row => {
    const model = source.models.findIndex(entry => entry.models.includes(row.model));
    if (model < 0) throw new Error(`No calibration for ${provider} model ${row.model}; its spend would be lost`);
    for (const key of TOKEN_CLASSES) if (!(Number.isFinite(row[key]) && row[key] >= 0)) throw new Error(`usage ${key} at ${row.at} is not a token count`);
    return { seat: row.seat, at: timeOf(row.at, "usage at"), row, first: (model * 2 + (row.headless ? 1 : 0)) * TOKEN_CLASSES.length };
  }), entry => entry.seat);
  const totalsAt = new Map<string, Float64Array>();
  for (const [seat, own] of Map.groupBy(spans, span => span.seat)) {
    const rows = rowsBySeat.get(seat)?.sort((a, b) => a.at - b.at);
    if (!rows) throw new Error("A seat has readings but no usage; its spend is missing from the usage file");
    const running = new Float64Array(kinds.length);
    let next = 0;
    for (const edge of [...new Set(own.flatMap(span => [span.from, span.to]))].sort((a, b) => a - b)) {
      for (; next < rows.length && rows[next]!.at <= edge; next++) {
        const { at, row, first } = rows[next]!, multiplier = usageMultiplierAt(source, at) / 1e6;
        TOKEN_CLASSES.forEach((key, i) => { running[first + i]! += row[key] * multiplier; });
      }
      totalsAt.set(`${seat}\0${edge}`, running.slice());
    }
  }
  return spans.map(({ seat, from, to, cappedOnly }) => {
    const before = totalsAt.get(`${seat}\0${from}`)!, after = totalsAt.get(`${seat}\0${to}`)!;
    return kinds.flatMap(({ entry, headless, tokenClass }, i) => {
      const tokens = after[i]! - before[i]!;
      if (tokens <= 0 || entry.ownWeeklyUnits || (cappedOnly && entry.weeklyShareCap === undefined)) return [];
      const factors = [`model:${entry.label}`, ...(headless && source.headlessRate ? ["headless"] : []), ...(tokenClass === "input" ? [] : [`class:${tokenClass}`])];
      return [{ units: tokens * entry.input.value * classRate(source, entry, tokenClass) * (headless ? source.headlessRate?.value ?? 1 : 1), factors }];
    });
  });
}

/** Cut each window into steps of at least `minStep` points: many mixes per window instead of one. */
function stepsOf(provider: CapacityProvider, source: ProviderCalibration, readings: readonly Reading[], usage: readonly UsageRow[], minStep: number) {
  if (!(minStep > 0)) throw new Error("The smallest step must be above 0 points");
  const cap = source.models.find(entry => entry.weeklyShareCap !== undefined)?.weeklyShareCap;
  const parsed = readings.map(reading => {
    if (!source.plans[reading.plan]) throw new Error(`No calibration for ${provider} plan ${reading.plan}`);
    if (reading.meter !== "weekly" && reading.meter !== "model-cap") throw new Error(`Unknown meter ${JSON.stringify(reading.meter)}`);
    if (reading.meter === "model-cap" && cap === undefined) throw new Error(`${provider} has no model with its own weekly cap`);
    if (!(typeof reading.percent === "number" && reading.percent >= 0 && reading.percent <= 100)) throw new Error(`reading percent at ${reading.at} is not between 0 and 100`);
    return { ...reading, time: timeOf(reading.at, "reading at"), start: timeOf(reading.windowStart, "reading windowStart"), level: Math.max(0, reading.percent - (reading.crossed ? 0.5 : 0)) };
  });
  const settledBy = usage.reduce((latest, row) => Math.max(latest, timeOf(row.at, "usage at")), -Infinity) - SETTLE_MS;
  const settled = parsed.filter(reading => reading.time <= settledBy);
  const cuts: (Span & { plan: string; gained: number; crossed: boolean })[] = [];
  for (const window of Map.groupBy(settled, reading => `${reading.seat}\0${reading.meter}\0${reading.start}`).values()) {
    const { seat, plan, meter, start } = window[0]!;
    if (window.some(reading => reading.plan !== plan)) throw new Error(`One window names two plans, ${plan} and another; split it where the plan changed`);
    let from = { time: start, level: 0 }, previous = 0;
    for (const reading of window.sort((a, b) => a.time - b.time)) {
      // A lower reading means the provider refilled the window early: measure on from there.
      if (reading.level < previous - 1) from = reading;
      previous = reading.level;
      const gained = reading.level - from.level;
      if (gained < minStep) continue;
      cuts.push({ seat, plan, from: from.time, to: reading.time, cappedOnly: meter === "model-cap", gained: gained / 100, crossed: reading.crossed === true });
      from = reading;
    }
  }
  const spends = spendOver(provider, source, usage, cuts);
  const recorded = cuts.map((cut, i) => ({ cut, spend: spends[i]! })).filter(({ spend }) => spend.length);
  const steps = recorded.map(({ cut, spend }): Step => {
    const hours = overPromotions(source, cut.from, cut.to, multiplier => multiplier) / HOUR_MS;
    return {
      seat: cut.seat, plan: cut.plan, day: new Date(cut.from).toISOString().slice(0, 10), share: cut.gained * (cut.cappedOnly ? cap! : 1),
      sigma: Math.hypot(0.01, (cut.crossed ? 0.0025 : 0.005) * (source.meterStep ?? 1) / cut.gained),
      spend: source.unloggedUnitsPerHour ? [...spend, { units: source.unloggedUnitsPerHour.value * hours, factors: ["unlogged"] }] : spend,
    };
  });
  return { steps, unsettledReadings: parsed.length - settled.length, stepsWithoutSpend: cuts.length - recorded.length };
}

function solve(matrix: number[][], vector: number[]): number[] {
  const rows = matrix.map((row, i) => [...row, vector[i]!]);
  for (let column = 0; column < rows.length; column++) {
    let pivot = column;
    for (let i = column + 1; i < rows.length; i++) if (Math.abs(rows[i]![column]!) > Math.abs(rows[pivot]![column]!)) pivot = i;
    if (Math.abs(rows[pivot]![column]!) < 1e-9) throw new Error("The readings do not separate these plans, models and rates; collect more varied usage");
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

/**
 * Robust Gauss-Newton on relative error. Every charge is a product of factors, so with logarithms as
 * parameters the slope of a factor is just the spend that carries it. Values are relative to the calibration.
 */
function fitFactors(source: ProviderCalibration, steps: readonly Step[], free: readonly string[]) {
  const logs = free.map(() => 0);
  const slot = new Map(free.map((name, i) => [name, i]));
  const evaluate = (step: Step) => {
    const slope = free.map(() => 0);
    let charged = 0;
    for (const { units, factors } of step.spend) {
      const slots = factors.flatMap(name => slot.get(name) ?? []);
      const value = units * Math.exp(slots.reduce((sum, i) => sum + logs[i]!, 0));
      charged += value;
      for (const i of slots) slope[i]! += value;
    }
    const plan = slot.get(`plan:${step.plan}`);
    const scale = 1 / (source.plans[step.plan]!.weeklyUnits.value * Math.exp(plan === undefined ? 0 : logs[plan]!) * step.share);
    if (plan !== undefined) slope[plan]! -= charged;
    return { error: charged * scale - 1, slope: slope.map(value => value * scale) };
  };
  const normal = () => {
    const matrix = free.map(() => free.map(() => 0)), bySeat = new Map<string, number[]>();
    for (const step of steps) {
      const { error, slope } = evaluate(step);
      const weight = 1 / (step.sigma ** 2 * Math.hypot(1, error / step.sigma / 2));
      const seat = bySeat.get(step.seat) ?? free.map(() => 0);
      bySeat.set(step.seat, seat);
      slope.forEach((a, i) => { seat[i]! += weight * a * error; slope.forEach((b, k) => { matrix[i]![k]! += weight * a * b; }); });
    }
    return { matrix, seats: [...bySeat.values()] };
  };
  for (let round = 0; ; round++) {
    const { matrix, seats } = normal();
    const change = solve(matrix, free.map((_, i) => seats.reduce((sum, seat) => sum + seat[i]!, 0)));
    change.forEach((value, i) => { logs[i]! -= Math.max(-0.5, Math.min(0.5, value)); });
    if (Math.max(...change.map(Math.abs)) < 1e-9) break;
    if (round === 300) throw new Error("The capacity fit did not converge");
  }
  const { matrix, seats } = normal();
  return {
    errorOf: (step: Step) => evaluate(step).error,
    /** One seat's steps share its habits and gaps, so the error is taken across seats, not steps. */
    ratioOf(name: string): Measured {
      const i = slot.get(name)!;
      const row = solve(matrix, free.map((_, k) => (k === i ? 1 : 0)));
      const variance = seats.reduce((sum, seat) => sum + seat.reduce((dot, value, k) => dot + value * row[k]!, 0) ** 2, 0) * seats.length / (seats.length - 1);
      const value = Math.exp(logs[i]!);
      return { value, stderr: value * Math.sqrt(variance) };
    },
  };
}

/** Plans and factors a sample can measure: one behind less than 0.1% of the spend would only describe noise. */
function measurable(steps: readonly Step[]): Set<string> {
  const units = new Map<string, number>();
  let total = 0;
  for (const step of steps) for (const spend of step.spend) {
    total += spend.units;
    for (const name of spend.factors) units.set(name, (units.get(name) ?? 0) + spend.units);
  }
  return new Set([...steps.map(step => `plan:${step.plan}`), ...[...units].filter(([, spent]) => spent > total * 0.001).map(([name]) => name)]);
}

/** Re-measure plan sizes, measured model charges, the headless rate and unlogged spend; published values stay. */
export function fitCapacity(
  calibration: Calibration, provider: CapacityProvider, readings: readonly Reading[], usage: readonly UsageRow[],
  options: { minStep?: number } = {},
): FitResult {
  const source = calibration.providers[provider];
  if (!readings.length || !usage.length) throw new Error(`The ${readings.length ? "usage" : "readings"} file is empty`);
  const { steps, unsettledReadings, stepsWithoutSpend } = stepsOf(provider, source, readings, usage, options.minStep ?? 5);
  const calibrated = new Map<string, number>([
    ...Object.entries(source.plans).map(([plan, { weeklyUnits }]) => [`plan:${plan}`, weeklyUnits.value] as const),
    ...source.models.filter(entry => entry.basis === "measured").map(entry => [`model:${entry.label}`, entry.input.value] as const),
    ...(source.headlessRate ? [["headless", source.headlessRate.value] as const] : []),
    ...(source.unloggedUnitsPerHour ? [["unlogged", source.unloggedUnitsPerHour.value] as const] : []),
  ]);
  // Units have no absolute size, so one charge must stay fixed for the rest to be measured against.
  const reference = source.models.find(entry => entry.basis === "reference");
  if (!reference) throw new Error(`${provider} needs one reference model`);
  const kept = new Set([reference, ...source.models.filter(entry => entry.superseded)].map(entry => `model:${entry.label}`));
  const all = measurable(steps), free = [...calibrated.keys()].filter(name => all.has(name));
  if (new Set(steps.map(step => step.seat)).size < 2) throw new Error("A fit needs at least two seats: its errors are measured between them");
  if (steps.length <= free.length) throw new Error(`${steps.length} steps cannot fit ${free.length} values`);
  const fitted = fitFactors(source, steps, free);
  // Seats are held out in at most ten groups, so the cost grows with the data and not with its square.
  const seats = [...new Set(steps.map(step => step.seat))].sort();
  const groupOf = new Map(seats.map((seat, i) => [seat, i % HELD_OUT_GROUPS]));
  const heldOut = [...Map.groupBy(steps, step => groupOf.get(step.seat)!).entries()].flatMap(([group, own]) => {
    const others = steps.filter(step => groupOf.get(step.seat) !== group), known = measurable(others);
    // Seats that alone show a plan or a model, or the reference model, cannot be predicted from the others.
    if ([...free, `model:${reference.label}`].some(name => !known.has(name)) || others.length <= free.length) return [];
    const withoutSeat = fitFactors(source, others, free);
    return own.map(step => Math.abs(withoutSeat.errorOf(step)));
  });
  const fixed = [...new Set(steps.flatMap(step => step.spend.flatMap(spend => spend.factors)))].filter(name => !calibrated.has(name) && !kept.has(name));
  const checks = fixed.filter(name => all.has(name))
    .map(name => [name, fitFactors(source, steps, [...free, name]).ratioOf(name)] as const);
  return {
    steps: steps.length, seats: seats.length, unsettledReadings, stepsWithoutSpend,
    factors: Object.fromEntries(free.map(name => {
      const { value, stderr } = fitted.ratioOf(name), unit = calibrated.get(name)!;
      return [name, { value: value * unit, stderr: stderr * unit }];
    })),
    medianError: median(steps.map(step => Math.abs(fitted.errorOf(step)))),
    heldOutMedianError: heldOut.length ? median(heldOut) : Number.NaN,
    missedByTenth: steps.filter(step => Math.abs(fitted.errorOf(step)) > 0.1).length / steps.length,
    checks: Object.fromEntries(checks), unchecked: fixed.filter(name => !all.has(name)),
    errorByDay: Object.fromEntries([...Map.groupBy(steps, step => step.day)].sort(([a], [b]) => a < b ? -1 : 1)
      .map(([day, opened]) => [day, median(opened.map(step => fitted.errorOf(step)))])),
  };
}
