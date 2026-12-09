import { sumTokenSplits } from "./logs-token-split";
import type { ModelTitleTierOutcome } from "./logs-model-title";
import { summarizeEstimatedCosts } from "./logs-cost-format";
import { validCachedRouteDecision } from "./log-route-decision";
import type {
  AttemptRecoveryKind,
  RequestFailureCause,
  RequestFailureStage,
  RequestSpendTotals,
  ResendPermission,
} from "../../../src/usage/telemetry-contract";
import {
  classifyRequestOutcome,
  type RequestOutcomeClass,
} from "../../../src/usage/request-outcome";

export interface UsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  /** Absolute active-context snapshot after the response (stateful providers such as Kiro). */
  contextTotalTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
  estimated?: boolean;
}

export type LogUsageStatus = "reported" | "unreported" | "unsupported" | "estimated";

export type MetricUnavailableReason =
  | "usage_missing" | "usage_unsupported" | "output_missing" | "invalid_duration"
  | "price_unmatched" | "invalid_cache_breakdown"
  | "invalid_usage" | "combo_attempt_unavailable"
  | "ttft_missing" | "decode_window_too_short";

export type CostEstimateReason =
  | "usage_estimated"
  | "cache_detail_missing"
  | "expected_price_overlay"
  | "provider_cost_overlay"
  | "priority_lower_bound";

export type TokPerSecondResult =
  | { kind: "value"; value: number; estimated: boolean }
  | { kind: "unavailable"; reason: MetricUnavailableReason };

export type DecodeTokPerSecondResult =
  | (Extract<TokPerSecondResult, { kind: "value" }> & { timingBasis?: string })
  | Extract<TokPerSecondResult, { kind: "unavailable" }>;

export interface MatchedPriceInfo {
  provider: string;
  modelId: string;
  jawcodeProvider?: string;
  source: "jawcode" | "expected" | "user";
  sourceRef?: string;
  verifiedAt?: string;
  status: "verified" | "verified-derived";
}

export type CostResult =
  | {
    kind: "value";
    estimate: {
      cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
      estimated: boolean;
      priorityLowerBound?: boolean;
      price?: MatchedPriceInfo;
      attempts?: Array<{ ordinal: number; price: MatchedPriceInfo }>;
    };
    estimateReasons: CostEstimateReason[];
  }
  | { kind: "unavailable"; reason: MetricUnavailableReason };

export interface LogDisplayMetrics {
  tokPerSecond: TokPerSecondResult;
  /**
   * Estimated decode throughput (#4038). Optional because a row cached by an older build has no
   * such field; absent renders nothing rather than an empty slot.
   */
  decodeTokPerSecond?: DecodeTokPerSecondResult;
  cost: CostResult;
}

/**
 * The durable attribution and the verdict the API derives from it.
 *
 * `resendPermission` arrives computed rather than stored: the tables that decide it live in the
 * proxy and a row must not be able to assert a permission the current tables would refuse. The
 * page renders the answer and derives nothing of its own, which is the same rule that keeps the
 * outcome class agreeing with the exporter.
 */
export interface LogFailureAttribution {
  failureStage?: RequestFailureStage;
  failureCause?: RequestFailureCause;
  resendPermission?: ResendPermission;
}

export interface LogAttempt extends LogFailureAttribution {
  ordinal: number;
  provider: string;
  model: string;
  adapter: string;
  status: number;
  durationMs: number;
  sendCount: number;
  recoveryKinds: AttemptRecoveryKind[];
  usageStatus: LogUsageStatus;
  inputTokenEstimate?: number;
  usage?: UsageBreakdown;
  totalTokens?: number;
  errorCode?: string;
  firstOutputMs?: number;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  displayMetrics?: LogDisplayMetrics;
}

export interface LogEntry extends LogFailureAttribution {
  requestId?: string;
  timestamp: number;
  model: string;
  provider: string;
  /** Closed client classification from the proxy; validate API and cached values before display. */
  client?: unknown;
  conversationId?: string;
  /**
   * The original helper model, when Shadow Call Intercept rewrote this request.
   *
   * Present ONLY for an intercepted request. A helper request that was not intercepted --
   * interception off, no replacement model, or a slug the matcher does not recognize -- is
   * indistinguishable here from ordinary traffic, which is why the filter below says
   * "intercepted" rather than "helper".
   */
  shadowCallRewrittenFrom?: string;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  responseServiceTier?: string;
  // #2455: qualifies responseServiceTier in the model tooltip — the echoed tier alone
  // cannot say whether Fast was granted on a backend whose echo is not authoritative.
  tierOutcome?: ModelTitleTierOutcome;
  resolvedModel?: string;
  servedModel?: string;
  wireModel?: string;
  modelSupportsServiceTier?: boolean;
  status: number;
  durationMs: number;
  errorCode?: string;
  /** Classified upstream condition (closed enum) and proxy-authored failure text; never upstream text. */
  upstreamCondition?: string;
  failureDetail?: unknown;
  /**
   * Semantic terminal facts. `/api/logs` has always carried these -- `requestLogDto` spreads the
   * whole durable entry -- but this page declared neither, so it classified every request by its
   * numeric HTTP status alone and reported an incomplete 200 as a plain success.
   */
  terminalStatus?: string;
  closeReason?: "terminal" | "client_cancel" | "non_stream" | "body_stall" | "body_overflow";
  /** Upstream spend for the whole logical request, aggregated across attempts and combo children. */
  spend?: RequestSpendTotals;
  usageStatus?: LogUsageStatus;
  usage?: UsageBreakdown;
  totalTokens?: number;
  firstOutputMs?: number;
  attempts?: LogAttempt[];
  attemptNormalizationDropped?: boolean;
  displayMetrics?: LogDisplayMetrics;
  /** Bounded route-decision trace (RI-01); absent for pre-trace rows. */
  routeDecision?: {
    routeKind?: string;
    profile?: { id?: string; revision?: string };
    selected?: { provider?: string; model?: string; reason?: string };
    candidates?: Array<{ provider?: string; model?: string; eligible?: boolean; exclusions?: Array<{ code?: string }> }>;
  };
  /** Observed protocol path (PF-02). Untrusted JSON; rendered only after `parseProtocolTraceV1`. */
  protocolTrace?: unknown;
}

export function validCachedLogs(cached: LogEntry[] | null): LogEntry[] | null {
  if (!Array.isArray(cached)) return null;
  for (const entry of cached) {
    if (
      !entry
      || typeof entry !== "object"
      || typeof entry.timestamp !== "number"
      || typeof entry.model !== "string"
      || typeof entry.provider !== "string"
      || typeof entry.status !== "number"
      || typeof entry.durationMs !== "number"
      || (entry.shadowCallRewrittenFrom !== undefined && typeof entry.shadowCallRewrittenFrom !== "string")
      || !validCachedRouteDecision(entry.routeDecision)
    ) {
      return null;
    }
  }
  return cached;
}

export function displayTokenTotal(log: LogEntry): number | undefined {
  if (!log.usage) return typeof log.totalTokens === "number" ? log.totalTokens : undefined;
  // inputTokens is inclusive of cache read/write (canonical convention, devlog 070);
  // never re-add cache detail. max() keeps legacy pre-070 rows honest.
  const baseTotal = log.usage.inputTokens + log.usage.outputTokens;
  const explicitTotal = log.usage.totalTokens ?? log.totalTokens;
  return typeof explicitTotal === "number" ? Math.max(explicitTotal, baseTotal) : baseTotal;
}

/**
 * Row/detail display total that also honors an absolute context checkpoint.
 *
 * Stateful providers (Kiro) report per-attempt usage only, so their per-request total stays
 * small while the real active context grows. `contextTotalTokens` is that absolute snapshot.
 *
 * NEVER SUM THIS ACROSS REQUESTS. A checkpoint is not a per-request delta: adding it up over
 * a conversation counts the same context once per request and inflates aggregates wildly.
 * Aggregate rollups must keep using `displayTokenTotal`.
 */
export function displayContextTokenTotal(log: LogEntry): number | undefined {
  const base = displayTokenTotal(log);
  const contextTotal = log.usage?.contextTotalTokens;
  if (typeof contextTotal !== "number") return base;
  return Math.max(base ?? 0, contextTotal) || undefined;
}

export interface ReasoningLogFields {
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
}

export function effortLabel(log: ReasoningLogFields): string {
  const requested = log.requestedEffort?.replace(/\s*->\s*/g, " → ");
  const effective = log.effectiveEffort;
  if (!requested) return effective ?? "-";
  // requestedEffort may already contain a cap/clamp chain (for example max->high).
  // Only append the adapter result when it differs from that chain's terminal value.
  if (!effective || requested === effective || requested.split(" → ").at(-1) === effective) return requested;
  return `${requested} → ${effective}`;
}

export function reasoningWireLabel(log: ReasoningLogFields): string | undefined {
  if (!log.reasoningWireField || log.reasoningWireValue === undefined) return undefined;
  return `${log.reasoningWireField}=${log.reasoningWireValue}`;
}
export function formatTokPerSecond(result: TokPerSecondResult | undefined, localeTag?: string): string {
  if (!result || result.kind === "unavailable" || !Number.isFinite(result.value) || result.value <= 0) return "\u2014";
  const digits = result.value >= 100 ? 0 : 1;
  const value = new Intl.NumberFormat(localeTag, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(result.value);
  return `${result.estimated ? "~" : ""}${value}`;
}

const METRIC_REASON_KEYS = {
  usage_missing: "logs.detail.reason.usage_missing",
  usage_unsupported: "logs.detail.reason.usage_unsupported",
  output_missing: "logs.detail.reason.output_missing",
  invalid_duration: "logs.detail.reason.invalid_duration",
  price_unmatched: "logs.detail.reason.price_unmatched",
  invalid_cache_breakdown: "logs.detail.reason.invalid_cache_breakdown",
  invalid_usage: "logs.detail.reason.invalid_usage",
  combo_attempt_unavailable: "logs.detail.reason.combo_attempt_unavailable",
  ttft_missing: "logs.detail.reason.ttft_missing",
  decode_window_too_short: "logs.detail.reason.decode_window_too_short",
} as const satisfies Record<MetricUnavailableReason, string>;

const ESTIMATE_REASON_KEYS = {
  usage_estimated: "logs.detail.estimate.usage_estimated",
  cache_detail_missing: "logs.detail.estimate.cache_detail_missing",
  expected_price_overlay: "logs.detail.estimate.expected_price_overlay",
  provider_cost_overlay: "logs.detail.estimate.provider_cost_overlay",
  priority_lower_bound: "logs.detail.estimate.priority_lower_bound",
} as const satisfies Record<CostEstimateReason, string>;

/**
 * i18n keys for every {@link AttemptRecoveryKind}, so the logs detail dialog renders a
 * localized label instead of the raw wire value (e.g. `rate-limit-429`).
 *
 * The union is now the durable roster rather than a copy of it. The copy had drifted to nine of
 * thirteen members, so `key-401`, `oauth-account-429`, `opaque-blob-rejection` and
 * `reasoning-effort-downgrade` all reached the operator as "Unknown recovery reason" -- four real
 * causes rendered as an absence of information. `satisfies Record<AttemptRecoveryKind, string>` is
 * what now makes the next added kind a typecheck failure here instead of a silent blank.
 */
export const RECOVERY_KIND_KEYS = {
  "transient-5xx": "logs.detail.attempt.recovery.transient5xx",
  "connection-reset": "logs.detail.attempt.recovery.connectionReset",
  "oauth-401": "logs.detail.attempt.recovery.oauth401",
  "oauth-account-403": "logs.detail.attempt.recovery.oauthAccount403",
  "key-401": "logs.detail.attempt.recovery.key401",
  "key-429": "logs.detail.attempt.recovery.key429",
  "rate-limit-429": "logs.detail.attempt.recovery.rateLimit429",
  "anthropic-oauth-429": "logs.detail.attempt.recovery.anthropicOauth429",
  "oauth-account-429": "logs.detail.attempt.recovery.oauthAccount429",
  "oauth-account-402": "logs.detail.attempt.recovery.oauthAccount402",
  "image-413": "logs.detail.attempt.recovery.image413",
  "empty-completion": "logs.detail.attempt.recovery.emptyCompletion",
  "relay-owner-spent": "common.retry",
  "console-go-upload-retry": "logs.detail.attempt.recovery.consoleGoUpload",
  "opaque-blob-rejection": "logs.detail.attempt.recovery.opaqueBlobRejection",
  "reasoning-effort-downgrade": "logs.detail.attempt.recovery.reasoningEffortDowngrade",
  "anthropic-fast-downgrade": "logs.detail.attempt.recovery.anthropicFastDowngrade",
} as const satisfies Record<AttemptRecoveryKind, string>;

/** Map a metric-unavailable reason to its i18n key. */
export function metricReasonKey(reason: MetricUnavailableReason) {
  return METRIC_REASON_KEYS[reason];
}

/** Map a cost-estimate reason to its i18n key. */
export function estimateReasonKey(reason: CostEstimateReason) {
  return ESTIMATE_REASON_KEYS[reason];
}

/**
 * Map one attempt recovery kind to its i18n key for the logs detail dialog.
 */
export function recoveryKindKey(kind: AttemptRecoveryKind) {
  // A stale/malformed cached row can carry a kind outside the known set; fall back to a
  // localized label instead of handing `t()` an undefined key.
  return RECOVERY_KIND_KEYS[kind] ?? "logs.detail.attempt.recovery.unknown";
}

export function verificationKey(status: MatchedPriceInfo["status"]): "logs.detail.verification.verified" | "logs.detail.verification.derived" {
  return status === "verified" ? "logs.detail.verification.verified" : "logs.detail.verification.derived";
}

/** i18n key for each shared outcome class, total by construction. */
const OUTCOME_KEYS = {
  completed: "logs.detail.outcome.completed",
  failed: "logs.detail.outcome.failed",
  incomplete: "logs.detail.outcome.incomplete",
  aborted: "logs.detail.outcome.aborted",
} as const satisfies Record<RequestOutcomeClass, string>;

/**
 * How this request ended, using the same classifier the Prometheus exporter uses.
 *
 * Calling the shared function rather than reimplementing the precedence is the point: the numeric
 * status beside it can be 200 while the answer was never delivered, and reading the status first
 * is exactly the disagreement this removes.
 */
export function outcomeKey(entry: Pick<LogEntry, "status" | "terminalStatus" | "closeReason">) {
  return OUTCOME_KEYS[classifyRequestOutcome(entry)];
}


/** Date and time as separate locale strings (no joining comma) for stacked table cells. */
export function formatLogDateParts(ts: number, localeTag?: string, timeZone?: string): { date: string; time: string } {
  const zone = timeZone ? { timeZone } : undefined;
  try {
    return {
      date: new Date(ts).toLocaleDateString(localeTag, zone),
      time: new Date(ts).toLocaleTimeString(localeTag, zone),
    };
  } catch {
    // An IANA zone the browser's ICU build does not know throws RangeError.
    return {
      date: new Date(ts).toLocaleDateString(localeTag),
      time: new Date(ts).toLocaleTimeString(localeTag),
    };
  }
}

export function formatLogDateTime(ts: number, localeTag?: string, timeZone?: string): string {
  const { date, time } = formatLogDateParts(ts, localeTag, timeZone);
  return `${date} ${time}`;
}

export function summarizeFilteredLogs(entries: LogEntry[]): {
  requests: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  estimatedCostUsd: number;
  priorityLowerBound: boolean;
  unpricedRequests: number;
  unmeteredRequests: number;
} {
  let totalTokens = 0;
  for (const entry of entries) {
    const tokens = displayTokenTotal(entry);
    if (tokens !== undefined) totalTokens += tokens;
  }
  return {
    requests: entries.length,
    totalTokens,
    ...sumTokenSplits(entries.map(entry => ({ total: displayTokenTotal(entry), usage: entry.usage }))),
    ...summarizeEstimatedCosts(entries),
  };
}

