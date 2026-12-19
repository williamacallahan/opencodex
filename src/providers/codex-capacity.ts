import { codexPlanKey, codexPlanValue } from "../codex/plan";
import { PASSIVE_OBSERVATION_MAX_AGE_MS } from "./quota-wire";

export const CODEX_CONFIGURED_CAPACITY_WEIGHTS = {
  plus: 1,
  team: 1,
  business: 1,
  prolite: 5,
  // Business Premium has 5x Standard included usage; this is display calibration only (#7440).
  self_serve_business_prolite: 5,
  pro: 20,
  // Pro 500. OpenAI publishes no multiplier; codex-lb request spend per weekly 100% measured equal to `pro`.
  promax: 20,
} as const;

/**
 * Weight for a plan the map above has not calibrated.
 *
 * `CodexAccount.plan` is an unrestricted upstream string and cannot be enumerated: the
 * bundled model snapshot alone carries 21 distinct plan names (`edu_plus`, `finserv`,
 * `k12`, `quorum`, `self_serve_business_usage_based`, …) against the calibrated entries above.
 * Treating an unlisted plan as unknown dropped the account from the estimate entirely and
 * reported "incomplete coverage" — which is how a Business seat upgraded to Premium
 * disappeared from its own capacity report (#3155), and it was already happening to the
 * other sixteen snapshot plans without anyone noticing.
 *
 * `src/codex/quota.ts` reached the same conclusion about the same field: an allowlist is a
 * list of the plans someone remembered. Counting an unfamiliar plan at the baseline seat
 * weight — the value `plus`, `team`, and `business` already carry — under-states a large
 * seat, which is a visibly conservative estimate. Excluding it silently overstates coverage
 * the operator does not have, which is worse.
 *
 * Uncalibrated plans are still counted in `unknownPlanAccounts` so the estimate's
 * uncertainty stays on screen.
 */
export const CODEX_DEFAULT_CAPACITY_WEIGHT = 1;

/** Match the provider-report last-good freshness bound. */
export const CODEX_CAPACITY_MAX_QUOTA_AGE_MS = 30 * 60_000;

export type CodexCapacityQuota = {
  fiveHourPercent?: number;
  fiveHourResetAt?: number;
  /**
   * Local observation time for the burst-window percentage.
   *
   * Carried because the terminal-short-window rule needs it whenever the reading has no reset
   * instant, and the dashboard's account-switch warning evaluates that rule against this DTO.
   * Dropping it here made the warning return "no opinion" for a snapshot routing was already
   * refusing on (#5045).
   */
  shortObservedAt?: number;
  weeklyPercent?: number;
  weeklyResetAt?: number;
  monthlyPercent?: number;
  monthlyResetAt?: number;
  customWindows?: Array<{ label: string; percent: number; resetAt?: number; scope?: "model" }>;
  updatedAt: number;
};

export interface CodexCapacityAccount {
  isMain: boolean;
  active?: boolean;
  plan?: unknown;
  /**
   * Explicit capacity weight for providers without a calibrated plan table (Anthropic seats
   * report no tier). When set it replaces the Codex plan lookup and the account is not counted
   * as an uncalibrated plan.
   */
  weight?: number;
  paused: boolean;
  needsReauth?: boolean;
  /** True when readings come passively from in-band response headers (no polling probe). */
  passive?: boolean;
  /** True when an absent 5-hour window means no 5-hour limit applies (e.g. Claude 5h-exempt seats). */
  fiveHourOptional?: boolean;
  quota: CodexCapacityQuota | null;
}

export interface CodexCapacityWindowAggregation {
  usedPercent: number;
  includedAccounts: number;
  excludedAccounts: number;
  incomplete: boolean;
  /** Internal calculation evidence; stripped from the management API response. */
  totalWeight?: number;
  /** Internal calculation evidence; stripped from the management API response. */
  consumedWeight?: number;
  /** Internal calculation evidence; stripped from the management API response. */
  remainingWeight?: number;
  updatedAt: number;
  nextRecoveryAt?: number;
  nextRecoveryPercent?: number;
}

export interface CodexCapacityAggregation {
  kind: "capacity-weighted-v1";
  scope: "routable-known";
  includedAccounts: number;
  excludedAccounts: number;
  unknownPlanAccounts: number;
  missingQuotaAccounts: number;
  pausedAccounts: number;
  reauthAccounts: number;
  staleQuotaAccounts: number;
  partialWindowAccounts: number;
  incomplete: boolean;
  presentation?: "aggregate" | "effective-account-fallback" | "coverage-only";
  fiveHour?: CodexCapacityWindowAggregation;
  weekly?: CodexCapacityWindowAggregation;
  monthly?: CodexCapacityWindowAggregation;
  customWindows?: Array<CodexCapacityWindowAggregation & { label: string }>;
  currentAccount?: {
    isMain: boolean;
    plan?: string | null;
    quota: CodexCapacityQuota | null;
  };
}

export interface CodexCapacityResult {
  quota: CodexCapacityQuota | null;
  aggregation: CodexCapacityAggregation | null;
  currentAccount?: CodexCapacityAggregation["currentAccount"];
}

type MutableWindow = {
  totalWeight: number;
  consumedWeight: number;
  includedAccounts: number;
  recoveries: Map<number, number>;
  oldestUpdatedAt: number;
};

/** True when this plan has a calibrated weight rather than falling back to the default. */
function isCalibratedPlan(plan: unknown): boolean {
  const normalized = codexPlanKey(plan);
  return !!normalized && Object.hasOwn(CODEX_CONFIGURED_CAPACITY_WEIGHTS, normalized);
}

/** The configured capacity weight of a Codex plan; the default weight when uncalibrated. */
export function codexCapacityWeight(plan: unknown): number {
  const normalized = codexPlanKey(plan);
  return normalized && Object.hasOwn(CODEX_CONFIGURED_CAPACITY_WEIGHTS, normalized)
    ? CODEX_CONFIGURED_CAPACITY_WEIGHTS[normalized as keyof typeof CODEX_CONFIGURED_CAPACITY_WEIGHTS]
    : CODEX_DEFAULT_CAPACITY_WEIGHT;
}

function normalizedPercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value))
    : undefined;
}

function futureResetMs(value: unknown, now: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const milliseconds = value > 10_000_000_000 ? value : value * 1000;
  return milliseconds > now ? milliseconds : undefined;
}

function hasKnownQuotaWindow(quota: CodexCapacityQuota | null): quota is CodexCapacityQuota {
  if (!quota) return false;
  return normalizedPercent(quota.fiveHourPercent) !== undefined
    || normalizedPercent(quota.weeklyPercent) !== undefined
    || normalizedPercent(quota.monthlyPercent) !== undefined
    || !!quota.customWindows?.some(window => normalizedPercent(window.percent) !== undefined);
}

function hasFutureCapacityReset(quota: CodexCapacityQuota, now: number): boolean {
  return futureResetMs(quota.fiveHourResetAt, now) !== undefined
    || futureResetMs(quota.weeklyResetAt, now) !== undefined
    || futureResetMs(quota.monthlyResetAt, now) !== undefined
    || !!quota.customWindows?.some(window => futureResetMs(window.resetAt, now) !== undefined);
}

/** The dashboard's extended estimate lifetime for a setup-token reading. */
export function retainsPassiveCapacityQuota(quota: CodexCapacityQuota, now: number): boolean {
  return now - quota.updatedAt <= PASSIVE_OBSERVATION_MAX_AGE_MS && hasFutureCapacityReset(quota, now);
}

function isCapacityQuotaFresh(account: CodexCapacityAccount, now: number): boolean {
  const quota = account.quota;
  if (!quota || !Number.isFinite(quota.updatedAt)) return false;
  const age = now - quota.updatedAt;
  if (age <= CODEX_CAPACITY_MAX_QUOTA_AGE_MS) return true;
  return account.passive === true && retainsPassiveCapacityQuota(quota, now);
}

function currentQuotaForDisplay(account: CodexCapacityAccount, now: number): CodexCapacityQuota | null {
  const quota = account.quota;
  return !account.paused && !account.needsReauth && isCapacityQuotaFresh(account, now) && hasKnownQuotaWindow(quota)
    ? quota
    : null;
}

function addWindow(
  windows: Map<string, MutableWindow>,
  key: string,
  weight: number,
  percent: number,
  resetAt: number | undefined,
  updatedAt: number,
  stepRecoveries?: ReadonlyArray<{ resetAt: number; percentDelta: number }>,
): void {
  const window = windows.get(key) ?? {
    totalWeight: 0,
    consumedWeight: 0,
    includedAccounts: 0,
    recoveries: new Map<number, number>(),
    oldestUpdatedAt: updatedAt,
  };
  const consumed = weight * percent / 100;
  window.totalWeight += weight;
  window.consumedWeight += consumed;
  window.includedAccounts += 1;
  window.oldestUpdatedAt = Math.min(window.oldestUpdatedAt, updatedAt);
  if (stepRecoveries) {
    for (const step of stepRecoveries) {
      const deltaWeight = weight * step.percentDelta / 100;
      if (deltaWeight > 0) {
        window.recoveries.set(step.resetAt, (window.recoveries.get(step.resetAt) ?? 0) + deltaWeight);
      }
    }
  } else if (resetAt !== undefined && consumed > 0) {
    window.recoveries.set(resetAt, (window.recoveries.get(resetAt) ?? 0) + consumed);
  }
  windows.set(key, window);
}

/**
 * A model-scoped window (Fable) is a sub-limit of its account: an account whose shared 5h, weekly,
 * or monthly window is spent serves 0% of that model regardless of the scoped bar's own utilization.
 * Effective consumption is the tightest gating window on the seat, and capacity recovers at each
 * known reset only by the drop below the remaining un-reset gating windows.
 */
function effectiveModelScopedWindow(
  ownPercent: number,
  ownResetAt: number | undefined,
  gatingShared: ReadonlyArray<{ percent: number; resetAt: number | undefined }>,
): { percent: number; recoveries: Array<{ resetAt: number; percentDelta: number }> } {
  const all = [...gatingShared, { percent: ownPercent, resetAt: ownResetAt }];
  const percent = Math.max(...all.map(entry => entry.percent));
  let before = percent;
  const resets = [...new Set(all.flatMap(entry => entry.resetAt !== undefined ? [entry.resetAt] : []))]
    .sort((a, b) => a - b);
  const recoveries: Array<{ resetAt: number; percentDelta: number }> = [];
  for (const resetAt of resets) {
    const after = Math.max(0, ...all
      .filter(entry => entry.resetAt === undefined || entry.resetAt > resetAt)
      .map(entry => entry.percent));
    if (after < before) {
      recoveries.push({ resetAt, percentDelta: before - after });
      before = after;
    }
  }
  return { percent, recoveries };
}

function finalizeWindow(window: MutableWindow, totalAccounts: number): CodexCapacityWindowAggregation {
  const nextRecoveryAt = [...window.recoveries.keys()].sort((a, b) => a - b)[0];
  const recovered = nextRecoveryAt === undefined ? undefined : window.recoveries.get(nextRecoveryAt);
  return {
    usedPercent: window.consumedWeight / window.totalWeight * 100,
    includedAccounts: window.includedAccounts,
    excludedAccounts: totalAccounts - window.includedAccounts,
    incomplete: window.includedAccounts < totalAccounts,
    totalWeight: window.totalWeight,
    consumedWeight: window.consumedWeight,
    remainingWeight: window.totalWeight - window.consumedWeight,
    updatedAt: window.oldestUpdatedAt,
    ...(nextRecoveryAt !== undefined ? { nextRecoveryAt } : {}),
    ...(recovered !== undefined ? { nextRecoveryPercent: recovered / window.totalWeight * 100 } : {}),
  };
}

/** Display-only configured-weight estimate. It never participates in account selection or routing. */
export function aggregateCodexPoolCapacity(
  accounts: readonly CodexCapacityAccount[],
  now = Date.now(),
): CodexCapacityResult {
  const current = accounts.find(account => account.active)
    ?? accounts.find(account => account.isMain)
    ?? accounts[0];
  const currentPlan = codexPlanValue(current?.plan);
  const currentAccount = current ? {
    isMain: current.isMain,
    ...(currentPlan !== undefined ? { plan: currentPlan } : {}),
    quota: currentQuotaForDisplay(current, now),
  } : undefined;
  const windows = new Map<string, MutableWindow>();
  const scopedCustomKeys = new Set<string>();
  const unscopedCustomKeys = new Set<string>();
  const included = new Set<CodexCapacityAccount>();
  const includedWeights = new Map<CodexCapacityAccount, number>();
  const contributions = new Map<CodexCapacityAccount, Set<string>>();
  let unknownPlanAccounts = 0;
  let missingQuotaAccounts = 0;
  let pausedAccounts = 0;
  let reauthAccounts = 0;
  let staleQuotaAccounts = 0;

  for (const account of accounts) {
    const explicitWeight = typeof account.weight === "number" && Number.isFinite(account.weight) && account.weight > 0
      ? account.weight
      : undefined;
    const weight = explicitWeight ?? codexCapacityWeight(account.plan);
    // Still reported, so the operator can see the estimate is conservative for this seat —
    // but no longer a reason to drop the account from the aggregate (#3155).
    if (explicitWeight === undefined && !isCalibratedPlan(account.plan)) unknownPlanAccounts += 1;
    if (account.paused) pausedAccounts += 1;
    if (account.needsReauth) reauthAccounts += 1;
    const quota = account.quota;
    const quotaFresh = isCapacityQuotaFresh(account, now);
    if (quota && !quotaFresh) staleQuotaAccounts += 1;
    const standard = quota ? [
      ["fiveHour", quota.fiveHourPercent, quota.fiveHourResetAt],
      ["weekly", quota.weeklyPercent, quota.weeklyResetAt],
      ["monthly", quota.monthlyPercent, quota.monthlyResetAt],
    ] as const : [];
    const custom = quota?.customWindows ?? [];
    const hasQuota = hasKnownQuotaWindow(quota);
    if (!hasQuota) missingQuotaAccounts += 1;
    if (account.paused || account.needsReauth || !quota || !hasQuota || !quotaFresh) continue;

    let contributed = false;
    const contributionKeys = new Set<string>();
    const gatingShared: Array<{ percent: number; resetAt: number | undefined }> = [];
    for (const [key, rawPercent, rawReset] of standard) {
      const percent = normalizedPercent(rawPercent);
      if (percent === undefined) continue;
      const resetAt = futureResetMs(rawReset, now);
      gatingShared.push({ percent, resetAt });
      addWindow(windows, key, weight, percent, resetAt, quota.updatedAt);
      contributionKeys.add(key);
      contributed = true;
    }
    for (const customWindow of custom) {
      const percent = normalizedPercent(customWindow.percent);
      if (percent === undefined) continue;
      const customKey = `custom:${customWindow.label}`;
      const resetAt = futureResetMs(customWindow.resetAt, now);
      if (customWindow.scope === "model") {
        scopedCustomKeys.add(customKey);
        const scoped = effectiveModelScopedWindow(percent, resetAt, gatingShared);
        addWindow(windows, customKey, weight, scoped.percent, undefined, quota.updatedAt, scoped.recoveries);
      } else {
        unscopedCustomKeys.add(customKey);
        addWindow(windows, customKey, weight, percent, resetAt, quota.updatedAt);
      }
      contributionKeys.add(customKey);
      contributed = true;
    }
    if (contributed) {
      included.add(account);
      includedWeights.set(account, weight);
      contributions.set(account, contributionKeys);
    }
  }

  // Seats eligible for no 5-hour limit report weekly/monthly without fiveHourPercent; when another
  // seat in the pool still carries a 5-hour cap, those exempt seats carry 0% 5h pressure instead of
  // marking the pool partial or inflated to the constrained subset's percentage.
  if (windows.has("fiveHour")) {
    for (const [account, weight] of includedWeights) {
      if (account.fiveHourOptional !== true) continue;
      const keys = contributions.get(account)!;
      if (keys.has("fiveHour") || (!keys.has("weekly") && !keys.has("monthly"))) continue;
      addWindow(windows, "fiveHour", weight, 0, undefined, account.quota!.updatedAt);
      keys.add("fiveHour");
    }
  }

  if (windows.size === 0) {
    if (accounts.length === 0) return { quota: null, aggregation: null, ...(currentAccount ? { currentAccount } : {}) };
    const aggregation: CodexCapacityAggregation = {
      kind: "capacity-weighted-v1",
      scope: "routable-known",
      includedAccounts: 0,
      excludedAccounts: accounts.length,
      unknownPlanAccounts,
      missingQuotaAccounts,
      pausedAccounts,
      reauthAccounts,
      staleQuotaAccounts,
      partialWindowAccounts: 0,
      incomplete: true,
      ...(currentAccount ? { currentAccount } : {}),
    };
    return { quota: null, aggregation, ...(currentAccount ? { currentAccount } : {}) };
  }
  const fiveHour = windows.get("fiveHour") ? finalizeWindow(windows.get("fiveHour")!, accounts.length) : undefined;
  const weekly = windows.get("weekly") ? finalizeWindow(windows.get("weekly")!, accounts.length) : undefined;
  const monthly = windows.get("monthly") ? finalizeWindow(windows.get("monthly")!, accounts.length) : undefined;
  const customWindows = [...windows.entries()].flatMap(([key, window]) => key.startsWith("custom:")
    ? [{ label: key.slice("custom:".length), ...finalizeWindow(window, accounts.length) }]
    : []);
  const quota: CodexCapacityQuota = {
    ...(fiveHour ? { fiveHourPercent: fiveHour.usedPercent } : {}),
    ...(weekly ? { weeklyPercent: weekly.usedPercent } : {}),
    ...(monthly ? { monthlyPercent: monthly.usedPercent } : {}),
    ...(customWindows.length > 0 ? {
      customWindows: customWindows.map(window => {
        const key = `custom:${window.label}`;
        return {
          label: window.label,
          percent: window.usedPercent,
          ...(scopedCustomKeys.has(key) && !unscopedCustomKeys.has(key) ? { scope: "model" as const } : {}),
        };
      }),
    } : {}),
    updatedAt: Math.min(
      ...[fiveHour, weekly, monthly, ...customWindows]
        .flatMap(window => window ? [window.updatedAt] : []),
    ),
  };
  const visibleWindowKeys = [...windows.keys()];
  const partialWindowAccounts = accounts.filter(account => {
    const keys = contributions.get(account);
    return !!keys && visibleWindowKeys.some(key => !keys.has(key));
  }).length;
  const excludedAccounts = accounts.length - included.size;
  const aggregation: CodexCapacityAggregation = {
    kind: "capacity-weighted-v1",
    scope: "routable-known",
    includedAccounts: included.size,
    excludedAccounts,
    unknownPlanAccounts,
    missingQuotaAccounts,
    pausedAccounts,
    reauthAccounts,
    staleQuotaAccounts,
    partialWindowAccounts,
    incomplete: excludedAccounts > 0 || partialWindowAccounts > 0,
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {}),
    ...(customWindows.length > 0 ? { customWindows } : {}),
    ...(currentAccount ? { currentAccount } : {}),
  };
  return { quota, aggregation, ...(currentAccount ? { currentAccount } : {}) };
}
