import { accountUsageLimitPayload } from "../lib/messages-error-body";
import { hasResponseMediaType } from "../lib/http-response-semantics";
import { EncodedPrefixBody } from "../usage/outbound-prefix";
import { projectLocalModelRefusalLog } from "./request-log-failure-detail";
import { carryWorkflowRefusal } from "./workflow-refusal";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../lib/error-destination";
import { wasAccountAutoPaused } from "../lib/account-auto-pause-response";
import { permanentComboRefusal, usageLimitResponse } from "./responses/core-errors";
import { attachModelHolds, isUsageLimitCode, isUsageLimited, modelHoldsOf, nameModelHolds, unnamedUsageHold, usageLimitEvidence, type UsageLimitEvidence } from "../lib/usage-limit";
import { comboStreamHolds, providerUsageHolds } from "./responses/provider-usage-limit";
import { ownedChatErrorPayload, isProxyError, LOCAL_CHAT_ERROR_MESSAGES, markProxyError, proxyErrorPresentation } from "../lib/client-error-body";
import { NativeHarnessRefusal, nativeHarnessOnly, nativeHarnessVendorForName } from "../lib/native-harness";
import { deliverableResponsesJson } from "../responses/completion";
import { ChatCompletionsStreamError, ownedChatErrorResponse } from "../chat/outbound";
import type { FailureVerdictSink } from "../chat/failure-verdict";
/**
 * OpenAI Chat Completions inbound (/v1/chat/completions) for GitHub Copilot App
 * and other OpenAI-compatible clients.
 *
 * Ordinary openai-chat routes send directly on the Chat Completions wire. Routes
 * that need Responses-only behavior keep the Chat -> Responses -> Chat bridge.
 */
import { FORWARD_HEADERS } from "../adapters/openai-responses";
import { forwardedClientHeaderValueAllowed, GATEWAY_IDENTITY_HEADERS } from "../lib/provider-client-headers";
import {
  assertChatCompletionsRoutingBody,
  chatRawReasoningVisible,
  ChatCompletionsRequestError,
} from "../chat/inbound";
import { chatSettingsBody, chatToResponsesBody } from "../protocols/codecs/chat";
import { chatConversationToIr, chatIrRouteEvidence, withDirectChatConversation, type ChatIrConversation } from "../protocols/codecs/chat-ir";
import { antigravityDirectDeclineReason } from "./antigravity-direct-eligibility";
import { normalizeChatImageParts } from "../chat/image-parts";
import { chatHasInstructionImage } from "../adapters/claude-cli/instruction-images";
import {
  chatCompletionsErrorResponse,
  chatUsageLimitFailure,
  collectChatCompletion,
  isChatCompletionsStreamError,
  responsesJsonToChatCompletion,
  responsesSseToChatCompletionsSse,
} from "../chat/outbound";
import { ADVISOR_INTERNAL_CAPABILITY_HEADER, isInternalCallCapability } from "../lib/local-internal-call-capability";
import type { CapturedAdmissionPolicy } from "../types/admission-policy";
import { ADVISOR_ADMISSION_SCOPE_HEADER, decodeAdvisorAdmissionScope, ADVISOR_ADMISSION_POLICY_HEADER, readAdvisorAdmissionPolicy, SIDECAR_ADMISSION_POLICY_HEADER, SIDECAR_INTERNAL_CAPABILITY_HEADER } from "./advisor-admission-scope";
import {
  captureAdmissionPolicy, captureSelfFetchCredentialPolicy, inheritAdmissionPolicy, intersectAdmissionPolicies, selfFetchHostPolicy,
} from "./capture-admission-policy";
import { classifyError, cyberPolicyErrorType, CYBER_POLICY_ERROR_CODE, isCyberPolicyCode, UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { redactSecretString } from "../lib/redact";
import { formatClientRetryAfter, resolveClientRetryAfter } from "../lib/retry-after";
import {
  applyReplayRefusalClientHeaders,
  isReplayRefusalCode,
  markResponseNonReplayable,
  isReplayRefusalResponse,
  REPLAY_REFUSAL_CLIENT_HEADERS,
  REPLAY_REFUSED_STATUS,
  retainReplayRefusal,
  isShutdownInterrupted,
  markShutdownInterrupted,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
  REASONING_LOOP_ERROR_CODE,
} from "../lib/upstream-retry";
import { estimateTokens } from "../lib/token-estimate";
import { AnthropicSecondaryInstanceUnavailableError, captureRouteStaticPolicy, NoEligiblePolicyCandidateError, UnknownRoutingPolicyError, routeModel } from "../router";
import { evidenceFromBody } from "../routing/request-evidence";
import { resolveWireProtocolOverride } from "./adapter-resolve";
import { resolveOpenCodeGoTransport } from "../providers/opencode-go-transport";
import {
  assignNativeLogConversationId,
  fillHermesLogConversationFallback,
  nativeLogConversationIdFromHeaders,
  getOrAllocateRequestSessionLane,
  linkRequestSessionLane,
} from "./request-log-conversation";
import type { OcxConfig } from "../types";
import { DecompressedBodyTooLargeError, logRequestBodyUploadTimeout, REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE, RequestBodyReadFaultError, RequestBodyUploadTimeoutError, UnsupportedContentEncodingError, readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { jsonUtf8Bytes } from "../lib/json-byte-size";
import {
  addFinalRequestLog,
  cacheDiagnosticsObserving,
  httpStatusForRequestLogTerminal,
  recordFirstOutput,
  recordRequestBodyRead,
  type RequestLogContext,
} from "./request-log";
import { createFinalRequestLog, type FinalRequestLog } from "./inference/final-log";
import { clientWireLogOf, clientWireOf } from "./inference/client-wire";
import { attachAdvisorReasoning } from "./inference/advisor-diagnostics";
import { directEncodersApply } from "./inference/client-encoder-delivery";
import { withRestartCutTail, chatTerminalRow, chatRequestLogTerminal, type ChatRowTerminal, isNativePassthroughSseResponse, responseWithDeferredRequestLog } from "./relay";
import { handleResponses } from "./responses";
import { mayApplyMainHardLockFallback } from "./responses/main-hard-lock-routing";
import { previewXaiOauthWireModel } from "./responses/core-normalize";
import { providerConsumesCallerAuthorization } from "../providers/caller-authorization";
import { captureExplicitOpenAiCallerAuth } from "../providers/openai-sidecar";
import { captureCallerDirectAuth } from "../providers/caller-authorization";
import type { AdmissionLease } from "../lib/admission";
import {
  admissionModelDeniedResponse, projectAdmissionModelDeniedLog,
  AdmissionModelDeniedError,
  DisabledModelError,
  MODEL_DISABLED,
  MODEL_NOT_ALLOWED_FOR_KEY,
  assertClientNamedModelEnabled,
  assertRouteAllowedByScope,
  resolveAdmissionModelScope,
} from "./admission-model-scope";
import { resolveContextPrincipal, type DataPlaneAdmission } from "./auth-cors";
import { tryClaimNativeMainProfileForTurn } from "../codex/native-main-admission";
import {
  createTranslatorBudget,
  finalizeTranslatorBudgetResponse,
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
} from "../lib/translator-budget";
import { createNativeChatComboSource, handleNativeChatCompletions, nativeChatDeclineReason } from "./chat-native";
import { upstreamWireForAdapter, type ProtocolReasonCode } from "../protocols/contract";
import { createProtocolEnvelope } from "../protocols/envelope";
import { featuresFromChatBody } from "../protocols/features";
import { credentialDomainFor } from "../protocols/opaque-state";
import { checkRepresentable, unrepresentableMessage } from "../protocols/guard";
import { requestPathForLane } from "../protocols/path";
import { resolveProtocolSettings } from "../protocols/settings";
import { markProtocolBlocked, markProtocolEntry, suppressProtocolTrace } from "../protocols/trace";
import { recordProtocolShadowPlan } from "../protocols/shadow-plan";
import { jsonCompletionSse } from "./chat-native-sse";
import { parseSyntheticRowId } from "./fast-row";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import { CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE, isCodexReserveHelperUnsupported } from "../codex/loopback-target";
import { applyDroidReasoningDefault, droidReasoningDefault, DROID_DEFAULT_EFFORT_HEADER } from "./droid-reasoning-default";
import { requestWorkload } from "./request-attribution";
import { dispatchReceiptOf, linkTurnCancellation } from "./lifecycle";
import { restartCutAnswer } from "./restart-cut-answer";

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function routingPolicyRefusalMessage(kind: "unknown" | "unavailable", model: ClientFacingModelLabel): string {
  return kind === "unknown" ? `Unknown routing policy: ${clientFacingModelText(model)}`
    : `No eligible candidates for policy profile: ${clientFacingModelText(model)}`;
}
async function readChatBody(req: Request, budget: TranslatorBudget, maxBytes: number, onRead: (wireBytes: number) => void): Promise<unknown> {
  try {
    return await readJsonRequestBody(req, budget, maxBytes, onRead);
  } catch (err) {
    if (isTranslatorBudgetExceededError(err) || err instanceof RequestBodyUploadTimeoutError || err instanceof RequestBodyReadFaultError) throw err;
    throw new ChatCompletionsRequestError(err instanceof DecompressedBodyTooLargeError || err instanceof UnsupportedContentEncodingError ? err.message : "Invalid JSON body");
  }
}

export async function handleChatCompletions(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  logIds?: {
    requestId: string; start: number; turnAdmissionLease?: AdmissionLease; admission?: DataPlaneAdmission;
    advisorAdmissionPolicy?: CapturedAdmissionPolicy;
    suppressProtocolTrace?: boolean;
  },
): Promise<Response> {
  if (logIds?.suppressProtocolTrace) suppressProtocolTrace(logCtx);
  // Set before routing so pre-dispatch refusals stay correlated. A Hermes-only id is marked as a
  // fallback, so a native id resolved later on the Responses bridge still replaces it.
  assignNativeLogConversationId(logCtx, nativeLogConversationIdFromHeaders(req.headers));
  fillHermesLogConversationFallback(logCtx, req.headers);
  const translatorBudget = createTranslatorBudget();
  const finalLog = createFinalRequestLog(logIds, logCtx);
  try {
    let response = await handleChatCompletionsWithBudget(req, config, logCtx, translatorBudget, finalLog, logIds);
    if (isInternalCallCapability(req.headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER))) response = attachAdvisorReasoning(response, logCtx);
    return finalizeTranslatorBudgetResponse(
      response,
      translatorBudget,
      req.signal,
      logCtx.outboundPrefixDelivery?.publishEncoding(response.ok),
    );
  } catch (error) {
    logCtx.outboundPrefixDelivery?.finish(false);
    translatorBudget.dispose();
    if (isTranslatorBudgetExceededError(error)) {
      finalLog.finish(502, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(502, "upstream translation buffer exceeded the safe limit", "upstream_error", "translation_buffer_limit");
    }
    if (isChatCompletionsStreamError(error)) {
      finalLog.finish(error.status, { closeReason: "non_stream" });
      return error.toResponse();
    }
    throw error;
  }
}

async function handleChatCompletionsWithBudget(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  translatorBudget: TranslatorBudget,
  finalLog: FinalRequestLog,
  logIds?: {
    requestId: string; start: number; turnAdmissionLease?: AdmissionLease; admission?: DataPlaneAdmission;
    advisorAdmissionPolicy?: CapturedAdmissionPolicy;
  },
): Promise<Response> {
  const advisorInternal = isInternalCallCapability(req.headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER));
  const sidecarInternal = isInternalCallCapability(req.headers.get(SIDECAR_INTERNAL_CAPABILITY_HEADER));
  const callerPolicy = advisorInternal
    ? readAdvisorAdmissionPolicy(req.headers.get(ADVISOR_ADMISSION_POLICY_HEADER), req.headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER))
    : readAdvisorAdmissionPolicy(req.headers.get(SIDECAR_ADMISSION_POLICY_HEADER), req.headers.get(SIDECAR_INTERNAL_CAPABILITY_HEADER));
  const decodedScope = advisorInternal
    ? decodeAdvisorAdmissionScope(req.headers.get(ADVISOR_ADMISSION_SCOPE_HEADER))
    : undefined;
  // Only a validated internal hop gets its presented credential resolved; loopback admission for
  // every other caller is untouched. An unknown credential fails closed (#7894).
  const selfFetchPolicy = callerPolicy ? captureSelfFetchCredentialPolicy(req, config) : undefined;
  if ((advisorInternal || sidecarInternal) && (!callerPolicy || selfFetchPolicy === null
    || advisorInternal && req.headers.has(ADVISOR_ADMISSION_SCOPE_HEADER) && !decodedScope)) {
    // Refused requests still own a final log row like every other early rejection.
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 403, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(403, "invalid inherited advisor admission scope", "permission_error", MODEL_NOT_ALLOWED_FOR_KEY);
  }
  // The listener snapshot was captured at authentication; internal hops add the policy of the
  // credential they selected (which loopback admission never read) and their frozen registration.
  const listenerPolicy = logIds?.advisorAdmissionPolicy ?? captureAdmissionPolicy(config, logIds?.admission);
  const hostPolicy = selfFetchPolicy ? selfFetchHostPolicy(listenerPolicy, selfFetchPolicy, logIds?.admission) : listenerPolicy;
  const advisorAdmissionPolicy = callerPolicy ? intersectAdmissionPolicies(hostPolicy, callerPolicy) : hostPolicy;
  const admission = callerPolicy ? inheritAdmissionPolicy(logIds?.admission, advisorAdmissionPolicy) : logIds?.admission;
  const inheritedAdmissionScope = callerPolicy ? advisorAdmissionPolicy.modelScope : undefined;
  let chatBody: Rec;
  try {
    const rawBody = await readChatBody(req, translatorBudget, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes), wireBytes => recordRequestBodyRead(logCtx, wireBytes));
    assertChatCompletionsRoutingBody(rawBody);
    // Normalize foreign image shapes BEFORE routing. isNativeChatRouteEligible below
    // decides the pipeline from the image parts it can see, and the native path then
    // forwards this body as-is, so both must observe the same parts. A body with no
    // foreign image part is returned by reference and stays byte-identical.
    chatBody = normalizeChatImageParts(rawBody);
  } catch (err) {
    if (err instanceof RequestBodyUploadTimeoutError) {
      logRequestBodyUploadTimeout("chat-completions", err, logCtx, logIds?.requestId);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 408, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(408, REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE, "request_timeout", "request_timeout");
    }
    const overflow = isTranslatorBudgetExceededError(err);
    const status = overflow ? 413 : err instanceof ChatCompletionsRequestError ? 400 : 500;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(
      status,
      overflow ? "request translation buffer exceeded the safe limit" : err instanceof Error ? err.message : String(err),
      overflow ? "request_too_large" : undefined,
      overflow ? "translation_buffer_limit" : undefined,
    );
  }

  const requestedModel = chatBody.model as string;
  const { fastRow, effortRow } = parseSyntheticRowId(requestedModel, config);
  const droidDefaultEffort = effortRow
    ? undefined
    : droidReasoningDefault(req.headers.get(DROID_DEFAULT_EFFORT_HEADER), chatBody);
  // Read the caller's delivery choice before any generation default (Droid effort) is written.
  const rawReasoningVisible = chatRawReasoningVisible(chatBody);
  if (effortRow) chatBody.model = effortRow.baseId;
  if (fastRow) {
    chatBody.model = fastRow.baseId;
    // A caller intent; decideTier rules on it downstream. Unlike an effort row this does NOT
    // block the native-chat shortcut below: native chat carries service_tier itself and runs
    // the same policy, so blocking it would degrade the request for no reason.
    chatBody.service_tier = "priority";
  }
  const stream = chatBody.stream === true;
  // Best-effort Grok attribution: the managed fence stamps this header on every model
  // it registers (extra_headers, sent verbatim by upstream Grok). Dashboard usage
  // bucketing only — never an auth or billing signal.
  if (req.headers.get("x-opencodex-grok") === "1") logCtx.surface = "grok";
  let callerAuthorizationRoute = false;
  let routeMayChangeCredentialDomain = false;
  let settledRoute: ReturnType<typeof routeModel> | null = null;
  let chatNativeRoute: ReturnType<typeof routeModel> | null = null;
  // Why the native Chat lane was not taken; stays `unknown-model` when routing threw.
  let nativeDecline: ProtocolReasonCode | undefined = "unknown-model";
  try {
    const route = routeModel(config, chatBody.model as string, evidenceFromBody(chatBody));
    // Preserve the routed destination for Go recognition, then settle the wire before
    // deriving protocol-scoped affinity. Recognition must not inspect the flipped adapter.
    const routedProvider = route.provider;
    route.staticPolicy = captureRouteStaticPolicy(
      route.providerName, route.modelId, routedProvider, route.staticPolicy.effectiveAlias, "chat",
    );
    // The native Chat lane never reaches the Responses admission, so a switched-off row is refused
    // here. Advisor and sidecar calls carry a verified capability and name the operator's own model.
    if (!advisorInternal && !sidecarInternal) assertClientNamedModelEnabled(config, clientFacingModelLabel(requestedModel), route, chatBody.model as string);
    // Native Chat must check its own destination; translated xAI OAuth turns
    // preview the billed Fast lane before their final Responses scope check.
    assertRouteAllowedByScope(inheritedAdmissionScope ?? resolveAdmissionModelScope(config, logIds?.admission), clientFacingModelLabel(requestedModel), {
      providerName: route.providerName,
      modelId: previewXaiOauthWireModel({ options: {
        serviceTier: typeof chatBody.service_tier === "string" ? chatBody.service_tier : undefined,
      } }, route, config, "chat"),
    });
    const wireProvider = resolveWireProtocolOverride(route.providerName, route.modelId, routedProvider, "chat", route.staticPolicy);
    route.provider = resolveOpenCodeGoTransport(
      wireProvider,
      getOrAllocateRequestSessionLane(req),
      routedProvider,
    );
    if (!route.combo && route.routeKind !== "policy"
      && !mayApplyMainHardLockFallback(config, String(chatBody.model ?? ""))) {
      applyDroidReasoningDefault(chatBody, droidDefaultEffort, { provider: route.provider, modelId: route.modelId });
    }
    logCtx.model = route.modelId;
    logCtx.providerAdapter = route.provider.adapter;
    logCtx.requestedModel = requestedModel;
    if (route.routeReason === "model-alias" || route.modelId !== requestedModel && requestedModel.includes("/")) logCtx.requestedAlias = requestedModel;
    logCtx.provider = route.providerName;
    logCtx.routeDecision = route.routeDecision;
    settledRoute = route;
    routeMayChangeCredentialDomain = route.combo !== undefined || route.routeKind === "policy"
      || route.credentialDomainRewrite === true;
    callerAuthorizationRoute = !routeMayChangeCredentialDomain
      && providerConsumesCallerAuthorization(route.provider);
    if (route.provider.adapter === "cursor" || route.provider.adapter === "kiro") {
      const parts: string[] = [];
      if (chatBody.messages !== undefined) parts.push(JSON.stringify(chatBody.messages));
      if (chatBody.tools !== undefined) parts.push(JSON.stringify(chatBody.tools));
      logCtx.usageLogInputTokens = Math.max(1, estimateTokens(parts.join("\n"), requestedModel));
    }
    // Combos must enter the Responses routing path so child selection, forced default
    // effort, failover, and per-attempt telemetry run before any native Chat send.
    nativeDecline = route.combo ? "combo-or-policy-route"
      : effortRow ? "effort-row"
      : nativeChatDeclineReason(route, chatBody, config);
    if (nativeDecline === undefined) {
      chatNativeRoute = route;
      // Reserve an input estimate for spend without recording it as usage: native Chat attempts
      // keep the provider-reported counts, as they did before the reservation existed.
      if (logCtx.usageLogInputTokens === undefined) {
        const parts = [JSON.stringify(chatBody.messages ?? [])];
        if (chatBody.tools !== undefined) parts.push(JSON.stringify(chatBody.tools));
        logCtx.spendInputEstimateTokens = Math.max(1, estimateTokens(parts.join("\n"), requestedModel));
      }
      const outputCeiling = chatBody.max_completion_tokens ?? chatBody.max_tokens;
      if (typeof outputCeiling === "number" && outputCeiling > 0) {
        logCtx.spendOutputCeilingTokens = Math.trunc(outputCeiling);
      }
    }
  } catch (err) {
    if (err instanceof AnthropicSecondaryInstanceUnavailableError) {
      logCtx.requestedModel = requestedModel;
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 401, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(401, err.message, "authentication_error");
    }
    if (err instanceof AdmissionModelDeniedError) {
      logCtx.requestedModel = requestedModel;
      projectAdmissionModelDeniedLog(err, logCtx);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 403, { closeReason: "non_stream" });
      return admissionModelDeniedResponse(err);
    }
    if (err instanceof DisabledModelError) {
      logCtx.requestedModel = requestedModel;
      projectLocalModelRefusalLog(logCtx, clientFacingModelLabel(requestedModel));
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 404, { closeReason: "non_stream" });
      const refusal = chatCompletionsErrorResponse(404, err.message, "invalid_request_error", MODEL_DISABLED);
      markResponseNonReplayable(refusal);
      return refusal;
    }
    if (err instanceof UnknownRoutingPolicyError) {
      logCtx.requestedModel = requestedModel;
      const clientModel = clientFacingModelLabel(requestedModel);
      projectLocalModelRefusalLog(logCtx, clientModel);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 404, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(404, routingPolicyRefusalMessage("unknown", clientModel), "invalid_request_error");
    }
    if (err instanceof NoEligiblePolicyCandidateError) {
      logCtx.routeDecision = err.trace;
      const clientModel = clientFacingModelLabel(requestedModel);
      projectLocalModelRefusalLog(logCtx, clientModel);
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 404, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(404, routingPolicyRefusalMessage("unavailable", clientModel), "invalid_request_error");
    }
    /* unknown model: let handleResponses shape the 404 */
  }

  // Off by default: under the legacy policy with `nativeChatCombos` off nothing below is built
  // and the request is unchanged. An effort row keeps its effort on the Responses body only, so
  // its combo stays on the bridge.
  const protocolSettings = resolveProtocolSettings(config);
  const nativeChatCombos = protocolSettings.rollout.nativeChatCombos
    && settledRoute?.combo !== undefined && !effortRow;
  // Antigravity direct lane (off by default): the conversation is decoded straight into the IR
  // and the answer is encoded straight into Chat, with no internal Responses body either way.
  const antigravityDecline = settledRoute && !chatNativeRoute
    ? antigravityDirectDeclineReason(settledRoute, chatBody, config, { cacheDiagnostics: cacheDiagnosticsObserving() })
    : undefined;
  const directRoute = settledRoute && !chatNativeRoute && antigravityDecline === undefined ? settledRoute : null;
  // Asked about the target that sent the refusal: a combo re-picks its target at dispatch.
  const usageHolds = (evidence: UsageLimitEvidence) => {
    const holds = providerUsageHolds(config, logCtx.spendPoolId ?? settledRoute?.providerName ?? "",
      logCtx.activeAttempt?.model ?? settledRoute?.modelId ?? "", evidence, undefined, settledRoute?.codexAccountId);
    return settledRoute?.combo ? comboStreamHolds(holds) : holds;
  };
  const envelope = protocolSettings.unrepresentable === "reject" || nativeChatCombos
    ? createProtocolEnvelope({ inbound: "chat", body: chatBody, translatorBudget })
    : undefined;
  // Combo and policy children are judged per candidate (PF-07); an unknown model has no route.
  if (envelope && settledRoute && !settledRoute.combo && settledRoute.routeKind !== "policy") {
    const verdict = checkRepresentable({
      inbound: "chat",
      requestPath: chatNativeRoute
        ? requestPathForLane("chat", "native", "chat")
        : requestPathForLane("chat", directRoute ? "direct" : "bridge", upstreamWireForAdapter(settledRoute.provider.adapter)),
      features: envelope.features(),
      policy: "reject",
    });
    if (!verdict.ok) {
      markProtocolBlocked(logCtx, { inbound: "chat", reasonCodes: verdict.reasonCodes, features: verdict.features });
      logCtx.errorCode = "unsupported_feature";
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
      return chatCompletionsErrorResponse(400, unrepresentableMessage(verdict.features), "invalid_request_error", "unsupported_feature");
    }
  }
  markProtocolEntry(logCtx, {
    inbound: "chat",
    lane: chatNativeRoute ? "native" : directRoute ? "direct" : "bridge",
    reasonCodes: [
      ...(!chatNativeRoute && !directRoute && nativeDecline ? [nativeDecline] : []),
      // Only a decline that says something about this route: with the switch off or a
      // non-Antigravity target the path reason already explains the bridge.
      ...(antigravityDecline && antigravityDecline !== "rollout-disabled" && antigravityDecline !== "not-migrated"
        ? [antigravityDecline]
        : []),
    ],
    features: envelope ? () => envelope.features() : () => featuresFromChatBody(chatBody),
  });
  recordProtocolShadowPlan(logCtx, config, { inbound: "chat", model: requestedModel });
  const reservedVendor = settledRoute && !settledRoute.combo && settledRoute.routeKind !== "policy"
    ? nativeHarnessVendorForName(settledRoute.providerName)
    : undefined;
  if (reservedVendor && nativeHarnessOnly()) {
    const refusal = new NativeHarnessRefusal(reservedVendor);
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
    return markProxyError(chatCompletionsErrorResponse(400, refusal.message, "invalid_request_error"));
  }
  if (chatNativeRoute) {
    return handleNativeChatCompletions({
      req,
      config,
      logCtx,
      ...(logIds ? { logIds } : {}),
      route: chatNativeRoute,
      chatBody,
      requestedModel,
      requestedStream: stream,
      translatorBudget,
    });
  }

  let internalBody: Rec;
  let directConversation: ChatIrConversation | undefined;
  try {
    // Validate the full Chat boundary after routing. Native Chat keeps `chatBody` as
    // its wire source; this Responses projection is used only by the fallback path.
    // The direct lane validates the same boundary while decoding the conversation into the IR,
    // and sends the core only the request settings.
    if (directRoute) {
      directConversation = chatConversationToIr(chatBody, chatBody.model as string);
      // Unlike the bridge body below, the settings-only projection does not contain the
      // conversation. Account for the retained IR itself before an adapter materializes it
      // again; reasoning placeholders can be larger than the source Chat message.
      translatorBudget.chargeRetained(
        Buffer.byteLength(JSON.stringify(directConversation), "utf8"),
        { kind: "request_copies" },
      );
      internalBody = chatSettingsBody(chatBody);
    } else {
      internalBody = chatToResponsesBody(chatBody, {
        // #7429: only a route that is and stays first-party Anthropic may receive signed thinking
        // a Chat client returns; a combo, policy or rewritten route resolves its target later.
        acceptAnthropicReasoningSignatures: settledRoute !== null && !routeMayChangeCredentialDomain
          && settledRoute.provider.adapter === "anthropic"
          && credentialDomainFor(settledRoute.provider)?.firstPartyAnthropic === true,
      });
    }
    if (effortRow) {
      internalBody.reasoning = {
        ...(isRec(internalBody.reasoning) ? internalBody.reasoning : {}),
        effort: effortRow.effort,
      };
    }
  } catch (err) {
    const overflow = isTranslatorBudgetExceededError(err);
    const status = overflow ? 413 : err instanceof ChatCompletionsRequestError ? 400 : 500;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(
      status,
      overflow ? "request translation buffer exceeded the safe limit" : err instanceof Error ? err.message : String(err),
      overflow ? "request_too_large" : undefined,
      overflow ? "translation_buffer_limit" : undefined,
    );
  }

  // Routed adapters only support streamed turns; always stream internally and fold
  // for non-streaming clients. Native Chat uses the caller's original stream bit.
  internalBody.stream = true;
  if (settledRoute?.provider.adapter === "openai-responses") {
    // The proxy never wants upstream-side retention for a translated Chat turn, so
    // store stays pinned for every Responses route.
    //
    // The sampling and output-cap restrictions used to be applied here too, keyed on
    // the adapter string. That was wrong twice over. Seven providers share this
    // adapter (openai, openai-apikey, meta-model, meta-muse, zai,
    // zhipu-bigmodel-responses, volcengine-agent-plan), so a generic key gateway lost
    // controls it accepts. And settledRoute is the route settled at INGRESS: a combo
    // or policy route resolves its concrete child later in the Responses pipeline, so
    // deciding here mutates shared intent before the real target is known — a
    // canonical-first combo that falls back to a key gateway had already lost the
    // caller's controls, while a non-canonical-first combo that falls back to
    // canonical still shipped them.
    //
    // Canonical-backend sanitization now happens at the final outgoing body in
    // src/adapters/openai-responses.ts, where the concrete provider is known.
    internalBody.store = false;
  } else if (internalBody.store === undefined) {
    internalBody.store = false;
  }
  if (settledRoute && !settledRoute.combo && settledRoute.routeKind !== "policy"
    && !mayApplyMainHardLockFallback(config, String(internalBody.model ?? ""))
    && internalBody.reasoning !== undefined) {
    const { stripEmptyLadderEffort, supportedLadderFor } = await import("./effort-policy");
    const ladder = supportedLadderFor({ provider: settledRoute.provider, modelId: settledRoute.modelId });
    const next = stripEmptyLadderEffort(internalBody.reasoning, ladder);
    if (next === undefined) delete internalBody.reasoning;
    else internalBody.reasoning = next;
  }

  const visionDescribeTerminal = req.headers.get("x-opencodex-vision-describe") === "1";
  // Terminal advisor marker: the advisor sidecar's own loopback consultation re-enters through
  // this surface. The bridge rebuilds headers from the FORWARD_HEADERS allowlist, which would
  // drop the raw marker header — so the fact is detected here and carried as an option flag
  // (same structure as the vision-describe fence above, depth cap 1).
  //
  // The header value is NOT evidence by itself: any external caller can send it, and the peer
  // address proves nothing (Docker/WSL/tunnels/port-forwarding end on loopback). Internal
  // authority comes from a process-owned capability minted at random per process and compared in
  // constant time, so a forged header — or a token captured from an older process — is treated
  // as an ordinary external request.
  // Concrete helper targets must fail before optional stored-main credential enrichment.
  // Unresolved combos are checked after their concrete child route is selected in Responses.
  if (settledRoute && !settledRoute.combo && isCanonicalOpenAiForwardProvider(settledRoute.provider)
    && isCodexReserveHelperUnsupported(config, settledRoute.modelId, logIds?.admission, visionDescribeTerminal)) {
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, 400, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(400, CODEX_RESERVE_HELPER_UNSUPPORTED_MESSAGE, "invalid_request_error");
  }
  const nativeCallerAuth = captureExplicitOpenAiCallerAuth(req.headers, config);
  // Caller-owned only: stored-main enrichment below is sidecar authority, never Direct authority.
  const callerDirectAuth = captureCallerDirectAuth(req.headers, config);
  let openAiSidecarAuth = nativeCallerAuth;
  const headers = new Headers({ "content-type": "application/json" });
  // Internal bridge metadata; the Go resolver scopes and hashes it before upstream use.
  const openCodeSession = req.headers.get("x-opencode-session");
  if (openCodeSession) headers.set("x-opencode-session", openCodeSession);
  for (const name of FORWARD_HEADERS) {
    if (routeMayChangeCredentialDomain && (name === "authorization" || name === "chatgpt-account-id")) continue;
    if (name === "authorization" && !callerAuthorizationRoute) continue;
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  for (const name of GATEWAY_IDENTITY_HEADERS) {
    const value = req.headers.get(name);
    if (value && forwardedClientHeaderValueAllowed(name, value)) headers.set(name, value);
  }
  headers.set("x-user-id", requestWorkload(req, admission?.attribution));
  // Existing primary enrichment stays on non-caller-auth routes. Caller-auth routes defer
  // optional stored sidecar auth until the final helper plan actually needs it.
  if (!callerAuthorizationRoute) {
    // This enrichment is optional for routed/non-main providers. If native main
    // is fenced, omit it and let auth-context reject only a final physical-main
    // selection while healthy pool/provider routes continue.
    const isCanonicalPool = settledRoute && isCanonicalOpenAiForwardProvider(settledRoute.provider)
      && settledRoute.codexAccountMode === "pool";
    if (!isCanonicalPool && tryClaimNativeMainProfileForTurn(logIds?.turnAdmissionLease)) {
      try {
        const { getMainAccountToken } = await import("../codex/main-account");
        const token = getMainAccountToken();
        if (token) {
          const mainHeaders = new Headers({ authorization: `Bearer ${token.accessToken}`, "chatgpt-account-id": token.chatgptAccountId });
          openAiSidecarAuth ??= captureExplicitOpenAiCallerAuth(mainHeaders, config);
          if (!callerAuthorizationRoute && !routeMayChangeCredentialDomain) {
            headers.set("authorization", `Bearer ${token.accessToken}`);
            headers.set("chatgpt-account-id", token.chatgptAccountId);
          }
        }
      } catch {
        /* optional */
      }
    }
  }

  let internalBodyBytes: number;
  try {
    internalBodyBytes = jsonUtf8Bytes(internalBody);
    translatorBudget.chargeRetained(internalBodyBytes, { kind: "request_copies" });
  } catch (err) {
    const overflow = isTranslatorBudgetExceededError(err);
    const status = overflow ? 413 : 500;
    if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, { closeReason: "non_stream" });
    return chatCompletionsErrorResponse(
      status,
      overflow ? "request translation buffer exceeded the safe limit" : err instanceof Error ? err.message : String(err),
      overflow ? "request_too_large" : undefined,
      overflow ? "translation_buffer_limit" : undefined,
    );
  }
  const internalReq = new Request("http://localhost/v1/responses", {
    method: "POST",
    headers,
  });
  linkRequestSessionLane(req, internalReq);

  const finalizeNativeLog = finalLog.finish;
  // A named Chat terminal can precede the payload-type terminal awaited by the native reader.
  const projectionSource = new AbortController();
  let namedOutcome: ChatRowTerminal | undefined;
  const finishRow = ({ terminalStatus, status, originStatus, terminalFacts }: ChatRowTerminal) => {
    if (originStatus !== undefined) finalLog.noteOriginStatus(originStatus);
    finalizeNativeLog(status, { terminalStatus, terminalFacts, closeReason: "terminal" });
  };
  const finishNamed = (row: ChatRowTerminal) => {
    finishRow(row);
    projectionSource.abort();
  };
  // The lease cut is not the caller's signal: read it from here so the buffered answer follows the
  // turn's receipt instead of a transport 502 (restart-cut-answer.ts).
  const turnCut = new AbortController();
  linkTurnCancellation(turnCut, logIds?.turnAdmissionLease);
  const restartCutOf = () => restartCutAnswer({ callerSignal: req.signal, cutSignal: turnCut.signal,
    receipt: dispatchReceiptOf(logIds?.turnAdmissionLease), envelope: "openai" });
  const upstream = await handleResponses(internalReq, config, logCtx, {
    clientModelLabel: clientFacingModelLabel(requestedModel),
    openAiSidecarAuth,
    allowStoredOpenAiSidecarAuth: !!(callerAuthorizationRoute && settledRoute
      && !isCanonicalOpenAiForwardProvider(settledRoute.provider)),
    nativeCallerAuth,
    callerDirectAuth,
    ...(logIds?.turnAdmissionLease ? { turnAdmissionLease: logIds.turnAdmissionLease } : {}),
    // #1686: the Chat surface translates its body and replays here, so the admission fact has
    // to ride along or a bearer-admitted Chat caller would still be refused by Direct.
    ...(admission ? { admission } : {}),
    advisorAdmissionPolicy,
    // The bridge request carries no caller credential, so resolve the replay principal here.
    replayPrincipal: { clientPrincipalId: resolveContextPrincipal(req, config, logIds?.admission) },
    abortSignal: req.signal,
    chatProjectionDone: projectionSource.signal,
    // Body is Responses-shaped by now, but the client spoke Chat Completions.
    inboundWire: "chat",
    preParsedBody: internalBody,
    preParsedBodyBytes: internalBodyBytes,
    preParsedBodyCharged: true,
    chatInstructionImage: chatHasInstructionImage(chatBody),
    chatRawReasoningVisible: rawReasoningVisible,
    // A Chat caller may send an explicit empty `tools` array — a deny-all declaration the
    // translation drops along with the whole catalog. Carried separately so the
    // undeclared-tool guard can still enforce it; absent/partial catalogs stay deferred.
    clientDeclaredEmptyToolCatalog: Array.isArray(chatBody.tools) && chatBody.tools.length === 0,
    ...((settledRoute?.combo || settledRoute?.routeKind === "policy"
      || mayApplyMainHardLockFallback(config, String(internalBody.model ?? ""))) && droidDefaultEffort
      ? { droidDefaultEffort }
      : {}),
    // PF-07: the combo sends eligible candidates natively from this envelope.
    ...(envelope && nativeChatCombos ? {
      protocolSource: createNativeChatComboSource({
        req, config, envelope, requestedModel, requestedStream: stream, translatorBudget,
        workflowRefusalContext: logCtx,
        // Children run without logIds; the request's admission rides the source so their
        // replay scope resolves the same caller principal as every other surface.
        ...(admission ? { admission } : {}),
      }),
    } : {}),
    // Terminal vision-describe marker (roadmap 180): the bridge rebuilds
    // headers from the FORWARD_HEADERS allowlist, which would drop the raw
    // header — so the fact is detected here and carried as an option flag.
    ...(visionDescribeTerminal ? { visionDescribeTerminal: true } : {}),
    ...(advisorInternal ? { advisorInternal: true } : {}),
    ...(sidecarInternal ? { sidecarInternal: true } : {}),
    ...(inheritedAdmissionScope ? { admissionScope: inheritedAdmissionScope } : {}),
    translatorBudget,
    ...(logIds ? { onFirstOutput: () => recordFirstOutput(logCtx, logIds.start) } : {}),
    onNativePassthroughTerminal: origin => {
      const originStatus = httpStatusForRequestLogTerminal(origin, logCtx);
      finishRow(chatRequestLogTerminal(logCtx, origin, originStatus));
    },
    onNativePassthroughCancel: () => {
      if (namedOutcome === undefined || req.signal.aborted) finalizeNativeLog(499, { closeReason: "client_cancel" });
    },
    // The direct lane answers through the direct encoder whatever `directEncoders` says: the
    // point of the lane is that neither direction passes through the internal Responses body.
    ...(directRoute && directConversation
      ? {
        clientEncoder: { protocol: "chat" as const, stream, model: requestedModel, usageHolds, requestLane: "direct" as const },
        directRequest: {
          protocol: "chat" as const,
          providerName: directRoute.providerName,
          modelId: directRoute.modelId,
          evidence: chatIrRouteEvidence(directConversation),
          decode: base => withDirectChatConversation(base, chatBody, directConversation!),
          bridgeConversation: () => {
            const bridge = chatToResponsesBody(chatBody);
            return {
              input: bridge.input,
              ...(bridge.instructions !== undefined ? { instructions: bridge.instructions } : {}),
              ...(bridge.tools !== undefined ? { tools: bridge.tools } : {}),
            };
          },
        },
      }
      : directEncodersApply(config, settledRoute)
        ? { clientEncoder: { protocol: "chat" as const, stream, model: requestedModel, usageHolds } }
        : {}),
  }).finally(() => {
    if (internalBodyBytes > 0) {
      translatorBudget.releaseRetained(internalBodyBytes, { kind: "request_copies" });
      internalBodyBytes = 0;
    }
    translatorBudget.releaseObservedRequestCopies();
  });
  // Already in the Chat wire: no conversion. A direct-encoder body (PF-09) reports its own log
  // facts to the deferred request log. A native combo child (PF-07) carries none: its row is
  // written by the terminal callbacks above, and the deferred log's Responses-shaped inspector
  // would misread a Chat stream, so of those only a refusal is wrapped.
  if (clientWireOf(upstream) === "chat") {
    if (!logIds || (upstream.ok && !clientWireLogOf(upstream))) return upstream;
    return responseWithDeferredRequestLog(upstream, logIds.requestId, logIds.start, logCtx);
  }

  // Rewrite non-2xx before deferred logging so /api/logs records the client-facing status
  // (e.g. cyber_policy remapped from a passthrough 5xx to HTTP 400).
  if (!upstream.ok) {
    let message = `upstream error (${upstream.status})`;
    let upstreamCode: string | null | undefined;
    let upstreamType: string | undefined;
    let usageRecord: Record<string, unknown> = {};
    try {
      const text = await upstream.text();
      try {
        const parsed = JSON.parse(text) as {
          error?: { message?: string; type?: string; code?: string | null } | string;
          message?: string;
          type?: string;
          code?: string | null;
        };
        const nested = typeof parsed?.error === "object" && parsed.error ? parsed.error : undefined;
        const flat = typeof parsed?.error === "string" ? parsed.error : parsed?.message;
        const rawFallback = text
          ? `upstream error (${upstream.status}): ${redactSecretString(text).slice(0, 400)}`
          : message;
        const upstreamMessage = nested?.message || flat;
        message = upstreamMessage
          ? redactSecretString(upstreamMessage).slice(0, 500)
          : rawFallback;
        usageRecord = nested ?? parsed;
        const structuredType = nested?.type ?? parsed.type;
        const structuredCode = nested?.code ?? parsed.code;
        if (typeof structuredType === "string") upstreamType = structuredType;
        if (structuredCode === null || typeof structuredCode === "string") upstreamCode = structuredCode;
      } catch {
        if (text) message = `upstream error (${upstream.status}): ${redactSecretString(text).slice(0, 400)}`;
      }
    } catch { /* keep fallback */ }
    const usageEvidence = isUsageLimitCode(upstreamType) || isUsageLimitCode(upstreamCode) ? usageLimitEvidence(upstream.status, usageRecord, upstream.headers.get("retry-after")) : undefined;
    // A refusal with its own local wording (the main-account lock) shares the code, not the meaning.
    const holds = modelHoldsOf(upstream) ?? (usageEvidence && !proxyErrorPresentation(upstream) ? [unnamedUsageHold(usageEvidence.resetsAt)] : undefined);
    if (isUsageLimited(holds) && !isReplayRefusalResponse(upstream)) {
      const refusal = usageLimitResponse(nameModelHolds(holds, settledRoute?.providerName ?? "", settledRoute?.modelId ?? requestedModel));
      return logIds ? responseWithDeferredRequestLog(refusal, logIds.requestId, logIds.start, logCtx) : refusal;
    }
    const accountSpent = holds?.length === 0;
    const classified = classifyError(
      upstream.status,
      upstreamType
        ?? (upstream.status === 401 ? "authentication_error"
          : upstream.status === 429 ? "rate_limit_error"
          : upstream.status >= 500 ? "server_error"
          : "invalid_request_error"),
      message,
    );
    // The same verdict the native Chat surface reads, from the same two places: the response
    // this wrapper still holds, and the code a body kept through an intermediate formatter.
    // Not the status -- a refusal and a real rate limit are both 429, which is the whole
    // reason this surface used to report one as the other.
    const replayRefusal = isReplayRefusalResponse(upstream) || isReplayRefusalCode(upstreamCode);
    const permanentSelection = permanentComboRefusal(upstream, upstreamCode);
    if (permanentSelection) {
      classified.code = "combo_unavailable";
    } else if (isCyberPolicyCode(upstreamCode) || classified.code === CYBER_POLICY_ERROR_CODE) {
      classified.code = CYBER_POLICY_ERROR_CODE;
      classified.type = cyberPolicyErrorType(upstreamType);
    } else if (replayRefusal) {
      // 429 classifies as a rate limit, which already carries a code, so the empty-code branch
      // below could never restore this one -- the translated client was told the provider
      // throttled the turn, and handed a two-second wait to send it again.
      classified.code = UPSTREAM_RESET_REPLAY_REFUSED_CODE;
    } else if (upstreamCode === "server_shutdown") {
      // A forced restart that stopped the turn before any send: the explicit code, not capacity.
      classified.code = "server_shutdown";
    } else if (upstreamCode === REASONING_LOOP_ERROR_CODE) {
      classified.code = REASONING_LOOP_ERROR_CODE;
    } else if (upstreamCode === "claude_subscription_cooldown") {
      classified.code = "claude_subscription_cooldown";
      classified.type = "rate_limit_error";
    } else if (upstreamCode === "model_not_found") {
      // Structured model_not_found must win over classifyError's generic remaps.
      classified.code = "model_not_found";
      classified.type = "invalid_request_error";
    } else if (upstreamCode === UNDECLARED_TOOL_CALL_ERROR_CODE) {
      // The guard's deterministic refusal keeps its wire identity — same code the
      // streamed `response.failed` frame and the Anthropic surface carry.
      classified.code = UNDECLARED_TOOL_CALL_ERROR_CODE;
    } else if (upstreamCode !== undefined && upstreamCode !== null && classified.code == null) {
      classified.code = upstreamCode;
    }
    const status = isCyberPolicyCode(classified.code) ? 400
      : replayRefusal ? REPLAY_REFUSED_STATUS
      : upstream.status;
    const noRetry = permanentSelection || replayRefusal || upstreamCode === REASONING_LOOP_ERROR_CODE;
    const retryAfter = isCyberPolicyCode(classified.code) || noRetry
      ? undefined
      : resolveClientRetryAfter({
        status: upstream.status,
        message,
        upstreamRetryAfter: upstream.headers.get("retry-after"),
      });
    const legacyEnvelope = JSON.stringify({
      error: {
        message: classified.message,
        type: classified.type,
        param: null,
        code: classified.code,
      },
    });
    const localReason = logCtx.errorCode ?? (wasAccountAutoPaused(upstream) ? "credentials_paused" : undefined);
    const proxyAuthored = isProxyError(upstream) || LOCAL_CHAT_ERROR_MESSAGES.has(logCtx.errorCode ?? "");
    const rewritten = new Response(accountSpent && !replayRefusal ? JSON.stringify(accountUsageLimitPayload()) : proxyAuthored ? legacyEnvelope : JSON.stringify(ownedChatErrorPayload({ status, type: classified.type, code: classified.code,
      response: upstream, evidence: { status: upstream.status, type: upstreamType, code: upstreamCode ?? undefined, message },
      localReason,
      ...(isShutdownInterrupted(upstream) ? { contract: "shutdown_interrupted" as const } : {}),
    })), {
      status,
      headers: {
        "Content-Type": "application/json",
        ...(formatClientRetryAfter(retryAfter) ? { "Retry-After": formatClientRetryAfter(retryAfter)! } : {}),
        ...(noRetry ? REPLAY_REFUSAL_CLIENT_HEADERS : {}),
      },
    });
    if (replayRefusal) retainReplayRefusal(rewritten);
    if (isShutdownInterrupted(upstream)) markShutdownInterrupted(rewritten);
    carryWorkflowRefusal(upstream, rewritten);
    return logIds
      // Deferred logging re-wraps this response and carries the verdict with it.
      ? responseWithDeferredRequestLog(rewritten, logIds.requestId, logIds.start, logCtx, undefined, legacyEnvelope)
      : rewritten;
  }


  const isEventStream = hasResponseMediaType(upstream.headers, "text/event-stream");
  // JSON below has a bounded parser and a finish-once origin logger; do not tap its body twice.
  const response = logIds && isEventStream
    ? responseWithDeferredRequestLog(upstream, logIds.requestId, logIds.start, logCtx)
    : upstream;

  if (isEventStream && response.body) {
    const failureVerdictSink: FailureVerdictSink = {};
    const encoding = EncodedPrefixBody.forStream(logCtx, !stream);
    const chatSse = responsesSseToChatCompletionsSse(withRestartCutTail(response.body, { cutSignal: turnCut.signal, receipt: dispatchReceiptOf(logIds?.turnAdmissionLease), callerSignal: req.signal, wire: "converter" }), requestedModel, {
      translatorBudget, failureVerdictSink, proxyErrorContext: logCtx, encoding, usageHolds,
      ...(isNativePassthroughSseResponse(upstream) ? { onNamedTerminal: event => {
        namedOutcome = chatTerminalRow(event);
        // Buffered callers can still fail while folding; live callers already have their terminal batch.
        if (stream) finishNamed(namedOutcome);
      } } : {}),
    });
    if (stream) {
      // Stream failures surface as an error SSE frame then abort the body — never a
      // success completion that embeds `[error] ...` + clean [DONE].
      return new Response(chatSse, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }
    const finishCollected = (reply: Response) => {
      if (namedOutcome) finishNamed(reply.ok || failureVerdictSink.verdict ? namedOutcome
        : { terminalStatus: "failed", status: reply.status });
      return reply;
    };
    try {
      const completion = await collectChatCompletion(chatSse, requestedModel, translatorBudget, failureVerdictSink);
      return finishCollected(new Response(JSON.stringify(completion), { status: 200, headers: { "Content-Type": "application/json" } }));
    } catch (err) {
      const restartCut = restartCutOf();
      if (restartCut) return finishCollected(restartCut);
      // A collected spent allowance is answered like one refused before the stream.
      if (isChatCompletionsStreamError(err) && isUsageLimited(err.usageHolds)) return finishCollected(usageLimitResponse(err.usageHolds));
      return finishCollected(isChatCompletionsStreamError(err) ? err.toResponse(failureVerdictSink)
        : ownedChatErrorResponse(502, err instanceof Error ? err.message : String(err), "server_error"));
    }
  }

  // A translated JSON body (including synthesized SSE) has not reached the caller at upstream EOF.
  const jsonEncoding = EncodedPrefixBody.forStream(logCtx, true);
  const finishJson = (result: Response): Response => {
    finalizeNativeLog(result.status, {
      closeReason: "non_stream",
      ...(result.ok && logCtx.observedTerminalStatus === "incomplete" ? { terminalStatus: "incomplete" } : {}),
    });
    return result;
  };
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    // A live body the lease tracks errors when the restart cuts it: that is the restart, not a bad body.
    const restartCut = restartCutOf();
    if (restartCut) return finishJson(restartCut);
    return finishJson(ownedChatErrorResponse(502, "internal replay returned a non-JSON response", "server_error"));
  }
  const status = (json as Rec)?.status;
  if (logCtx.observedTerminalStatus === "completed") finalLog.noteOriginStatus(upstream.status);
  if (status !== "completed") jsonEncoding?.reader.finish(false);
  if (status === "failed") {
    const error = (json as { error?: { message?: string; type?: string; code?: string | null } }).error;
    const message = redactSecretString(error?.message ?? "upstream request failed");
    const usageLimit = chatUsageLimitFailure((error ?? {}) as Record<string, unknown>, requestedModel, usageHolds);
    if (usageLimit) {
      const { usageHolds: holds } = usageLimit.details;
      return finishJson(isUsageLimited(holds) ? usageLimitResponse(holds)
        : attachModelHolds(ownedChatErrorResponse(429, usageLimit.message, usageLimit.details.type, usageLimit.details.code, undefined, true), holds));
    }
    const classified = classifyError(502, error?.type ?? "server_error", message);
    if (error?.code === "translation_buffer_limit") {
      classified.code = "translation_buffer_limit";
      classified.type = "upstream_error";
    } else if (isCyberPolicyCode(error?.code) || classified.code === CYBER_POLICY_ERROR_CODE) {
      classified.code = CYBER_POLICY_ERROR_CODE;
      classified.type = cyberPolicyErrorType(error?.type);
    } else if (isReplayRefusalCode(error?.code)) {
      // The refusal can also arrive as a failed Responses envelope rather than a non-2xx.
      // Reporting that as the 502 below would invite the four resends the refusal prevents.
      classified.code = UPSTREAM_RESET_REPLAY_REFUSED_CODE;
    } else if (error?.code === REASONING_LOOP_ERROR_CODE) {
      classified.code = REASONING_LOOP_ERROR_CODE;
    } else if (error?.code === "model_not_found") {
      // Same deliberate preserve as the non-OK path: structured code beats generic classify.
      classified.code = "model_not_found";
      classified.type = "invalid_request_error";
    }
    if (isReplayRefusalCode(classified.code)) {
      const refusal = ownedChatErrorResponse(
        REPLAY_REFUSED_STATUS, message, classified.type, classified.code,
      );
      const headers = new Headers(refusal.headers);
      applyReplayRefusalClientHeaders(headers);
      return finishJson(retainReplayRefusal(
        new Response(refusal.body, { status: refusal.status, headers }),
      ));
    }
    return finishJson(ownedChatErrorResponse(
      classified.code === "translation_buffer_limit"
        ? 502
        : isCyberPolicyCode(classified.code) ? 400 : 502,
      message,
      classified.type,
      classified.code,
    ));
  }
  if (status !== "incomplete" && !deliverableResponsesJson(json)) {
    jsonEncoding?.reader.finish(false);
    return finishJson(ChatCompletionsStreamError.invalidCompletion().toResponse());
  }
  const completion = responsesJsonToChatCompletion(json, requestedModel, translatorBudget);
  const body = stream
    ? jsonCompletionSse(completion, requestedModel, translatorBudget)
    : JSON.stringify(completion);
  if (!stream) translatorBudget.chargeRetained(Buffer.byteLength(body) * 2, { kind: "live_transient" });
  return finishJson(new Response(jsonEncoding?.body(body) ?? body, {
    status: 200,
    headers: stream
      ? { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" }
      : { "Content-Type": "application/json" },
  }));
}
