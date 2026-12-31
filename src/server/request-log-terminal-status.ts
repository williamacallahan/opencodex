import {
  CYBER_POLICY_ERROR_CODE,
  cyberPolicyTerminalError,
  httpStatusFromTerminalError,
  isRateLimitOrQuotaFailureMessage,
  isThroughputLimitText,
  recognizedUpstreamError,
} from "../lib/errors";
import { isDefiniteContextOverflow } from "../lib/context-overflow-verdict";
import { serverErrorReason } from "../lib/upstream-condition";
import { redactSecretString } from "../lib/redact";
import { STRUCTURED_QUOTA_CODES } from "../bridge/errors";
import { outboundCredentials, type OutboundCredentialRegistry } from "../lib/outbound-credential-registry";
import { configuredCredentials, type ConfiguredCredentials } from "./configured-credentials";
import { codexWsWrapperStatus } from "./responses/codex-ws-wire";
import { REQUEST_FAILURE_CAUSES, type RequestFailureCause } from "../usage/telemetry-contract";
import type { CodexLocalRefusalNote } from "../codex/local-refusal";
import { comboAttemptWarningSuffix, comboWsWarningSuffix, recordWithOnly } from "./responses/combo-stream-evidence";
import type { PersistedUsageAttempt } from "../usage/log";
import { isOutputLimitOrFilter } from "../responses/truncated-stop-reason";
import { recordUpstreamFailure } from "../lib/runtime-telemetry-store";

/** First bounded upstream diagnostics shared by request contexts and final rows. */
export interface UpstreamErrorDiagnostics {
  upstreamErrorCode?: string;
  upstreamErrorType?: string;
  upstreamRequestId?: string;
  /** Provider id of the OAuth login-required refusal that ended the request, for a failure line whose provider label is unreadable. */
  oauthLoginProvider?: string;
}

interface TerminalStatusContext extends UpstreamErrorDiagnostics {
  terminalIncompleteReason?: string;
  terminalHttpStatus?: number;
  bareContextOverflow?: true;
  terminalErrorCode?: typeof CYBER_POLICY_ERROR_CODE;
  causeHint?: RequestFailureCause;
  activeAttempt?: object;
}

/**
 * Response headers searched in order for upstream request correlation.
 * `x-lgw-request-id` comes first so traffic through llm-gateway keeps the edge
 * queue's `request_id` join key before falling back to relayed provider headers.
 */
const UPSTREAM_REQUEST_ID_HEADERS = [
  "x-lgw-request-id",
  "openai-request-id",
  "x-request-id",
  "request-id",
  "x-lgw-trace-id",
] as const;

// Per-attempt upstream request ids and deferred response headers live out-of-band so
// usage rows never store unvetted headers and HTTP 200 responses skip credential disk scans.
const attemptRelayFailures = new WeakMap<object, import("./relay").RelayFailurePoint>();
export function noteAttemptRelayFailure(attempt: object | undefined, point: import("./relay").RelayFailurePoint): void {
  if (attempt) attemptRelayFailures.set(attempt, point);
}
const attemptUpstreamRequestIds = new WeakMap<object, string>();
const pendingUpstreamResponseHeaders = new WeakMap<object, Headers>();

export interface UpstreamErrorPayload {
  type?: unknown;
  code?: unknown;
  message?: unknown;
  /** Codex WebSocket wrapper status (`status_code` is its alias); read only on bare `error` events. */
  status?: unknown;
  status_code?: unknown;
  error?: { type?: unknown; code?: unknown; message?: unknown };
  last_error?: { type?: unknown; code?: unknown; message?: unknown };
  incomplete_details?: { type?: unknown; code?: unknown; message?: unknown; reason?: unknown };
  response?: Pick<UpstreamErrorPayload, "status" | "error" | "last_error" | "incomplete_details">;
}

// Bare error evidence is provisional: only a genuine terminal owns account-health status.
const provisionalStatuses = new WeakMap<TerminalStatusContext, number>();
const genuineTerminals = new WeakSet<TerminalStatusContext>();

const UPSTREAM_DIAGNOSTIC_TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Upstream diagnostics are provider-controlled. The token alphabet alone also admits
 * credential formats (an echoed `sk-...` key fits it), so a value the shared redactor
 * would change is dropped rather than recorded, warned, or projected into log rows.
 */
function isSafeDiagnosticToken(value: unknown): value is string {
  return typeof value === "string" && UPSTREAM_DIAGNOSTIC_TOKEN.test(value) && redactSecretString(value) === value;
}

/**
 * Error classes published by the supported provider APIs (OpenAI/Responses, Anthropic, Gemini).
 * The type is diagnostic only, so the vocabulary is closed: a gateway can echo anything in
 * `error.type`, including a configured credential whose format no redactor recognizes, and a
 * value outside this set is simply not recorded, which is what 2.82.0 did for every type.
 */
const KNOWN_UPSTREAM_ERROR_TYPES: ReadonlySet<string> = new Set([
  "api_error", "authentication_error", "billing_error", "insufficient_quota", "invalid_request_error",
  "not_found_error", "overloaded_error", "permission_error", "rate_limit_error", "request_too_large",
  "requests", "server_error", "timeout_error", "tokens", "usage_limit_reached",
  "INVALID_ARGUMENT", "FAILED_PRECONDITION", "PERMISSION_DENIED", "UNAUTHENTICATED", "NOT_FOUND",
  "RESOURCE_EXHAUSTED", "INTERNAL", "UNAVAILABLE", "DEADLINE_EXCEEDED",
]);

/** Anthropic codes that refuse the account itself; printed because cause alone reads as a rejected credential. */
const ACCOUNT_REFUSAL_CODES: ReadonlySet<string> = new Set(["oauth_not_allowed_for_organization", "oauth_org_not_allowed"]);

/** Bare top-level error codes worth keeping: the rate-limit and overload classes recognizedUpstreamError maps, plus server_error. */
const KNOWN_BARE_ERROR_CODES: ReadonlySet<string> = new Set([
  "rate_limit_exceeded", "rate_limit_error", "server_is_overloaded", "overloaded_error", "server_error",
  // codex-lb's refusal when every seat is out of included usage: type and code are both this value.
  "usage_limit_reached",
  "combo_quota_cooldown", "combo_unavailable",
]);

function noteBoundedDiagnostic(
  logCtx: TerminalStatusContext,
  field: "upstreamErrorCode" | "upstreamErrorType" | "upstreamRequestId",
  value: unknown,
): void {
  if (logCtx[field] !== undefined) return;
  if (!isSafeDiagnosticToken(value)) return;
  if (field === "upstreamErrorType" && !KNOWN_UPSTREAM_ERROR_TYPES.has(value)) return;
  if (!diagnosticValueAllowed(value)) return;
  logCtx[field] = value;
}

/**
 * A diagnostic must not repeat a configured credential or a credential this process sent upstream
 * (an echo). All three fields fail closed while either source cannot vouch for complete coverage:
 * a closed type vocabulary does not prove a member is not also a credential. Applied at capture,
 * again for every retained value interpolated into a warning, and at projection, because a
 * credential can be configured or sent after the value was captured.
 */
export function diagnosticValueAllowed(
  value: string,
  registry: OutboundCredentialRegistry = outboundCredentials(),
  configured: ConfiguredCredentials = configuredCredentials(),
): boolean {
  if (!registry.complete() || !configured.complete) return false;
  return !registry.matches(value) && !configured.matches(value);
}

function firstSafeUpstreamRequestId(headers: Headers, snapshot?: DiagnosticSources): string | undefined {
  let resolvedSnapshot = snapshot;
  for (const header of UPSTREAM_REQUEST_ID_HEADERS) {
    const candidate = headers.get(header)?.trim();
    if (!candidate || !isSafeDiagnosticToken(candidate)) continue;
    resolvedSnapshot ??= { registry: outboundCredentials(), configured: configuredCredentials() };
    if (diagnosticValueAllowed(candidate, resolvedSnapshot.registry, resolvedSnapshot.configured)) return candidate;
  }
  return undefined;
}

export function noteUpstreamRequestId(
  logCtx: TerminalStatusContext,
  headers: Headers,
  attempt: object | undefined = logCtx.activeAttempt,
): void {
  const safeId = firstSafeUpstreamRequestId(headers);
  if (safeId === undefined) return;
  if (logCtx.upstreamRequestId === undefined) logCtx.upstreamRequestId = safeId;
  if (attempt && !attemptUpstreamRequestIds.has(attempt)) attemptUpstreamRequestIds.set(attempt, safeId);
}

/**
 * Defer upstream response header inspection until the turn actually fails, avoiding
 * credential-registry disk checks on healthy HTTP 200 completions while covering mid-stream SSE errors.
 */
export function notePendingUpstreamResponseHeaders(
  logCtx: TerminalStatusContext,
  headers: Headers | undefined,
  attempt: object | undefined = logCtx.activeAttempt,
): void {
  if (!headers) {
    clearUpstreamRequestState(logCtx, attempt);
    return;
  }
  delete logCtx.upstreamRequestId;
  pendingUpstreamResponseHeaders.set(logCtx, headers);
  if (attempt) {
    attemptUpstreamRequestIds.delete(attempt);
    pendingUpstreamResponseHeaders.set(attempt, headers);
  }
}

/** Move deferred upstream headers and resolved request id when `noteProviderAttemptSend` splits an attempt. */
export function transferAttemptUpstreamState(fromAttempt: object, toAttempt: object): void {
  const headers = pendingUpstreamResponseHeaders.get(fromAttempt);
  if (headers) {
    pendingUpstreamResponseHeaders.set(toAttempt, headers);
    pendingUpstreamResponseHeaders.delete(fromAttempt);
  }
  const requestId = attemptUpstreamRequestIds.get(fromAttempt);
  if (requestId !== undefined) {
    attemptUpstreamRequestIds.set(toAttempt, requestId);
    attemptUpstreamRequestIds.delete(fromAttempt);
  }
}

/** Drop prior response headers and request id on an attempt reused for another physical send. */
export function clearAttemptUpstreamState(attempt: object | undefined): void {
  if (!attempt) return;
  attemptRelayFailures.delete(attempt);
  pendingUpstreamResponseHeaders.delete(attempt);
  attemptUpstreamRequestIds.delete(attempt);
}

/** Drop prior send headers and request ids when a new physical send begins on `logCtx` / optional `attempt`. */
export function clearUpstreamRequestState(
  logCtx: TerminalStatusContext,
  attempt?: object,
): void {
  delete logCtx.upstreamRequestId;
  pendingUpstreamResponseHeaders.delete(logCtx);
  clearAttemptUpstreamState(attempt);
}

/** Sync deferred response headers and `upstreamRequestId` when adopting a child log context. */
export function transferUpstreamResponseContext(
  fromLogCtx: TerminalStatusContext,
  toLogCtx: TerminalStatusContext,
): void {
  const headers = pendingUpstreamResponseHeaders.get(fromLogCtx);
  if (headers) pendingUpstreamResponseHeaders.set(toLogCtx, headers);
  else pendingUpstreamResponseHeaders.delete(toLogCtx);
  if (fromLogCtx.upstreamRequestId !== undefined) toLogCtx.upstreamRequestId = fromLogCtx.upstreamRequestId;
  else delete toLogCtx.upstreamRequestId;
}

export function attemptUpstreamRequestIdOf(attempt: object): string | undefined {
  return attemptUpstreamRequestIds.get(attempt);
}

export function resolvePendingUpstreamRequestIds(
  logCtx: TerminalStatusContext & { attempts?: readonly (object & { status?: number })[] },
  includeLogCtx: boolean,
): void {
  const attempts = logCtx.attempts;
  const hasAttempts = (attempts?.length ?? 0) > 0;
  const lastIndex = attempts ? attempts.length - 1 : -1;
  const needsAttemptResolution = attempts?.some((attempt, index) => {
    if (attemptUpstreamRequestIds.has(attempt)) return false;
    const status = attempt.status ?? 0;
    const failed = status !== 499 && (status >= 400 || (index === lastIndex && includeLogCtx));
    return failed && pendingUpstreamResponseHeaders.has(attempt);
  }) ?? false;
  const needsContextResolution = includeLogCtx && logCtx.upstreamRequestId === undefined && (
    (!hasAttempts && pendingUpstreamResponseHeaders.has(logCtx))
    || (lastIndex >= 0 && (pendingUpstreamResponseHeaders.has(attempts![lastIndex]!) || attemptUpstreamRequestIds.has(attempts![lastIndex]!)))
  );
  if (!needsAttemptResolution && !needsContextResolution) return;
  const snapshot: DiagnosticSources = { registry: outboundCredentials(), configured: configuredCredentials() };
  if (attempts) {
    attempts.forEach((attempt, index) => {
      if (attemptUpstreamRequestIds.has(attempt)) return;
      const status = attempt.status ?? 0;
      const failed = status !== 499 && (status >= 400 || (index === lastIndex && includeLogCtx));
      if (!failed) return;
      const headers = pendingUpstreamResponseHeaders.get(attempt);
      if (!headers) return;
      const safeId = firstSafeUpstreamRequestId(headers, snapshot);
      if (safeId !== undefined) attemptUpstreamRequestIds.set(attempt, safeId);
    });
  }
  if (includeLogCtx && logCtx.upstreamRequestId === undefined) {
    const lastAttempt = lastIndex >= 0 ? attempts![lastIndex] : undefined;
    const fromLastAttempt = lastAttempt ? attemptUpstreamRequestIds.get(lastAttempt) : undefined;
    if (fromLastAttempt !== undefined) {
      logCtx.upstreamRequestId = fromLastAttempt;
    } else if (!hasAttempts) {
      const headers = pendingUpstreamResponseHeaders.get(logCtx);
      if (headers) {
        const safeId = firstSafeUpstreamRequestId(headers, snapshot);
        if (safeId !== undefined) logCtx.upstreamRequestId = safeId;
      }
    }
  }
}

const ATTRIBUTION_LABEL = /^[A-Za-z0-9_.:@+/[\]-]{1,180}$/;

function attributionLabel(value: unknown, snapshot: DiagnosticSources): string {
  return typeof value === "string" && ATTRIBUTION_LABEL.test(value) && redactSecretString(value) === value
    && diagnosticValueAllowed(value, snapshot.registry, snapshot.configured) ? value : "unknown";
}

/** A provider id is a configured name, never a credential, so it prints even when the registry cannot vouch for labels. */
function oauthLoginField(provider: string | undefined): string {
  return provider !== undefined && /^[A-Za-z0-9._-]{1,64}$/.test(provider) ? ` oauth_login_provider=${provider}` : "";
}

interface DiagnosticSources { registry: OutboundCredentialRegistry; configured: ConfiguredCredentials }

type FailedAttemptView = Pick<PersistedUsageAttempt, "ordinal" | "provider" | "model" | "status" | "codexWsStage">
  & { failureCause?: RequestFailureCause | undefined };

const FAILURE_CAUSES: ReadonlySet<string> = new Set(REQUEST_FAILURE_CAUSES);

const selectionReasons = [
  "combo-selection-provider-unavailable", "combo-selection-owner-cooldown", "combo-selection-owner-unavailable",
  "combo-selection-required-tools", "combo-selection-cooldown", "combo-selection-reserve-cooldown",
  "combo-selection-reserve-unavailable", "combo-selection-no-selectable-target",
] as const;
export type ComboSelectionRefusalReason = typeof selectionReasons[number];
type UnsentRefusal = ComboSelectionRefusalReason | "request_body_upload_timeout";

/** Only the local producer can stamp this reason. Never infer non-execution from a status or origin code. */
export function unsentRefusal(status: number, ctx: Pick<import("./request-log").RequestLogContext,
  "terminalSource" | "localTerminalReason" | "attempts" | "activeAttempt" | "sentProvider" | "firstOutputMs">): UnsentRefusal | undefined {
  if (ctx.terminalSource !== "synthetic" || ctx.attempts?.length || ctx.activeAttempt || ctx.sentProvider || ctx.firstOutputMs !== undefined) return;
  if (status === 408 && ctx.localTerminalReason === "request_body_upload_timeout") return ctx.localTerminalReason;
  if (status === 503) return selectionReasons.find(reason => reason === ctx.localTerminalReason);
}

/**
 * One warning per failed attempt, written by the final request log owner so every transport
 * reaches it. A client abort (499) is not an upstream failure. Emits only credential-vetted
 * correlation labels (`request`, `caller`, `route`, optional `upstream_request_id`), closed
 * vocabularies for type and code, and never logs raw URLs, bodies, or auth values.
 */
export function warnUpstreamFailures(input: {
  requestId: string;
  finalStatus: number;
  terminal?: "failure" | "cutoff" | undefined;
  caller?: string | undefined;
  route?: string | undefined;
  provider: string;
  model: string;
  attempts: readonly FailedAttemptView[] | undefined;
  /** A logical failure still warrants a warning even when its physical attempt explicitly succeeded. */
  preservedSuccessfulAttempt?: FailedAttemptView | undefined;
  /** The account-selection refusal that ended each attempt, by the same index, when the hub built the refusal itself. */
  localRefusals?: readonly (CodexLocalRefusalNote | undefined)[] | undefined;
  /** The provider class an attempt's own error body named, by attempt index; read only for a failed attempt. */
  attemptErrorType?: (index: number) => string | undefined;
  /** Vetted upstream request id recorded on each attempt, by attempt index. */
  attemptUpstreamRequestId?: (index: number) => string | undefined;
  diagnostics: UpstreamErrorDiagnostics;
  unsent?: UnsentRefusal | undefined;
  /** The request's attribution, for the synthetic attempt of a request that recorded none. */
  failureCause?: RequestFailureCause | undefined;
  /** The row's final error code: a held quota refusal captures no upstream diagnostics, so only this names it. */
  errorCode?: string | undefined;
  /** Closed local refusal/fault reason for synthetic attempt=0 failures. */
  localTerminalReason?: string | undefined;
}): void {
  const snapshot: DiagnosticSources = { registry: outboundCredentials(), configured: configuredCredentials() };
  const caller = attributionLabel(input.caller, snapshot);
  const route = attributionLabel(input.route, snapshot);
  const safeUpstreamRequestId = (value: unknown): string | undefined =>
    isSafeDiagnosticToken(value) && diagnosticValueAllowed(value, snapshot.registry, snapshot.configured)
      ? value
      : undefined;
  const hasAttempts = (input.attempts?.length ?? 0) > 0;
  if (!hasAttempts && input.unsent) {
    console.warn(`[opencodex] level=warn local refusal request=${attributionLabel(input.requestId, snapshot)} caller=${caller} route=${route} status=${input.finalStatus} reason=${attributionLabel(input.unsent, snapshot)}`);
    return;
  }
  const attempts: readonly FailedAttemptView[] = hasAttempts
    ? input.attempts!
    : [{ ordinal: 0, provider: input.provider, model: input.model, status: input.finalStatus, failureCause: input.failureCause }];
  const lastIndex = attempts.length - 1;
  attempts.forEach((attempt, index) => {
    if (attempt.status === 499) return;
    const failed = attempt.status >= 400 || (index === lastIndex && input.terminal === "failure");
    // Keep the committed-opener diagnostic when the exchange itself proved an empty incomplete.
    // A normal cutoff with output has no such evidence; neither cutoff is a transport failure.
    const stage = attempt.codexWsStage;
    const wsCommit = index === lastIndex && (failed || (input.terminal === "cutoff" && stage?.terminalEvent === "response.incomplete"))
      ? comboWsWarningSuffix(stage) : "";
    if (!failed && !wsCommit) return;
    // Captured diagnostics describe the terminal, which belongs to the last attempt.
    const {
      upstreamErrorCode: rawCode,
      upstreamErrorType: terminalType,
      upstreamRequestId: terminalUpstreamRequestId,
    } = index === lastIndex ? upstreamDiagnosticLogFields(input.diagnostics) : {};
    // An attempt's own class, when its transport read it, passes the same projection; the terminal's wins.
    const attemptType = terminalType === undefined ? input.attemptErrorType?.(index) : undefined;
    const type = terminalType ?? (attemptType === undefined ? undefined : upstreamDiagnosticLogFields({ upstreamErrorType: attemptType }).upstreamErrorType);
    // Quota codes print too: cause says rate-limit for every 429, and only the code tells an
    // operator that the account is spent rather than briefly throttled.
    const code = rawCode !== undefined && (KNOWN_BARE_ERROR_CODES.has(rawCode) || STRUCTURED_QUOTA_CODES.has(rawCode) || ACCOUNT_REFUSAL_CODES.has(rawCode) || rawCode === "context_length_exceeded")
      ? rawCode : index === lastIndex && (input.errorCode === "account_quota_retry" || input.errorCode === "account_refusal_retry") ? input.errorCode : undefined;
    // Request history retains the first diagnostic, which can precede a different terminal error.
    const firstCode = !code && attempt.status >= 500 && attempt.status < 600 ? serverErrorReason(rawCode) : undefined;
    const upstreamRequestId = safeUpstreamRequestId(input.attemptUpstreamRequestId?.(index))
      ?? (!hasAttempts && index === lastIndex ? terminalUpstreamRequestId : undefined);
    const refusal = input.localRefusals?.[index];
    const relayFailure = attemptRelayFailures.get(attempt);
    const validCause = FAILURE_CAUSES.has(attempt.failureCause as string) ? attempt.failureCause : undefined;
    if (failed && attempt !== input.preservedSuccessfulAttempt) {
      recordUpstreamFailure(refusal?.provider ?? attempt.provider, attempt.status >= 100 ? attempt.status : undefined, validCause);
    }
    const syntheticLocal = !hasAttempts && !refusal && input.localTerminalReason && isSafeDiagnosticToken(input.localTerminalReason)
      ? input.localTerminalReason : undefined;
    console.warn(`[opencodex] level=warn upstream failure request=${attributionLabel(input.requestId, snapshot)} caller=${caller} route=${route} attempt=${attempt.ordinal} provider=${attributionLabel(refusal?.provider ?? attempt.provider, snapshot)} model=${attributionLabel(attempt.model, snapshot)} status=${attempt.status >= 100 ? attempt.status : "unknown"} type=${type ?? "unknown"} code=${code ?? "unknown"} cause=${validCause ?? "unknown"}${refusal ? ` local=${refusal.code}` : syntheticLocal ? ` local=${syntheticLocal}` : ""} final=${input.finalStatus}${firstCode ? ` first_upstream_code=${firstCode}` : ""}${upstreamRequestId ? ` upstream_request_id=${upstreamRequestId}` : ""}${comboAttemptWarningSuffix(attempt)}${index === lastIndex ? oauthLoginField(input.diagnostics.oauthLoginProvider) : ""}${wsCommit}${relayFailure ? ` relay_failure=${relayFailure}` : ""}${index === lastIndex ? " terminal=true" : ""}`);
  });
}

export function captureUpstreamTerminalDiagnostics(logCtx: TerminalStatusContext, json: UpstreamErrorPayload): void {
  const incomplete = json.type === "response.incomplete" ? json.response
    : json.type === undefined && json.status === "incomplete" ? json : undefined;
  const details = incomplete?.incomplete_details;
  if (logCtx.terminalIncompleteReason === undefined && typeof details?.reason === "string" && details.reason.trim()) {
    // A provider may describe the cutoff in response.error.message. Only that display-only shape
    // is harmless: a typed/coded error, an unknown field, or a contradictory status is not.
    const error = incomplete?.error;
    const displayOnly = error == null || (recordWithOnly(error, ["message"]) && typeof error.message === "string");
    if (!isOutputLimitOrFilter(details.reason) || ((json === incomplete || json.error == null) && json.last_error == null && displayOnly
      && incomplete?.last_error == null && details.type == null && details.code == null
      && (incomplete?.status === undefined || incomplete.status === "incomplete"))) logCtx.terminalIncompleteReason = details.reason.trim();
  }
  captureTerminalHttpStatus(logCtx, json);
  noteStructuredQuotaTerminal(logCtx, json);
  captureUpstreamErrorClass(logCtx, json);
}

/** The bounded error type and code of an upstream error body, for the request row and the failure line. */
export function captureUpstreamErrorClass(logCtx: TerminalStatusContext, json: UpstreamErrorPayload): void {
  noteBoundedDiagnostic(logCtx, "upstreamErrorCode",
    json.error?.code ?? json.last_error?.code ?? json.response?.error?.code
      // A bare top-level code (new in 2.83.0) has no envelope contract, so only a known class is kept.
      ?? (typeof json.code === "string" && KNOWN_BARE_ERROR_CODES.has(json.code) ? json.code : undefined));
  noteBoundedDiagnostic(logCtx, "upstreamErrorType",
    json.error?.type ?? json.last_error?.type ?? json.response?.error?.type);
}

const isStructuredQuotaClass = (value: unknown): boolean => typeof value === "string"
  && STRUCTURED_QUOTA_CODES.has(value.trim().toLowerCase().replaceAll("-", "_"));

// A hint read from a bare `error` frame is provisional, like that frame's status above.
const provisionalQuotaHints = new WeakSet<TerminalStatusContext>();

/**
 * A failing terminal frame whose structured type or code is a closed quota class (codex-lb's
 * spent pool streams `error.type: "usage_limit_reached"` with no code after an HTTP 200) keeps
 * its synthetic 502, and the status table reads a 502 as `upstream-fault`. The refusal is the
 * one a 429 body with the same class already records as `rate-limit`, so the hint says that.
 * The class set is closed, so this reads no open upstream text. A genuine terminal replaces the
 * hint a bare `error` frame set, exactly as captureTerminalHttpStatus replaces that frame's status.
 */
function noteStructuredQuotaTerminal(logCtx: TerminalStatusContext, json: UpstreamErrorPayload): void {
  const type = json.type;
  const genuine = type === "response.failed" || type === "response.completed" || type === "response.incomplete";
  if (!genuine && type !== "error") return;
  if (genuine && provisionalQuotaHints.delete(logCtx) && logCtx.causeHint === "rate-limit") delete logCtx.causeHint;
  if (logCtx.causeHint !== undefined || type === "response.completed") return;
  // captureTerminalHttpStatus ran first, so a genuine terminal is already recorded here.
  if (type === "error" && genuineTerminals.has(logCtx)) return;
  if ([json.error, json.last_error, json.response?.error]
    .some(error => isStructuredQuotaClass(error?.code) || isStructuredQuotaClass(error?.type))) {
    logCtx.causeHint = "rate-limit";
    if (type === "error") provisionalQuotaHints.add(logCtx);
  }
}

export function upstreamDiagnosticLogFields(logCtx: UpstreamErrorDiagnostics): UpstreamErrorDiagnostics {
  return upstreamDiagnosticLogProjection()(logCtx);
}

/** One fresh credential snapshot per read/publication batch, acquired only for populated diagnostics. */
export function upstreamDiagnosticLogProjection(): (logCtx: UpstreamErrorDiagnostics) => UpstreamErrorDiagnostics {
  let sources: { registry: OutboundCredentialRegistry; configured: ConfiguredCredentials } | undefined;
  return logCtx => {
    const allowed = (field: keyof UpstreamErrorDiagnostics): string | undefined => {
      const value = logCtx[field];
      if (!isSafeDiagnosticToken(value)) return undefined;
      if (field === "upstreamErrorType" && !KNOWN_UPSTREAM_ERROR_TYPES.has(value)) return undefined;
      sources ??= { registry: outboundCredentials(), configured: configuredCredentials() };
      return diagnosticValueAllowed(value, sources.registry, sources.configured) ? value : undefined;
    };
    const code = allowed("upstreamErrorCode");
    const type = allowed("upstreamErrorType");
    const requestId = allowed("upstreamRequestId");
    return {
      ...(code ? { upstreamErrorCode: code } : {}),
      ...(type ? { upstreamErrorType: type } : {}),
      ...(requestId ? { upstreamRequestId: requestId } : {}),
    };
  };
}

/**
 * The server status a Codex WebSocket `error` frame states on its wrapper ({@link codexWsWrapperStatus}),
 * or undefined. Only 5xx is returned. Every 5xx is the same transient class for account health, so
 * this changes what a row says, not where the next turn goes; a wrapper 4xx would move quota and
 * credential routing and is left to its own review (#6740).
 */
export function wrappedServerErrorStatus(json: UpstreamErrorPayload): number | undefined {
  const status = codexWsWrapperStatus(json as Record<string, unknown>);
  return status !== undefined && status >= 500 ? status : undefined;
}

function captureTerminalHttpStatus(
  logCtx: TerminalStatusContext,
  json: UpstreamErrorPayload,
): void {
  const type = json.type;
  const terminal = type === "response.failed" || type === "response.completed" || type === "response.incomplete";
  if (!terminal && type !== "error") return;
  if (terminal) delete logCtx.bareContextOverflow;
  if (terminal && provisionalStatuses.has(logCtx)) {
    const provisional = provisionalStatuses.get(logCtx);
    provisionalStatuses.delete(logCtx);
    if (logCtx.terminalHttpStatus === provisional) {
      delete logCtx.terminalHttpStatus;
      delete logCtx.terminalErrorCode;
    }
  }
  if (logCtx.terminalHttpStatus !== undefined || (type === "error" && genuineTerminals.has(logCtx))) return;
  if (terminal) genuineTerminals.add(logCtx);
  const noteStatus = (status: number): void => {
    logCtx.terminalHttpStatus = status;
    if (type === "error") provisionalStatuses.set(logCtx, status);
  };
  // A completed terminal only retires provisional bare-error evidence; it records no status.
  if (type === "response.completed") return;
  const responseError = json.response?.error;
  const responseDetails = json.response?.incomplete_details;
  const candidates: Array<{ type?: unknown; code?: unknown; message?: unknown } | undefined> = [
    json.error, json.last_error, responseError, responseDetails, json,
  ];
  if (cyberPolicyTerminalError(json)) {
    logCtx.terminalErrorCode = CYBER_POLICY_ERROR_CODE;
    noteStatus(400);
    return;
  }
  // A quota terminal can carry only a structured reason, without an error message.
  // Keep this separate from normal output limits and from the policy precedence above.
  const quotaTag = (value: unknown): boolean => value === "usage_limit_reached"
    || value === "rate_limit_exceeded" || value === "insufficient_quota";
  const structuredRefusal = candidates.some(candidate => [400, 401, 403, 499].includes(
    httpStatusFromTerminalError({
      type: typeof candidate?.type === "string" ? candidate.type : undefined,
      code: typeof candidate?.code === "string" ? candidate.code : undefined,
    }),
  ));
  const ordinaryIncompleteReason = typeof responseDetails?.reason === "string"
    && ["max_output_tokens", "content_filter", "steered", "upstream_stall_timeout", "adapter_eof"].includes(responseDetails.reason);
  if (type === "response.incomplete" && !structuredRefusal && (quotaTag(responseDetails?.reason) || candidates.some(candidate =>
    quotaTag(candidate?.code)
    || quotaTag(candidate?.type) || candidate?.type === "rate_limit_error"
    || (!ordinaryIncompleteReason && typeof candidate?.message === "string" && isRateLimitOrQuotaFailureMessage(candidate.message))
  ))) {
    // The shared quota classifier also accepts a numeric HTTP status as its message.
    // Preserve explicit payment-required evidence rather than relabeling it as 429.
    noteStatus(candidates.some(candidate => typeof candidate?.message === "string"
      && Number(candidate.message.trim()) === 402) ? 402 : 429);
    return;
  }
  if (type === "error") {
    const codedError = candidates.find(candidate => typeof candidate?.code === "string");
    const structured = recognizedUpstreamError({
      code: codedError?.code,
      type: candidates.slice(0, -1).find(candidate => typeof candidate?.type === "string")?.type,
    });
    const wrapper = codexWsWrapperStatus(json as Record<string, unknown>);
    const error = json.error ?? json;
    if (error.code === "context_length_exceeded" && (json.code === undefined || json.code === error.code)
      && (error === json || error.type === undefined || error.type === "invalid_request_error")
      && (wrapper === undefined || wrapper === 400) && typeof error.message === "string"
      && !isThroughputLimitText(error.message.slice(0, 16_384)) && isDefiniteContextOverflow(400, error.message)) {
      logCtx.bareContextOverflow = true;
    }
    const status = structured?.httpStatus ?? wrappedServerErrorStatus(json);
    if (status !== undefined) noteStatus(status);
    return;
  }
  if (type !== "response.failed" || !responseError || typeof responseError !== "object") return;
  const responseCode = responseError.code === null || typeof responseError.code === "string"
    ? responseError.code
    : undefined;
  noteStatus(httpStatusFromTerminalError({
    type: typeof responseError.type === "string" ? responseError.type : undefined,
    code: responseCode,
    message: typeof responseError.message === "string" ? responseError.message : undefined,
  }));
}
