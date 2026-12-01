import { createHash } from "node:crypto";
import {
  CODEX_EXHAUSTED_USAGE_PERCENT,
  CODEX_UNKNOWN_USAGE_SCORE,
  isCodexQuotaExhausted,
} from "../quota";
import { isThirtyDayOnlyCodexPlan } from "../plan";
import { resetAtToMs, hasElapsedShortWindow, hasSpendableCodexCredits, isTerminalShortWindow, type CodexSpendableCredits, type StoredAccountQuota } from "../quota-types";
import type { CodexQuotaScope } from "./health-store";
import type { TransientProbeGrant } from "./thread-affinity";
import type { MainQuotaDispatch } from "../main-account-cache";

export { TERMINAL_SHORT_WINDOW_FRESHNESS_MS } from "../quota-types";

export const CODEX_DEFAULT_QUOTA_COOLDOWN_MS = 60_000;
export const CODEX_MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60_000;
/**
 * A weekly/monthly quota `resetAt` announces when the window refreshes; it is not
 * a "come back after this" directive like Retry-After. Plan quota routinely frees
 * up long before the advertised reset, so cap reset-derived cooldowns far below
 * the Retry-After ceiling (#433).
 */
export const CODEX_MAX_RESET_DERIVED_COOLDOWN_MS = 15 * 60_000;
/**
 * Ceiling on quota-refusal avoidance. Generous enough to cover a full five-hour burst window,
 * tight enough that a weekly or monthly reset four days out cannot take an account out of
 * rotation for the {@link CODEX_MAX_QUOTA_COOLDOWN_MS} day the Retry-After ceiling allows.
 */
export const CODEX_MAX_QUOTA_AVOID_MS = 6 * 60 * 60_000;
/** Minimum gap between probe leases for one cooled-down account. */
export const CODEX_QUOTA_PROBE_INTERVAL_MS = 5 * 60_000;
/** Minimum gap between ChatGPT usage reads for an account whose exhausted window resets later. */
export const CODEX_EXHAUSTED_QUOTA_PROBE_INTERVAL_MS = 15 * 60_000;

/** Reserve refusals and successes remain evidence for six hours. */
export const CODEX_RESERVE_EVIDENCE_TTL_MS = 6 * 60 * 60_000;
/** Per-seat spread prevents spent seats from re-asking in lockstep. */
const CODEX_RESERVE_PROBE_MAX_JITTER = 0.15;
/** A refusal streak survives a quiet gap this long past its wait, across restarts. */
export const CODEX_RESERVE_STREAK_RESET_GAP_MS = 12 * 60 * 60_000;

type ReserveBackoffRow = Pick<import("./health-store").CodexUpstreamHealth, "consecutiveFailures">;
type ReserveRefusalRow = Pick<import("./health-store").CodexUpstreamHealth, "consecutiveFailures" | "lastFailureAt" | "cooldownSource">;

/**
 * A refused seat stays refused until its plan window cycles (0 of 41 hours of probes recovered), so a
 * refusal keeps the seat off Reserve for its six-hour hold. An explicit Retry-After is the upstream's own
 * answer and is enforced by the cooldown it set instead.
 */
export function reserveRefusalHoldUntil(accountId: string, health: ReserveRefusalRow | undefined): number | undefined {
  if (health?.lastFailureAt === undefined || health.cooldownSource === "retry-after") return undefined;
  return health.lastFailureAt + codexReserveRefusalHoldMs(accountId, health);
}

export const isReserveRefusalHeld = (accountId: string, health: ReserveRefusalRow | undefined, now: number): boolean =>
  (reserveRefusalHoldUntil(accountId, health) ?? 0) > now;

/** Deterministic per-seat jitter spreads retries after every refusal episode. */
export function codexReserveRefusalHoldMs(accountId: string, health: ReserveBackoffRow | undefined): number {
  const episodes = Math.floor(health?.consecutiveFailures ?? 0);
  if (!accountId) return CODEX_RESERVE_EVIDENCE_TTL_MS;
  const digest = createHash("sha256").update(`${accountId}:${episodes}`).digest();
  return Math.round(CODEX_RESERVE_EVIDENCE_TTL_MS * (1 + (digest.readUInt16BE(0) / 65_535) * CODEX_RESERVE_PROBE_MAX_JITTER));
}

/** Longest a persisted Reserve row can still matter: its worst-jitter wait plus streak retention. */
export function codexReserveProbeHorizonMs(_health: ReserveBackoffRow): number {
  return Math.round(CODEX_RESERVE_EVIDENCE_TTL_MS * (1 + CODEX_RESERVE_PROBE_MAX_JITTER)) + CODEX_RESERVE_STREAK_RESET_GAP_MS;
}

/**
 * Episode count after another refused Reserve send. A refusal that arrives inside the previous wait
 * without owning a probe lease is a sibling of the same episode, not a new failed probe.
 */
export function nextReserveRefusalEpisodes(
  accountId: string,
  prior: Pick<import("./health-store").CodexUpstreamHealth, "consecutiveFailures" | "lastFailureAt"> | undefined,
  ownsLease: boolean,
  now: number,
): number {
  const episodes = Math.max(1, Math.floor(prior?.consecutiveFailures ?? 0));
  if (prior?.lastFailureAt === undefined || now < prior.lastFailureAt) return 1;
  const wait = codexReserveRefusalHoldMs(accountId, prior);
  const idle = now - prior.lastFailureAt;
  if (idle > wait + CODEX_RESERVE_STREAK_RESET_GAP_MS) return 1;
  return ownsLease || idle >= wait ? episodes + 1 : episodes;
}

type ExhaustedProbeQuota = Pick<StoredAccountQuota,
  "weeklyPercent" | "monthlyPercent" | "shortPercent" | "weeklyResetAt" | "monthlyResetAt" | "shortResetAt" | "credits" | "updatedAt">;

/**
 * The one read cadence for an account's ChatGPT usage: 15 minutes while its stored quota is
 * exhausted and every exhausted window still has a known future reset (nothing can change
 * sooner), otherwise the ordinary 5 minutes. An exhausted window whose reset passed after the last
 * read is due immediately (0); an unknown reset keeps the short interval.
 */
export function codexQuotaProbeIntervalMs(
  quota: ExhaustedProbeQuota | null | undefined,
  now: number,
  plan?: unknown,
  /** Latest read attempt, success or failure; a reset at or before it is already acted on. */
  readAt: number = quota?.updatedAt ?? 0,
): number {
  if (!quota || !isCodexQuotaExhausted(quota, plan)) return CODEX_QUOTA_PROBE_INTERVAL_MS;
  const windows: Array<[number | undefined, number | undefined]> = [
    [quota.weeklyPercent, quota.weeklyResetAt],
    [quota.monthlyPercent, quota.monthlyResetAt],
    [quota.shortPercent, quota.shortResetAt],
  ];
  for (const [percent, resetAt] of windows) {
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < CODEX_EXHAUSTED_USAGE_PERCENT) continue;
    if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return CODEX_QUOTA_PROBE_INTERVAL_MS;
    const resetMs = resetAtToMs(resetAt);
    if (resetMs <= now) return resetMs > readAt ? 0 : CODEX_QUOTA_PROBE_INTERVAL_MS;
  }
  return CODEX_EXHAUSTED_QUOTA_PROBE_INTERVAL_MS;
}
export const CODEX_FAILURE_WINDOW_MS = 5 * 60_000;
/** How long a transient failure keeps the account out of pool selection. */
export const CODEX_TRANSIENT_SOFT_AVOID_MS = 30_000;
export const CODEX_TRANSIENT_SOFT_AVOID_ESCALATION_MS = [
  CODEX_TRANSIENT_SOFT_AVOID_MS,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
] as const;

export type CodexUpstreamOutcome = number | "connect_error" | "timeout" | "connect_neutral";
export type CodexUpstreamOutcomeClass = "success" | "credential"
  | "workspace" | "quota" | "transient" | "caller" | "neutral" | "unknown";
export type CodexCooldownSource = "retry-after" | "reset-derived" | "default";

export type CodexUpstreamOutcomeMeta = {
  retryAfter?: string | null;
  resetAt?: unknown | unknown[];
  now?: number;
  /** (provider, host) ledger key for account-neutral reachability failures (#914). */
  hostKey?: string;
  /**
   * Upstream denial evidence for a 403. A workspace/entitlement denial means the CREDENTIAL
   * is fine and the account simply cannot reach this workspace, so it must not be quarantined
   * for reauthentication (#1789). Absent evidence keeps the historical credential handling.
   */
  denial?: "workspace" | "entitlement";
  /** Stable transport code recorded alongside a neutral host failure. */
  lastFailureCode?: string;
  /** Native model selected for this request; used only for confirmed scoped quotas. */
  modelId?: string;
  /** The automatic Pool attempt targeted the independent Reserve quota. */
  poolReserve?: true;
  /** The physical Reserve send returned a genuine successful terminal. */
  reserveServed?: boolean;
  reserveDispatchGeneration?: number;
  /** When set, clears affinity for this thread immediately on transient failure. */
  threadId?: string | null;
  /**
   * Suppress Pool rotation and quota/transient affinity mutations for an account-qualified
   * request. Credential failures still sweep stale affinities because reauthentication is
   * account-wide.
   */
  fixedAccount?: boolean;
  /**
   * Probe lease held by this request, when it was admitted through an active
   * quota cooldown. Only the outcome carrying the current lease may clear the
   * cooldown (#433).
  */
  probeLeaseId?: string;
  /** Scope of `probeLeaseId` when it was granted against a model-scoped cooldown. */
  probeQuotaScope?: CodexQuotaScope;
  /**
   * The half-open TRANSIENT-HOLD probe this request was granted, when it was the one request
   * admitted to test a held account (#4701). A different lease to `probeLeaseId` above, in a
   * different domain: that one governs a quota cooldown, this one governs a 5xx hold. The two
   * are mutually exclusive by construction -- `isTransientOnlyAffinityBlock` refuses to
   * recognise a transient hold on an account that carries quota health -- so a request never
   * holds both and never pays two recovery permits for one send.
   */
  transientProbe?: TransientProbeGrant;
  /**
   * Already-chosen alternate for same-request 429 retry. When set, promotion
   * reuses this account instead of calling {@link pickAlternateCodexAccount}
   * again (which would advance a round-robin ring twice).
   */
  promoteAccountId?: string;
  /** Generation captured when this routed account was selected. */
  writerGeneration?: number;
  /**
   * Credential generation this request's bearer was read at. Distinct from
   * `writerGeneration`, which tracks the config store.
   *
   * A 401 that arrives after the credential was already replaced is evidence about a
   * token nobody is using any more, so it must not quarantine the replacement. Absent
   * means the caller cannot supply lineage and the historical unfenced handling stands.
   */
  credentialGeneration?: number;
  /** Main credential proof captured before dispatch; null means no owned proof was available. */
  mainFailureWindowDispatch?: MainQuotaDispatch | null;
  /** Pool sample provenance retained by a terminal callback even if its context is reused. */
  failureWindowCredentialGeneration?: number;
};

export function computeCodexUsageScore(quota: {
  weeklyPercent?: number;
  monthlyPercent?: number;
  shortPercent?: number;
  shortResetAt?: number;
  shortObservedAt?: number;
  credits?: CodexSpendableCredits | null;
} | null, plan?: unknown, now: number = Date.now(), allowCredits = false): number {
  if (!quota) return CODEX_UNKNOWN_USAGE_SCORE;
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  const longWindows = isThirtyDayOnlyCodexPlan(plan)
    ? [quota.monthlyPercent]
    : [quota.weeklyPercent, quota.monthlyPercent];
  const knownLong = longWindows.filter(finite);
  // The short burst window only REFINES a known long-window position; it cannot stand in for
  // one. A snapshot carrying just `shortPercent: 0` would otherwise score a flat 0 and make an
  // account whose weekly/monthly usage is entirely unverified look like the emptiest in the
  // pool, so `pickLowestUsageAmong` would send every request to it. Unknown has to stay
  // unknown until a governing window is actually observed.
  //
  // A FULL burst window is the exception (#3029). It is not an optimistic guess about an
  // unobserved window — it is a direct observation that the account cannot serve a request
  // right now, whatever its monthly position turns out to be. Unknown-means-selectable is
  // correct for uncertainty and wrong for a measured refusal: the account stays selected,
  // `applyQuotaAutoSwitch` never fires, and the pool wedges on an exhausted credential.
  if (knownLong.length === 0) {
    return isTerminalShortWindow(quota, now)
      ? (allowCredits && hasSpendableCodexCredits(quota, now)) ? CODEX_EXHAUSTED_USAGE_PERCENT - 1 : CODEX_EXHAUSTED_USAGE_PERCENT
      : CODEX_UNKNOWN_USAGE_SCORE;
  }
  const values = finite(quota.shortPercent) && !hasElapsedShortWindow(quota.shortResetAt, now)
    ? [...knownLong, quota.shortPercent] : knownLong;
  const score = Math.max(...values);
  // Keep included-capacity accounts ahead of a paid overage account, but do not
  // classify the latter as exhausted solely from its subscription percentages.
  return (allowCredits && hasSpendableCodexCredits(quota, now)) ? Math.min(score, CODEX_EXHAUSTED_USAGE_PERCENT - 1) : score;
}

// `isTerminalShortWindow` moved to ../quota-types, the leaf the dashboard can import. Routing
// and the account-switch warning have to answer this identically for the same snapshot, and
// they did not: see the note on the shared function (#5045). Its #3029 and #3425 reasoning —
// why freshness is not optional, and why a reading with no reset and no observation stays
// unknown rather than exhausted — moved with it.

export function classifyCodexUpstreamOutcome(
  outcome: CodexUpstreamOutcome,
  denial?: "workspace" | "entitlement",
): CodexUpstreamOutcomeClass {
  if (outcome === "connect_neutral") return "neutral";
  if (outcome === "connect_error" || outcome === "timeout") return "transient";
  if (!Number.isFinite(outcome)) return "unknown";
  if (outcome >= 200 && outcome < 300) return "success";
  // Explicit 3xx policy (#914): a redirect response is relayed as-is and is
  // never account or host health evidence — it proves the host is reachable
  // and says nothing about the credential. Relayed as the neutral class so a
  // stray 3xx cannot increment an account's transient streak.
  if (outcome >= 300 && outcome < 400) return "neutral";
  // 401 is always a credential problem. A 403 is only a credential problem when nothing
  // tells us otherwise: a workspace/entitlement denial (#1789) means the credential is valid
  // and the account simply lacks access here, so quarantining it for reauth is wrong advice.
  // Absent denial evidence the historical mapping stands, so the change fails safe.
  if (outcome === 403 && denial !== undefined) return "workspace";
  if (outcome === 401 || outcome === 403) return "credential";
  // 402 Payment Required is treated as quota exhaustion for pool cooldown/failover
  // (same-request alternate retry records this outcome for the depleted account).
  if (outcome === 429 || outcome === 402) return "quota";
  if (outcome >= 400 && outcome < 500) return "caller";
  if (outcome >= 500 && outcome < 600) return "transient";
  return "unknown";
}

function clampCooldownMs(ms: number): number {
  return Math.min(Math.max(ms, 1), CODEX_MAX_QUOTA_COOLDOWN_MS);
}

export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds > 0) return clampCooldownMs(Math.ceil(seconds * 1000));
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return undefined;
  const delay = timestamp - now;
  return delay > 0 ? clampCooldownMs(delay) : undefined;
}

function resetTimestampMs(value: unknown): number | undefined {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : undefined;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric <= 0) return undefined;
  return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
}

export function parseResetCooldownMs(resetAt: unknown | unknown[] | undefined, now = Date.now()): number | undefined {
  const values = Array.isArray(resetAt) ? resetAt : [resetAt];
  let best: number | undefined;
  for (const value of values) {
    const timestamp = resetTimestampMs(value);
    if (timestamp === undefined) continue;
    const delay = timestamp - now;
    if (delay <= 0) continue;
    // A far-future reset must not pin the account for the full Retry-After
    // ceiling: quota usually frees up well before the advertised window (#433).
    const clamped = Math.min(clampCooldownMs(delay), CODEX_MAX_RESET_DERIVED_COOLDOWN_MS);
    if (best === undefined || clamped < best) best = clamped;
  }
  return best;
}

export function computeQuotaCooldown(meta: CodexUpstreamOutcomeMeta = {}): {
  until: number;
  source: CodexCooldownSource;
} {
  const now = meta.now ?? Date.now();
  const retryAfterMs = parseRetryAfterMs(meta.retryAfter, now);
  if (retryAfterMs !== undefined) return { until: now + retryAfterMs, source: "retry-after" };
  const resetCooldownMs = parseResetCooldownMs(meta.resetAt, now);
  if (resetCooldownMs !== undefined) return { until: now + resetCooldownMs, source: "reset-derived" };
  return { until: now + CODEX_DEFAULT_QUOTA_COOLDOWN_MS, source: "default" };
}

/**
 * When the pool should stop preferring an account after it refused on quota.
 *
 * The earliest window the refusal actually announced, bounded by {@link CODEX_MAX_QUOTA_AVOID_MS},
 * and never shorter than the cooldown the same refusal produced — a Retry-After directive that
 * outlasts every announcement still governs.
 */
export function quotaAvoidUntilFor(meta: CodexUpstreamOutcomeMeta, now: number, cooldownUntil: number): number {
  const values = Array.isArray(meta.resetAt) ? meta.resetAt : [meta.resetAt];
  let announced: number | undefined;
  for (const value of values) {
    const timestamp = resetTimestampMs(value);
    if (timestamp === undefined) continue;
    const delay = timestamp - now;
    if (delay <= 0) continue;
    const until = now + Math.min(delay, CODEX_MAX_QUOTA_AVOID_MS);
    if (announced === undefined || until < announced) announced = until;
  }
  return Math.max(cooldownUntil, announced ?? 0);
}

/**
 * A plan reset is not Reserve advice; a later default cannot shorten explicit advice. The source stays
 * the new refusal's own, so a refusal without Retry-After still earns the six-hour hold.
 */
export function computeReserveRefusalCooldown(meta: CodexUpstreamOutcomeMeta, prior?: Pick<import("./health-store").CodexUpstreamHealth, "cooldownSource" | "cooldownUntil">) {
  const next = computeQuotaCooldown({ now: meta.now, retryAfter: meta.retryAfter });
  return prior?.cooldownSource === "retry-after" && prior.cooldownUntil !== undefined && prior.cooldownUntil > next.until
    ? { until: prior.cooldownUntil, source: next.source } : next;
}

export function computeQuotaCooldownUntil(meta: CodexUpstreamOutcomeMeta = {}): number {
  return computeQuotaCooldown(meta).until;
}
