/**
 * Show what a ChatGPT, Claude or Google AI subscription really costs per million tokens, and how many a week buys.
 *
 *   bun scripts/subscription-capacity.ts [--cached <0..1>] [--output <0..1>] [--headless] [--at now|<ISO time>] [--json]
 *   bun scripts/subscription-capacity.ts fit --provider openai|anthropic|antigravity --readings <file> --usage <file> [--min-step 5]
 *
 * Every model is shown at one token mix, so rows compare. `--cached` is the cached share of prompt tokens
 * and `--output` the output share of all tokens; both default to the mix observed in agent traffic.
 * Without `--at`, estimates describe an ordinary week and month; with it, the week and the month that start
 * then, counting each promotion only while it runs. `--headless` prices `claude -p` and SDK runs.
 *
 * `fit` reads two JSON Lines files (the `Reading` and `UsageRow` types in src/usage/subscription-capacity.ts)
 * and prints new values for src/usage/subscription-capacity.calibration.json. Usage must hold every token each seat
 * spent from any client, or the week looks smaller than it is. In its output, a `checks` value far from 1
 * means a fixed rate no longer holds, `stepsWithoutSpend` above a few means usage is missing, and `errorByDay`
 * staying on one side of 0 means the allowance changed: refit on readings from after that day.
 * Keep both files out of the repository: they describe real accounts.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import calibrationFile from "../src/usage/subscription-capacity.calibration.json";
import {
  estimateCapacity, fitCapacity, WEEKS_PER_MONTH,
  type Calibration, type CapacityEstimate, type CapacityProvider, type Reading, type TokenMix, type UsageRow,
} from "../src/usage/subscription-capacity";

const calibration = calibrationFile as Calibration;
const PROVIDERS: readonly CapacityProvider[] = ["anthropic", "openai", "antigravity"];
const FIT_FLAGS: ReadonlySet<string> = new Set(["provider", "readings", "usage", "min-step"]);

function jsonLines<Row>(path: string): Row[] {
  return readFileSync(path, "utf8").split("\n").flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      const row: unknown = JSON.parse(line);
      if (typeof row === "object" && row !== null && !Array.isArray(row)) return [row as Row];
    } catch { /* reported below with its line number */ }
    throw new Error(`${path}:${i + 1} is not a JSON object`);
  });
}

function numberFlag(text: string | undefined, name: string, max: number): number | undefined {
  if (text === undefined) return undefined;
  const value = text.trim() === "" ? Number.NaN : Number(text);
  if (!(value >= 0 && value <= max)) throw new Error(`--${name} must be a number from 0 to ${max}`);
  return value;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`fit needs --${name}`);
  return value;
}

/** The standard mix, with its cached share of the prompt or its output share replaced. */
function mixFrom(cached: number | undefined, output: number | undefined): TokenMix {
  const standard = calibration.standardMix;
  const outputShare = output ?? standard.output;
  const cachedShare = cached ?? standard.cachedInput / (standard.cachedInput + standard.newInput);
  return { output: outputShare, cachedInput: (1 - outputShare) * cachedShare, newInput: (1 - outputShare) * (1 - cachedShare) };
}

/** What the figures below assume about promotions and launch, so no table can be read under the wrong terms. */
function terms(atMs: number | undefined, headless: boolean): string[] {
  const now = Date.now();
  const promotions = PROVIDERS.flatMap(provider => calibration.providers[provider].promotions).map(promotion => {
    const until = `until ${promotion.to}`;
    if (atMs !== undefined) return atMs < Date.parse(promotion.to) && atMs + WEEKS_PER_MONTH * 7 * 86_400_000 > Date.parse(promotion.from)
      ? `${promotion.name} (Claude usage counts at ${promotion.usageMultiplier}x ${until}) is included while it runs, with the allowance spent evenly over time.` : "";
    return now >= Date.parse(promotion.from) && now < Date.parse(promotion.to)
      ? `${promotion.name} is running: Claude usage counts at ${promotion.usageMultiplier}x ${until}. These are ordinary weeks; add --at now to include it.` : "";
  });
  return [...promotions.filter(Boolean), ...(headless ? ["Headless runs: Claude rows carry the measured extra charge; ChatGPT has none on record."] : [])];
}

function report(rows: readonly CapacityEstimate[], mix: TokenMix, notes: readonly string[], dated: boolean): void {
  const planOf = (row: CapacityEstimate) => calibration.providers[row.provider].plans[row.plan]!.label;
  const dollars = (price: number) => `$${price.toFixed(price < 0.01 ? 4 : 3)}`;
  const tokens = (count: number) => count >= 1e9 ? `${(count / 1e9).toFixed(count < 1e10 ? 2 : 1)}B` : `${(count / 1e6).toFixed(0)}M`;
  const percent = (share: number) => `${Number((share * 100).toFixed(2))}%`;
  console.log(`Calibrated ${calibration.asOf}. Mix: ${percent(mix.newInput)} new input, ${percent(mix.cachedInput)} cached input, ${percent(mix.output)} output.`);
  for (const note of notes) console.log(note);
  console.log(`\nEffective price per million tokens when the whole allowance is used${dated ? ", averaged over the month that starts then" : ""}`);
  console.table(rows.map(row => ({
    plan: planOf(row), model: row.label, "uncached input": dollars(row.effectivePrice.uncachedInput), "cache write": dollars(row.effectivePrice.cacheWrite), "cache read": dollars(row.effectivePrice.cacheRead),
    output: dollars(row.effectivePrice.output), "at this mix": dollars(row.effectivePrice.blended), "API price": `${row.apiMultiple.toFixed(0)}x as much`,
  })));
  console.log("\nTokens if the seat ran only that model at this mix");
  console.table(rows.map(row => ({
    plan: planOf(row), model: row.label, "week total": tokens(row.week.total), "new input": tokens(row.week.newInput), "cached input": tokens(row.week.cachedInput),
    output: tokens(row.week.output), "week, no caching": tokens(row.uncachedWeekTotal), "month total": tokens(row.monthTotal), "measured within": row.relativeError === undefined ? "untested" : `±${(row.relativeError * 100).toFixed(1)}%`,
  })));
  for (const provider of PROVIDERS) {
    const { method, models } = calibration.providers[provider];
    if (method) console.log(method);
    for (const entry of models) {
      if (entry.superseded) continue;
      for (const text of [entry.note, entry.method]) if (text) console.log(text);
    }
  }
}

function main(): void {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      cached: { type: "string" }, output: { type: "string" }, headless: { type: "boolean" }, at: { type: "string" }, json: { type: "boolean" },
      provider: { type: "string" }, readings: { type: "string" }, usage: { type: "string" }, "min-step": { type: "string" },
    },
  });
  const command = positionals.join(" ");
  if (command !== "" && command !== "fit") throw new Error(`Unknown command ${command}; expected fit or no command`);
  const misplaced = Object.keys(values).find(flag => (command === "fit") !== FIT_FLAGS.has(flag));
  if (misplaced) throw new Error(`--${misplaced} does not apply to ${command === "fit" ? "fit" : "an estimate"}`);
  if (command === "fit") {
    const provider = PROVIDERS.find(candidate => candidate === values.provider);
    if (!provider) throw new Error(`fit needs --provider ${PROVIDERS.join(", ")}`);
    const minStep = numberFlag(values["min-step"], "min-step", 100);
    const result = fitCapacity(calibration, provider, jsonLines<Reading>(required(values.readings, "readings")),
      jsonLines<UsageRow>(required(values.usage, "usage")), minStep === undefined ? {} : { minStep });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (values.at !== undefined && values.at !== "now" && !/^\d{4}-\d{2}-\d{2}(T.+)?$/.test(values.at)) throw new Error("--at must be an ISO time or now");
  const atMs = values.at === undefined ? undefined : values.at === "now" ? Date.now() : Date.parse(values.at);
  if (atMs !== undefined && Number.isNaN(atMs)) throw new Error("--at must be an ISO time or now");
  const mix = mixFrom(numberFlag(values.cached, "cached", 1), numberFlag(values.output, "output", 1));
  const rows = PROVIDERS.flatMap(provider => Object.keys(calibration.providers[provider].plans).flatMap(plan => calibration.providers[provider].models
    .filter(entry => !entry.superseded)
    .map(entry => estimateCapacity(calibration, provider, plan, entry.models[0]!, { mix, ...(atMs === undefined ? {} : { atMs }), ...(values.headless ? { headless: true } : {}) }))));
  if (values.json) console.log(JSON.stringify(rows, null, 2)); else report(rows, mix, terms(atMs, values.headless === true), atMs !== undefined);
}

if (import.meta.main) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
