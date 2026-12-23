import { accountUsageLimitPayload } from "../../lib/messages-error-body";
import type { ComboExclusionEvidence, ComboExclusionReasons } from "../../combos/resolve";
import type { ComboSelectionRefusalReason } from "../request-log-terminal-status";
import { isProxyError, markProxyError } from "../../lib/client-error-body";
import { ServerShutdownError } from "../../lib/abort";
import { appendClientRetryIn, formatClientRetryAfter } from "../../lib/client-retry-after";
import { inspectedReserveRefusal } from "./reserve-refusal-body";
import { cancelResponseBodyBestEffort } from "../../lib/upstream-retry";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { redactSecretString } from "../../lib/redact";
import { isCyberPolicyCode, standalonePolicyRefusal, terminalPolicyError } from "../../lib/errors";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { formatErrorResponse, formatUsageLimitReachedResponse } from "../../bridge";
import type { PreviousResponseReplayFailure } from "../../responses/state";
import { markResponseNonReplayable, replayRefusalResponse, REPLAY_REFUSAL_NO_RETRY_HEADER, REPLAY_REFUSAL_NO_RETRY_VALUE } from "../../lib/upstream-retry";
import type { TurnDispatchReceipt } from "../../lib/provider-admission-wait";
import { markLocalRequestLogRefusal, type RequestLogContext } from "../request-log";
import {
  RequestBodyReadFaultError,
  UnsupportedContentEncodingError,
  DecompressedBodyTooLargeError,
  describeInboundBodyRefusal,
  logRequestBodyUploadTimeout,
  REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE,
  RequestBodyUploadTimeoutError,
} from "../request-decompress";
import { comboCooldownRetryAfterSeconds, NoAvailableComboTargetsError } from "../../combos";
import type { AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import { attachModelHolds, isFinalUsageLimit, isUsageLimited, modelHoldMessage, nextAvailableAt, unnamedUsageHold, type ModelHold } from "../../lib/usage-limit";

/**
 * Materialize an upstream error body only when the bounded reader observed a complete,
 * display-safe payload. Partial timeout and over-limit prefixes are attacker-controlled,
 * so callers keep their existing status-only fallback instead.
 */
export async function readDisplaySafeErrorText(
  response: Response,
  signal: AbortSignal,
  fallback: string,
): Promise<string> {
  return (await readDisplaySafeErrorBody(response, signal, fallback)).text;
}

/**
 * The same read, reporting whether an abort interrupted it. Request-abort classification stays with
 * the surrounding pipeline, but a caller that formats the upstream status as its answer needs to know
 * the status-only fallback stands in for a body the abort cut off, so a forced restart is answered by
 * the turn's receipt (`restartCutAnswer`) instead of the original status.
 */
export async function readDisplaySafeErrorBody(
  response: Response,
  signal: AbortSignal,
  fallback: string,
): Promise<{ text: string; interrupted: boolean }> {
  try {
    const inspected = inspectedReserveRefusal(response, "final");
    if (inspected) { cancelResponseBodyBestEffort(response); signal.throwIfAborted(); }
    const body = inspected ?? await readBoundedResponseBody(response, { signal });
    return { text: body.displaySafe ? body.text : fallback, interrupted: false };
  } catch {
    // Preserve the former Response.text().catch(fallback) contract.
    return { text: fallback, interrupted: signal.aborted };
  }
}


export interface NormalizedUpstreamErrorText {
  safeText: string;
  message?: string;
  type?: string;
  code?: string;
  cyberPolicy: boolean;
}


/**
 * Extract the structured provider error envelope without making `error.type` authoritative.
 * Policy identity comes from the dedicated code (or the legacy message fallback); a credible
 * upstream type is only carried through so callers do not erase provider diagnostics.
 */
export function normalizeUpstreamErrorText(text: string, fallback: string, mask?: (text: string) => string): NormalizedUpstreamErrorText {
  const excerpt = (raw: string) => redactSecretString(raw).slice(0, 500);
  const safeText = excerpt(mask ? mask(text) : text).trim() || fallback;
  const messageExcerpt = (raw: string) => excerpt(mask ? mask(raw) : raw);
  let message: string | undefined;
  let type: string | undefined;
  let code: string | undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const policy = terminalPolicyError(parsed);
    if (policy) return { safeText, code: policy.code, type: policy.type,
      message: messageExcerpt(policy.message), cyberPolicy: isCyberPolicyCode(policy.code) };
    const response = parsed?.response && typeof parsed.response === "object" && !Array.isArray(parsed.response)
      ? parsed.response as Record<string, unknown>
      : undefined;
    const candidates = [parsed.error, response?.error, response?.last_error, parsed.last_error, parsed];
    const source = candidates.find((candidate): candidate is Record<string, unknown> => {
      if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return false;
      const record = candidate as Record<string, unknown>;
      return [record.message, record.type, record.code].some(value => typeof value === "string");
    });
    if (!source) return { safeText, cyberPolicy: false };
    if (typeof source.message === "string" && source.message.trim()) {
      message = messageExcerpt(source.message.trim());
    }
    if (typeof source.type === "string" && source.type.trim()) type = source.type.trim();
    if (typeof source.code === "string" && source.code.trim()) {
      code = source.code.trim();
    }
  } catch {
    return { safeText, cyberPolicy: standalonePolicyRefusal(text) !== undefined };
  }
  return { safeText, message, type, code, cyberPolicy: false };
}




export function decodeRequestErrorResponse(
  err: unknown,
  label: string,
  logCtx?: RequestLogContext,
  limitSource?: "xai-edit",
): Response {
  if (isTranslatorBudgetExceededError(err)) {
    return markProxyError(formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the safe limit", {
      code: "translation_buffer_limit",
    }));
  }
  if (err instanceof RequestBodyUploadTimeoutError) {
    logRequestBodyUploadTimeout(label, err, logCtx);
    return markProxyError(formatErrorResponse(408, "request_timeout", REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE));
  }
  if (err instanceof RequestBodyReadFaultError) {
    return markProxyError(formatErrorResponse(500, "server_error", err.message));
  }
  if (err instanceof UnsupportedContentEncodingError) {
    return markProxyError(formatErrorResponse(415, "invalid_request_error", err.message));
  }
  if (err instanceof DecompressedBodyTooLargeError) {
    return markProxyError(formatErrorResponse(413, "inbound_body_too_large", describeInboundBodyRefusal(err, limitSource)), "inbound");
  }
  console.warn(`[${label}] request body decode/parse failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  return markProxyError(formatErrorResponse(400, "invalid_request_error", "Invalid JSON body"));
}




export function comboUnavailableResponse(
  message: string,
  options?: { retryAfter?: string | null; presentation?: "combo"; noRetry?: boolean; dispatched?: boolean },
): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (options?.noRetry) headers.set(REPLAY_REFUSAL_NO_RETRY_HEADER, REPLAY_REFUSAL_NO_RETRY_VALUE);
  // Advice leaves in this proxy's format, whatever form the earliest cooldown was recorded in.
  const advice = options?.noRetry ? undefined : formatClientRetryAfter(options?.retryAfter);
  if (advice !== undefined) headers.set("Retry-After", advice);
  // Name the earliest recovery in the body too: a client that drops the header still
  // shows the user how long the combo stays cooled.
  return markProxyError(new Response(
    JSON.stringify({
      // Built from the header value itself, so an HTTP-date cannot make the body and header disagree.
      error: { message: appendClientRetryIn(message, advice),
        ...(options?.dispatched ? { type: "rate_limit_error", code: "rate_limit_exceeded" } : { type: "server_error", code: "combo_unavailable" }) },
    }),
    // Targets that were tried and answered with limits stay a 429: callers start their own fallback on it.
    { status: options?.dispatched ? 429 : 503, headers },
  ), options?.presentation);
}


/** One account is spent and another can serve: a short retry, never the spent account's own wait. */
export function accountUsageLimitResponse(relayed?: Headers): Response {
  const headers = new Headers(relayed);
  for (const name of ["content-length", "content-encoding", REPLAY_REFUSAL_NO_RETRY_HEADER]) headers.delete(name);
  headers.set("content-type", "application/json");
  headers.set("retry-after", "2");
  return markProxyError(attachModelHolds(new Response(JSON.stringify(accountUsageLimitPayload()), { status: 429, headers }), []));
}

/** Every model that could serve this request is out of usage: HTTP 429 `usage_limit_reached` with the first return date. */
export function usageLimitResponse(holds: readonly ModelHold[], now = Date.now()): Response {
  const next = nextAvailableAt(holds);
  const final = isFinalUsageLimit(holds, now);
  const retryAt = final ? next : Math.min(...holds.flatMap(hold => [hold.until, hold.recheckAt ?? null]).filter(at => at !== null));
  const response = formatUsageLimitReachedResponse(modelHoldMessage(holds, now), next,
    retryAt === null ? null : Math.max(1, Math.ceil((retryAt - now) / 1000)));
  // A recheck within minutes can serve the next attempt, however far away the reset is.
  if (!final) response.headers.delete(REPLAY_REFUSAL_NO_RETRY_HEADER);
  return markProxyError(attachModelHolds(response, holds));
}

export function comboUnavailable(comboId: string, now = Date.now(), reasons?: ComboExclusionReasons, selection?: { noRetry: boolean; cooldownUntil?: number; holds?: readonly ModelHold[]; dispatched?: boolean }): Response {
  const holds = selection?.holds ?? [];
  // A refused credential is no reason to wait, and must not turn the other targets' date into an outage.
  const waiting = holds.filter(hold => hold.kind !== "refused");
  // A spent allowance is not an outage: say so, with its date, instead of a 503 that invites a retry in minutes.
  if (isUsageLimited(waiting)) return usageLimitResponse(waiting, now);
  // The exclusion list names only targets selection passed over, not the ones this request just tried.
  const message = selection?.dispatched ? modelHoldMessage(holds, now) : new NoAvailableComboTargetsError(comboId, reasons).message;
  return attachModelHolds(comboUnavailableResponse(message, {
    retryAfter: !selection ? comboCooldownRetryAfterSeconds(comboId, now)
      : selection.cooldownUntil && selection.cooldownUntil > now ? String(Math.ceil((selection.cooldownUntil - now) / 1000)) : undefined,
    presentation: reasons === undefined ? undefined : "combo",
    noRetry: selection?.noRetry,
    dispatched: selection?.dispatched,
    // An empty list has its own meaning: one account is spent and the provider can still serve.
  }), holds.length > 0 ? holds : undefined);
}

export function permanentComboRefusal(response: Response, code: unknown): boolean {
  return response.status === 503 && code === "combo_unavailable" && isProxyError(response)
    && response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER) === REPLAY_REFUSAL_NO_RETRY_VALUE;
}

export function comboExclusionLogReason(evidence?: ComboExclusionEvidence): ComboSelectionRefusalReason {
  return evidence?.allProvidersUnavailable ? "combo-selection-provider-unavailable"
    : evidence?.cooldownUntil ? "combo-selection-cooldown" : "combo-selection-no-selectable-target";
}

/** Return no-retry advice only for a proven permanent selection refusal of an unsent turn. */
export function recordComboSelectionRefusal(logCtx: RequestLogContext, options: {
  comboId: string;
  receipt?: TurnDispatchReceipt;
  reason: ComboSelectionRefusalReason;
  eligibleCooldown?: boolean;
}): boolean {
  // Neither a child attempt nor possible execution in the enclosing turn may be relabeled.
  if (logCtx.attempts?.length || options.receipt?.mayHaveSent !== false) return false;
  markLocalRequestLogRefusal(logCtx, options.reason);
  logCtx.errorCode = "combo_unavailable";
  logCtx.provider = "combo";
  logCtx.comboId = options.comboId;
  if (logCtx.routeDecision?.routeKind === "combo") delete logCtx.routeDecision; // A preview is not a dispatch decision.
  if (options.eligibleCooldown) logCtx.causeHint ??= "transport-unsent";
  return options.reason === "combo-selection-provider-unavailable" || options.reason === "combo-selection-required-tools";
}

export function routedComboUnavailable(error: NoAvailableComboTargetsError, logCtx: RequestLogContext, receipt?: TurnDispatchReceipt): Response {
  const noRetry = recordComboSelectionRefusal(logCtx, { comboId: error.comboId, receipt, reason: comboExclusionLogReason(error.exclusionEvidence) });
  return comboUnavailable(error.comboId, undefined, error.reasons, { noRetry, cooldownUntil: error.exclusionEvidence?.cooldownUntil, holds: error.exclusionEvidence?.holds });
}




/**
 * Build the 499 JSON error the proxy returns when the client disconnects before the
 * response completes (`client_cancelled`).
 */
export function clientCancelledResponse(): Response {
  return markProxyError(formatErrorResponse(499, "client_cancelled", "Client cancelled request"));
}

/**
 * The answer to a turn cut before its response. A forced restart is the proxy's own decision, never
 * the caller's 499. The wire code is explicit because Codex reads `server_is_overloaded` as model
 * capacity.
 *
 * Only a turn proven unsent gets the restart 503 with `Retry-After`, which invites a resend. A turn
 * that may already have run must not: Codex resends any 5xx by status and the Messages route turns a
 * 503 into a retryable 529, so that case reuses the replay refusal, whose status and
 * `x-should-retry: false` no client resends. Shutdown attribution stays in the request log, which
 * reads the lease's recorded reason rather than this body. Unlike the pre-admission refusal there is
 * no restarting marker, which would let a holding gate replay a turn that already started.
 */
export function turnCutResponse(reason: unknown, receipt: TurnDispatchReceipt): Response {
  if (!(reason instanceof ServerShutdownError)) return clientCancelledResponse();
  if (receipt.mayHaveSent) return replayRefusalResponse("shutdown");
  const response = markProxyError(new Response(JSON.stringify({
    error: { type: "server_error", code: "server_shutdown", message: "Proxy shutdown interrupted this request" },
  }), {
    status: 503,
    headers: { "Content-Type": "application/json", "Retry-After": "5" },
  }));
  markResponseNonReplayable(response);
  return response;
}

/**
 * The Responses answer to a local Anthropic pool refusal (`AnthropicAccountCooldownError`).
 *
 * When every held account is out on spent quota the refusal is a usage limit (#6991), which the
 * Codex client stops on and renders with its reset time; anything else stays the retryable
 * `rate_limit_error` it always was. A combo child keeps the retryable form and wording: the combo
 * hops on any 429 and rebuilds the body anyway, and `isAnthropicPoolLocalRefusal` in
 * `core-combo.ts` deliberately cools the target for the short local fallback, which a usage-limit
 * code or usage-limit prose would stretch to the ten-minute exhaustion fallback in
 * `combos/failover.ts`.
 */
export function anthropicPoolCooldownResponse(
  refusal: {
    message: string;
    retryableMessage: string;
    retryAfterSeconds: number | null;
    usageLimit: { readonly resetsAt: number | null } | null;
    modelFamilyExhausted?: "Fable";
  },
  options: { comboAttempt?: boolean; logCtx?: { errorCode?: string } } = {},
): Response {
  // The combo keeps its short cooldown wording, so the fact itself travels beside the body.
  const holds = refusal.usageLimit === null ? undefined : [unnamedUsageHold(refusal.usageLimit.resetsAt)];
  if (refusal.usageLimit !== null && !options.comboAttempt) {
    if (options.logCtx) options.logCtx.errorCode = "usage_limit_reached";
    const usageKind = refusal.modelFamilyExhausted === "Fable" ? "usage_fable" : refusal.usageLimit.resetsAt === null ? undefined : "usage";
    return attachModelHolds(markProxyError(formatUsageLimitReachedResponse(refusal.message, refusal.usageLimit.resetsAt, refusal.retryAfterSeconds), usageKind), holds);
  }
  return attachModelHolds(markProxyError(formatErrorResponse(429, "rate_limit_error", refusal.retryableMessage,
    refusal.retryAfterSeconds === null ? undefined : { retryAfter: String(refusal.retryAfterSeconds) })), holds);
}


export const UNREADABLE_ENCRYPTED_AGENT_TASK_MESSAGE =
  "Routed V2 worker task is encrypted for the native ChatGPT backend and cannot be read by the selected provider. Use plaintext V2 agent-message delivery or select a native ChatGPT model.";


export function unreadableEncryptedAgentTaskResponse(reason?: AgentTaskRecoveryFailureReason): Response {
  return markProxyError(new Response(
    JSON.stringify({
      error: {
        message: UNREADABLE_ENCRYPTED_AGENT_TASK_MESSAGE,
        type: "invalid_request_error",
        code: "unreadable_encrypted_agent_task",
        ...(reason === undefined ? {} : { recovery_reason: reason }),
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  ));
}


export const TARGET_INCOMPATIBLE_MESSAGE =
  "No remaining combo target can continue this tool-bearing history because the reasoning required for replay is unavailable after the serving route changed. Start a new conversation or configure a combo target that can consume the available reasoning.";


export function targetIncompatibleResponse(): Response {
  return markProxyError(new Response(
    JSON.stringify({
      error: {
        message: TARGET_INCOMPATIBLE_MESSAGE,
        type: "invalid_request_error",
        code: "target_incompatible",
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  ));
}

/**
 * The client-facing refusal for a continuation the store could not replay. A read that could
 * not complete is the hub's own retryable busy answer: it is logged as a local refusal and
 * marked non-replayable, so no policy candidate or combo target is tried for it.
 */
export function previousResponseReplayRefusal(failure: PreviousResponseReplayFailure, logCtx?: RequestLogContext): Response {
  if (failure.reason !== "read_unavailable") {
    return formatErrorResponse(
      400,
      "previous_response_not_found",
      "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.",
    );
  }
  if (logCtx) markLocalRequestLogRefusal(logCtx, "continuation_read_unavailable");
  // The literal `server_busy` code, as the other local capacity refusals use it:
  // `formatErrorResponse` would classify a 503 as the provider-overload code instead.
  const response = markProxyError(Response.json({
    error: { type: "server_error", code: "server_busy", message: "Continuation state could not be read right now; retry this request." },
  }, { status: 503, headers: { "Retry-After": "1" } }));
  markResponseNonReplayable(response);
  return response;
}
