import { outboundPrefixResponses, upstreamPrefixTerminal } from "../../usage/outbound-prefix";
import { clientFacingModelText } from "../../lib/error-destination";
import { withPreParsedCodexBody } from "./codex-ws-request";
import { markProxyError } from "../../lib/client-error-body";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { passthroughBuildErrorResponse } from "./passthrough-build-error";
import { recoverAutoPausedAccount, rotatePassthroughKeyOn429 } from "./passthrough-key-rotation";
import { createAutoPauseRefreshErrorMapper } from "./account-auto-pause-recovery";
import { physicalSendAccounting } from "./deferred-send-reporter";
import { responsesSpendTarget } from "./request-spend-target";
import { adoptCodexWsStage, capturePassthroughAffinity } from "./passthrough-observations";
import { spendLedgerStorageErrorResponse } from "./spend-storage-error";
import { requestPacingOverloadResponse } from "./pacing-overload";
import { recordDistributedResponseFailure } from "../../providers/api-key-response-ownership";
import { createSteeringSettingsNormalizer } from "./native-steering-policy";
import { nativeResponseControlEligible } from "./native-response-control";
import { NativeInjectionReplay } from "./native-injection-replay";
import { NativeSteeringReplay } from "./native-steering-replay";
import type {
  ResponsesRequestContext,
  ResponsesAdmissionState,
  PassthroughAdmissionState,
} from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import { CopilotAutoAdapterHandoff, type ResponsesTransport } from "./request-transport";
import type { ResponsesEffects } from "./response-effects";
import { createTransientSendPolicy, transientSendCapFor, type ResponsesSendBudget } from "./request-send-budget";
import { renewMainQuotaDispatchForAttempt } from "../../codex/main-account-cache";
import { isCanonicalOpenAiForwardProvider, requiresStreamingResponses } from "../../providers/openai-tiers";
import { isLocalUpstream } from "../../lib/local-upstream";
import { resolveConnectTimeoutMs } from "../../stall-timeout";
import { codexSafetyBufferingFilterOptions, terminalStatusFromParsed } from "../relay";
import { imageGenToolCallAliases } from "../responses-image-gen-repair";
import { copyPreviousResponseReplayProvenance, rememberResponseState, isBodyNonPersistable } from "../../responses/state";
import {
  currentTurnWireToolCatalogBody,
  hasExplicitEmptyToolCatalog,
  hasExplicitWireToolCatalog,
  collectDeclaredWireToolNames,
  collectDeclaredBareWireToolNames,
  collectDeclaredBareCustomWireToolNames,
  collectDeclaredNamelessClientCallTypes,
  collectProviderExecutedCallTypes,
  undeclaredToolCallName,
  undeclaredToolCallNameInResponse,
  normalizeDefaultNamespaceInResponse,
  type ProviderExecutedCallType,
} from "../responses-undeclared-tool-guard";
import { collectSelfNamedNamespaceScrubAuthorization } from "../responses-self-named-namespace-scrub";
import {
  releaseCodexAuthContextProbeLease,
  unwrapUpstreamRetryEvidenceError,
  codexProbeLeaseId,
  codexProbeQuotaScope,
  codexTransientProbeGrant,
  createCodexAuthDispatchGuard,
  type CodexAuthContext,
} from "../../codex/auth-context";
import { restoreRoutedNamespaceCalls, type RoutedNamespaceToolAliases } from "../../responses/namespace-tool-compat";
import { restoreRoutedCustomCalls } from "../../responses/custom-tool-compat";
import { formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import { redactSecretString } from "../../lib/redact";
import {
  collectFunctionCallRepairSchemas,
  repairFunctionCallsInJson,
} from "../../responses/function-call-compat";
import { hasResponsesSnapshotRepair, repairResponsesSnapshotJson } from "../responses-snapshot-repair";
import { backfillResponsesFieldsJson } from "./responses-field-backfill";
import type { AdapterRequest } from "../../adapters/base";
import { isXaiResponsesDestination, resolveProviderTransport } from "../../providers/xai-transport";
import { CODE_MODE_EXEC_TOOL_NAME } from "../../types";
import { hasPassiveAccountQuota, recordPassiveAccountQuota } from "../../providers/quota";
import {
  isMuseSubscriptionUsagePayload,
  parseMuseSubscriptionUsage,
} from "../../providers/muse-subscription-usage";
import { restoreMuseToolNames } from "../../responses/muse-tool-name-alias";
import { restorePlaintextV2AgentMessageCalls } from "../../responses/plaintext-v2-agent-messages";
import {
  createDeferredPoolSendRecorder,
  noteProviderAttemptSend,
  recordAdapterReasoning,
  recordAdapterTier,
  recordAttemptRequestedEffort,
  sealRequestAttemptIdentity,
  recordAttemptCredentialSource,
  noteAttemptRecoveryWithheld,
  notePendingUpstreamResponseHeaders,
  type RequestLogContext,
} from "../request-log";
import {
  upstreamHostHealthKey,
  normalizeUpstreamHostCircuitThreshold,
  disableUpstreamHostCircuitForKey,
  acquireUpstreamHostAdmission,
  resetUpstreamHostHealth,
  releaseUpstreamHostAdmission,
  recordUpstreamHostFailure,
} from "../../codex/upstream-host-health";
import {
  safeOriginLabel,
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel,
} from "./fetch-helpers";
import { classifyPoolRecoveryDispatch } from "../../routing/probe-lease";
import { anthropicPoolCooldownResponse, clientCancelledResponse, turnCutResponse } from "./core-errors";
import { linkTurnCancellation } from "../lifecycle";
import { ServerShutdownError } from "../../lib/abort";
import {
  upstreamHostCircuitOpenResponse,
  usesCodexForwardPoolAuth,
  codexWsQuotaObserver,
  PoolPreOutputRefusals,
  poolPreOutputRefusalHold,
} from "./core-codex-account";
import { settlePoolResponse } from "./pool-response-alternate";
import { consumeComboFailure } from "./core-combo-failure";
import { responseCredentialMask } from "../../lib/outbound-credential-registry";
import { readCodexWsResponseEvidence, codexWsCredentialRejected, codexWsPreludeVerdict, isCodexWsPreOutputRefusal, codexWsSocketDeathStage, isCodexWsUpstreamResponse } from "./codex-ws-wire";
import { linkAbortSignal } from "./core-lifetime";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { streamingContextOverflowResponse } from "./context-overflow";
import {
  SendBudgetExhaustedError, errorDestinationLabel,
  fetchWithTransientRetry,
  applyUpstreamRecoveryInit,
  isNonReplayableResponse,
  isConnectionResetError,
  settleOperatorReplacement,
  refetchAfterProtocolSafeReset,
  replayRefusalResponse,
  prepareSameTarget429Wait,
  sleepWithAbort,
} from "../../lib/upstream-retry";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { classifyTransportFailureKind, transportErrorCode } from "../../lib/upstream-reachability";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { codexFailureWindowOutcomeMeta, recordCodexUpstreamOutcome } from "../../codex/routing";
import { beginCodexAccountInFlight } from "../../codex/routing/selection";
import { describeUpstreamConnectFailure } from "./upstream-error";
import { isCodexRelaySend } from "../../adapters/openai-responses/transport";
import { isPlainObject } from "../../lib/plain-data";
import { markUpstreamNotStarted, portUnavailableLunaTurn } from "./combo-luna-legs";
import { terminalOwnerCapacityStatus } from "./owner-capacity-refusal";
import {
  rateLimitRetryPolicyFor,
  rateLimitRetryDelayMs,
  transientRetryPolicyFor,
} from "../../providers/key-failover";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { refreshPoolForwardAuth, refreshNativeMainForwardAuth, withClaudeNativeSession } from "./core-auth";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { publicOAuthErrorPresentation, OAuthAccountPausedError, OAuthLoginRequiredError, OAuthTokenRefreshBusyError, publicOAuthAuthenticationErrorMessage, type OAuthAccessSnapshot } from "../../oauth";
import { AnthropicAccountCooldownError } from "../../oauth/anthropic-routing";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import {
  hasEligibleGenericOAuthFailoverTarget,
  isGenericOAuthFailoverEnabled,
  rotateGenericOAuthAccountOn429,
  failoverAccountSnapshot,
} from "../../oauth/generic-account-failover";
import { mapRoutedResponsesReasoningEffort, responsesReasoningLog } from "../../adapters/openai-responses/reasoning";
import { codexEffortRank } from "../../reasoning-effort";
import {
  type OpaqueBlobRecoveryGuard,
  attemptOpaqueBlobRecovery,
  isEncryptedFunctionOutputRejection, retainedReasoningStreamCandidate, retainedReasoningStreamRejection,
  captureReleasedWireFlags, inspectStreamPreflightBody,
  resetStreamedOpaqueBlobLogContext,
  consoleGoUploadRejectionBody,
  CONSOLE_GO_UPLOAD_RETRY_DELAY_MS,
  refusedReasoningEffortDowngrade, withRawBodyReasoningEffort,
} from "./core-opaque-recovery";
import { preflightComboStreamResponse } from "./combo-stream-preflight";
import type { RequestFailureStage } from "../../lib/request-failure-model";
import {
  ambiguousResendAllowanceFor, ambiguousResendAuthorizer, UnsafePhysicalReplacement,
} from "./reset-replay";
import { createNativeReplayGuard } from "./native-replay-guard";
import { ENCRYPTED_FUNCTION_OUTPUT_REJECTION } from "../../lib/errors";
import { isTransientConsoleGoUploadRejection } from "../../providers/opencode-zen-rate-limit";
import { unboundPoolSpendRefusalResponse } from "../workflow-refusal";
import { createNativeContinuationDispatch } from "./native-continuation-send";
import { resolvePassthroughOutboundRequestBody } from "./outbound-request-body";
import { guardPassthroughCompletion, isResetReplacementStream, parseOutboundRequestBody, selectPassthroughResetResponse } from "./passthrough-completion";
import { requireDispatchReceipt } from "../../lib/provider-admission-wait";

/** Transfer an uncommitted Copilot exchange to the existing translated pipeline without new admission. */
export interface PassthroughAdapterHandoff { kind: "adapter-handoff" }

/** Prepares and recovers one native Responses exchange before client commitment. */
export async function preparePassthroughExchange(
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">,
  admissionState: ResponsesAdmissionState,
  nativeHostState: PassthroughAdmissionState,
  requestState: Pick<
    PreparedResponsesRequest,
    | "route"
    | "toolBridgeMaps"
    | "parsed"
    | "translatorBudget"
    | "responseStateOptions"
    | "selectedForwardHeaders"
    | "clientRequestedStream"
    | "inboundWire"
    | "clientDeclaredEmptyToolCatalog"
    | "substituteMainCredential"
    | "callerAuthHeaders"
    | "subagentFallbackAccountId"
  >,
  transportState: Pick<
    ResponsesTransport,
    | "adapter"
    | "genericFailoverAccountId"
    | "passiveQuotaWriterGeneration"
    | "oauthDispatch"
    | "recoverAutoPausedSelection"
    | "resolveSelectionAdapter" | "bindClaudeToolLoading"
    | "resolveCopilotSelection"
    | "copilotRefusalResponse"
    | "oauth401ReplayAttempted"
    | "activeAdapter"
    | "runTurnAdapter"
    | "invalidateSameTargetRequest"
    | "isOAuth401ReplayProvider"
    | "sentOAuthSnapshot"
    | "refreshResolvedOAuthSelection"
    | "replayOAuthCredentialSnapshot"
    | "genericFailovers"
    | "genericFailoverLimit"
    | "applyFailoverSnapshot"
    | "noteRoutedAttemptSend" | "attemptSendDeferred" | "deferPhysicalAttribution"
    | "selectionIsCurrent"
    | "requestBindings"
  >,
  responseEffects: Pick<
    ResponsesEffects,
    | "refreshRequestToolAliases"
    | "routedMuseToolNameAliases"
    | "plaintextV2AgentMessageToolNames"
    | "routedNamespaceToolAliases"
    | "plaintextV2AgentMessageAliasedToolNames"
    | "notifyResponseComplete"
    | "rememberIssuedReasoningItems"
    | "rememberIssuedReasoningFromEvent"
  >,
  sendBudgetState: Pick<
    ResponsesSendBudget,
    | "remainingTransientSendBudget"
    | "transientSendReporter"
    | "continuationSendReporter"
    | "recoverySendAllowance"
    | "recoveryClassFor"
    | "sendBudgetExhausted"
    | "claimAmbiguousResend"
    | "ambiguousResendSpent"
    | "reserveCredentialHop"
    | "pendingHopPermit"
    | "workflowRootId"
    | "sendsUsed"
    | "targetSendsUsed"
    | "initialSendAllowance"
    | "noteInitialDispatch"
    | "adapterSendBudget"
  >,
) {
  const { config, logCtx, options, req } = requestContext;
  const {
    route,
    toolBridgeMaps,
    parsed,
    translatorBudget,
    responseStateOptions,
    clientRequestedStream,
    inboundWire,
    clientDeclaredEmptyToolCatalog,
    substituteMainCredential,
    callerAuthHeaders,
  } = requestState;
  const {
    passiveQuotaWriterGeneration,
    oauthDispatch,
    resolveSelectionAdapter,
    resolveCopilotSelection,
    copilotRefusalResponse,
    isOAuth401ReplayProvider,
    refreshResolvedOAuthSelection,
    applyFailoverSnapshot,
  } = transportState;
  const {
    refreshRequestToolAliases,
    notifyResponseComplete,
    rememberIssuedReasoningItems,
    rememberIssuedReasoningFromEvent,
  } = responseEffects;
  const {
    remainingTransientSendBudget,
    transientSendReporter,
    recoverySendAllowance,
    recoveryClassFor,
    sendBudgetExhausted,
    claimAmbiguousResend,
    reserveCredentialHop,
    workflowRootId,
  } = sendBudgetState;

    const codexSafetyBufferingOptions = isCanonicalOpenAiForwardProvider(route.provider)
      ? codexSafetyBufferingFilterOptions(config)
      : undefined;
    // The canonical ChatGPT adapter coerces only its final outbound copy to `stream:true` so the
    // separately captured client preference can still select JSON delivery. Recovery runs before
    // delivery, though, and must classify the bytes the upstream was actually asked to send:
    // ChatGPT may omit Content-Type, so consulting `parsed.stream` here would mistake its SSE body
    // for non-streaming JSON and skip both opaque-state and safe-reset recovery.
    const upstreamRequestsStream = parsed.stream === true
      || requiresStreamingResponses(route.provider);
    // A JSON client still needs the canonical destination's HTTP/SSE response so delivery can
    // validate and fold it. Letting the forced `stream:true` body select the WebSocket transport
    // bypasses manual HTTP redirects and can turn a real 3xx into a connect timeout.
    const streamOnlyBufferedJson = clientRequestedStream !== true
      && requiresStreamingResponses(route.provider);
    const imageGenCallAliases = route.provider.authMode === "forward"
      ? new Map<string, { namespace: string; name: string }>()
      : imageGenToolCallAliases(toolBridgeMaps.toolNsMap, parsed._rawBody, translatorBudget);
    const routedCustomToolNames = new Set<string>();
    const routedCustomToolRepairNames = new Set<string>();
    const routedToolSearchNames = new Set<string>();
    // Local continuation cache for the ChatGPT passthrough. Codex WS turns chain with
    // previous_response_id, ocx converts them to internal HTTP requests, and the ChatGPT Codex
    // REST backend rejects the parameter — the adapter strips it in forward mode, so the ONLY
    // way a chained turn keeps its earlier context is the local replay expansion. Record
    // completed passthrough responses (force bypasses Codex's blanket store:false) so the next
    // turn's expansion hits. Never record a body whose own previous_response_id failed to
    // expand: its input is a delta, and storing it would replay a truncated conversation.
    // Compaction turns are excluded: _rawBody still carries the full pre-compaction history and
    // recording it would let a later expansion rehydrate the chain Codex just replaced.
    const passthroughRecordEligible = inboundWire === "responses"
      && parsed._compactionRequest !== true
      && !isBodyNonPersistable(parsed._rawBody)
      && (!parsed.previousResponseId || parsed._previousResponseInputExpanded === true);
    const rememberPassthroughResponse = passthroughRecordEligible
      ? (response: { id?: unknown; output?: unknown; status?: unknown }) =>
        rememberResponseState(parsed._rawBody, response, undefined, responseStateOptions(true))
      : undefined;
    if (options.nativeControl && nativeResponseControlEligible(route.provider, options.nativeControl)
      && options.inboundTransport === "websocket" && !options.comboAttempt) {
      const body = parsed._rawBody as Record<string, unknown>;
      if (options.nativeControl.kind === "steering") {
        options.nativeControl.normalizeContinuation = createSteeringSettingsNormalizer(parsed, route, config, req.headers);
      }
      const Replay = options.nativeControl.kind === "injection" ? NativeInjectionReplay : NativeSteeringReplay;
      options.nativeControl.replayFactory = () => new Replay(body.input, (input, response) => {
        if (passthroughRecordEligible && !isBodyNonPersistable(body)) {
          const replay = { ...body, input };
          copyPreviousResponseReplayProvenance(body, replay);
          rememberResponseState(replay, response, undefined, responseStateOptions(true));
        }
      });
    }
    if (parsed.previousResponseId && !parsed._previousResponseInputExpanded) {
      console.warn(
        `[responses] previous_response_id ${parsed.previousResponseId} not found in local replay state `
        + `(model ${parsed.modelId}); forwarding without it — earlier turns may be missing from this request`,
      );
    }
    // Preserve the caller's readable catalog boundary before provider-specific normalization can
    // remove an unsupported final entry (for example xAI cached-only web search).
    const replayedInputPrefixLength = parsed._replayPrefixLen ?? 0;
    const clientToolAuthorizationBody = currentTurnWireToolCatalogBody(
      parsed._rawBody,
      replayedInputPrefixLength,
    );
    const selfNamedNamespaceScrubAuthorization = collectSelfNamedNamespaceScrubAuthorization(
      clientToolAuthorizationBody,
      toolBridgeMaps.bareCustomToolNames,
      toolBridgeMaps.bareFunctionToolNames,
    );
    const clientExplicitWireToolCatalog = hasExplicitWireToolCatalog(clientToolAuthorizationBody);
    const clientDeclaredWireToolNames = collectDeclaredWireToolNames(clientToolAuthorizationBody);
    const clientDeclaredBareWireToolNames = collectDeclaredBareWireToolNames(clientToolAuthorizationBody);
    const clientDeclaredBareCustomWireToolNames = collectDeclaredBareCustomWireToolNames(clientToolAuthorizationBody);
    const clientDeclaredNamelessCallTypes = collectDeclaredNamelessClientCallTypes(
      clientToolAuthorizationBody,
    );
    // Hosted calls the PROVIDER runs itself. Gated on the destination actually being xAI, so a
    // declaration alone cannot buy the exemption on some other upstream that never serves it.
    // Provider-executed declarations are authorized from the actual outbound body, after the
    // adapter has applied destination-specific injection and normalization. Client-executed tool
    // authority remains bounded to the caller-owned catalog above.
    const providerExecutedCallTypes = new Set<ProviderExecutedCallType>();
    let request: Awaited<ReturnType<typeof transportState.adapter.buildRequest>>;
    try {
      request = await transportState.adapter.buildRequest(parsed, {
        headers: requestState.selectedForwardHeaders,
        providerName: route.providerName, attribution: options.admission?.attribution,
        translatorBudget,
      });
    } catch (error) {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      const refusal = passthroughBuildErrorResponse(error, route.codexAccountNamespace);
      if (refusal) return refusal;
      throw error;
    }
    const functionRepairSchemas = isCanonicalOpenAiForwardProvider(route.provider)
      ? new Map()
      : collectFunctionCallRepairSchemas(clientToolAuthorizationBody);
    if (!isCanonicalOpenAiForwardProvider(route.provider)) {
      for (const name of request.convertedRoutedCustomToolNames ?? []) {
        if (
          toolBridgeMaps.freeformToolNames.has(name)
          || toolBridgeMaps.toolNsMap.get(name)?.freeform === true
        ) routedCustomToolNames.add(name);
      }
      for (const name of request.routedCustomToolRepairNames ?? []) {
        if (
          toolBridgeMaps.freeformToolNames.has(name)
          || toolBridgeMaps.toolNsMap.get(name)?.freeform === true
        ) routedCustomToolRepairNames.add(name);
      }
    }
    // Only grant direct MCP recovery when this delivery actually restores converted custom
    // calls. Native forward and injection paths have no such rewrite.
    const recoverableBareCustomWireToolNames = new Set(
      [...clientDeclaredBareCustomWireToolNames].filter(name => routedCustomToolNames.has(name)),
    );
    for (const name of request.convertedRoutedToolSearchNames ?? []) {
      // The adapter already keeps this set empty when tool_choice forbids the private search.
      // Its wire name may be collision-aliased, so comparing it to the caller-facing name here
      // would incorrectly disable restoration for the exact ambiguous-name case the alias fixes.
      routedToolSearchNames.add(name);
    }
    refreshRequestToolAliases(request);
    // #1700: routed passthrough must reject undeclared calls, including code-mode helpers that
    // exist only inside `exec`, as the bridge does. Forward auth remains unguarded because the
    // canonical backend speaks Codex's protocol. An explicit empty catalog authorizes no tools;
    // an absent or unreadable catalog cannot establish authorization and leaves the guard off.
    // Copilot can legitimately return a client-understood call when `tools` was omitted
    // (github-copilot-stream-contract.test.ts), so treating absence as empty truncates that turn.
    let inspectedWireText: string | undefined;
    let inspectedWireFlags: ReturnType<typeof captureReleasedWireFlags>;
    let outboundRequestBody: Record<string, unknown> | undefined;
    const declaredWireToolNames = new Set<string>();
    const declaredBareWireToolNames = new Set<string>();
    const declaredNamelessClientCallTypes = new Set<string>();
    // `buildToolBridgeMaps` adds each eligible bare alias to `declaredToolNames` and `toolNsMap`
    // (one authorized identity claims the bare name). `refreshUndeclaredToolGuard` normally copies
    // those entries into `declaredWireToolNames`, but passthrough restoration runs before the
    // undeclared-tool guard, so restore that request-bounded identity here, before authorization
    // checks. `exec` uses separate handling: its bridge alias is copied into the declared set only
    // when the client itself declared bare `exec`, because otherwise code-mode normalization could
    // authorize the unrelated code-mode helper names.
    const authorizedBareNamespaceToolAliases: RoutedNamespaceToolAliases = new Map(
      [...toolBridgeMaps.toolNsMap].flatMap(([alias, identity]) =>
        alias === identity.name
          ? [[alias, {
              namespace: identity.namespace,
              name: identity.name,
              kind: identity.freeform ? "custom" as const : "function" as const,
            }] as const]
          : []
      ),
    );
    const restoreAuthorizedBareNamespaceToolCalls = (value: unknown): unknown =>
      restoreRoutedNamespaceCalls(value, authorizedBareNamespaceToolAliases).value;
    const normalizeFunctionCompletionJson = (text: string): string => {
      const snapshot = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair)
        ? repairResponsesSnapshotJson(text, outboundRequestBody)
        : text;
      // Sparse gateways need completion status inferred before schema repair can
      // distinguish completed arguments from in-progress placeholders.
      return repairFunctionCallsInJson(backfillResponsesFieldsJson(snapshot), functionRepairSchemas);
    };
    let undeclaredToolGuardActive = false;
    const refreshUndeclaredToolGuard = (builtRequest: AdapterRequest, releasedFlags?: ReturnType<typeof captureReleasedWireFlags>): void => {
      inspectedWireText = builtRequest.body;
      const needsOutboundBody = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair)
        || isXaiResponsesDestination(route.provider) || logCtx.surface === "grok"
        || (replayedInputPrefixLength === 0 && route.provider.authMode !== "forward");
      outboundRequestBody = resolvePassthroughOutboundRequestBody(builtRequest, needsOutboundBody);
      inspectedWireFlags = releasedFlags ?? (outboundRequestBody ? undefined : captureReleasedWireFlags(builtRequest));
      providerExecutedCallTypes.clear();
      if (isXaiResponsesDestination(route.provider)) {
        // Preserve the caller-declared authorization recognized by the original classifier, then
        // add adapter-injected declarations from the actual current-turn outbound catalog.
        for (const callType of collectProviderExecutedCallTypes(clientToolAuthorizationBody)) {
          providerExecutedCallTypes.add(callType);
        }
        // Serialization drops provenance, so never slice transformed input by the raw prefix.
        // Current wrappers were captured above; adapter-injected hosted tools are top-level.
        const currentOutboundCatalog = { tools: outboundRequestBody?.tools };
        for (const callType of collectProviderExecutedCallTypes(currentOutboundCatalog)) {
          providerExecutedCallTypes.add(callType);
        }
      }
      declaredWireToolNames.clear();
      // With no replay prefix the full outbound body belongs to this turn and its normalized
      // aliases are authoritative. A continuation's outbound body still contains historical
      // catalogs (and may promote historical tool-search definitions), so it can never widen the
      // current caller snapshot captured above.
      declaredBareWireToolNames.clear();
      if (replayedInputPrefixLength === 0) {
        for (const name of collectDeclaredWireToolNames(outboundRequestBody)) {
          declaredWireToolNames.add(name);
        }
        for (const name of collectDeclaredBareWireToolNames(outboundRequestBody)) {
          declaredBareWireToolNames.add(name);
        }
      }
      for (const name of clientDeclaredWireToolNames) declaredWireToolNames.add(name);
      for (const name of clientDeclaredBareWireToolNames) declaredBareWireToolNames.add(name);
      declaredNamelessClientCallTypes.clear();
      if (replayedInputPrefixLength === 0) {
        for (const callType of collectDeclaredNamelessClientCallTypes(outboundRequestBody)) {
          declaredNamelessClientCallTypes.add(callType);
        }
      }
      for (const callType of clientDeclaredNamelessCallTypes) {
        declaredNamelessClientCallTypes.add(callType);
      }
      // On an ordinary request these maps capture caller-catalog identities that normalization may
      // replace on the outbound wire (for example a client image tool becoming hosted). On replay,
      // however, the parsed maps also contain historical catalog entries, so only the bounded
      // current-turn wire snapshot above may authorize a call.
      if (replayedInputPrefixLength === 0) {
        for (const name of toolBridgeMaps.declaredToolNames) {
          // `buildToolBridgeMaps` also aliases a namespaced tool under its bare name when the
          // caller's `tool_choice` selected it unambiguously, which the bridge needs to route the
          // call back. For `exec` alone that alias would also switch on nested-helper
          // normalization and re-authorize `exec_command`/`shell_command`/`apply_patch`/`view_image`, so it is
          // admitted here only when the caller's own catalog declared a bare `exec`. Selecting an
          // MCP `exec` is not a declaration of the code-mode shell tool.
          if (
            name === CODE_MODE_EXEC_TOOL_NAME
            && !clientDeclaredWireToolNames.has(CODE_MODE_EXEC_TOOL_NAME)
          ) continue;
          declaredWireToolNames.add(name);
        }
      }
      // Chat and Anthropic inbounds may deliver tools deferred/partially: their client registry
      // owns the full catalog, so this guard cannot read the translated body as the authorization
      // boundary. An explicit empty catalog — flagged by the translating ingress or present
      // verbatim in a replayed body — is still a deny-all the caller declared; everything else
      // stays deferred to the caller's own tool handling.
      undeclaredToolGuardActive = (
        inboundWire === "responses"
          ? declaredWireToolNames.size > 0
            || clientDeclaredNamelessCallTypes.size > 0
            || clientExplicitWireToolCatalog
          : clientDeclaredEmptyToolCatalog
            || hasExplicitEmptyToolCatalog(clientToolAuthorizationBody)
      ) && route.provider.authMode !== "forward";
      options.nativeControl?.configureToolAuthorization?.(
        undeclaredToolGuardActive,
        declaredWireToolNames,
        declaredBareWireToolNames,
        declaredNamelessClientCallTypes,
        providerExecutedCallTypes,
      );
    };
    refreshUndeclaredToolGuard(request);
    // A refused turn must not seed `previous_response_id` replay. The inspection branch reads the
    // untouched upstream stream, so it can still observe a `response.completed` the client never
    // received; checking the payload itself rather than a flag shared with the client relay keeps
    // this free of tee ordering races.
    //
    // Checking only the terminal snapshot is not enough. An upstream can announce the undeclared
    // call in `response.output_item.added`, which trips the client guard, and then close with a
    // `response.completed` whose `output` is empty. The client gets `response.failed`, the terminal
    // check sees nothing undeclared, and the refused turn enters continuation state anyway. So the
    // rejection is sticky for the whole turn, set from every parsed payload on the inspection side.
    let inspectionSawUndeclaredTool = false;
    let inspectedTerminal: ResponsesTerminalStatus | null = null;
    let inspectedCompletionSeen = false;
    let firstTerminalAllowsRecall = false;
    let terminalCapacityStatus: 402 | 429 | undefined;
    const passiveQuotaObserved = hasPassiveAccountQuota(route.providerName)
      && route.provider.authMode === "oauth";
    const noteInspectedPayload = (payload: unknown) => {
      // First terminal stays authoritative even in metadata-only inspection, which
      // intentionally continues parsing after a failed/incomplete terminal.
      const terminal = terminalStatusFromParsed(payload);
      if (inspectedTerminal === null && terminal !== null) {
        inspectedTerminal = terminal;
        // Public fatal codes stop Codex retries; account health and HTTP logs use the origin status.
        const hardStatus = terminal === "failed" ? readCodexWsResponseEvidence(upstreamResponse)?.hardStopStatus : undefined;
        if (hardStatus !== undefined) logCtx.terminalHttpStatus = hardStatus;
        if (terminal !== "completed" && usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) {
          terminalCapacityStatus = terminalOwnerCapacityStatus(payload);
        }
        // The client boundary accepts a terminal by event type, even without a
        // response object. Such a terminal must permanently decline recall.
        if (terminal === "completed" && payload && typeof payload === "object"
          && "response" in payload && payload.response && typeof payload.response === "object"
          && !Array.isArray(payload.response) && "model" in payload.response) {
          firstTerminalAllowsRecall = typeof payload.response.model === "string"
            && payload.response.model.trim().length > 0;
        }
      }
      // Meta reports subscription usage ONLY as an in-stream event; there is no endpoint
      // to poll (003 §E probed 17 paths, all 404). Observed here rather than behind a
      // dedicated inspector handler because onParsedPayload already reaches every
      // passthrough shape -- eager relay and both tee consumers -- through this one
      // function.
      //
      // Placed BEFORE the undeclared-tool early return below, which is load-bearing: that
      // guard latches for the rest of the turn once it fires, and a turn that tripped it
      // still legitimately reports usage.
      if (passiveQuotaObserved && isMuseSubscriptionUsagePayload(payload)) {
        const quota = parseMuseSubscriptionUsage(payload);
        // Read at EVENT time, not at handler construction: failover rebinds this, and the
        // quota belongs to the account that actually served the turn.
        const servingAccountId = transportState.genericFailoverAccountId;
        if (quota && servingAccountId) {
          recordPassiveAccountQuota(route.providerName, servingAccountId, quota, passiveQuotaWriterGeneration);
        }
      }
      // Gated on the same flag as the guard itself: with no readable catalog (or a forward-auth
      // provider) every name looks undeclared, and flipping this would stop recording continuation
      // state for exactly the passthrough traffic the guard deliberately stands down for.
      if (undeclaredToolGuardActive && !inspectionSawUndeclaredTool && undeclaredToolCallName(
        restoreAuthorizedBareNamespaceToolCalls(
          restoreMuseToolNames(payload, responseEffects.routedMuseToolNameAliases).value,
        ),
        declaredWireToolNames,
        declaredNamelessClientCallTypes,
        providerExecutedCallTypes,
        declaredBareWireToolNames,
        recoverableBareCustomWireToolNames,
      ) !== undefined) {
        inspectionSawUndeclaredTool = true;
        (outboundPrefixResponses.get(upstreamResponse) ?? upstreamPrefixTerminal(logCtx.activeAttempt))?.veto?.();
      }
      if (!inspectionSawUndeclaredTool) rememberIssuedReasoningFromEvent(payload);
      // The snapshot callback opts the inspector into output reconstruction. Compaction
      // has no continuation cache, so use the parsed terminal here without adding retention.
      if (responseEffects.plaintextV2AgentMessageToolNames.size === 0 && !rememberPassthroughResponse && payload && typeof payload === "object"
        && terminal === "completed"
        && "response" in payload && payload.response && typeof payload.response === "object"
        && !Array.isArray(payload.response)) {
        rememberPassthroughResponseChecked(payload.response as Record<string, unknown>);
      }
    };
    const rememberPassthroughResponseChecked = (
      response: { id?: unknown; output?: unknown; status?: unknown; model?: unknown },
    ) => {
      if (inspectionSawUndeclaredTool) return;
      const restored = restoreRoutedCustomCalls(
        restoreAuthorizedBareNamespaceToolCalls(
          restoreRoutedNamespaceCalls(
            restoreMuseToolNames(response, responseEffects.routedMuseToolNameAliases).value,
            responseEffects.routedNamespaceToolAliases,
          ).value,
        ),
        routedCustomToolNames,
        routedCustomToolRepairNames,
        declaredWireToolNames,
      ).value;
      const normalizedResponse = (functionRepairSchemas.size > 0
        ? JSON.parse(normalizeFunctionCompletionJson(JSON.stringify(restored)))
        : restored) as { id?: unknown; output?: unknown; status?: unknown };
      const plaintextRestore = restorePlaintextV2AgentMessageCalls(
        normalizedResponse, responseEffects.plaintextV2AgentMessageToolNames, responseEffects.plaintextV2AgentMessageAliasedToolNames,
      );
      if (plaintextRestore.overflowed) return;
      const restoredResponse = plaintextRestore.value as typeof normalizedResponse;
      // Replay overlap compares the items the client echoes, including visible reasoning shape.
      const replayResponse = restoredResponse;
      if (
        undeclaredToolGuardActive
        && undeclaredToolCallNameInResponse(
          restoredResponse,
          declaredWireToolNames,
          declaredNamelessClientCallTypes,
          providerExecutedCallTypes,
          declaredBareWireToolNames,
          recoverableBareCustomWireToolNames,
        ) !== undefined
      ) {
        return;
      }
      const normalizedReplayResponse = (undeclaredToolGuardActive
        ? normalizeDefaultNamespaceInResponse(
            replayResponse,
            declaredWireToolNames,
            declaredBareWireToolNames,
          ).value
        : replayResponse) as typeof replayResponse;
      if (Array.isArray(normalizedReplayResponse.output)) {
        rememberIssuedReasoningItems(normalizedReplayResponse.output);
      }
      rememberPassthroughResponse?.(normalizedReplayResponse);
      const firstCompletion = !inspectedCompletionSeen;
      inspectedCompletionSeen = true;
      if (firstCompletion && (inspectedTerminal === null || firstTerminalAllowsRecall)) {
        // A model-less first completion permanently declines recall; later terminal
        // frames are hidden by the client boundary and cannot supply its identity.
        // Native inspection sees the pre-rewrite model. Only an actual terminal
        // model can seed recall; an absent model never falls back to the pick.
        if (typeof response.model === "string" && response.model.trim()) {
          notifyResponseComplete({
            id: response.id, status: response.status, output: normalizedReplayResponse.output,
            model: parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId
              ? parsed._responseModelId : response.model,
          });
        }
      }
    };
    recordAttemptRequestedEffort(logCtx);
    recordAdapterTier(logCtx, request);
    const actualHostKey = upstreamHostHealthKey(
      route.providerName,
      safeOriginLabel(request.url),
    );
    const hostKey = route.provider.authMode === "forward"
      ? actualHostKey
      : null;
    const hostCircuitEnabled = hostKey !== null
      && normalizeUpstreamHostCircuitThreshold(config.upstreamHostCircuitThreshold) > 0;
    if (hostKey !== null && !hostCircuitEnabled) {
      disableUpstreamHostCircuitForKey(actualHostKey);
    }
    if (nativeHostState.lease && nativeHostState.lease.key !== hostKey) {
      return formatErrorResponse(502, "upstream_error", "Provider host changed after circuit admission");
    }
    if (options.abortSignal?.aborted) {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      return clientCancelledResponse();
    }
    if (!nativeHostState.lease && hostCircuitEnabled) {
      const admission = acquireUpstreamHostAdmission(
        hostKey!,
        config.upstreamHostCircuitThreshold,
      );
      if (admission.kind === "blocked") {
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return upstreamHostCircuitOpenResponse(admission.retryAfterSeconds);
      }
      nativeHostState.lease = admission.lease;
    }
    const releaseHostLease = (): void => { releaseUpstreamHostAdmission(nativeHostState.lease); nativeHostState.lease = null; };
    const settleObservedHostResponse = (): void => {
      if (hostCircuitEnabled) {
        resetUpstreamHostHealth(actualHostKey, nativeHostState.lease);
      } else {
        resetUpstreamHostHealth(actualHostKey);
      }
      nativeHostState.lease = null;
    };
    let upstreamResponse: Response, lastDistributedResponse: Response | undefined;
    const onResponseHeaders = (headers: Headers | undefined) => notePendingUpstreamResponseHeaders(logCtx, headers);
    const adoptObservedResponse = <T extends Response>(response: T): T => {
      if (!isNonReplayableResponse(response)) lastDistributedResponse = response.status === 401 || response.status === 429 ? response : undefined;
      settleObservedHostResponse();
      adoptCodexWsStage(response, logCtx);
      onResponseHeaders(response.headers);
      return response;
    };
    let passthroughEstimate = typeof request.usageLog?.inputTokens === "number"
      ? request.usageLog.inputTokens
      : undefined;
    if (passthroughEstimate !== undefined) {
      logCtx.usageLogInputTokens = passthroughEstimate;
    }
    // Abort the upstream if the client disconnects. A directly-relayed body does not propagate the
    // consumer's cancel to a signalled fetch, so we pass the signal and relay through relayWithAbort,
    // whose cancel() aborts the upstream — preventing leaked connections (RC2, passthrough path).
    const upstream = new AbortController();
    const unlinkClientAbort = linkAbortSignal(upstream, options.abortSignal ?? req.signal);
    // A forced restart cuts the lease, not the client signal: without this link a request waiting
    // on a pacing slot would still send upstream once the slot opens, after its capacity was freed.
    const unlinkLeaseCut = linkTurnCancellation(upstream, options.turnAdmissionLease);
    const cleanupUpstreamAbort = () => { unlinkClientAbort(); unlinkLeaseCut(); };
    const sendConnectMs = () => route.provider.authMode === "forward" ? resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(request.url) }) : 0;
    const connectMs = resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(route.provider.baseUrl) });
    const { transientSendPolicy, transientSendAttempts, configuredTransientSendBudgetExhausted } = createTransientSendPolicy(
      () => route.provider, () => sendBudgetState.targetSendsUsed,
    );
    // Judged once on the inbound body and once per send on the body that physically leaves; the
    // split and its reasons live in the sibling module.
    const replayGuard = createNativeReplayGuard({
      poolCapacityIntent: options.poolCapacityIntent,
      providerExecuted: () => isXaiResponsesDestination(route.provider)
        && collectProviderExecutedCallTypes(clientToolAuthorizationBody).size > 0,
      parsed,
      currentRequest: () => request,
    });
    const { noteAttemptSend, recordPhysicalSend } = createDeferredPoolSendRecorder(
      () => usesCodexForwardPoolAuth(admissionState.authCtx, route.provider),
      recovery => transportState.noteRoutedAttemptSend(passthroughEstimate, recovery),
      recovery => noteProviderAttemptSend(logCtx, route.providerName, route.provider, passthroughEstimate, recovery,
        { wireModel: request.outboundModelId }),
      next => replayGuard.sendHandler(() => {
        next?.();
        if (route.provider.authMode === "forward") recordAdapterReasoning(logCtx, request);
      }),
    );
    /**
     * The operator's replacement grant for THIS logical request.
     *
     * Read per leg because `route.provider` is reassigned by credential rotation and transport
     * resolution inside the recovery loop, exactly like `transientSendPolicy`. The counter it
     * claims from is not per leg: it lives on the request's execution budget, which a combo
     * child shares, so every ambiguous stage of this request draws on the same grant.
     */
    const ambiguousResend = () =>
      ambiguousResendAllowanceFor(route.provider, replayGuard.isSelfContained, claimAmbiguousResend);
    const authorizeAmbiguousResend = ambiguousResendAuthorizer(ambiguousResend, () => safeHostLabel(request.url));
    /**
     * The pre-header row of the stage table, asked through the one gate.
     *
     * `fetchWithResetRetry` takes a plain callback because it is a leaf that must not import
     * the server tree; routing the answer through `authorizeResendForRecovery` here is what
     * keeps the decision derived from the table rather than restated as a boolean.
     */
    const claimRecoveryResend = (stage: RequestFailureStage): boolean => {
      const allowed = authorizeAmbiguousResend(stage);
      if (allowed) replayGuard.authorize();
      return allowed;
    };
    const claimPreHeaderResend = (): boolean => claimRecoveryResend("pre-header");
    /**
     * The one replacement send the ambiguous rows at the end of the recovery loop may buy: an SSE
     * body that died before any output, and a Codex WebSocket that died under its create frame
     * (#4191).
     *
     * HTTP-only for both. A replacement HTTP body must not open a fresh WebSocket exchange: the SSE
     * row replaces an HTTP stream, which a WS create frame is not, and the WebSocket row replaces
     * the transport that just failed.
     */
    const nativeSendAccounting = (permit?: Parameters<typeof transientSendReporter>[0]) => physicalSendAccounting(
      transientSendReporter(permit), options.poolCapacityIntent === "reserve-only" || transportState.deferPhysicalAttribution || (options.comboAttempt && transportState.attemptSendDeferred())
        ? { permit, destination: () => errorDestinationLabel(request.url) } : undefined);
    const passthroughFetchInit = (recovery?: Parameters<typeof applyUpstreamRecoveryInit>[1]): RequestInit =>
      applyUpstreamRecoveryInit(withPreParsedCodexBody({
        method: request.method,
        headers: request.headers,
        body: request.body,
      }, request.body, request.wireBodyObject, request.wireBodyLayout), recovery);
    const sendAmbiguousReplacement = (
      signal: AbortSignal = upstream.signal,
    ): Promise<Response> => {
      if (admissionState.authCtx.kind === "main" && admissionState.authCtx.mainQuotaDispatch) {
        admissionState.authCtx.mainQuotaDispatch = renewMainQuotaDispatchForAttempt(admissionState.authCtx.mainQuotaDispatch);
      }
      const accounting = nativeSendAccounting(), report = accounting.report;
      let started = false;
      const run = () => fetchWithHeaderTimeout(
      request.url,
      passthroughFetchInit("connection-reset"),
      signal,
      sendConnectMs(),
      true,
      providerFetch(route.provider, options.codexWsRuntimeIdentity, {
        dispatchReceipt: requireDispatchReceipt(options), prefixContext: logCtx, httpOnly: true,
        providerName: route.providerName,
        modelId: route.modelId,
        onResponseHeaders,
        dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
        onPhysicalDispatch: recordPhysicalSend(() => {
          noteAttemptSend("connection-reset");
          if (accounting.onPhysicalDispatch) accounting.onPhysicalDispatch();
          else if (report.beforeSend?.() === false) throw new SendBudgetExhaustedError(errorDestinationLabel(request.url));
          started = true;
        }),
        beforeDispatch: headers => {
          if (signal.aborted) throw signal.reason;
          if (!transportState.selectionIsCurrent(transportState.requestBindings.get(request))) {
            throw new Error("Credential selection changed before pre-output stream recovery");
          }
          if (isCanonicalOpenAiForwardProvider(route.provider)) {
            createCodexAuthDispatchGuard(
              admissionState.authCtx,
              options.codexAuthPolicy ?? config,
              route.modelId,
              options.admission,
              options.visionDescribeTerminal === true,
            )?.(headers);
          }
        },
      }),
      route.provider.authMode === "forward",
    );
      return (report.execute ? report.execute(run) : run()).finally(() => {
        try { if (started) report(1); }
        finally { report.close?.(); }
      });
    };
    /**
     * Refuse a built body that exceeds the operator's configured ceiling, before it is sent.
     *
     * Unconfigured this measures nothing and returns undefined, so an unset proxy behaves
     * exactly as it does today. Runs at every point a body is built or rebuilt, because a
     * rebuild can produce a payload the initial check never saw.
     */
    const refuseOversizedOutboundBody = (
      builtRequest: AdapterRequest,
      refusalAuthCtx: CodexAuthContext = admissionState.authCtx,
    ): Response | undefined => {
      const result = checkOutboundBodySize(builtRequest.body, config.maxUpstreamBodyBytes);
      if (result.admitted) return undefined;
      // This returns before the surrounding fetch/finally owns the observation, so release
      // it here or one refused body holds translator budget for the process lifetime.
      builtRequest.releaseBodyObservation?.();
      upstream.abort();
      releaseHostLease();
      releaseCodexAuthContextProbeLease(refusalAuthCtx);
      onResponseHeaders(undefined);
      logCtx.errorCode = "outbound_body_too_large";
      console.warn(
        `[responses] refused an oversized outbound body: bytes=${result.bytes} limit=${result.limit} `
        + `input_images=${result.imageCount} image_bytes=${result.imageBytes} `
        + `model=${JSON.stringify(clientFacingModelText(options.clientModelLabel))}`,
      );
      // A streaming client treats HTTP 413 as a retryable transport error and resends the same
      // oversized body — the reconnect loop #3177 exists to stop. Terminal overflow is the
      // honest shape, and it is what the upstream-413 path already returns.
      if (clientRequestedStream) {
        return streamingContextOverflowResponse(
          clientFacingModelText(options.clientModelLabel),
          translatorBudget,
        );
      }
      return formatErrorResponse(
        413,
        "outbound_body_too_large",
        describeOutboundBodyRefusal(result),
      );
    };
    const transportFailureResponse = (err: unknown): Response | PassthroughAdapterHandoff => {
      cleanupUpstreamAbort();
      upstream.abort();
      onResponseHeaders(undefined);
      if (options.abortSignal?.aborted || req.signal.aborted || upstream.signal.reason instanceof ServerShutdownError) {
        releaseHostLease();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return turnCutResponse(upstream.signal.reason, requireDispatchReceipt(options));
      }
      if (lastDistributedResponse) recordDistributedResponseFailure(lastDistributedResponse, config, route.providerName, options.abortSignal);
      // A budget refusal is a proxy decision, not an upstream fault. Reporting it as
      // 502 upstream_error would blame the provider for a limit this process applied, and
      // would record a fake reachability failure against the account's health.
      if (err instanceof SendBudgetExhaustedError) {
        releaseHostLease();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return unboundPoolSpendRefusalResponse(logCtx)
          ?? markProxyError(formatErrorResponse(429, "request_send_budget_exhausted", err.message));
      }
      const refusal = unwrapUpstreamRetryEvidenceError(err);
      if (refusal instanceof CopilotAutoAdapterHandoff) {
        bindRefreshedAdapter(refusal.adapter);
        return handoffToChat(refusal.adapter);
      }
      const dispatchRefusal = requestPacingOverloadResponse(refusal) ?? copilotRefusalResponse(refusal);
      if (dispatchRefusal) {
        releaseHostLease();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return dispatchRefusal;
      }
      // Pacing may outlive the selected account's admission. No fetch occurred, so do
      // not turn an operator pause into a 502 or charge it to host/account health.
      if (refusal instanceof OAuthAccountPausedError || refusal instanceof OAuthLoginRequiredError || refusal instanceof AnthropicAccountCooldownError) {
        releaseHostLease();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        if (refusal instanceof OAuthLoginRequiredError) {
          return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
        }
        if (refusal instanceof AnthropicAccountCooldownError) {
          return anthropicPoolCooldownResponse(refusal, { comboAttempt: options.comboAttempt, logCtx });
        }
        return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
      }
      const localRefusal = spendLedgerStorageErrorResponse(err, logCtx) ?? mapCodexAuthContextErrorToResponse(refusal, {
        now: Date.now(), accountSelector: route.codexAccountNamespace,
      });
      if (localRefusal) {
        releaseHostLease();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return localRefusal;
      }
      const outcome = classifyTransportFailureKind(err);
      // Host-level evidence stands regardless of pool membership: a direct
      // forward send has no pool accounting, but the reachability failure is
      // still host-wide, not account evidence (#914 review).
      if (outcome === "connect_neutral") {
        markUpstreamNotStarted(logCtx);
        if (hostCircuitEnabled) {
          recordUpstreamHostFailure(actualHostKey, {
            code: transportErrorCode(err),
            threshold: config.upstreamHostCircuitThreshold,
            lease: nativeHostState.lease,
          });
        } else {
          recordUpstreamHostFailure(actualHostKey, { code: transportErrorCode(err) });
        }
        nativeHostState.lease = null;
      } else {
        releaseHostLease();
      }
      if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) {
        recordCodexUpstreamOutcome(config, admissionState.authCtx.accountId, outcome, {
          ...codexFailureWindowOutcomeMeta(admissionState.authCtx),
          threadId: admissionState.authCtx.affinityKey,
          fixedAccount: admissionState.authCtx.fixedAccount,
          modelId: route.modelId,
          probeLeaseId: codexProbeLeaseId(admissionState.authCtx),
          probeQuotaScope: codexProbeQuotaScope(admissionState.authCtx),
          transientProbe: codexTransientProbeGrant(admissionState.authCtx),
          writerGeneration: admissionState.authCtx.writerGeneration,
        });
      }
      const msg = outcome === "timeout"
        ? `Provider connect timeout after ${connectMs}ms`
        : describeUpstreamConnectFailure(err, connectMs);
      return formatErrorResponse(502, "upstream_error", msg);
    };
    const initialBodyRefusal = refuseOversizedOutboundBody(request);
    if (initialBodyRefusal) return initialBodyRefusal;
    // A combo-owned first send is settled by the physical-dispatch receipt unless spend
    // enforcement is on, where the shared reporter already owns the permit lifecycle.
    const initialAccounting = nativeSendAccounting();
    // #6969: Pool sends hold empty lifecycle frames so a pre-output refusal reaches the ladder below.
    const preOutputRefusals = new PoolPreOutputRefusals();
    const firstPoolContext = admissionState.authCtx;
    const reserveSeats = options.poolCapacityIntent === "reserve-only" ? options.reserveWalk?.remaining : undefined;
    const reserveDeadline = reserveSeats ? Date.now() + (connectMs || resolveConnectTimeoutMs(undefined)) : undefined;
    const preOutputRefusalHold = poolPreOutputRefusalHold(firstPoolContext, route.provider, connectMs, options.comboAttempt, parsed, req.headers, options.poolCapacityIntent);
    const onContinuationDispatch = createNativeContinuationDispatch(sendBudgetState, logCtx);
    const releaseCodexInFlight = usesCodexForwardPoolAuth(firstPoolContext, route.provider)
      ? beginCodexAccountInFlight(firstPoolContext.accountId)
      : undefined;
    try {
      sendBudgetState.adapterSendBudget?.startRequest?.(responsesSpendTarget(logCtx, route.providerName));
      const receiptMode = !sendBudgetState.adapterSendBudget?.spendEnforced && Boolean(options.comboInitialSend);
      // Transient-5xx pre-stream retry (devlog/_plan/260716_claudecode_hardening/010):
      // the ChatGPT backend emits transient 502/520s that an immediate retry absorbs.
      // Body is a replayable string; nothing has streamed to the client yet.
      upstreamResponse = await fetchWithTransientRetry(
        recovery => {
          // The pool-wide recovery window measures recovery traffic against observed demand,
          // and this is where demand is observed: `recovery === undefined` is a new request's
          // first send, everything after it is the same request trying again. Without this the
          // ratio has no denominator and the window collapses to its quiet-pool floor, which
          // would throttle recovery on a busy proxy exactly as hard as on an idle one (#4701).
          if (recovery === undefined && !options.reserveWalk) classifyPoolRecoveryDispatch("initial");
          noteAttemptSend(recovery);
          return fetchWithHeaderTimeout(request.url, passthroughFetchInit(recovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
            providerFetch(route.provider, options.codexWsRuntimeIdentity, {
              dispatchReceipt: requireDispatchReceipt(options), prefixContext: logCtx, httpOnly: streamOnlyBufferedJson,
              nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
                && responseEffects.plaintextV2AgentMessageToolNames.size === 0
                ? options.nativeControl : undefined,
              dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
              providerName: route.providerName,
              modelId: route.modelId,
              onResponseHeaders,
              onPhysicalDispatch: recordPhysicalSend(() => {
                (receiptMode ? sendBudgetState.noteInitialDispatch : initialAccounting.onPhysicalDispatch)?.();
                if (options.reserveWalk) {
                  if (recovery) options.reserveWalk.transientRetries++; else classifyPoolRecoveryDispatch("initial");
                }
              }),
              onContinuationDispatch,
              accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
              onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
              beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined,
              preOutputRefusalHold,
            }),
            route.provider.authMode === "forward")
            // Every real attempt response — including an intermediate 5xx the
            // retry wrapper replaces — proves the host was reached (#914 review).
            .then(adoptObservedResponse).then(preOutputRefusals.observe);
        },
        { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url),
          attempts: sendBudgetState.initialSendAllowance(transientSendAttempts()),
          // Reporter path: direct requests and enforced spend. Receipt-mode sends are settled
          // by `onPhysicalDispatch`; a reporter as well would count them twice.
          ...(receiptMode ? {} : { onSendsConsumed: initialAccounting.report }),
          claimAmbiguousResend: claimPreHeaderResend,
        },
      );
    } catch (err) {
      preOutputRefusals.recordOnLocalExit(err, options.abortSignal?.aborted === true || req.signal.aborted,
        config, admissionState.authCtx, route.provider, route.modelId);
      return transportFailureResponse(err);
    } finally {
      releaseCodexInFlight?.();
      request.releaseBodyObservation?.();
    }

    const opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard = { attempted: false };
    // Direct requests get one reasoning-effort downgrade. Combo candidates may walk down the
    // published ladder one refused rung at a time; the request send budget bounds those retries.
    const reasoningEffortDowngradeGuard: { attempted: boolean } = { attempted: false };
    /** Rebind the refreshed wire before transferring this request to the Chat pipeline. */
    function bindRefreshedAdapter(refreshedAdapter: typeof transportState.adapter) {
      bindRouteReasoningReplayScope({
        parsed,
        providerName: route.providerName,
        provider: route.provider,
        adapterName: refreshedAdapter.name,
        oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
      });
      if (!transportState.deferPhysicalAttribution) {
        logCtx.providerAdapter = refreshedAdapter.name;
        sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, refreshedAdapter.name, logCtx.accountLogLabel);
      }
      recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, refreshedAdapter.name);
    }
    /** Transfer adapter ownership without retaining the native abort link or request cache. */
    function handoffToChat(refreshedAdapter: typeof transportState.adapter) {
      cleanupUpstreamAbort();
      upstream.abort();
      transportState.adapter = transportState.activeAdapter = transportState.runTurnAdapter = refreshedAdapter;
      transportState.invalidateSameTargetRequest();
      return { kind: "adapter-handoff" as const };
    }
    let oauth401ReplayAttempted = transportState.oauth401ReplayAttempted;
    let codex401ReplayKind: "main" | "stored" | null = null;
    // Console Go answers a transient 400 "Invalid upload request." for bodies it accepts
    // moments later; at most one byte-identical replay is allowed per request.
    const consoleGoUploadRetryGuard: { attempted: boolean } = { attempted: false };
    const rateLimitPolicy = rateLimitRetryPolicyFor(route.provider);
    let rateLimitRetries = 0;
    const rebuildAndRefetch = async (
      recovery: AttemptRecoveryKind,
      preserveFailureResponse?: Response,
    ): Promise<Response | { failed: Response | PassthroughAdapterHandoff }> => {
      const retryAdapter = resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      if (!("passthrough" in retryAdapter) || !retryAdapter.passthrough) {
        upstream.abort();
        onResponseHeaders(undefined);
        return { failed: formatErrorResponse(502, "upstream_error", "Recovery changed the provider wire unexpectedly") };
      }
      try {
        if (recovery !== "console-go-upload-retry") {
          request = await retryAdapter.buildRequest(parsed, {
            headers: requestState.selectedForwardHeaders,
          providerName: route.providerName, attribution: options.admission?.attribution,
            translatorBudget,
          });
        }
        refreshRequestToolAliases(request);
        recordAdapterTier(logCtx, request);
      } catch (err) {
        if (err instanceof CodexInstallationIdUnavailableError) return { failed: transportFailureResponse(err) };
        upstream.abort();
        onResponseHeaders(undefined);
        if (options.abortSignal?.aborted) return { failed: clientCancelledResponse() };
        const msg = err instanceof Error ? err.message : String(err);
        return { failed: formatErrorResponse(400, "invalid_request_error", redactSecretString(msg)) };
      }
      passthroughEstimate = typeof request.usageLog?.inputTokens === "number"
        ? request.usageLog.inputTokens
        : undefined;
      if (passthroughEstimate !== undefined) logCtx.usageLogInputTokens = passthroughEstimate;
      refreshUndeclaredToolGuard(request);
      if (!transportState.deferPhysicalAttribution) {
        logCtx.providerAdapter = retryAdapter.name;
        sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, retryAdapter.name, logCtx.accountLogLabel);
      }
      recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, retryAdapter.name);
      const rebuiltBodyRefusal = refuseOversizedOutboundBody(request);
      if (rebuiltBodyRefusal) return { failed: rebuiltBodyRefusal };
      // The base allowance is spent first. An unconfigured provider may then draw the one shared
      // final-recovery reserve, which keeps a validated sanitized rebuild after a 5xx streak alive
      // at four total sends instead of dying at three. An explicit provider total cannot widen.
      // Reserve outside the try so the finally can hand it back if the leg never reaches its send.
      const allowance = recoverySendAllowance(
        transientSendAttempts(),
        recoveryClassFor(recovery),
        `${route.providerName}|${route.modelId}|${recovery}`,
        { allowFinalRecoveryReserve: transientSendPolicy() === null },
      );
      if (recovery === "empty-completion" || recovery === "relay-owner-spent") allowance.attempts = Math.min(1, allowance.attempts);
      // An unfunded combo rung keeps the upstream refusal for combo failover instead of a budget 429.
      if (preserveFailureResponse && allowance.attempts < 1) { request.releaseBodyObservation?.(); return { failed: preserveFailureResponse }; }
      const recoveryAccounting = nativeSendAccounting(allowance.permit);
      try {
        return await fetchWithTransientRetry(
          innerRecovery => {
            // Gated on the return, not fire-and-forget: a consumed permit means this leg
            // already sent once, and letting the second call through would be a free send.
            if (!recoveryAccounting.onPhysicalDispatch && allowance.permit && !allowance.permit.use()) {
              throw new SendBudgetExhaustedError(errorDestinationLabel(request.url));
            }
            noteAttemptSend(innerRecovery ?? recovery);
            return fetchWithHeaderTimeout(request.url, passthroughFetchInit(innerRecovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
              providerFetch(route.provider, options.codexWsRuntimeIdentity, {
                dispatchReceipt: requireDispatchReceipt(options), prefixContext: logCtx, httpOnly: streamOnlyBufferedJson,
                nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
                  && responseEffects.plaintextV2AgentMessageToolNames.size === 0
                  ? options.nativeControl : undefined,
                dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
                onPhysicalDispatch: recordPhysicalSend(recoveryAccounting.onPhysicalDispatch),
                providerName: route.providerName,
                modelId: route.modelId,
                onResponseHeaders,
                onContinuationDispatch,
                accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
                onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
                beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                  ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined,
              }),
              route.provider.authMode === "forward")
              .then(adoptObservedResponse);
          },
          { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url), attempts: allowance.attempts,
            onSendsConsumed: recoveryAccounting.report,
            claimAmbiguousResend: recovery === "empty-completion" || recovery === "relay-owner-spent" ? undefined : claimPreHeaderResend },
        );
      } catch (err) {
        return { failed: transportFailureResponse(err) };
      } finally {
        // A no-op once the permit was used or once onSendsConsumed settled it; it only refunds
        // a reservation whose send never happened.
        allowance.permit?.release();
        request.releaseBodyObservation?.();
      }
    };

    // Both delivery and a delayed reset selection may still need the serialized send.
    let inputOwners = 1;
    const releaseDeliveryInput = () => {
      if (--inputOwners !== 0 || options.nativeControl || request.url === "https://apis.opengateway.ai/v1/responses") return;
      replayGuard.releaseSnapshot();
      inspectedWireText = inspectedWireFlags = outboundRequestBody = undefined;
      // Only the direct Messages translation owns both histories. Native Responses
      // still needs its input at terminal publication; combo parents may retry it.
      const owned = options.ownedMessagesBody;
      if (owned && owned === options.preParsedBody && owned === parsed._rawBody && "input" in owned
        && inboundWire === "anthropic" && clientRequestedStream && upstreamResponse.ok
        && !options.comboAttempt && !options.inboundTransport && !options.directRequest
        && !hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair) && logCtx.surface !== "grok") {
        // Preparation and policy wrappers retain the same private object, not just the parsed view.
        // Detach its array without changing the array or items a continuation may have captured.
        owned.input = [];
        parsed.context.messages = [];
      }
      // Drop the dispatch closure's copy, not objects held by an adapter or a continuation.
      request = { ...request, body: "", wireBodyObject: undefined, wireBodyLayout: undefined, releaseBodyObservation: undefined };
    };
    // Keep recovery kinds in sync with the generic `recovery:` loop below.
    passthroughRecovery: for (;;) {
      if (wasAccountAutoPaused(upstreamResponse) && route.provider.authMode !== "forward") {
        const recovered = await recoverAutoPausedAccount({ requestKey: transportState, reserve: reserveCredentialHop,
          remaining: transientSendCapFor(transientRetryPolicyFor(route.provider)?.attempts, sendBudgetState.targetSendsUsed),
          mapRefreshError: createAutoPauseRefreshErrorMapper(upstreamResponse, upstream, cleanupUpstreamAbort, copilotRefusalResponse, () => (options.abortSignal ?? req.signal).aborted, clientCancelledResponse),
          refresh: () => transportState.recoverAutoPausedSelection(parsed), refetch: () => rebuildAndRefetch("oauth-account-429"), setPermit: permit => { sendBudgetState.pendingHopPermit = permit; } });
        if (!recovered) break;
        if ("failed" in recovered) return recovered.failed;
        upstreamResponse = recovered; continue passthroughRecovery;
      }


    const stop401 = upstreamResponse.status === 401 && codexWsPreludeVerdict(upstreamResponse) === "hard-stop";
    if (
      upstreamResponse.status === 401 && (!stop401 || codexWsCredentialRejected(upstreamResponse)) && !wasPermanentAccountRefusal(upstreamResponse)
      && (admissionState.authCtx.kind === "main-pool" || admissionState.authCtx.kind === "pool")
      && usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)
      && codex401ReplayKind === null
    ) {
      if (!stop401) void upstreamResponse.body?.cancel().catch(() => {});
      const poolAuthCtx = admissionState.authCtx.kind === "pool" ? admissionState.authCtx : undefined;
      const poolReplay = poolAuthCtx
        ? await refreshPoolForwardAuth({ req, config, route, authCtx: poolAuthCtx, substituteMainCredential, options, logCtx })
        : undefined;
      const replay = poolReplay
        ?? await refreshNativeMainForwardAuth({ req, config, route, authCtx: admissionState.authCtx, substituteMainCredential, options });
      if (!replay.ok) {
        // Compact already records this; core historically returned without recording,
        // so a dead grant stayed selectable and every request repeated the same doomed
        // refresh. Fenced by the generation the 401 belongs to (#2887).
        if (poolAuthCtx && poolReplay && !poolReplay.ok && poolReplay.quarantine) {
          recordCodexUpstreamOutcome(config, poolAuthCtx.accountId, 401, {
            threadId: poolAuthCtx.affinityKey,
            fixedAccount: poolAuthCtx.fixedAccount,
            modelId: route.modelId,
            writerGeneration: poolAuthCtx.writerGeneration,
            credentialGeneration: poolReplay.quarantineGeneration ?? poolAuthCtx.generation,
          });
        }
        if (stop401) break; // Deliver the original refusal even when refresh quarantined the seat.
        upstream.abort();
        onResponseHeaders(undefined);
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return replay.response;
      }
      if (stop401) break; // The replacement credential belongs to future turns.
      codex401ReplayKind = poolAuthCtx ? "stored" : "main";
      admissionState.authCtx = replay.authCtx;
      route.provider = replay.provider;
      requestState.selectedForwardHeaders = withClaudeNativeSession(replay.headers, replay.provider, options.claudeNativeSessionId);
      const replayAdapter = resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, replay.provider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      if (!("passthrough" in replayAdapter) || !replayAdapter.passthrough) {
        upstream.abort();
        onResponseHeaders(undefined);
        return formatErrorResponse(502, "upstream_error", "Native main refresh changed the provider wire unexpectedly");
      }
      bindRouteReasoningReplayScope({
        parsed,
        providerName: route.providerName,
        provider: replay.provider,
        adapterName: replayAdapter.name,
        codexAuthContext: admissionState.authCtx,
        forwardHeaders: requestState.selectedForwardHeaders,
      });
      logCtx.providerAdapter = replayAdapter.name;
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, replayAdapter.name, logCtx.accountLogLabel);
      recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, replayAdapter.name);
      try {
        request = await replayAdapter.buildRequest(parsed, {
          headers: requestState.selectedForwardHeaders,
          providerName: route.providerName, attribution: options.admission?.attribution,
          translatorBudget,
        });
        refreshRequestToolAliases(request);
        recordAdapterTier(logCtx, request);
        refreshUndeclaredToolGuard(request);
        // The 401 replay rebuilds the body before sending, so it needs the same ceiling as
        // every other build site; a replay is exactly when a grown payload reappears.
        const replayBodyRefusal = refuseOversizedOutboundBody(request);
        if (replayBodyRefusal) return replayBodyRefusal;
        // The replay-dispatched signal is what bounds the rest of this logical request, so it
        // has to describe a send that actually happened. fetchWithHeaderTimeout awaits pacing
        // admission BEFORE calling the executor, so signalling at the call site would spend the
        // budget even when a rejected pacing wait means nothing reaches the network. Signal
        // only after the physical-dispatch policy check succeeds; a local refusal is no send.
        // A replacement is another send of the same replay, rather than a second announcement.
        const replayGuard = isCanonicalOpenAiForwardProvider(route.provider)
          ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined;
        let replayNotified = false;
        const replayAccounting = nativeSendAccounting();
        const oauthReplayExecutor = providerFetch(route.provider, options.codexWsRuntimeIdentity, {
            dispatchReceipt: requireDispatchReceipt(options), prefixContext: logCtx, httpOnly: streamOnlyBufferedJson,
            nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
              && responseEffects.plaintextV2AgentMessageToolNames.size === 0
              ? options.nativeControl : undefined,
            dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
            onPhysicalDispatch: recordPhysicalSend(() => {
              replayAccounting.onPhysicalDispatch?.();
              if (codex401ReplayKind === "stored" && !replayNotified) {
                replayNotified = true;
                options.onStoredPool401ReplayDispatched?.();
              }
            }),
            providerName: route.providerName,
            modelId: route.modelId,
            onResponseHeaders,
            onContinuationDispatch,
            accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
            onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
            beforeDispatch: replayGuard,
          });
        // Routed through the shared helper so an ambiguous reset on THIS leg answers with the
        // same refusal every other leg gives. A bare fetch here rejected instead, and the
        // caller's transport-failure path turns a rejection into a client-retryable 502 --
        // which invites the whole turn to be sent again, on a leg whose first send may already
        // have run it.
        upstreamResponse = await fetchWithTransientRetry(
          recovery => {
            noteAttemptSend(recovery ?? "oauth-401");
            return fetchWithHeaderTimeout(
              request.url,
              passthroughFetchInit(recovery),
              upstream.signal,
              sendConnectMs(),
              upstreamRequestsStream,
              oauthReplayExecutor,
              route.provider.authMode === "forward",
            ).then(adoptObservedResponse);
          },
          { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url),
            attempts: remainingTransientSendBudget(transientSendAttempts()),
            onSendsConsumed: replayAccounting.report, claimAmbiguousResend: claimPreHeaderResend },
        );
      } catch (err) {
        return transportFailureResponse(err);
      } finally {
        request.releaseBodyObservation?.();
      }
      continue passthroughRecovery;
    }

    if (codex401ReplayKind !== null && upstreamResponse.status === 401 && !wasPermanentAccountRefusal(upstreamResponse)) break;

    // Native Responses providers return before the generic adapter recovery loop below. Keep
    // their OAuth contract identical: one pre-stream 401 forces a credential refresh and one
    // rebuilt replay. xAI's current subscription models use this branch now that their official
    // Grok CLI catalog declares the Responses backend.
    if (
      upstreamResponse.status === 401 && !wasPermanentAccountRefusal(upstreamResponse)
      && isOAuth401ReplayProvider
      && transportState.sentOAuthSnapshot
      && !oauth401ReplayAttempted
      // Refused here, before the 401 body is cancelled: once it is gone the request can only
      // answer with a synthetic 502, which would report a proxy budget decision as an upstream
      // fault and throw away the credential evidence the client needs.
      && !sendBudgetExhausted(transientSendAttempts())
    ) {
      oauth401ReplayAttempted = transportState.oauth401ReplayAttempted = true;
      try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      let refreshed: OAuthAccessSnapshot;
      try {
        refreshed = await refreshResolvedOAuthSelection(transportState.sentOAuthSnapshot);
      } catch (err) {
        upstream.abort();
        onResponseHeaders(undefined);
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
        if (err instanceof OAuthTokenRefreshBusyError) return markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(err), { retryAfter: "1" }), publicOAuthErrorPresentation(err));
        return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
      }
      if (route.provider.googleMode === "cloud-code-assist" && !refreshed.projectId) {
        upstream.abort();
        onResponseHeaders(undefined);
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(new Error("Cloud Code Assist project is required"))));
      }
      if (route.providerName === "kiro") {
        parsed._kiroAuthContext = { ...(refreshed.kiro ?? {}) };
      }
      let refreshedProvider = resolveProviderTransport(
        route.providerName,
        {
          ...route.provider,
          apiKey: refreshed.accessToken,
          ...(refreshed.projectId ? { project: refreshed.projectId } : {}),
        },
        parsed.options.promptCacheKey,
        route.providerName === "github-copilot"
          ? resolveCopilotApiBaseUrl(refreshed.apiBaseUrl)
          : undefined,
      );
      try { await resolveCopilotSelection(parsed, false, refreshedProvider); }
      catch (err) { return transportFailureResponse(err); }
      refreshedProvider = route.provider;
      if (route.providerName !== "github-copilot") {
        transportState.sentOAuthSnapshot = refreshed;
        transportState.replayOAuthCredentialSnapshot = { accountId: refreshed.accountId, generation: refreshed.generation };
      }
      const refreshedAdapter = resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, refreshedProvider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      bindRefreshedAdapter(refreshedAdapter);
      if (!("passthrough" in refreshedAdapter) || !refreshedAdapter.passthrough) {
        if (route.providerName === "github-copilot" && refreshedAdapter.name === "openai-chat") {
          return handoffToChat(refreshedAdapter);
        }
        upstream.abort();
        onResponseHeaders(undefined);
        return formatErrorResponse(502, "upstream_error", "OAuth refresh changed the provider wire unexpectedly");
      }
      try {
        request = await refreshedAdapter.buildRequest(parsed, {
          headers: requestState.selectedForwardHeaders,
          providerName: route.providerName, attribution: options.admission?.attribution,
          translatorBudget,
        });
        refreshRequestToolAliases(request);
        recordAdapterTier(logCtx, request);
      } catch (err) {
        if (err instanceof CodexInstallationIdUnavailableError) return transportFailureResponse(err);
        upstream.abort();
        onResponseHeaders(undefined);
        if (options.abortSignal?.aborted) return clientCancelledResponse();
        const msg = err instanceof Error ? err.message : String(err);
        return formatErrorResponse(400, "invalid_request_error", redactSecretString(msg));
      }
      refreshUndeclaredToolGuard(request);
      const refreshedBodyRefusal = refuseOversizedOutboundBody(request);
      if (refreshedBodyRefusal) return refreshedBodyRefusal;
      const oauthReplayAccounting = nativeSendAccounting();
      try {
        upstreamResponse = await fetchWithTransientRetry(
          recovery => {
            noteAttemptSend(recovery ?? "oauth-401");
            return fetchWithHeaderTimeout(request.url, passthroughFetchInit(recovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
              providerFetch(route.provider, options.codexWsRuntimeIdentity, {
                dispatchReceipt: requireDispatchReceipt(options), prefixContext: logCtx, httpOnly: streamOnlyBufferedJson,
                nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
                  && responseEffects.plaintextV2AgentMessageToolNames.size === 0
                  ? options.nativeControl : undefined,
                dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
                onPhysicalDispatch: recordPhysicalSend(oauthReplayAccounting.onPhysicalDispatch),
                providerName: route.providerName,
                modelId: route.modelId,
                onResponseHeaders,
                onContinuationDispatch,
                accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
                onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
                beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                  ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined,
              }),
              route.provider.authMode === "forward")
              .then(adoptObservedResponse);
          },
          { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url), attempts: remainingTransientSendBudget(transientSendAttempts()),
            onSendsConsumed: oauthReplayAccounting.report, claimAmbiguousResend: claimPreHeaderResend },
        );
      } catch (err) {
        return transportFailureResponse(err);
      } finally {
        request.releaseBodyObservation?.();
      }
    }

    // Native Responses returns before the generic adapter's OAuth rotation loop. Keep
    // the same quorum, cooldown and request budget here, before any client bytes flow.
   if (
     upstreamResponse.status === 429
      // Not a provider rate limit when this proxy synthesized it for a refused reset
      // replay; rotating accounts on it would re-send an inference that may already
      // have run and would cool down an account that refused nothing.
      && !isNonReplayableResponse(upstreamResponse)
     && transportState.genericFailoverAccountId
      && transportState.genericFailovers < transportState.genericFailoverLimit
      && isGenericOAuthFailoverEnabled(config, route.providerName)
    ) {
      // The roster cap above is one half of the bound; the request's shared budget is the
      // other. A refused hop leaves the real 429 -- body, Retry-After and any quota evidence
      // -- exactly as upstream sent it.
      const hop = reserveCredentialHop(
        "auth-recovery",
        `${route.providerName}|${route.modelId}|oauth-account-429`,
        true,
      );
      if (hop.allowed) {
        let transferred = false;
        try {
          const nextAccountId = rotateGenericOAuthAccountOn429(
            config, route.providerName, transportState.genericFailoverAccountId,
            upstreamResponse.headers.get("retry-after"),
            Date.now(),
            route.modelId,
          );
          let snapshot: OAuthAccessSnapshot | undefined;
          if (nextAccountId) {
            try { snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId); }
            catch { /* Keep the original 429 body readable when the next credential is unavailable. */ }
          }
          if (snapshot && await applyFailoverSnapshot(snapshot)) {
            transportState.genericFailovers += 1;
            route.provider = resolveProviderTransport(
              route.providerName, route.provider, parsed.options.promptCacheKey, transportState.sentOAuthSnapshot?.apiBaseUrl,
            );
            const rotatedAdapter = resolveSelectionAdapter(
              resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
              config.cacheRetention,
            );
            bindRefreshedAdapter(rotatedAdapter);
            try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already closed */ }
            sendBudgetState.pendingHopPermit = hop.permit;
            if (route.providerName === "github-copilot" && rotatedAdapter.name === "openai-chat") {
              transferred = true;
              return handoffToChat(rotatedAdapter);
            }
            const result = await rebuildAndRefetch("oauth-account-429");
            sendBudgetState.pendingHopPermit = undefined;
            if ("failed" in result) return result.failed;
            upstreamResponse = result;
            continue passthroughRecovery;
          }
        } catch (err) {
          try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already closed */ }
          return transportFailureResponse(err);
        } finally {
          if (!transferred) {
            if (sendBudgetState.pendingHopPermit === hop.permit) sendBudgetState.pendingHopPermit = undefined;
            hop.permit?.release();
          }
        }
      } else {
        // The activation quorum ignores cooldowns; prove that the selector has a live alternate
        // before describing this as a recovery that only the shared request budget withheld.
        if (hasEligibleGenericOAuthFailoverTarget(
          route.providerName, transportState.genericFailoverAccountId, Date.now(), route.modelId,
        )) noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
      }
    }
    if (upstreamResponse.status === 429 && rateLimitPolicy !== null) {
      try {
        // Check admission before the wait releases the 429 body, so a refused retry stays readable.
        while (!isNonReplayableResponse(upstreamResponse) && rateLimitRetries < rateLimitPolicy.attempts
          && !sendBudgetExhausted(transientSendAttempts())) {
          rateLimitRetries += 1;
          // Release unread body + deliberate wait via the shared same-target helper.
          const retryAfterHeader = upstreamResponse.headers.get("retry-after");
          try {
            for await (const _ of prepareSameTarget429Wait({
              body: upstreamResponse.body,
              signal: upstream.signal,
              delayMs: rateLimitRetryDelayMs(rateLimitPolicy, retryAfterHeader, Date.now()),
            })) {
              // pre-stream: no stall watchdog to feed
            }
          } catch {
            upstream.abort();
            return turnCutResponse(upstream.signal.reason, requireDispatchReceipt(options));
          }
          // Client cancellation wins over any stale timer edge: re-check before dispatching the
          // replay so the wire never starts work for a request the client already abandoned.
          if (options.abortSignal?.aborted || upstream.signal.aborted) {
            upstream.abort();
            return turnCutResponse(upstream.signal.reason, requireDispatchReceipt(options));
          }
          const failoverAccounting = nativeSendAccounting();
          try {
            upstreamResponse = await fetchWithTransientRetry(
              recovery => {
                // The first send of every replay is itself a rate-limit retry; inner transient-5xx
                // recoveries keep their own label (recovery is provided for those).
                noteAttemptSend(recovery ?? "rate-limit-429");
                return fetchWithHeaderTimeout(request.url, passthroughFetchInit(recovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
                  providerFetch(route.provider, options.codexWsRuntimeIdentity, {
                    dispatchReceipt: requireDispatchReceipt(options), prefixContext: logCtx, httpOnly: streamOnlyBufferedJson,
                    nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
                      && responseEffects.plaintextV2AgentMessageToolNames.size === 0
                      ? options.nativeControl : undefined,
                    dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
                    onPhysicalDispatch: recordPhysicalSend(failoverAccounting.onPhysicalDispatch),
                    providerName: route.providerName,
                    modelId: route.modelId,
                    onResponseHeaders,
                    onContinuationDispatch,
                    accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
                    onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
                    beforeDispatch: isCanonicalOpenAiForwardProvider(route.provider)
                      ? createCodexAuthDispatchGuard(admissionState.authCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined,
                  }),
                  route.provider.authMode === "forward")
                  .then(adoptObservedResponse);
              },
              { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url), attempts: remainingTransientSendBudget(transientSendAttempts()),
                onSendsConsumed: failoverAccounting.report, claimAmbiguousResend: claimPreHeaderResend },
            );
          } catch (err) {
            return transportFailureResponse(err);
          }
          if (upstreamResponse.status !== 429) break;
        }
      } finally {
        // A credential change in the pacing queue can install a fresh observation on this request.
        request.releaseBodyObservation?.();
      }
    }
    const keyRotation = await rotatePassthroughKeyOn429({ config, route, parsed, response: upstreamResponse, adapterName: transportState.adapter.name, budgetSpent: () => sendBudgetExhausted(transientSendAttempts()), refetch: () => rebuildAndRefetch("key-429"), onResponse: next => { upstreamResponse = next; } }); if (keyRotation) { if ("failed" in keyRotation) return keyRotation.failed; upstreamResponse = keyRotation; continue passthroughRecovery; }
    const captureAffinityResponse = (
      response: Response,
      captureAuthCtx: CodexAuthContext = admissionState.authCtx,
      captureRequest: Awaited<ReturnType<typeof transportState.adapter.buildRequest>> = request,
      credentialSubstituted = substituteMainCredential
        || captureAuthCtx.kind === "pool"
        || captureAuthCtx.kind === "main-pool",
    ): void => {
      capturePassthroughAffinity(response, req.headers, captureRequest.headers, captureAuthCtx, route, parsed.modelId, credentialSubstituted);
    };
    recordDistributedResponseFailure(lastDistributedResponse ?? upstreamResponse, config, route.providerName, options.abortSignal);
    captureAffinityResponse(upstreamResponse);
    if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) {
      const authBeforeWalk = admissionState.authCtx;
      const settled = await settlePoolResponse({ callerAuthHeaders, config, route, parsed, logCtx, bindClaudeToolLoading: transportState.bindClaudeToolLoading,
        options: { ...options, workflowRootId, dispatchReceipt: requireDispatchReceipt(options) }, firstAuthCtx: admissionState.authCtx, firstResponse: upstreamResponse,
        reserveWalk: options.reserveWalk, reserveDeadline, firstPlacement: admissionState.authCtx === firstPoolContext,
        sameAccountOnly: codex401ReplayKind === "stored", ambiguousResendSpent: sendBudgetState.ambiguousResendSpent,
        refusals: preOutputRefusals, upstream, connectMs, passthroughEstimate, stream: upstreamRequestsStream,
        httpOnly: streamOnlyBufferedJson, preOutputRefusalHold, onPhysicalSend: replayGuard.record, captureReleasedWireFlags,
        onResponse: (response, ctx, sent) => { adoptCodexWsStage(response, logCtx); captureAffinityResponse(response, ctx, sent, ctx.kind !== "main"); },
        onMove: retry => {
          admissionState.authCtx = retry.authCtx;
          request = retry.request;
          refreshRequestToolAliases(request);
          refreshUndeclaredToolGuard(request, retry.wireFlags);
          requestState.selectedForwardHeaders = retry.selectedForwardHeaders;
          requestState.subagentFallbackAccountId = retry.authCtx.accountId;
        },
      }).catch((error: unknown) => { if (!(error instanceof ServerShutdownError) && !(upstream.signal.reason instanceof ServerShutdownError)) throw error; return { kind: "transport" as const, error, authCtx: admissionState.authCtx }; }); // a cut during alternate selection answers by the receipt
      if (settled.kind === "transport") { admissionState.authCtx = settled.authCtx; return transportFailureResponse(settled.error); }
      upstreamResponse = settled.response;
      // The alternate owns this rejection. Re-enter the hard-401 disposition above, not a send.
      if (admissionState.authCtx !== authBeforeWalk && codexWsPreludeVerdict(upstreamResponse) === "hard-stop"
        && codexWsCredentialRejected(upstreamResponse) && upstreamResponse.status === 401) continue passthroughRecovery;
    }
    // Give the parent the original verdict before delivery restores the public stream.
    const hardStop = codexWsPreludeVerdict(upstreamResponse) === "hard-stop";
    if (options.onConsumedComboFailure && isCodexWsPreOutputRefusal(upstreamResponse)
      && (hardStop || (options.poolCapacityIntent === "reserve-only" && (upstreamResponse.status === 429 || upstreamResponse.status === 402)))) {
      options.onConsumedComboFailure(await consumeComboFailure(upstreamResponse, options.abortSignal, undefined, undefined, false,
        responseCredentialMask(upstreamResponse, request.headers)));
    }
    upstreamResponse = preOutputRefusals.restore(upstreamResponse);
    if (hardStop) break;
    // The deterministic route record cannot classify history it never observed (restart, expiry,
    // eviction, or an older transcript). Inspect only a bounded clone of a 4xx whose exact outbound
    // Responses body still carries opaque state, then rebuild once through the ordinary adapter
    // sanitation path. A second rejection falls through unchanged because the guard stays armed.
    if (!configuredTransientSendBudgetExhausted()) {
      const opaqueBlobRecovery = await attemptOpaqueBlobRecovery({
        response: upstreamResponse,
        outboundBody: request.body,
        adapterName: transportState.adapter.name,
        parsed,
        guard: opaqueBlobRecoveryGuard,
        signal: upstream.signal,
      }, rebuildAndRefetch);
      if (opaqueBlobRecovery.kind === "failed") return opaqueBlobRecovery.response;
      if (opaqueBlobRecovery.kind === "recovered") {
        upstreamResponse = opaqueBlobRecovery.response;
        continue passthroughRecovery;
      }
    }

    const recoveryContentType = upstreamResponse.headers.get("content-type")?.toLowerCase() ?? "";
    // Reuse the detached snapshot of the physical send, never the mutable input draft.
    const inspectedBody = request.body === inspectedWireText ? (outboundRequestBody ?? request.wireBodyObject ?? request.body) : request.body;
    const streamPreflightEligible = upstreamResponse.ok
      && !!upstreamResponse.body
      && (recoveryContentType.includes("text/event-stream") || (!recoveryContentType && upstreamRequestsStream))
      && !opaqueBlobRecoveryGuard.attempted
      && !configuredTransientSendBudgetExhausted();
    const savedFlags = inspectedWireFlags?.body === request.body ? inspectedWireFlags : undefined;
    const wireFlags = streamPreflightEligible
      ? savedFlags ?? inspectStreamPreflightBody(typeof inspectedBody === "string" ? parseOutboundRequestBody(inspectedBody) : inspectedBody)
      : undefined;
    if (wireFlags && (wireFlags.encryptedFunctionOutput
      || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamCandidate(parsed, wireFlags.opaqueBlob)))) {
      const { opaqueBlob } = wireFlags;
      const preflightLog: RequestLogContext = { model: logCtx.model, provider: logCtx.provider };
      const preflight = await preflightComboStreamResponse(upstreamResponse, preflightLog,
        payload => {
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
          const type = (payload as { type?: unknown }).type;
          const decryptRejection = (type === "error" || type === "response.failed" || type === "response.incomplete")
            && isEncryptedFunctionOutputRejection(JSON.stringify(payload));
          // `detail` is a real WebSocket error shape but the generic preflight failure projector
          // intentionally understands only Responses error/message fields. Preserve only this
          // exact identity so the projected 502 can enter the existing single-shot recovery.
          if (decryptRejection) preflightLog.upstreamError = ENCRYPTED_FUNCTION_OUTPUT_REJECTION;
          return decryptRejection || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamRejection(payload, parsed, opaqueBlob, preflightLog));
        }, {
          allowMissingContentType: !recoveryContentType && upstreamRequestsStream,
          replayReadErrors: true,
        });
      if (options.abortSignal?.aborted) return transportFailureResponse(options.abortSignal.reason);
      upstreamResponse = preflight.response;
      if (preflight.kind === "failed") {
        // A zero-output failure does not undo an ambiguous replacement already sent.
        if (!configuredTransientSendBudgetExhausted() && !sendBudgetState.ambiguousResendSpent) {
          const streamedOpaqueRecovery = await attemptOpaqueBlobRecovery({
            response: upstreamResponse,
            outboundBody: request.body,
            adapterName: transportState.adapter.name,
            parsed,
            guard: opaqueBlobRecoveryGuard,
            signal: upstream.signal,
          }, rebuildAndRefetch);
          if (streamedOpaqueRecovery.kind === "failed") return streamedOpaqueRecovery.response;
          if (streamedOpaqueRecovery.kind === "recovered") {
            resetStreamedOpaqueBlobLogContext(logCtx);
            upstreamResponse = streamedOpaqueRecovery.response;
            continue passthroughRecovery;
          }
        }
        logCtx.upstreamError = preflightLog.upstreamError;
        logCtx.terminalHttpStatus = preflightLog.terminalHttpStatus;
        logCtx.terminalErrorCode = preflightLog.terminalErrorCode;
        logCtx.terminalIncompleteReason = preflightLog.terminalIncompleteReason;
        // The projected failure must not invite another send after the replacement was spent.
        if (sendBudgetState.ambiguousResendSpent) upstreamResponse = settleOperatorReplacement(upstreamResponse);
      }
    }
    // Console Go (opencode-zen / opencode-go) intermittently rejects a body it accepts seconds
    // later with 400 invalid_request_error / "Invalid upload request." Replay the byte-identical
    // request once after the exact gateway rejection. Single-shot guard.
    // This recovery reuses the captured request; other recovery kinds still rebuild.
    if (!consoleGoUploadRetryGuard.attempted) {
      const uploadRejectionBody = await consoleGoUploadRejectionBody(
        upstreamResponse,
        consoleGoUploadRetryGuard.attempted,
        upstream.signal,
      );
      if (uploadRejectionBody !== undefined && !parsed._claudeRelayRetryThread && !options.comboAttempt
        && inboundWire === "anthropic" && options.claudeCodexWire?.sessionId && isCodexRelaySend(route.provider, request.url)
        && !upstream.signal.aborted && !configuredTransientSendBudgetExhausted() && !sendBudgetState.ambiguousResendSpent
        && upstreamResponse.headers.get("x-should-retry") !== "false" && !isCodexWsUpstreamResponse(upstreamResponse)) {
        const rejection = parseOutboundRequestBody(uploadRejectionBody)?.error;
        if (isPlainObject(rejection) && rejection.code === "previous_response_not_found"
          && rejection.message === "The previous response owner is out of usage. Resend the full conversation without previous_response_id."
          && replayGuard.isSelfContained()) {
          const wire = new Headers(request.headers);
          const body = request.wireBodyObject ?? parseOutboundRequestBody(request.body);
          if (wire.has("thread-id") && !wire.has("x-codex-turn-state") && body && !body.conversation && !body.prompt
            && !(isPlainObject(body.client_metadata) && "x-codex-turn-state" in body.client_metadata)
            && portUnavailableLunaTurn(body, wire) !== undefined) {
            const fresh = portUnavailableLunaTurn(parsed._rawBody, wire);
            if (fresh !== undefined) {
              parsed._rawBody = fresh;
              parsed._claudeRelayRetryThread = crypto.randomUUID();
              parsed._stripReasoningEncryptedContent = true;
              delete parsed._ownedNativeReasoningBlobs;
              parsed._dropForeignReasoningItemIds = true;
              replayGuard.authorize();
              const result = await rebuildAndRefetch("relay-owner-spent", upstreamResponse);
              if ("failed" in result) return result.failed;
              void upstreamResponse.body?.cancel().catch(() => {});
              upstreamResponse = result;
              continue passthroughRecovery;
            }
          }
        }
      }
      if (uploadRejectionBody !== undefined
        && !configuredTransientSendBudgetExhausted()
        && isTransientConsoleGoUploadRejection({
          status: upstreamResponse.status,
          errorBody: uploadRejectionBody,
          outboundUrl: request.url,
        })) {
        consoleGoUploadRetryGuard.attempted = true;
        try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
        if (!upstream.signal.aborted) {
          try {
            await sleepWithAbort(CONSOLE_GO_UPLOAD_RETRY_DELAY_MS, upstream.signal);
          } catch { return turnCutResponse(upstream.signal.reason, requireDispatchReceipt(options)); }
        }
        if (upstream.signal.aborted) return turnCutResponse(upstream.signal.reason, requireDispatchReceipt(options));
        const result = await rebuildAndRefetch("console-go-upload-retry");
        if ("failed" in result) return result.failed;
        upstreamResponse = result;
        continue passthroughRecovery;
      }
    }
    // A rung the catalog advertises can still be refused upstream -- metadata describes the
    // model's ladder, not this account's entitlement. Learn each refusal so later turns clamp
    // before dispatch. Direct requests repair once; combo candidates may retry the next lower
    // published rung until it works, the ladder ends, or the send budget is spent.
    const cap = parsed._reasoningEffortCap;
    const refusedWireEffort = request.reasoningLog?.effectiveEffort;
    const downgrade = request.responsesEffortOmitted ? undefined
      : await refusedReasoningEffortDowngrade(upstreamResponse, upstream.signal, reasoningEffortDowngradeGuard,
        options.comboAttempt, {
          provider: route.provider, modelId: parsed.modelId, requested: request.responsesCappedRung ?? parsed.options.reasoning,
          acceptsCandidate: cap && refusedWireEffort && route.provider.authMode !== "forward" ? effort => {
            const { body } = mapRoutedResponsesReasoningEffort({ reasoning: { effort } }, route.provider, parsed.modelId, cap);
            const candidate = responsesReasoningLog(body)?.effectiveEffort;
            return candidate !== undefined && codexEffortRank(candidate) < codexEffortRank(refusedWireEffort);
          } : undefined,
        });
    if (downgrade && !configuredTransientSendBudgetExhausted()) {
      reasoningEffortDowngradeGuard.attempted = true;
      parsed.options.reasoning = downgrade.effort;
      parsed._rawBody = withRawBodyReasoningEffort(parsed._rawBody, downgrade.effort);
      // A combo keeps the refusal, so an unfunded rung still reaches combo failover as the original 400.
      const refusal = options.comboAttempt ? upstreamResponse : undefined;
      if (!refusal) try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      const result = await rebuildAndRefetch("reasoning-effort-downgrade", refusal);
      if ("failed" in result) return result.failed;
      if (refusal) try { void refusal.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      upstreamResponse = result;
      continue passthroughRecovery;
    }

    // The WebSocket row of the same table (#4191). A Codex socket that closed or failed under its
    // create frame, before any Responses event, settled as a non-replayable 502 and every leg above
    // let it through. Whether the turn ran upstream is as unknown as after a reset before the head,
    // so the same grant decides, asked with the stage the exchange reached. The replacement's answer
    // then goes round the loop like any other, and once the grant is spent nothing may send the
    // turn a third time.
    const socketDeathStage = codexWsSocketDeathStage(upstreamResponse);
    if (
      socketDeathStage
      && !upstream.signal.aborted
      // Asked before the gate, which claims last: a replacement the budget cannot fund must not
      // spend the request's one grant.
      && remainingTransientSendBudget(transientSendAttempts()) > 0
      && claimRecoveryResend(socketDeathStage)
    ) {
      console.warn(`[upstream-retry] codex websocket died before any Responses event (${safeHostLabel(request.url)}); `
        + "using one replacement over HTTP");
      let replacement: Response | undefined;
      let unsafeReplacement = false;
      while (!replacement) {
        try {
          replacement = await sendAmbiguousReplacement().then(adoptObservedResponse);
        } catch (err) {
          if (upstream.signal.aborted) return transportFailureResponse(err);
          if (err instanceof UnsafePhysicalReplacement) { unsafeReplacement = true; break; }
          // A replacement that reset before its head is the pre-header row again: a configured
          // second grant (and a send the budget can still fund) may buy one more send. The gate
          // claims from the request's finite allowance, so this loop is bounded by it.
          if (
            isConnectionResetError(err)
            && remainingTransientSendBudget(transientSendAttempts()) > 0
            && claimPreHeaderResend()
          ) continue;
          break;
        }
      }
      // The first send may already have run the turn, so a replacement that failed settles as
      // the refusal rather than as a transport error the client would retry.
      if (unsafeReplacement) break passthroughRecovery;
      try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      upstreamResponse = replacement ? settleOperatorReplacement(replacement) : replayRefusalResponse();
      continue passthroughRecovery;
    }

    // The post-header row of the same table. A native SSE body can die after the head with the
    // caller having observed nothing, which is the identical question the pre-header helper
    // answers -- and the identical grant, because both claim from this request's one allowance.
    const streamRecoveryContentType = upstreamResponse.headers.get("content-type")?.toLowerCase() ?? "";
    const protocolRecoveryCandidate = upstreamResponse.ok
      && !!upstreamResponse.body
      && !isNonReplayableResponse(upstreamResponse)
      // The WebSocket transport settles its own ambiguous failures and marks them
      // non-replayable; re-reading its body here would be a second owner of one exchange.
      && !isCodexWsUpstreamResponse(upstreamResponse)
      // A downstream WebSocket turn that fell back to HTTP must relay response.created
      // immediately so the client can address the turn and receive explicit control refusal.
      // This preflight retains that event until output commits, so the two contracts cannot
      // share one body owner.
      && !(options.nativeControl && options.inboundTransport === "websocket")
      // Only a self-contained request can be replaced; any other preflight only delays its head.
      && ambiguousResend()?.selfContained === true
      && remainingTransientSendBudget(transientSendAttempts()) > 0
      && (streamRecoveryContentType.includes("text/event-stream") || (!streamRecoveryContentType && upstreamRequestsStream));
    if (protocolRecoveryCandidate) {
      inputOwners++;
      // Selection may publish the replacement's own head until one is committed; see the helper.
      upstreamResponse = await selectPassthroughResetResponse(
        upstreamResponse, admissionState,
        { model: logCtx.model, provider: logCtx.provider },
        (error, stage, signal, accepts) => refetchAfterProtocolSafeReset(
          (signal = upstream.signal) => sendAmbiguousReplacement(signal).then(adoptObservedResponse),
          error,
          {
            abortSignal: AbortSignal.any([upstream.signal, signal]),
            label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url),
            attempts: remainingTransientSendBudget(transientSendAttempts()),
            // The whole decision, including the stage the preflight observed and the grant the
            // pre-header helper shares. A committed stage refuses here without touching the
            // allowance, which is what keeps a turn that already emitted output from draining
            // the replacement a later ambiguous reset would have been entitled to.
            authorize: () => claimRecoveryResend(stage),
            acceptResponse: candidate => accepts(candidate) && isResetReplacementStream(candidate, upstreamRequestsStream),
          },
        ),
        { requestUrl: request.url, config, signal: upstream.signal, allowMissingContentType: !streamRecoveryContentType && upstreamRequestsStream,
          onSelectionSettled: releaseDeliveryInput,
          delivery: streamOnlyBufferedJson ? "buffered-json" : options.comboAttempt ? "combo-child" : "direct-stream" },
      );
    }
    break;
    }

  upstreamResponse = await guardPassthroughCompletion(
    upstreamResponse, request, config, upstream.signal, logCtx, rebuildAndRefetch,
  );
  // Where this relay dials upstream. Local infrastructure (loopback / private / `.local` / `.lan`)
  // is operator-trusted and its silent phases are normal. Use the refreshed serving URL.
  const localUpstream = isLocalUpstream(request.url);

  return {
    kind: undefined,
    codexSafetyBufferingOptions,
    imageGenCallAliases,
    routedCustomToolNames,
    routedCustomToolRepairNames,
    routedToolSearchNames,
    rememberPassthroughResponse,
    selfNamedNamespaceScrubAuthorization,
    providerExecutedCallTypes,
    get request(): Awaited<ReturnType<typeof transportState.adapter.buildRequest>> {
      return request;
    },
    releaseDeliveryInput,
    functionRepairSchemas,
    get outboundRequestBody(): Record<string, unknown> | undefined {
      return outboundRequestBody;
    },
    declaredWireToolNames,
    declaredBareWireToolNames,
    recoverableBareCustomWireToolNames,
    declaredNamelessClientCallTypes,
    authorizedBareNamespaceToolAliases,
    normalizeFunctionCompletionJson,
    get undeclaredToolGuardActive(): typeof undeclaredToolGuardActive {
      return undeclaredToolGuardActive;
    },
    set undeclaredToolGuardActive(value: typeof undeclaredToolGuardActive) {
      undeclaredToolGuardActive = value;
    },
    noteInspectedPayload,
    get terminalCapacityStatus() { return terminalCapacityStatus; },
    rememberPassthroughResponseChecked,
    upstream,
    connectMs: resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream }),
    localUpstream,
    upstreamResponse,
    terminalOutcomeRecorded: preOutputRefusals.outcomeRecorded,
    rejectedReplacementBearer: codex401ReplayKind !== null && codexWsCredentialRejected(upstreamResponse),
  };
}

export type PassthroughExchange = Exclude<Awaited<ReturnType<typeof preparePassthroughExchange>>, Response | PassthroughAdapterHandoff>;
