import { handleResponsesInner } from "./core-pipeline";
import type { OcxConfig } from "../../types";
import type { RequestLogContext } from "../request-log";
import type {
  HandleResponsesOptions,
  ResponsesDispatchers,
} from "./core-options";
import { createTranslatorBudget } from "../../lib/translator-budget";
import { captureExplicitOpenAiCallerAuth } from "../../providers/openai-sidecar";
import { captureCallerDirectAuth } from "../../providers/caller-authorization";
import { createInferenceSendBudget } from "../inference/context";
import { finalizeOwnedTranslatorBudget, finalizeAccountLease } from "./core-lifetime";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { executeComboResponses } from "./core-combo";
import { dispatchReceiptOf, linkTurnCancellation, registerTurn, unregisterTurn } from "../lifecycle";
import { restartCutAnswer } from "../restart-cut-answer";
import { runWithCompactionRecovery } from "./compaction-recovery";
import { captureAdmissionPolicy } from "../capture-admission-policy";
import { resolveClaudeBridgePoolSession } from "../claude-bridge-pool-session";
import { withAdvisoryTurnStateKey } from "../turn-state-handles";
/**
 * Route one `/v1/responses` request through the adapter pipeline: recovery loop, passthrough
 * wire, image/web-search bridges, and the terminal-guard continuation.
 */
export async function handleResponses(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions = {},
): Promise<Response> {
  const ownsBudget = options.translatorBudget === undefined;
  const translatorBudget = options.translatorBudget ?? createTranslatorBudget();
  // The lease cut (a forced restart) is not the caller's signal: link it so every leg, the compaction
  // fast path included, stops on it, while the caller signal stays separate for a connected client.
  const turnCut = new AbortController();
  const unlinkTurnCut = linkTurnCancellation(turnCut, options.turnAdmissionLease);
  const abortSignal = AbortSignal.any([options.abortSignal ?? req.signal, turnCut.signal]);
  const dispatchReceipt = options.dispatchReceipt ?? dispatchReceiptOf(options.turnAdmissionLease);
  const accountLoad = { lease: null as import("../../oauth/kiro-account-load").AccountLease | null,
    cancelled: abortSignal.aborted };
  function release() { accountLoad.lease?.release(); accountLoad.lease = null; abortSignal.removeEventListener("abort", cancel); }
  function cancel() { accountLoad.cancelled = true; release(); }
  abortSignal.addEventListener("abort", cancel, { once: true });
  try {
    const claudeBridgePoolSession = "claudeBridgePoolSession" in options
      ? options.claudeBridgePoolSession
      : resolveClaudeBridgePoolSession({
        ingress: req.headers, replay: req.headers, admission: options.admission,
      });
    const advisoryTurnStateKey = (options.inboundWire ?? "responses") !== "responses" && !options.internalDecisionCall
      ? claudeBridgePoolSession
      : undefined;
    const runRecovery = () => runWithCompactionRecovery(req, config, logCtx, {
      ...options, abortSignal, dispatchReceipt,
      claudeBridgePoolSession,
      advisorAdmissionPolicy: options.advisorAdmissionPolicy ?? captureAdmissionPolicy(config, options.admission, options.admissionScope),
      openAiSidecarAuth: options.openAiSidecarAuth === undefined
        ? captureExplicitOpenAiCallerAuth(req.headers, config) : options.openAiSidecarAuth,
      nativeCallerAuth: options.nativeCallerAuth === undefined
        ? captureExplicitOpenAiCallerAuth(req.headers, config) : options.nativeCallerAuth,
      callerDirectAuth: options.callerDirectAuth === undefined
        ? captureCallerDirectAuth(req.headers, config) : options.callerDirectAuth,
      // Capture before combo replay rebuilds the Request headers; children carry options.
      visionDescribeTerminal: options.visionDescribeTerminal === true
        || req.headers.get("x-opencodex-vision-describe") === "1",
      translatorBudget,
      accountLoad,
      // Once at ingress, spend observer included: a combo child inherits the parent's holder.
      sendBudget: options.sendBudget ?? createInferenceSendBudget(req, logCtx),
    }, (req, config, logCtx, options) => handleResponsesInner(req, config, logCtx, options, requestDispatchers));
    const response = advisoryTurnStateKey !== undefined || options.internalDecisionCall
      ? await withAdvisoryTurnStateKey(advisoryTurnStateKey, runRecovery)
      : await runRecovery();
    // The web-search and image loops report any abort of their pre-response wait as a 499. When the
    // lease was cut (not the caller), that 499 is the restart: answer it by the turn's receipt.
    const cutResponse = response.status === 499
      ? restartCutAnswer({ callerSignal: options.abortSignal ?? req.signal, cutSignal: turnCut.signal, receipt: dispatchReceipt, envelope: "openai" }) ?? response
      : response;
    const finalResponse = ownsBudget ? finalizeOwnedTranslatorBudget(cutResponse, translatorBudget, abortSignal) : cutResponse;
    if (!options.comboAttempt && (options.inboundWire ?? "responses") === "responses" && options.inboundTransport !== "websocket") {
      logCtx.outboundPrefixDelivery?.publish();
    }
    if (!accountLoad.lease) { release(); return finalResponse; }
    return finalizeAccountLease(finalResponse, release);
  } catch (error) {
    release();
    unlinkTurnCut();
    if (ownsBudget) translatorBudget.dispose();
    throw error;
  } finally {
    if (!options.comboInitialSend?.producerOwned) options.comboInitialSend?.permit.release();
  }
}
export async function handleComboResponses(
  req: Request,
  rawBody: unknown,
  comboId: string,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions & { translatorBudget: TranslatorBudget },
): Promise<Response> {
  // Each child relay binds the turn's lease and unbinds it when its stream ends; the lease is
  // released once nothing is bound. Hold it for the whole ladder so a refused child's relay
  // cannot settle the turn the next target still runs in ("turn already settled"). An accepted
  // child's stream is bound before this returns and keeps the lease until it ends.
  const ladder = new AbortController();
  registerTurn(ladder, options.turnAdmissionLease);
  try {
    return await executeComboResponses(req, rawBody, comboId, config, logCtx, options, requestDispatchers);
  } finally {
    if (options.turnAdmissionLease && "bindAbortController" in options.turnAdmissionLease) unregisterTurn(ladder);
  }
}
const requestDispatchers: ResponsesDispatchers = { handleResponses, handleComboResponses };
export { adapterNeedsForcedContinuation } from "./core-replay";
export {
  sidecarOutcomeRecorder, codexLogAccountId, usesCodexForwardPoolAuth, preAuthUpstreamHostCircuitKey,
  upstreamHostCircuitOpenResponse, shouldRetryCodexPoolAccountQuota, shouldRetryCodexScopedQuotaOnAlternate,
  shouldRetryCodexPoolAccountTransient, codexAccountGatedCanonicalWireModel, codexForwardTerminalOutcomeRecorder,
} from "./core-codex-account";
export { shouldAttemptOpaqueBlobRecovery } from "./core-opaque-recovery";
export { readDisplaySafeErrorText, decodeRequestErrorResponse, comboUnavailableResponse, clientCancelledResponse } from "./core-errors";
export type { ConsumedComboFailure, HandleResponsesOptions } from "./core-options";
export {
  sanitizedRetryAfter, consumeComboFailure, usageFromComboFailureText, createChildPassthroughCallbackGate,
  buildComboChildHeaders,
} from "./core-combo-failure";
export { UPSTREAM_JSON_BODY_READ_OPTIONS, linkAbortSignal } from "./core-lifetime";
export { poolCredentialRefreshIncompleteResponse } from "./core-auth";
export { applyServiceTierGate } from "./core-normalize";
export { DEFAULT_SHADOW_SOURCE_MODELS, isShadowSourceModel, shadowSourceModels } from "../../lib/shadow-call";
