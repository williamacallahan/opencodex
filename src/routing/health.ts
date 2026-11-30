/**
 * Evidence-based route health (RI-06).
 *
 * Health evidence combines:
 * - live in-memory routing state: Codex account cooldown / soft-avoid
 *   (authoritative hard state);
 * - historical evidence from the request-history index: success rate,
 *   consecutive failures, incomplete-stream rate, recent latency, sample
 *   count, recency-decayed weights.
 *
 * Failure classification is strict: client cancellations, invalid requests
 * (4xx except quota 429) and synthetic policy refusals never damage target
 * health. Transport-neutral failures are excluded by the classification the
 * routing layer already records (host/account split per #914 work).
 *
 * All formulas are deterministic with documented constants; no ML.
 */

import type { OcxConfig } from "../types";
import { REASONING_LOOP_ERROR_CODE } from "../lib/upstream-retry";
import { openRequestHistoryIndexSync, reportRequestHistoryCorruption, requestHistoryDb } from "./history/indexer";
import { getConfigDir } from "../config/paths";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { currentLedgerPublication, type LedgerPublication } from "../usage/ledger-publication";
import {
  getCodexAccountCooldownUntil,
  getCodexAccountSoftAvoidUntil,
  getEffectiveActiveCodexAccountId,
  isCodexAccountInCooldown,
  listLiveCodexAccountIds,
} from "../codex/routing";
import type { RouteHealthEvidence } from "./trace";

export const HEALTH_SCORE_CONSTANTS = {
  /** Recent-success weight in the composite. */
  SUCCESS_WEIGHT: 0.50,
  /** Incomplete-stream (negative) weight. */
  INCOMPLETE_WEIGHT: 0.15,
  /** Recent-latency weight. */
  LATENCY_WEIGHT: 0.20,
  /** Consecutive-failure recovery weight. */
  RECOVERY_WEIGHT: 0.15,
  /** p50 latency at or above this (ms) scores zero on the latency axis. */
  LATENCY_TARGET_MS: 60_000,
  /** Samples needed for full confidence; fewer samples scale the score down. */
  MIN_CONFIDENCE_SAMPLES: 20,
  /** Soft-avoid multiplies the composite. */
  SOFT_AVOID_MULTIPLIER: 0.5,
  /** Recency decay: a sample loses half its weight every RECENCY_HALF_LIFE_DAYS. */
  RECENCY_HALF_LIFE_DAYS: 7,
} as const;

export const HEALTH_WINDOW_MS = 14 * 86_400_000;
export const HEALTH_MAX_SAMPLES = 100;

/**
 * Historical health evidence is cached briefly across candidates within one
 * routing decision (and rapid successive decisions). Live cooldown/soft-avoid
 * state is always read fresh - it is never cached. The TTL bounds how stale
 * the history index read may be; 1.5s keeps routing deterministic within a
 * decision while bounding per-candidate SQLite work.
 */
const HEALTH_HISTORY_CACHE_TTL_MS = 1_500;
const HEALTH_HISTORY_CACHE_MAX_ENTRIES = 64;

type HistoricalHealthEvidence = Pick<
  RouteHealthEvidence,
  "sampleCount" | "successRate" | "failures" | "incompleteStreamRate" | "recentLatencyMs" | "recencyWeight"
>;

/** `publication` is the published ledger the evidence was read under; a later cutover retires it before its TTL. */
const healthHistoryCache = new Map<string, { at: number; value: HistoricalHealthEvidence; publication: LedgerPublication | undefined }>();

/** Test seam: routing tests append fresh rows and must not see cached history. */
export function clearHealthHistoryCacheForTests(): void {
  healthHistoryCache.clear();
}

function healthHistoryCacheKey(input: Pick<HealthEvidenceInput, "provider" | "model" | "accountRef">): string {
  return `${input.provider}\u0000${input.model}\u0000${input.accountRef ?? ""}`;
}

export interface HealthEvidenceInput {
  provider: string;
  model: string;
  accountRef?: string;
  /** Live codex account id for cooldown/soft-avoid state (provider "openai"). */
  codexAccountId?: string;
  now?: number;
}

interface HealthSample {
  status: number;
  closeReason: string | null;
  terminalStatus: string | null;
  durationMs: number;
  timestamp: number;
  errorCode?: string | null;
}

/** A parent row from the direct read, left-joined to its own attempts when `topMode` is 2. */
interface DirectHealthRow extends HealthSample {
  requestId: string;
  topMode: number;
  attemptPos: number | null;
  attemptStatus: number | null;
  attemptDurationMs: number | null;
  attemptErrorCode: string | null;
  attemptCloseReason: string | null;
  attemptTerminalStatus: string | null;
}

/** One physical attempt of a multi-attempt parent whose own target is a different one. */
interface OtherParentAttemptRow extends HealthSample {
  requestId: string;
  pos: number;
}

/**
 * The newest direct parents for the candidate, each with the candidate's attempts when the parent
 * expanded (`top_mode = 2`). The account variant seeks `idx_health_account`; the other seeks
 * `idx_requests_provider_model_ts`, so neither flips to a single-column index. The CTE is
 * materialized so the limit applies to parents before attempts are joined.
 */
const directHealthSql = (accountScoped: boolean): string => `
WITH parents AS MATERIALIZED (
  SELECT request_id, timestamp, top_mode, status, duration_ms, error_code, close_reason, terminal_status
  FROM requests INDEXED BY ${accountScoped ? "idx_health_account" : "idx_requests_provider_model_ts"}
  WHERE provider = ?1 AND model = ?2 AND timestamp >= ?3${accountScoped ? " AND api_key_id = ?4" : ""}
  ORDER BY timestamp DESC, request_id DESC LIMIT ${HEALTH_MAX_SAMPLES}
)
SELECT p.request_id AS requestId, p.timestamp, p.top_mode AS topMode, p.status, p.duration_ms AS durationMs,
       p.error_code AS errorCode, p.close_reason AS closeReason, p.terminal_status AS terminalStatus,
       a.pos AS attemptPos, a.status AS attemptStatus, a.duration_ms AS attemptDurationMs,
       a.error_code AS attemptErrorCode, a.close_reason AS attemptCloseReason,
       a.terminal_status AS attemptTerminalStatus
FROM parents AS p
LEFT JOIN request_attempts AS a
  ON p.top_mode = 2 AND a.provider = ?1 AND a.model = ?2 AND a.timestamp = p.timestamp AND a.request_id = p.request_id
ORDER BY p.timestamp DESC, p.request_id DESC, a.pos`;

/**
 * Attempts of other multi-attempt parents that sent to the candidate. No account filter: a parent's
 * account belongs to its own top-level target, not to the attempt. The limit counts attempts, so a
 * parent without a matching attempt never uses up a place. `idx_attempts_other_parent` holds only
 * these rows, so the read never walks the candidate's own-target attempts.
 */
export const OTHER_PARENT_HEALTH_SQL = `
SELECT request_id AS requestId, timestamp, pos, status, duration_ms AS durationMs,
       error_code AS errorCode, close_reason AS closeReason, terminal_status AS terminalStatus
FROM request_attempts INDEXED BY idx_attempts_other_parent
WHERE provider = ?1 AND model = ?2 AND timestamp >= ?3 AND top_target = 0
ORDER BY timestamp DESC, request_id, pos LIMIT ${HEALTH_MAX_SAMPLES}`;

/**
 * Live Codex pool account state for an `openai` policy candidate.
 *
 * When a deterministic active account exists (manual selection or
 * `config.activeCodexAccountId`) its cooldown/soft-avoid state is
 * authoritative. Otherwise the target is conservatively cooled only when
 * every live pool account is cooling or soft-avoided; account selection
 * inside `src/codex/routing.ts` stays authoritative when any account is
 * usable, so policy scoring never invents account choices.
 */
export function codexPoolHealthEvidence(
  config: Parameters<typeof getEffectiveActiveCodexAccountId>[0],
  now = Date.now(),
): Pick<RouteHealthEvidence, "cooldownUntilMs" | "softAvoidUntilMs"> | undefined {
  const activeId = getEffectiveActiveCodexAccountId(config);
  if (activeId) {
    const until = getCodexAccountCooldownUntil(activeId, now);
    if (until !== null) return { cooldownUntilMs: until };
    const softUntil = getCodexAccountSoftAvoidUntil(activeId, now);
    if (softUntil !== null && softUntil > now) return { softAvoidUntilMs: softUntil };
    return undefined;
  }
  const live = [...listLiveCodexAccountIds(config)];
  if (live.length === 0) return undefined;
  const cooldowns: number[] = [];
  const softAvoids: number[] = [];
  for (const accountId of live) {
    const until = getCodexAccountCooldownUntil(accountId, now);
    if (until !== null) cooldowns.push(until);
    const softUntil = getCodexAccountSoftAvoidUntil(accountId, now);
    if (softUntil !== null && softUntil > now) softAvoids.push(softUntil);
  }
  if (cooldowns.length === live.length) return { cooldownUntilMs: Math.max(...cooldowns) };
  // Every account is unavailable, but not uniformly hard-cooled (e.g. some in
  // cooldown, some soft-avoided): degrade to soft-avoid with the latest expiry
  // so scoring still penalizes the pool.
  if (cooldowns.length + softAvoids.length >= live.length && softAvoids.length > 0) {
    return { softAvoidUntilMs: Math.max(...softAvoids, ...cooldowns) };
  }
  return undefined;
}

/**
 * Candidate health evidence assembled exactly like the router's policy path:
 * historical evidence plus authoritative live Codex pool state for `openai`
 * targets. Shared by the router and the dry-run management route so the two
 * surfaces cannot drift apart.
 */
export function policyCandidateHealthEvidence(
  config: Parameters<typeof getEffectiveActiveCodexAccountId>[0],
  candidate: { provider: string; model: string },
  now = Date.now(),
): RouteHealthEvidence {
  return {
    ...healthEvidenceForCandidate({
      provider: candidate.provider,
      model: candidate.model,
      codexAccountId: candidate.provider === OPENAI_CODEX_PROVIDER_ID
        ? getEffectiveActiveCodexAccountId(config)
        : undefined,
      now,
    }),
    // Live pool state stays authoritative for `openai` targets even when no
    // account reference exists in the candidate evidence.
    ...(candidate.provider === OPENAI_CODEX_PROVIDER_ID
      ? (codexPoolHealthEvidence(config, now) ?? {})
      : {}),
  };
}

function classifySample(sample: HealthSample): "success" | "failure" | "neutral" {
  if (sample.errorCode === REASONING_LOOP_ERROR_CODE || sample.closeReason === "client_cancel" || sample.status === 499) return "neutral";
  // Invalid requests and policy refusals must not poison target health.
  if (sample.status >= 400 && sample.status < 500 && sample.status !== 429) return "neutral";
  if (sample.terminalStatus === "incomplete") return "failure";
  if (sample.terminalStatus && sample.terminalStatus !== "completed") return "failure";
  if (sample.status >= 400) return "failure";
  return "success";
}

function decayWeight(timestamp: number, now: number): number {
  const ageDays = Math.max(0, now - timestamp) / 86_400_000;
  return Math.pow(0.5, ageDays / HEALTH_SCORE_CONSTANTS.RECENCY_HALF_LIFE_DAYS);
}

function median(sorted: number[]): number | undefined {
  if (sorted.length === 0) return undefined;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * Historical health evidence from the derived index (synchronous: called at
 * routing time). Never throws; an unopened/unreadable index yields null, unknown evidence.
 */
function computeHistoricalHealthEvidence(
  input: Pick<HealthEvidenceInput, "provider" | "model" | "accountRef">,
  now: number,
): HistoricalHealthEvidence | null {
  let handle: ReturnType<typeof requestHistoryDb> | undefined;
  try {
    openRequestHistoryIndexSync();
    handle = requestHistoryDb();
    const windowStart = now - HEALTH_WINDOW_MS;
    const directRows = (input.accountRef
      ? handle.query(directHealthSql(true)).all(input.provider, input.model, windowStart, input.accountRef)
      : handle.query(directHealthSql(false)).all(input.provider, input.model, windowStart)) as DirectHealthRow[];
    const otherRows = handle.query(OTHER_PARENT_HEALTH_SQL)
      .all(input.provider, input.model, windowStart) as OtherParentAttemptRow[];

    // Rows come back parent by parent, newest first, attempts by position. Direct parents precede
    // other-parent attempts so a timestamp tie keeps the direct sample first after the stable sort.
    const samples: HealthSample[] = [];
    for (const row of directRows) {
      if (row.topMode === 1) {
        samples.push(row);
      } else if (row.topMode === 2 && row.attemptPos !== null) {
        samples.push({
          status: row.attemptStatus!,
          closeReason: row.attemptCloseReason,
          terminalStatus: row.attemptTerminalStatus,
          durationMs: row.attemptDurationMs!,
          timestamp: row.timestamp,
          errorCode: row.attemptErrorCode,
        });
      }
    }
    samples.push(...otherRows);
    // Newest first for the consecutive-failure walk; attempt samples inherit
    // their row's timestamp.
    samples.sort((a, b) => b.timestamp - a.timestamp);

    let successes = 0;
    let failures = 0;
    let incompleteStreams = 0;
    let weightedSuccess = 0;
    let weightedTotal = 0;
    const latencies: number[] = [];
    for (const sample of samples) {
      const kind = classifySample(sample);
      const weight = decayWeight(sample.timestamp, now);
      if (kind === "neutral") continue;
      if (kind === "success") {
        successes += 1;
        weightedSuccess += weight;
        weightedTotal += weight;
      } else {
        failures += 1;
        weightedTotal += weight;
      }
      if (sample.terminalStatus === "incomplete") incompleteStreams += 1;
      latencies.push(sample.durationMs);
    }
    // Consecutive failures: walk newest -> oldest until a success.
    let consecutiveFailures = 0;
    for (const sample of samples) {
      const kind = classifySample(sample);
      if (kind === "neutral") continue;
      if (kind === "failure") consecutiveFailures += 1;
      else break;
    }

    const sampleCount = successes + failures;
    const out: HistoricalHealthEvidence = {};
    if (sampleCount > 0) {
      out.sampleCount = sampleCount;
      out.successRate = weightedTotal > 0 ? weightedSuccess / weightedTotal : 0;
      if (consecutiveFailures > 0) out.failures = consecutiveFailures;
      if (incompleteStreams > 0) out.incompleteStreamRate = incompleteStreams / sampleCount;
      latencies.sort((a, b) => a - b);
      const p50 = median(latencies);
      if (p50 !== undefined) out.recentLatencyMs = p50;
      out.recencyWeight = decayWeight(samples[0]!.timestamp, now);
    }
    return out;
  } catch (error) {
    if (handle) reportRequestHistoryCorruption(error, handle);
    /* index unreadable: evidence stays unknown */
    return null;
  }
}

export function healthEvidenceForCandidate(input: HealthEvidenceInput): RouteHealthEvidence {
  const now = input.now ?? Date.now();
  const evidence: RouteHealthEvidence = {};

  // Live authoritative state: hard cooldown and soft-avoid for Codex pool
  // accounts. Cooldown stays authoritative over any historical score. Always
  // read fresh - never cached.
  if (input.codexAccountId && input.provider === "openai") {
    if (isCodexAccountInCooldown(input.codexAccountId, now)) {
      const until = getCodexAccountCooldownUntil(input.codexAccountId, now);
      if (until !== null) evidence.cooldownUntilMs = until;
    }
    const softAvoidUntil = getCodexAccountSoftAvoidUntil(input.codexAccountId, now);
    if (softAvoidUntil !== null && softAvoidUntil > now) evidence.softAvoidUntilMs = softAvoidUntil;
  }

  const cacheKey = healthHistoryCacheKey(input);
  const cached = healthHistoryCache.get(cacheKey);
  const publication = currentLedgerPublication(getConfigDir);
  if (cached && now - cached.at < HEALTH_HISTORY_CACHE_TTL_MS && cached.publication === publication) {
    Object.assign(evidence, cached.value);
  } else {
    const history = computeHistoricalHealthEvidence(input, now);
    Object.assign(evidence, history);
    // After a cutover an unreadable index may only be catching up with the successor; that is not held.
    if (publication !== undefined && history === null) return evidence;
    if (healthHistoryCache.size >= HEALTH_HISTORY_CACHE_MAX_ENTRIES) {
      let oldestKey: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of healthHistoryCache) {
        if (entry.at < oldestAt) {
          oldestAt = entry.at;
          oldestKey = key;
        }
      }
      if (oldestKey !== null) healthHistoryCache.delete(oldestKey);
    }
    healthHistoryCache.set(cacheKey, { at: now, value: history ?? {}, publication });
  }

  return evidence;
}

/**
 * Deterministic latency score in [0,1] from the recorded p50, shared by the health
 * composite and the standalone `optimize.latency` term so the two cannot drift apart.
 *
 * An unmeasured candidate scores the NEUTRAL midpoint, not 0. Punishing it into last
 * place would make selection depend on which candidate happened to be exercised first,
 * which is the order-dependence this scoring exists to remove.
 */
export function latencyScoreFromEvidence(evidence: RouteHealthEvidence | undefined): number {
  const p50 = evidence?.recentLatencyMs;
  if (p50 === undefined) return 0.5;
  return Math.max(0, Math.min(1, 1 - p50 / HEALTH_SCORE_CONSTANTS.LATENCY_TARGET_MS));
}

/**
 * Deterministic health score in [0,1]. Returns null when evidence is unknown
 * (no samples) so callers can apply the profile's unknownEvidence policy.
 * A live hard cooldown scores 0 (authoritative).
 */
export function healthScore(evidence: RouteHealthEvidence | undefined, now = Date.now()): number | null {
  if (!evidence) return null;
  if (evidence.cooldownUntilMs !== undefined && evidence.cooldownUntilMs > now) return 0;
  if (!evidence.sampleCount || evidence.sampleCount < 1) return null;
  const successRate = evidence.successRate ?? 0;
  const incompleteRate = evidence.incompleteStreamRate ?? 0;
  const latency = latencyScoreFromEvidence(evidence);
  const consecutive = evidence.failures ?? 0;
  const recoveryScore = 1 - Math.min(1, consecutive / 5);
  const composite = HEALTH_SCORE_CONSTANTS.SUCCESS_WEIGHT * successRate
    + HEALTH_SCORE_CONSTANTS.INCOMPLETE_WEIGHT * (1 - incompleteRate)
    + HEALTH_SCORE_CONSTANTS.LATENCY_WEIGHT * latency
    + HEALTH_SCORE_CONSTANTS.RECOVERY_WEIGHT * recoveryScore;
  const confidence = Math.min(1, evidence.sampleCount / HEALTH_SCORE_CONSTANTS.MIN_CONFIDENCE_SAMPLES);
  const softAvoid = evidence.softAvoidUntilMs !== undefined && evidence.softAvoidUntilMs > now
    ? HEALTH_SCORE_CONSTANTS.SOFT_AVOID_MULTIPLIER
    : 1;
  return composite * confidence * softAvoid;
}
