import { withPreParsedCodexBody } from "./codex-ws-request";
import { TURN_STATE_HEADER } from "../turn-state-handles";
import { isPlainObject } from "../../lib/plain-data";
import { getThreadAffinity, noteThreadTransientDetour, peekConversationStateIssuer } from "../../codex/routing/thread-affinity";
import { conversationStateAccountId, releaseRequestOwnedMainOnOutcome, isKeyedRequestOwnedMain } from "../../codex/request-owned-affinity";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { captureAccountAutoPauseAttempt, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import type { OcxConfig, OcxProviderConfig, OcxParsedRequest } from "../../types";
import type { CodexAuthContext, CodexAuthPolicyConfig } from "../../codex/auth-context";
import { liveReserveMoveSeat, permitsPoolWireModel, type PoolCapacityIntent, type PoolReserveWalk } from "../../codex/pool-reserve";
import type { CodexUpstreamOutcome } from "../../codex/routing";
import {
  recordCodexUpstreamOutcome,
  computeQuotaCooldown,
  formatCodexProviderForLog,
  codexQuotaScopeForModel,
} from "../../codex/routing";
import { claimMainQuotaDispatchForWs, isMainQuotaDispatchLive, renewMainQuotaDispatchForAttempt, type MainQuotaDispatch } from "../../codex/main-account-cache";
import type { CodexWsQuotaObserver } from "./codex-ws-metadata";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isCodexAccountGenerationLive } from "../../codex/account-store";
import { codexFailureWindowOutcomeMeta } from "../../codex/routing/failure-window";
import { applyAccountQuotaFromUpstreamHeaders as applyCapturedCodexQuota } from "../../codex/quota";
import type { RouteResult } from "../../router";
import {
  normalizeUpstreamHostCircuitThreshold,
  upstreamHostHealthKey,
  resetUpstreamHostHealth,
} from "../../codex/upstream-host-health";
import { safeOriginLabel, fetchWithHeaderTimeout, providerFetch } from "./fetch-helpers";
import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { sharedPoolBackpressure } from "../../routing/probe-lease";
import { formatErrorResponse } from "../../bridge";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { upstreamErrorMessageFromPayload, isRateLimitOrQuotaFailureMessage } from "../../lib/errors";
import { inspectedPolicyRefusal, inspectPolicyRefusal, isNonReplayableResponse, isTransientUpstreamStatus, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { clearableDeadline } from "../../lib/abort";
import { inspectedReserveRefusal } from "./reserve-refusal-body";
import type { captureReleasedWireFlags } from "./core-opaque-recovery";
import { sendReserveSeat, StaleReserveSeat } from "./reserve-seat-dispatch";
import { applyClaudeBridgePoolSession } from "../claude-bridge-pool-session";
import {
  codexWsPreludeVerdict,
  codexWsPreOutputRefusalHold,
  codexWsPreOutputRefusalOutcomeRecorded,
  isCodexWsPreOutputRefusal,
  noteCodexWsPreOutputRefusalOutcome,
  readCodexWsResponseEvidence,
  restoreCodexWsPreOutputRefusal,
  type CodexWsPreOutputRefusalHold,
} from "./codex-ws-wire";
import type { RequestLogContext } from "../request-log";
import type { AttemptRecoveryKind } from "../../usage/log";
import type { DataPlaneAdmission } from "../auth-cors";
import type { InboundWire } from "../../providers/registry";
import type { BunRuntimeGateInput } from "./ws-upstream";
import type { TranslatorBudget } from "../../lib/translator-budget";
import type { AdmissionLease } from "../../lib/admission";
import {
  resolveCodexModelEntitlements,
  invalidateCodexModelEntitlementsForAccount,
  entitledCodexAccountIdsForModel,
  recordCodexModelDenialEvidence,
} from "../../codex/model-entitlements";
import type { TransientSendBudget } from "../../lib/upstream-retry";
import { bindSharedCodexWireIdentity } from "../../adapters/openai-responses/transport";
import { resolveAdapter, resolveWireProtocolOverride } from "../adapter-resolve";
import { codexAccountSelectionForTurn } from "../lifecycle";
import { isNativeMainTrafficBlocked } from "../../codex/native-profile-startup";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { slugsEquivalent } from "../../providers/slug-codec";
import {
  callerCodexWorkspaceAccountId,
  codexProbeLeaseId,
  codexTransientProbeGrant,
  codexProbeQuotaScope,
  releaseCodexAuthContextProbeLease,
  resolveCodexAuthContext,
  CodexPoolAuthenticationError,
  CodexAuthContextError,
  CodexAccountCooldownError,
  CodexMainProfileDrainingError,
  headersForCodexAuthContext,
  applyCodexAuthContextToProvider,
  stripCodexRuntimeProviderFields,
  createCodexAuthDispatchGuard,
  CodexPoolAccountCreditsOffError,
} from "../../codex/auth-context";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../codex/catalog/native-models";
import { createBoundedSameTargetRecovery, hasWorkflowSendObserver, isRequestExecutionBudget } from "../../lib/request-execution-budget";
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { codexRouteCredentialOwnership, restoreResponsesClientMetadata, type CodexCredentialOwnershipOptions } from "./core-auth";
import { bindRouteReasoningReplayScope } from "./core-replay";
import {
  conversationStateBindingFromAuth,
  applyAccountChangeConversationStateScrub,
  collectConversationStateCarriers,
  conversationCarriesUploadedFiles,
} from "./account-change-state";
import {
  recordAdapterReasoning,
  recordAdapterTier,
  noteAffinityMove,
  notePendingUpstreamResponseHeaders,
  noteProviderAttemptSend,
} from "../request-log";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { reserveWorkflowSend, workflowSendCeilingReached } from "../../lib/workflow-budget";
import { currentWorkflowBudgetPolicy } from "../../lib/workflow-budget-config";
import type { ResponsesTerminalStatus } from "../../bridge";
import { requireDispatchReceipt, type TurnDispatchReceipt } from "../../lib/provider-admission-wait";

export function sidecarOutcomeRecorder(
  config: OcxConfig,
  authCtx: CodexAuthContext,
): ((outcome: CodexUpstreamOutcome) => void) | undefined {
  if (authCtx.kind !== "pool" && authCtx.kind !== "main-pool") return undefined;
  const windowMeta = codexFailureWindowOutcomeMeta(authCtx);
  return outcome => recordCodexUpstreamOutcome(config, authCtx.accountId, outcome, {
    ...windowMeta,
    threadId: authCtx.affinityKey,
    fixedAccount: authCtx.fixedAccount,
    probeLeaseId: authCtx.probeLeaseId,
    probeQuotaScope: authCtx.probeQuotaScope,
    writerGeneration: authCtx.writerGeneration,
    // Quarantine retains its stored-credential fence. main-pool has no stored-record
    // generation; its separate dispatch proof above fences only failure-window samples.
    ...(authCtx.kind === "pool" ? { credentialGeneration: authCtx.generation } : {}),
  });
}




export function codexLogAccountId(authCtx: CodexAuthContext): string | null {
  return authCtx.kind === "pool" || authCtx.kind === "main-pool" ? authCtx.accountId : null;
}


export function isFixedCodexAccount(authCtx: CodexAuthContext): boolean {
  return (authCtx.kind === "pool" || authCtx.kind === "main-pool")
    && authCtx.fixedAccount === true;
}


export function usesCodexForwardPoolAuth(
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
): authCtx is Extract<CodexAuthContext, { kind: "pool" | "main-pool" }> {
  return (authCtx.kind === "pool" || authCtx.kind === "main-pool")
    && provider.authMode === "forward" && provider.adapter === "openai-responses";
}

/**
 * Write a pre-output refusal projection's account outcome once (#6969), for an exit that no other
 * owner records: a caller abort or a local send-budget refusal during the same-account backoff,
 * where the transport-failure path writes no account health and the restored stream never reaches
 * delivery. A projection already recorded by the alternate-account helper is left alone.
 */
export function recordCodexPreOutputRefusalOutcome(
  config: OcxConfig,
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
  response: Response,
  modelId: string,
  reserveQuotaStatus?: 402 | 429,
): void {
  if ((!reserveQuotaStatus && !isCodexWsPreOutputRefusal(response)) || codexWsPreOutputRefusalOutcomeRecorded(response)) return;
  if (!usesCodexForwardPoolAuth(authCtx, provider) || wasPermanentAccountRefusal(response)) return;
  noteCodexWsPreOutputRefusalOutcome(response);
  const confirmCapacity = recordCodexUpstreamOutcome(config, authCtx.accountId, reserveQuotaStatus ?? response.status, {
    ...(reserveQuotaStatus ? codexQuotaOutcomeMeta(response) : {}),
    ...codexFailureWindowOutcomeMeta(authCtx),
    threadId: authCtx.affinityKey,
    fixedAccount: authCtx.fixedAccount,
    modelId,
    probeLeaseId: codexProbeLeaseId(authCtx),
    probeQuotaScope: codexProbeQuotaScope(authCtx),
    transientProbe: codexTransientProbeGrant(authCtx),
    writerGeneration: authCtx.writerGeneration,
  });
  if (codexWsPreludeVerdict(response) === "confirmed-capacity") confirmCapacity?.();
}

export function carriesAccountBoundTurnState(headers: Headers, body: unknown): boolean {
  const metadata = isPlainObject(body) ? body.client_metadata : undefined;
  return headers.has(TURN_STATE_HEADER) || (isPlainObject(metadata) && Object.hasOwn(metadata, TURN_STATE_HEADER));
}

/**
 * The pre-output refusal hold for one Pool send starting now (#6969), or undefined. Pool forward
 * sends only, and never a combo child, whose own stream preflight already advances on a zero-output
 * terminal. Every projection a send produces must later pass through
 * {@link PoolPreOutputRefusals.restore}.
 */
export function poolPreOutputRefusalHold(
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
  connectMs: number,
  comboAttempt: boolean | undefined,
  parsed: OcxParsedRequest,
  headers: Headers,
  intent?: PoolCapacityIntent,
): CodexWsPreOutputRefusalHold | undefined {
  if (!usesCodexForwardPoolAuth(authCtx, provider)) return undefined;
  const hold = codexWsPreOutputRefusalHold(connectMs);
  if (authCtx.kind !== "pool" || !authCtx.poolReserve) return comboAttempt ? undefined : hold;
  const key = authCtx.affinityKey;
  const bound = authCtx.fixedAccount || parsed.previousResponseId || carriesAccountBoundTurnState(headers, parsed._rawBody)
    || (intent !== "reserve-only" && key && (getThreadAffinity(key, "reserve") || getThreadAffinity(key, "shared") || peekConversationStateIssuer(key)));
  if (bound) return comboAttempt ? undefined : { ...hold, reserveFirstPlacement: false };
  const carriers = collectConversationStateCarriers(parsed._rawBody);
  const reserveFirstPlacement = !carriers.previousResponseId && !carriers.providerConversationId && !carriers.fileIds?.length
    && (intent !== "reserve-only" || !carriers.encryptedReasoning);
  return comboAttempt && !reserveFirstPlacement ? undefined : { ...hold, reserveFirstPlacement };
}

// The combo consumes the exact upstream Response before rebuilding its client-safe error.
const wrappedReserveQuota = new WeakSet<Response>();
export const isWrappedReserveQuota = (response: Response): boolean => wrappedReserveQuota.has(response);

/**
 * One dispatch's view of its pre-output refusal projections (#6969): the last one the initial
 * transient ladder observed, the single exit where the dispatch itself must record it, and the
 * restore that hands the client the original stream.
 */
export class PoolPreOutputRefusals {
  private last: Response | undefined;
  private recordedReserveQuota?: Response;

  recordReserveQuota(config: OcxConfig, authCtx: CodexAuthContext, provider: OcxProviderConfig, response: Response, model: string, status: 402 | 429): void {
    if (this.recordedReserveQuota === response || isNonReplayableResponse(response) || wasPermanentAccountRefusal(response)) return;
    recordCodexPreOutputRefusalOutcome(config, authCtx, provider, response, model, status);
    this.recordedReserveQuota = response;
    if (response.status >= 500 && status === 429) wrappedReserveQuota.add(response);
  }

  /** True when the response handed to delivery is a restored projection already recorded. */
  outcomeRecorded = false;

  readonly observe = (response: Response): Response => {
    if (isCodexWsPreOutputRefusal(response)) this.last = response;
    return response;
  };

  /**
   * One owner per exceptional exit of the initial ladder. A caller abort or a local budget refusal
   * during the backoff leaves the transport-failure path writing no account health, so the refusal
   * already observed is recorded here; any other exception keeps that path as its single writer.
   */
  recordOnLocalExit(
    error: unknown,
    aborted: boolean,
    config: OcxConfig,
    authCtx: CodexAuthContext,
    provider: OcxProviderConfig,
    modelId: string,
  ): void {
    if (!this.last || !(aborted || error instanceof SendBudgetExhaustedError)) return;
    recordCodexPreOutputRefusalOutcome(config, authCtx, provider, this.last, modelId);
  }

  /**
   * Called right after the Pool block on every recovery pass: a projection that survived the ladder
   * and the account move becomes the original event stream before any later reader sees it.
   */
  restore(response: Response): Response {
    this.outcomeRecorded = this.recordedReserveQuota === response || codexWsPreOutputRefusalOutcomeRecorded(response);
    return restoreCodexWsPreOutputRefusal(response);
  }
}


// A recovery that can publish either of two physical attempts binds the proof to the published head.
const publishedMainQuotaDispatches = new WeakMap<Response, MainQuotaDispatch | null>();

/** Bind the quota proof of the attempt whose head `published` carries; none means no proof. */
export function bindPublishedMainQuotaDispatch(published: Response, dispatch: MainQuotaDispatch | undefined): void {
  publishedMainQuotaDispatches.set(published, dispatch ?? null);
}

/** Live proof that this plain-main response used the observed main credential. */
export function liveMainQuotaDispatch(
  authCtx: CodexAuthContext, provider: OcxProviderConfig, published?: Response,
): MainQuotaDispatch | undefined {
  if (authCtx.kind !== "main") return undefined;
  const dispatch = published && publishedMainQuotaDispatches.has(published)
    ? publishedMainQuotaDispatches.get(published) : authCtx.mainQuotaDispatch;
  if (!dispatch) return undefined;
  if (!isCanonicalOpenAiForwardProvider(provider)
    || provider.authMode !== "forward" || provider.adapter !== "openai-responses") return undefined;
  return isMainQuotaDispatchLive(dispatch) ? dispatch : undefined;
}

export function codexWsQuotaObserver(authCtx: CodexAuthContext, provider: OcxProviderConfig, modelId?: string): CodexWsQuotaObserver | undefined {
  if (!isCanonicalOpenAiForwardProvider(provider)) return undefined;
  if (!usesCodexForwardPoolAuth(authCtx, provider)) {
    const captured = liveMainQuotaDispatch(authCtx, provider);
    if (!captured || authCtx.kind !== "main") return undefined;
    const dispatch = authCtx.mainQuotaDispatch = renewMainQuotaDispatchForAttempt(captured);
    return headers => {
      claimMainQuotaDispatchForWs(dispatch);
      if (!isMainQuotaDispatchLive(dispatch)) return;
      applyCapturedCodexQuota(MAIN_CODEX_ACCOUNT_ID, headers, dispatch.configGeneration, dispatch.writer, { modelId });
    };
  }
  const { accountId, writerGeneration } = authCtx;
  const credentialGeneration = authCtx.kind === "pool" ? authCtx.generation : undefined;
  const mainWriter = authCtx.kind === "main-pool" ? authCtx.mainQuotaWriter : undefined;
  return headers => {
    if (credentialGeneration !== undefined && !isCodexAccountGenerationLive(accountId, credentialGeneration)) return;
    applyCapturedCodexQuota(accountId, headers, writerGeneration, mainWriter, { modelId, poolWriter: authCtx.kind === "pool" ? authCtx.poolQuotaWriter : undefined,
      poolResponse: authCtx.kind === "pool", poolReserve: authCtx.kind === "pool" && authCtx.poolReserve === true });
  };
}


export function preAuthUpstreamHostCircuitKey(
  route: Pick<RouteResult, "provider" | "providerName" | "codexAccountMode" | "codexAccountId">,
  config: OcxConfig,
  options: { requireResponsesAdapter?: boolean } = {},
): string | null {
  if (
    normalizeUpstreamHostCircuitThreshold(config.upstreamHostCircuitThreshold) === 0
    || route.codexAccountMode !== "pool"
    || route.codexAccountId !== undefined
    || route.provider.authMode !== "forward"
    || (options.requireResponsesAdapter !== false && route.provider.adapter !== "openai-responses")
  ) return null;
  return upstreamHostHealthKey(route.providerName, safeOriginLabel(route.provider.baseUrl ?? ""));
}


export function upstreamHostCircuitOpenResponse(retryAfterSeconds: number): Response {
  return formatErrorResponse(
    503,
    "upstream_host_circuit_open",
    "Provider host is temporarily unavailable",
    { retryAfter: String(retryAfterSeconds) },
  );
}


export function normalizeCodexUnsupportedModelDetail(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
}


/**
 * The model id an authenticated Codex refusal names, or `undefined` when the body is not that
 * refusal.
 *
 * Extracted rather than string-compared so the caller can learn WHICH model was refused. The
 * route and the wire can legitimately disagree: `applyCodexAccountGatedWireNormalization`
 * rewrites `gpt-daybreak-blue-latest` to `gpt-5.6-sol` before dispatch, so upstream names the
 * model it was actually sent. Building the expected sentence from `route.modelId` alone made
 * that comparison fail for the one model that is still account-gated, which silently disabled
 * both the alternate-account retry and the same-account ladder built for exactly that case.
 *
 * Accept the HTTP `detail` envelope and the `error.message` envelope emitted by the
 * WebSocket refused-create projection. Both must match the whole sentence, whitespace-collapsed
 * and case-folded, with nothing before or after it. Competing envelopes are ambiguous. No prose is
 * inferred and no other 400 shape is admitted, because a 400 is also what a malformed request
 * earns and that must never read as an entitlement fact.
 */
export function codexUnsupportedModelFromDetail(
  status: number,
  bodyText: string,
): string | undefined {
  if (status !== 400) return undefined;
  try {
    const payload = JSON.parse(bodyText) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const record = payload as Record<string, unknown>;
    const hasDetail = Object.hasOwn(record, "detail");
    const hasError = Object.hasOwn(record, "error");
    if (hasDetail === hasError) return undefined;
    let detail: unknown = record.detail;
    if (hasError) {
      const error = record.error;
      if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
      const fields = error as Record<string, unknown>;
      if ([fields.type, fields.code].some(value => value != null && typeof value !== "string")) return undefined;
      detail = fields.message;
    }
    if (typeof detail !== "string") return undefined;
    const matched = /^the '([^']{1,256})' model is not supported when using codex with a chatgpt account\.$/u
      .exec(normalizeCodexUnsupportedModelDetail(detail));
    return matched?.[1];
  } catch {
    return undefined;
  }
}


/**
 * The refused model id when this response is the exact unsupported-model refusal for this
 * request, read from a bounded clone.
 *
 * Same admission rules {@link shouldRetryCodexPoolAccountModel400} always applied, which is now
 * a predicate over this: a truncated or non-display-safe body proves nothing and is refused.
 * Returning the id lets the caller record the denial against the model upstream actually named.
 */
export async function codexPoolAccountModel400Denial(
  response: Response,
  modelId: string,
  signal?: AbortSignal,
  wireModelId?: string,
): Promise<string | undefined> {
  if (response.status !== 400) return undefined;
  // A response that must not be sent again cannot open an alternate-account retry either. The
  // reset helper marks the answer to a spent operator replacement this way, and that turn may
  // already have run on the first send. Same rule as the quota and transient ladders below.
  if (isNonReplayableResponse(response)) return undefined;
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal });
    if (!body.displaySafe || body.truncated) return undefined;
    return isAllowListedCodexAccountModel400(response.status, body.text, modelId, wireModelId)
      ? codexUnsupportedModelFromDetail(response.status, body.text)
      : undefined;
  } catch {
    return undefined;
  }
}


export function isAllowListedCodexAccountModel400(
  status: number,
  bodyText: string,
  modelId: string,
  wireModelId?: string,
): boolean {
  const refused = codexUnsupportedModelFromDetail(status, bodyText);
  if (refused === undefined) return false;
  return [modelId, wireModelId].some(candidate => (
    candidate !== undefined
    && refused === normalizeCodexUnsupportedModelDetail(candidate)
  ));
}


export async function shouldRetryCodexPoolAccountModel400(
  response: Response,
  modelId: string,
  signal?: AbortSignal,
  wireModelId?: string,
): Promise<boolean> {
  return await codexPoolAccountModel400Denial(response, modelId, signal, wireModelId) !== undefined;
}


/** Pre-stream quota/billing rejections that warrant one alternate-account attempt (#584). */
export function codexQuotaFailureMessage(body: string): string | undefined {
  try {
    const payload = JSON.parse(body) as unknown;
    const canonical = upstreamErrorMessageFromPayload(payload);
    if (canonical !== undefined) return canonical;
    if (typeof payload === "string") return payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const record = payload as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    return typeof record.error === "string" ? record.error : undefined;
  } catch {
    // Plain-text gateways remain supported. Valid JSON is inspected only at recognized
    // message fields so echoed request content elsewhere cannot trigger account cooldown.
    return body;
  }
}


export async function shouldRetryCodexPoolAccountQuota(
  response: Response,
  signal?: AbortSignal,
): Promise<boolean> {
  // A post-send WebSocket gateway status must not become a second account's send; the
  // body carries no quota evidence either, but the marker is the contract, not the prose.
  if (isNonReplayableResponse(response) || inspectedPolicyRefusal(response) || await inspectPolicyRefusal(response, signal)) return false;
  if (response.status === 402 || response.status === 429) {
    // The response does not identify the organization or project whose quota was exhausted.
    // Resolve the alternate before deciding whether its known workspace identity proves that an
    // organization-scoped retry would be futile. Until then, preserve the broad #584 behaviour.
    void signal;
    return true;
  }
  if (response.status < 500 || response.status >= 600) return false;
  try {
    // Reject malformed UTF-8 instead of matching quota words around replacement characters.
    const body = inspectedReserveRefusal(response) ?? await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true });
    const message = body.utf8Valid !== false && body.displaySafe && !body.truncated
      ? codexQuotaFailureMessage(body.text)
      : undefined;
    return message !== undefined
      && isRateLimitOrQuotaFailureMessage(message);
  } catch {
    return false;
  }
}


export async function shouldRetryCodexScopedQuotaOnAlternate(
  response: Response,
  firstWorkspaceAccountId: string,
  alternateWorkspaceAccountId: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!firstWorkspaceAccountId || firstWorkspaceAccountId !== alternateWorkspaceAccountId) return true;
  const { codexScopedExhaustionCode } = await import("../../codex/quota-rejection");
  const code = await codexScopedExhaustionCode(response, { signal });
  // Workspace identity binds organization-level limits, but the response supplies no project id.
  return code === undefined || code === "project_spend_limit_exceeded";
}


/**
 * A pre-stream upstream 5xx another Codex account may still be able to serve.
 *
 * `server_is_overloaded` is the shape this exists for. The ChatGPT backend refuses in a few
 * hundred milliseconds, the body carries no quota evidence, and nothing in that exchange is
 * account health — so the pool keeps choosing the same account and every request fails on it
 * while the other accounts sit idle. That is what an operator sees as the pool refusing to move.
 *
 * The status stays exactly as upstream sent it. `classifyCodexUpstreamOutcome` maps 5xx to the
 * transient class, so the account earns an ordinary failure streak and `upstreamFailoverThreshold`
 * decides when it is soft-avoided, rather than a quota cooldown it never earned.
 *
 * Deliberately narrow. {@link isNonReplayableResponse} still refuses: a post-send WebSocket
 * gateway status means the body already reached the origin, so sending it from a second account
 * could duplicate a turn the origin may still be running. A 5xx whose body confirms quota is not
 * routed here either — {@link shouldRetryCodexPoolAccountQuota} classifies that one first and
 * carries the cooldown with it.
 *
 * A WebSocket refusal reaches this predicate only as the opt-in pre-output projection (#6969): the
 * upstream itself ended the turn with a structured 5xx while nothing but empty lifecycle frames had
 * been relayed. It carries no non-replayable marker because nothing could have been observed.
 */
export function shouldRetryCodexPoolAccountTransient(response: Response): boolean {
  return !isNonReplayableResponse(response) && !inspectedPolicyRefusal(response) && isTransientUpstreamStatus(response.status);
}


export interface CodexPoolAccountRetryArgs {
  /** Sanitized caller input, before any selected Pool credential was materialized. */
  callerAuthHeaders: Headers;
  config: OcxConfig;
  /** Actual routed result narrowed to the fields this retry consumes. */
  route: Pick<RouteResult, "providerName" | "modelId" | "provider" | "staticPolicy">;
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: CodexCredentialOwnershipOptions & {
    admission?: DataPlaneAdmission;
    codexAuthPolicy?: CodexAuthPolicyConfig;
    visionDescribeTerminal?: boolean;
    abortSignal?: AbortSignal;
    onCodexAuthContextResolved?: (ctx: CodexAuthContext) => void;
    poolCapacityIntent?: PoolCapacityIntent;
    deferCodexResetDerivedCooldown?: boolean;
    /** Private Claude bridge pool identity; alternate selection completes it like the first pick. */
    claudeBridgePoolSession?: string;
    // Narrowed subset of HandleResponsesOptions: the retry rebuilds the adapter, so it
    // needs the inbound scope or the retry could land on a different wire than the
    // first attempt.
    inboundWire?: InboundWire;
    codexWsRuntimeIdentity?: BunRuntimeGateInput;
    translatorBudget: TranslatorBudget;
    turnAdmissionLease?: AdmissionLease;
    dispatchReceipt: TurnDispatchReceipt;
    resolveCodexModelEntitlements?: typeof resolveCodexModelEntitlements;
    /** The logical request's execution budget: the account move is its fourth send. */
    sendBudget?: TransientSendBudget;
    /** Root workflow this turn belongs to, so the move is charged there as well. */
    workflowRootId?: string;
    /** Compact recovery keeps client metadata even on adapters that do not forward by default. */
    compactionRecoveryKind?: "compaction-v1" | "compaction-v2";
  };
  firstAuthCtx: Extract<CodexAuthContext, { kind: "pool" | "main-pool" }>;
  firstResponse: Response;
  /** The alternate must use the first send's tool layout or its next turn rereads the prompt. */
  bindClaudeToolLoading?: (adapter: ProviderAdapter, provider: OcxProviderConfig) => void;
  outcomeStatus: number;
  /**
   * Forbid resolving a DIFFERENT account for this retry.
   *
   * Set when a stored Pool 401 already spent this logical request's account budget on its own
   * refresh and replay. The same-account gated-model retry above stays available, because it
   * sends to the account that was already paying; only the alternate-account resolution below is
   * out of budget.
   */
  sameAccountOnly?: boolean;
  /** Strict first placement only: membership shrinks after each physical Reserve refusal. */
  reserveWalk?: PoolReserveWalk;
  reserveDeadline?: number;
  upstream: AbortController;
  connectMs: number;
  passthroughEstimate?: number;
  stream: boolean;
  /** Keep a buffered canonical client on HTTP/SSE after moving to another Pool account. */
  httpOnly?: boolean;
  /** Pre-output refusal hold for the alternate's WebSocket send (#6969); the caller restores. */
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold;
  captureReleasedWireFlags?: typeof captureReleasedWireFlags;
  onPhysicalSend?: (request: AdapterRequest, body: BodyInit | null | undefined) => void;
  onResponse?: (
    response: Response,
    authCtx: CodexAuthContext,
    request: Awaited<ReturnType<ReturnType<typeof resolveAdapter>["buildRequest"]>>,
  ) => void;
}


export type CodexPoolAccountRetryResult =
  | {
    kind: "retried";
    wireFlags?: ReturnType<typeof captureReleasedWireFlags>;
    authCtx: CodexAuthContext;
    request: Awaited<ReturnType<ReturnType<typeof resolveAdapter>["buildRequest"]>>;
    upstreamResponse: Response;
    selectedForwardHeaders: Headers;
  }
  | { kind: "no-alternate" }
  | {
    kind: "transport";
    error: unknown;
    authCtx: CodexAuthContext;
  };


/** Keep retry-stage entitlement snapshots inside the native-main selection fence. */
export async function resolveCodexRetryModelEntitlements(
  config: OcxConfig,
  resolver: typeof resolveCodexModelEntitlements,
  turnAdmissionLease?: AdmissionLease,
): Promise<Awaited<ReturnType<typeof resolveCodexModelEntitlements>>> {
  // The initial auth selection has already released its admission before the first
  // response arrives. Re-enter for every refresh so profile switching cannot overlap
  // credential discovery, and omit main entirely when a drain or recovery owns it.
  const selectionAdmission = codexAccountSelectionForTurn(turnAdmissionLease)?.();
  const nativeMainReadsForbidden = isNativeMainTrafficBlocked()
    || selectionAdmission?.mainProfileDraining === true;
  try {
    return await resolver(config, {
      excludeAccountIds: nativeMainReadsForbidden
        ? new Set([MAIN_CODEX_ACCOUNT_ID])
        : undefined,
    });
  } finally {
    selectionAdmission?.release();
  }
}


export const CODEX_ACCOUNT_GATED_CANONICAL_WIRE_MODELS: ReadonlyMap<string, string> = new Map([
  // The authenticated catalog currently advertises Daybreak Blue, while successful responses
  // identify the serving model as gpt-5.6-sol. Sending the selector itself is shard-dependent:
  // live traffic can receive the exact unsupported-model 400 repeatedly from the same entitled
  // account. Keep Daybreak as the admission/catalog identity, but use the stable serving id on
  // the credential-bearing wire after entitlement selection has completed.
  ["gpt-daybreak-blue-latest", "gpt-5.6-sol"],
]);


export function codexAccountGatedCanonicalWireModel(modelId: string): string | undefined {
  const exact = CODEX_ACCOUNT_GATED_CANONICAL_WIRE_MODELS.get(modelId);
  if (exact) return exact;
  for (const [selector, wireModel] of CODEX_ACCOUNT_GATED_CANONICAL_WIRE_MODELS) {
    if (slugsEquivalent(modelId, selector)) return wireModel;
  }
  return undefined;
}


export function applyCodexAccountGatedWireNormalization(parsed: OcxParsedRequest, route: RouteResult, logCtx?: RequestLogContext): void {
  if (!isCanonicalOpenAiForwardProvider(route.provider)) return;
  const wireModel = codexAccountGatedCanonicalWireModel(route.modelId);
  if (!wireModel) return;

  if (logCtx) {
    logCtx.preserveResolvedModelFromRoute = true;
    delete logCtx.resolvedModel;
    logCtx.wireModel = wireModel;
  }
  parsed.modelId = wireModel;
  if (!parsed._rawBody || typeof parsed._rawBody !== "object") return;
  const raw = parsed._rawBody as Record<string, unknown>;
  raw.model = wireModel;
  // Daybreak's authenticated catalog does not advertise retention support, and the upstream
  // rejects this optional Codex hint before model execution. Removing it preserves request
  // semantics while avoiding an otherwise terminal pre-stream 400.
  delete raw.prompt_cache_retention;
}


/**
 * Workspace-denial evidence for a 403, read from the upstream body.
 *
 * #1789: a valid K12 credential gets 403 `codex_workspace_access_denied` on a routed prompt.
 * Without this the account is quarantined for reauthentication, which cannot fix a workspace
 * grant and loops forever. Fails closed: an unreadable body keeps the historical handling.
 */
export async function codexDenialOutcomeMeta(response: Response): Promise<{ denial?: "workspace" | "entitlement" }> {
  if (response.status !== 403) return {};
  const { classifyCodexPreStreamRejection } = await import("../../codex/quota-rejection");
  const rejection = await classifyCodexPreStreamRejection(response);
  return rejection.denial ? { denial: rejection.denial } : {};
}


export function codexQuotaOutcomeMeta(response: Response, headers = response.headers): {
  retryAfter: string | null;
  resetAt: string[];
} {
  return {
    retryAfter: headers.get("retry-after"),
    resetAt: [
      headers.get("x-codex-primary-reset-at"),
      headers.get("x-codex-secondary-reset-at"),
      headers.get("x-codex-tertiary-reset-at"),
    ].filter((value): value is string => !!value),
  };
}


/**
 * A reset timestamp describes a quota window, not an explicit instruction to
 * stop using the whole account. A combo may therefore try a later model in the
 * same request, while Retry-After and headerless quota failures remain blocking.
 */
export function shouldDeferCodexResetDerivedCooldown(response: Response, enabled?: boolean): boolean {
  return enabled === true
    && (response.status === 429 || response.status === 402)
    && computeQuotaCooldown(codexQuotaOutcomeMeta(response)).source === "reset-derived";
}


/**
 * One bounded alternate-account retry for Codex pool auth. Used for allow-listed
 * model-400 and for pre-stream 429/402 quota failures (#584).
 */
export async function retryCodexPoolOnAlternateAccount(
  args: CodexPoolAccountRetryArgs,
): Promise<CodexPoolAccountRetryResult> {
  if (args.options.poolCapacityIntent === "owner-only" || (args.options.poolCapacityIntent === "reserve-only" && !args.reserveWalk)) return { kind: "no-alternate" };
  if (args.reserveDeadline === undefined) return dispatchCodexAccountRetry(args, args.upstream.signal);
  const remainingMs = args.reserveDeadline - Date.now();
  if (remainingMs <= 0) return { kind: "no-alternate" };
  const deadline = clearableDeadline(remainingMs, args.upstream.signal);
  try {
    do {
      try { return await dispatchCodexAccountRetry(args, deadline.signal); }
      catch (error) {
        if (!(error instanceof StaleReserveSeat) || !args.reserveWalk?.remaining.delete(error.accountId)) throw error;
      }
    } while (args.reserveWalk?.remaining.size && !deadline.signal.aborted && Date.now() < args.reserveDeadline);
    notePendingUpstreamResponseHeaders(args.logCtx, args.firstResponse.headers);
    return { kind: "no-alternate" };
  } finally { deadline.clear(); }
}

async function dispatchCodexAccountRetry(args: CodexPoolAccountRetryArgs, signal: AbortSignal): Promise<CodexPoolAccountRetryResult> {
  const {
    callerAuthHeaders, config, route, parsed, logCtx, options, firstAuthCtx, firstResponse,
    outcomeStatus, connectMs, passthroughEstimate, stream, httpOnly,
  } = args;
  const inboundWire = options.inboundWire ?? "responses";
  const entitlementResolver = options.resolveCodexModelEntitlements ?? resolveCodexModelEntitlements;
  let retryAuthCtx: CodexAuthContext | undefined;
  // A transient 5xx must record even when this request cannot move: the ordinary terminal
  // recorder only fires for an OK event-stream body, so a pre-stream refusal would otherwise
  // leave the account looking healthy no matter how many times it refused, and the pool would
  // keep handing it the next request.
  const recordUnmovedTransientOutcome = (): void => {
    if (!isTransientUpstreamStatus(outcomeStatus)) return;
    // #6969: one write per projection. After recordFirstOutcome, a late window or permit denial
    // must not record the same refusal again, and a recorded projection tells delivery to skip it.
    if (codexWsPreOutputRefusalOutcomeRecorded(firstResponse)) return;
    noteCodexWsPreOutputRefusalOutcome(firstResponse);
    recordCodexUpstreamOutcome(config, firstAuthCtx.accountId, outcomeStatus, {
      ...codexFailureWindowOutcomeMeta(firstAuthCtx),
      threadId: firstAuthCtx.affinityKey,
      fixedAccount: firstAuthCtx.fixedAccount,
      modelId: route.modelId,
      probeLeaseId: codexProbeLeaseId(firstAuthCtx),
      probeQuotaScope: codexProbeQuotaScope(firstAuthCtx),
      transientProbe: codexTransientProbeGrant(firstAuthCtx),
      writerGeneration: firstAuthCtx.writerGeneration,
    });
  };
  // A body-confirmed quota response may arrive under HTTP 5xx. A path that returns the
  // first response without a move must still record the NORMALIZED outcome: the ordinary
  // terminal recorder sees only that wire status and would misclassify it as transient,
  // leaving the exhausted account immediately selectable next turn.
  const recordWrappedQuotaOutcome = (): void => {
    if (args.reserveWalk || outcomeStatus === firstResponse.status || (outcomeStatus !== 429 && outcomeStatus !== 402)) return;
    recordCodexUpstreamOutcome(config, firstAuthCtx.accountId, outcomeStatus, {
      ...codexQuotaOutcomeMeta(firstResponse),
      ...codexFailureWindowOutcomeMeta(firstAuthCtx),
      threadId: firstAuthCtx.affinityKey,
      modelId: route.modelId,
      probeLeaseId: codexProbeLeaseId(firstAuthCtx),
      probeQuotaScope: codexProbeQuotaScope(firstAuthCtx),
      transientProbe: codexTransientProbeGrant(firstAuthCtx),
      writerGeneration: firstAuthCtx.writerGeneration,
    });
  };
  if (outcomeStatus === 400 && ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(route.modelId)) {
    invalidateCodexModelEntitlementsForAccount(firstAuthCtx.accountId);
    let refreshed;
    try {
      refreshed = await resolveCodexRetryModelEntitlements(
        config,
        entitlementResolver,
        options.turnAdmissionLease,
      );
    } catch (error) {
      notePendingUpstreamResponseHeaders(logCtx, undefined);
      await firstResponse.body?.cancel().catch(() => undefined);
      releaseCodexAuthContextProbeLease(firstAuthCtx);
      throw error;
    }
    if (entitledCodexAccountIdsForModel(refreshed, route.modelId)?.has(firstAuthCtx.accountId)) {
      // The authenticated roster still grants this exact model. Retry on the same account:
      // upstream shards can briefly disagree during a gated-model rollout, but a pre-stream 400
      // proves no output was committed and keeps this replay bounded.
      retryAuthCtx = firstAuthCtx;
    }
  }
  // A seat pin, turn-state handle, or uploaded file cannot move. Preserve the original refusal
  // without reserving a send; the same-account entitlement replay above remains valid.
  if (!retryAuthCtx && (firstAuthCtx.fixedAccount || args.sameAccountOnly === true
    || carriesAccountBoundTurnState(callerAuthHeaders, parsed._rawBody) || conversationCarriesUploadedFiles(parsed._rawBody))) {
    recordUnmovedTransientOutcome();
    return { kind: "no-alternate" };
  }
  // An account move is the guarded profile's fourth send and draws the single shared
  // final-recovery reserve. Nothing bounded it per request before: `excludeAccountId` excludes
  // only the account that just failed, and the caller's recovery loop can return here after the
  // alternate fails too, so one request could walk the pool an account at a time. The permit is
  // consumed immediately before the physical send, so a resolution that finds no alternate
  // costs nothing.
  const executionBudget = isRequestExecutionBudget(args.options.sendBudget)
    ? args.options.sendBudget
    : undefined;
  let accountMovePermit: SingleUseDispatchPermit | undefined;
  if (!retryAuthCtx && executionBudget) {
    const decision = executionBudget.reserveDispatch({
      sendClass: "account-failover",
      targetKey: `${route.providerName}|${route.modelId}|alternate-account${args.reserveWalk ? `:${args.reserveWalk.remaining.size}` : ""}`,
    });
    if (!decision.allowed) {
      recordUnmovedTransientOutcome();
      return { kind: "no-alternate" };
    }
    accountMovePermit = decision.permit;
  }
  try {
    retryAuthCtx ??= await resolveCodexAuthContext(
        // Alternate selection keeps the initial Claude bridge pool identity; the retry's upstream
        // headers are still built from uncompleted callerAuthHeaders below.
        applyClaudeBridgePoolSession(callerAuthHeaders, { codexAccountMode: "pool" }, options),
        config,
        "pool",
        {
          excludeAccountId: firstAuthCtx.accountId,
          // Outside a strict placement walk the ordinary single move still requires verified Reserve.
          verifiedPoolReserveOnly: !args.reserveWalk && firstAuthCtx.kind === "pool" && firstAuthCtx.poolReserve === true,
          bindAlternateOnCompletion: outcomeStatus === 429 || outcomeStatus === 402,
          remainingReserveSeats: args.reserveWalk?.remaining,
          poolCapacityIntent: options.poolCapacityIntent,
          signal,
          admission: options.admission,
          codexAuthPolicy: options.codexAuthPolicy,
          modelId: route.modelId,
          requestScopedMainCredential: codexRouteCredentialOwnership(callerAuthHeaders, config, {
            provider: route.provider, codexAccountMode: "pool",
          }, options).requestScopedMainCredential,
          beginCodexAccountSelection: codexAccountSelectionForTurn(options.turnAdmissionLease),
          resolveCodexModelEntitlements: entitlementResolver,
        },
      );
  } catch (error) {
    const unexpectedRetryError =
      !(error instanceof CodexPoolAuthenticationError)
      && !(error instanceof CodexAuthContextError)
      && !(error instanceof CodexAccountCooldownError)
      && !(error instanceof CodexMainProfileDrainingError);
    if (unexpectedRetryError && !(args.reserveDeadline !== undefined && signal.aborted && !args.upstream.signal.aborted)) {
      notePendingUpstreamResponseHeaders(logCtx, undefined);
      // The reservation is the charge now, so an abandoned move has to hand its send back.
      accountMovePermit?.release();
      await firstResponse.body?.cancel().catch(() => undefined);
      releaseCodexAuthContextProbeLease(firstAuthCtx);
      throw error;
    }
  }
  // A validated request-owned main bearer is a real alternate when the failed credential was a
  // stored Pool account. It has no Pool account id to promote or cool, but it can own this one
  // bounded replay. The resolver already refuses it when main itself is the excluded credential.
  if (
    retryAuthCtx?.kind !== "pool"
    && retryAuthCtx?.kind !== "main-pool"
    && retryAuthCtx?.kind !== "main"
  ) {
    recordWrappedQuotaOutcome();
    // No usable alternate was resolved, so the reserved move never becomes a send.
    accountMovePermit?.release();
    recordUnmovedTransientOutcome();
    return { kind: "no-alternate" };
  }

  if (
    (outcomeStatus === 429 || outcomeStatus === 402)
    && !await shouldRetryCodexScopedQuotaOnAlternate(
      firstResponse,
      firstAuthCtx.chatgptAccountId,
      retryAuthCtx.kind === "pool" || retryAuthCtx.kind === "main-pool"
        ? retryAuthCtx.chatgptAccountId
        // A request-owned `main` alternate has no stored account id; its workspace
        // identity is what the caller's own credential materializes upstream.
        : callerCodexWorkspaceAccountId(callerAuthHeaders),
      signal,
    )
  ) {
    // Suppressing the move is not suppressing the evidence: a same-workspace refusal
    // still records its normalized quota outcome on the account that produced it.
    recordWrappedQuotaOutcome();
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    return { kind: "no-alternate" };
  }

  // The scope classification above reads the rejection body asynchronously, so the
  // request may have been cancelled while it ran. Re-check before the send below
  // mutates routing state or spends the alternate on a caller that is gone.
  if (options.abortSignal?.aborted || signal.aborted) {
    recordWrappedQuotaOutcome();
    recordUnmovedTransientOutcome();
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    return { kind: "no-alternate" };
  }

  const quotaMeta = { ...codexQuotaOutcomeMeta(firstResponse), ...(await codexDenialOutcomeMeta(firstResponse)) };
  if (outcomeStatus === 429 || outcomeStatus === 402) {
    const { applyAccountQuotaFromUpstreamHeaders } = await import("../../codex/auth-api");
    applyAccountQuotaFromUpstreamHeaders(
      firstAuthCtx.accountId,
      firstResponse.headers,
      firstAuthCtx.writerGeneration,
      firstAuthCtx.kind === "main-pool" ? firstAuthCtx.mainQuotaWriter : undefined,
      { modelId: route.modelId, poolWriter: firstAuthCtx.kind === "pool" ? firstAuthCtx.poolQuotaWriter : undefined,
        poolResponse: firstAuthCtx.kind === "pool", poolReserve: firstAuthCtx.kind === "pool" && firstAuthCtx.poolReserve === true },
    );
  }
  const deferFirstOutcome = shouldDeferCodexResetDerivedCooldown(
    firstResponse,
    options.deferCodexResetDerivedCooldown && !(firstAuthCtx.kind === "pool" && firstAuthCtx.poolReserve),
  );
  const recordFirstOutcome = (): void => {
    if (wasPermanentAccountRefusal(firstResponse)) {
      noteCodexWsPreOutputRefusalOutcome(firstResponse);
      return;
    }
    const confirmCapacity = recordCodexUpstreamOutcome(config, firstAuthCtx.accountId, outcomeStatus, {
      ...quotaMeta,
      ...codexFailureWindowOutcomeMeta(firstAuthCtx),
      threadId: firstAuthCtx.affinityKey,
      modelId: route.modelId,
      probeLeaseId: codexProbeLeaseId(firstAuthCtx),
      probeQuotaScope: codexProbeQuotaScope(firstAuthCtx),
      transientProbe: codexTransientProbeGrant(firstAuthCtx),
      writerGeneration: firstAuthCtx.writerGeneration,
      // Retry already advanced the RR ring via excludeAccountId — reuse for promotion.
      ...(retryAuthCtx.accountId ? { promoteAccountId: retryAuthCtx.accountId } : {}),
    });
    if (codexWsPreludeVerdict(firstResponse) === "confirmed-capacity") confirmCapacity?.();
    noteCodexWsPreOutputRefusalOutcome(firstResponse);
  };
  // Only a combo reset-derived outcome is deferred. Retry-After, defaults, and
  // ordinary requests must block the first account before the alternate send.
  if (!deferFirstOutcome && !args.reserveWalk) recordFirstOutcome();
  let retryHeaders: Headers;
  let retryProvider: ReturnType<typeof applyCodexAuthContextToProvider>;
  try {
    retryHeaders = headersForCodexAuthContext(callerAuthHeaders, retryAuthCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission);
    retryProvider = applyCodexAuthContextToProvider(stripCodexRuntimeProviderFields(route.provider), retryAuthCtx, "pool");
    // The alternate send is a second physical send of the same turn. Its credential-listed
    // headers were rebuilt from the caller's sanitized set, so restore the provider's permitted
    // client metadata the same way the first send did; the copier never overwrites a header the
    // rebuild or the provider already selected.
    restoreResponsesClientMetadata(retryHeaders, callerAuthHeaders, retryProvider, options);
  } catch (error) {
    if (!(error instanceof CodexPoolAccountCreditsOffError) && !(error instanceof CodexInstallationIdUnavailableError)) throw error;
    // Body/entitlement reads above can outlive credit consent. No alternate will send:
    // release its reservation and probes, then let the owner map the policy refusal.
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(firstAuthCtx);
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    await firstResponse.body?.cancel().catch(() => undefined);
    return { kind: "transport", error, authCtx: retryAuthCtx };
  }
  const wireProvider = resolveWireProtocolOverride(route.providerName, route.modelId, retryProvider, inboundWire, route.staticPolicy);
  const retryAdapter = resolveAdapter(wireProvider, config.cacheRetention, route.providerName, config.runtimeRole);
  args.bindClaudeToolLoading?.(retryAdapter, wireProvider);
  bindSharedCodexWireIdentity(retryAdapter, wireProvider, callerAuthHeaders, options.admission, retryAuthCtx.kind, options.claudeCodexWire);
  bindRouteReasoningReplayScope({
    parsed,
    providerName: route.providerName,
    provider: retryProvider,
    adapterName: retryAdapter.name,
    codexAuthContext: retryAuthCtx,
    forwardHeaders: retryHeaders,
  });
  {
    const binding = conversationStateBindingFromAuth(
      retryAuthCtx,
      firstAuthCtx.affinityKey ?? firstAuthCtx.conversationStateKey,
    );
    if (binding) {
      applyAccountChangeConversationStateScrub({
        body: parsed._rawBody,
        headers: retryHeaders,
        parsed,
        preserveReasoningEncryptedContent: isCanonicalOpenAiForwardProvider(retryProvider)
          && parsed._nativeReasoningRetention?.accountSwitch === true,
        bindingKey: binding.bindingKey,
        servingAccountId: binding.accountId,
        priorAccountId: conversationStateAccountId(firstAuthCtx),
        logCtx,
      });
    }
  }
  let request;
  try {
    request = await retryAdapter.buildRequest(parsed, {
      headers: retryHeaders,
      providerName: route.providerName, attribution: options.admission?.attribution,
      translatorBudget: options.translatorBudget,
    });
  } catch (error) {
    notePendingUpstreamResponseHeaders(logCtx, undefined);
    if (!(error instanceof CodexInstallationIdUnavailableError)) throw error;
    accountMovePermit?.release();
    releaseCodexAuthContextProbeLease(firstAuthCtx);
    releaseCodexAuthContextProbeLease(retryAuthCtx);
    await firstResponse.body?.cancel().catch(() => undefined);
    return { kind: "transport", error, authCtx: retryAuthCtx };
  }
  recordAdapterTier(logCtx, request);

  const retrySameConfirmedAccount = outcomeStatus === 400
    && ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(route.modelId)
    && retryAuthCtx.accountId === firstAuthCtx.accountId;
  // Live Daybreak traffic has produced long runs of unsupported-model 400s from different
  // upstream shards even while the authenticated roster continues to grant the model. Permit
  // seven additional same-account sends (eight total including the original), re-checking the
  // exact allow-listed body and fresh entitlement before every later send. Alternate-account and
  // quota recovery retain their historical one-send bound.
  //
  // The ladder replays to the SAME account, so it must reserve under the same target key the
  // other legs use. Folding the account id in made every rung read as a target change, which
  // spent the one cross-account slot a real move needs on a same-account replay.
  const ladderTargetKey = `${route.providerName}|${route.modelId}`;
  // The ladder keeps its OWN bound rather than drawing on what the request has left. Clamping it
  // to the shared total looked right and broke a working, pinned path: #2097 fixes this recovery
  // at eight same-account dispatches (tests/server/server-auth.test.ts), and a request that has
  // already spent sends would silently stop short of it. Reconciling an eight-send same-account
  // ladder with a four-send request total is a policy decision, not a clamp to add in passing.
  // Every physical rung still needs the workflow's allowance, including the first same-account
  // retry and a rung admitted by that historical request-local exception.
  const maxRetrySends = retrySameConfirmedAccount ? 7 : 1;
  const sameAccountRecovery = retrySameConfirmedAccount && executionBudget
    ? createBoundedSameTargetRecovery(executionBudget, ladderTargetKey, maxRetrySends) : undefined;
  const workflowObserved = sameAccountRecovery?.workflowCountObserved
    ?? (executionBudget && hasWorkflowSendObserver(executionBudget));
  const claimRetrySend = (permit?: SingleUseDispatchPermit): boolean => {
    const workflowPolicy = currentWorkflowBudgetPolicy();
    // Legacy permits cannot refund after use(). Check the root first, then use the permit
    // and reserve the root in this same synchronous turn. A failed permit claims no root
    // slot, and a root refusal can still release the unused request reservation.
    if (!workflowObserved && workflowSendCeilingReached(options.workflowRootId, workflowPolicy)) {
      permit?.release();
      return false;
    }
    if (permit && !permit.use()) {
      permit.release();
      return false;
    }
    // Observed sends always own a spend-backed permit, including the bounded same-account
    // exception. Its use() already claimed the root; a root claim alone is no spend grant.
    if (workflowObserved) return permit !== undefined;
    return reserveWorkflowSend(options.workflowRootId, workflowPolicy);
  };
  let retrySendCount = 0;
  // The gated-model 400 has no roster kind; it stays unattributed as before.
  const moveRecovery: AttemptRecoveryKind | undefined = outcomeStatus === 429 ? "oauth-account-429"
    : outcomeStatus === 402 ? "oauth-account-402"
    : isTransientUpstreamStatus(outcomeStatus) ? "transient-5xx" : undefined;
  let upstreamResponse = firstResponse;
  let wireFlags: ReturnType<typeof captureReleasedWireFlags>;
  try {
    while (true) {
      // A same-account rung uses its bounded recovery owner. Only an account move takes the
      // ordinary final-recovery reserve and the pool-wide recovery window.
      const movingAccount = accountMovePermit !== undefined;
      const rung = sameAccountRecovery?.reserve();
      if (rung && !rung.allowed) {
        if (retrySendCount > 0) break;
        releaseCodexAuthContextProbeLease(retryAuthCtx);
        return { kind: "no-alternate" };
      }
      const permit = accountMovePermit ?? (rung?.allowed ? rung.permit : undefined);
      accountMovePermit = undefined;
      try {
        const send = async (physicalPermit: SingleUseDispatchPermit | undefined, transient = false, onAdmitted?: () => void): Promise<Response | undefined> => {
          const dispatch = async (): Promise<Response | undefined> => {
            // Spend admission must see the credential the retry will use. Restore the original
            // label if admission refuses, while leaving that original response readable.
            const priorAccountLabel = logCtx.accountLogLabel;
            logCtx.accountLogLabel = codexAuthContextLogLabel(retryAuthCtx, config);
            let admitted = false;
            const admit = (): boolean => {
              if (signal.aborted || (args.reserveDeadline !== undefined && Date.now() >= args.reserveDeadline)
                // A strict Reserve walk is already bounded per seat (probe lease, 5m lastProbeAt,
                // request send budget, reserve deadline); the pool-wide recovery window is for failover.
                || !(movingAccount && !transient && !args.reserveWalk
                  ? sharedPoolBackpressure().tryPermitRetryDispatch(Date.now(), () => claimRetrySend(physicalPermit))
                  : claimRetrySend(physicalPermit))) return false;
              admitted = true;
              onAdmitted?.();
              if (args.reserveWalk) {
                if (transient) args.reserveWalk.transientRetries++;
                else args.reserveWalk.movesSent++;
              }
              if (!transient && retrySendCount === 0) {
                options.onCodexAuthContextResolved?.(retryAuthCtx);
                route.provider = retryProvider;
                logCtx.provider = formatCodexProviderForLog(route.providerName, retryAuthCtx.accountId, config);
                if (retryAuthCtx.accountId !== firstAuthCtx.accountId && isTransientUpstreamStatus(outcomeStatus)) {
                  noteAffinityMove(logCtx, "detour", "transient");
                }
              }
              if (!transient && logCtx.activeAttempt && logCtx.activeAttempt.status < 100) logCtx.activeAttempt.status = firstResponse.status;
              return true;
            };
            const withheld = new Error("Reserve seat dispatch was not admitted");
            try {
              if (!args.reserveWalk) {
                if (!admit()) return undefined;
                await upstreamResponse.body?.cancel().catch(() => undefined);
              }
              const response = await fetchWithHeaderTimeout(
                request.url,
                withPreParsedCodexBody({ method: request.method, headers: request.headers, body: request.body },
                  request.body, request.wireBodyObject, request.wireBodyLayout),
                signal,
                connectMs,
                stream,
                providerFetch(retryProvider, options.codexWsRuntimeIdentity, {
                  dispatchReceipt: requireDispatchReceipt(options), prefixContext: logCtx, httpOnly,
                  providerName: route.providerName,
                  modelId: route.modelId,
                  onResponseHeaders: headers => notePendingUpstreamResponseHeaders(logCtx, headers),
                  onPhysicalDispatch: body => {
                    if (args.reserveWalk) {
                      if (retryAuthCtx.kind !== "pool" || !retryAuthCtx.poolReserve || !permitsPoolWireModel(options.poolCapacityIntent, request.outboundModelId)) throw withheld;
                      if (!liveReserveMoveSeat(config, args.reserveWalk.remaining, retryAuthCtx.accountId)) {
                        if (!transient) throw new StaleReserveSeat(retryAuthCtx.accountId);
                        throw withheld;
                      }
                      if (!admit()) throw withheld;
                      if (!transient) void upstreamResponse.body?.cancel().catch(() => undefined);
                    }
                    args.onPhysicalSend?.(request, body);
                    noteProviderAttemptSend(logCtx, route.providerName, route.provider, passthroughEstimate, transient ? "transient-5xx" : moveRecovery,
                      { adapter: retryAdapter.name, wireModel: request.outboundModelId });
                    recordAdapterReasoning(logCtx, request);
                  },
                  preOutputRefusalHold: args.preOutputRefusalHold,
                  accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: retryAuthCtx }, headers),
                  onCodexWsQuota: codexWsQuotaObserver(retryAuthCtx, retryProvider, route.modelId),
                  beforeDispatch: isCanonicalOpenAiForwardProvider(retryProvider)
                    ? createCodexAuthDispatchGuard(retryAuthCtx, options.codexAuthPolicy ?? config, route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined,
                }),
                // Credential-bearing forward send: never follow a redirect into a
                // dead-host rejection after the credential was seen (#914).
                retryProvider.authMode === "forward",
              );
              if (admitted) return response;
              void response.body?.cancel().catch(() => undefined);
              return undefined;
            } catch (error) {
              if (error === withheld || (!admitted && signal.aborted && !args.upstream.signal.aborted)) return undefined;
              if (args.reserveWalk && !admitted && retryAuthCtx.kind === "pool"
                && (error instanceof CodexAccountCooldownError || error instanceof CodexPoolAuthenticationError)) {
                if (transient) return undefined;
                throw new StaleReserveSeat(retryAuthCtx.accountId);
              }
              throw error;
            } finally {
              if (!admitted) logCtx.accountLogLabel = priorAccountLabel;
            }
          };
          return physicalPermit?.execute ? physicalPermit.execute(dispatch) : dispatch();
        };
        const response = args.reserveWalk && executionBudget && permit
          ? await sendReserveSeat(args.reserveWalk, executionBudget, permit, signal, send, args.upstream.signal) : await send(permit);
        if (!response) {
          if (retrySendCount > 0) {
            notePendingUpstreamResponseHeaders(logCtx, upstreamResponse.headers);
            break;
          }
          releaseCodexAuthContextProbeLease(retryAuthCtx);
          recordUnmovedTransientOutcome();
          notePendingUpstreamResponseHeaders(logCtx, firstResponse.headers);
          return { kind: "no-alternate" };
        }
        upstreamResponse = response;
      } catch (error) {
        if (error instanceof StaleReserveSeat) { releaseCodexAuthContextProbeLease(retryAuthCtx); throw error; }
        // Only the forward send is a transport boundary. Entitlement resolver throws below are
        // deliberately outside this catch so programming errors retain their original path.
        notePendingUpstreamResponseHeaders(logCtx, undefined);
        return { kind: "transport", error, authCtx: retryAuthCtx };
      } finally {
        permit?.release();
      }
      retrySendCount += 1;
      args.onResponse?.(upstreamResponse, retryAuthCtx, request);
      // The alternate account can refuse the same model, and that refusal is evidence about the
      // account that produced it. Read BEFORE the ladder's own break, so the ordinary
      // single-retry path -- every flagship model, which is the #4906 case -- records it too
      // rather than only the gated ladder below. Without this the pool learns nothing from a
      // refusal and the next request repeats the same selection.
      const retryModelDenial = await codexPoolAccountModel400Denial(
        upstreamResponse,
        route.modelId,
        options.abortSignal,
        parsed.modelId,
      );
      if (retryModelDenial !== undefined) {
        recordCodexModelDenialEvidence(
          retryAuthCtx.accountId,
          retryModelDenial,
          retryAuthCtx.kind === "pool" ? retryAuthCtx.generation : undefined,
        );
      }
      if (!retrySameConfirmedAccount || retrySendCount >= maxRetrySends) break;
      // Caller-owned main is an alternate-account replay and can never enter the bounded
      // same-stored-account 400 loop above. Keep that invariant explicit for the account-id reads.
      if (retryAuthCtx.kind === "main") break;
      if (retryModelDenial === undefined) break;
      invalidateCodexModelEntitlementsForAccount(retryAuthCtx.accountId);
      let refreshed: Awaited<ReturnType<typeof resolveCodexModelEntitlements>>;
      try {
        refreshed = await resolveCodexRetryModelEntitlements(
          config,
          entitlementResolver,
          options.turnAdmissionLease,
        );
      } catch (error) {
        notePendingUpstreamResponseHeaders(logCtx, undefined);
        await upstreamResponse.body?.cancel().catch(() => undefined);
        await firstResponse.body?.cancel().catch(() => undefined);
        releaseCodexAuthContextProbeLease(firstAuthCtx);
        releaseCodexAuthContextProbeLease(retryAuthCtx);
        throw error;
      }
      if (!entitledCodexAccountIdsForModel(refreshed, route.modelId)?.has(retryAuthCtx.accountId)) break;
    }
    if (upstreamResponse.ok || isCodexWsPreOutputRefusal(upstreamResponse)) {
      wireFlags = args.captureReleasedWireFlags?.(request);
    }
  } finally {
    request.releaseBodyObservation?.();
  }
  // A real HTTP response proves the host was reached (#914).
  const retryHostKey = upstreamHostHealthKey(route.providerName, safeOriginLabel(request.url));
  if (normalizeUpstreamHostCircuitThreshold(config.upstreamHostCircuitThreshold) > 0) {
    resetUpstreamHostHealth(retryHostKey, null);
  } else {
    resetUpstreamHostHealth(retryHostKey);
  }
  if (deferFirstOutcome && upstreamResponse.ok) {
    // Deferral keeps the first account eligible for a later combo model while an
    // alternate attempt is still fallible. Commit its quota outcome only once the
    // alternate account returns a successful HTTP response; otherwise the combo may
    // still need the first account for its next target.
    recordFirstOutcome();
  }
  if (upstreamResponse.ok && firstAuthCtx.accountId && retryAuthCtx.accountId
    && retryAuthCtx.accountId !== firstAuthCtx.accountId && isTransientUpstreamStatus(outcomeStatus)) {
    noteThreadTransientDetour(
      firstAuthCtx.affinityKey,
      firstAuthCtx.accountId,
      retryAuthCtx.accountId,
      codexQuotaScopeForModel(route.modelId),
      route.modelId,
    );
  }
  return {
    kind: "retried",
    wireFlags,
    authCtx: retryAuthCtx,
    request,
    upstreamResponse,
    selectedForwardHeaders: retryHeaders,
  };
}




export function codexForwardTerminalOutcomeRecorder(
  config: OcxConfig,
  authCtx: CodexAuthContext,
  provider: OcxProviderConfig,
  modelId?: string,
  logCtx?: RequestLogContext,
  response?: Response,
): ((status: ResponsesTerminalStatus, httpStatusOverride?: number, reserveServed?: boolean, capacityStatus?: 402 | 429) => void) | undefined {
  if (!usesCodexForwardPoolAuth(authCtx, provider)) {
    if (!isKeyedRequestOwnedMain(authCtx) || !isCanonicalOpenAiForwardProvider(provider)) return undefined;
    return (status, httpStatusOverride) => {
      const quota = [httpStatusOverride, logCtx?.terminalHttpStatus].find(value => value === 429 || value === 402);
      const outcome = status === "completed" || (status === "incomplete" && quota === undefined) ? 200 : (quota ?? httpStatusOverride ?? logCtx?.terminalHttpStatus ?? 502);
      releaseRequestOwnedMainOnOutcome(authCtx, outcome, modelId);
    };
  }
  const windowMeta = codexFailureWindowOutcomeMeta(authCtx);
  return (status, httpStatusOverride, reserveServed, capacityStatus) => {
    const wsEvidence = response && readCodexWsResponseEvidence(response);
    if (status === "failed" && (wsEvidence?.hardStopStatus === 401 || wsEvidence?.hardStopStatus === 403) && !wsEvidence.authRejection) {
      releaseCodexAuthContextProbeLease(authCtx);
      return;
    }
    const terminalQuota = status === "failed" ? wsEvidence?.terminalQuota : undefined;
    // The normalized SSE tail cannot establish or overrule what the WebSocket actually proved.
    if (wsEvidence?.ambiguousTerminal) capacityStatus = undefined;
    else if (terminalQuota) capacityStatus = terminalQuota.confirmedCapacity && response && !isNonReplayableResponse(response)
      ? terminalQuota.status : undefined;
    const quotaStatus = [httpStatusOverride, logCtx?.terminalHttpStatus]
      .find(value => value === 429 || value === 402)
      ?? terminalQuota?.status
      ?? (status !== "completed" && (httpStatusOverride ?? logCtx?.terminalHttpStatus ?? 502) === 502 ? capacityStatus : undefined)
      ?? (status === "failed" && windowMeta.poolReserve && logCtx?.causeHint === "rate-limit" ? 429 : undefined);
    if (status === "incomplete" && quotaStatus === undefined) {
      // Normal limit/content-filter/stall terminal — the account served the
      // request. Don't penalize account health; record success to clear any
      // prior soft-avoid so a healthy account isn't stuck avoided.
      recordCodexUpstreamOutcome(config, authCtx.accountId, 200, {
        ...windowMeta,
        threadId: authCtx.affinityKey,
        fixedAccount: authCtx.fixedAccount,
        modelId,
        probeLeaseId: codexProbeLeaseId(authCtx),
        probeQuotaScope: codexProbeQuotaScope(authCtx),
        transientProbe: codexTransientProbeGrant(authCtx),
        writerGeneration: authCtx.writerGeneration,
      });
      return;
    }
    // status === "completed" or "failed": use the semantic HTTP status derived
    // from the terminal SSE error payload (httpStatusFromTerminalError in
    // request-log inspection) instead of collapsing every non-completed terminal
    // to 502. A 400 invalid_request_error must not soft-avoid the account or
    // rebind threads — only genuine transport/5xx failures should trigger
    // transient health recording.
    // httpStatusOverride: the combo WS path inspects SSE payloads into the parent
    // logCtx, but this recorder closes over the child logCtx. The caller passes
    // the parent's terminalHttpStatus so the semantic status is not lost.
    const outcome = status === "completed"
      ? 200
      : (quotaStatus ?? httpStatusOverride ?? logCtx?.terminalHttpStatus ?? 502);
    const confirmCapacity = recordCodexUpstreamOutcome(config, authCtx.accountId, outcome, {
      ...windowMeta,
      denial: wsEvidence?.authRejection === "credential" ? undefined : wsEvidence?.authRejection,
      ...(quotaStatus !== undefined && response ? codexQuotaOutcomeMeta(response, terminalQuota?.headers) : {}),
      reserveServed,
      threadId: authCtx.affinityKey,
      fixedAccount: authCtx.fixedAccount,
      modelId,
      probeLeaseId: codexProbeLeaseId(authCtx),
      probeQuotaScope: codexProbeQuotaScope(authCtx),
      transientProbe: codexTransientProbeGrant(authCtx),
      writerGeneration: authCtx.writerGeneration,
      // A mid-stream terminal can carry a semantic 401 long after the credential was
      // replaced. It is never replayed — the client already saw output — but it must
      // not retire the replacement either (#2887).
      ...(authCtx.kind === "pool" ? { credentialGeneration: authCtx.generation } : {}),
    });
    if (capacityStatus === outcome) confirmCapacity?.();
  };
}
