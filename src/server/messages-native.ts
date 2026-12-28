import { attachModelHolds, nameModelHolds, unnamedUsageHold, usageLimitEvidence, type ModelHold } from "../lib/usage-limit";
import { httpStatusFromTerminalError } from "../lib/errors";
import { comboStreamHolds, providerUsageHolds, refusalUsageHolds } from "./responses/provider-usage-limit";
import { MessagesSseFrameContext, messagesSseEchoRenamedError, messagesSseFrameHooks } from "../lib/messages-sse-error-presentation";
import { createMessagesSseErrorFilter } from "./messages-sse-error-filter";
import type { MessagesFailureVerdictSink } from "../claude/failure-verdict";
import { isRec, type Rec } from "../claude/inbound-records";
import { observeNativePromptCacheSend, confirmNativePromptCachePrefill, observeNativePromptCacheFinish, observeNativePromptCacheResponse, nativePromptCacheObservation } from "./prompt-cache-observer";
import { upstreamErrorIsLocal } from "./request-log-failure-detail";
import { captureUpstreamErrorClass } from "./request-log-terminal-status";
import { boundedMessagesDisplayCount, ownedDisabledModelResponse, ownedAnthropicErrorPayload, ownedAnthropicErrorResponse, messagesOverflowPresentation, messagesRelayedOverflowPresentation } from "../lib/messages-error-body";
import { attachCredentialMask, responseCredentialMask, type CredentialMask } from "../lib/outbound-credential-registry";
import { attachComboFailureEvidence, isProxyError, markProxyError, recordServerResponse } from "../lib/client-error-body";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused } from "../oauth/account-auto-pause";
import { createPhysicalSendReporter, reportDispatchSends, type RequestExecutionBudget, type SingleUseDispatchPermit } from "../lib/request-execution-budget";
import { createInferenceSendBudget } from "./inference/context";
/**
 * Managed native Messages lane (PF-08, behind `protocols.rollout.managedMessagesNative`).
 *
 * A Messages request whose settled route is a proxy-managed key on the `anthropic` adapter is
 * sent as Messages: the source body (after the ingress's managed-client steps) cut to a field
 * allowlist, the wire model, and the provider's own key. With `managedMessagesNativeOAuth` on
 * (PF-10), an Anthropic OAuth account is sent the same way with the access token the
 * existing OAuth selection resolves at dispatch (`messages-native-oauth.ts`). Modelled on the native Chat lane and
 * built on the same shared pieces — attempt row, finish-once final log, spend tracker, proactive
 * key selection, key failover and 429 replay, connection policy — so nothing the Responses
 * pipeline enforces is bypassed.
 *
 * Authority. The ingress hands over caller `anthropic-beta` for allowlisting and an opaque
 * observed CLI identity handle for first-party compatibility. Neither grants credential authority. The caller-forward passthrough in
 * `claude-messages.ts` (the caller's own Anthropic credential) is a different branch decided
 * before this one, and nothing here can reach it or be reached from it.
 *
 * Loaded lazily by `claude-messages.ts` only when the switch is on and a route is eligible.
 */
import { resolveAnthropicModelRouteForInstance } from "../oauth/anthropic-model-routes";
import { bindAnthropicRefusalCredentialForSend, anthropicAccountRefusalVerdict, carryAnthropicRefusalCredential, rotateAnthropicAccountOnResponseForInstance } from "../oauth/anthropic-account-refusal";
import { captureAnthropicPhysicalSendOwnership, anthropicPhysicalSendOwnershipIsCurrent,
  type AnthropicPhysicalSendOwnership } from "../oauth/anthropic-send-ownership";
import { anthropicModelQuotaFor } from "../oauth/anthropic-model-quota";
import { captureConfigGeneration } from "../lib/state-store-sweeper";
import { recordAnthropicAccountQuotaFromHeadersForInstance } from "../providers/quota";
import { credentialGeneration, getAccountCredentialWithStatus } from "../oauth/store";
import { ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST } from "../oauth/anthropic-routing";
import { enforceAnthropicImageLimits } from "../adapters/anthropic-image-guard";
import { normalizeAnthropicImages } from "../adapters/anthropic-image-normalize";
import { formatAnthropicErrorBody, resolveAnthropicMessagesUrl } from "../adapters/anthropic";
import {
  anthropicMessagesNativeWireBody,
  buildAnthropicMessagesPassthroughRequest,
} from "../adapters/anthropic/passthrough";
import { requestAttributionLogFields } from "./request-attribution";
import { createStrictSseFrameBridge, isEventStream, MessagesIntegrityError, NativeMessagesIntegrity, publicStrictMessagesResponse, type NativeMessagesRequest } from "./messages-native-integrity";
import { buildStrictMessagesShape, buildStrictMessagesToolScopeBody, buildStrictMetadataBody, estimateStrictScanInputTokens, type StrictMessagesBodyScan } from "./claude-messages-byte-scan";
import { decodeRequestBody, logRequestBodyUploadTimeout, readBoundedStrictMessagesBody, REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE, RequestBodyReadFaultError, RequestBodyUploadTimeoutError, resolveInboundBodyLimitBytes, DecompressedBodyTooLargeError } from "./request-decompress";
import { claudeCodeAgentId, effortFromOutputConfig, nativeAnthropicProjection, resolveInboundModel } from "../claude/inbound";
import { oauthSessionKeyFromParts } from "../oauth/session-affinity-key";
import { claudeRequestShape } from "./claude-request-shape";
import { anthropicErrorBody, anthropicErrorResponse, claudeOverflowSsePayload, claudePromptTooLongMessage, collectAnthropicMessage, isContextOverflowText, isThroughputLimitText, usageLimitSentence } from "../claude/outbound";
import type { AdmissionLease } from "../lib/admission";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { classifyError } from "../lib/errors";
import { relaySseWithPayloadRewrite } from "./sse-payload-rewrite";
import { redactSecretString } from "../lib/redact";
import { formatClientRetryAfter, resolveClientRetryAfter } from "../lib/retry-after";
import { enrichOpenCodeZenUpstreamMessage } from "../providers/opencode-zen-rate-limit";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import {
  applyReplayRefusalClientHeaders,
  applyUpstreamRecoveryInit,
  SendBudgetExhaustedError,
  fetchWithResetRetry,
  fetchWithTransientRetry,
  isNonReplayableResponse,
  isReplayRefusalResponse,
  isTransientUpstreamStatus,
  markResponseNonReplayable,
  prepareSameTarget429Wait,
  REPLAY_REFUSED_STATUS,
  REPLAY_REFUSAL_NO_RETRY_HEADER,
  REPLAY_REFUSAL_NO_RETRY_VALUE,
  retainReplayRefusal,
  UpstreamRetryEvidenceError,
  TRANSIENT_RETRY_MAX_ATTEMPTS,
  type UpstreamSendRecovery,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
} from "../lib/upstream-retry";
import { distributedKeyPhysicalFetch, distributedKeyResponseOwner, recordDistributedResponseFailure } from "../providers/api-key-response-ownership";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../providers/api-key-pause";
import { providerApiKeySelectionIsCurrent, resolveCurrentProviderApiKeyTransport } from "../providers/api-key-selection";
import { RequestPacingQueueOverloadError } from "../providers/request-pacing";
import { peekUsageLimit,
  hasKeyPoolFailover,
  rateLimitRetryDelayMs,
  rateLimitRetryPolicyFor,
  rotateProviderTransportOn401,
  rotateProviderTransportOn429,
  selectProactiveApiKeyTransport,
  transientRetryPolicyFor,
} from "../providers/key-failover";
import { stampApiKeyAccountLabel } from "../providers/label";
import { publicOAuthErrorPresentation, OAuthAccountPausedError, OAuthLoginRequiredError, publicOAuthAuthenticationErrorMessage } from "../oauth";
import { AnthropicAccountCooldownError, formatAnthropicProviderForLog, anthropicRoutingFor } from "../oauth/anthropic-routing";
import { classifyAnthropic429 } from "../oauth/anthropic-rate-limit-policy";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { resolveProtocolSettings } from "../protocols/settings";
import { addProtocolEntryReason, markProtocolBlocked } from "../protocols/trace";
import type { OcxProviderTransport } from "../providers/xai-transport";
import { preservesPhysicalComboProvider, resolveComboId } from "../combos";
import { captureRouteStaticPolicy, routedProviderConfig, routeModel, type RouteResult } from "../router";
import { POLICY_NAMESPACE, resolvePolicyProfileId } from "../routing/profile";
import type { AnthropicClientIdentity } from "../adapters/anthropic/client-identity";
import { logDroppedAnthropicBetas } from "../adapters/anthropic/beta-allowlist";
import type { OcxConfig, OcxProviderConfig, OcxUsage } from "../types";
import { TurnStringSizes } from "../lib/turn-string-sizes";
import { resolveWireProtocolOverride } from "./adapter-resolve";
import {
  anthropicUsageToOcx,
  estimateClaudeRequestTokens,
  observeFirstChunk,
  resolvePassthroughBodyGuard,
  sanitizePassthroughToolCallIds,
  tapAnthropicSseForLog,
} from "./messages-shared";
import { beginInferenceAttempt, type InferenceAttempt } from "./inference/attempt";
import type { ComboProtocolSource } from "./responses/core-combo-native";
import type { ProtocolEnvelope } from "../protocols/envelope";
import { observeNativeMessagesReplayBoundary, preflightNativeMessagesResponse } from "./messages-native-preflight";
import { createFinalRequestLog, type FinalRequestLogMeta } from "./inference/final-log";
import { linkTurnCancellation, registerTurn, unregisterTurn } from "./lifecycle";
import { restartCutAnswer } from "./restart-cut-answer";
import { nativeMessagesDeclineReason, type NativeMessagesSelector } from "./messages-native-eligibility";
import { messagesSecondaryInstanceUnavailable } from "./messages-native-selector";
import { guardNativeMessagesEmptyToolCatalog, nativeMessagesClientToolName, nativeMessagesInlineToolNames } from "./messages-native-tool-guard";
import { UNDECLARED_TOOL_CALL_ERROR_CODE, undeclaredToolCallMessage } from "./responses-undeclared-tool-guard";
import {
  nativeOAuthBindingIsCurrent,
  NativeOAuthSelectionChangedError,
  NativeOAuthModelRouteError,
  resolveNativeOAuthBindingForInstance,
  restoreOAuthToolNamesInMessage,
  restoreOAuthToolNamesInSse,
  type NativeOAuthBinding,
} from "./messages-native-oauth";
import {
  noteProviderAttemptSend,
  recordAttemptCredentialSource,
  recordAttemptRequestedEffort,
  recordFirstOutput,
  recordKeyAttemptFailure,
  recordKeyWireAttemptUsage,
  recordRequestBodyRead,
  notePendingUpstreamResponseHeaders,
  type RequestLogContext,
} from "./request-log";
import { fetchWithHeaderTimeout, physicalSendCommitInit, physicalSendObserverInit, providerFetch, safeHostLabel, sendWithConnectionPolicy } from "./responses/fetch-helpers";
import { isLocalUpstream } from "../lib/local-upstream";
import { resolveConnectTimeoutMs, resolveJsonBodyReadTimeoutMs } from "../stall-timeout";
import { anthropicBillingPhysicalFetch } from "../providers/anthropic-billing-ownership";
import { rotateAnthropicBillingKeyOnResponse } from "../providers/anthropic-billing-recovery";
import { linkAbortSignal } from "./responses/core-lifetime";
import { attachRequestSpendTracker } from "./responses/request-spend";
import { carryWorkflowRefusal, workflowRefusalResponse, workflowSendCeilingRefusalResponse } from "./workflow-refusal";
import { sseFieldValue } from "../lib/sse-decoder";
import { admissionModelDeniedResponse, assertClientNamedModelEnabled, assertRouteAllowedByScope, AdmissionModelDeniedError, DisabledModelError, projectAdmissionModelDeniedLog, type AdmissionModelScope } from "./admission-model-scope";
import { clientFacingModelLabel } from "../lib/error-destination";
import { nativeMessagesToolScopeDenial } from "./messages-native-scope";
import { retainUpstreamMessagesRequestId } from "./messages-response-headers";
import { conversationIdFromClaudeMetadata, normalizeLogConversationId } from "./request-log-conversation";
import { dispatchReceiptOf } from "./lifecycle";

export {
  isNativeMessagesRouteEligible,
  nativeMessagesDeclineReason,
  type NativeMessagesDeclineReason,
} from "./messages-native-eligibility";

const MAX_NATIVE_MESSAGES_JSON_BYTES = 32 * 1024 * 1024;
const MAX_NATIVE_MESSAGES_ERROR_BYTES = 64 * 1024;

class NativeMessagesSpendRefusal extends Error {}

/** Project only proxy-owned workflow refusals onto the native Messages error wire. */
async function nativeWorkflowRefusalResponse(refusal: Response): Promise<Response> {
  const { error } = await refusal.json() as { error: { message: string; type: string; code?: string } };
  const projected = new Response(JSON.stringify(anthropicErrorBody(refusal.status, error.message, error.type, error.code)), {
    status: refusal.status, headers: refusal.headers,
  });
  if (isNonReplayableResponse(refusal)) markResponseNonReplayable(projected);
  return carryWorkflowRefusal(refusal, projected);
}

/** A rebuild for a destination that cannot carry the body's opaque state, under `reject`. */
class NativeOpaqueStateRefusal extends Error {
  constructor() {
    super("The selected route cannot carry thinking signatures or redacted_thinking blocks");
  }
}

export interface HandleNativeMessagesOptions {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  logIds?: { requestId: string; start: number; turnAdmissionLease?: AdmissionLease };
  /** The settled, eligible route (see `isNativeMessagesRouteEligible`). */
  route: RouteResult;
  /**
   * The Messages body after the ingress's managed-client steps. Owned by this lane from here
   * on: a fresh envelope copy when an envelope exists, otherwise the ingress's own body.
   */
  body: Rec;
  /** The selector the client sent, echoed on the request log. */
  requestedModel: string;
  /** The model the answer reports, when it differs from `requestedModel` (a combo the route directive chose). */
  echoModel?: string;
  translatorBudget: TranslatorBudget;
  /** The facts the ingress judged eligibility with; re-applied if key selection changes. */
  selector?: NativeMessagesSelector;
  /**
   * The caller's `anthropic-beta` header, handed over by the ingress. The builder keeps only
   * allowlisted values. Client identity is a separate bounded opaque handle.
   */
  callerAnthropicBeta?: string | null;
  clientIdentity?: AnthropicClientIdentity;
  sessionKey?: string | null;
  modelScope?: AdmissionModelScope;
  integrity?: NativeMessagesIntegrity;
  strictWireBytes?: number;
  strictToolScopeBody?: Rec;
  sizes?: TurnStringSizes;
}

function hasRestrictedModelScope(scope: AdmissionModelScope | undefined): boolean {
  return scope !== undefined && (scope.models.length > 0 || (scope.allOf?.some(hasRestrictedModelScope) ?? false));
}

/** Enter the same managed lifecycle before any Messages transformation, for either endpoint. */
export async function handleStrictNativeMessages(
  options: Pick<HandleNativeMessagesOptions, "req" | "config" | "logCtx" | "logIds" | "translatorBudget" | "modelScope" | "sizes"> & {
    preRead?: { wire: Uint8Array; body: unknown };
    preReadStrict?: {
      wire: Uint8Array;
      decoded: Uint8Array;
      scan: StrictMessagesBodyScan;
      route?: RouteResult;
      releaseDecoded?: () => void;
    };
  },
): Promise<Response> {
  const { req, config, translatorBudget } = options;
  const refuse = (response: Response) => {
    createFinalRequestLog(options.logIds, options.logCtx).finish(response.status, { closeReason: "non_stream" });
    return response;
  };
  let releaseDecoded: (() => void) | undefined = options.preReadStrict?.releaseDecoded;
  try {
    if (config.claudeCode?.strictPassthrough !== true) throw new MessagesIntegrityError();
    let wire: Uint8Array | undefined;
    let body: Rec | undefined;
    let requestedModel = "";
    let route: RouteResult;
    let strictToolScopeBody: Rec | undefined;
    const selector = { strict: true };
    if (options.preRead) {
      wire = options.preRead.wire;
      const preBody = options.preRead.body;
      if (!wire || !isRec(preBody) || typeof preBody.model !== "string" || !preBody.model) {
        return refuse(anthropicErrorResponse(400, "Strict Messages requires a JSON object with a model"));
      }
      body = preBody;
      requestedModel = preBody.model;
      route = routeModel(config, requestedModel);
      if (route.modelId !== requestedModel || nativeMessagesDeclineReason(route, body, config, selector)) throw new MessagesIntegrityError();
    } else {
      let decoded: Uint8Array;
      let scan: StrictMessagesBodyScan;
      if (options.preReadStrict) {
        wire = options.preReadStrict.wire;
        decoded = options.preReadStrict.decoded;
        scan = options.preReadStrict.scan;
      } else {
        const read = await readBoundedStrictMessagesBody(req, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes), translatorBudget, {
          onRead: wireBytes => recordRequestBodyRead(options.logCtx, wireBytes),
        });
        releaseDecoded = read.releaseDecodedObservation;
        translatorBudget.chargeRetained(read.wire.byteLength, { kind: "request_copies" });
        wire = read.wire;
        decoded = read.decoded;
        scan = read.scan;
      }
      if (!wire || !scan.isObject || typeof scan.model !== "string" || !scan.model) {
        return refuse(anthropicErrorResponse(400, "Strict Messages requires a JSON object with a model"));
      }
      requestedModel = scan.model;
      route = options.preReadStrict?.route ?? routeModel(config, requestedModel);
      body = buildStrictMetadataBody(scan);
      if (route.modelId !== requestedModel || nativeMessagesDeclineReason(route, body, config, selector)) throw new MessagesIntegrityError();
      const isCountTokensReq = new URL(req.url).pathname === "/v1/messages/count_tokens"
        || new URL(req.url).pathname === "/strict/v1/messages/count_tokens";
      if (!isCountTokensReq) {
        options.logCtx.claudeRequestShape ??= buildStrictMessagesShape(req.headers, decoded, scan);
        if (options.logCtx.usageLogInputTokens === undefined) {
          options.logCtx.spendInputEstimateTokens = estimateStrictScanInputTokens(scan, requestedModel);
        }
      }
      if (hasRestrictedModelScope(options.modelScope)) {
        strictToolScopeBody = buildStrictMessagesToolScopeBody(decoded, scan);
      }
      releaseDecoded?.();
      releaseDecoded = undefined;
    }
    assertRouteAllowedByScope(options.modelScope, clientFacingModelLabel(requestedModel), route);
    assertClientNamedModelEnabled(config, clientFacingModelLabel(requestedModel), route, requestedModel);
    // The log context carries the attribution admission computed; the snapshot is re-bounded.
    const integrity = new NativeMessagesIntegrity(req, wire, body, requestAttributionLogFields(options.logCtx));
    if (integrity.countTokens) {
      // Counting is a physical request, not generated-token usage.
      options.logCtx.spendInputEstimateTokens = 0;
      options.logCtx.spendOutputCeilingTokens = 0;
    }
    const rawSessionId = req.headers.get("session_id")?.trim()
      || req.headers.get("x-claude-code-session-id")?.trim()
      || conversationIdFromClaudeMetadata(isRec(body.metadata) ? body.metadata : undefined)
      || req.headers.get("thread-id")?.trim()
      || null;
    const sessionKey = oauthSessionKeyFromParts({ sessionIdHeader: rawSessionId });
    options.logCtx.conversationId ??= normalizeLogConversationId(rawSessionId);
    const strictWireBytes = wire.byteLength;
    wire = undefined;
    const { preRead: _droppedPreRead, preReadStrict: _droppedPreReadStrict, ...passOptions } = options;
    const nextOptions: HandleNativeMessagesOptions = {
      ...passOptions, route, body, requestedModel, selector, integrity, sessionKey, strictWireBytes,
      ...(strictToolScopeBody ? { strictToolScopeBody } : {}),
    };
    body = undefined;
    strictToolScopeBody = undefined;
    options = undefined as unknown as typeof options;
    return await handleNativeMessages(nextOptions);
  } catch (error) {
    if (error instanceof AdmissionModelDeniedError) return refuse(admissionModelDeniedResponse(error));
    if (error instanceof DisabledModelError) return refuse(ownedDisabledModelResponse(error.message));
    if (error instanceof RequestBodyUploadTimeoutError) {
      logRequestBodyUploadTimeout("messages-native", error, options.logCtx, options.logIds?.requestId);
      return refuse(anthropicErrorResponse(408, REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE, "timeout_error"));
    }
    if (req.signal.aborted) return refuse(anthropicErrorResponse(499, "Client cancelled request", "api_error"));
    if (error instanceof RequestBodyReadFaultError) return refuse(anthropicErrorResponse(500, error.message));
    const oversized = error instanceof DecompressedBodyTooLargeError || isTranslatorBudgetExceededError(error);
    return refuse(anthropicErrorResponse(oversized ? 413 : 400,
      oversized ? "Strict Messages request exceeds the body limit" : "Strict Messages request or route is incompatible; no transformation was sent",
      "invalid_request_error"));
  } finally {
    releaseDecoded?.();
    releaseDecoded = undefined;
  }
}

export type NativeMessagesFinishLog = (status: number, message?: string, meta?: FinalRequestLogMeta) => void;

interface NativeMessagesExecution extends HandleNativeMessagesOptions {
  finishLog: NativeMessagesFinishLog;
  sendBudget?: RequestExecutionBudget;
  comboDispatchPermit?: SingleUseDispatchPermit;
  turnAdmissionLease?: AdmissionLease;
  anthropicStrikeKey?: object;
  onFirstOutput?: () => void;
}

/** The combo retains routing, attempts and the final row; the native lane owns only this send. */
export function createNativeMessagesComboSource(input: Omit<HandleNativeMessagesOptions, "route" | "body"> & {
  envelope: ProtocolEnvelope;
}): ComboProtocolSource {
  return {
    inbound: "messages",
    envelope: input.envelope,
    selector: input.selector,
    dispatchNativeChild: child => runNativeMessagesAttempt({
      ...input, logIds: undefined, logCtx: child.childLog, route: child.route,
      body: nativeAnthropicProjection(child.body, input.translatorBudget),
      selector: { ...input.selector, routeSelector: String(child.body.model ?? "") },
      finishLog: child.finishLog, sendBudget: child.sendBudget,
      comboDispatchPermit: child.comboDispatchPermit, turnAdmissionLease: child.turnAdmissionLease,
      anthropicStrikeKey: child.anthropicStrikeKey,
      onFirstOutput: child.onFirstOutput,
    }, child.attemptHandle),
  };
}

/** How far into a stream the `message_start` frame is looked for before relaying untouched. */
const MODEL_ECHO_SCAN_BYTES = 64 * 1024;

/** The `message_start` frame with `message.model` set to `model`, or undefined for any other frame. */
function messageStartWithModel(frame: string, model: string): string | undefined {
  const data = frame
    .split("\n")
    .map(line => sseFieldValue(line, "data"))
    .filter((value): value is string => value !== null)
    .join("");
  if (!data) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(data); } catch { return undefined; }
  if (!isRec(parsed) || parsed.type !== "message_start" || !isRec(parsed.message)) return undefined;
  parsed.message.model = model;
  return `event: message_start\ndata: ${JSON.stringify(parsed)}\n\n`;
}

/**
 * Echo the client's selector in `message_start.message.model`, as the translated lane does
 * (`responsesSseToAnthropicSse` is given the requested model). Works on bytes: frames before and
 * including `message_start` are split on the blank line, and everything after is relayed as is.
 */
function echoRequestedModel(body: ReadableStream<Uint8Array>, model: string, frames: MessagesSseFrameContext): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let pending = new Uint8Array(0);
  let scanning = true;
  let scanned = 0;
  const frameEnd = (bytes: Uint8Array): number => {
    for (let i = 0; i + 1 < bytes.length; i++) if (bytes[i] === 10 && bytes[i + 1] === 10) return i + 2;
    return -1;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        if (pending.length > 0) controller.enqueue(pending);
        pending = new Uint8Array(0);
        controller.close();
        return;
      }
      if (!scanning) {
        controller.enqueue(value);
        return;
      }
      scanned += value.byteLength;
      const joined = new Uint8Array(pending.length + value.byteLength);
      joined.set(pending);
      joined.set(value, pending.length);
      pending = joined;
      let end: number;
      while (scanning && (end = frameEnd(pending)) !== -1) {
        const frame = pending.subarray(0, end);
        pending = pending.subarray(end);
        const rewritten = messageStartWithModel(decoder.decode(frame), model);
        if (rewritten !== undefined) {
          const bytes = encoder.encode(rewritten);
          if (messagesSseEchoRenamedError(decoder.decode(frame))) frames.register(bytes, { echoRenamedError: true });
          controller.enqueue(bytes);
          scanning = false;
        } else {
          controller.enqueue(frame);
        }
      }
      if (scanning && scanned > MODEL_ECHO_SCAN_BYTES) scanning = false;
      if (!scanning && pending.length > 0) {
        controller.enqueue(pending);
        pending = new Uint8Array(0);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** A minimal valid Messages stream for a streaming caller whose upstream answered JSON. */
function messageAsSse(message: Rec): string {
  const frames: string[] = [];
  const emit = (name: string, data: Rec) => frames.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  emit("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } });
  const blocks = Array.isArray(message.content) ? message.content.filter(isRec) : [];
  blocks.forEach((block, index) => {
    emit("content_block_start", { type: "content_block_start", index, content_block: block });
    emit("content_block_stop", { type: "content_block_stop", index });
  });
  emit("message_delta", {
    type: "message_delta",
    delta: { stop_reason: message.stop_reason ?? "end_turn", stop_sequence: message.stop_sequence ?? null },
    usage: message.usage ?? {},
  });
  emit("message_stop", { type: "message_stop" });
  return frames.join("");
}

/** Reject a body the Messages API cannot carry before anything is sent. */
async function prepareNativeBody(body: Rec, signal: AbortSignal): Promise<void> {
  if (!Array.isArray(body.messages)) return;
  // The adapter normally owns these; this lane bypasses it, so it runs the same steps as the
  // caller-forward passthrough: tier-normalize and guard images, then repair tool-call ids.
  await normalizeAnthropicImages(body.messages, { abortSignal: signal });
  enforceAnthropicImageLimits(body.messages);
  sanitizePassthroughToolCallIds(body.messages);
}

/**
 * Handle one eligible Messages request natively. Opens the attempt, owns the request's final
 * log row, and answers in the Messages wire (SSE or JSON per the caller's own `stream`).
 * Deliberately not `async`: an extra await turn changes when the relayed stream is first pulled.
 */
export function handleNativeMessages(options: HandleNativeMessagesOptions): Promise<Response> {
  const { logCtx, logIds, route } = options;
  const isCountTokens = options.integrity?.countTokens === true;
  const attemptHandle = beginInferenceAttempt(logCtx, { provider: route.providerName, model: route.modelId, adapter: "anthropic" });
  const finalLog = createFinalRequestLog(logIds, logCtx);
  const finishLog: NativeMessagesFinishLog = (status, message, meta = { closeReason: "non_stream" }) => {
    if (finalLog.finished()) return;
    if (message) logCtx.upstreamError = redactSecretString(message).slice(0, 500);
    // Counting consumes rate-limit capacity, not billed generation tokens, on every outcome.
    if (isCountTokens) logCtx.spendTracker?.settle({ inputTokens: 0, outputTokens: 0 });
    finalLog.finish(status, meta);
  };
  const execution: NativeMessagesExecution = { ...options, finishLog };
  options = undefined as unknown as HandleNativeMessagesOptions;
  return runNativeMessagesAttempt(execution, attemptHandle);
}

function applyNativeOAuthLogIdentity(
  logCtx: RequestLogContext,
  providerName: string,
  oauthBinding: NativeOAuthBinding,
  config: OcxConfig,
): void {
  logCtx.provider = formatAnthropicProviderForLog(providerName, oauthBinding.snapshot.accountId, config);
  if (oauthBinding.affinityMove) logCtx.affinity = oauthBinding.affinityMove;
  else delete logCtx.affinity;
  if (oauthBinding.affinityReason) logCtx.affinityReason = oauthBinding.affinityReason;
  else delete logCtx.affinityReason;
  if (oauthBinding.poolMove) {
    logCtx.poolMove = {
      from: formatAnthropicProviderForLog(providerName, oauthBinding.poolMove.fromAccountId, config),
      to: logCtx.provider,
      cause: oauthBinding.poolMove.cause,
    };
  } else {
    delete logCtx.poolMove;
  }
}

/** The client retry delay a quota hold advertises, and the delay the routing owner proves the refused account stays excluded past. */
const QUOTA_RETRY_HINT_DELAY_MS = 1_000;

/** Execute on the ingress or combo's existing attempt, never opening a second final-row owner. */
async function runNativeMessagesAttempt(executionOptions: NativeMessagesExecution, attemptHandle: InferenceAttempt): Promise<Response> {
  const {
    req, config, logCtx, logIds, route, requestedModel, translatorBudget, finishLog: finishNative,
    modelScope, callerAnthropicBeta, clientIdentity, sessionKey, sendBudget, comboDispatchPermit,
    anthropicStrikeKey, echoModel, sizes,
  } = executionOptions;
  const turnAdmissionLease = executionOptions.turnAdmissionLease ?? logIds?.turnAdmissionLease;
  const selector: NativeMessagesSelector = executionOptions.selector ?? {};
  let strictWireBytes = executionOptions.strictWireBytes ?? 0;
  let integrity: NativeMessagesIntegrity | undefined = executionOptions.integrity;
  const isStrictIntegrity = Boolean(integrity);
  const isCountTokens = integrity?.countTokens === true;
  const retainedRequest: { body?: Rec; request?: NativeMessagesRequest } = { body: executionOptions.body };
  let initialBody: Rec | undefined = executionOptions.body;
  let strictToolScopeBody: Rec | undefined = executionOptions.strictToolScopeBody;
  const finishLog = observeNativePromptCacheFinish(logCtx, finishNative);
  const onFirstOutput = executionOptions.onFirstOutput ?? (logIds ? () => recordFirstOutput(logCtx, logIds.start) : undefined);
  executionOptions = undefined as unknown as NativeMessagesExecution;
  const nativeInstance = configuredAnthropicInstance(config, route.providerName);
  const requestedStream = initialBody.stream === true;
  const declaredInlineTools = !isStrictIntegrity && Array.isArray(initialBody.tools) && initialBody.tools.length === 0
    ? nativeMessagesInlineToolNames(initialBody) : undefined;
  logCtx.inboundProtocol = "messages";
  logCtx.model = route.modelId;
  logCtx.provider = route.providerName;
  logCtx.anthropicInstance = nativeInstance;
  logCtx.spendPoolId = route.providerName;
  logCtx.providerAdapter = route.provider.adapter;
  logCtx.requestedModel = requestedModel;
  if (route.routeReason === "model-alias" || route.modelId !== requestedModel) logCtx.requestedAlias = requestedModel;
  if (!isCountTokens) logCtx.claudeRequestShape ??= claudeRequestShape(req.headers, initialBody);
  logCtx.requestedServiceTier = typeof initialBody.service_tier === "string" ? initialBody.service_tier : undefined;
  if (logCtx.requestedEffort === undefined) {
    const effort = effortFromOutputConfig(initialBody.output_config);
    const thinking = isRec(initialBody.thinking) ? initialBody.thinking : undefined;
    const budget = thinking?.budget_tokens;
    if (effort !== undefined) logCtx.requestedEffort = effort;
    else if (thinking?.type === "disabled") logCtx.requestedEffort = "none";
    else if (thinking?.type === "enabled" && typeof budget === "number"
      && Number.isSafeInteger(budget) && budget > 0) logCtx.requestedEffort = `budget:${budget}`;
  }
  // Reserve spend the way native Chat does: an input estimate that never enters usage, and the
  // caller's own output ceiling.
  if (!isCountTokens && logCtx.usageLogInputTokens === undefined && logCtx.spendInputEstimateTokens === undefined) {
    logCtx.spendInputEstimateTokens = estimateClaudeRequestTokens(initialBody, requestedModel, undefined, sizes ?? TurnStringSizes.of(translatorBudget));
  }
  if (!isCountTokens && typeof initialBody.max_tokens === "number" && initialBody.max_tokens > 0) {
    logCtx.spendOutputCeilingTokens = Math.trunc(initialBody.max_tokens);
  }

  attemptHandle.seal(logCtx.accountLogLabel);
  recordAttemptRequestedEffort(logCtx);
  const { attempt } = attemptHandle;
  const bindUsage = (usage: OcxUsage | undefined) => {
    if (!usage) return;
    if (!recordKeyWireAttemptUsage(logCtx, usage)) {
      logCtx.usage = usage;
      attempt.usage = usage;
    }
  };
  // A combo child whose preflight accepted has committed: a later failure must not replay,
  // even when no content frame (and so no first output) was seen.
  let committed = false;
  let dispatchMask: CredentialMask | undefined;
  const fail = (status: number, message: string, type?: string, code?: string, originalMessage = message): Response => {
    const safeMessage = redactSecretString(message);
    finishLog(status, safeMessage);
    const legacy = anthropicErrorBody(status, redactSecretString(originalMessage), type, code);
    const response = ownedAnthropicErrorResponse({ status, type, code, evidence: { status, message: originalMessage },
      localError: markProxyError({ message: safeMessage }), overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy);
    if (committed) markResponseNonReplayable(response);
    return dispatchMask ? attachCredentialMask(response, dispatchMask) : response;
  };
  const failEvidence = (status: number, message: string, type: string, contract?: "transport_failed", overflow?: boolean, rawError?: Rec, legacyBody?: Rec): Response => {
    finishLog(status, message);
    const legacy = legacyBody ?? anthropicErrorBody(status, redactSecretString(message), type);
    const response = ownedAnthropicErrorResponse({ status, type, evidence: { status, message, type: typeof rawError?.type === "string" ? rawError.type : undefined, code: typeof rawError?.code === "string" ? rawError.code : undefined }, contract,
      overflow: overflow ?? messagesRelayedOverflowPresentation("", legacy) }, legacy);
    if (committed) markResponseNonReplayable(response);
    return dispatchMask ? attachCredentialMask(response, dispatchMask) : response;
  };
  const preparationFailure = (error: unknown): Response => {
    const message = error instanceof Error ? error.message : String(error);
    finishLog(400, message);
    return fail(400, error instanceof Error && isProxyError(error) ? error.message : "The proxy could not translate the Messages request.", "invalid_request_error", undefined, message);
  };
  // After preflight, first output waits for a content frame the log tap has seen.
  const watchFirstOutput = (body: ReadableStream<Uint8Array>) => onFirstOutput
    ? observeFirstChunk(body, onFirstOutput, () => logCtx.generationStartedAt !== undefined) : body;
  const localOAuthFailure = (error: unknown): Response | null => {
    if (error instanceof OAuthLoginRequiredError) logCtx.oauthLoginProvider = error.provider;
    if (error instanceof AnthropicAccountCooldownError) {
      const scope = error.routePosition === undefined ? "All Anthropic OAuth accounts" : "Anthropic OAuth accounts for this model route";
      const reset = error.usageLimit?.resetsAt;
      const date = typeof reset === "number" && Number.isFinite(reset) && reset >= 0 && reset <= 253402300799999
        ? new Date(Math.floor(reset / 1000) * 1000).toISOString().replace(".000Z", "Z") : undefined;
      const message = error.usageLimit === null ? `${scope} are temporarily rate-limited`
        : `${scope} have reached their usage limit${date ? `; the first one resets at ${date}` : ""}`;
      finishLog(429, error.message);
      const usageKind = error.usageLimit === null ? undefined : error.modelFamilyExhausted === "Fable" ? "usage_fable" : date === undefined ? undefined : "usage";
      const response = attachModelHolds(markProxyError(fail(429, message, "rate_limit_error"), usageKind),
        error.usageLimit === null ? undefined : [{ provider: route.providerName, model: route.modelId, kind: "usage_limit",
          // A reset already behind us is no return date; the account is worth trying again now.
          ...(date === undefined ? { until: null } : (reset as number) > Date.now() ? { until: reset as number } : { until: null, recheckAt: Date.now() + 1000 }) }]);
      // A spent usage window whose reset is unknown or more than 300 s away is final for this
      // attempt (same rule as formatUsageLimitReachedResponse); a transient hold is unchanged.
      const final = error.usageLimit !== null && (date === undefined || (reset as number) - Date.now() > 300_000);
      // A final refusal advises its reset, not the hold's own deadline: a Fable hold lapses after
      // 30 minutes for revalidation, so its deadline told a pool spent for days to retry in ~28m.
      const advice = final && date !== undefined ? formatClientRetryAfter(Math.ceil(((reset as number) - Date.now()) / 1000))
        : error.retryAfterSeconds !== null ? formatClientRetryAfter(error.retryAfterSeconds) : undefined;
      if (advice !== undefined) response.headers.set("retry-after", advice);
      if (final) response.headers.set(REPLAY_REFUSAL_NO_RETRY_HEADER, REPLAY_REFUSAL_NO_RETRY_VALUE);
      return response;
    }
    if (error instanceof OAuthAccountPausedError) return markProxyError(fail(403, publicOAuthAuthenticationErrorMessage(error), "permission_error"), publicOAuthErrorPresentation(error));
    if (error instanceof OAuthLoginRequiredError) return markProxyError(fail(401, publicOAuthAuthenticationErrorMessage(error), "authentication_error"), publicOAuthErrorPresentation(error));
    return null;
  };

  if (route.provider.authMode === "oauth" && !nativeInstance) {
    return fail(401, "Configured Anthropic OAuth instance is unavailable", "authentication_error");
  }

  const toolScopeDenial = nativeMessagesToolScopeDenial(modelScope, route.providerName, requestedModel, strictToolScopeBody ?? initialBody);
  strictToolScopeBody = undefined;
  if (toolScopeDenial) {
    projectAdmissionModelDeniedLog(toolScopeDenial, logCtx);
    finishLog(403, toolScopeDenial.message);
    return admissionModelDeniedResponse(toolScopeDenial);
  }
  let routeTarget: string;
  try { routeTarget = resolveAnthropicMessagesUrl(route.provider); }
  catch { return fail(400, "Invalid Anthropic Messages destination", "invalid_request_error"); }

  try {
    if (!isStrictIntegrity) await prepareNativeBody(initialBody, req.signal);
  } catch (error) {
    if (req.signal.aborted) return fail(499, "Client cancelled request", "api_error");
    if (isTranslatorBudgetExceededError(error)) {
      return fail(413, "request translation buffer exceeded the safe limit", "request_too_large", "translation_buffer_limit");
    }
    // An AnthropicRequestError (empty tool id) or an image the guard cannot carry.
    return preparationFailure(error);
  }
  initialBody = undefined;

  const upstream = new AbortController();
  const unlinkClientAbort = linkAbortSignal(upstream, req.signal);
  // A forced restart cuts the lease, not the caller's signal: link it so a pre-response wait stops,
  // and the failure below answers by the turn's receipt in the Anthropic envelope.
  const unlinkLeaseCut = linkTurnCancellation(upstream, turnAdmissionLease);
  // The one decision a collector or body read makes when a forced restart cut this turn (restart-cut-answer.ts).
  const restartCutOf = () => restartCutAnswer({ callerSignal: req.signal, cutSignal: upstream.signal, receipt: dispatchReceiptOf(turnAdmissionLease), envelope: "anthropic" });
  const cleanupAbort = () => { unlinkClientAbort(); unlinkLeaseCut(); };
  let streamTurnRegistered = false;
  const transferTurnToStream = () => {
    const lease = turnAdmissionLease;
    if (!lease || typeof (lease as { bindAbortController?: unknown }).bindAbortController !== "function") return;
    registerTurn(upstream, lease);
    streamTurnRegistered = true;
  };
  const releaseStreamTurn = () => {
    if (!streamTurnRegistered) return;
    streamTurnRegistered = false;
    unregisterTurn(upstream);
  };
  // Set only at the final send boundary; queued refresh can replace the destination.
  let localUpstream = false;
  // An OAuth route is served by the account the existing OAuth selection commits now, at
  // dispatch; the token lives on this lane's provider copy only, never on the shared route.
  const claudeAgentId = claudeCodeAgentId(req.headers);
  const isSubagent = claudeAgentId !== undefined;
  const readOnlyAffinity = isCountTokens || isSubagent;
  // A read-only request never owns the seat it is placed on, so an account change between its
  // turns is the pool's placement, not a credential event on the conversation.
  logCtx.affinityReadOnly = readOnlyAffinity;
  // Tell "never bound" apart from "binding dropped": only a session with no binding at all makes a
  // read-only placement the pool's own move, while a dropped binding may be a credential event.
  logCtx.affinityAbsent = readOnlyAffinity && nativeInstance !== undefined && sessionKey
    ? !anthropicRoutingFor(nativeInstance).hasAnthropicSessionBinding(sessionKey, isSubagent ? route.modelId : undefined)
    : false;
  const allowFamilyAffinityBind = isSubagent && !isCountTokens;
  const recordDetour = isSubagent && !isCountTokens;
  const routingBindingOpts = {
    readOnlyAffinity,
    allowFamilyAffinityBind,
    ...(isCountTokens && !isSubagent ? { ignoreFamilyAffinity: true } : {}),
    ...(recordDetour ? { recordDetour: true, detourAgentId: claudeAgentId } : {}),
  };
  let oauthBinding: NativeOAuthBinding | undefined;
  const oauthProvider = (binding: NativeOAuthBinding): OcxProviderConfig => ({ ...route.provider, apiKey: binding.snapshot.accessToken });
  const parsedContentLength = Number(req.headers.get("content-length") ?? 0);
  const estimatedPromptBytes = Math.max(
    strictWireBytes,
    Number.isFinite(parsedContentLength) && parsedContentLength > 0 ? parsedContentLength : 0,
    (logCtx.spendInputEstimateTokens ?? logCtx.usageLogInputTokens ?? 0) * 4,
  );
  if (route.provider.authMode === "oauth") {
    try {
      oauthBinding = await resolveNativeOAuthBindingForInstance(nativeInstance!, config, { routeTarget, sessionKey, model: route.modelId, estimatedPromptBytes, ...routingBindingOpts });
    } catch (error) {
      cleanupAbort();
      upstream.abort();
      if (req.signal.aborted) return fail(499, "Client cancelled request", "api_error");
      const localRefusal = localOAuthFailure(error);
      if (localRefusal) return localRefusal;
      if (error instanceof NativeOAuthSelectionChangedError) return fail(409, error.message, "api_error");
      if (error instanceof NativeOAuthModelRouteError) return fail(400, "Invalid Anthropic model routes", "invalid_request_error", undefined, error.message);
      return markProxyError(fail(401, publicOAuthAuthenticationErrorMessage(error), "authentication_error"), publicOAuthErrorPresentation(error));
    }
  } else {
    // Same pre-dispatch key preference every direct send path applies (see chat-native.ts).
    try {
      const proactiveKeyProvider = selectProactiveApiKeyTransport(config, route.providerName, route.provider);
      if (proactiveKeyProvider) route.provider = proactiveKeyProvider;
      if (isProviderApiKeyPaused(route.provider)) throw new ProviderApiKeyPausedError();
    } catch (error) {
      cleanupAbort(); upstream.abort();
      const localRefusal = localOAuthFailure(error);
      if (localRefusal) return localRefusal;
      if (!(error instanceof RequestPacingQueueOverloadError)) throw error;
      const refusal = markProxyError(fail(429, error.message, "rate_limit_error"), error.reason === "keys_exhausted" ? undefined : "pacing");
      const advice = formatClientRetryAfter(error.retryAfterSeconds);
      if (advice !== undefined) refusal.headers.set("Retry-After", advice);
      return refusal;
    }
  }
  let activeProvider: OcxProviderConfig = oauthBinding ? oauthProvider(oauthBinding) : route.provider;
  stampApiKeyAccountLabel(logCtx, route.providerName, activeProvider);
  if (oauthBinding) {
    applyNativeOAuthLogIdentity(logCtx, route.providerName, oauthBinding, config);
  }
  const initialOAuthAccountId = oauthBinding?.snapshot.accountId;
  const releaseUnconfirmedBinding = () => {
    if (readOnlyAffinity || !oauthBinding?.sessionKey) return;
    const routing = anthropicRoutingFor(oauthBinding.instance);
    if (oauthBinding.snapshot.accountId !== initialOAuthAccountId) {
      routing.releaseUnconfirmedAnthropicSessionAffinity(oauthBinding.sessionKey, oauthBinding.snapshot.accountId);
    }
    if (initialOAuthAccountId) routing.releaseUnconfirmedAnthropicSessionAffinity(oauthBinding.sessionKey, initialOAuthAccountId);
  };
  const spendTracker = sendBudget ? undefined : attachRequestSpendTracker(req, logCtx);
  const physicalBudget = sendBudget ?? createInferenceSendBudget(req, logCtx);
  // Observe-only spend is already booked by the tracker; count billing sends without booking again.
  let physicalSendsUsed = 0;
  let retainedRequestBytes = 0;
  const releaseRetainedRequestAccounting = () => {
    if (retainedRequestBytes > 0) {
      translatorBudget.releaseRetained(retainedRequestBytes, { kind: "request_copies" });
      retainedRequestBytes = 0;
    }
    if (strictWireBytes > 0) {
      translatorBudget.releaseRetained(strictWireBytes, { kind: "request_copies" });
      strictWireBytes = 0;
    }
    translatorBudget.releaseObservedRequestCopies();
  };
  const releaseRetainedRequest = () => {
    releaseRetainedRequestAccounting();
    retainedRequest.request = undefined;
    retainedRequest.body = undefined;
    integrity?.releaseWire();
    integrity = undefined;
  };
  const retainRequest = (request: NativeMessagesRequest) => {
    const bytes = Buffer.byteLength(request.body);
    translatorBudget.chargeRetained(bytes, { kind: "request_copies" });
    retainedRequestBytes = bytes;
  };
  // Every rebuild reads `retainedRequest.body`; the builder copies and never mutates it, so no
  // credential, header or stripped block from an earlier build reaches the next one, and a build
  // for another credential domain decides opaque state from the full source again.
  const rejectUnrepresentable = resolveProtocolSettings(config).unrepresentable === "reject";
  const buildActiveRequest = () => {
    const requestBody = retainedRequest.body;
    if (!requestBody) throw new MessagesIntegrityError();
    recordAttemptCredentialSource(attempt, route.providerName, activeProvider, "anthropic");
    if (integrity) return integrity.build(activeProvider, route.modelId, requestBody);
    // Exact combo replay preserves TTL-less breakpoints; an explicit operator TTL still wins.
    const wireConfig = sendBudget && config.cacheRetention === undefined ? { ...config, cacheRetention: "short" as const } : config;
    const built = buildAnthropicMessagesPassthroughRequest(activeProvider, route.modelId, requestBody, wireConfig, {
      callerAnthropicBeta,
      providerAccountUuid: oauthBinding?.providerAccountUuid,
      clientIdentity,
      sessionKey: oauthBinding?.sessionKey ?? sessionKey,
      callerHeaders: req.headers, attribution: requestAttributionLogFields(logCtx),
    });
    if (built.strippedOpaqueState && rejectUnrepresentable) throw new NativeOpaqueStateRefusal();
    if (built.droppedBetas) {
      addProtocolEntryReason(logCtx, "anthropic-beta-dropped");
      logDroppedAnthropicBetas({ droppedNames: built.droppedBetaNames, droppedUnrecognized: built.droppedUnrecognizedBetas });
    }
    if (built.strippedOpaqueState) addProtocolEntryReason(logCtx, "opaque-state-stripped");
    return built;
  };
  const rebuildFor = (provider: OcxProviderConfig) => {
    activeProvider = provider;
    stampApiKeyAccountLabel(logCtx, route.providerName, activeProvider);
    releaseRetainedRequestAccounting();
    retainedRequest.request = undefined;
    const rebuilt = buildActiveRequest();
    retainedRequest.request = rebuilt;
    retainRequest(rebuilt);
  };
  try {
    const initialRequest = buildActiveRequest();
    retainedRequest.request = initialRequest;
    retainRequest(initialRequest);
  } catch (error) {
    releaseUnconfirmedBinding();
    releaseRetainedRequest();
    cleanupAbort();
    upstream.abort();
    if (isTranslatorBudgetExceededError(error)) {
      return fail(413, "request translation buffer exceeded the safe limit", "request_too_large", "translation_buffer_limit");
    }
    if (error instanceof NativeOpaqueStateRefusal) {
      // Nothing was sent: this is a refusal before any upstream send.
      markProtocolBlocked(logCtx, { inbound: "messages", reasonCodes: ["feature-unrepresentable", "opaque-state-stripped"] });
      logCtx.errorCode = "unsupported_feature";
      return fail(400, error.message, "invalid_request_error", "unsupported_feature");
    }
    return preparationFailure(error);
  }

  // One inbound request owns one transient send allowance, captured before any key rotation.
  const requestTransientPolicy = isStrictIntegrity ? undefined : transientRetryPolicyFor(activeProvider);
  let transientSendsUsed = 0;
  const sharedSendCap = requestTransientPolicy?.attempts ?? TRANSIENT_RETRY_MAX_ATTEMPTS;
  let initialSendStarted = false;
  const remainingTransientSends = (): number => Math.min(
    requestTransientPolicy ? Math.max(0, requestTransientPolicy.attempts - transientSendsUsed) : Number.POSITIVE_INFINITY,
    sendBudget ? Math.min(sharedSendCap, sendBudget.remainingBaseSends(sharedSendCap)
      + (!initialSendStarted && comboDispatchPermit ? 1 : 0)) : Number.POSITIVE_INFINITY,
  );
  const transientSendAvailable = (): boolean => remainingTransientSends() > 0;
  const nativeOAuthRouteIsCurrent = (binding: NativeOAuthBinding): boolean => {
    const provider = config.providers[binding.instance];
    if (configuredAnthropicInstance(config, binding.instance) !== binding.instance || !provider) return false;
    // Same normalization as the bound target (nativeOAuthRouteTarget): compare routed destinations.
    let routed: OcxProviderConfig;
    try { routed = routedProviderConfig(binding.instance, provider); } catch { return false; }
    return resolveAnthropicMessagesUrl(routed) === routeTarget
      && nativeMessagesDeclineReason({ ...route, provider: routed }, retainedRequest.body ?? {}, config, selector) === undefined;
  };

  // Keep the actual failed wire identity if a later recovery is refused before sending.
  // A 429 remains eligible for explicit same-key retries until that ladder is finished.
  let pendingDistributedFailure: (() => void) | undefined;
  let distributedResponseOwnsKey = true;
  const settleDistributedFailure = () => {
    const record = pendingDistributedFailure;
    pendingDistributedFailure = undefined;
    record?.();
  };
  /** Send the native Messages request under the transient retry policy, re-validating the selected OAuth account or API key at the dispatch boundary. */
  const send = async (recovery?: "rate-limit-429" | "oauth-401" | "oauth-account-403" | "key-429" | "key-401" | "transient-5xx"): Promise<Response> => {
    const remaining = remainingTransientSends();
    if (sendBudget && remaining <= 0) { notePendingUpstreamResponseHeaders(logCtx, undefined); throw new SendBudgetExhaustedError(); }
    if (requestTransientPolicy && remaining <= 0) {
      notePendingUpstreamResponseHeaders(logCtx, undefined);
      throw markProxyError(new Error("native Messages transient send budget exhausted before recovery dispatch"));
    }
    const fetchWithPolicy = requestTransientPolicy ? fetchWithTransientRetry : fetchWithResetRetry;
    const request = retainedRequest.request!;
    return await fetchWithPolicy(
      (transportRecovery?: UpstreamSendRecovery) => fetchWithHeaderTimeout(
        request.url,
        applyUpstreamRecoveryInit({ method: "POST", headers: request.headers, body: request.body }, transportRecovery),
        upstream.signal,
        0, // Final physical send owns the header clock after queued credential/destination refresh.
        requestedStream && !isStrictIntegrity,
        providerFetch(activeProvider, undefined, {
          dispatchReceipt: dispatchReceiptOf(turnAdmissionLease),
          providerName: route.providerName,
          modelId: route.modelId,
          onResponseHeaders: headers => notePendingUpstreamResponseHeaders(logCtx, headers),
          onPhysicalDispatch: sendBudget && comboDispatchPermit ? () => {
            if (!physicalBudget.spendEnforced) {
              // As native Chat: an observe-only start was already claimed before the send.
              reportDispatchSends(sendBudget, 1, comboDispatchPermit, true);
              initialSendStarted = true;
            }
          } : undefined,
          dispatchOverride: async (_input, init, execute, reacquirePacing) => {
            if (oauthBinding) {
              if (!nativeOAuthRouteIsCurrent(oauthBinding)) throw new NativeOAuthSelectionChangedError();
              // The OAuth twin of the key check below: re-resolve through the same selection
              // owner when the committed account or its credential moved since the build.
              for (let attempt = 0; !nativeOAuthBindingIsCurrent(oauthBinding); attempt++) {
                if (attempt >= 3 || (oauthBinding.sameAccountRetry && oauthBinding.manualSelectionGeneration === anthropicRoutingFor(oauthBinding.instance).captureAnthropicManualSelectionGeneration())) throw new NativeOAuthSelectionChangedError();
                try {
                  oauthBinding = await resolveNativeOAuthBindingForInstance(nativeInstance!, config, { routeTarget, sessionKey, model: route.modelId, estimatedPromptBytes: Math.max(estimatedPromptBytes, retainedRequestBytes), expectedAffinityResetGeneration: oauthBinding.affinityResetGeneration, ...routingBindingOpts });
                } catch (error) {
                  if (error instanceof OAuthAccountPausedError || error instanceof OAuthLoginRequiredError
                    || error instanceof AnthropicAccountCooldownError || error instanceof NativeOAuthModelRouteError) throw error;
                  throw new NativeOAuthSelectionChangedError();
                }
                rebuildFor(oauthProvider(oauthBinding));
                applyNativeOAuthLogIdentity(logCtx, route.providerName, oauthBinding, config);
              }
            } else {
              for (let attempt = 0; !providerApiKeySelectionIsCurrent(config, route.providerName, activeProvider); attempt++) {
                if (attempt >= 3) throw markProxyError(new Error("Provider key selection changed repeatedly before native Messages dispatch"));
                let current = resolveCurrentProviderApiKeyTransport(config, route.providerName, activeProvider);
                if (!current && activeProvider.requestPacing?.enabled
                  && (activeProvider.requestPacing.keys || activeProvider.requestPacing.keySelection === "round-robin")) {
                  const fresh = resolveCurrentProviderApiKeyTransport(config, route.providerName, { ...activeProvider, _apiKeyAttempt: undefined });
                  if (fresh) current = selectProactiveApiKeyTransport(config, route.providerName, fresh) ?? fresh;
                }
                if (!current || !retainedRequest.body || nativeMessagesDeclineReason({ ...route, provider: current }, retainedRequest.body, config, selector) !== undefined) {
                  if (!current && isProviderApiKeyPaused(config.providers[route.providerName])) throw new ProviderApiKeyPausedError();
                  throw markProxyError(new Error("Provider key selection is no longer available for native Messages"));
                }
                rebuildFor(current);
                if (current.requestPacing?.enabled
                  && (current.requestPacing.keys || current.requestPacing.keySelection === "round-robin")) {
                  if (!reacquirePacing) throw markProxyError(new Error("Refreshed native Messages dispatch requires pacing readmission"));
                  await reacquirePacing(current, route.modelId);
                }
              }
            }
            // The retry closure may hold a pre-reselection request: send the current one whole.
            const wire = retainedRequest.request!;
            const headers = new Headers(wire.headers);
            const encoding = new Headers(init.headers).get("accept-encoding");
            if (!isStrictIntegrity && !headers.has("accept-encoding") && encoding) headers.set("accept-encoding", encoding);
            const sendingBinding = oauthBinding;
            const snapshot = sendingBinding?.snapshot;
            const providerAccountUuid = sendingBinding?.providerAccountUuid;
            const writerGeneration = snapshot ? captureConfigGeneration() : 0;
            const ownsBearer = snapshot && snapshot.provider === nativeInstance
              && headers.get("authorization") === `Bearer ${snapshot.accessToken}` && !headers.has("x-api-key");
            if (oauthBinding && (!ownsBearer || wire.url !== (integrity?.urlFor(oauthBinding.routeTarget) ?? oauthBinding.routeTarget)
              || !nativeOAuthRouteIsCurrent(oauthBinding) || !nativeOAuthBindingIsCurrent(oauthBinding))) {
              throw new NativeOAuthSelectionChangedError();
            }
            const observeAutoPause = captureAccountAutoPauseAttempt(route.providerName, activeProvider, { config, oauth: sendingBinding?.snapshot,
              decodeBody: isStrictIntegrity ? decodeRequestBody : undefined }, headers);
            const selection = activeProvider._apiKeyAttempt;
            let dispatched: Response;
            const spendReport = createPhysicalSendReporter(physicalBudget, () => ({
              poolId: logCtx.spendPoolId ?? route.providerName, identityId: logCtx.accountLogLabel,
            }), comboDispatchPermit);
            let releaseFamily: (() => void) | undefined;
            let sendOwner: AnthropicPhysicalSendOwnership | null = null;
            let sent = false;
            const commitSend = () => {
              if (init.signal?.aborted) throw init.signal.reason;
              // Claim single-flight revalidation after strict integrity/binding re-checks pass so
              // nativeOAuthBindingIsCurrent does not treat our own in-flight lease as a hold.
              if (snapshot && sendingBinding) {
                const claim = anthropicModelQuotaFor(sendingBinding.instance).claimAnthropicFamilyRevalidation(snapshot.accountId, route.modelId);
                if (!claim) throw new AnthropicAccountCooldownError(1);
                releaseFamily = claim;
              }
              if (init.signal?.aborted) throw init.signal.reason;
              sendOwner = snapshot ? captureAnthropicPhysicalSendOwnership(snapshot, readOnlyAffinity ? null : sessionKey, route.modelId) : null;
              if (snapshot && !sendOwner) throw new NativeOAuthSelectionChangedError();
              // Capture before either accounting path so this request retains its start policy.
              if (spendReport.beforeSend && !spendReport.beforeSend()) {
                if ((logCtx.spendTracker as { refusals?: number } | undefined)?.refusals) throw new NativeMessagesSpendRefusal();
                throw new SendBudgetExhaustedError();
              }
              if (sendBudget) {
                // A combo child shares the request's send budget; a tracker of its own would book twice.
                if (physicalBudget.spendEnforced) initialSendStarted = true;
                else if (initialSendStarted && sendBudget.remainingBaseSends(sharedSendCap) <= 0) throw new SendBudgetExhaustedError();
              } else if (spendTracker) {
                if (!physicalBudget.spendEnforced && !spendTracker.charge({ workflowAlreadyCounted: true })) throw new NativeMessagesSpendRefusal();
              }
              noteProviderAttemptSend(logCtx, route.providerName, activeProvider, logCtx.usageLogInputTokens, transportRecovery ?? recovery);
              observeNativePromptCacheSend(logCtx, { wire, provider: activeProvider, account: snapshot, providerAccountUuid, strict: isStrictIntegrity,
                bodyBytes: retainedRequestBytes, countTokens: isCountTokens, sessionKey, comboChild: sendBudget !== undefined });
              physicalSendsUsed++;
              sent = true;
            };
            let releaseInFlight: (() => void) | undefined;
            try {
              if (!isStrictIntegrity) commitSend();
              if (snapshot && sendingBinding) {
                releaseInFlight = anthropicRoutingFor(sendingBinding.instance).trackAnthropicInFlight(snapshot.accountId);
              }
              const physicalFetch = ((input, physicalInit) => sendWithConnectionPolicy(
                distributedKeyPhysicalFetch(
                  anthropicBillingPhysicalFetch((activeProvider as OcxProviderTransport).fetch ?? execute, route.providerName, activeProvider),
                  route.providerName, activeProvider, wire.url, activeProvider.apiKeyTransport === "bearer" ? "authorization" : "x-api-key"),
                String(input), physicalInit, { providerName: route.providerName, provider: activeProvider }, isStrictIntegrity,
              )) as typeof fetch;
              localUpstream = isLocalUpstream(wire.url);
              dispatched = await fetchWithHeaderTimeout(
                wire.url,
                applyUpstreamRecoveryInit({ ...init, method: "POST", headers, body: wire.body,
                  ...physicalSendObserverInit(observeAutoPause, wire.url),
                  ...(isStrictIntegrity ? physicalSendCommitInit(commitSend) : {}),
                  ...integrity?.sendInit(activeProvider, route.modelId, retainedRequest.body ?? {}, () => {
                    if (sendingBinding) {
                      if (!nativeOAuthRouteIsCurrent(sendingBinding) || !nativeOAuthBindingIsCurrent(sendingBinding)) {
                        throw new NativeOAuthSelectionChangedError();
                      }
                    } else if (!providerApiKeySelectionIsCurrent(config, route.providerName, activeProvider)) {
                      throw new MessagesIntegrityError();
                    }
                  }) }, transportRecovery),
                init.signal ?? upstream.signal,
                resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream }),
                requestedStream && !isStrictIntegrity, physicalFetch,
              );
            } finally {
              try { releaseInFlight?.(); }
              finally {
                try { if (sent && physicalBudget.spendEnforced) spendReport(1); }
                finally {
                  try { spendReport.close?.(); }
                  finally { releaseFamily?.(); }
                }
              }
            }
            if (ownsBearer && snapshot && sendOwner && sendingBinding) {
              try {
                const current = getAccountCredentialWithStatus(snapshot.provider, snapshot.accountId);
                if (anthropicPhysicalSendOwnershipIsCurrent(sendOwner) && nativeOAuthRouteIsCurrent(sendingBinding)
                  && current && !current.needsReauth && current.credential.access === snapshot.accessToken
                  && credentialGeneration(current.credential) === snapshot.generation
                  && current.credential.accountId === providerAccountUuid) {
                  bindAnthropicRefusalCredentialForSend(dispatched, sendOwner, providerAccountUuid);
                  recordAnthropicAccountQuotaFromHeadersForInstance(nativeInstance!, snapshot.accountId, dispatched.headers, writerGeneration, dispatched.status, route.modelId, snapshot.generation, !isCountTokens);
                  if (dispatched.ok && !current.paused && recordDetour && sessionKey) {
                    anthropicRoutingFor(sendingBinding.instance).confirmAnthropicSessionAffinity(sessionKey, snapshot.accountId, Date.now(), route.modelId, claudeAgentId);
                  }
                }
              } catch { /* Passive observation must not fail the response. */ }
            }
            const ownsDistributedKey = !selection?.distributed
              || distributedKeyResponseOwner(dispatched, config, route.providerName) !== null;
            distributedResponseOwnsKey = ownsDistributedKey;
            const failureStatus = dispatched.status;
            pendingDistributedFailure = selection?.distributed && ownsDistributedKey && (failureStatus === 401 || failureStatus === 429)
              && !isNonReplayableResponse(dispatched)
              ? () => { recordDistributedResponseFailure(dispatched, config, route.providerName, req.signal); }
              : undefined;
            if (!isStrictIntegrity && !dispatched.ok) await recordKeyAttemptFailure(logCtx, dispatched, init.signal ?? upstream.signal);
            return observeAutoPause ? observeAutoPause(dispatched) : dispatched;
          },
        }),
      ),
      {
        abortSignal: upstream.signal,
        label: safeHostLabel(request.url),
        ...(isStrictIntegrity ? { attempts: 1 } : {}),
        ...(requestTransientPolicy
          ? {
            attempts: remaining,
            onSendsConsumed: (sends: number) => { transientSendsUsed += Math.max(0, sends); },
          }
          : {}),
      },
    );
  };
  const discard = (response: Response) => {
    try { void response.body?.cancel().catch(() => {}); } catch { /* already closed */ }
  };

  let response: Response;
  try {
    response = await send();
    if (isStrictIntegrity && oauthBinding) {
      // Settle the actual send for future turns only: no refresh, selection or resend.
      try {
        const binding = oauthBinding;
        if (response.status === 529 && !readOnlyAffinity && binding.sessionKey) {
          anthropicRoutingFor(binding.instance).releaseUnconfirmedAnthropicSessionAffinity(binding.sessionKey, binding.snapshot.accountId);
        }
        await rotateAnthropicAccountOnResponseForInstance(binding.instance, response, {
          config, accountId: binding.snapshot.accountId, model: route.modelId,
          sessionKey: readOnlyAffinity ? null : binding.sessionKey, decision: binding.routeDecision,
          signal: upstream.signal, canRetry: false, decodeBody: decodeRequestBody,
          strikeRequestKey: anthropicStrikeKey,
          currentDecision: () => {
            if (!nativeOAuthRouteIsCurrent(binding)) throw new NativeOAuthSelectionChangedError();
            const resolved = resolveAnthropicModelRouteForInstance(binding.instance, config, route.modelId);
            if (resolved.error) throw new NativeOAuthModelRouteError(`Invalid Anthropic model routes: ${resolved.error}`);
            return resolved.decision;
          },
        });
      } catch { /* Passive settlement must preserve the first upstream response. */ }
    }
    if (!isStrictIntegrity) {
    let retryPolicy: ReturnType<typeof rateLimitRetryPolicyFor> | undefined;
    let retries = 0;
    let billingRecoveryActive = false;
    const keySendAvailable = () => transientSendAvailable()
      && (!billingRecoveryActive || Math.max(physicalSendsUsed, physicalBudget.used) < physicalBudget.policy.maxTotalModelSends);
    let autoPauseMoves = 0;
    const recoveryPasses = activeProvider._apiKeyAttempt?.distributed ? activeProvider.apiKeyPool?.length ?? 1 : 1;
    for (let pass = 0; ; pass++) {
      const priorResponse = response;
      for (; wasAccountAutoPaused(response) && !oauthBinding && config.providers[route.providerName]?.apiKey && autoPauseMoves < 3 && keySendAvailable(); autoPauseMoves++) {
        const fresh = resolveCurrentProviderApiKeyTransport(config, route.providerName, { ...activeProvider, _apiKeyAttempt: undefined });
        const next = fresh && (selectProactiveApiKeyTransport(config, route.providerName, fresh) ?? fresh);
        if (!next) break;
        try { void response.body?.cancel().catch(() => {}); } catch { /* closed */ }
        rebuildFor(next);
        response = await send("key-401");
      }

      // A credential-scoped 401 on a static key pool says nothing about the sibling keys.
      while (response.status === 401 && distributedResponseOwnsKey && hasKeyPoolFailover(activeProvider) && keySendAvailable()) {
        const rotated = rotateProviderTransportOn401(config, route.providerName, activeProvider, {
          now: Date.now(),
          attemptedKey: activeProvider.apiKey,
          attemptedSelection: activeProvider._apiKeyAttempt,
        });
        pendingDistributedFailure = undefined; // Rotation already records this physical failure.
        if (!rotated) break;
        discard(response);
        rebuildFor(rotated);
        response = await send("key-401");
      }
      while ((response.status === 400 || response.status === 402) && distributedResponseOwnsKey && hasKeyPoolFailover(activeProvider)) {
        const rotated = await rotateAnthropicBillingKeyOnResponse(response, config, route.providerName, activeProvider, { signal: upstream.signal });
        if (!rotated) break;
        billingRecoveryActive = true;
        if (!keySendAvailable()) break;
        discard(response);
        rebuildFor(rotated);
        response = await send("key-401");
      }
      // The billing loop above consumed this response; only a later loop may hand it a new refusal.
      const billingLoopResponse = response;
      if (pass === 0) retryPolicy = oauthBinding ? undefined : rateLimitRetryPolicyFor(activeProvider);
      // A refusal this proxy synthesized for a reset replay is not a provider rate limit.
      while (
        response.status === 429
        && distributedResponseOwnsKey
        && !isNonReplayableResponse(response)
        && retryPolicy
        && retries < retryPolicy.attempts
        && keySendAvailable()
      ) {
        retries += 1;
        for await (const _ of prepareSameTarget429Wait({
          body: response.body,
          signal: upstream.signal,
          delayMs: rateLimitRetryDelayMs(retryPolicy, response.headers.get("retry-after"), Date.now()),
        })) { /* pre-stream wait */ }
        if (upstream.signal.aborted) throw upstream.signal.reason;
        response = await send("rate-limit-429");
      }
      while (response.status === 429 && distributedResponseOwnsKey && !isNonReplayableResponse(response) && hasKeyPoolFailover(activeProvider)) {
        const rotated = rotateProviderTransportOn429(config, route.providerName, activeProvider, {
          retryAfter: response.headers.get("retry-after"),
          now: Date.now(),
          attemptedKey: activeProvider.apiKey,
          attemptedSelection: activeProvider._apiKeyAttempt,
          usageLimit: await peekUsageLimit(response),
        });
        pendingDistributedFailure = undefined; // Rotation already records this physical failure.
        if (!rotated) break;
        // Rotation already recorded the cooldown; keep the terminal 429 when no send remains.
        if (!keySendAvailable()) break;
        discard(response);
        rebuildFor(rotated);
        response = await send("key-429");
      }
      if (response === priorResponse || isNonReplayableResponse(response) || !keySendAvailable()) break;
      // Billing class transitions share the physical-send ceiling; distributed-only
      // transitions additionally retain their original bounded pool-pass allowance.
      if (wasAccountAutoPaused(response) && autoPauseMoves < 3) continue;
      if (distributedResponseOwnsKey && (
        (billingRecoveryActive && [401, 429].includes(response.status))
        || (activeProvider.adapter === "anthropic" && hasKeyPoolFailover(activeProvider) && [400, 402].includes(response.status) && response !== billingLoopResponse)
      )) continue;
      if (!activeProvider._apiKeyAttempt?.distributed || !distributedResponseOwnsKey
        || (response.status !== 401 && response.status !== 429) || pass + 1 >= recoveryPasses) break;
    }
    settleDistributedFailure();
    const oauthRetryKey = {};
    const triedAccountIds = new Set<string>();
    let oauthFailovers = 0;
    while (oauthBinding && (response.status === 429 || response.status === 403 || response.status === 401 || (response.status === 529 && oauthFailovers === 0))) {
      const sendingBinding = oauthBinding;
      triedAccountIds.add(sendingBinding.snapshot.accountId);
      let nextAccountId: string | null = null;
      if (response.status === 529) {
        const routing = anthropicRoutingFor(sendingBinding.instance);
        if (transientSendAvailable()) {
          const alternate = routing.pickAlternateAnthropicAccount(
            config, sendingBinding.snapshot.accountId, Date.now(), sendingBinding.routeDecision, route.modelId, triedAccountIds,
          );
          if (alternate) nextAccountId = alternate;
        }
      } else {
        nextAccountId = await rotateAnthropicAccountOnResponseForInstance(sendingBinding.instance, response, {
          config, accountId: sendingBinding.snapshot.accountId, model: route.modelId,
          sessionKey: readOnlyAffinity ? null : sendingBinding.sessionKey, decision: sendingBinding.routeDecision,
          excludedAccountIds: triedAccountIds,
          currentDecision: () => {
            if (!nativeOAuthRouteIsCurrent(sendingBinding)) throw new NativeOAuthSelectionChangedError();
            const resolved = resolveAnthropicModelRouteForInstance(sendingBinding.instance, config, route.modelId);
            if (resolved.error) throw new NativeOAuthModelRouteError(`Invalid Anthropic model routes: ${resolved.error}`);
            return resolved.decision;
          },
          signal: upstream.signal, requestKey: oauthRetryKey, strikeRequestKey: anthropicStrikeKey,
          canRetry: transientSendAvailable() && oauthFailovers < ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST,
        });
      }
      if (!nextAccountId || sendingBinding.affinityResetGeneration !== anthropicRoutingFor(sendingBinding.instance).affinityResetGeneration()) break;
      const recovery = response.status === 401 ? "oauth-401" : response.status === 403 ? "oauth-account-403" : response.status === 529 ? "transient-5xx" : "rate-limit-429";
      const refusedHeaders = retainedRequest.request!.headers;
      const refusedProvider = activeProvider;
      const refusedLogProvider = logCtx.provider;
      const sendsBeforeRetry = physicalSendsUsed;
      discard(response); // Release the old transport before awaiting a replacement credential.
      try {
        oauthBinding = await resolveNativeOAuthBindingForInstance(nativeInstance!, config, { routeTarget,
          sessionKey, model: route.modelId, candidateAccountId: nextAccountId,
          previousAccountId: sendingBinding.snapshot.accountId,
          previousPoolMoveFromAccountId: sendingBinding.poolMove?.fromAccountId ?? sendingBinding.snapshot.accountId,
          previousPoolMove: sendingBinding.poolMove,
          previousAffinityMove: sendingBinding.affinityMove,
          previousAffinityReason: sendingBinding.affinityReason,
          recoveryStatus: response.status, recoveryHeaders: response.headers,
          expectedRecoverySelection: sendingBinding.selection,
          expectedRecoveryRouteDecision: sendingBinding.routeDecision, expectedAffinityResetGeneration: sendingBinding.affinityResetGeneration,
          ...routingBindingOpts,
        });
        oauthFailovers++;
        rebuildFor(oauthProvider(oauthBinding));
        applyNativeOAuthLogIdentity(logCtx, route.providerName, oauthBinding, config);
        response = await send(recovery);
      } catch (error) {
        const cause = error instanceof UpstreamRetryEvidenceError ? error.cause : error;
        if (!upstream.signal.aborted && cause instanceof NativeOAuthSelectionChangedError && physicalSendsUsed === sendsBeforeRetry
          && sendingBinding.affinityResetGeneration !== anthropicRoutingFor(sendingBinding.instance).affinityResetGeneration()) {
          oauthBinding = sendingBinding;
          activeProvider = refusedProvider;
          applyNativeOAuthLogIdentity(logCtx, route.providerName, oauthBinding, config);
          logCtx.provider = refusedLogProvider;
          const fallback = new Response(null, { status: response.status, headers: response.headers });
          carryAnthropicRefusalCredential(response, fallback);
          response = fallback;
          notePendingUpstreamResponseHeaders(logCtx, fallback.headers);
          dispatchMask = responseCredentialMask(response, refusedHeaders);
          break;
        }
        throw error;
      }
    }
    }
    if (!response.ok) releaseUnconfirmedBinding();
  } catch (error) {
    notePendingUpstreamResponseHeaders(logCtx, undefined);
    releaseUnconfirmedBinding();
    releaseRetainedRequest();
    cleanupAbort();
    upstream.abort();
    const restartCut = restartCutOf();
    if (restartCut) {
      finishLog(503, "Proxy shutdown interrupted this request");
      return restartCut;
    }
    if (req.signal.aborted) return fail(499, "Client cancelled request", "api_error");
    settleDistributedFailure();
    const sendError = error instanceof UpstreamRetryEvidenceError ? error.cause : error;
    if (sendError instanceof RequestPacingQueueOverloadError) {
      const refusal = markProxyError(fail(429, sendError.message, "rate_limit_error"), sendError.reason === "keys_exhausted" ? undefined : "pacing");
      const advice = formatClientRetryAfter(sendError.retryAfterSeconds);
      if (advice !== undefined) refusal.headers.set("Retry-After", advice);
      return refusal;
    }
    if (sendError instanceof SendBudgetExhaustedError) {
      const refusal = workflowSendCeilingRefusalResponse(logCtx, req.headers.get("x-codex-parent-thread-id")?.trim() || undefined);
      if (refusal) { finishLog(429); return nativeWorkflowRefusalResponse(refusal); }
      return fail(429, sendError.message, "send_budget_exhausted", "send_budget_exhausted");
    }
    if (sendError instanceof NativeMessagesSpendRefusal) {
      const refusal = workflowRefusalResponse(logCtx.errorCode === "workflow_sends_exhausted"
        ? "workflow-sends-exhausted" : "workflow-spend-exhausted", logCtx, undefined, undefined, logCtx.spendRefusalDetail);
      finishLog(429);
      return nativeWorkflowRefusalResponse(refusal);
    }
    const localRefusal = localOAuthFailure(sendError);
    if (localRefusal) return localRefusal;
    if (sendError instanceof NativeOAuthSelectionChangedError) return fail(409, sendError.message, "api_error");
    if (sendError instanceof NativeOAuthModelRouteError) return fail(400, "Invalid Anthropic model routes", "invalid_request_error", undefined, sendError.message);
    if (sendError instanceof NativeOpaqueStateRefusal) {
      logCtx.errorCode = "unsupported_feature";
      return fail(400, sendError.message, "invalid_request_error", "unsupported_feature");
    }
    if (isTranslatorBudgetExceededError(error)) {
      return fail(413, "request translation buffer exceeded the safe limit", "request_too_large", "translation_buffer_limit");
    }
    if (sendError instanceof Error && isProxyError(sendError)) return fail(502, sendError.message, "api_error");
    return failEvidence(502, error instanceof Error ? error.message : String(error), "api_error", "transport_failed");
  }
  const commitHeaders = retainedRequest.request!.headers;
  const oauthToolNames = retainedRequest.request!.oauthToolNames;
  const quotaKind = isStrictIntegrity && response.status === 429 && oauthBinding && !isCountTokens
    && logCtx.client === "claude_code" && !req.signal.aborted && !upstream.signal.aborted
    ? classifyAnthropic429(response.headers) : undefined;
  // The integrity settlement above already classified and cooled an account-scoped 403.
  const accountRefused = isStrictIntegrity && response.status === 403 && oauthBinding && !isCountTokens
    && logCtx.client === "claude_code" && !req.signal.aborted && !upstream.signal.aborted
    && await anthropicAccountRefusalVerdict(response);
  const freshRoute = (quotaKind === "shared-quota" || quotaKind === "family-quota" || accountRefused) && oauthBinding && nativeOAuthRouteIsCurrent(oauthBinding)
    ? resolveAnthropicModelRouteForInstance(oauthBinding.instance, config, route.modelId) : undefined;
  releaseRetainedRequest();

  dispatchMask ??= responseCredentialMask(response, commitHeaders);
  if (isStrictIntegrity) {
    settleDistributedFailure();
    // A quota or account refusal whose retry is sure to leave the refused account is answered with a retryable hold.
    // Every condition fails closed to forwarding the upstream refusal: a verified Claude Code client, a
    // live caller, the route still current and re-resolved, and the routing owner's proof of an alternate.
    if (freshRoute && !freshRoute.error && oauthBinding
      && anthropicRoutingFor(nativeInstance!).anthropicRetryHasAlternate(Date.now(), freshRoute.decision, route.modelId, oauthBinding.snapshot.accountId, QUOTA_RETRY_HINT_DELAY_MS)) {
      discard(response);
      cleanupAbort();
      logCtx.errorCode = accountRefused ? "account_refusal_retry" : "account_quota_retry";
      const holdMessage = accountRefused
        ? "Anthropic refused the Claude account serving this session; retry to continue on another account."
        : "The Claude account serving this session reached its usage limit; retry to continue on another account.";
      const retryable = markProxyError(fail(429, holdMessage, "rate_limit_error"));
      retryable.headers.set("retry-after", formatClientRetryAfter(QUOTA_RETRY_HINT_DELAY_MS / 1000)!);
      return retainUpstreamMessagesRequestId(retryable, response.headers);
    }
    const strictSource = response;
    const strictSse = response.ok && response.body !== null && isEventStream(response.headers);
    const sseBridge = strictSse ? createStrictSseFrameBridge() : undefined;
    response = await publicStrictMessagesResponse(
      response,
      dispatchMask,
      upstream.signal,
      sseBridge ? { sseFrameSink: sseBridge.sink } : undefined,
    );
    const headers = response.headers;
    const sse = isEventStream(headers);
    const guard = resolvePassthroughBodyGuard(config, upstream.signal);
    transferTurnToStream();
    if (!sse && response.ok && !isCountTokens) onFirstOutput?.();
    const relayed = response.body && tapAnthropicSseForLog(response.body, logCtx, (status, meta) => {
      try {
        cleanupAbort();
        if (isCountTokens) delete logCtx.usage;
        else bindUsage(logCtx.usage);
        finishLog(status, undefined, meta);
      }
      finally { releaseStreamTurn(); }
    }, { ...guard, onPrefill: nativePromptCacheObservation(logCtx),
      ...(sse && onFirstOutput ? { onFirstOutput } : {}),
      verbatim: {
        status: response.status,
        inspectSse: sse,
        contentEncoding: headers.get("content-encoding"),
        ...(sse && sseBridge ? { preDecodedFrames: sseBridge.consumer } : {}),
      } });
    if (!relayed) { cleanupAbort(); releaseStreamTurn(); finishLog(response.status); }
    const strictOut = new Response(relayed, { status: response.status, headers });
    carryAnthropicRefusalCredential(strictSource, strictOut);
    return strictOut;
  }

  // The last pool account refused on spent quota and rotation found no replacement: answer the
  // usage limit with its reset (#6991), as the bridge lane does, not the upstream "try again later".
  const poolUsageLimit = response.status === 429 && oauthBinding
    ? anthropicRoutingFor(nativeInstance!).anthropicPoolUsageLimitAfterRefusal(Date.now(), oauthBinding.routeDecision, route.modelId)
    : null;
  if (poolUsageLimit) {
    discard(response);
    cleanupAbort();
    logCtx.errorCode = "usage_limit_reached";
    return retainUpstreamMessagesRequestId(localOAuthFailure(poolUsageLimit)!, response.headers);
  }
  if (!response.ok) {
    let bodyText = "";
    let readCut = false;
    try {
      const read = await readBoundedResponseBody(response, { signal: upstream.signal, maxBytes: MAX_NATIVE_MESSAGES_ERROR_BYTES });
      if (read.displaySafe) bodyText = read.text;
    } catch { readCut = true; /* status-only fallback, unless the restart cut the read */ }
    cleanupAbort();
    // A restart that cut the body read is not the upstream's status: answer by the receipt. An error
    // body read in full before the cut keeps its own answer.
    const restartCut = readCut ? restartCutOf() : undefined;
    if (restartCut) {
      upstream.abort();
      finishLog(503, "Proxy shutdown interrupted this request");
      return restartCut;
    }
    if (req.signal.aborted) {
      upstream.abort();
      return fail(499, "Client cancelled request", "api_error");
    }
    const usageHolds = refusalUsageHolds(config, route, response, bodyText);
    return retainUpstreamMessagesRequestId(attachModelHolds(attachCredentialMask(nativeMessagesErrorResponse(response, bodyText, logCtx, finishLog, route.providerName, activeProvider,
      sendBudget !== undefined || usageHolds?.length === 0), dispatchMask), usageHolds), response.headers);
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream") && response.body) {
    // `upstream` follows req.signal and is also what shutdown and turn release abort, so both
    // the client leaving and this lane's own abort read as a cancel, not as a failed stream.
    const bodyGuard = {
      ...resolvePassthroughBodyGuard(config, upstream.signal),
      onPrefill: nativePromptCacheObservation(logCtx),
      ...(activeProvider.anthropicEofTolerance === true ? { eofTolerant: true } : {}),
    };
    const replay = { committed: false, pending: false };
    const raw = sendBudget ? observeNativeMessagesReplayBoundary(response.body, logCtx, replay) : response.body;
    const observed = observeNativePromptCacheResponse(logIds && onFirstOutput ? observeFirstChunk(raw, onFirstOutput) : raw, logCtx);
    const renamed = oauthToolNames
      ? restoreOAuthToolNamesInSse(observed, oauthToolNames, translatorBudget)
      : observed;
    // A usage limit can also arrive inside a 200 stream, where only the error frame states it.
    let streamHolds: readonly ModelHold[] | undefined;
    const streamUsageLimit = (error: Rec) => {
      const text = (value: unknown) => typeof value === "string" ? value : undefined;
      const evidence = usageLimitEvidence(httpStatusFromTerminalError(
        { type: text(error.type), code: text(error.code), message: text(error.message) }) ?? 502, error);
      if (!evidence) return undefined;
      streamHolds = providerUsageHolds(config, route.providerName, route.modelId, evidence);
      if (sendBudget) streamHolds = comboStreamHolds(streamHolds);
      const named = streamHolds ?? nameModelHolds([unnamedUsageHold(evidence.resetsAt, evidence.recheckAt)], route.providerName, route.modelId);
      return { message: usageLimitSentence(evidence, named, route.modelId), spentAccount: streamHolds?.length === 0 };
    };
    // Before output a combo judges this frame to hop and cool, so its wording stays; only the verdict is kept.
    const clientUsageLimit = (error: Rec) => {
      const spent = streamUsageLimit(error);
      return !sendBudget || replay.committed ? spent : undefined;
    };
    const frames = new MessagesSseFrameContext();
    const echoed = echoRequestedModel(renamed, echoModel ?? requestedModel, frames);
    let toolRefusal: string | undefined;
    const source = declaredInlineTools !== undefined
      ? guardNativeMessagesEmptyToolCatalog(echoed, translatorBudget, message => {
        toolRefusal = message;
        logCtx.errorCode = UNDECLARED_TOOL_CALL_ERROR_CODE;
      }, declaredInlineTools, frames)
      : echoed;
    if (requestedStream) {
      transferTurnToStream();
      const clientFilter = createMessagesSseErrorFilter(frames, clientUsageLimit);
      const relayed = tapAnthropicSseForLog(source, logCtx, (status, meta) => {
        try {
          cleanupAbort();
          bindUsage(logCtx.usage);
          finishLog(toolRefusal ? 502 : status, toolRefusal, toolRefusal ? { ...meta, terminalStatus: "failed" } : meta);
        } finally {
          // A discarded child cancels its reader, not the shared parent turn. Detach its
          // controller before aborting local transport work, while the ladder remains bound.
          releaseStreamTurn();
          if (toolRefusal || meta.closeReason !== "terminal") upstream.abort();
        }
      }, bodyGuard, frames, nativeInstance ? clientFilter : undefined);
      // A configured Messages provider words an oversized-input refusal its own way; Claude Code
      // compacts only on Anthropic's wording (devlog/_plan/261009_claude_1m_default/010). The
      // rewrite buffers whole frames, so it sits after the tap: stall detection keeps timing raw
      // upstream bytes. Real Anthropic pools refuse pre-stream in that wording and keep one relay.
      const clientStream = nativeInstance ? relayed : relaySseWithPayloadRewrite(relayed, claudeOverflowSsePayload, translatorBudget, messagesSseFrameHooks(frames), clientFilter);
      let delivered = retainUpstreamMessagesRequestId(new Response(clientStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive" },
      }), response.headers);
      if (sendBudget) {
        try {
          const preflight = await preflightNativeMessagesResponse(attachCredentialMask(delivered, dispatchMask), logCtx, translatorBudget, replay);
          if (preflight.kind === "failed") { bindUsage(logCtx.usage); return attachModelHolds(preflight.response, streamHolds); }
          delivered = new Response(watchFirstOutput(preflight.response.body!), { status: preflight.response.status, headers: preflight.response.headers });
        } catch (error) {
          committed ||= replay.committed || replay.pending;
          cleanupAbort(); releaseStreamTurn(); upstream.abort();
          if (req.signal.aborted) return fail(499, "Client cancelled request", "api_error");
          if (isTranslatorBudgetExceededError(error)) return fail(502, "upstream translation buffer exceeded the safe limit", "api_error", "translation_buffer_limit");
          return fail(502, "upstream Messages stream failed before output", "api_error");
        }
      }
      return delivered;
    }
    // A non-streaming caller whose upstream streamed anyway: fold the stream into one message.
    const tapState: { closeReason?: FinalRequestLogMeta["closeReason"]; meta?: FinalRequestLogMeta } = {};
    let tapped = tapAnthropicSseForLog(source, logCtx, (_status, meta) => {
      tapState.closeReason = meta.closeReason;
      tapState.meta = meta;
    }, bodyGuard);
    const collectorVerdictSink: MessagesFailureVerdictSink = {};
    try {
      if (sendBudget) {
        const preflight = await preflightNativeMessagesResponse(attachCredentialMask(new Response(tapped, { headers: response.headers }), dispatchMask), logCtx, translatorBudget, replay);
        if (preflight.kind === "failed") {
          cleanupAbort(); upstream.abort(); bindUsage(logCtx.usage);
          finishLog(preflight.response.status, logCtx.upstreamError);
          return preflight.response;
        }
        committed = true;
        tapped = watchFirstOutput(preflight.response.body!);
      }
      const message = await collectAnthropicMessage(tapped, echoModel ?? requestedModel, translatorBudget, collectorVerdictSink);
      cleanupAbort();
      bindUsage(logCtx.usage);
      // The collector remembers an error frame and keeps reading to EOF, so neither the frame nor the
      // tap's close reason proves which came first. The recorded cut and the receipt decide.
      const foldedCut = tapState.closeReason === "client_cancel" || message.type === "error" ? restartCutOf() : undefined;
      if (foldedCut) {
        finishLog(503, "Proxy shutdown interrupted this request");
        return foldedCut;
      }
      if (tapState.closeReason === "client_cancel" || req.signal.aborted) {
        return fail(499, "Client cancelled request", "api_error");
      }
      if (message.type === "error") {
        const error = isRec(message.error) ? message.error : {};
        const text = typeof error.message === "string" ? error.message : "upstream stream failed";
        if (toolRefusal) {
          upstream.abort();
          finishLog(502, toolRefusal, { closeReason: "terminal", terminalStatus: "failed" });
          return fail(502, toolRefusal, "api_error", UNDECLARED_TOOL_CALL_ERROR_CODE);
        }
        const baselineOverflow = isNativeOverflowError(error, text);
        // The tap's own verdict (a reset, a stall, the byte cap) closes this row with the same meta
        // as the streaming lane's row; a plain upstream error event keeps the non_stream row.
        const tapMeta = tapState.meta;
        if (tapMeta && (tapMeta.terminalStatus || tapMeta.closeReason !== "terminal")) finishLog(502, text, tapMeta);
        if (upstreamErrorIsLocal(logCtx) && (logCtx.terminalSource === "synthetic" || tapMeta?.closeReason === "body_stall" || tapMeta?.closeReason === "body_overflow")) {
          const count = boundedMessagesDisplayCount(bodyGuard.maxBytes);
          const seconds = boundedMessagesDisplayCount(Math.round(bodyGuard.stallMs / 1000));
          const localMessage = new Map<string, string>([
            ["body_overflow", count === undefined ? "anthropic passthrough body exceeded the safe limit" : `anthropic passthrough body exceeded ${count} bytes`],
            ["body_stall", seconds === undefined ? "anthropic passthrough body stalled" : `anthropic passthrough body stalled: no upstream bytes for ${seconds}s`],
            ["stream_error_stop", 'upstream ended the turn with stop_reason "error"'],
            ["stream_ended_early", "anthropic passthrough upstream stream ended before message_stop"],
            ["stream_failed", "The proxy could not reach or read the provider."],
          ]).get(logCtx.failureDetail?.code ?? "");
          if (localMessage !== undefined) return markProxyError(fail(502, localMessage, "api_error", undefined, text), logCtx.failureDetail?.code === "body_overflow" ? "body_overflow" : logCtx.failureDetail?.code === "body_stall" ? "body_stall" : undefined);
        }
        const legacy = anthropicErrorBody(baselineOverflow ? 400 : 502,
          redactSecretString(baselineOverflow ? claudePromptTooLongMessage(text) : text),
          baselineOverflow ? "invalid_request_error" : "api_error");
        const overflow = messagesOverflowPresentation((legacy.error as Rec).message);
        if (baselineOverflow) return failEvidence(400, text, "invalid_request_error", undefined, overflow, error, legacy);
        const spent = streamUsageLimit(error);
        // A combo child keeps its status, which sets its cooldown; a direct turn is answered like a pre-stream refusal.
        const failed = spent && !sendBudget ? fail(429, spent.message, "rate_limit_error", spent.spentAccount ? undefined : "usage_limit_reached", text)
          : failEvidence(502, text, "api_error", undefined, overflow, error, legacy);
        return attachModelHolds(failed, spent && streamHolds);
      }
      const finalStatus = collectorVerdictSink.collectedErrorEvent ? 502 : 200;
      finishLog(finalStatus);
      const collected = collectorVerdictSink.collected ?? message;
      const originalError = isRec(collected.error) ? collected.error : {};
      const clientMessage = collectorVerdictSink.collectedErrorEvent ? ownedAnthropicErrorPayload({ status: 200,
        type: typeof originalError.type === "string" ? originalError.type : undefined,
        code: typeof originalError.code === "string" ? originalError.code : undefined,
        overflow: messagesRelayedOverflowPresentation(JSON.stringify(collected), collected),
        evidence: { status: 200, message: typeof originalError.message === "string" ? originalError.message : undefined },
      }) : message;
      const collectedResponse = retainUpstreamMessagesRequestId(Response.json(clientMessage, { status: finalStatus }), response.headers);
      if (committed && finalStatus >= 400) markResponseNonReplayable(collectedResponse);
      return collectedResponse;
    } catch (error) {
      committed ||= replay.committed || replay.pending;
      cleanupAbort();
      upstream.abort();
      bindUsage(logCtx.usage);
      const restartCut = restartCutOf();
      if (restartCut) {
        finishLog(503, "Proxy shutdown interrupted this request");
        return restartCut;
      }
      if (req.signal.aborted) return fail(499, "Client cancelled request", "api_error");
      if (isTranslatorBudgetExceededError(error)) {
        return fail(413, "upstream translation buffer exceeded the safe limit", "request_too_large", "translation_buffer_limit");
      }
      return failEvidence(502, error instanceof Error ? error.message : String(error), "api_error", "transport_failed");
    }
  }

  let read;
  try {
    const jsonBodyReadMs = resolveJsonBodyReadTimeoutMs(config.stallTimeoutSec, { localUpstream }, config.connectTimeoutMs);
    read = await readBoundedResponseBody(response, {
      signal: upstream.signal,
      maxBytes: MAX_NATIVE_MESSAGES_JSON_BYTES,
      totalTimeoutMs: localUpstream ? 0 : jsonBodyReadMs,
      inactivityTimeoutMs: jsonBodyReadMs,
    });
  } catch (error) {
    cleanupAbort();
    upstream.abort();
    const restartCut = restartCutOf();
    if (restartCut) {
      finishLog(503, "Proxy shutdown interrupted this request");
      return restartCut;
    }
    if (req.signal.aborted) return fail(499, "Client cancelled request", "api_error");
    return failEvidence(502, error instanceof Error ? error.message : String(error), "api_error", "transport_failed");
  }
  cleanupAbort();
  if (read.oversized) {
    upstream.abort();
    return fail(502, "upstream response exceeded the safe limit", "api_error", "translation_buffer_limit");
  }
  let parsedMessage: unknown;
  try {
    parsedMessage = JSON.parse(read.text);
  } catch {
    return fail(502, "upstream returned malformed Messages JSON", "api_error");
  }
  if (!isRec(parsedMessage) || parsedMessage.type !== "message") {
    return fail(502, "upstream response was not a Messages result", "api_error");
  }
  confirmNativePromptCachePrefill(logCtx, parsedMessage);
  const message = oauthToolNames
    ? restoreOAuthToolNamesInMessage(parsedMessage, oauthToolNames)
    : parsedMessage;
  const undeclaredTool = declaredInlineTools !== undefined ? nativeMessagesClientToolName(message, declaredInlineTools) : undefined;
  if (undeclaredTool !== undefined) {
    logCtx.errorCode = UNDECLARED_TOOL_CALL_ERROR_CODE;
    return fail(502, undeclaredToolCallMessage(), "api_error", UNDECLARED_TOOL_CALL_ERROR_CODE);
  }
  bindUsage(anthropicUsageToOcx(isRec(message.usage) ? message.usage : undefined));
  if (Array.isArray(message.content) && message.content.length > 0) onFirstOutput?.();
  try {
    translatorBudget.chargeRetained(Buffer.byteLength(read.text) * 2, { kind: "live_transient" });
  } catch (error) {
    if (isTranslatorBudgetExceededError(error)) {
      return fail(502, "upstream translation buffer exceeded the safe limit", "api_error", "translation_buffer_limit");
    }
    throw error;
  }
  // The client's selector, not the wire id, as the translated lane answers.
  message.model = echoModel ?? requestedModel;
  const serialized = JSON.stringify(message);
  finishLog(200);
  if (requestedStream) {
    return retainUpstreamMessagesRequestId(new Response(messageAsSse(message), {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
    }), response.headers);
  }
  return retainUpstreamMessagesRequestId(new Response(serialized, { status: 200, headers: { "Content-Type": "application/json" } }), response.headers);
}

/** A folded stream error that refuses an oversized input (same gate as the SSE rewrite). */
function isNativeOverflowError(error: Rec, message: string): boolean {
  const sized = error.type === "invalid_request_error" || error.type === "request_too_large";
  return sized && !isThroughputLimitText(message)
    && (error.code === "context_length_exceeded" || isContextOverflowText(message));
}

/**
 * A non-OK upstream answer in Anthropic shape. Status and retry policy follow the translated
 * Messages path, so a client sees the same contract on either lane: transient 5xx become 529
 * with a retry hint, and a proxy-side replay refusal keeps its no-retry marking.
 */
function nativeMessagesErrorResponse(response: Response, bodyText: string, logCtx: RequestLogContext, finishLog: NativeMessagesFinishLog, providerName: string, provider: OcxProviderConfig, usageLimitDefault: boolean): Response {
  let upstreamType: string | undefined;
  let upstreamCode: string | undefined;
  let upstreamMessage: string | undefined;
  try {
    const parsed = JSON.parse(bodyText) as Rec;
    captureUpstreamErrorClass(logCtx, parsed);
    const details = isRec(parsed.error) ? parsed.error : parsed;
    if (typeof details.type === "string") upstreamType = details.type;
    if (typeof details.code === "string") upstreamCode = details.code;
    if (typeof details.message === "string" && details.message.trim()) {
      upstreamMessage = redactSecretString(details.message.trim());
    }
  } catch { /* keep generic classification */ }
  const detail = formatAnthropicErrorBody(response.status, response.headers, bodyText);
  const rawMessage = upstreamMessage
    ?? (detail ? `Provider error ${response.status}: ${detail}` : `Provider error ${response.status}`);
  const zenOptions = {
    status: response.status,
    providerName,
    baseUrl: provider.baseUrl,
    adapter: provider.adapter,
    authMode: provider.authMode,
    hasApiKey: Boolean(provider.apiKey?.trim()),
    upstreamRetryAfter: response.headers.get("retry-after"),
    upstreamErrorType: upstreamType,
    upstreamErrorCode: upstreamCode,
    supportsHttpSameKeyRetry: true,
  };
  const message = enrichOpenCodeZenUpstreamMessage(rawMessage, zenOptions);
  const clientZenMessage = message === rawMessage ? undefined : enrichOpenCodeZenUpstreamMessage(
    "The provider rate limit was reached; retry later.",
    { ...zenOptions, upstreamRetryAfter: /try again in \d/i.test(rawMessage) ? "0" : zenOptions.upstreamRetryAfter },
  );
  const classified = classifyError(
    response.status,
    upstreamType ?? (response.status === 401 ? "authentication_error"
      : response.status === 429 ? "rate_limit_error"
        : response.status >= 500 ? "api_error" : "invalid_request_error"),
    message,
  );
  const safeMessage = redactSecretString(classified.message);
  const replayRefusal = isReplayRefusalResponse(response);
  const transient = !replayRefusal && isTransientUpstreamStatus(response.status);
  const status = replayRefusal ? REPLAY_REFUSED_STATUS : transient ? 529 : response.status;
  const upstreamRetryAfter = response.headers.get("retry-after");
  const retryAfter = replayRefusal
    ? undefined
    // A combo child's advice also sets its target's cooldown, which this wording must not lengthen.
    : resolveClientRetryAfter({ status: response.status, message: safeMessage, upstreamRetryAfter, usageLimitDefault })
      ?? (upstreamRetryAfter?.trim() === "0" ? "0" : undefined);
  finishLog(response.status, safeMessage);
  const headers = new Headers({ "Content-Type": "application/json" });
  const clientRetryAfter = formatClientRetryAfter(retryAfter);
  if (clientRetryAfter) headers.set("Retry-After", clientRetryAfter);
  else if (transient) headers.set("Retry-After", "2");
  if (replayRefusal) applyReplayRefusalClientHeaders(headers);
  else if (response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER) === REPLAY_REFUSAL_NO_RETRY_VALUE) {
    headers.set(REPLAY_REFUSAL_NO_RETRY_HEADER, REPLAY_REFUSAL_NO_RETRY_VALUE);
  }
  // The native envelope keeps its shape (no added code); only an overflow's wording changes, so
  // Claude Code recognizes it and compacts (010).
  // Only a 400/413 refusal: the shared classifier also files a 429 "too many tokens per minute"
  // under context_length_exceeded, and that one must stay a rate limit.
  const legacyOverflow = !replayRefusal && (response.status === 400 || response.status === 413)
    && !isThroughputLimitText(safeMessage)
    && (classified.code === "context_length_exceeded" || upstreamCode === "context_length_exceeded"
      || isContextOverflowText(safeMessage));
  const legacy = anthropicErrorBody(status,
    legacyOverflow ? claudePromptTooLongMessage(safeMessage) : safeMessage,
    transient ? "overloaded_error" : upstreamType,
    replayRefusal ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : undefined,
  );
  const overflow = messagesOverflowPresentation((legacy.error as Rec).message);
  const out = new Response(JSON.stringify(ownedAnthropicErrorPayload({
    status, type: transient ? "overloaded_error" : upstreamType,
    code: replayRefusal ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : undefined,
    response: recordServerResponse(response, upstreamCode, upstreamType),
    evidence: { status: response.status, type: upstreamType, code: upstreamCode, message: safeMessage }, overflow,
    ...(replayRefusal ? { contract: "replay_refused" as const } : {}),
    ...(clientZenMessage === undefined ? {} : { localError: markProxyError({ message: clientZenMessage }) }),
  })), { status, headers });
  attachComboFailureEvidence(out, JSON.stringify(legacy), response);
  carryAnthropicRefusalCredential(response, out);
  return replayRefusal ? retainReplayRefusal(out) : out;
}

/**
 * The body `count_tokens` should count for this selector: what the native lane would send when
 * the route is eligible, else `undefined` so the caller keeps its existing estimate. Reads config
 * and the router's deterministic branches only; sends nothing.
 */
export function nativeMessagesCountBody(
  config: OcxConfig,
  cc: OcxConfig["claudeCode"],
  body: Rec,
  rows: Pick<NativeMessagesSelector, "effortRow" | "fastRow">,
  clientIdentity?: AnthropicClientIdentity,
): Rec | undefined {
  if (typeof body.model !== "string") return undefined;
  try {
    if (messagesSecondaryInstanceUnavailable(config, body.model, cc)) return undefined;
    const selectorId = resolveInboundModel(body.model, cc);
    // Combo and policy selectors are never eligible, and routing them would advance round-robin
    // state or run the policy evaluator for a request that sends nothing.
    if (resolvePolicyProfileId(config, selectorId) !== null || selectorId.startsWith(`${POLICY_NAMESPACE}/`)) return undefined;
    if (!preservesPhysicalComboProvider(config) && resolveComboId(config, selectorId) !== null) return undefined;
    const route = routeModel(config, selectorId);
    route.staticPolicy = captureRouteStaticPolicy(
      route.providerName, route.modelId, route.provider, route.staticPolicy.effectiveAlias, "anthropic",
    );
    route.provider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, "anthropic", route.staticPolicy);
    const instance = configuredAnthropicInstance(config, route.providerName);
    const selector: NativeMessagesSelector = {
      ...rows,
      routeSelector: selectorId,
      claudeCode: cc,
      ...(route.provider.authMode === "oauth" && instance
        ? { oauthFailoverQuorum: anthropicRoutingFor(instance).hasAnthropicFailoverQuorum() } : {}),
    };
    if (nativeMessagesDeclineReason(route, body, config, selector) !== undefined) return undefined;
    // The body without a credential: counting never resolves or refreshes an OAuth account.
    return anthropicMessagesNativeWireBody(route.provider, route.modelId, body, { clientIdentity }).wireBody;
  } catch {
    return undefined;
  }
}
