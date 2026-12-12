/**
 * provider-workspace/report.ts — pure derivations for the workspace detail
 * panels (WP090): quota-report → AccountQuota adaptation, quota source labels,
 * and the models-tab filter. No React, no fetch.
 */
import { normalizeWorkBuddyCredits } from "../../../src/providers/workbuddy-credit-balance";
import { normalizeProviderQuotaResetGrant } from "../../../src/providers/quota/anthropic-cedar-ember-parse";
import type { AccountQuota } from "../codex-quota-utils";

/** Wire shape of one /api/provider-quotas report row as the workspace consumes it. */
export interface ProviderQuotaReportView {
  label?: string;
  source?: string;
  updatedAt?: number;
  validUntil?: number;
  quota?: unknown;
  /**
   * Server-set: the row was observed in-band on a streaming turn, never probed.
   * Exempt from the freshness bound below, and rendered with its observation age.
   */
  observed?: boolean;
  aggregation?: unknown;
  /** Routable accounts with their capacity left, from the hub's quota pool. */
  accounts?: ProviderQuotaAccountHeadroom[];
  nextAccount?: { label: string; resetAt: number };
  /** Anthropic only: the Fable sub-limit across those accounts. */
  fable?: { usedPercent: number; resetAt?: number };
}

export interface ProviderQuotaSnapshot {
  fetchedAt: number;
  reports: Record<string, ProviderQuotaReportView>;
}

export const providerQuotaSnapshotKey = (apiBase: string) => `ocx.quota-summary.provider-quotas.v1:${apiBase}`;

export interface ProviderQuotaAccountHeadroom {
  label: string;
  remainingPercent?: number;
  fableRemainingPercent?: number;
}

const percentOrUndefined = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;

/** Accept only well-formed rows; a malformed one is left out rather than shown as 0%. */
function narrowAccounts(value: unknown): ProviderQuotaAccountHeadroom[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap(raw => {
    if (!raw || typeof raw !== "object") return [];
    const row = raw as Record<string, unknown>;
    if (typeof row.label !== "string" || !row.label.trim()) return [];
    const remainingPercent = percentOrUndefined(row.remainingPercent);
    const fableRemainingPercent = percentOrUndefined(row.fableRemainingPercent);
    return [{
      label: row.label,
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(fableRemainingPercent !== undefined ? { fableRemainingPercent } : {}),
    }];
  });
}

function narrowFable(value: unknown): ProviderQuotaReportView["fable"] {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const usedPercent = percentOrUndefined(row.usedPercent);
  if (usedPercent === undefined) return undefined;
  const resetAt = typeof row.resetAt === "number" && Number.isFinite(row.resetAt) ? row.resetAt : undefined;
  return { usedPercent, ...(resetAt !== undefined ? { resetAt } : {}) };
}

/**
 * How old a PROBED report may be before it stops being shown.
 *
 * A probed provider re-reads on its own TTL, so a row past this bound means the probe
 * is failing, and rendering it would present a dead number as live.
 */
export const QUOTA_REPORT_MAX_AGE_MS = 30 * 60_000;

/**
 * Narrow one wire row, dropping a probed report that has gone stale.
 *
 * Observed rows (passive providers such as `meta-muse`, whose usage arrives only inside
 * a streaming response) are exempt: their age is expected and is surfaced to the reader
 * instead of being used to delete the only measurement that exists. This lives here, in
 * the pure-derivation module, rather than inside the shell component so it can be tested
 * directly — the shell exports only its component, so a predicate defined there is
 * reachable only through a full DOM render.
 */
export function freshQuotaReport(value: unknown, now: number): ProviderQuotaReportView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.updatedAt !== "number" || !Number.isFinite(row.updatedAt)) return null;
  // A non-boolean value is treated as absent rather than rejected: the field is advisory,
  // and a strict reject would turn an unknown future value into a vanished row.
  const observed = row.observed === true;
  const validUntil = typeof row.validUntil === "number" && Number.isFinite(row.validUntil) ? row.validUntil : undefined;
  if (validUntil !== undefined && validUntil <= now) return null;
  if (!observed && now - row.updatedAt >= QUOTA_REPORT_MAX_AGE_MS) return null;
  if (!("quota" in row)) return null;
  if (row.label !== undefined && typeof row.label !== "string") return null;
  if (row.source !== undefined && typeof row.source !== "string") return null;
  const accounts = narrowAccounts(row.accounts);
  const fable = narrowFable(row.fable);
  const account = row.nextAccount;
  const nextAccount = account && typeof account === "object" && "label" in account && "resetAt" in account
    && typeof account.label === "string" && account.label.trim() && typeof account.resetAt === "number"
    && dateTimestamp(account.resetAt) !== undefined && account.resetAt > now
    ? { label: account.label, resetAt: account.resetAt } : undefined;
  return {
    ...(typeof row.label === "string" ? { label: row.label } : {}),
    ...(typeof row.source === "string" ? { source: row.source } : {}),
    updatedAt: row.updatedAt,
    ...(validUntil !== undefined ? { validUntil } : {}),
    quota: row.quota,
    // Must be carried: this function rebuilds field-by-field and also re-validates the
    // session cache, so an unpropagated flag would drop the row on the next page load.
    ...(observed ? { observed: true } : {}),
    ...(row.aggregation !== undefined ? { aggregation: row.aggregation } : {}),
    ...(accounts ? { accounts } : {}),
    ...(fable ? { fable } : {}),
    ...(nextAccount ? { nextAccount } : {}),
  };
}

/** Re-validate a cached provider→report map, dropping rows that are no longer showable. */
export function freshQuotaReportRecord(
  value: unknown,
  now = Date.now(),
): Record<string, ProviderQuotaReportView> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, ProviderQuotaReportView> = {};
  for (const [provider, raw] of Object.entries(value)) {
    const report = freshQuotaReport(raw, now);
    if (provider.trim() && report) out[provider] = report;
  }
  return out;
}

/** Narrow a `/api/provider-quotas` response body into the keyed view map. */
export function freshQuotaReportsFromResponse(
  value: unknown,
  now = Date.now(),
): Record<string, ProviderQuotaReportView> {
  if (!Array.isArray(value)) return {};
  const out: Record<string, ProviderQuotaReportView> = {};
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const provider = (raw as Record<string, unknown>).provider;
    const report = freshQuotaReport(raw, now);
    if (typeof provider === "string" && provider.trim() && report) out[provider] = report;
  }
  return out;
}

/** Earliest live pool deadline, including one already elapsed. */
export function poolReportDeadline(reports: Record<string, ProviderQuotaReportView>, after = -Infinity): number | undefined {
  let earliest: number | undefined;
  for (const report of Object.values(reports)) {
    if (report.validUntil === undefined || report.validUntil <= after) continue;
    if (earliest === undefined || report.validUntil < earliest) earliest = report.validUntil;
  }
  return earliest;
}

/** Remove only expired pool reports; ordinary passive reports remain visible. */
export function withoutExpiredPoolReports(reports: Record<string, ProviderQuotaReportView>, now: number): Record<string, ProviderQuotaReportView> {
  const earliest = poolReportDeadline(reports);
  if (earliest === undefined || earliest > now) return reports;
  return Object.fromEntries(Object.entries(reports).filter(([, report]) => (
    report.validUntil === undefined || report.validUntil > now
  )));
}

/** Observation timestamp to display beside the bars, or undefined for a probed row. */
export function observedAtFromReport(report?: ProviderQuotaReportView): number | undefined {
  return report?.observed === true && typeof report.updatedAt === "number" ? report.updatedAt : undefined;
}

export interface CapacityWindowView {
  usedPercent: number;
  incomplete?: boolean;
  excludedAccounts?: number;
  nextRecoveryAt?: number;
  nextRecoveryPercent?: number;
}

export interface ProviderCapacityAggregationView {
  presentation: "aggregate" | "effective-account-fallback" | "coverage-only";
  incomplete: boolean;
  excludedAccounts: number;
  unknownPlanAccounts: number;
  partialWindowAccounts: number;
  fiveHour?: CapacityWindowView;
  weekly?: CapacityWindowView;
  monthly?: CapacityWindowView;
  customWindows?: Array<CapacityWindowView & { label: string }>;
  currentAccount?: { plan?: string | null; quota: AccountQuota | null };
}

const finite = (value: unknown): number | undefined => (
  typeof value === "number" && Number.isFinite(value) ? value : undefined
);

/**
 * A finite number is not necessarily a representable date.
 *
 * Reports are also read from persisted cache, so a bogus expiry recorded before the wire-side
 * guard existed still reaches the GUI. `Intl.DateTimeFormat.format()` throws a RangeError on an
 * out-of-range time value rather than rendering it, which turns one bad provider field into a
 * render fault for the whole capacity panel. Drop the field instead: the rest of the credit
 * figures stay useful without it.
 */
const dateTimestamp = (value: unknown): number | undefined => {
  const timestamp = finite(value);
  if (timestamp === undefined) return undefined;
  const milliseconds = timestamp > 10_000_000_000 ? timestamp : timestamp * 1000;
  return Number.isFinite(new Date(milliseconds).getTime()) ? timestamp : undefined;
};

type QuotaWindowView = NonNullable<AccountQuota["customWindows"]>[number];

const weeklyAllowance = (value: unknown): number | undefined => {
  const allowance = finite(value);
  return allowance !== undefined && allowance > 0 && allowance <= 100 ? allowance : undefined;
};

function windowsFromUnknown(value: unknown): QuotaWindowView[] {
  return Array.isArray(value)
    ? (value as unknown[]).flatMap(w => {
        if (!w || typeof w !== "object") return [];
        const row = w as Record<string, unknown>;
        if (typeof row.label !== "string" || finite(row.percent) === undefined) return [];
        return [{
          label: row.label,
          ...(typeof row.displayLabel === "string" && row.displayLabel.trim() ? { displayLabel: row.displayLabel } : {}),
          percent: row.percent as number,
          ...(finite(row.resetAt) !== undefined ? { resetAt: row.resetAt as number } : {}),
          ...(typeof row.modelId === "string" && row.modelId.length <= 128 ? { modelId: row.modelId } : {}),
          ...(row.scope === "model" ? { scope: "model" as const } : {}),
          ...(weeklyAllowance(row.weeklyAllowancePercent) !== undefined
            ? { weeklyAllowancePercent: weeklyAllowance(row.weeklyAllowancePercent) } : {}),
        }];
      })
    : [];
}

function quotaFromUnknown(quota: unknown, fallbackUpdatedAt?: number): AccountQuota | null {
  if (!quota || typeof quota !== "object" || Array.isArray(quota)) return null;
  const q = quota as Record<string, unknown>;
  const windows = windowsFromUnknown(q.customWindows);
  // Display-only rows (an inactive Anthropic model limit) stay in their own field, so only the
  // quota bars draw them. A routed row with the same label can only come from a later rate-limit
  // header observation, so it wins.
  const routedLabels = new Set(windows.map(w => w.label));
  const displayWindows = windowsFromUnknown(q.displayWindows).filter(w => !routedLabels.has(w.label));
  const unknownBudgetWindows = Array.isArray(q.unknownBudgetWindows)
    ? q.unknownBudgetWindows.flatMap((value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const row = value as Record<string, unknown>;
      if (typeof row.label !== "string") return [];
      const resetAt = dateTimestamp(row.resetAt);
      return [{ label: row.label, ...(resetAt === undefined ? {} : { resetAt }) }];
    }) : [];
  const creditsRaw = q.creditsUsd && typeof q.creditsUsd === "object" && !Array.isArray(q.creditsUsd)
    ? q.creditsUsd as Record<string, unknown>
    : null;
  const creditsUsed = finite(creditsRaw?.used);
  const creditsLimit = finite(creditsRaw?.limit);
  const creditsRemaining = finite(creditsRaw?.remaining);
  const creditsPercent = finite(creditsRaw?.percent);
  const creditsExpiresAt = dateTimestamp(creditsRaw?.expiresAt);
  const creditsUsd = creditsUsed !== undefined
    && creditsLimit !== undefined
    && creditsRemaining !== undefined
    && creditsPercent !== undefined
    ? {
        used: creditsUsed,
        limit: creditsLimit,
        remaining: creditsRemaining,
        percent: creditsPercent,
        ...(creditsExpiresAt !== undefined ? { expiresAt: creditsExpiresAt } : {}),
        ...(typeof creditsRaw?.unlimited === "boolean" ? { unlimited: creditsRaw.unlimited } : {}),
      }
    : undefined;
  const workbuddyCredits = normalizeWorkBuddyCredits(q.workbuddyCredits);
  const codexCreditsRaw = q.codexCredits && typeof q.codexCredits === "object" && !Array.isArray(q.codexCredits)
    ? q.codexCredits as Record<string, unknown>
    : null;
  const codexCredits = codexCreditsRaw ? {
    ...(typeof codexCreditsRaw.balance === "string" && /^-?\d+(\.\d+)?$/.test(codexCreditsRaw.balance) ? { balance: codexCreditsRaw.balance } : {}),
    ...(typeof codexCreditsRaw.unlimited === "boolean" ? { unlimited: codexCreditsRaw.unlimited } : {}),
  } : undefined;
  const resetGrant = normalizeProviderQuotaResetGrant(q.resetGrant);
  const out: AccountQuota = {
    ...(workbuddyCredits ? { workbuddyCredits } : {}),
    ...(codexCredits && Object.keys(codexCredits).length > 0 ? { codexCredits } : {}),
    ...(resetGrant ? { resetGrant } : {}),
    ...(finite(q.fiveHourPercent) !== undefined ? { fiveHourPercent: q.fiveHourPercent as number } : {}),
    ...(finite(q.fiveHourResetAt) !== undefined ? { fiveHourResetAt: q.fiveHourResetAt as number } : {}),
    ...(finite(q.weeklyPercent) !== undefined ? { weeklyPercent: q.weeklyPercent as number } : {}),
    ...(finite(q.weeklyResetAt) !== undefined ? { weeklyResetAt: q.weeklyResetAt as number } : {}),
    ...(finite(q.monthlyPercent) !== undefined ? { monthlyPercent: q.monthlyPercent as number } : {}),
    ...(finite(q.monthlyResetAt) !== undefined ? { monthlyResetAt: q.monthlyResetAt as number } : {}),
    ...(windows.length > 0 ? { customWindows: windows } : {}),
    ...(displayWindows.length > 0 ? { displayWindows } : {}),
    ...(unknownBudgetWindows.length > 0 ? { unknownBudgetWindows } : {}),
    ...(creditsUsd ? { creditsUsd } : {}),
    updatedAt: finite(q.updatedAt) ?? fallbackUpdatedAt ?? Date.now(),
  };
  return out.fiveHourPercent !== undefined
    || out.weeklyPercent !== undefined
    || out.monthlyPercent !== undefined
    || (out.customWindows?.length ?? 0) > 0
    || (out.displayWindows?.length ?? 0) > 0
    || (out.unknownBudgetWindows?.length ?? 0) > 0
    || out.creditsUsd !== undefined
    || out.workbuddyCredits !== undefined
    || out.codexCredits !== undefined
    || out.resetGrant !== undefined
    ? out
    : null;
}

/** Narrow an unknown quota payload into the AccountQuota display shape (null when unusable). */
export function accountQuotaFromReport(report?: ProviderQuotaReportView): AccountQuota | null {
  return quotaFromUnknown(report?.quota, report?.updatedAt);
}

/** A pool total is never a substitute for the selected account's own reading. */
export function currentAccountQuotaReport(report?: ProviderQuotaReportView): ProviderQuotaReportView | undefined {
  if (!report) return undefined;
  if (report.aggregation === undefined) return report;
  const aggregation = capacityAggregationFromReport(report);
  const quota = aggregation?.currentAccount?.quota ?? null;
  return { ...report, aggregation: undefined, quota, updatedAt: quota?.updatedAt };
}

function capacityWindow(value: unknown): CapacityWindowView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const usedPercent = finite(row.usedPercent);
  if (usedPercent === undefined) return undefined;
  return {
    usedPercent,
    ...(typeof row.incomplete === "boolean" ? { incomplete: row.incomplete } : {}),
    ...(finite(row.excludedAccounts) !== undefined ? { excludedAccounts: row.excludedAccounts as number } : {}),
    ...(finite(row.nextRecoveryAt) !== undefined ? { nextRecoveryAt: row.nextRecoveryAt as number } : {}),
    ...(finite(row.nextRecoveryPercent) !== undefined ? { nextRecoveryPercent: row.nextRecoveryPercent as number } : {}),
  };
}

/** Strictly narrows optional weighted-pool metadata; legacy reports return null. */
export function capacityAggregationFromReport(report?: ProviderQuotaReportView): ProviderCapacityAggregationView | null {
  const value = report?.aggregation;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.kind !== "capacity-weighted-v1" || row.scope !== "routable-known") return null;
  const excludedAccounts = finite(row.excludedAccounts);
  const unknownPlanAccounts = finite(row.unknownPlanAccounts);
  if (excludedAccounts === undefined || unknownPlanAccounts === undefined || typeof row.incomplete !== "boolean") return null;
  const currentRaw = row.currentAccount && typeof row.currentAccount === "object" && !Array.isArray(row.currentAccount)
    ? row.currentAccount as Record<string, unknown>
    : null;
  const customWindows = Array.isArray(row.customWindows)
    ? row.customWindows.flatMap(entry => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const custom = entry as Record<string, unknown>;
        const window = capacityWindow(custom);
        return typeof custom.label === "string" && window ? [{ label: custom.label, ...window }] : [];
      })
    : [];
  const fiveHour = capacityWindow(row.fiveHour);
  const weekly = capacityWindow(row.weekly);
  const monthly = capacityWindow(row.monthly);
  const hasAggregateWindow = !!fiveHour || !!weekly || !!monthly || customWindows.length > 0;
  const presentation = row.presentation === "aggregate"
    || row.presentation === "effective-account-fallback"
    || row.presentation === "coverage-only"
    ? row.presentation
    : hasAggregateWindow ? "aggregate" : "coverage-only";
  return {
    presentation,
    incomplete: row.incomplete,
    excludedAccounts,
    unknownPlanAccounts,
    partialWindowAccounts: finite(row.partialWindowAccounts) ?? 0,
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {}),
    ...(customWindows.length > 0 ? { customWindows } : {}),
    ...(currentRaw ? {
      currentAccount: {
        ...(typeof currentRaw.plan === "string" || currentRaw.plan === null ? { plan: currentRaw.plan } : {}),
        quota: quotaFromUnknown(currentRaw.quota),
      },
    } : {}),
  };
}

/** Human label for a quota report source id (e.g. "cursor:period-usage"). */
export function formatQuotaSourceLabel(source: string | undefined): string {
  if (!source?.trim()) return "";
  const [provider, path] = source.split(":", 2);
  if (!path) return source;
  return `${provider} · ${path.replace(/-/g, " ")}`;
}
