/**
 * The prices the hub serves: the bundled calibration with each provider's last accepted fit over it, and
 * the last reset check of each Claude account. A runner outside this process does the refit and the check;
 * this module validates what it posts, keeps it in `<configDir>/subscription-capacity.json` and does
 * arithmetic. Read once, then served from memory.
 *
 * Loaded on demand with the harness job routes: no ordinary dashboard request reads the calibration.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import bundledFile from "./subscription-capacity.calibration.json";
import {
  estimateCapacity,
  type Calibration, type CapacityEstimate, type CapacityProvider, type Measured, type ProviderCalibration,
} from "./subscription-capacity";

export const SUBSCRIPTION_CAPACITY_FILE = "subscription-capacity.json";
export const BUNDLED_CALIBRATION = bundledFile as Calibration;
export const RESET_STATUSES = ["available", "none", "sign_in_needed", "unknown"] as const;
export type ResetStatus = typeof RESET_STATUSES[number];
/** `validUntil` is when Claude Code itself stops trusting the answer. */
export interface ResetCheck { status: ResetStatus; checkedAt: number; validUntil: number }
export interface FitQuality { steps: number; seats: number; medianError: number; heldOutMedianError: number | null }
/** What is kept of a posted fit: when it was accepted, its quality and the measured values it replaces. */
export interface AcceptedFit extends FitQuality { fittedAt: number; factors: Record<string, Measured> }
export type ProviderFits = Partial<Record<CapacityProvider, AcceptedFit>>;
export type PricePeriod = "ordinary" | "now";
/** How current one provider's numbers are. `stale`: at least one whole day's refresh was missed. */
export interface ProviderUpdate { calculatedAt: string; source: "bundled" | "recalculated"; stale: boolean; quality: FitQuality | null }

/** A fit that misses the usual reading by more than this is not worth replacing good prices with. */
const MAX_MEDIAN_ERROR = 0.05;
/** More percent than this rising with no recorded spend means the usage behind the fit is incomplete. */
const MAX_STEPS_WITHOUT_SPEND = 0.1;
/** How old the newest accepted fit may be before the hub asks for another. */
const REFRESH_AFTER_MS = 24 * 60 * 60_000;
/** A provider's numbers this old have missed at least one whole day's refresh. */
const STALE_AFTER_MS = 2 * REFRESH_AFTER_MS;

const PROVIDERS: readonly CapacityProvider[] = ["openai", "anthropic", "antigravity"];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The values a fit may replace, by factor name: published and reference charges are not among them. */
function measuredSlots(source: ProviderCalibration): [string, Measured][] {
  return [
    ...Object.entries(source.plans).map(([plan, entry]): [string, Measured] => [`plan:${plan}`, entry.weeklyUnits]),
    ...source.models.filter(entry => entry.basis === "measured").map((entry): [string, Measured] => [`model:${entry.label}`, entry.input]),
    ...(source.headlessRate ? [["headless", source.headlessRate] as [string, Measured]] : []),
    ...(source.unloggedUnitsPerHour ? [["unlogged", source.unloggedUnitsPerHour] as [string, Measured]] : []),
  ];
}

/**
 * The calibration with one provider's measured values replaced by a fit's factors, or null when the fit
 * is rejected whole: no steps, under 2 seats, no plan measured, a median error over 5% on its own steps or
 * on seats left out of it, a tenth of the steps without spend, or a value that is not finite, not positive,
 * outside half to twice the bundled one or uncertain by more than a fifth. Any other factor the fit lacks
 * keeps the calibrated value.
 */
export function applyFit(calibration: Calibration, provider: CapacityProvider, fit: unknown, fittedAt: number): { calibration: Calibration; fit: AcceptedFit } | null {
  const posted = record(fit), factors = record(posted?.factors);
  if (!posted || !factors) return null;
  const { steps, seats, medianError } = posted;
  // Stored fits carry no count: they passed this check when they were posted.
  const stepsWithoutSpend = posted.stepsWithoutSpend ?? 0;
  // JSON has no NaN: a fit that could hold no seat out posts null.
  const heldOutMedianError = posted.heldOutMedianError ?? null;
  if (!count(steps) || steps < 1 || !count(seats) || seats < 2 || !count(medianError) || medianError > MAX_MEDIAN_ERROR
    || !Object.keys(calibration.providers[provider].plans).some(plan => Object.hasOwn(factors, `plan:${plan}`))
    || !(heldOutMedianError === null || (count(heldOutMedianError) && heldOutMedianError <= MAX_MEDIAN_ERROR))
    || !count(stepsWithoutSpend) || stepsWithoutSpend > (steps + stepsWithoutSpend) * MAX_STEPS_WITHOUT_SPEND) return null;
  const next = structuredClone(calibration);
  const accepted: Record<string, Measured> = {};
  for (const [name, slot] of measuredSlots(next.providers[provider])) {
    if (!Object.hasOwn(factors, name)) continue;
    const factor = record(factors[name]);
    const value = factor?.value, stderr = factor?.stderr;
    if (!count(value) || !count(stderr)) return null;
    // Unlogged spend is a small residue that may well be zero, so no ratio or error limit fits it.
    if (name !== "unlogged" && (value <= 0 || value > slot.value * 2 || value < slot.value * 0.5 || stderr > value * 0.2)) return null;
    slot.value = value;
    slot.stderr = stderr;
    accepted[name] = { value, stderr };
  }
  return { calibration: next, fit: { fittedAt, steps, seats, medianError, heldOutMedianError, factors: accepted } };
}

interface State {
  calibration: Calibration;
  fits: ProviderFits;
  resets: Record<string, ResetCheck>;
}

const emptyState = (): State => ({ calibration: BUNDLED_CALIBRATION, fits: {}, resets: {} });

function readState(path: string): State {
  let stored: Record<string, unknown> | null;
  try {
    stored = record(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") console.log("[subscription-capacity] no recalculated prices yet; using the bundled calibration");
    else console.warn("[subscription-capacity] the prices file is unreadable; using the bundled calibration");
    return emptyState();
  }
  if (!stored) {
    console.warn("[subscription-capacity] the prices file is invalid; using the bundled calibration");
    return emptyState();
  }
  const state = emptyState();
  state.resets = Object.fromEntries(Object.entries(record(stored.resets) ?? {}).flatMap(([accountId, entry]) => {
    const check = record(entry), status = RESET_STATUSES.find(candidate => candidate === check?.status);
    return status && count(check?.checkedAt) && count(check.validUntil)
      ? [[accountId, { status, checkedAt: check.checkedAt, validUntil: check.validUntil }]] : [];
  }));
  const fits = record(stored.fits);
  for (const provider of PROVIDERS) {
    const fit = record(fits?.[provider]);
    if (!fit) continue;
    // Checked again on every load: a newer bundled calibration can put an old fit out of range.
    const applied = count(fit.fittedAt) ? applyFit(state.calibration, provider, fit, fit.fittedAt) : null;
    if (applied) {
      state.calibration = applied.calibration;
      state.fits[provider] = applied.fit;
    } else console.warn(`[subscription-capacity] the recalculated ${provider} prices are invalid; using the bundled ones`);
  }
  return state;
}

let loaded: { path: string; state: State } | null = null;

function current(): { path: string; state: State } {
  const path = join(getConfigDir(), SUBSCRIPTION_CAPACITY_FILE);
  if (loaded?.path !== path) loaded = { path, state: readState(path) };
  return loaded;
}

function write(path: string, state: State): void {
  mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
  atomicWriteFile(path, `${JSON.stringify({ fits: state.fits, resets: state.resets })}\n`);
}

/**
 * Apply and persist the posted fits, each provider on its own: one that is missing or rejected keeps the
 * numbers and the date it had, so a fault in one source never holds back the others. A fit is applied over
 * the bundled values, as on load: over the previous fit, small steps could leave the allowed range, and the
 * next restart would drop them.
 */
export function recordFits(posted: unknown, now = Date.now()): "recorded" | "fit_rejected" | "persist_failed" {
  const { path, state } = current();
  const next: State = { ...state, fits: { ...state.fits } };
  const kept: CapacityProvider[] = [];
  for (const provider of PROVIDERS) {
    const providers = { ...next.calibration.providers, [provider]: BUNDLED_CALIBRATION.providers[provider] };
    const applied = applyFit({ ...next.calibration, providers }, provider, record(posted)?.[provider], now);
    if (applied) {
      next.calibration = applied.calibration;
      next.fits[provider] = applied.fit;
    } else kept.push(provider);
  }
  if (kept.length) console.warn(`[subscription-capacity] no acceptable new fit for ${kept.join(", ")}; keeping the previous prices`);
  if (kept.length === PROVIDERS.length) return "fit_rejected";
  try {
    write(path, next);
  } catch {
    return "persist_failed";
  }
  loaded = { path, state: next };
  return "recorded";
}

/** Whether a day has passed since any provider's prices were last accepted, or none ever were. */
export function pricesDue(now = Date.now()): boolean {
  return now - Math.max(0, ...Object.values(current().state.fits).map(fit => fit.fittedAt)) >= REFRESH_AFTER_MS;
}

/** Keep the latest reset check of each account; the file is rewritten only when one of them changed. */
export function recordResetChecks(checks: ReadonlyMap<string, ResetCheck>): void {
  const { path, state } = current();
  let changed = false;
  for (const [accountId, check] of checks) {
    const previous = state.resets[accountId];
    if (previous?.status === check.status && previous.checkedAt === check.checkedAt && previous.validUntil === check.validUntil) continue;
    state.resets[accountId] = check;
    changed = true;
  }
  if (!changed) return;
  try {
    write(path, state);
  } catch {
    console.warn("[subscription-capacity] reset checks could not be saved; they last until restart");
  }
}

/** The checks that still hold: an account whose answer has run out reads as never checked. */
export function resetChecks(now = Date.now()): Readonly<Record<string, ResetCheck>> {
  return Object.fromEntries(Object.entries(current().state.resets).filter(([, check]) => now < check.validUntil));
}

/**
 * Every plan on every current model at the standard token mix. `ordinary` ignores promotions; `now`
 * prices the week and month that start at `now`, promotions included.
 */
export function subscriptionPriceReport(period: PricePeriod, now = Date.now()) {
  const { calibration, fits } = current().state;
  const mix = calibration.standardMix;
  const promotion = PROVIDERS.flatMap(provider => calibration.providers[provider].promotions.map(entry => ({ ...entry, provider })))
    .find(entry => now >= Date.parse(entry.from) && now < Date.parse(entry.to));
  const updates = Object.fromEntries(PROVIDERS.map(provider => {
    const fit = fits[provider];
    const at = fit?.fittedAt ?? Date.parse(calibration.asOf);
    return [provider, {
      calculatedAt: new Date(at).toISOString(),
      source: fit ? "recalculated" as const : "bundled" as const,
      stale: now - at > STALE_AFTER_MS,
      quality: fit ? { steps: fit.steps, seats: fit.seats, medianError: fit.medianError, heldOutMedianError: fit.heldOutMedianError } satisfies FitQuality : null,
    }];
  })) as Record<CapacityProvider, ProviderUpdate>;
  const rows = PROVIDERS.flatMap(provider => {
    const source = calibration.providers[provider];
    return Object.entries(source.plans).flatMap(([plan, { label: planLabel }]) => source.models.filter(entry => !entry.superseded).map(entry => {
      const estimate: CapacityEstimate = estimateCapacity(calibration, provider, plan, entry.models[0]!, period === "now" ? { mix, atMs: now } : { mix });
      return { ...estimate, planLabel, relativeError: estimate.relativeError ?? null, note: entry.note ?? null, method: entry.method ?? null };
    }));
  });
  return {
    updates,
    period,
    promotion: promotion ? { provider: promotion.provider, name: promotion.name, endsAt: new Date(promotion.to).toISOString(), usageMultiplier: promotion.usageMultiplier } : null,
    mix,
    providerMethods: Object.fromEntries(PROVIDERS.flatMap(provider => {
      const { method } = calibration.providers[provider];
      return method ? [[provider, method]] : [];
    })) as Partial<Record<CapacityProvider, string>>,
    rows,
  };
}
