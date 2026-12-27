import { isPausedTurn } from "../lib/client-error-body";
import { confirmedResponsesJson } from "../responses/completion";
import { isOutputLimitOrFilter } from "../responses/truncated-stop-reason";
import { discardOutboundPrefix, type InboundPrefix, type OutboundPrefixDelivery, settleOutboundPrefix, transferOutboundPrefix } from "../usage/outbound-prefix";
import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { logPromptCacheOutcome, notePromptCacheSendProvider, providerReportsNativeCache } from "./prompt-cache-outcome";
import { requestAttributionLogFields, type RequestAttribution } from "./request-attribution";
import { normalizeRecordedClient, type UsageClient } from "../usage/client";
import { anthropicAccountTagField, stampApiKeyAccountLabel, usesApiKeyAccount } from "../providers/label";
import { KEY_ACCOUNT_LOG_LABEL_RE, codexPoolAccountLogLabel } from "../codex/account-label";
import { MAIN_CODEX_ACCOUNT_ID } from "../codex/account-id";
import {
  applyAnthropicRecoveryAttribution, attemptAccountChanged, classifyAnthropicRecoveryOutcome,
  describeAnthropicSelectionAffinity, noteAnthropicSelectionAffinity, sealRequestAttemptIdentity,
} from "./request-log-account-rotation";
export {
  applyAnthropicRecoveryAttribution, classifyAnthropicRecoveryOutcome,
  describeAnthropicSelectionAffinity, noteAnthropicSelectionAffinity, sealRequestAttemptIdentity,
};
export { noteAttemptRecoveryWithheld } from "./request-log-attempt-recovery";
import { attemptLocalRefusalOf, type CodexLocalRefusalCode } from "../codex/local-refusal";
import {
  attemptUpstreamRequestIdOf, captureUpstreamTerminalDiagnostics,
  clearUpstreamRequestState, resolvePendingUpstreamRequestIds, transferAttemptUpstreamState,
  upstreamDiagnosticLogFields, upstreamDiagnosticLogProjection,
  unsentRefusal, warnUpstreamFailures, type UpstreamErrorDiagnostics, type UpstreamErrorPayload,
} from "./request-log-terminal-status";
export {
  clearAttemptUpstreamState, clearUpstreamRequestState, notePendingUpstreamResponseHeaders,
  noteUpstreamRequestId, transferUpstreamResponseContext,
} from "./request-log-terminal-status";
import { readBoundedResponseBody } from "../lib/bounded-body";
import type { ResponsesTerminalStatus } from "../bridge";
import {
  CYBER_POLICY_ERROR_CODE,
  httpStatusFromTerminalError as httpStatusFromClassifiedTerminalError,
  isClientClosedMessage,
  upstreamErrorMessageFromPayload,
} from "../lib/errors";
import { CODEX_CONFIG_PATH, readRootTomlString } from "../codex/paths";
import type { CodexAffinityMove, CodexAffinityReason } from "../codex/routing";
import type { CodexAuthContext } from "../codex/auth-context";
import { readCodexCatalogPath } from "../codex/catalog";
import type { AttemptTierOutcome, OcxConfig, OcxProviderConfig, OcxUsage } from "../types";
import { normalizeRouteDecisionTrace, type RouteDecisionTraceV1 } from "../routing/trace";
import { parseProtocolTraceV1, type ProtocolTraceV1 } from "../protocols/dto";
import { protocolTraceForRequest } from "../protocols/trace";
import type { AgyRelayUploadTelemetry } from "./agy-passthrough";
import type { AgyUsageObservation } from "./agy-passthrough-usage";
import type { ClaudeRequestShape } from "./claude-request-shape";
import type { AdapterRequest } from "../adapters/base";
import type { RequestSpendSettlement } from "./responses/request-spend";
import type { AdapterTierMetadata } from "../providers/fastwire";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { REASONING_LOOP_ERROR_CODE } from "../lib/upstream-retry";
import { redactSecretString, sanitizeLogMetadataString } from "../lib/redact";
import type { UpstreamCondition } from "../lib/upstream-condition";
import { boundedServiceTier, errorDetailFor, projectErrorDetail } from "../usage/error-detail";
import { attemptProviderErrorTypeOf, incompleteReasonDetail, upstreamErrorIsLocal, type FailureDetail } from "./request-log-failure-detail";
import {
  appendUsageEntry,
  classifyCacheTelemetryProvenance,
  isKnownAdmissionKind,
  isKnownAffinityMove,
  isKnownAffinityReason,
  isKnownCacheTelemetryProvenance,
  isKnownInboundProtocol,
  isKnownTerminalSource,
  isKnownTransportPhase,
  isKnownUsageSurface,
  isCodexUsageAccountLogLabel,
  isAnthropicAccountTag,
  isLogicalRequestId,
  isValidReasoningWireValue,
  normalizeClaudeCompatibilityUsageLog,
  normalizeRequestFailureAttribution,
  normalizeRequestSpend,
  normalizedAttempts,
  readRecentUsageEntries,
  modelIdentityLogFields, recordObservedServedModel,
  type AttemptRecoveryKind,
  type CacheTelemetryProvenance,
  type LocatedUsageEntry,
  type PersistedRequestSpend,
  type PersistedUsageAttempt,
  type PersistedUsageEntry,
  type PersistedClaudeCompatibilityLog,
  type RequestFailureCause,
  type RequestFailureStage,
  type UsageStatus,
} from "../usage/log";
import { getConfigDir } from "../config/paths";
import { currentLedgerPublication, type LedgerPublication } from "../usage/ledger-publication";
import type { RequestExecutionBudget } from "../lib/request-execution-budget";
import type { WorkflowSpendDenialDetail } from "../lib/workflow-budget";
import { restartCutOf } from "./request-log-restart-cut";
import { attributeFinalRequest, attributePhysicalAttempt, attributeSealedAttempt } from "./request-log-failure-attribution";
import { debugAttemptDeliverySummary } from "../lib/debug";
import {
  appendUsageDebug,
  isUsageDebugEnabled,
  truncateForDebug,
  USAGE_DEBUG_BODY_SAMPLE_BYTES,
  type UsageDebugBodyKind,
} from "../usage/debug";
import { MAX_LOG_SIZE } from "./request-log-filter";
export { filterRequestLogs, filteredRequestLogCount, queryRequestLogs } from "./request-log-filter";
import { enforceAppOwnedMemoryBudgetIfNeeded, type RetainedStoreSnapshot } from "../lib/app-owned-memory";
import {
  aggregateAttemptUsage,
  contextWindowForModel,
  finalizedUsage,
  finishRequestAttempt,
  noteAttemptSend,
  requestLogErrorCode,
} from "./request-log-attempt-usage";
export {
  aggregateAttemptUsage,
  finishRequestAttempt,
  noteAttemptSend,
  requestLogErrorCode,
};
import {
  normalizePersistedJevDecision,
  type PersistedJevDecisionV1,
} from "../usage/jev-stats";
import { generationWindowFields, recordGenerationEvent } from "./request-log-generation-window";
import type { RequestMetricsProtocol, RequestMetricsRecorder } from "./request-metrics";
import type {
  CacheDiagnosticDraft,
  CacheDiagnosticFinalFacts,
  PromptCacheKeySource,
} from "../usage/cache-diagnostic";

const CACHE_DIAGNOSTIC_HOOK = Symbol.for("opencodex.cache-diagnostic.v1");
interface CacheDiagnosticHooks {
  /** Whether inbound bodies are actually recorded; the hook is registered at import either way. */
  enabled(): boolean;
  observeInbound(body: unknown, headers: Headers, source: PromptCacheKeySource, admissionPrincipal?: string): CacheDiagnosticDraft;
  rebind(body: unknown, draft: CacheDiagnosticDraft | undefined): void;
  finalize(facts: CacheDiagnosticFinalFacts): void;
}
function cacheDiagnosticHooks(): CacheDiagnosticHooks | undefined {
  return (globalThis as Record<symbol, CacheDiagnosticHooks | undefined>)[CACHE_DIAGNOSTIC_HOOK];
}

/** Whether the cache diagnostic recorder will record inbound bodies (`OPENCODEX_CACHE_DEBUG=1`). */
export function cacheDiagnosticsObserving(): boolean {
  return cacheDiagnosticHooks()?.enabled() === true;
}

export interface RequestLogContext extends UpstreamErrorDiagnostics, RequestAttribution {
  model: string;
  provider: string;
  /** Ephemeral lifecycle ownership; never serialized into request history. */
  cancellationReason?: unknown;
  client?: UsageClient;
  /** Optional process-lifetime aggregate sink, injected by the server composition owner. */
  requestMetricsRecorder?: RequestMetricsRecorder;
  /** Optional Prometheus protocol override for pass-through lanes not in the usage-log inboundProtocol enum. */
  metricsProtocol?: RequestMetricsProtocol;
  /** Bounded terminal enum observed while inspecting a buffered body or SSE stream. */
  observedTerminalStatus?: ResponsesTerminalStatus;
  /**
   * Identity of the ONE logical request this context serves (#4546). Set from the execution
   * budget minted at ingress; a retry leg, a repair refetch and a combo child share it.
   */
  logicalRequestId?: string;
  /** Process-local privacy-bounded cache diagnostic; never persisted with request logs. */
  cacheDiagnosticDraft?: CacheDiagnosticDraft;
  /** Process-private hash of the admitted caller and actual transcript, never taken from the cache routing key. */
  outboundPrefixTranscript?: string;
  inboundPrefix?: InboundPrefix | undefined;
  outboundPrefixDelivery?: OutboundPrefixDelivery;
  outboundPrefixSignal?: AbortSignal;
  /** Live reference to this request's execution budget; not logged. Read at final-log time so the row reports its FINAL state. */
  executionBudget?: RequestExecutionBudget;
  /** True once usage counts came from a parsed response wire; an all-zero cache detail from one is not a measured cache miss. */
  usageWireParsed?: boolean;
  /**
   * Configured name of the provider that declared `reportsNativeCache` on the latest physical send
   * (`noteProviderAttemptSend`), so a retry or fallback binding follows the provider that answered.
   */
  nativeCacheProvider?: string;
  upstreamSeatPoolProvider?: string;
  /** Configured name of the provider on the latest physical send; the registry is read by it, not by the account label. */
  sentProvider?: string;
  /**
   * The Anthropic account-pool instance serving this request, as the request path resolved it
   * (`configuredAnthropicInstance`). A provider merely named `anthropic2` leaves it unset, so the
   * prompt-cache estimate keys the pool's caching rule on this, never on the name.
   */
  anthropicInstance?: AnthropicInstanceId;
  /** Every affinity reason for this request, in order; `affinityReason` keeps only the final one. */
  affinityMoveReasons?: CodexAffinityReason[];
  /** Pool log label (`main` or `p<hex6>`) of the transient detour account this request just returned home from. */
  returnedFromTransientDetourAccount?: string;
  /** The pool decision that moved this request's conversation, by pool log label, from the resolve that made it. */
  poolMove?: { from: string; to: string; cause: "pool_usage_limit" | "pool_transient_detour" };
  /** TTFT: ms from request start to the first non-empty model output delta (WP4, devlog 040). */
  firstOutputMs?: number;
  /** Epoch ms of the first output item and of the last output delta; see request-log-generation-window.ts. */
  generationStartedAt?: number;
  lastOutputAt?: number;
  /** Epoch ms the full body finished arriving and parsing, and its wire byte length; see recordRequestBodyRead. */
  bodyReadAt?: number;
  bodyBytes?: number;
  /** Best-effort chat/session correlation for Logs grouping (#330). Opaque; omit when unknown. */
  conversationId?: string;
  /** In-memory only: conversationId holds the log-only Hermes digest, which a native id replaces. */
  conversationIdIsHermesFallback?: boolean;
  surface?: "claude" | "claude-desktop" | "grok";
  /** The matched configured key's id. Set ONLY for admissionKind "configured" —
   *  never a sentinel, so a hand-edited entry whose id happens to be "loopback"
   *  cannot absorb unrelated traffic. */
  apiKeyId?: string;
  /** Which kind of admission opened this request. Carries no secret. */
  admissionKind?: "configured" | "environment" | "loopback";
  /** Which inbound wire was used. Orthogonal to `surface`, which names the client
   *  product: widening that enum would merge Responses and Chat Completions,
   *  since both leave it undefined. */
  inboundProtocol?: "responses" | "chat" | "messages";
  /** Static sanitized HTTP/WS ingress route path for upstream failure correlation. */
  route?: string;
  /** Adapter-supplied fixed identifier set when an adapter answered locally (`ProviderAdapter.localTerminal`), so zero sends is explainable. */
  localTerminalReason?: string;
  /** Stable non-PII Codex Pool account identity for durable usage attribution. */
  accountLogLabel?: string;
  /** The serving API key was handed out by the provider's round-robin key selection, not chosen by the conversation. */
  apiKeyDistributed?: boolean;
  /** Hash-only prefix shape of a Claude Code Messages request (src/server/claude-request-shape.ts). */
  claudeRequestShape?: ClaudeRequestShape;
  /** True when the route's caching is optional and uncached turns before the first cache read should not count as breaks. */
  observeCacheBeforeJudge?: true;
  /**
   * The model a prompt-cache history is kept per, for a lane whose `model` is not one. The Antigravity
   * pass-through logs the RPC method as `model`, so it starts this at null (no history is judged) and
   * sets it once the response names the serving model. Undefined everywhere else: `model` is used.
   * A turn without a request shape keeps no history unless its lane sets this, because a conversation
   * key alone can span parallel transcripts.
   */
  cacheHistoryModel?: string | null;
  agyUsageObservation?: AgyUsageObservation;
  agyRelayUpload?: AgyRelayUploadTelemetry;
  requestedModel?: string;
  /** User-facing alias selector when routing resolved one; native model remains `model`. */
  requestedAlias?: string;
  /** Original bare helper model when the opt-in shadow-call route rewrote this request. */
  shadowCallRewrittenFrom?: string;
  /** Internal structural combo identity; omitted from RequestLogEntry/JSONL. */
  comboId?: string;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  callerServiceTier?: string;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  modelSupportsServiceTier?: boolean;
  responseServiceTier?: string;
  /** Final-attempt tier summary; attempt rows remain the accounting source of truth. */
  tierOutcome?: AttemptTierOutcome;
  resolvedModel?: string;
  /** Upstream served model, retained beside resolvedModel so an upstream reroute stays visible. */
  servedModel?: string;
  /** The exact model id sent upstream; recorded when a route/virtual rewrite makes it differ
   * from the client-facing `model`, so a served-model mismatch can be judged against the wire. */
  wireModel?: string;
  /** Internal: client-facing response metadata must not replace the physical routed model. */
  preserveResolvedModelFromRoute?: boolean;
  /** Internal: client-facing selector written into response.model; never an upstream observation. */
  responseModelEcho?: string;
  usage?: OcxUsage;
  usageLogInputTokens?: number;
  /** Output ceiling for the durable spend reservation (#4707), from the caller's `max_output_tokens`; absent means only the input estimate is reserved. */
  spendOutputCeilingTokens?: number;
  /** Pre-send input estimate reserved for spend only; unlike usageLogInputTokens it never enters usage. */
  spendInputEstimateTokens?: number;
  /** Canonical provider-pool spend identity; independent of mutable, account-specific log labels. */
  spendPoolId?: string;
  /** Internal safe refusal detail for a request whose ceiling includes unidentified old pool spend. */
  spendRefusalDetail?: WorkflowSpendDenialDetail;
  /** Settles this request's durable spend entries from `addFinalRequestLog`. */
  spendTracker?: RequestSpendSettlement;
  attempts?: PersistedUsageAttempt[];
  /** Internal mutable final attempt; omitted from RequestLogEntry/JSONL. */
  activeAttempt?: PersistedUsageAttempt;
  /** Internal wall-clock origin for the committed final attempt; never persisted. */
  activeAttemptStartedAt?: number;
  /** Internal adapter response observer paired with activeAttempt.tierOutcome. */
  activeTierMetadata?: AdapterTierMetadata;
  usageDebugBodyKind?: UsageDebugBodyKind;
  usageDebugBodySample?: string;
  usageDebugContentType?: string;
  /** Route adapter type ("cursor"/"kiro"/"anthropic"/…): drives estimated-usage detection
   *  independent of the user-chosen provider NAME (devlog 130 B2). */
  providerAdapter?: string;
  /** Set when the bridge reported raw adapter usage via onUsage: the bridged wire now always
   *  carries synthetic zero-default token-detail objects (strict-client normalization, see
   *  responsesUsage in src/bridge.ts), so SSE/JSON re-parsing must not overwrite the raw
   *  provenance — a synthetic cached_tokens:0 is NOT a measured cache read. */
  usageFromBridge?: boolean;
  /** Secret-redacted upstream error reason (e.g. the granular Cursor "rate limit exceeded…"
   * message) extracted from a `response.failed` SSE payload or non-streaming error body, so the
   * request log / GUI shows the actual upstream failure rather than only the HTTP-mapped code. */
  upstreamError?: string;
  failureDetail?: FailureDetail; // closed code + bounded params (src/lib/failure-detail.ts)
  upstreamCondition?: UpstreamCondition; // classified at capture where the evidence is not kept on the context
  /** HTTP status derived from a terminal `response.failed` SSE payload (429/401/503/etc.). */
  terminalHttpStatus?: number;
  /** Bare context refusal evidence for the final log only, never for routing or account health. */
  bareContextOverflow?: true;
  /** Status of an upstream `error` event that ended a 200 Messages stream; the row stays 200, a combo child reads it. */
  streamErrorStatus?: number;
  /** Bytes other than a ping followed that upstream `error` event, so a retry would repeat output. */
  streamErrorFollowed?: true;
  /** Recognized structured terminal code whose exact identity must survive status mapping. */
  terminalErrorCode?: typeof CYBER_POLICY_ERROR_CODE;
  /** Proxy-owned error code for a request terminated locally, where status alone would read as a provider failure. */
  errorCode?: string;
  /** Structured reason from `response.incomplete`; internal-only input to log classification. */
  terminalIncompleteReason?: string;
  affinity?: CodexAffinityMove;
  /** Why the binding was kept, moved, or released (#4546). */
  affinityReason?: CodexAffinityReason;
  affinityUnusableReason?: PersistedUsageEntry["affinityUnusableReason"];
  /** The request resolved affinity read-only (a subagent or count_tokens), so it cannot own the seat it is placed on. */
  affinityReadOnly?: boolean;
  /** The session held no binding at all, so a read-only placement is the pool's move rather than a dropped credential binding. */
  affinityAbsent?: boolean;
  /** The first local refusal when the final check replaced the selected seat; the replacement served the turn. */
  seatRefusal?: CodexLocalRefusalCode;
  /**
   * Set when this request dropped account-bound continuation because the serving
   * Codex pool account was not the issuer. Never an account identifier.
   */
  conversationStateScrub?: "account-change";
  transportPhase?: "pre_headers" | "mid_stream" | "terminal_sse";
  terminalSource?: "upstream" | "synthetic";
  /** Closed failure evidence supplied by the transport, never inferred from provider text. */
  causeHint?: RequestFailureCause;
  /** Bounded route-decision trace (RI-01); never contains secrets. */
  routeDecision?: RouteDecisionTraceV1;
  /** Full eligible provider/model membership from a policy route; never logged. */
  policyEligibility?: ReadonlySet<string>;
  /** Privacy-bounded JEV selection metadata; downstream usage is recorded on attempts[]. */
  jevDecision?: PersistedJevDecisionV1;
  /** Opt-in shadow evidence, normalized again at the logging boundary. */
  claudeCompatibility?: PersistedClaudeCompatibilityLog;
}

export function observeCacheDiagnosticInbound(
  logCtx: RequestLogContext,
  body: unknown,
  headers: Headers,
  source: PromptCacheKeySource,
  admissionPrincipal?: string,
): void {
  const draft = cacheDiagnosticHooks()?.observeInbound(body, headers, source, admissionPrincipal);
  if (draft) logCtx.cacheDiagnosticDraft = draft;
}

/** Alias a rebuilt form of the request body to the request's diagnostic draft. */
export function rebindCacheDiagnosticBody(
  body: unknown,
  draft: CacheDiagnosticDraft | undefined,
): void {
  cacheDiagnosticHooks()?.rebind(body, draft);
}

export interface RequestLogEntry extends UpstreamErrorDiagnostics, RequestAttribution {
  requestId: string;
  client?: UsageClient;
  /** The logical request this row belongs to (#4546); absent on rows written without a budget. */
  logicalRequestId?: string;
  timestamp: number;
  model: string;
  provider: string;
  /** TTFT: ms from request start to the first non-empty model output delta; unset for non-streaming/tool-only. */
  firstOutputMs?: number;
  /** Request-relative generation window (#6309): first output item of any kind, then the last output delta. */
  genStartMs?: number;
  lastOutputMs?: number;
  /** Ms from the request clock to the full body being read and parsed, and that body's wire byte length. Absent when no body was read over HTTP. */
  bodyReadMs?: number;
  bodyBytes?: number;
  surface?: "claude" | "claude-desktop" | "grok";
  /** Set when the proxy answered locally and sent nothing upstream, so a zero-send row is not mistaken for a lost request. */
  localTerminalReason?: string;
  /** The matched configured key's id. Set ONLY for admissionKind "configured" —
   *  never a sentinel, so a hand-edited entry whose id happens to be "loopback"
   *  cannot absorb unrelated traffic. */
  apiKeyId?: string;
  /** Which kind of admission opened this request. Carries no secret. */
  admissionKind?: "configured" | "environment" | "loopback";
  /** Which inbound wire was used. Orthogonal to `surface`, which names the client
   *  product: widening that enum would merge Responses and Chat Completions,
   *  since both leave it undefined. */
  inboundProtocol?: "responses" | "chat" | "messages";
  accountLogLabel?: string;
  /** Anthropic pool account of `provider` (#8383): its p-label, beside the unchanged `accountLogLabel`. */
  accountTag?: `p${string}`;
  /** Best-effort chat/session correlation for Logs grouping (#330). */
  conversationId?: string;
  claudeRequestShape?: ClaudeRequestShape;
  requestedModel?: string;
  requestedAlias?: string;
  /** Original bare helper model when the opt-in shadow-call route rewrote this request. */
  shadowCallRewrittenFrom?: string;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  callerServiceTier?: string;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  modelSupportsServiceTier?: boolean;
  responseServiceTier?: string;
  tierOutcome?: AttemptTierOutcome;
  resolvedModel?: string;
  /** Model the upstream actually served (openai-model header or response body). */
  servedModel?: string;
  /** The exact model id sent upstream when it differs from the client-facing `model`. */
  wireModel?: string;
  status: number;
  durationMs: number;
  errorCode?: string;
  terminalStatus?: ResponsesTerminalStatus;
  closeReason?: "terminal" | "client_cancel" | "non_stream" | "body_stall" | "body_overflow";
  /** Input only: addRequestLog derives the two fields below from it, then removes it. */
  upstreamError?: string;
  upstreamCondition?: UpstreamCondition; // closed enum, src/lib/upstream-condition.ts
  failureDetail?: FailureDetail; // closed code + bounded params, see request-log-failure-detail.ts
  rateLimitResetAt?: number; // provider quota window end, epoch ms, bounded
  usageStatus: UsageStatus;
  usage?: OcxUsage;
  totalTokens?: number;
  attempts?: PersistedUsageAttempt[];
  /** True when persistence normalization drops any attempt. */
  attemptNormalizationDropped?: boolean;
  /** Upstream spend for the whole logical request (sends across attempts and combo children); per-attempt `sendCount` stays the accounting source. */
  spend?: PersistedRequestSpend;
  /** Whether this row's cache detail was observed, synthesized for the wire, or absent. */
  cacheProvenance?: CacheTelemetryProvenance;
  /** Codex pool affinity decision for this request (diagnostics for #186). */
  affinity?: CodexAffinityMove;
  /** Why that decision was made (#4546): a move is the expensive event, so it names its cause. */
  affinityReason?: CodexAffinityReason;
  affinityUnusableReason?: PersistedUsageEntry["affinityUnusableReason"];
  /** The first local refusal when the final check replaced the selected seat; the replacement served the turn. */
  seatRefusal?: CodexLocalRefusalCode;
  /**
   * Set when this request dropped account-bound continuation after a Codex pool
   * account change. Never an account identifier.
   */
  conversationStateScrub?: "account-change";
  /** Where the upstream terminal/failure was observed. */
  transportPhase?: "pre_headers" | "mid_stream" | "terminal_sse";
  /**
   * Whether the HTTP status and message originated upstream or were synthesized by this
   * proxy. Covers SSE tails and pre-stream JSON refusals. Management surfaces this so a
   * local refusal cannot be presented as an upstream reason.
   */
  terminalSource?: "upstream" | "synthetic";
  /** Bounded route-decision trace (RI-01); never contains secrets. */
  routeDecision?: RouteDecisionTraceV1;
  /** Privacy-bounded JEV selection metadata; downstream usage is recorded on attempts[]. */
  jevDecision?: PersistedJevDecisionV1;
  /** Closed Claude protocol codes; no request or header values. */
  claudeCompatibility?: PersistedClaudeCompatibilityLog;
  /**
   * How far this request got and why it failed, in the shared stage and cause vocabulary
   * (#2366). Derived once at the single finalization seam and carried on the row so the
   * dashboard, the durable ledger and the exporter read one answer instead of three.
   */
  failureStage?: RequestFailureStage;
  failureCause?: RequestFailureCause;
  /** Observed protocol path (PF-02, `src/protocols/trace.ts`); absent when nothing was observed. */
  protocolTrace?: ProtocolTraceV1;
}

import { RequestLogRing } from "./request-log-ring";

const requestLogRing = new RequestLogRing<RequestLogEntry, InsertionPosition>();
const requestLogObserversForTests = new Set<(entry: RequestLogEntry) => void>();
const requestLogEntryBytes = new WeakMap<RequestLogEntry, number>();
let requestLogBytes = 0;
/** True after hydrateRequestLogsFromDisk ran once in this process. */
let requestLogsHydratedFromDisk = false;
/** One insertion's place in the ledger, kept apart from the payload because one frozen object may be inserted twice. */
interface InsertionPosition {
  /** Where the row ends in the ledger as if it had never been trimmed: the cumulative cut plus its offset in the live file. Unset until it lands; an unset one is not judged by a cutover. */
  end?: number;
}
/** The published ledger the ring was last reconciled with; a different one means a cutover happened since. */
let reconciledPublication: LedgerPublication | undefined;
const cumulativeCutBytes = (publication: LedgerPublication | undefined): number => publication?.trimmedPrefixBytes ?? 0;

function retainedRequestLogBytes(entry: RequestLogEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

/** The ring's one accounting for a row leaving it, whichever way it leaves. */
function forgetRequestLogEntry(entry: RequestLogEntry): number {
  const bytes = requestLogEntryBytes.get(entry) ?? retainedRequestLogBytes(entry);
  requestLogEntryBytes.delete(entry);
  requestLogBytes = Math.max(0, requestLogBytes - bytes);
  return bytes;
}

function removeOldestRequestLogEntry(): number {
  const entry = requestLogRing.shift();
  return entry ? forgetRequestLogEntry(entry) : 0;
}

/** Drop the entries whose rows the ledger moved to the archive: landed ones ending at or before the cumulative cut. */
function dropArchivedRequestLogEntries(cutBytes: number): void {
  requestLogRing.filterInPlace((entry, position) => {
    if (position.end !== undefined && position.end <= cutBytes) {
      forgetRequestLogEntry(entry);
      return false;
    }
    return true;
  });
}

function retainRequestLogEntry(entry: RequestLogEntry): InsertionPosition {
  const bytes = retainedRequestLogBytes(entry);
  const position: InsertionPosition = {};
  requestLogRing.push(entry, position);
  requestLogEntryBytes.set(entry, bytes);
  requestLogBytes += bytes;
  while (requestLogRing.length > MAX_LOG_SIZE) removeOldestRequestLogEntry();
  enforceAppOwnedMemoryBudgetIfNeeded();
  return position;
}

export function requestLogRetainedStoreSnapshot(): RetainedStoreSnapshot {
  return {
    count: requestLogRing.length,
    bytes: requestLogBytes,
    evictableBytes: requestLogBytes,
    pinnedBytes: 0,
    oldestAt: requestLogRing.oldest()?.timestamp ?? null,
  };
}

export function evictOldestRequestLogForBudget(): number {
  return removeOldestRequestLogEntry();
}

function asTerminalStatus(value: string | undefined): ResponsesTerminalStatus | undefined {
  if (value === "completed" || value === "failed" || value === "incomplete") return value;
  return undefined;
}

function asCloseReason(value: string | undefined): RequestLogEntry["closeReason"] | undefined {
  switch (value) {
    case "terminal":
    case "client_cancel":
    case "non_stream":
    case "body_stall":
    case "body_overflow":
      return value;
    default:
      return undefined;
  }
}

/** Caller-requested model, effort and service-tier descriptors, copied the same way into every row shape. */
function requestDescriptorLogFields(source: RequestLogContext | RequestLogEntry | PersistedUsageEntry) {
  return {
    ...(source.requestedModel ? { requestedModel: source.requestedModel } : {}),
    ...(source.claudeRequestShape ? { claudeRequestShape: source.claudeRequestShape } : {}),
    ...(source.requestedAlias ? { requestedAlias: source.requestedAlias } : {}),
    ...(source.requestedEffort ? { requestedEffort: source.requestedEffort } : {}),
    ...(source.effectiveEffort ? { effectiveEffort: source.effectiveEffort } : {}),
    ...(source.reasoningWireField ? { reasoningWireField: source.reasoningWireField } : {}),
    ...(source.reasoningWireValue !== undefined ? { reasoningWireValue: source.reasoningWireValue } : {}),
    ...(source.callerServiceTier ? { callerServiceTier: source.callerServiceTier } : {}),
    ...(source.requestedServiceTier ? { requestedServiceTier: source.requestedServiceTier } : {}),
    ...(source.requestedSpeedLabel ? { requestedSpeedLabel: source.requestedSpeedLabel } : {}),
    ...(source.configuredServiceTier ? { configuredServiceTier: source.configuredServiceTier } : {}),
    ...(source.configuredSpeedLabel ? { configuredSpeedLabel: source.configuredSpeedLabel } : {}),
    ...(source.modelSupportsServiceTier !== undefined ? { modelSupportsServiceTier: source.modelSupportsServiceTier } : {}),
    ...(source.responseServiceTier ? { responseServiceTier: source.responseServiceTier } : {}),
  };
}

/** Project a persisted usage.jsonl row back into the in-memory /api/logs shape. */
// Named options, so the function stays a safe `Array.map` callback (map passes its index second).
export function requestLogEntryFromPersistedUsage(
  entry: PersistedUsageEntry,
  { projectDiagnostics = upstreamDiagnosticLogFields }: { projectDiagnostics?: typeof upstreamDiagnosticLogFields } = {},
): RequestLogEntry {
  const terminalStatus = asTerminalStatus(entry.terminalStatus);
  const closeReason = asCloseReason(entry.closeReason);
  const routeDecision = normalizeRouteDecisionTraceForLog(entry.routeDecision);
  const jevDecision = normalizePersistedJevDecision(entry.jevDecision);
  const claudeCompatibility = normalizeClaudeCompatibilityUsageLog(entry.claudeCompatibility);
  const spend = normalizeRequestSpend(entry.spend);
  const protocolTrace = parseProtocolTraceV1(entry.protocolTrace);
  // projectErrorDetail bounds the tier fields (top-level and per attempt) itself, so this stays safe
  // for a row that did not come through the disk reader; attempts are copied before it edits them.
  const attempts = Array.isArray(entry.attempts) ? entry.attempts.map(({ accountTag, ...attempt }) => ({ ...attempt,
    ...(isAnthropicAccountTag(accountTag) ? { accountTag } : {}) })) : entry.attempts;
  return projectErrorDetail({
    requestId: entry.requestId,
    ...(isLogicalRequestId(entry.logicalRequestId) ? { logicalRequestId: entry.logicalRequestId } : {}),
    timestamp: entry.timestamp,
    model: entry.model,
    provider: entry.provider,
    ...(Object.hasOwn(entry, "client") ? { client: normalizeRecordedClient(entry.client) ?? "unknown" } : {}),
    ...(entry.firstOutputMs !== undefined ? { firstOutputMs: entry.firstOutputMs } : {}),
    ...(typeof entry.bodyReadMs === "number" && Number.isSafeInteger(entry.bodyReadMs) && entry.bodyReadMs >= 0 ? { bodyReadMs: entry.bodyReadMs } : {}),
    ...(typeof entry.bodyBytes === "number" && Number.isSafeInteger(entry.bodyBytes) && entry.bodyBytes >= 0 ? { bodyBytes: entry.bodyBytes } : {}),
    ...(entry.genStartMs !== undefined ? { genStartMs: entry.genStartMs } : {}),
    ...(entry.lastOutputMs !== undefined ? { lastOutputMs: entry.lastOutputMs } : {}),
    ...(isKnownUsageSurface(entry.surface) ? { surface: entry.surface } : {}),
    ...(entry.apiKeyId ? { apiKeyId: entry.apiKeyId } : {}),
    ...(isKnownAdmissionKind(entry.admissionKind) ? { admissionKind: entry.admissionKind } : {}),
    ...(isKnownInboundProtocol(entry.inboundProtocol) ? { inboundProtocol: entry.inboundProtocol } : {}),
    ...(entry.localTerminalReason ? { localTerminalReason: sanitizeLogMetadataString(entry.localTerminalReason) } : {}),
    ...projectDiagnostics(entry), ...requestAttributionLogFields(entry),
    ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
    ...(isCodexUsageAccountLogLabel(entry.accountLogLabel)
      ? { accountLogLabel: entry.accountLogLabel }
      : {}),
    ...(isAnthropicAccountTag(entry.accountTag) ? { accountTag: entry.accountTag } : {}),
    ...(entry.requestedModel ? { requestedModel: entry.requestedModel } : {}),
    ...(entry.requestedAlias ? { requestedAlias: entry.requestedAlias } : {}),
    ...(entry.shadowCallRewrittenFrom
      ? { shadowCallRewrittenFrom: entry.shadowCallRewrittenFrom }
      : {}),
    ...requestDescriptorLogFields(entry),
    ...(entry.tierOutcome ? { tierOutcome: entry.tierOutcome } : {}),
    ...modelIdentityLogFields(entry),
    status: entry.status,
    durationMs: entry.durationMs,
    // Closed code, condition, failure detail and quota reset; legacy upstream text is read once and dropped.
    ...errorDetailFor(entry),
    ...(terminalStatus ? { terminalStatus } : {}),
    ...(closeReason ? { closeReason } : {}),
    usageStatus: entry.usageStatus,
    ...(entry.usage ? { usage: entry.usage } : {}),
    ...(entry.totalTokens !== undefined ? { totalTokens: entry.totalTokens } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    ...(entry.attemptNormalizationDropped === true
      ? { attemptNormalizationDropped: true } : {}),
    ...(spend ? { spend } : {}),
    ...(isKnownCacheTelemetryProvenance(entry.cacheProvenance)
      ? { cacheProvenance: entry.cacheProvenance }
      : {}),
    ...persistedAffinityFields(entry),
    ...(isKnownTransportPhase(entry.transportPhase) ? { transportPhase: entry.transportPhase } : {}),
    ...(isKnownTerminalSource(entry.terminalSource) ? { terminalSource: entry.terminalSource } : {}),
    ...(routeDecision ? { routeDecision } : {}),
    ...(jevDecision ? { jevDecision } : {}),
    ...(claudeCompatibility ? { claudeCompatibility } : {}),
    ...(entry.conversationStateScrub === "account-change"
      ? { conversationStateScrub: "account-change" }
      : {}),
    ...normalizeRequestFailureAttribution(entry),
    ...(protocolTrace ? { protocolTrace } : {}),
  });
}

/**
 * Affinity survived only in memory before this: `addFinalRequestLog` set it on the row and the
 * field-by-field disk projection never named it, so the move that discarded a warm prefix was
 * gone at the next restart — the same whitelist trap #4592 hit one layer up.
 */
function persistedAffinityFields(
  entry: Pick<RequestLogEntry, "affinity" | "affinityReason" | "affinityUnusableReason">,
): Pick<PersistedUsageEntry, "affinity" | "affinityReason" | "affinityUnusableReason"> {
  if (!isKnownAffinityMove(entry.affinity)) return {};
  return {
    affinity: entry.affinity,
    ...(isKnownAffinityReason(entry.affinityReason) ? { affinityReason: entry.affinityReason } : {}),
    ...(entry.affinityReason === "unusable" && entry.affinityUnusableReason
      ? { affinityUnusableReason: entry.affinityUnusableReason } : {}),
  };
}

/**
 * Hydration guard: persisted traces are re-normalized before they enter the
 * in-memory ring buffer so a hand-edited or corrupt row cannot poison the DTO.
 * A row that fails validation is dropped, never forwarded unvalidated.
 */
function normalizeRouteDecisionTraceForLog(
  entry: RouteDecisionTraceV1 | undefined,
): RouteDecisionTraceV1 | null {
  return entry ? normalizeRouteDecisionTrace(entry) : null;
}

/**
 * Seed the in-memory Logs ring buffer from usage.jsonl so GUI /api/logs survives
 * `ocx stop` / `ocx start` (process restart). Idempotent per process; no-ops when
 * the buffer already has live entries. Read failures are non-fatal (same as /api/usage).
 */
export function hydrateRequestLogsFromDisk(
  reader: () => PersistedUsageEntry[] = () => readRecentUsageEntries(MAX_LOG_SIZE),
): number {
  return seedRequestLogs(() => reader().map(entry => ({ entry })));
}

/** Seed the ring from rows read with their ledger offsets, so a later cutover can tell which of them it archived. */
export function hydrateLocatedRequestLogs(rows: readonly LocatedUsageEntry[]): number {
  // A bound writer's ring holds only entries with byte positions; an earlier seeding without them (a plain start on this home in this process) is replaced.
  requestLogRing.clear();
  requestLogBytes = 0;
  requestLogsHydratedFromDisk = false;
  return seedRequestLogs(() => rows);
}

function seedRequestLogs(read: () => readonly { readonly entry: PersistedUsageEntry; readonly endOffset?: number }[]): number {
  if (requestLogsHydratedFromDisk) return 0;
  if (requestLogRing.length > 0) {
    requestLogsHydratedFromDisk = true;
    return 0;
  }
  try {
    reconciledPublication = currentLedgerPublication(getConfigDir);
    const cutBytes = cumulativeCutBytes(reconciledPublication);
    const persisted = read();
    requestLogsHydratedFromDisk = true;
    if (persisted.length === 0) return 0;
    const slice = persisted.length > MAX_LOG_SIZE
      ? persisted.slice(persisted.length - MAX_LOG_SIZE)
      : persisted;
    const projectDiagnostics = upstreamDiagnosticLogProjection();
    for (const { entry, endOffset } of slice) {
      const hydrated = requestLogEntryFromPersistedUsage(entry, { projectDiagnostics });
      const position = retainRequestLogEntry(hydrated);
      if (endOffset !== undefined) position.end = cutBytes + endOffset;
    }
    return slice.length;
  } catch (err) {
    requestLogsHydratedFromDisk = true;
    console.warn(
      `[request-log] failed to hydrate from usage.jsonl: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
}

export function addRequestLog(entry: RequestLogEntry) {
  // Rows keep proxy-owned error facts only; upstream error text and tokens stop here (both the
  // retained ring row and the usage.jsonl projection below read the projected entry).
  const attemptNormalizationDropped = entry.attemptNormalizationDropped === true, client = normalizeRecordedClient(entry.client) ?? "unknown";
  const clientDescriptor = Object.getOwnPropertyDescriptor(entry, "client");
  if (!Object.isFrozen(entry) || !clientDescriptor?.enumerable || !("value" in clientDescriptor) || clientDescriptor.value !== client || Object.values(Object.getOwnPropertyDescriptors(entry)).some(descriptor => !("value" in descriptor))) {
    entry = { ...entry, ...errorDetailFor(entry), client, ...(attemptNormalizationDropped ? { attemptNormalizationDropped: true } : {}) };
  }
  entry = projectErrorDetail(entry);
  if (attemptNormalizationDropped && entry.attemptNormalizationDropped !== true) entry = { ...entry, attemptNormalizationDropped: true };
  // Sanitize ONCE, at the ingress, for both destinations: `addRequestLog` is exported and callable
  // directly, and a raw marker in the ring (a newline can forge a record boundary in a viewer)
  // would reach /api/logs while `usage.jsonl` looked clean.
  const shadowCallRewrittenFrom = sanitizeLogMetadataString(entry.shadowCallRewrittenFrom);
  const identity = modelIdentityLogFields(entry), servedModel = identity.servedModel;
  const claudeCompatibility = normalizeClaudeCompatibilityUsageLog(entry.claudeCompatibility);
  const jevDecision = normalizePersistedJevDecision(entry.jevDecision);
  const attempts = normalizedAttempts(entry.attempts);
  const attemptsDropped = Array.isArray(entry.attempts) && attempts.length < entry.attempts.length;
  const retained: RequestLogEntry = shadowCallRewrittenFrom === entry.shadowCallRewrittenFrom
    && servedModel === entry.servedModel && identity.resolvedModel === entry.resolvedModel
    && entry.claudeCompatibility === undefined
    && entry.jevDecision === undefined
    && !attemptsDropped
    ? entry
    : { ...entry, ...(entry.attemptNormalizationDropped === true || attemptsDropped ? { attemptNormalizationDropped: true } : {}),
      ...(shadowCallRewrittenFrom ? { shadowCallRewrittenFrom } : {}) };
  if (!shadowCallRewrittenFrom && retained !== entry) delete retained.shadowCallRewrittenFrom;
  if (retained !== entry) { if (!servedModel) delete retained.servedModel; if (!identity.resolvedModel) delete retained.resolvedModel; }
  if (claudeCompatibility) retained.claudeCompatibility = claudeCompatibility;
  else if (retained !== entry) delete retained.claudeCompatibility;
  if (jevDecision) retained.jevDecision = jevDecision;
  else if (retained !== entry) delete retained.jevDecision;
  entry = retained;
  const position = retainRequestLogEntry(entry);
  for (const observer of requestLogObserversForTests) {
    try { observer(entry); } catch { /* test observation must never fail request logging */ }
  }
  try {
    // Failure diagnostics survive the 200-entry ring buffer by riding the persisted
    // usage entry (devlog/_plan/260716_claudecode_hardening/030). Success rows stay
    // in their existing shape; the >=400 gate deliberately includes 499 client-cancels.
    const failureDiagnostics = entry.status >= 400 || (entry.terminalStatus && entry.terminalStatus !== "completed")
      ? {
        ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
        ...(entry.terminalStatus ? { terminalStatus: entry.terminalStatus } : {}),
        ...(entry.closeReason ? { closeReason: entry.closeReason } : {}),
        ...(entry.upstreamCondition ? { upstreamCondition: entry.upstreamCondition } : {}), ...(entry.failureDetail ? { failureDetail: entry.failureDetail } : {}),
        ...(entry.rateLimitResetAt !== undefined ? { rateLimitResetAt: entry.rateLimitResetAt } : {}),
      }
      : {};
    appendUsageEntry({
      requestId: entry.requestId,
      ...(isLogicalRequestId(entry.logicalRequestId) ? { logicalRequestId: entry.logicalRequestId } : {}),
      timestamp: entry.timestamp,
      provider: entry.provider,
      model: entry.model,
      client: entry.client ?? "unknown",
      ...(isKnownUsageSurface(entry.surface) ? { surface: entry.surface } : {}),
      // This function REBUILDS the persisted row field by field rather than
      // spreading it, so a field missing here reaches /api/logs and never
      // reaches usage.jsonl — which is where the per-key rollup reads from.
      ...(entry.apiKeyId ? { apiKeyId: entry.apiKeyId } : {}),
      ...(isKnownAdmissionKind(entry.admissionKind) ? { admissionKind: entry.admissionKind } : {}),
      ...(isKnownInboundProtocol(entry.inboundProtocol) ? { inboundProtocol: entry.inboundProtocol } : {}),
      ...(entry.localTerminalReason ? { localTerminalReason: sanitizeLogMetadataString(entry.localTerminalReason) } : {}),
      ...upstreamDiagnosticLogFields(entry), ...requestAttributionLogFields(entry),
      ...(isCodexUsageAccountLogLabel(entry.accountLogLabel)
        ? { accountLogLabel: entry.accountLogLabel }
        : {}),
      ...(isAnthropicAccountTag(entry.accountTag) ? { accountTag: entry.accountTag } : {}),
      ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
      ...(entry.resolvedModel ? { resolvedModel: entry.resolvedModel } : {}),
      ...(entry.servedModel ? { servedModel: entry.servedModel } : {}),
      ...(entry.wireModel ? { wireModel: entry.wireModel } : {}),
      ...(entry.shadowCallRewrittenFrom
        ? { shadowCallRewrittenFrom: entry.shadowCallRewrittenFrom }
        : {}),
      ...requestDescriptorLogFields(entry),
      ...(entry.tierOutcome ? { tierOutcome: entry.tierOutcome } : {}),
      status: entry.status,
      durationMs: entry.durationMs,
      ...(entry.firstOutputMs !== undefined ? { firstOutputMs: entry.firstOutputMs } : {}),
      ...(entry.genStartMs !== undefined ? { genStartMs: entry.genStartMs } : {}),
      ...(entry.lastOutputMs !== undefined ? { lastOutputMs: entry.lastOutputMs } : {}),
      ...(entry.bodyReadMs !== undefined ? { bodyReadMs: entry.bodyReadMs } : {}),
      ...(entry.bodyBytes !== undefined ? { bodyBytes: entry.bodyBytes } : {}),
      usageStatus: entry.usageStatus,
      ...(entry.usage ? { usage: entry.usage } : {}),
      ...(entry.totalTokens !== undefined ? { totalTokens: entry.totalTokens } : {}),
      ...(entry.attempts !== undefined ? { attempts: entry.attempts } : {}),
    ...(entry.attemptNormalizationDropped === true
      ? { attemptNormalizationDropped: true } : {}),
      ...(entry.spend ? { spend: entry.spend } : {}),
      ...(isKnownCacheTelemetryProvenance(entry.cacheProvenance)
        ? { cacheProvenance: entry.cacheProvenance }
        : {}),
      ...persistedAffinityFields(entry),
      ...(isKnownTransportPhase(entry.transportPhase) ? { transportPhase: entry.transportPhase } : {}),
      ...(isKnownTerminalSource(entry.terminalSource) ? { terminalSource: entry.terminalSource } : {}),
      ...failureDiagnostics,
      // Rebuilt explicitly, like every other field here: this function does not spread the
      // entry, so a pair omitted at this line would reach /api/logs and never reach
      // usage.jsonl, which is the surface the derived failure projection reads.
      ...normalizeRequestFailureAttribution(entry),
      ...(entry.routeDecision ? { routeDecision: entry.routeDecision } : {}),
      ...(entry.jevDecision ? { jevDecision: entry.jevDecision } : {}),
      ...(entry.claudeCompatibility ? { claudeCompatibility: entry.claudeCompatibility } : {}),
      ...(entry.protocolTrace ? { protocolTrace: entry.protocolTrace } : {}),
      ...(entry.conversationStateScrub === "account-change"
        ? { conversationStateScrub: "account-change" }
        : {}),
    }, landed => { position.end = cumulativeCutBytes(currentLedgerPublication(getConfigDir)) + landed.endOffset; });
  } catch {
    /* request logging must never fail a user request */
  }
}

/** Test-only finalized-row observation without polling the management projection. */
export function observeRequestLogsForTests(observer: (entry: RequestLogEntry) => void): () => void {
  requestLogObserversForTests.add(observer);
  return () => { requestLogObserversForTests.delete(observer); };
}

export function nextRequestLogId(_timestamp = Date.now()): string {
  return `ocx-${randomBytes(16).toString("hex")}`;
}

/**
 * One-shot TTFT recorder (WP4). Records the first non-empty model output moment
 * relative to the request start, and — when a combo attempt is in flight —
 * relative to that attempt's start as well. Later calls are no-ops, so both the
 * bridge callback and the deferred SSE tap may fire without double-recording.
 */
export function recordRequestBodyRead(logCtx: RequestLogContext, wireBytes: number, now = Date.now()): void {
  logCtx.bodyReadAt ??= now;
  logCtx.bodyBytes ??= wireBytes;
}

export function recordFirstOutput(
  logCtx: RequestLogContext,
  requestStartedAt: number,
  now = Date.now(),
): void {
  if (!Number.isFinite(requestStartedAt) || !Number.isFinite(now)) return;
  const requestElapsed = Math.max(0, now - requestStartedAt);
  if (logCtx.firstOutputMs === undefined) logCtx.firstOutputMs = requestElapsed;
  if (logCtx.activeAttempt && logCtx.activeAttempt.firstOutputMs === undefined) {
    const attemptStartedAt = logCtx.activeAttemptStartedAt ?? requestStartedAt;
    logCtx.activeAttempt.firstOutputMs = Math.max(0, now - attemptStartedAt);
  }
}

/** Snapshot target-specific requested effort even for runTurn adapters with no AdapterRequest. */
export function recordAttemptRequestedEffort(logCtx: RequestLogContext): void {
  const attempt = logCtx.activeAttempt;
  if (!attempt) return;
  delete attempt.requestedEffort;
  try {
    if (typeof logCtx.requestedEffort === "string" && logCtx.requestedEffort) {
      attempt.requestedEffort = redactSecretString(logCtx.requestedEffort).slice(0, 64);
    }
  } catch {
    // Request logging is best-effort and must not affect request delivery.
  }
}

/** Copy the adapter's exact outbound reasoning parameter into the durable request log. */
export function recordAdapterReasoning(
  logCtx: RequestLogContext,
  request: Pick<AdapterRequest, "reasoningLog">,
): void {
  delete logCtx.effectiveEffort;
  delete logCtx.reasoningWireField;
  delete logCtx.reasoningWireValue;
  const attempt = logCtx.activeAttempt;
  if (attempt) {
    delete attempt.effectiveEffort;
    delete attempt.reasoningWireField;
    delete attempt.reasoningWireValue;
  }
  recordAttemptRequestedEffort(logCtx);

  // Diagnostics must never make an otherwise valid upstream request fail. Config files
  // written by older versions (or edited by hand) can contain values that violate the
  // current TypeScript shape, so validate the runtime object before redacting strings.
  try {
    const raw: unknown = request.reasoningLog;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const reasoning = raw as Record<string, unknown>;
    if (typeof reasoning.effectiveEffort !== "string" || !reasoning.effectiveEffort
      || (reasoning.wireField !== "reasoning_effort"
        && reasoning.wireField !== "reasoning.enabled"
        && reasoning.wireField !== "reasoning.effort"
        && reasoning.wireField !== "thinking_budget"
        && reasoning.wireField !== "thinking.type")
      || !isValidReasoningWireValue(reasoning.wireField, reasoning.wireValue)) {
      return;
    }

    const effectiveEffort = redactSecretString(reasoning.effectiveEffort).slice(0, 64);
    const wireValue = typeof reasoning.wireValue === "string"
      ? redactSecretString(reasoning.wireValue).slice(0, 64)
      : reasoning.wireValue;
    logCtx.effectiveEffort = effectiveEffort;
    logCtx.reasoningWireField = reasoning.wireField;
    logCtx.reasoningWireValue = wireValue;
    if (attempt) {
      attempt.effectiveEffort = effectiveEffort;
      attempt.reasoningWireField = reasoning.wireField;
      attempt.reasoningWireValue = wireValue;
    }
  } catch {
    // Request logging is best-effort and must not affect request delivery.
  }
}

/** Attach the serializing adapter's tier observation to the active durable attempt. */
export function recordAdapterTier(
  logCtx: RequestLogContext,
  request: AdapterRequest,
): void {
  recordAdapterTierMetadata(logCtx, request.tierLog);
}

/** Attach adapter-owned metadata for transports that expose no AdapterRequest (runTurn). */
export function recordAdapterTierMetadata(
  logCtx: RequestLogContext,
  metadata: AdapterTierMetadata | undefined,
): void {
  delete logCtx.tierOutcome;
  delete logCtx.activeTierMetadata;
  const attempt = logCtx.activeAttempt;
  if (attempt) delete attempt.tierOutcome;

  try {
    const outcome = metadata?.outcome;
    if (!metadata || !outcome) return;
    logCtx.tierOutcome = outcome;
    logCtx.activeTierMetadata = metadata;
    if (attempt) attempt.tierOutcome = outcome;
  } catch {
    // Request logging is best-effort and must not affect request delivery.
  }
}

export function requestLogSpeedLabel(serviceTier: string | undefined): string | undefined {
  const normalized = serviceTier?.trim().toLowerCase();
  if (normalized === "priority" || normalized === "fast") return "fast";
  // Ultra Fast is labelled even though nothing in the shipped catalog advertises it: the
  // reporter on #3429 reached it by hand-editing their own catalog, the request completed,
  // and the Logs column stayed empty because this returned undefined. A tier the proxy
  // forwarded but refuses to name is an observability hole, not a feature gate — the flag
  // decides whether the tier survives, not whether we admit to carrying it.
  if (normalized === "ultrafast") return "ultrafast";
  return undefined;
}

export function readConfiguredCodexServiceTier(): string | undefined {
  try {
    if (!existsSync(CODEX_CONFIG_PATH)) return undefined;
    return readRootTomlString(readFileSync(CODEX_CONFIG_PATH, "utf-8"), "service_tier") ?? undefined;
  } catch {
    return undefined;
  }
}

export function catalogModelSupportsServiceTier(modelId: string, serviceTier: string | undefined): boolean | undefined {
  if (!serviceTier) return undefined;
  const requestTier = serviceTier.trim().toLowerCase() === "fast" ? "priority" : serviceTier.trim();
  try {
    const catalogPath = readCodexCatalogPath();
    if (!existsSync(catalogPath)) return undefined;
    const catalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as { models?: unknown };
    const models = Array.isArray(catalog.models) ? catalog.models : [];
    const entry = models.find(model => {
      if (!model || typeof model !== "object") return false;
      return (model as { slug?: unknown; id?: unknown }).slug === modelId
        || (model as { slug?: unknown; id?: unknown }).id === modelId;
    });
    if (!entry || typeof entry !== "object") return undefined;
    const tiers = (entry as { service_tiers?: unknown }).service_tiers;
    return Array.isArray(tiers) && tiers.some(tier => (
      tier && typeof tier === "object" && (tier as { id?: unknown }).id === requestTier
    ));
  } catch {
    return undefined;
  }
}

export function applyResponseLogMetadata(logCtx: RequestLogContext, payload: unknown): void {
  if (!payload || typeof payload !== "object") return;
  const eventType = (payload as { type?: unknown }).type;
  if (logCtx.observedTerminalStatus === undefined) {
    const response = (payload as { response?: unknown }).response;
    const responseStatus = response && typeof response === "object"
      ? (response as { status?: unknown }).status
      : (payload as { status?: unknown }).status;
    if (eventType === "response.completed") {
      logCtx.observedTerminalStatus = "completed";
    } else if (eventType === "response.failed") {
      logCtx.observedTerminalStatus = "failed";
    } else if (eventType === "response.incomplete") {
      logCtx.observedTerminalStatus = "incomplete";
    } else if (responseStatus === "completed" || responseStatus === "failed" || responseStatus === "incomplete") {
      logCtx.observedTerminalStatus = responseStatus;
    }
  }
  const source = "response" in payload && typeof (payload as { response?: unknown }).response === "object"
    ? (payload as { response?: unknown }).response ?? payload
    : payload;
  if (!source || typeof source !== "object") return;
  recordObservedServedModel(logCtx, (source as { model?: unknown }).model);
  const serviceTier = (source as { service_tier?: unknown }).service_tier;
  if (typeof serviceTier === "string" && serviceTier.trim()) {
    const sanitized = boundedServiceTier(serviceTier);
    if (sanitized) logCtx.responseServiceTier = sanitized;
    logCtx.activeTierMetadata?.observeResponseServiceTier(serviceTier);
  } else if (Object.prototype.hasOwnProperty.call(source, "service_tier")) {
    logCtx.activeTierMetadata?.observeResponseServiceTier(serviceTier);
  }
  const usage = usageFromResponsesPayload((source as { usage?: unknown }).usage ?? (payload as { usage?: unknown }).usage);
  if (usage && !logCtx.usageFromBridge) {
    if (!recordKeyWireAttemptUsage(logCtx, usage)) {
      logCtx.usage = usage;
      if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
    }
    // Counts taken off a wire, not reported raw. The zero-default token-detail objects strict
    // clients require are indistinguishable here from a measured zero, so the cache detail these
    // counts carry is recorded as synthesized rather than as an observed miss.
    logCtx.usageWireParsed = true;
  }
}

export function usageFromResponsesPayload(usage: unknown): OcxUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const raw = usage as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_tokens_details?: {
      cached_tokens?: unknown;
      cache_write_tokens?: unknown;
      cache_write_1h_tokens?: unknown;
      cache_write_tokens_details?: { ttl_30m_tokens?: unknown; ttl_12h_tokens?: unknown };
    };
    output_tokens_details?: { reasoning_tokens?: unknown };
    total_tokens?: unknown;
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
    completion_tokens_details?: { reasoning_tokens?: unknown };
  };
  if (typeof raw.input_tokens === "number" && typeof raw.output_tokens === "number") {
    const cacheWriteDetails = raw.input_tokens_details?.cache_write_tokens_details;
    const ttl30m = cacheWriteDetails && typeof cacheWriteDetails === "object" && typeof cacheWriteDetails.ttl_30m_tokens === "number"
      ? cacheWriteDetails.ttl_30m_tokens
      : undefined;
    const ttl12h = cacheWriteDetails && typeof cacheWriteDetails === "object" && typeof cacheWriteDetails.ttl_12h_tokens === "number"
      ? cacheWriteDetails.ttl_12h_tokens
      : undefined;
    const cacheWriteTotal = typeof raw.input_tokens_details?.cache_write_tokens === "number"
      ? raw.input_tokens_details.cache_write_tokens
      : (ttl30m !== undefined || ttl12h !== undefined ? (ttl30m ?? 0) + (ttl12h ?? 0) : undefined);
    return {
      inputTokens: raw.input_tokens,
      outputTokens: raw.output_tokens,
      ...(typeof raw.total_tokens === "number" ? { totalTokens: raw.total_tokens } : {}),
      ...(typeof raw.input_tokens_details?.cached_tokens === "number"
        ? {
            cachedInputTokens: raw.input_tokens_details.cached_tokens,
            cacheReadInputTokens: raw.input_tokens_details.cached_tokens,
          }
        : {}),
      ...(cacheWriteTotal !== undefined
        ? { cacheCreationInputTokens: cacheWriteTotal }
        : {}),
      ...(typeof raw.input_tokens_details?.cache_write_1h_tokens === "number"
        ? { cacheCreation1hInputTokens: raw.input_tokens_details.cache_write_1h_tokens }
        : {}),
      ...(ttl12h !== undefined ? { cacheCreation12hInputTokens: ttl12h } : {}),
      ...(typeof raw.output_tokens_details?.reasoning_tokens === "number"
        ? { reasoningOutputTokens: raw.output_tokens_details.reasoning_tokens }
        : {}),
    };
  }
  if (typeof raw.prompt_tokens === "number" && typeof raw.completion_tokens === "number") {
    return {
      inputTokens: raw.prompt_tokens,
      outputTokens: raw.completion_tokens,
      ...(typeof raw.total_tokens === "number" ? { totalTokens: raw.total_tokens } : {}),
      ...(typeof raw.prompt_tokens_details?.cached_tokens === "number"
        ? {
            cachedInputTokens: raw.prompt_tokens_details.cached_tokens,
            cacheReadInputTokens: raw.prompt_tokens_details.cached_tokens,
          }
        : {}),
      ...(typeof raw.prompt_tokens_details?.cache_write_tokens === "number"
        ? { cacheCreationInputTokens: raw.prompt_tokens_details.cache_write_tokens }
        : {}),
      ...(typeof raw.completion_tokens_details?.reasoning_tokens === "number"
        ? { reasoningOutputTokens: raw.completion_tokens_details.reasoning_tokens }
        : {}),
    };
  }
  return undefined;
}

/**
 * Mark a refusal this proxy synthesized locally. Sets origin to `synthetic` and a
 * distinct local reason so the request log cannot be read as an upstream overload.
 */
// Typed by the two fields it writes rather than by the whole context: the durable-spend tracker
// has to mark a row from a narrow view of it, and widening that view to the full context there
// would pull the entire log shape into a module that touches two of its fields.
export function markLocalRequestLogRefusal(
  logCtx: Pick<RequestLogContext, "localTerminalReason" | "terminalSource">,
  reason: string,
): void {
  logCtx.localTerminalReason = reason;
  logCtx.terminalSource = "synthetic";
}

export function inspectResponseLogJson(logCtx: RequestLogContext, text: string, onOriginCompleted?: () => void): void {
  try {
    const payload: unknown = JSON.parse(text);
    if (onOriginCompleted && confirmedResponsesJson(payload)) onOriginCompleted();
    applyResponseLogMetadata(logCtx, payload);
  } catch {
    logCtx.activeTierMetadata?.markResponseUnparseable();
    /* body may not be JSON; request log metadata is best-effort only */
  }
  captureUpstreamError(logCtx, text);
  if (isUsageDebugEnabled() && logCtx.usageDebugBodyKind === undefined) {
    logCtx.usageDebugBodyKind = "json";
    logCtx.usageDebugBodySample = truncateForDebug(text);
  }
}

export function inspectResponseLogSsePayload(logCtx: RequestLogContext, payload: string | null): void {
  if (!payload || payload.trim() === "[DONE]") return;
  let parsed: unknown | undefined;
  try {
    parsed = JSON.parse(payload);
  } catch {
    /* SSE block payload may not be JSON; metadata inspection is best-effort */
  }
  inspectResponseLogSsePayloadParsed(logCtx, payload, parsed);
}

/** Inspect an SSE payload using the caller's single best-effort JSON parse. */
export function inspectResponseLogSsePayloadParsed(
  logCtx: RequestLogContext,
  payload: string | null,
  parsed: unknown | undefined,
): void {
  if (!payload || payload.trim() === "[DONE]") return;
  const debugEnabled = isUsageDebugEnabled();
  if (parsed !== undefined) recordGenerationEvent(logCtx, (parsed as { type?: unknown } | null)?.type);
  if (parsed !== undefined) applyResponseLogMetadata(logCtx, parsed);
  else logCtx.activeTierMetadata?.markResponseUnparseable();
  captureUpstreamErrorParsed(logCtx, payload, parsed);
  if (!debugEnabled) return;
  const priorSample = logCtx.usageDebugBodyKind === "sse" ? logCtx.usageDebugBodySample : undefined;
  if (priorSample !== undefined && priorSample.length >= USAGE_DEBUG_BODY_SAMPLE_BYTES) return;
  if (typeof parsed === "object" && parsed !== null && "codex_lb_send_receipt" in parsed) {
    const { codex_lb_send_receipt: _receipt, ...sample } = parsed;
    payload = JSON.stringify(sample);
  }
  logCtx.usageDebugBodyKind = "sse";
  logCtx.usageDebugBodySample = truncateForDebug(priorSample === undefined ? payload : `${priorSample}\n${payload}`);
}

/**
 * Capture the upstream error reason into the request log context. Codex/consumer surfaces only
 * see an HTTP-mapped error code (502 → upstream_server_error); the granular reason lives inside
 * a `response.failed` SSE payload's `error.message` (the adapter's redacted upstream message) or
 * a non-streaming JSON error body. We keep the FIRST non-empty reason (the original failure) and
 * run it through redactSecretString so secrets never reach /api/logs. Pure; safe on any text.
 */
function captureUpstreamError(logCtx: RequestLogContext, text: string | null): void {
  if (!text) return;
  let parsed: unknown | undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* retain the raw malformed payload for the bounded fallback below */
  }
  captureUpstreamErrorParsed(logCtx, text, parsed);
}

function captureUpstreamErrorParsed(
  logCtx: RequestLogContext,
  text: string,
  parsed: unknown | undefined,
): void {
  if (parsed !== undefined && parsed !== null) {
    const json = parsed as UpstreamErrorPayload;
    captureUpstreamTerminalDiagnostics(logCtx, json);
    if (logCtx.upstreamError) return;
    const error = upstreamErrorDetailForLog(json);
    if (error) {
      logCtx.upstreamError = error.text;
      if (error.detail) logCtx.failureDetail = error.detail;
    }
    return;
  }
  if (logCtx.upstreamError) return;
  const trimmed = text.trim();
  if (trimmed) {
    logCtx.upstreamError = redactSecretString(trimmed).slice(0, 500);
  }
}

/** One event's bounded error message or, without one, its structured incomplete reason. */
export function upstreamErrorDetailForLog(event: UpstreamErrorPayload): { text: string; detail?: FailureDetail } | undefined {
  const message = upstreamErrorMessageFromPayload(event), reason = event.response?.incomplete_details?.reason;
  const error = message !== undefined ? { text: message } : typeof reason === "string" && reason.trim() ? incompleteReasonDetail(reason.trim()) : undefined;
  if (error) error.text = redactSecretString(error.text).slice(0, 500);
  return error;
}

/** Map a terminal Responses error object to the HTTP status we record in /api/logs. */
export function httpStatusFromTerminalError(error: {
  type?: string;
  code?: string | null;
  message?: string;
} | undefined): number {
  return httpStatusFromClassifiedTerminalError(error);
}

export function httpStatusForTerminalStatus(status: ResponsesTerminalStatus): number {
  return status === "completed" ? 200 : 502;
}

export function httpStatusForRequestLogTerminal(
  status: ResponsesTerminalStatus,
  logCtx?: Pick<RequestLogContext, "terminalHttpStatus" | "terminalIncompleteReason">,
): number {
  if (status === "incomplete" && (logCtx?.terminalHttpStatus === 429 || logCtx?.terminalHttpStatus === 402)) {
    return logCtx.terminalHttpStatus;
  }
  // Structured output limits and filters are valid early finishes; stall, EOF and unknown reasons are not.
  if (status === "incomplete" && logCtx?.terminalHttpStatus === undefined && isOutputLimitOrFilter(logCtx?.terminalIncompleteReason)) {
    return 200;
  }
  if (status === "failed" && logCtx?.terminalHttpStatus !== undefined) {
    return logCtx.terminalHttpStatus;
  }
  return httpStatusForTerminalStatus(status);
}

/**
 * Aggregate one logical request's upstream spend from the rows that recorded it.
 *
 * Attempts are the accounting source, and combo children are attempts of the same context. A
 * terminal status makes a send explainable (a 502 is settled spend, an abandoned attempt is not).
 * The budget's own counter is folded in as `reserved`: a leg that re-sent without opening an
 * attempt row is charged and unobserved, and belongs in `unresolved`, not `settled`.
 */
export function requestSpendRecord(
  logCtx: Pick<RequestLogContext, "executionBudget" | "affinityMoveReasons" | "affinityReason" | "affinity">,
  attempts: readonly PersistedUsageAttempt[] | undefined,
): PersistedRequestSpend | undefined {
  const rows = attempts ?? [];
  const budget = logCtx.executionBudget;
  const reasons = [...new Set(
    (logCtx.affinityMoveReasons ?? (logCtx.affinity !== "unbound" && logCtx.affinityReason ? [logCtx.affinityReason] : []))
      .filter(isKnownAffinityReason),
  )];
  if (rows.length === 0 && !budget && reasons.length === 0) return undefined;
  const sends = rows.reduce((total, attempt) => total + attempt.sendCount, 0);
  const settled = rows.reduce(
    (total, attempt) => attempt.status >= 100 ? total + attempt.sendCount : total,
    0,
  );
  const charged = Math.max(sends, budget?.used ?? 0);
  return {
    sends,
    settled,
    unresolved: Math.max(0, charged - settled),
    ...(budget ? { reserved: budget.used, policyVersion: budget.policyVersion } : {}),
    ...(reasons.length > 0 ? { moveReasons: reasons } : {}),
  };
}

/**
 * Record an affinity decision so both the row's final answer and the sequence survive. A request
 * that moved for `quota_refusal` and then again for `transient` paid for two discarded prefixes,
 * and the single-valued field can only report the second.
 */
export function noteAffinityMove(
  logCtx: RequestLogContext,
  move: CodexAffinityMove,
  reason: CodexAffinityReason,
): void {
  logCtx.affinity = move;
  logCtx.affinityReason = reason;
  delete logCtx.affinityUnusableReason;
  (logCtx.affinityMoveReasons ??= []).push(reason);
}

/**
 * Copy the selection's own affinity decision onto the request log. Both Pool-served kinds carry
 * one: a stored Pool account and the main login rotating as `main-pool` (#4546, #7799). A keyed
 * caller-owned main can also carry one. A move reads as an event with its cause.
 */
export function noteCodexSelectionAffinity(
  logCtx: RequestLogContext,
  authCtx: Pick<CodexAuthContext, "accountId" | "affinityDecision">,
  config?: Pick<OcxConfig, "codexAccounts">,
): void {
  const decision = authCtx.affinityDecision;
  if (!decision) return;
  logCtx.affinity = decision.move;
  logCtx.affinityReason = decision.reason;
  if (decision.unusableReason) logCtx.affinityUnusableReason = decision.unusableReason;
  else delete logCtx.affinityUnusableReason;
  if (decision.seatRefusal) logCtx.seatRefusal = decision.seatRefusal;
  if (decision.returnedFromDetourAccountId && config) {
    logCtx.returnedFromTransientDetourAccount = codexPoolAccountLogLabel(decision.returnedFromDetourAccountId, config);
  }
  const from = decision.poolMove && config ? codexPoolAccountLogLabel(decision.poolMove.fromAccountId, config) : undefined;
  const to = from && config ? codexPoolAccountLogLabel(authCtx.accountId ?? MAIN_CODEX_ACCOUNT_ID, config) : undefined;
  if (from && to && decision.poolMove) logCtx.poolMove = { from, to, cause: decision.poolMove.cause };
}

/**
 * The affinity scope a released binding belonged to: one thread, one model lane. Both halves are
 * the key, since keyed by thread alone a quota refusal on one lane would overwrite a transient
 * streak on another.
 */
export interface AffinityModelLane {
  model: string;
  /** Thread/conversation that owns the binding; omitted when the caller has no thread identity. */
  conversationId?: string;
}

/**
 * Release reasons waiting for the request that can report them (#4546, #4598).
 *
 * Bounded like the routing-side map it mirrors: this is a diagnostic, and an unbounded map keyed
 * by conversation is a leak.
 */
const pendingNoAccountReasons = new Map<string, CodexAffinityReason>();
const MAX_PENDING_NO_ACCOUNT_REASONS = 1024;

function affinityLaneKey(lane: AffinityModelLane): string {
  return `${lane.conversationId ?? ""}\u0000${lane.model}`;
}

export function noteNoAccountAffinityReason(lane: AffinityModelLane, reason: CodexAffinityReason): void {
  if (!isKnownAffinityReason(reason)) return;
  const key = affinityLaneKey(lane);
  if (!pendingNoAccountReasons.has(key) && pendingNoAccountReasons.size >= MAX_PENDING_NO_ACCOUNT_REASONS) {
    const oldest = pendingNoAccountReasons.keys().next();
    if (!oldest.done) pendingNoAccountReasons.delete(oldest.value);
  }
  pendingNoAccountReasons.set(key, reason);
}

/** Read and forget one lane's reason. Other lanes on the same thread keep theirs. */
export function takeNoAccountAffinityReason(lane: AffinityModelLane): CodexAffinityReason | undefined {
  const key = affinityLaneKey(lane);
  const reason = pendingNoAccountReasons.get(key);
  if (reason !== undefined) pendingNoAccountReasons.delete(key);
  return reason;
}

/** Test-only process-state reset for isolated harnesses. */
export function clearNoAccountAffinityReasonsForTests(): void {
  pendingNoAccountReasons.clear();
}

/**
 * Report a selection that produced no account, on the request that failed because of it.
 *
 * A no-account resolve reaches no auth context, so a pool that stays exhausted would leave the
 * failure permanently unexplained. The reason rides THIS request's own record, which persists and
 * hydrates like any other. It is not a synthetic row: `/api/usage` counts one row as one request.
 */
export function recordNoAccountAffinityFailure(
  logCtx: RequestLogContext,
  lane: AffinityModelLane,
  reason?: CodexAffinityReason,
): CodexAffinityReason | undefined {
  const resolved = isKnownAffinityReason(reason) ? reason : takeNoAccountAffinityReason(lane);
  if (resolved === undefined) return undefined;
  noteAffinityMove(logCtx, "cleared", resolved);
  logCtx.errorCode ??= "codex_no_account";
  return resolved;
}
// Attempt identity can change in place while a combo parent retains an older context copy.
// These objects own their usage even after a rotation to an unknown key identity.
const keyUsageOwners = new WeakSet<PersistedUsageAttempt>();
const keyWireUsageBaselines = new WeakMap<PersistedUsageAttempt, OcxUsage | undefined>();

function cloneKeyUsage(usage: OcxUsage | undefined): OcxUsage | undefined {
  return usage ? { ...usage } : undefined;
}

/** Replace this physical send's wire snapshot against the pre-send baseline; repeats do not sum. */
export function recordKeyWireAttemptUsage(logCtx: RequestLogContext, usage: OcxUsage | undefined): boolean {
  if (!usage) return false;
  const attempt = logCtx.activeAttempt;
  if (!attempt || !keyUsageOwners.has(attempt) || !keyWireUsageBaselines.has(attempt)) return false;
  const baseline = keyWireUsageBaselines.get(attempt);
  const current = { ...usage };
  attempt.usage = baseline
    ? aggregateAttemptUsage([
      { ...attempt, usage: baseline, usageStatus: baseline.estimated ? "estimated" : "reported" },
      { ...attempt, usage: current, usageStatus: current.estimated ? "estimated" : "reported" },
    ]).usage
    : current;
  logCtx.usage = attempt.usage;
  return true;
}

/** An outer projection can describe a different terminal than the physical attempt. */
export type RequestLogTerminalFacts = Pick<RequestLogContext, "terminalHttpStatus" | "terminalIncompleteReason" | "terminalErrorCode" | "causeHint" | "upstreamErrorCode" | "upstreamErrorType" | "errorCode" | "failureDetail">;
export type FinalRequestLogMeta = Pick<RequestLogEntry, "terminalStatus" | "closeReason"> & { terminalFacts?: RequestLogTerminalFacts };
const finalRequestLogInterceptors = new WeakMap<RequestLogContext, (status: number, meta?: FinalRequestLogMeta) => void>();

/** Route inner final-log requests to an outer owner (native ingress) instead of writing them. */
export function interceptFinalRequestLog(logCtx: RequestLogContext, onRequest: (status: number, meta?: FinalRequestLogMeta) => void): void {
  finalRequestLogInterceptors.set(logCtx, onRequest);
}

/** The outer owner's write: request-level status from the outer outcome, the physical attempt's from the inner one. */
export function commitInterceptedFinalRequestLog(
  requestId: string, start: number, logCtx: RequestLogContext, status: number, meta: FinalRequestLogMeta | undefined,
  attemptStatus: number, addLog: (entry: RequestLogEntry) => void = addRequestLog,
): void {
  writeFinalRequestLog(requestId, start, logCtx, status, meta, addLog, attemptStatus);
}

const finalLogged = new WeakMap<object, Set<string>>();
/** Whether a final row was already written for this request ID on this context; another ID sharing it is not suppressed. */
export function hasFinalRequestLog(logCtx: object, requestId: string): boolean {
  return finalLogged.get(logCtx)?.has(requestId) === true;
}

export function addFinalRequestLog(
  requestId: string,
  start: number,
  logCtx: RequestLogContext,
  status: number,
  meta?: FinalRequestLogMeta,
  addLog: (entry: RequestLogEntry) => void = addRequestLog,
  attemptStatus?: number,
): void {
  const intercept = finalRequestLogInterceptors.get(logCtx);
  if (intercept) { intercept(attemptStatus ?? status, meta); return; }
  writeFinalRequestLog(requestId, start, logCtx, status, meta, addLog, attemptStatus);
}

function writeFinalRequestLog(
  requestId: string,
  start: number,
  logCtx: RequestLogContext,
  status: number,
  meta?: FinalRequestLogMeta,
  addLog: (entry: RequestLogEntry) => void = addRequestLog,
  attemptStatus?: number,
): void {
  let written = finalLogged.get(logCtx);
  if (!written) { written = new Set(); finalLogged.set(logCtx, written); }
  written.add(requestId);
  // A genuine terminal already read from the origin wins a simultaneous shutdown abort.
  const { shutdown, splitAttempt } = restartCutOf(logCtx, meta);
  if (splitAttempt) attemptStatus ??= status; // The attempt keeps the provider's outcome; the request ends in the refusal.
  // Precedence when both happened: a caller that left after the cut never saw an answer, so the request-level
  // outcome stays the caller's own 499 and client_cancel; a cut the caller was still connected for is a 503.
  // Either way the row records the cut itself (error code, cause, synthetic terminal).
  const callerLeft = status === 499 && meta?.closeReason === "client_cancel";
  if (shutdown) {
    if (!callerLeft) {
      status = 503;
      meta = undefined; // No caller cancellation or genuine terminal was observed.
    }
    logCtx.errorCode = "server_shutdown";
    logCtx.causeHint = "transport-ambiguous"; // Shutdown does not prove the origin never processed it.
    logCtx.terminalSource = "synthetic";
    if (logCtx.activeAttempt && !splitAttempt) logCtx.activeAttempt.streamAborted = true;
  }
  // Mid-stream web-search aborts used to emit response.failed and land as 502/upstream_server_error.
  // Prefer the client-close classification whenever the captured reason says so.
  // A coordinated (attemptStatus) write carries an authoritative outer outcome; skip the heuristic.
  const reserved = meta?.terminalFacts, terminalFacts = reserved ?? logCtx;
  const effectiveStatus = attemptStatus === undefined && !shutdown && status >= 500 && (reserved
    ? reserved.errorCode === "client_closed_request" : logCtx.upstreamError && isClientClosedMessage(logCtx.upstreamError))
    ? 499
    : !reserved && status === 502 && meta?.terminalStatus === "failed" && logCtx.terminalSource === "synthetic" && logCtx.bareContextOverflow
      ? 400 : status;
  // The reserved event owns its code and cause; a later physical terminal owns only its attempt.
  const { causeHint } = terminalFacts;
  // Locally assigned codes name proxy refusals that status and upstream text cannot reconstruct.
  const errorCode = terminalFacts.upstreamErrorCode === REASONING_LOOP_ERROR_CODE && effectiveStatus >= 400
    ? REASONING_LOOP_ERROR_CODE : logCtx.errorCode ?? (reserved ? reserved.errorCode : requestLogErrorCode(
      effectiveStatus, logCtx.upstreamError, logCtx.terminalErrorCode,
      causeHint === "transport-ambiguous" && logCtx.terminalSource === "synthetic",
    ));
  // A response.failed whose classified status is 499 is still a client cancel, not an upstream
  // terminal failure — keep /api/logs closeReason aligned with that.
  const closeReason = effectiveStatus === 499
    ? "client_cancel"
    : meta?.closeReason;
  // Capture key-rotation attempt usage before finishRequestAttempt synthesizes a local estimate
  // fallback onto activeAttempt.usage for usage-less failures.
  const preFinishKeyAttemptUsage = logCtx.activeAttempt && keyUsageOwners.has(logCtx.activeAttempt)
    ? logCtx.activeAttempt.usage
    : undefined;
  if (logCtx.activeAttempt) {
    finishRequestAttempt(
      logCtx.activeAttempt,
      attemptStatus ?? effectiveStatus,
      Date.now() - (logCtx.activeAttemptStartedAt ?? start),
      // A key-rotation attempt owns its usage: the request-level total may be a stale parent copy.
      keyUsageOwners.has(logCtx.activeAttempt) ? preFinishKeyAttemptUsage : logCtx.usage,
    );
    // The final row and its active physical attempt describe the same terminal. Preserve the
    // semantic code on both so detailed attempt telemetry cannot regress to a generic status code.
    const attemptErrorCode = attemptStatus === undefined ? errorCode : attemptStatus < 400 ? undefined
      : logCtx.errorCode ?? requestLogErrorCode(attemptStatus, logCtx.upstreamError, logCtx.terminalErrorCode, false);
    if (attemptErrorCode) logCtx.activeAttempt.errorCode = attemptErrorCode;
    else delete logCtx.activeAttempt.errorCode;
  }
  // Derived and stamped in a sibling module, before the attempt snapshot below. Every input is
  // a closed value; the open error strings are deliberately not among them.
  const unsent = unsentRefusal(effectiveStatus, logCtx);
  const attribution = attributeFinalRequest({
    status: effectiveStatus,
    ...(meta?.terminalStatus ? { terminalStatus: meta.terminalStatus } : {}),
    ...(closeReason ? { closeReason } : {}),
    ...(logCtx.transportPhase ? { transportPhase: logCtx.transportPhase } : {}),
    ...(logCtx.terminalSource ? { terminalSource: logCtx.terminalSource } : {}),
    outputObserved: logCtx.firstOutputMs !== undefined,
    ...(causeHint ? { causeHint } : {}),
    ...(errorCode === "server_shutdown" ? { serverRestart: true } : {}),
    locallyAnswered: logCtx.localTerminalReason !== undefined && !(unsent && causeHint === "transport-unsent")
      && !(logCtx.localTerminalReason.startsWith("hybrid_") && logCtx.localTerminalReason !== "hybrid_read_fault"),
    // A coordinated write derives the request pair from a copy and re-derives the attempt's own.
    ...(logCtx.activeAttempt ? { attempt: attemptStatus === undefined ? logCtx.activeAttempt : { ...logCtx.activeAttempt } } : {}),
  });
  if (attemptStatus !== undefined && logCtx.activeAttempt) attributePhysicalAttempt(logCtx.activeAttempt);
  // The one seam every request passes exactly once, whatever transport served it and however
  // it ended. Never settle on finishRequestAttempt's synthetic estimate fallback or an earlier
  // same-key retry's attempt usage: usage-less sends must resolve as markLost.
  const hasTerminalTokenCount = (usage: OcxUsage | undefined): boolean =>
    usage !== undefined && (typeof usage.inputTokens === "number" || typeof usage.outputTokens === "number");
  const terminalSpendUsage = hasTerminalTokenCount(logCtx.usage)
    ? logCtx.usage
    : hasTerminalTokenCount(preFinishKeyAttemptUsage)
      ? preFinishKeyAttemptUsage
      : undefined;
  logCtx.spendTracker?.settle(terminalSpendUsage);
  const existing = finalizedUsage(
    logCtx.providerAdapter ?? logCtx.provider,
    logCtx.usage,
    logCtx.usageLogInputTokens,
    contextWindowForModel(logCtx.providerAdapter ?? logCtx.provider, logCtx.model),
    logCtx.localTerminalReason !== undefined,
  );
  const ordinaryCutoff = effectiveStatus >= 200 && effectiveStatus < 300 && terminalFacts.terminalHttpStatus === undefined
    && logCtx.terminalSource !== "synthetic" && !isPausedTurn(logCtx) && isOutputLimitOrFilter(terminalFacts.terminalIncompleteReason);
  const terminalFailed = meta?.terminalStatus === "failed" || (meta?.terminalStatus === "incomplete" && !ordinaryCutoff);
  const requestFailed = effectiveStatus !== 499 && (effectiveStatus >= 400 || terminalFailed);
  if (requestFailed || logCtx.attempts?.some(attempt => attempt.status >= 400 && attempt.status !== 499)) {
    resolvePendingUpstreamRequestIds(logCtx, requestFailed);
  }
  const diagnostics = reserved ? { ...reserved,
    upstreamRequestId: logCtx.upstreamRequestId, oauthLoginProvider: logCtx.oauthLoginProvider } : logCtx;
  const attempts = logCtx.attempts?.map(attempt => ({
    ...attempt,
    recoveryKinds: [...attempt.recoveryKinds],
    ...(attempt.recoveryWithheld?.length ? { recoveryWithheld: [...attempt.recoveryWithheld] } : {}),
    ...(attempt.usage ? { usage: { ...attempt.usage } } : {}),
    ...(attempt.tierOutcome ? { tierOutcome: { ...attempt.tierOutcome } } : {}),
    // Detached, like every mutable field beside it: the live summary keeps counting if the
    // stream is still draining, and a shared reference would let a finalized row change after
    // it was written.
    ...(attempt.deliverySummary ? { deliverySummary: { ...attempt.deliverySummary } } : {}),
  }));
  const caller = logCtx.workload
    ?? (logCtx.client && logCtx.client !== "unknown" ? logCtx.client : undefined)
    ?? logCtx.apiKeyId
    ?? logCtx.client;
  warnUpstreamFailures({
    requestId, finalStatus: effectiveStatus, provider: logCtx.provider, model: logCtx.model,
    caller, unsent,
    route: logCtx.route ?? logCtx.metricsProtocol ?? logCtx.inboundProtocol,
    terminal: terminalFailed ? "failure" : meta?.terminalStatus === "incomplete" ? "cutoff" : undefined,
    preservedSuccessfulAttempt: attemptStatus !== undefined && attemptStatus >= 200 && attemptStatus < 300 ? logCtx.activeAttempt : undefined,
    attempts: logCtx.attempts, diagnostics, localRefusals: logCtx.attempts?.map(attemptLocalRefusalOf),
    attemptErrorType: index => { const attempt = logCtx.attempts?.[index]; return attempt && attemptProviderErrorTypeOf(attempt); },
    attemptUpstreamRequestId: index => { const attempt = logCtx.attempts?.[index]; return attempt && attemptUpstreamRequestIdOf(attempt); },
    ...(attribution.failureCause ? { failureCause: attribution.failureCause } : {}),
    localTerminalReason: logCtx.localTerminalReason,
    errorCode,
  });
  const isCombo = logCtx.comboId !== undefined && (attempts?.length ?? 0) > 0;
  // A key or account rotation splits the attempt and clears `logCtx.usage`, so a multi-attempt
  // request totals from its attempts, combo or not. One attempt keeps the request-level usage
  // (and its input estimate); a locally answered row sent nothing and keeps its own.
  const aggregate = isCombo || ((attempts?.length ?? 0) > 1 && logCtx.localTerminalReason === undefined)
    ? aggregateAttemptUsage(attempts ?? [])
    : null;
  const loggedUsage = aggregate?.usage ?? existing.usage;
  const usageStatus = aggregate?.status ?? existing.status;
  const totalTokens = aggregate?.totalTokens ?? existing.totalTokens;
  const spend = requestSpendRecord(logCtx, attempts);
  const durationMs = Date.now() - start;
  const metricsProtocol = logCtx.metricsProtocol ?? logCtx.inboundProtocol;
  logCtx.requestMetricsRecorder?.recordFinalRequest({
    ...(metricsProtocol ? { protocol: metricsProtocol } : {}),
    status: effectiveStatus,
    durationMs,
    ...(logCtx.firstOutputMs !== undefined ? { firstOutputMs: logCtx.firstOutputMs } : {}),
    ...(meta?.terminalStatus ? { terminalStatus: meta.terminalStatus } : {}),
    ...(closeReason ? { closeReason } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    ...(spend ? { spendSends: spend.sends } : {}),
    ...(attribution.failureCause ? { failureCause: attribution.failureCause } : {}),
  });
  const cacheProvenance = classifyCacheTelemetryProvenance(loggedUsage, {
    wireParsed: logCtx.usageWireParsed === true,
  });
  const logicalRequestId = logCtx.logicalRequestId ?? logCtx.executionBudget?.logicalRequestId;
  const normalizedCacheValue = loggedUsage?.cacheReadInputTokens ?? loggedUsage?.cachedInputTokens;
  cacheDiagnosticHooks()?.finalize({
    requestId,
    ...(isLogicalRequestId(logicalRequestId) ? { logicalRequestId } : {}),
    protocol: logCtx.inboundProtocol ?? "responses",
    provider: logCtx.provider,
    model: logCtx.model,
    ...(isCodexUsageAccountLogLabel(logCtx.accountLogLabel) ? { accountLogLabel: logCtx.accountLogLabel } : {}),
    ...(logCtx.affinity ? { affinityMove: logCtx.affinity } : {}),
    ...(logCtx.affinityReason ? { affinityReason: logCtx.affinityReason } : {}),
    // loggedUsage carries the upstream cache counter by reference all the way from the
    // adapter extraction for the native Responses route, so an undefined read here is a
    // genuinely absent counter rather than a defaulted one.
    ...(normalizedCacheValue !== undefined ? { rawCacheCounterValue: normalizedCacheValue } : {}),
    ...(normalizedCacheValue !== undefined ? { normalizedCacheValue } : {}),
    cacheProvenance,
    ...(logCtx.cacheDiagnosticDraft ? { draft: logCtx.cacheDiagnosticDraft } : {}),
  });
  // Sanitize at the logging layer, not only at the one call site that populates this today.
  // The value originates in an upstream-supplied model id, so an unsanitized newline would
  // let a single field forge a record boundary in any line-oriented log viewer. Doing it here
  // means a future caller cannot reintroduce the hole by forgetting to sanitize first, and
  // the in-memory /api/logs row matches what usage.jsonl already stores.
  const shadowCallRewrittenFrom = sanitizeLogMetadataString(logCtx.shadowCallRewrittenFrom);
  const claudeCompatibility = normalizeClaudeCompatibilityUsageLog(logCtx.claudeCompatibility);
  const jevDecision = normalizePersistedJevDecision(logCtx.jevDecision);
  // Keyed by the live attempt objects, not the detached copies above.
  const protocolTrace = protocolTraceForRequest(logCtx, logCtx.attempts);
  // Projected before any writer (an injected one too): the row keeps only proxy-owned error facts.
  addLog(projectErrorDetail({
    requestId,
    ...(isLogicalRequestId(logicalRequestId) ? { logicalRequestId } : {}),
    timestamp: start,
    model: isCombo ? logCtx.requestedModel! : logCtx.model,
    provider: isCombo ? "combo" : logCtx.provider,
    client: normalizeRecordedClient(logCtx.client) ?? "unknown",
    ...(logCtx.surface ? { surface: logCtx.surface } : {}),
    ...(logCtx.apiKeyId ? { apiKeyId: logCtx.apiKeyId } : {}),
    ...(logCtx.admissionKind ? { admissionKind: logCtx.admissionKind } : {}),
    ...requestAttributionLogFields(logCtx), ...(logCtx.inboundProtocol ? { inboundProtocol: logCtx.inboundProtocol } : {}),
    ...(logCtx.localTerminalReason
      ? { localTerminalReason: sanitizeLogMetadataString(logCtx.localTerminalReason) }
      : {}),
    ...(isCodexUsageAccountLogLabel(logCtx.accountLogLabel)
      ? { accountLogLabel: logCtx.accountLogLabel }
      : {}),
    ...anthropicAccountTagField(isCombo ? undefined : logCtx.provider),
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId } : {}),
    ...(shadowCallRewrittenFrom ? { shadowCallRewrittenFrom } : {}),
    ...requestDescriptorLogFields(logCtx),
    ...((attempts?.at(-1)?.tierOutcome ?? logCtx.tierOutcome)
      ? { tierOutcome: attempts?.at(-1)?.tierOutcome ?? { ...logCtx.tierOutcome! } }
      : {}),
    ...modelIdentityLogFields(logCtx),
    status: effectiveStatus,
    durationMs,
    ...(logCtx.firstOutputMs !== undefined ? { firstOutputMs: logCtx.firstOutputMs } : {}),
    ...generationWindowFields(logCtx, start),
    ...(logCtx.bodyReadAt !== undefined && logCtx.bodyBytes !== undefined
      ? { bodyReadMs: Math.max(0, logCtx.bodyReadAt - start), bodyBytes: logCtx.bodyBytes } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(meta?.terminalStatus ? { terminalStatus: meta.terminalStatus } : {}),
    ...(closeReason ? { closeReason } : {}),
    ...(!unsent && logCtx.upstreamError && !upstreamErrorIsLocal(logCtx) ? { upstreamError: logCtx.upstreamError } : {}), ...(terminalFacts.failureDetail ? { failureDetail: terminalFacts.failureDetail } : {}),
    ...(!unsent && logCtx.upstreamCondition ? { upstreamCondition: logCtx.upstreamCondition } : {}),
    ...(unsent ? {} : upstreamDiagnosticLogFields(diagnostics)),
    usageStatus,
    ...(loggedUsage ? { usage: loggedUsage } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    ...(spend ? { spend } : {}),
    // "unknown" is recorded rather than omitted whenever usage exists: a row that reported tokens
    // with no cache detail at all is a different fact from a row with no usage, and the summary
    // has to refuse both as a hit-rate denominator.
    ...(loggedUsage || cacheProvenance !== "unknown" ? { cacheProvenance } : {}),
    ...(logCtx.affinity ? { affinity: logCtx.affinity } : {}),
    ...(logCtx.affinityReason ? { affinityReason: logCtx.affinityReason } : {}),
    ...(logCtx.affinityUnusableReason ? { affinityUnusableReason: logCtx.affinityUnusableReason } : {}),
    ...(logCtx.seatRefusal ? { seatRefusal: logCtx.seatRefusal } : {}),
    ...(logCtx.conversationStateScrub === "account-change"
      ? { conversationStateScrub: "account-change" }
      : {}),
    ...(logCtx.transportPhase ? { transportPhase: logCtx.transportPhase } : {}),
    ...(logCtx.terminalSource ? { terminalSource: logCtx.terminalSource } : {}),
    ...(logCtx.routeDecision ? { routeDecision: logCtx.routeDecision } : {}),
    ...(jevDecision ? { jevDecision } : {}),
    ...(claudeCompatibility ? { claudeCompatibility } : {}),
    ...(protocolTrace ? { protocolTrace } : {}),
    ...attribution,
  }, reserved));
  // A retry's failed sends were also billed prompts but could never hit the cache: the rate reads the
  // attempt that answered, not the sum.
  const answering = (attempts?.length ?? 0) > 1 || isCombo ? logCtx.attempts?.filter(attempt => attempt.status < 400 && attempt.usage).at(-1) : undefined;
  // A combo request is judged as the leg that answered it: that leg's provider, account and usage
  // are what the provider cached against. Left as an unjudged "combo" line, every Claude Code slot
  // on a failover combo (166 requests in one 18-minute sample, 94.2% read from cache against 98.5%
  // on the direct route) was outside every cache alert.
  const comboAnswer = isCombo ? answering : undefined;
  const succeeded = effectiveStatus < 400 && meta?.terminalStatus !== "failed" && meta?.terminalStatus !== "incomplete";
  const prefixOwner = answering ?? (logCtx.activeAttempt && logCtx.activeAttempt.status >= 200 && logCtx.activeAttempt.status < 300 ? logCtx.activeAttempt : undefined);
  // A synthetic terminal can report an explicit delivery veto, never a positive comparison.
  const terminalForPrefix = meta?.terminalStatus === "completed" && meta.closeReason !== "client_cancel"
    && (logCtx.terminalSource !== "synthetic" || logCtx.outboundPrefixDelivery?.rejected === true);
  const outboundPrefix = succeeded && terminalForPrefix && logCtx.localTerminalReason === undefined && prefixOwner
    ? settleOutboundPrefix(prefixOwner, logCtx.outboundPrefixDelivery, logCtx.inboundPrefix, requestId) : undefined;
  for (const attempt of logCtx.attempts ?? []) discardOutboundPrefix(attempt);
  if (logCtx.activeAttempt) discardOutboundPrefix(logCtx.activeAttempt);
  if (logCtx.metricsProtocol !== "agy_rpc") logPromptCacheOutcome({
    provider: isCombo ? comboAnswer?.provider ?? "combo" : logCtx.provider,
    requestedModel: logCtx.requestedModel ?? logCtx.model,
    // The Antigravity pass-through keeps the RPC method as its ledger model, so the cache line
    // names the serving model from the response when it does, and the per-model cache floor applies.
    servedModel: logCtx.cacheHistoryModel ?? comboAnswer?.model ?? logCtx.model,
    nativeCacheWire: providerReportsNativeCache(comboAnswer?.provider ?? logCtx.provider, comboAnswer?.adapter ?? logCtx.providerAdapter, logCtx.nativeCacheProvider, logCtx.sentProvider),
    usage: answering?.usage ?? loggedUsage,
    // The answering attempt's own status: an earlier failed attempt reported nothing, and the
    // aggregate would call the turn that answered unmeasured.
    usageStatus: answering?.usageStatus ?? usageStatus,
    wireParsed: logCtx.usageWireParsed === true,
    succeeded,
    locallyAnswered: logCtx.localTerminalReason !== undefined,
    comboParent: isCombo && !comboAnswer,
    ...(comboAnswer ? { accountLogLabel: comboAnswer.accountLogLabel ?? comboAnswer.provider } : {}),
    startedAt: start,
    finishedAt: start + durationMs,
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId } : {}),
  }, logCtx, outboundPrefix, requestId);
  // Formatted from the finalized snapshot, so the ring shows exactly what the ledger holds.
  for (const attempt of attempts ?? []) debugAttemptDeliverySummary(requestId, attempt);
  if (isUsageDebugEnabled()) {
    appendUsageDebug({
      ts: Date.now(),
      requestId,
      provider: logCtx.provider,
      model: logCtx.model,
      upstreamContentType: logCtx.usageDebugContentType ?? null,
      upstreamStatus: effectiveStatus,
      bodyKind: logCtx.usageDebugBodyKind ?? "none",
      bodySample: logCtx.usageDebugBodySample ?? "",
      extractedUsage: loggedUsage ?? null,
    });
  }
}

export function beginRequestAttempt(
  ordinal: number,
  provider: string,
  model: string,
  adapter: string,
): PersistedUsageAttempt {
  return {
    ordinal,
    provider,
    model,
    adapter,
    status: 0,
    durationMs: 0,
    sendCount: 0,
    recoveryKinds: [],
    usageStatus: "unreported",
  };
}

/** Preserve metered JSON failures before key recovery consumes/cancels their body. */
export async function recordKeyAttemptFailure(logCtx: RequestLogContext, response: Response, signal?: AbortSignal): Promise<void> {
  const attempt = logCtx.activeAttempt;
  if (!attempt || !KEY_ACCOUNT_LOG_LABEL_RE.test(attempt.accountLogLabel ?? "")) return;
  attempt.status = response.status;
  const cancelOriginal = (): void => { try { void response.body?.cancel().catch(() => {}); } catch { /* closed */ } };
  signal?.addEventListener("abort", cancelOriginal, { once: true });
  try {
    if (signal?.aborted) { cancelOriginal(); return; }
    const body = await readBoundedResponseBody(response.clone(), { signal, totalTimeoutMs: 1000, inactivityTimeoutMs: 1000 });
    if (body.truncated || body.oversized) return;
    const value = JSON.parse(body.text);
    const usage = usageFromResponsesPayload(value?.usage ?? value?.response?.usage);
    if (usage) recordKeyWireAttemptUsage(logCtx, usage);
  } catch { /* Absent/malformed usage remains unknown; recovery still owns the response. */ }
  finally { signal?.removeEventListener("abort", cancelOriginal); }
}

/** Add raw per-response usage before a bridge combines multiple rounds for the client. */
export function recordKeyAttemptUsage(logCtx: RequestLogContext, usage: OcxUsage | undefined): void {
  const attempt = logCtx.activeAttempt;
  if (!attempt || !usage) return;
  attempt.usage = attempt.usage
    ? aggregateAttemptUsage([{ ...attempt, usageStatus: attempt.usage.estimated ? "estimated" : "reported" },
      { ...attempt, usage, usageStatus: usage.estimated ? "estimated" : "reported" }]).usage
    : { ...usage };
  logCtx.usage = attempt.usage;
}

/** A stable active object lets combo/stream callbacks keep pointing at the final attempt.
 * Earlier key segments are immutable, flat snapshots inserted before that active object. */
export function createDeferredPoolSendRecorder(
  isPool: () => boolean,
  noteRoute: (recovery?: AttemptRecoveryKind) => void,
  notePool: (recovery?: AttemptRecoveryKind) => void,
  sendHandler: (next?: () => void) => (body?: BodyInit | null) => void,
) {
  let pending: { recovery?: AttemptRecoveryKind } | undefined;
  return {
    noteAttemptSend: (recovery?: AttemptRecoveryKind) => { if (isPool()) pending = { recovery }; else noteRoute(recovery); },
    recordPhysicalSend: (next?: () => void) => sendHandler(() => {
      next?.();
      if (pending) { notePool(pending.recovery); pending = undefined; }
    }),
  };
}

export function noteProviderAttemptSend(
  logCtx: RequestLogContext,
  providerName: string,
  provider: OcxProviderConfig,
  inputTokenEstimate: number | undefined,
  recovery?: AttemptRecoveryKind,
  resolved?: { model?: string; adapter?: string; wireModel?: string },
): void {
  const attempt = logCtx.activeAttempt;
  const previous = attempt?.accountLogLabel;
  notePromptCacheSendProvider(logCtx, providerName, provider, [resolved?.model, resolved?.wireModel, logCtx.resolvedModel, logCtx.model]);
  stampApiKeyAccountLabel(logCtx, providerName, provider);
  const next = logCtx.accountLogLabel;
  if (attempt && usesApiKeyAccount(provider)) keyUsageOwners.add(attempt);
  if (attempt && attempt.sendCount > 0 && (attemptAccountChanged(previous, next, attempt.provider, logCtx.provider)
    || (resolved?.model !== undefined && attempt.model !== resolved.model)
    || (resolved?.adapter !== undefined && attempt.adapter !== resolved.adapter)
    || (resolved?.wireModel !== undefined && attempt.wireModel !== resolved.wireModel))) {
    // An input estimate is not evidence that a failed send used that many tokens.
    delete attempt.inputTokenEstimate;
    // An account-scoped recovery kind names the status the sealed account answered.
    finishRequestAttempt(attempt, attempt.status >= 100 ? attempt.status
      : recovery === "key-401" || recovery === "oauth-401" ? 401 : recovery === "oauth-account-403" ? 403
        : recovery === "oauth-account-402" ? 402 : recovery?.includes("429") ? 429 : 502,
    Date.now() - (logCtx.activeAttemptStartedAt ?? Date.now()), attempt.usage);
    // This attempt is being sealed because a NAMED recovery rejected it, so the recovery kind
    // is direct evidence here rather than an inference from history. Without this the sealed
    // attempt would reach the ledger with no attribution at all: the finalization seam below
    // only ever sees the last attempt of the request.
    attributeSealedAttempt(attempt, recovery);
    const completed = { ...attempt, recoveryKinds: [...attempt.recoveryKinds],
      ...(attempt.usage ? { usage: { ...attempt.usage } } : {}),
      ...(attempt.deliverySummary ? { deliverySummary: { ...attempt.deliverySummary } } : {}),
      ...(attempt.tierOutcome ? { tierOutcome: { ...attempt.tierOutcome } } : {}) };
    transferAttemptUpstreamState(attempt, completed);
    transferOutboundPrefix(attempt, completed);
    const attempts = logCtx.attempts ??= [attempt];
    const index = attempts.indexOf(attempt);
    if (index >= 0) attempts.splice(index, 0, completed);
    else attempts.push(completed, attempt);
    const fresh = beginRequestAttempt(completed.ordinal + 1, providerName, completed.model, completed.adapter);
    // Effort/tier metadata describes the request and is captured before the physical send.
    for (const key of ["requestedEffort", "effectiveEffort", "reasoningWireField", "reasoningWireValue", "tierOutcome"] as const) {
      if (completed[key] !== undefined) Object.assign(fresh, { [key]: completed[key] });
    }
    for (const key of Object.keys(attempt)) delete (attempt as unknown as Record<string, unknown>)[key];
    Object.assign(attempt, fresh);
    delete logCtx.usage;
    logCtx.activeAttemptStartedAt = Date.now();
  }
  if (attempt) {
    if (resolved?.model !== undefined) attempt.model = resolved.model;
    if (resolved?.adapter !== undefined) attempt.adapter = resolved.adapter;
    if (resolved?.wireModel !== undefined) attempt.wireModel = resolved.wireModel;
    sealRequestAttemptIdentity(attempt, logCtx.provider, attempt.adapter, next);
    recordAttemptCredentialSource(attempt, providerName, provider, attempt.adapter);
  }
  clearUpstreamRequestState(logCtx, attempt);
  noteAttemptSend(attempt, inputTokenEstimate, recovery);
  if (attempt && keyUsageOwners.has(attempt)) {
    keyWireUsageBaselines.set(attempt, cloneKeyUsage(attempt.usage));
  }
}

/** Capture only the resolved upstream route; inbound auth and today's config cannot label old usage. */
export function recordAttemptCredentialSource(
  attempt: PersistedUsageAttempt | undefined,
  providerName: string,
  provider: Pick<OcxProviderConfig, "authMode" | "baseUrl" | "adapter">,
  adapterName: string = provider.adapter,
): void {
  if (!attempt) return;
  // Rebinding an attempt to an unrecognized route must not retain its previous attribution.
  delete attempt.credentialSource;
  if (providerName !== "xai"
    || !["openai-chat", "openai-responses"].includes(adapterName)) return;
  try {
    const url = new URL(provider.baseUrl ?? "");
    if (url.protocol !== "https:" || url.port || url.username || url.password
      || url.search || url.hash || !["/v1", "/v1/"].includes(url.pathname)) return;
    if (provider.authMode === "oauth" && url.hostname === "cli-chat-proxy.grok.com") {
      attempt.credentialSource = "grok-oauth";
    } else if ((provider.authMode === "key" || provider.authMode === undefined)
      && url.hostname === "api.x.ai") {
      attempt.credentialSource = "xai-api-key";
    }
  } catch {
    // Invalid/custom destinations have no known subscription provenance.
  }
}

export function getRequestLogEntries(): RequestLogEntry[] {
  // Once per cutover: rows the archive now holds leave the ring, rows the live file still holds stay with their fields.
  const publication = currentLedgerPublication(getConfigDir);
  if (publication !== reconciledPublication) {
    reconciledPublication = publication;
    dropArchivedRequestLogEntries(cumulativeCutBytes(publication));
  }
  return requestLogRing.toArray();
}

/** Test-only process-state reset for isolated integration harnesses. */
export function clearRequestLogsForTests(): void {
  requestLogRing.clear();
  requestLogBytes = 0;
  requestLogsHydratedFromDisk = false;
  requestLogObserversForTests.clear();
}
