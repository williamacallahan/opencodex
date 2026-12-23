/**
 * Estimate, or re-measure, how many tokens a ChatGPT or Claude subscription buys per week and month.
 *
 *   bun scripts/subscription-capacity.ts [--at <ISO time>] [--mix <model>] [--cached <0..1>] [--json]
 *   bun scripts/subscription-capacity.ts fit --provider openai|anthropic --readings <file> --usage <file> [--since <ISO time>] [--min-percent 50]
 *
 * Without `--at`, estimates describe an ordinary week and month; with it, the week at that time and the
 * month that follows, counting each promotion only while it runs.
 * Each model uses its own observed token mix. `--mix` gives every model that model's mix, which is how to
 * compare models; `--cached` replaces the cached share of prompt tokens, which decides most of the answer.
 *
 * `fit` reads two JSON Lines files (the `Reading` and `UsageRow` types in lib/subscription-capacity.ts)
 * and prints new values for subscription-capacity.calibration.json. Usage must hold every token each seat
 * spent from any client, or the week looks smaller than it is; leave out windows the provider reset early.
 * When `errorByStartDay` changes sign and stays there, the allowance changed: refit with `--since` that day.
 * Keep those files out of the repository: they describe real accounts.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import calibrationFile from "./subscription-capacity.calibration.json";
import {
  estimateCapacity, fitCapacity, tokenMixOf,
  type Calibration, type CapacityEstimate, type CapacityProvider, type Reading, type TokenCounts, type UsageRow,
} from "./lib/subscription-capacity";

const calibration: Calibration = calibrationFile;
const PROVIDERS: readonly CapacityProvider[] = ["anthropic", "openai"];

const FIT_FLAGS: ReadonlySet<string> = new Set(["provider", "readings", "usage", "since", "min-percent"]);

function jsonLines<Row>(path: string): Row[] {
  return readFileSync(path, "utf8").split("\n").filter(line => line.trim()).map((line, i) => {
    try { return JSON.parse(line) as Row; } catch { throw new Error(`${path}:${i + 1} is not JSON`); }
  });
}

function mixOf(model: string): TokenCounts {
  const entry = PROVIDERS.flatMap(provider => calibration.providers[provider].models).find(candidate => candidate.models.includes(model));
  if (!entry) throw new Error(`No calibration for model ${model}`);
  return entry.tokenMix;
}

function estimates(options: { atMs?: number; cachedShare?: number; mix?: TokenCounts }): CapacityEstimate[] {
  return PROVIDERS.flatMap(provider => {
    const source = calibration.providers[provider];
    return Object.keys(source.plans).flatMap(plan => source.models
      .filter(entry => !entry.superseded)
      .map(entry => estimateCapacity(calibration, provider, plan, entry.models[0]!, options)));
  });
}

function numberFlag(text: string | undefined, name: string, max: number): number | undefined {
  if (text === undefined) return undefined;
  const value = text.trim() === "" ? Number.NaN : Number(text);
  if (!(value >= 0 && value <= max)) throw new Error(`--${name} must be a number from 0 to ${max}`);
  return value;
}

function timeFlag(text: string | undefined, name: string): number | undefined {
  if (text === undefined) return undefined;
  const value = Date.parse(text);
  if (Number.isNaN(value)) throw new Error(`--${name} must be an ISO time`);
  return value;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`fit needs --${name}`);
  return value;
}

function main(): void {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      at: { type: "string" }, mix: { type: "string" }, cached: { type: "string" }, json: { type: "boolean" },
      provider: { type: "string" }, readings: { type: "string" }, usage: { type: "string" }, since: { type: "string" }, "min-percent": { type: "string" },
    },
  });
  const command = positionals.join(" ");
  if (command !== "" && command !== "fit") throw new Error(`Unknown command ${command}; expected fit or no command`);
  const misplaced = Object.keys(values).filter(flag => (command === "fit") !== FIT_FLAGS.has(flag));
  if (misplaced.length) throw new Error(`--${misplaced[0]} does not apply to ${command === "fit" ? "fit" : "an estimate"}`);
  if (command === "fit") {
    const provider = PROVIDERS.find(candidate => candidate === values.provider);
    if (!provider) throw new Error("fit needs --provider openai or anthropic");
    const usage = jsonLines<UsageRow>(required(values.usage, "usage"));
    const minPercent = numberFlag(values["min-percent"], "min-percent", 100), sinceMs = timeFlag(values.since, "since");
    const result = fitCapacity(calibration, provider, jsonLines<Reading>(required(values.readings, "readings")), usage,
      { ...(minPercent !== undefined ? { minPercent } : {}), ...(sinceMs !== undefined ? { sinceMs } : {}) });
    const tokenMix = Object.fromEntries(calibration.providers[provider].models
      .map(entry => [entry.label, usage.filter(row => entry.models.includes(row.model))] as const)
      .filter(([, rows]) => rows.length).map(([label, rows]) => [label, tokenMixOf(rows)]));
    console.log(JSON.stringify({ ...result, tokenMix }, null, 2));
    return;
  }
  const atMs = timeFlag(values.at, "at"), cachedShare = numberFlag(values.cached, "cached", 1);
  const rows = estimates({
    ...(atMs !== undefined ? { atMs } : {}), ...(cachedShare !== undefined ? { cachedShare } : {}),
    ...(values.mix !== undefined ? { mix: mixOf(values.mix) } : {}),
  });
  if (values.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  const billions = (tokens: number) => `${(tokens / 1e9).toFixed(tokens < 1e10 ? 2 : 1)}B`;
  console.log(`Calibrated ${calibration.asOf}. Tokens if the seat ran only that model.`);
  console.table(rows.map(row => ({
    plan: calibration.providers[row.provider].plans[row.plan]!.label, model: row.label,
    "tokens/week": billions(row.weeklyTokens), "tokens/month": billions(row.monthlyTokens),
    "output/week": `${(row.weeklyOutputTokens / 1e6).toFixed(0)}M`,
    "sampling error": row.relativeError === undefined ? "published rate" : `±${(row.relativeError * 100).toFixed(0)}%`,
  })));
  for (const provider of PROVIDERS) for (const entry of calibration.providers[provider].models) if (entry.note) console.log(`${entry.label}: ${entry.note}`);
}

if (import.meta.main) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
