import { carryCodexWsPreludeVerdict, codexWsPreludeRootCode, codexWsPreludeVerdict } from "./codex-ws-wire";
import { inspectedReserveRefusal } from "./reserve-refusal-body";
import { recordUpstreamProviderErrorDetail, recordUpstreamValidationDetail, type FailureDetail } from "../request-log-failure-detail";
import { carryProxyErrorPresentation } from "../../lib/client-error-body";
import { carryPolicyCandidateRefusal } from "./policy-request-scope";
import { responseCredentialMask } from "../../lib/outbound-credential-registry";
import { comboFailureEvidence, carryProxyError, recordServerResponse } from "../../lib/client-error-body";
import { carryWorkflowRefusal } from "../workflow-refusal";
import {
  codexAccountModelRefusal,
  codexAccountModelRefusalHardStopCode,
  isMalformedResponseFormatRequest,
  isOpenRouterOpaque400Envelope,
  isProviderModerationRefusal,
  upstreamEnvelopeRootCode,
  type CodexAccountModelRefusal,
} from "../../combos/failover";
import { parseRetryAfterMs } from "../../combos";
import type { ConsumedComboFailure, HandleResponsesOptions } from "./core-options";
import type { IssuedReasoningProof } from "../../responses/reasoning-replay-cache";
import type { OcxUsage } from "../../types";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { carryAnthropicRefusalCredential } from "../../oauth/anthropic-account-refusal";
import { carryCodexAccountCooldownResponse } from "../../codex/account-cooldown-response";
import { codexLocalRefusalOf, noteAttemptLocalRefusal } from "../../codex/local-refusal";
import type { PersistedUsageAttempt } from "../../usage/log";
import { codexQuotaFailureMessage, codexQuotaOutcomeMeta, isWrappedReserveQuota } from "./core-codex-account";
import {
  isRateLimitOrQuotaFailureMessage,
  isCyberPolicyCode,
  isTerminalRefusalCode,
  CYBER_POLICY_ERROR_CODE,
  CYBER_POLICY_FALLBACK_MESSAGE,
  isModelNotInPlanRefusal,
  markVerifiedModelNotInPlanResponse,
  namesModelNotInPlanCode,
} from "../../lib/errors";
import { normalizeUpstreamErrorText } from "./core-errors";
import { resolveClientRetryAfter, validateClientRetryAfterHeader } from "../../lib/retry-after";
import { classifyUpstreamCondition, isUpstreamQuotaToken } from "../../lib/upstream-condition";
import { isAnthropicBillingFailure } from "../../providers/anthropic-billing-refusal";
import { formatErrorResponse } from "../../bridge";
import { upstreamCodeForComboFailure } from "../../bridge/errors";
import { isUsageLimited, modelHoldsOf, nextAvailableAt, usageLimitEvidenceFromBody, type UsageLimitEvidence } from "../../lib/usage-limit";
import { OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE } from "../../adapters/ollama-native";
import { carryReplayRefusal, carryUpstreamNoRetry, isNonReplayableResponse, isReplayRefusalResponse, markResponseNonReplayable, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../../lib/upstream-retry";
import { MODEL_NOT_ALLOWED_FOR_KEY } from "../admission-model-scope";
import { attributeFinalRequest } from "../request-log-failure-attribution";
import { markLocalRequestLogRefusal, usageFromResponsesPayload, type RequestLogContext } from "../request-log";
import type { ResponsesTerminalStatus } from "../../bridge";
import { stampMetaMusePlanRefusal } from "../../providers/meta-muse-plan-refusal";
import type { RequestFailureCause } from "../../usage/telemetry-contract";

export function sanitizedRetryAfter(value: string | null, now: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  return parseRetryAfterMs(trimmed, now) !== undefined ? trimmed : undefined;
}




export async function consumeComboFailure(
  response: Response,
  signal?: AbortSignal,
  now = Date.now(),
  logCtx?: { failureDetail?: FailureDetail; causeHint?: RequestFailureCause },
  /** True only when `response` is the provider's own HTTP answer, so its closed error class is evidence. */
  rawUpstream = false,
  maskCredential?: (text: string) => string,
): Promise<ConsumedComboFailure> {
  // Read before the body: the marker lives on this Response object, and the failure below is
  // rebuilt as a new one that would otherwise lose it.
  maskCredential ??= responseCredentialMask(response);
  const nonReplayable = isNonReplayableResponse(response);
  const replayRefusal = isReplayRefusalResponse(response);
  const fallback = `Provider error ${response.status}`;
  let classificationText = fallback;
  let displayText = fallback;
  let displayMessage: string | undefined;
  let codexModelRefusal: CodexAccountModelRefusal | undefined;
  let malformedResponseFormat: boolean | undefined;
  let openRouterOpaque400: boolean | undefined;
  let providerModerationRefusal: boolean | undefined;
  let usage: OcxUsage | undefined;
  let upstreamCode: string | undefined;
  let upstreamRootCode = codexWsPreludeRootCode(response);
  let upstreamMessage: string | undefined;
  let upstreamType: string | undefined;
  let cyberFailure = false;
  const heldBySource = modelHoldsOf(response);
  let usageLimit: UsageLimitEvidence | undefined = isUsageLimited(heldBySource)
    ? { resetsAt: nextAvailableAt(heldBySource), recheckAt: heldBySource.find(hold => hold.recheckAt !== undefined)?.recheckAt } : undefined;
  // Whether the body itself confirms a quota/rate-limit refusal, computed on the SAME read as
  // the classification below. `shouldRetryCodexPoolAccountQuota` cannot be called here without
  // a second body read, so this mirrors its normalization: raw 402/429, or a 5xx whose intact,
  // display-safe body carries a recognized quota message.
  let quotaConfirmedByBody = false;
  const serverError = response.status >= 500 && response.status < 600;
  // A local key-scope refusal is already the client's answer: rebuilding it as an upstream_error
  // would hide the stable model_not_allowed_for_key type clients branch on.
  let scopeRefusalBody: string | undefined;
  let verifiedPlanRefusal = false;
  try {
    const legacy = comboFailureEvidence(response);
    const inspected = legacy === undefined ? inspectedReserveRefusal(response, "final") : undefined;
    if (legacy !== undefined || inspected) void response.body?.cancel().catch(() => undefined);
    if (inspected) signal?.throwIfAborted();
    const body = inspected ?? await readBoundedResponseBody(legacy === undefined ? response : new Response(legacy), { signal, reportUtf8Validity: serverError });
    // A 5xx body counts as quota or classification evidence only when it decoded as valid
    // UTF-8, matching shouldRetryCodexPoolAccountQuota. A malformed byte keeps the status-only
    // fallback, with one exception: a cyber-policy refusal must still stop the combo, so the
    // replacement-decoded text may carry that verdict and nothing else.
    const utf8Trusted = !serverError || body.utf8Valid === true;
    if (utf8Trusted) usage = usageFromComboFailureText(body.text);
    if (serverError && utf8Trusted && body.displaySafe && !body.truncated) {
      const quotaMessage = codexQuotaFailureMessage(body.text);
      quotaConfirmedByBody = quotaMessage !== undefined
        && isRateLimitOrQuotaFailureMessage(quotaMessage);
    }
    if (body.displaySafe && !body.truncated) {
      if (logCtx && rawUpstream) recordUpstreamProviderErrorDetail(logCtx, response.status, body.text, response);
      else if (logCtx) recordUpstreamValidationDetail(logCtx, response.status, body.text);
      // A combo child's row is attributed from the same evidence the parent uses: Meta's Muse
      // Code refusal is a plan restriction, not a rejected credential (#8352).
      if (logCtx) stampMetaMusePlanRefusal(logCtx, response.status, body.text);
      if (response.status === 400) {
        codexModelRefusal = codexAccountModelRefusal(response.status, body.text);
        malformedResponseFormat = isMalformedResponseFormatRequest(response.status, body.text);
        openRouterOpaque400 = isOpenRouterOpaque400Envelope(body.text);
      }
      // Judged on the whole body: the classification text below is cut at 500 characters, and a
      // hard refusal after the cut must still veto a moderation hop.
      if (response.status === 400 || response.status === 422) {
        providerModerationRefusal = isProviderModerationRefusal(response.status, body.text, undefined, true);
      }
      // Status-independent: the nested record is what normalization selects, so a root verdict
      // beside it has to be captured here or the conflict rule never sees it.
      upstreamRootCode ??= upstreamEnvelopeRootCode(body.text);
      // An invalid UTF-8 suffix cannot erase an otherwise complete refusal envelope. Do not
      // search fragments for a verdict: the remaining document still has to parse on its own.
      const diagnostic = body.utf8Valid === false ? body.text.replace(/\uFFFD+$/u, "") : body.text;
      const normalized = normalizeUpstreamErrorText(diagnostic, fallback);
      cyberFailure = normalized.cyberPolicy;
      if (utf8Trusted && !cyberFailure && !replayRefusal) usageLimit ??= usageLimitEvidenceFromBody(response.status, diagnostic, response.headers.get("retry-after"), now);
      if (utf8Trusted || cyberFailure) {
        classificationText = normalized.safeText;
        // Keep routing evidence intact; mask the whole diagnostic before taking the public excerpt.
        const projected = normalizeUpstreamErrorText(diagnostic, fallback, maskCredential);
        displayText = projected.safeText;
        displayMessage = projected.message;
        upstreamCode = codexAccountModelRefusalHardStopCode(response.status, body.text)
          ?? upstreamCodeForComboFailure(response, normalized.code);
        // Only the adapter's own normalized refusal may claim the plan-refusal hop; another
        // upstream echoing the code in any spelling keeps the meaning it had before, which was none.
        if (namesModelNotInPlanCode(upstreamCode) && !isModelNotInPlanRefusal(response, upstreamCode)) upstreamCode = undefined;
        verifiedPlanRefusal = isModelNotInPlanRefusal(response, upstreamCode);
        upstreamMessage = normalized.message;
        upstreamType = normalized.type;
      }
      if (nonReplayable && response.status === 403 && upstreamType === MODEL_NOT_ALLOWED_FOR_KEY) {
        scopeRefusalBody = body.text;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    classificationText = fallback;
  }
  cyberFailure ||= isCyberPolicyCode(upstreamCode);
  const normalizedUpstreamCode = cyberFailure ? CYBER_POLICY_ERROR_CODE
    : replayRefusal ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : upstreamCode;
  const message = cyberFailure
    ? upstreamMessage
      ?? (isCyberPolicyCode(upstreamCode) ? CYBER_POLICY_FALLBACK_MESSAGE : classificationText)
    : classificationText === fallback
      ? fallback
      : `${fallback}: ${classificationText}`;
  const upstreamRetryAfter = response.headers.get("retry-after");
  // Past HTTP dates are an immediate retry directive, just like the numeric value zero.
  // Normalize before the client helper discards them and substitutes a default delay.
  const effectiveRetryAfter = parseRetryAfterMs(upstreamRetryAfter, now) === undefined
    && parseRetryAfterMs(upstreamRetryAfter, now, { preserveImmediate: true }) !== undefined
    ? "0"
    : upstreamRetryAfter;
  const quotaStatusOrMessage = response.status === 429 || response.status === 402 || quotaConfirmedByBody;
  const relayQuota = quotaStatusOrMessage || isUpstreamQuotaToken(upstreamCode) || isUpstreamQuotaToken(upstreamType)
    || isAnthropicBillingFailure(response.status, classificationText, upstreamCode);
  // The synthetic "2" fallback is client advice only, never target cooldown metadata.
  const clientRetryAfter = replayRefusal ? undefined : resolveClientRetryAfter({
    status: response.status,
    message,
    upstreamRetryAfter: effectiveRetryAfter,
    now,
    overloadedDefault: true,
  });
  const cooldownRetryAfter = replayRefusal ? undefined : resolveClientRetryAfter({
    status: response.status,
    message,
    upstreamRetryAfter: effectiveRetryAfter,
    now,
    includeDefault: false,
  });
  const fatalPolicy = isTerminalRefusalCode(normalizedUpstreamCode);
  const failureResponse = scopeRefusalBody !== undefined
    ? new Response(scopeRefusalBody, { status: 403, headers: { "Content-Type": "application/json" } })
    : formatErrorResponse(
    fatalPolicy ? 400 : response.status,
    cyberFailure ? (upstreamType ?? CYBER_POLICY_ERROR_CODE) : fatalPolicy ? "invalid_request_error" : "upstream_error",
    fatalPolicy ? displayMessage ?? displayText : displayText === fallback ? fallback : `${fallback}: ${displayText}`,
    {
      classified: fatalPolicy,
      cyberPolicy: cyberFailure,
      maskCredential,
      ...(normalizedUpstreamCode !== undefined ? { code: normalizedUpstreamCode } : {}),
      ...(!fatalPolicy && clientRetryAfter !== undefined ? { retryAfter: clientRetryAfter } : {}),
    },
  );
  if (nonReplayable) markResponseNonReplayable(failureResponse);
  carryProxyError(response, failureResponse);
  if (rawUpstream) recordServerResponse(failureResponse, upstreamCode, upstreamType);
  carryWorkflowRefusal(response, failureResponse);
  carryReplayRefusal(response, failureResponse);
  // The upstream's own do-not-retry verdict survives the rebuild; the response is not made non-replayable.
  carryUpstreamNoRetry(response, failureResponse);
  carryProxyErrorPresentation(response, failureResponse);
  carryPolicyCandidateRefusal(response, failureResponse);
  if (verifiedPlanRefusal) markVerifiedModelNotInPlanResponse(failureResponse);
  carryAnthropicRefusalCredential(response, failureResponse);
  carryCodexAccountCooldownResponse(response, failureResponse);
  return {
    response: carryCodexWsPreludeVerdict(response, failureResponse),
    wsPreludeVerdict: codexWsPreludeVerdict(response),
    cyberPolicy: cyberFailure,
    ...(nonReplayable ? { nonReplayable: true } : {}),
    ...(verifiedPlanRefusal ? { verifiedPlanRefusal: true } : {}),
    classificationText, publicDiagnostic: displayMessage ?? displayText,
    maskCredential,
    ...(isWrappedReserveQuota(response) ? { wrappedReserveQuota: true } : {}),
    ...(codexModelRefusal !== undefined ? { codexModelRefusal } : {}),
    ...(malformedResponseFormat !== undefined ? { malformedResponseFormat } : {}),
    ...(openRouterOpaque400 !== undefined ? { openRouterOpaque400 } : {}),
    ...(providerModerationRefusal !== undefined ? { providerModerationRefusal } : {}),
    ...(normalizedUpstreamCode !== undefined ? { upstreamCode: normalizedUpstreamCode } : {}),
    // A rewritten identity (policy, replay refusal) is the whole verdict; the root's own code
    // would only re-open a decision that rewrite already settled.
    ...(!cyberFailure && !replayRefusal && upstreamRootCode !== undefined ? { upstreamRootCode } : {}),
    ...(upstreamMessage !== undefined ? { upstreamMessage } : {}),
    ...(upstreamType !== undefined ? { upstreamType } : {}),
    ...(!fatalPolicy && cooldownRetryAfter !== undefined ? { retryAfter: cooldownRetryAfter } : {}),
    ...(!fatalPolicy && !replayRefusal && (relayQuota || serverError)
      ? { relayRetryAfterHeader: validateClientRetryAfterHeader(effectiveRetryAfter, now) ?? (relayQuota ? null : undefined) } : {}),
    // The EFFECTIVE classification decides, not the raw status. An upstream that wraps a quota
    // refusal in a 5xx still carries `x-codex-*-reset-at`, and gating on 402/429 alone threw
    // those away, so the combo target came back up immediately instead of waiting for the
    // window it was told about. `cyberFailure` stays excluded: a policy block is not a quota.
    ...(!fatalPolicy && !replayRefusal && quotaStatusOrMessage
      ? { resetAt: codexQuotaOutcomeMeta(response).resetAt }
      : {}),
    ...(!fatalPolicy && usageLimit ? { usageLimit } : {}),
    ...(usage ? { usage } : {}),
  };
}




export function usageFromComboFailureText(text: string): OcxUsage | undefined {
  try {
    const payload = JSON.parse(text) as Record<string, unknown>;
    const nested = payload.response;
    const source = nested && typeof nested === "object" && !Array.isArray(nested)
      ? nested as Record<string, unknown>
      : payload;
    return usageFromResponsesPayload(source.usage);
  } catch {
    return undefined;
  }
}




export function createChildPassthroughCallbackGate(options: HandleResponsesOptions) {
  type Pending =
    | { kind: "terminal"; status: ResponsesTerminalStatus; syntheticServerStatus?: number }
    | { kind: "cancel" };
  let state: "pending" | "committed" | "discarded" = "pending";
  let pending: Pending | undefined;
  let accepted = false;
  let pendingCompletion: Parameters<NonNullable<HandleResponsesOptions["onResponseComplete"]>> | undefined;
  let pendingReasoning: Array<readonly [string, readonly IssuedReasoningProof[]]> = [];
  let completionAccepted = false;
  let completionRejected = false;
  let advisoryAccepted = false;
  let pendingAdvisory: (() => void) | undefined;
  const publishAdvisory = (): void => {
    if (state !== "committed") return;
    const advisory = pendingAdvisory;
    pendingAdvisory = undefined;
    if (!options.abortSignal?.aborted) advisory?.();
  };
  const publish = (value: Pending): void => {
    if (value.kind === "terminal") options.onNativePassthroughTerminal?.(value.status, value.syntheticServerStatus);
    else options.onNativePassthroughCancel?.();
  };
  const publishCompletion = (): void => {
    if (state !== "committed" || completionRejected || pendingCompletion === undefined) return;
    const completion = pendingCompletion;
    pendingCompletion = undefined;
    options.onResponseComplete?.(...completion);
  };
  const receive = (value: Pending): void => {
    if (state === "discarded" || accepted) return;
    accepted = true;
    if (value.kind === "cancel" || value.status !== "completed") {
      completionRejected = true;
      pendingCompletion = undefined;
    }
    if (state === "committed") return publish(value);
    pending ??= value;
  };
  return {
    onTerminal: (status: ResponsesTerminalStatus, syntheticServerStatus?: number) => receive({ kind: "terminal", status, syntheticServerStatus }),
    onCancel: () => {
      advisoryAccepted = true;
      pendingAdvisory = undefined;
      receive({ kind: "cancel" });
    },
    onAdvisoryTurnState: (remember: () => void) => {
      if (state === "discarded" || advisoryAccepted || options.abortSignal?.aborted) return;
      advisoryAccepted = true;
      pendingAdvisory = remember;
      publishAdvisory();
    },
    onReasoningIssued: (store: string, proofs: readonly IssuedReasoningProof[]) => {
      if (state === "discarded" || !store || !proofs.length) return;
      if (state === "committed") options.onReasoningIssued?.(store, proofs);
      else pendingReasoning.push([store, proofs]);
    },
    onResponseComplete: (...completion: Parameters<NonNullable<HandleResponsesOptions["onResponseComplete"]>>) => {
      if (state === "discarded" || completionRejected || completionAccepted || !completion[0].trim()) return;
      completionAccepted = true;
      pendingCompletion = completion;
      publishCompletion();
    },
    commit: () => {
      if (state !== "pending") return;
      state = "committed";
      if (pending) publish(pending);
      pending = undefined;
      for (const [store, proofs] of pendingReasoning.splice(0)) options.onReasoningIssued?.(store, proofs);
      publishCompletion();
      publishAdvisory();
    },
    discard: () => {
      state = "discarded";
      pending = undefined;
      pendingAdvisory = undefined;
      pendingCompletion = undefined;
      pendingReasoning = [];
    },
  };
}



export function buildComboChildHeaders(parentHeaders: HeadersInit): Headers {
  const childHeaders = new Headers(parentHeaders);
  // A provisional caller credential is not authoritative for a Combo child.
  childHeaders.delete("authorization");
  childHeaders.delete("chatgpt-account-id");
  // Combo children re-serialize already-decoded JSON. Keeping transport metadata from
  // the parent would make the child decoder treat plain JSON as compressed bytes.
  childHeaders.delete("content-length");
  childHeaders.delete("content-encoding");
  return childHeaders;
}

/**
 * A member's local Ollama late-attribution refusal: the exact proxy-owned constant on the exact
 * local wire shape, from a replayable attempt. The caller replaces only the client response with
 * the literal constant envelope; classification inputs are never rewritten.
 */
export function isLateAttributionRefusal(failure: ConsumedComboFailure): boolean {
  return !failure.nonReplayable
    && failure.response.status === 413
    && failure.upstreamCode === "request_too_large"
    && failure.upstreamMessage === OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE;
}

/** Log classified member failures, omitting local zero-send Reserve capacity yields. */
export function warnComboTargetFailure(
  comboLabel: string,
  targetLabel: string,
  failure: ConsumedComboFailure,
  elapsedMs: number,
  skipZeroSendReserveYield: boolean,
): void {
  if (skipZeroSendReserveYield) return;
  const reason = classifyUpstreamCondition({
    status: failure.response.status, code: failure.upstreamCode, type: failure.upstreamType, message: failure.upstreamMessage,
  });
  console.warn(
    `[combo] ${comboLabel}: ${targetLabel} failed with ${failure.response.status} after ${elapsedMs}ms${reason ? `: ${reason}` : ""}${localRefusalToken(failure.response)}`,
  );
}

const localRefusalToken = (response: Response): string => {
  const code = codexLocalRefusalOf(response);
  return code ? ` local=${code}` : "";
};

/**
 * Names the account-selection refusal that ended an attempt on the request log. A zero-send 401 is a
 * locally answered request, so its child log carries the code in the existing local-refusal field.
 * Called as soon as the failure is consumed, before the combo decides to stop or hop, because a hop
 * never adopts the child and the attempt would otherwise keep a status with no attribution.
 */
export function recordLocalRefusalFailure(childLog: RequestLogContext, attempt: PersistedUsageAttempt, response: Response, provider: string): void {
  const code = codexLocalRefusalOf(response);
  if (!code) return;
  noteAttemptLocalRefusal(attempt, { code, provider });
  if (attempt.sendCount === 0 && response.status === 401) markLocalRequestLogRefusal(childLog, code);
  attributeFinalRequest({
    status: attempt.status,
    terminalSource: childLog.terminalSource,
    transportPhase: childLog.transportPhase,
    causeHint: childLog.causeHint,
    outputObserved: childLog.firstOutputMs !== undefined,
    locallyAnswered: childLog.localTerminalReason !== undefined,
    attempt,
  });
}
