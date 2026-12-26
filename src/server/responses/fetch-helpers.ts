import { outboundPrefixResponses, bindOutboundPrefix, captureOutboundPrefix, upstreamPrefixTerminal, OutboundPrefixExchange, type OutboundPrefixContext } from "../../usage/outbound-prefix";
import type { NativeResponseControl } from "./native-response-control";
import { BEFORE_DISPATCH_COMMIT, DISPATCH_RECEIPT, dispatchReceiptOfInit, captureBeforeDispatchCommits, ownsDispatchReceipt, physicalAdmission, PHYSICAL_DISPATCH, PHYSICAL_DISPATCH_OBSERVATION, settlePhysicalDispatch, PROVIDER_HEADER_DEADLINE as HEADER_DEADLINE, type ProviderHeaderDeadline as HeaderDeadline } from "../../lib/provider-admission-wait";
import { carryTranslatedMessagesHttpObservation, translatedMessagesTiming } from "../translated-messages-timing";
import { isCodexWsUpstreamResponse } from "./codex-ws-response-evidence";
import type { CodexWsPreOutputRefusalHold } from "./codex-ws-wire";
import type { Server } from "bun";
import {
  codexWsUpstreamFetch,
  currentBunRuntimeIdentity,
  shouldUseCodexWsUpstream,
  type BunRuntimeGateInput,
} from "./ws-upstream";
import type { OcxProviderConfig } from "../../types";
import type { TurnDispatchReceipt } from "../../lib/provider-admission-wait";
import type { WsData } from "../ws-bridge";
import {
  carryProviderResponseProvenance,
  registerProviderResponseProvenance,
  requestPacingMaxConcurrentRequests,
  sendTrackingRequestSlot,
  trackProviderRequestSlotBody,
  waitForProviderRequestSlot,
  type ProviderRequestSlot,
} from "../../providers/request-pacing";
import { withUpstreamHttpVersion } from "../../lib/upstream-http-version";
import { providerTlsFetch } from "../../lib/provider-tls-profile";
import type { CodexWsQuotaObserver } from "./codex-ws-metadata";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import { isLoopbackUrl, rewriteUpstream } from "../../plugins/upstream-hooks";
import {
  describeProviderEgressForLog,
  markEgressTransparentExecutor,
  providerEgressSendInit,
  providerEgressIsExplicit,
  resolveProviderEgress,
  type ProviderEgressBinding,
} from "../../lib/provider-egress";
import { redactSecretString } from "../../lib/redact";
import { clearApiKeyProbeLease, observeProviderResponseQuotaHeaders } from "../../providers/api-key-cooldowns";
import { isCodexLbResponsesEndpoint } from "../../providers/quota/codex-lb-url";
import { attachCredentialMask, outboundCredentials, physicalCredentialMasks } from "../../lib/outbound-credential-registry";
import { compressUpstreamRequestBody, isCanonicalCodexResponsesUrl } from "./request-compression";
import {
  advisoryTurnStatePublisher,
  currentAdvisoryTurnStateKey,
  httpCodexTurnStates,
  issueTurnStateHandle,
  lookupAdvisoryTurnState,
  requiredComboSendOwner,
  redeemOutboundTurnState,
  TURN_STATE_BINDING_INIT,
  TURN_STATE_HEADER,
  TURN_STATE_OBSERVER_INIT,
  TURN_STATE_OWNER,
  TURN_STATE_VALUE,
  type TurnStateConstrained,
  turnStateBinding,
} from "../turn-state-handles";

export { withUpstreamHttpVersion };
registerProviderResponseProvenance(physicalCredentialMasks);
registerProviderResponseProvenance(outboundPrefixResponses);
registerProviderResponseProvenance(httpCodexTurnStates);

function addAdvisoryTurnState(headers: Headers, body: BodyInit | null | undefined, key: string, getBinding: () => string): void {
  if (headers.has(TURN_STATE_HEADER)) return;
  const binding = getBinding();
  if (!binding) return;
  const remembered = lookupAdvisoryTurnState(key, binding);
  if (remembered === undefined || (typeof body === "string" && body.includes(`"${TURN_STATE_HEADER}"`))) return;
  headers.set(TURN_STATE_HEADER, remembered);
}

const egressWebsocketDowngradeWarned = new Set<string>();
/** A provider name is configuration-controlled, so the notice set is bounded like any cache. */
const EGRESS_DOWNGRADE_NOTICE_LIMIT = 64;
const pacingWebsocketDowngradeWarned = new Set<string>();
/**
 * Marks an init whose provider egress route an outer physical-send boundary already decided.
 *
 * Own symbol keys survive object spread, so the mark travels through the rebuild a
 * `dispatchOverride` performs, and an unknown symbol on a `RequestInit` is inert at the wire.
 */
const EGRESS_DECIDED = Symbol.for("opencodex.provider-egress.decided");
const UPSTREAM_REWRITTEN = Symbol.for("opencodex.plugins.upstream-rewritten");
// Final destination and headers after plugin rewrites and queued rebuilds, for observers that
// must attribute a response to the credential that actually reached the wire.
const PHYSICAL_SEND_OBSERVER = Symbol.for("opencodex.physical-send-observer");
const PHYSICAL_SEND_INTEGRITY = Symbol("physical-send-integrity");
/** A request-local invariant, checked after rewrites and immediately before the executor. */
export function physicalSendIntegrityInit(assert: (url: string, init: RequestInit) => void): Record<symbol, unknown> {
  return { [PHYSICAL_SEND_INTEGRITY]: assert };
}
/** Commit accounting once, only after the final local transport checks pass. */
export function physicalSendCommitInit(commit: () => void): Record<symbol, unknown> {
  let committed = false;
  return { [PHYSICAL_DISPATCH]: () => {
    if (committed) return;
    commit();
    committed = true;
  } };
}
const PHYSICAL_SEND_GUARD = Symbol.for("opencodex.physical-send-guard");
export type AccountAutoPauseObserver = ((response: Response) => Promise<Response>) & {
  physical?: (sameDestination: boolean, headers: Headers) => void;
};
/** Init fragment that reports the final send of the observer's attempt; empty when nothing observes. */
export function physicalSendObserverInit(observer: AccountAutoPauseObserver | undefined, target: string, onPhysicalSend?: () => void): Record<symbol, unknown> {
  const physical = observer?.physical;
  let noted = false;
  return physical || onPhysicalSend ? { [PHYSICAL_SEND_OBSERVER]: (destination: string, headers: Headers) => {
    if (onPhysicalSend && !noted) { onPhysicalSend(); noted = true; }
    physical?.(destination === target, headers);
  } } : {};
}
export function physicalSendGuardInit(guard: (destination: string, headers: Headers) => void): Record<symbol, unknown> {
  return { [PHYSICAL_SEND_GUARD]: guard };
}
const PREFIX_CONTEXT = Symbol("outbound-prefix-context");
const BRIDGE_SEND_NONCE = "x-ocx-bridge-send-nonce";
type PhysicalAttemptContext = OutboundPrefixContext & { activeAttemptStartedAt?: number; surface?: string };
type PrefixRequestInit = RequestInit & { [PREFIX_CONTEXT]?: PhysicalAttemptContext; [PHYSICAL_DISPATCH_OBSERVATION]?: () => void };

/** Chain after credential and budget admission. A transport-owned queue calls this same commit after pacing. */
function observeDispatch(init: PrefixRequestInit, observe: () => void): PrefixRequestInit {
  const previous = init[PHYSICAL_DISPATCH_OBSERVATION];
  let once: (() => void) | undefined = observe;
  return { ...init, [PHYSICAL_DISPATCH_OBSERVATION]: () => {
    previous?.();
    const admitted = once; once = undefined; admitted?.();
  } };
}
// One WS attempt and its HTTP fallback are one logical physical-send receipt.
const WS_FALLBACK_RECEIPT = Symbol.for("opencodex.ws-fallback-receipt");

/**
 * Announce once, per provider, that an explicit egress route moved this provider off the
 * WebSocket fast lane.
 *
 * The WebSocket upstream selects its proxy from the process environment when it dials, so it
 * cannot carry a per-provider route. Serving the turn over HTTP/SSE honours the operator's
 * egress choice, which is the one that has to win — but a transport change the operator did
 * not ask for is exactly the kind of substitution this batch refuses to make silently, so it
 * is stated rather than merely done.
 */
function warnEgressWebsocketDowngradeOnce(providerName: string, egress: string): void {
  if (egressWebsocketDowngradeWarned.has(providerName)) return;
  if (egressWebsocketDowngradeWarned.size >= EGRESS_DOWNGRADE_NOTICE_LIMIT) return;
  egressWebsocketDowngradeWarned.add(providerName);
  console.warn(
    // The name is caller-controlled and can be token-shaped, so it is redacted and JSON-escaped
    // before it reaches a log, exactly as at the management error boundary.
    `[opencodex] provider ${JSON.stringify(redactSecretString(providerName))} declares egress ${egress}; the WebSocket upstream `
    + "selects its proxy from the process environment and cannot carry a per-provider route, "
    + "so these turns are served over HTTP/SSE.",
  );
}

/** Test seam: the downgrade notice is once per provider per process, not once per request. */
export function __resetEgressWebsocketDowngradeNotices(): void {
  egressWebsocketDowngradeWarned.clear();
  pacingWebsocketDowngradeWarned.clear();
}

export function disableResponsesRequestTimeout(req: Request, server: Pick<Server<WsData>, "timeout"> | undefined): boolean {
  if (!server) return false;
  try {
    server.timeout(req, 0);
    return true;
  } catch {
    return false;
  }
}



export function safeHostLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "upstream";
  }
}

/** Canonical origin (scheme + host) for failure-attribution keys: http and
 * https for the same host must not share one ledger entry (#914 review). */
export function safeOriginLabel(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return "upstream";
  }
}

/**
 * Check whether a target host should bypass Bun's keep-alive pool reuse.
 * Configured via the `OCX_FRESH_CONNECTION_HOSTS` environment variable (comma-separated).
 */
export function wantsFreshConnection(
  input: Parameters<typeof globalThis.fetch>[0],
  hostsEnv = process.env.OCX_FRESH_CONNECTION_HOSTS,
): boolean {
  if (!hostsEnv) return false;
  try {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const host = new URL(rawUrl).hostname.toLowerCase();
    const targets = hostsEnv
      .split(",")
      .map(h => h.trim().toLowerCase().replace(/^\.+/, ""))
      .filter(Boolean);
    for (const target of targets) {
      if (host === target || host.endsWith(`.${target}`)) return true;
    }
  } catch {
    /* unparseable target URL keeps default connection behavior */
  }
  return false;
}



export interface PaceAwareFetch {
  waitForPacing?: (signal?: AbortSignal) => Promise<ProviderRequestSlot | undefined>;
  unpacedFetch?: typeof globalThis.fetch;
  fetchWithPacingSlot?: (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>;
}

export type ProviderFetch = typeof globalThis.fetch & PaceAwareFetch;

/**
 * Apply the physical-send connection policy to whichever fetch actually performs the send.
 *
 * The executor `providerFetch` builds is not the only physical boundary. A `dispatchOverride`
 * that revalidates credentials re-reads `route.provider.fetch` at send time -- reselection can
 * install a different provider transport after this wrapper was constructed -- and then calls
 * that fetch directly instead of the supplied executor. Keeping the policy inside the executor
 * alone therefore left every provider-scoped transport reusing a pooled socket for a host the
 * operator had named in `OCX_FRESH_CONNECTION_HOSTS` (#4992). The policy belongs around the
 * selected fetch so it follows the selection rather than the construction.
 *
 * Idempotent on purpose: an override that hands the send back to the supplied executor passes
 * through here twice, and both passes derive the same headers from the same wire URL.
 */
export function sendWithConnectionPolicy(
  physicalFetch: typeof globalThis.fetch,
  rawInput: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit & TurnStateConstrained,
  egress?: ProviderEgressBinding & { provider: OcxProviderConfig },
  deferDispatchReceipt = false,
): Promise<Response> {
  let input = rawInput;
  let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  // Plugin rewrites (src/plugins/upstream-hooks.ts) run here, after the caller chose between
  // the Codex WebSocket and HTTP, and before the connection and egress decisions below so
  // those follow the rewritten destination. Nested passes rewrite once, like the egress mark.
  // A rewrite onto this machine's loopback dials directly: a proxy chosen for the provider
  // (per-provider or HTTP_PROXY) cannot reach a local sidecar. The WebSocket dial does the same.
  const rewriteDone = (init as Record<symbol, unknown> | undefined)?.[UPSTREAM_REWRITTEN] === true;
  const original = input instanceof Request ? input.url : String(input);
  let redirectedToLoopback = false;
  if (!rewriteDone) {
    const target = rewriteUpstream(original, headers, "http",
      (init as Record<symbol, unknown> | undefined)?.[PHYSICAL_SEND_INTEGRITY] !== undefined);
    headers = target.headers as Headers;
    if (target.url !== original) {
      redirectedToLoopback = isLoopbackUrl(target.url);
      input = input instanceof Request ? new Request(target.url, input) : target.url;
    }
  }
  const fresh = wantsFreshConnection(input);
  if (fresh) {
    headers.set("Connection", "close");
  }
  // Decided here, against the destination this send is actually going to, and around whichever
  // executor was just selected. A `dispatchOverride` that rebuilds a queued request can change
  // both the upstream host and the provider transport after the wrapper was constructed, so a
  // route resolved at construction could be applied to a different host than it was decided for.
  // These calls nest: an override decides with its own binding and then hands the send to the
  // executor `providerFetch` supplied, which is another one of these. The outermost caller holds
  // the reselected provider and the rebuilt destination, so it decides and marks the init; the
  // inner pass honours that mark rather than recomputing from a stale closure.
  const alreadyDecided = (init as Record<symbol, unknown> | undefined)?.[EGRESS_DECIDED] === true;
  const decide = egress !== undefined && !alreadyDecided && !redirectedToLoopback;
  const egressInit = redirectedToLoopback
    ? { proxy: false as const }
    : decide ? providerEgressSendInit(egress, physicalFetch, input) : {};
  // Bun can reset large native Codex string uploads before receiving headers while
  // the identical UTF-8 buffer succeeds. Convert only at the final HTTP send so
  // WebSocket selection still sees the serialized string and no retry is added.
  // Opt-in compression (#7247) takes precedence at the same boundary and also yields bytes. Every
  // retry and HTTP fallback re-enters here with the caller's original string, so each send derives
  // its own coded bytes; `headers` is already this send's private copy.
  const target = input instanceof Request ? input.url : String(input);
  const canonicalCodex = isCanonicalCodexResponsesUrl(target);
  const ownsCodexHttp = canonicalCodex && !rewriteDone;
  physicalAdmission.getStore()?.();
  init?.[TURN_STATE_OWNER]?.assertHeaders(headers);
  // Only the outer physical-send boundary knows the provider selected by an override and the
  // credential left by its rewrite. Redeem before coding the body and never redeem twice.
  let resolvedBinding: string | undefined;
  const codexBinding = () => resolvedBinding ??= ownsCodexHttp && egress?.providerName
    && egress.providerName !== "<unnamed provider>" && headers.get("authorization")
    ? turnStateBinding(egress.providerName, headers) : "";
  const advisoryKey = ownsCodexHttp ? currentAdvisoryTurnStateKey() : undefined;
  if (advisoryKey) addAdvisoryTurnState(headers, init?.body, advisoryKey, codexBinding);
  if (!rewriteDone) {
    init = redeemOutboundTurnState(init, () => canonicalCodex || isCanonicalCodexResponsesUrl(original)
      ? codexBinding() : turnStateBinding(egress?.providerName ?? "<unnamed provider>", headers), headers);
  }
  const body = init?.body;
  const compressed = compressUpstreamRequestBody(target, body, headers);
  if (compressed) {
    headers.set("Content-Encoding", compressed.encoding);
    headers.delete("Content-Length");
  }
  const largeCodexBody = !compressed && typeof body === "string" && canonicalCodex
    && Buffer.byteLength(body, "utf8") >= 1024 * 1024;
  const prefix = (init as PrefixRequestInit | undefined)?.[PREFIX_CONTEXT];
  const relay = !rewriteDone && prefix?.outboundPrefixTranscript
    && (prefix.surface === "claude" || prefix.surface === "claude-desktop")
    && init?.method === "POST" && typeof body === "string" && egress?.provider.apiKey
    && isCodexLbResponsesEndpoint(egress.provider, egress.provider.adapter, target);
  if (!rewriteDone) headers.delete(BRIDGE_SEND_NONCE);
  const nonce = relay ? crypto.randomUUID().replaceAll("-", "") : undefined;
  if (nonce) headers.set(BRIDGE_SEND_NONCE, nonce);
  const exchange = !rewriteDone && prefix ? new OutboundPrefixExchange(prefix, nonce) : undefined;
  const messagesTiming = exchange ? translatedMessagesTiming.getStore() : undefined;
  const physicalInit: PrefixRequestInit = {
    ...init,
    ...(compressed ? { body: compressed.body } : largeCodexBody ? { body: Buffer.from(body, "utf8") } : {}),
    headers,
    redirect: "manual",
    ...(fresh ? { keepalive: false } : {}),
    ...egressInit,
    ...(decide || redirectedToLoopback ? { [EGRESS_DECIDED]: true } : {}),
    ...{ [UPSTREAM_REWRITTEN]: true },
  };
  if (prefix) delete physicalInit[PREFIX_CONTEXT];
  (init as Record<symbol, ((destination: string, headers: Headers) => void) | undefined> | undefined)?.[PHYSICAL_SEND_GUARD]?.(target, headers);
  (init as Record<symbol, ((url: string, init: RequestInit) => void) | undefined> | undefined)?.[PHYSICAL_SEND_INTEGRITY]?.(target, physicalInit);
  const activeEgress = alreadyDecided ? undefined : egress;
  const apiKeyEntryId = (activeEgress?.provider as Pick<OcxProviderConfig, "_apiKeyAttempt"> | undefined)?._apiKeyAttempt?.entryId;
  const send = (): Promise<Response> => {
    // A strict override returning to the executor still has its final check ahead.
    const queued = deferDispatchReceipt || ownsDispatchReceipt(egress?.provider);
    if (!queued) settlePhysicalDispatch(init);
    (init as Record<symbol, ((destination: string, headers: Headers) => void) | undefined> | undefined)?.[PHYSICAL_SEND_OBSERVER]?.(target, headers);
    const mask = outboundCredentials().remember(headers, egress?.provider.headers);
    let wireInit = physicalInit;
    if (exchange) {
      // A rebuilt request may commit a different adapter or credential. Read it after that commit,
      // using the JSON before HTTP content coding; never charge a wait in the transport's queue.
      const observe = () => exchange.dispatched(body, target, init?.signal);
      if (queued) wireInit = observeDispatch(physicalInit, observe);
      else observe();
    }
    // The last hub-controlled handoff: every fallible local check and observer above has run, so a
    // cut that landed in any await since pacing granted the slot still stops the send, and nothing
    // sits between the commit and the executor.
    // A transport that owns its own queue (or a nested checked executor) still has its final handoff
    // ahead; it receives the receipt on the init and commits there.
    if (!queued) dispatchReceiptOfInit(init)?.commit();
    const timedSend = !queued && prefix?.activeAttempt?.adapter === "openai-responses" && wireInit.method === "POST"
      ? messagesTiming?.send("http") : undefined;
    if (timedSend) messagesTiming?.attemptStarted(prefix?.activeAttemptStartedAt);
    const publishAdvisory = advisoryKey && advisoryTurnStatePublisher(advisoryKey, wireInit.signal);
    return physicalFetch(input, wireInit).then(response => {
      const returned = ownsCodexHttp ? response.headers.get(TURN_STATE_HEADER) : null;
      const binding = returned !== null ? codexBinding() : "";
      if (returned !== null) {
        const responseHeaders = new Headers(response.headers);
        responseHeaders.delete(TURN_STATE_HEADER);
        if (binding && !advisoryKey && TURN_STATE_VALUE.test(returned)) {
          responseHeaders.set(TURN_STATE_HEADER, issueTurnStateHandle(returned, binding));
        }
        response = carryProviderResponseProvenance(response, new Response(response.body, {
          status: response.status, statusText: response.statusText, headers: responseHeaders,
        }));
      }
      if (ownsCodexHttp && (returned !== null || advisoryKey)) {
        const remember = response.status === 200 && response.body && publishAdvisory && binding && returned !== null
          ? () => publishAdvisory(binding, returned) : undefined;
        httpCodexTurnStates.set(response, { advisory: advisoryKey !== undefined, advisoryToken: advisoryKey ? returned ?? undefined : undefined, remember });
      }
      if (timedSend) messagesTiming?.httpHeaders(response, timedSend);
      const quotaCooldownAt = activeEgress
        ? observeProviderResponseQuotaHeaders(
          activeEgress.providerName,
          activeEgress.provider as Pick<OcxProviderConfig, "apiKey" | "apiKeyPool" | "_apiKeyAttempt">,
          response,
        ) : undefined;
      if (response.ok && activeEgress && apiKeyEntryId && quotaCooldownAt === undefined) {
        clearApiKeyProbeLease(activeEgress.providerName, apiKeyEntryId);
      }
      return attachCredentialMask(response, mask);
    });
  };
  return exchange ? exchange.response(send) : send();
}

interface CodexWsExecutor { provider: OcxProviderConfig; http: typeof globalThis.fetch; onSent?: () => void }
const codexWsExecutors = new WeakMap<object, CodexWsExecutor>();
const codexWsExecutor = (send: (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>, binding: CodexWsExecutor) => {
  codexWsExecutors.set(send, binding);
  return send as typeof globalThis.fetch;
};
/**
 * Set for the executor a `dispatchOverride` receives on the WS branch: it must not get HTTP-only
 * send policy. `provider` is the one WS eligibility was checked against; a dispatch-time
 * replacement was not, so it sends through `http` (the same fallback) instead.
 */
export const codexWsExecutorBinding = (execute: unknown): CodexWsExecutor | undefined =>
  typeof execute === "function" ? codexWsExecutors.get(execute) : undefined;

export interface ProviderFetchOptions {
  prefixContext?: PhysicalAttemptContext;
  /** The admitted turn's receipt, committed at the final physical handoff; absent for work that is not a turn. */
  dispatchReceipt?: TurnDispatchReceipt;
  accountAutoPause?: (name: string, provider: OcxProviderConfig, headers: Headers) => AccountAutoPauseObserver | undefined;
  /**
   * Keep this send on HTTP even where the WebSocket upstream would normally be selected.
   *
   * Set by a caller replacing an HTTP stream that already failed: a WS create frame is a
   * different send on a different transport, and the replacement has to be the same kind of
   * exchange the client is already reading.
   */
  httpOnly?: boolean;
  nativeControl?: NativeResponseControl;
  providerName?: string;
  modelId?: string;
  /** One pacing slot was acquired immediately before this fetch wrapper was created. */
  pacingSlotAcquired?: boolean;
  pacingSlot?: ProviderRequestSlot;
  /** A runTurn transport holds one concurrency lease across overlapping physical sends. */
  turnScopedPacing?: boolean;
  /** Captured selected-account observer, attached before the native WS send. */
  onCodexWsQuota?: CodexWsQuotaObserver;
  /** Synchronous admission at actual credential dispatch, after pacing/backoff. */
  beforeDispatch?: (headers: Headers) => void;
  /** One-shot receipt after final local HTTP admission, immediately before executor entry. */
  onPhysicalDispatch?: (body?: BodyInit | null) => void;
  /** Repeatable admission for native successor creates, after pacing and auth checks. */
  onContinuationDispatch?: (frame: { body: Record<string, unknown>; text: string }) => void;
  /**
   * Opt-in (#6969): let a Codex WebSocket send hold empty lifecycle frames so an authoritative
   * upstream refusal before any output settles as a replayable gateway status. Only a caller that
   * restores the projection afterwards (restoreCodexWsPreOutputRefusal) may set it.
   */
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold;
  /** Revalidate/rebuild a queued request at its physical send boundary, after pacing. */
  dispatchOverride?: (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit, execute: typeof globalThis.fetch,
    reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>) => Promise<Response>;
  /** Observe upstream HTTP response headers once each fetch resolves (or `undefined` when it throws pre-headers). */
  onResponseHeaders?: (headers: Headers | undefined) => void;
}

/** Compose provider pacing and transport admission; receipts run only at executor entry. */
export function providerFetch(
  provider: OcxProviderConfig & TurnStateConstrained,
  runtime: BunRuntimeGateInput = currentBunRuntimeIdentity(),
  options: ProviderFetchOptions = {},
): ProviderFetch {
  const providerName = options.providerName ?? "<unnamed provider>";
  const customExecutor = (provider as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
  // The route is applied at the physical send (see `sendWithConnectionPolicy`). This binding is
  // only what that boundary needs to decide it.
  const egressBinding = { providerName, provider };
  // Resolved per request, not once per wrapper: `providers.<name>.noProxy` is evaluated against
  // the destination, so two requests through the same executor can legitimately take different
  // routes. A malformed value throws and rejects the request rather than degrading to the
  // global proxy or to direct, either of which would read as success at the call site.
  const egressFor = (input: Parameters<typeof globalThis.fetch>[0]) => resolveProviderEgress({
    providerName,
    provider,
    url: typeof input === "string" ? input : input instanceof URL ? input : input.url,
  });
  // The built-in executor forwards its init to a transport that honours the proxy option.
  const configuredFetch = markEgressTransparentExecutor(Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => configuredOutboundFetch(input, init, provider.adapter === "openai-responses" ? "responses" : undefined),
    { preconnect: globalThis.fetch.preconnect?.bind(globalThis.fetch) },
  ) as typeof globalThis.fetch);
  const base = customExecutor ?? configuredFetch;
  const transport = options.providerName ? providerTlsFetch(options.providerName, provider, base) : base;
  const preconnect = (...args: Parameters<typeof globalThis.fetch.preconnect>): void => {
    // A TLS profile owns the handshake; a Bun preconnect would open a differently fingerprinted one.
    if (transport === base) base.preconnect?.(...args);
  };
  // Rebuilt dispatches must use the same physical-send boundary as ordinary HTTP sends.
  // Return the original 3xx so the response owner retains its retry/health/relay contract.
  //
  // Marked transparent because it forwards its init to a transport that honours the proxy
  // option. Leaving it unmarked would make an ordinary configured provider refuse its own route
  // on every overridden path, after the attempt had already been recorded — an override selects
  // `provider.fetch ?? execute`, and `execute` is this wrapper. It still carries the binding, so
  // an override that simply calls it gets the route decided rather than dropped; an override
  // that decided for itself has already marked the init and this pass defers to that decision.
  const dispatch = markEgressTransparentExecutor(Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
      sendWithConnectionPolicy(transport, input, init, egressBinding),
    { preconnect },
  ) as typeof globalThis.fetch);
  const httpFetch = Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
      reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>,
      // False only for the HTTP fallback of a WS send the override already wrapped: one logical send.
      override: ProviderFetchOptions["dispatchOverride"] | null = options.dispatchOverride) => {
      // Refuse before any dispatch side effect where that is sound. `beforeDispatch` commits
      // attempt accounting and consumes admission state, so a refusal firing after it would
      // charge an attempt for a send that never happens, and a throwing hook would mask the
      // egress error with an unrelated one.
      //
      // With no override, this input and `base` ARE the final destination and executor, so the
      // full decision can be made now. With an override, only the configured value is checked:
      // the override may rebuild against a different host and select a different transport, and
      // refusing on this destination would reject a request whose real route is fine.
      if (override) egressFor(input);
      else providerEgressSendInit(egressBinding, transport, input);
      // The hook inspects the outgoing headers and refuses the send by throwing; it is not a
      // mutator, and the copy it receives is deliberately not threaded onward. `Connection`
      // is decided inside `dispatch`, which runs after this, so the fresh-connection policy
      // wins regardless of what any caller or hook put in the header.
      // Guard effects (a probe lease's "dispatched" mark) wait for the send to be admitted at the wire.
      const commitBeforeDispatch = options.beforeDispatch
        ? captureBeforeDispatchCommits(() => options.beforeDispatch!(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))))
        : undefined;
      // No proxy option is attached here: a `dispatchOverride` may rebuild this request against
      // a different destination, so the route is decided at the physical send instead.
      const sharedReceipt = (init as Record<symbol, ((body: BodyInit | null | undefined) => void) | undefined> | undefined)?.[WS_FALLBACK_RECEIPT];
      let notified = false;
      const dispatchInit = { ...withUpstreamHttpVersion(input, init, provider), timeout: 0,
        ...(commitBeforeDispatch ? { [BEFORE_DISPATCH_COMMIT]: commitBeforeDispatch } : {}),
        ...(options.dispatchReceipt ? { [DISPATCH_RECEIPT]: options.dispatchReceipt } : {}),
        ...(sharedReceipt ? { [PHYSICAL_DISPATCH]: sharedReceipt } : options.onPhysicalDispatch ? { [PHYSICAL_DISPATCH]: (body: BodyInit | null | undefined) => {
          if (!notified) { options.onPhysicalDispatch!(body); notified = true; }
        } } : {}),
      };
      return override
        ? override(input, dispatchInit, dispatch, reacquirePacing)
        : dispatch(input, dispatchInit);
    },
    { preconnect },
  );
  // ChatGPT Codex backend: streaming turns ride the responses_websockets
  // transport (measured ~3s faster TTFT than the SSE POST queue); everything
  // else keeps the provider's HTTP fetch. See ws-upstream.ts for the details.
  const unobserved = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit & TurnStateConstrained,
    reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>) => {
    if (options.prefixContext) init = Object.assign({ ...init }, { [PREFIX_CONTEXT]: options.prefixContext });
    const owner = requiredComboSendOwner(providerName) ?? provider[TURN_STATE_OWNER];
    if (owner) {
      owner.assertHeaders(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
      init = { ...init, [TURN_STATE_OWNER]: owner };
    }
    const sendHttp = (
      url: Parameters<typeof globalThis.fetch>[0],
      httpInit?: RequestInit,
      override: ProviderFetchOptions["dispatchOverride"] | null = options.dispatchOverride,
    ): Promise<Response> => httpFetch(url, httpInit, reacquirePacing, override);
    const upstreamWebsocket = provider.upstreamWebsocket;
    if (!options.httpOnly && typeof input === "string" && init
      && shouldUseCodexWsUpstream(input, init, runtime, upstreamWebsocket)) {
      const keyedPacing = provider.requestPacing?.enabled
        && (provider.requestPacing.keys || provider.requestPacing.keySelection === "round-robin");
      if (keyedPacing || (options.providerName && requestPacingMaxConcurrentRequests(provider, options.modelId) > 0)) {
        if (!pacingWebsocketDowngradeWarned.has(providerName)
          && pacingWebsocketDowngradeWarned.size < EGRESS_DOWNGRADE_NOTICE_LIMIT) {
          pacingWebsocketDowngradeWarned.add(providerName);
          console.warn(`[opencodex] provider ${JSON.stringify(redactSecretString(providerName))} requires guarded request pacing; serving over HTTP/SSE.`);
        }
        return sendHttp(input, init);
      }
      const egress = egressFor(input);
      if (providerEgressIsExplicit(egress)) {
        warnEgressWebsocketDowngradeOnce(providerName, describeProviderEgressForLog(egress));
        return sendHttp(input, init);
      }
      // The fallback has to be the same HTTP fetch the non-WS branch would have
      // used, protocol pin included: a WS turn that falls back is serving the
      // request over HTTP, and dropping the provider's `upstreamHttpVersion`
      // there would silently negotiate a transport the operator ruled out.
      const check = physicalAdmission.getStore();
      let notified = false;
      let commitWsBeforeDispatch: (() => void) | undefined;
      const wsBeforeDispatch = options.beforeDispatch ? (wsHeaders: Headers): void => {
        const next = captureBeforeDispatchCommits(() => options.beforeDispatch!(wsHeaders));
        if (!next) return;
        const prior = commitWsBeforeDispatch;
        commitWsBeforeDispatch = () => { prior?.(); next(); };
      } : undefined;
      const notifyOnce = (body: BodyInit | null | undefined): void => {
        check?.();
        if (notified) return;
        options.onPhysicalDispatch?.(body);
        commitWsBeforeDispatch?.();
        commitWsBeforeDispatch = undefined;
        binding.onSent?.();
        notified = true;
      };
      const fallback = ((url: Parameters<typeof globalThis.fetch>[0], fallbackInit?: RequestInit) =>
        sendHttp(url, { ...fallbackInit, [WS_FALLBACK_RECEIPT]: notifyOnce } as RequestInit, null)) as typeof globalThis.fetch;
      const binding: CodexWsExecutor = { provider, http: markEgressTransparentExecutor(fallback) };
      const wsSend = codexWsExecutor((url: Parameters<typeof globalThis.fetch>[0], wsInit?: RequestInit) => {
        const exchange = options.prefixContext && new OutboundPrefixExchange(options.prefixContext);
        const messagesTiming = exchange ? translatedMessagesTiming.getStore() : undefined;
        const originalInit = wsInit ?? init;
        const headers = new Headers(originalInit.headers);
        const callerState = headers.get(TURN_STATE_HEADER);
        const advisoryKey = isCanonicalCodexResponsesUrl(String(url)) ? currentAdvisoryTurnStateKey() : undefined;
        let preparedBinding: string | undefined;
        const wsBinding = () => preparedBinding ??= turnStateBinding(providerName, headers);
        if (advisoryKey) addAdvisoryTurnState(headers, originalInit.body, advisoryKey, wsBinding);
        const preparedInit = redeemOutboundTurnState(originalInit, wsBinding, headers) ?? originalInit;
        const wsFallback = ((target: Parameters<typeof globalThis.fetch>[0], fallbackInit?: RequestInit) => {
          // Preserve other HTTP preparation, but start state redemption from the caller's carriers,
          // not from the WS-only header or an already redeemed frame body.
          const httpHeaders = new Headers(fallbackInit?.headers ?? originalInit.headers);
          if (callerState === null) httpHeaders.delete(TURN_STATE_HEADER);
          else httpHeaders.set(TURN_STATE_HEADER, callerState);
          return fallback(target, { ...fallbackInit, headers: httpHeaders, body: originalInit.body });
        }) as typeof globalThis.fetch;
        const send = () => codexWsUpstreamFetch(String(url), {
          ...preparedInit, headers,
          ...(options.dispatchReceipt ? { [DISPATCH_RECEIPT]: options.dispatchReceipt } : {}),
          [TURN_STATE_BINDING_INIT]: dialHeaders => turnStateBinding(providerName, dialHeaders),
          ...(advisoryKey ? { [TURN_STATE_OBSERVER_INIT]: advisoryTurnStatePublisher(advisoryKey, originalInit.signal) } : {}),
        }, wsFallback, runtime, options.onCodexWsQuota, wsBeforeDispatch, options.nativeControl,
        async () => { (await waitForPacing(init?.signal ?? undefined))?.release(); }, notifyOnce,
        options.preOutputRefusalHold, options.onContinuationDispatch, provider.headers, (text, successor) => {
          const ctx = options.prefixContext;
          if (!successor) {
            messagesTiming?.attemptStarted(ctx?.activeAttemptStartedAt);
            return exchange?.dispatched(text, String(url), (wsInit ?? init)?.signal, "input");
          }
          if (!ctx?.activeAttempt) return undefined;
          bindOutboundPrefix(ctx.activeAttempt, captureOutboundPrefix(ctx.outboundPrefixTranscript, text, "input",
            ctx.outboundPrefixSignal, ctx.inboundPrefix));
          return upstreamPrefixTerminal(ctx.activeAttempt);
        });
        return exchange ? exchange.response(send, isCodexWsUpstreamResponse) : send();
      }, binding);
      // A WS frame is a physical send like any other, so it runs the same override: that is where a
      // key-auth send is committed to its attempt row and the send budget is rebound to the
      // credential that left. Without it a key-auth WS turn logged `sendCount: 0`.
      return options.dispatchOverride ? options.dispatchOverride(input, init, wsSend, reacquirePacing) : wsSend(input, init);
    }
    return sendHttp(input, init);
  };
  const unpaced = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
    reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>) => {
    try {
      const observe = options.accountAutoPause?.(providerName, provider,
        new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
      const observedInit = observe?.physical
        ? { ...init, ...physicalSendObserverInit(observe, input instanceof Request ? input.url : String(input)) } : init;
      const response = await unobserved(input, observedInit, reacquirePacing);
      const finalized = observe ? await observe(response) : response;
      options.onResponseHeaders?.(finalized.headers);
      return finalized;
    } catch (error) {
      options.onResponseHeaders?.(undefined);
      throw error;
    }
  };
  let pacingSlotAcquired = options.pacingSlotAcquired === true;
  const waitForPacing = async (signal?: AbortSignal): Promise<ProviderRequestSlot | undefined> => {
    try {
      if (pacingSlotAcquired) {
        pacingSlotAcquired = false;
        if (!options.pacingSlot && requestPacingMaxConcurrentRequests(provider, options.modelId) > 0) {
          throw new Error("A pre-acquired concurrency slot must be passed to providerFetch");
        }
        // Cursor RunSSE and BidiAppend can overlap. The runTurn owner releases this slot when
        // the whole turn finishes; transferring it to RunSSE's body would admit another turn
        // while a BidiAppend from this one is still active.
        return options.turnScopedPacing ? undefined : options.pacingSlot;
      }
      if (options.providerName) {
        return await waitForProviderRequestSlot(options.providerName, provider, options.modelId, signal,
          options.turnScopedPacing && options.pacingSlot?.leased && !options.pacingSlot.released
            ? { concurrency: false } : undefined);
      }
      if (requestPacingMaxConcurrentRequests(provider, options.modelId) > 0) {
        throw new Error("A provider name is required for request concurrency pacing");
      }
    } catch (error) {
      options.onResponseHeaders?.(undefined);
      throw error;
    }
  };
  const fetchWithPacingSlot = async (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const reacquirePacing = async (refreshed: OcxProviderConfig, modelId?: string) => {
      if (options.turnScopedPacing) throw new Error("Cannot replace a turn-scoped pacing lease during dispatch");
      if (!options.providerName) throw new Error("Refreshed dispatch requires a named pacing owner");
      slot?.release();
      slot = undefined;
      const deadline = (init as Record<symbol, HeaderDeadline> | undefined)?.[HEADER_DEADLINE];
      deadline?.pause();
      try {
        const waitSignal = deadline?.clientSignal ?? init?.signal ?? undefined;
        slot = await waitForProviderRequestSlot(providerName, refreshed, modelId, waitSignal);
        waitSignal?.throwIfAborted();
      } finally { deadline?.resume(); }
    };
    try {
      // A lease cut or client abort can land in the same turn a slot is granted, after the
      // queued wait already resolved; refuse before the send receipt is committed.
      init?.signal?.throwIfAborted();
      const response = await unpaced(input, init, reacquirePacing);
      const paced = trackProviderRequestSlotBody(slot, response);
      return paced === response ? response : carryTranslatedMessagesHttpObservation(response, paced);
    } catch (error) {
      slot?.release();
      throw error;
    }
  };
  const wrapped = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    fetchWithPacingSlot(await waitForPacing(init?.signal ?? undefined), input, init);
  // The returned wrapper forwards its init down to `dispatch`, which applies the route at the
  // physical send. Adapters that hand this executor back as `provider.fetch` (Cursor does)
  // therefore still carry a per-provider route instead of being refused as opaque.
  const paceAware = Object.assign(wrapped, {
    preconnect,
    waitForPacing,
    fetchWithPacingSlot,
    unpacedFetch: Object.assign(unpaced, { preconnect }),
  });
  markEgressTransparentExecutor(paceAware as unknown as typeof globalThis.fetch);
  return paceAware;
}



/**
 * Wrap a provider fetch so `onDispatch` fires immediately before the send, not before pacing.
 *
 * `fetchWithHeaderTimeout` awaits `waitForPacing` and only then calls the executor, so a caller
 * that signals at the call site records a dispatch even when a rejected pacing wait means nothing
 * reached the network. That matters when the signal bounds later recovery: the request would lose
 * its fallback on the strength of a send that never happened.
 *
 * The pacing surface is preserved deliberately. `waitForPacing` and `unpacedFetch` are read off
 * the executor by `fetchWithHeaderTimeout`, so a plain function wrapper would silently drop
 * provider pacing and double-send the slot.
 */
export function storedPoolReplayDispatchNotifier(
  executor: ProviderFetch,
  onDispatch: (() => void) | undefined,
): ProviderFetch {
  if (!onDispatch) return executor;
  let notified = false;
  const notifyOnce = (): void => {
    if (notified) return;
    notified = true;
    onDispatch();
  };
  const notifyWithSlot = (slot: ProviderRequestSlot | undefined): void => {
    try { notifyOnce(); } catch (error) { slot?.release(); throw error; }
  };
  const unpacedSource = executor.unpacedFetch ?? executor;
  const unpaced = Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      notifyOnce();
      return unpacedSource(input, init);
    },
    { preconnect: unpacedSource.preconnect },
  ) as ProviderFetch["unpacedFetch"];
  const wrapped = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    if (executor.fetchWithPacingSlot) {
      const slot = await executor.waitForPacing?.(init?.signal ?? undefined);
      notifyWithSlot(slot);
      return executor.fetchWithPacingSlot(slot, input, init);
    }
    return sendTrackingRequestSlot(await executor.waitForPacing?.(init?.signal ?? undefined), () => unpaced!(input, init));
  };
  return Object.assign(wrapped, {
    preconnect: executor.preconnect,
    waitForPacing: executor.waitForPacing,
    unpacedFetch: unpaced,
    ...(executor.fetchWithPacingSlot ? { fetchWithPacingSlot: (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      notifyWithSlot(slot);
      return executor.fetchWithPacingSlot!(slot, input, init);
    } } : {}),
  }) as ProviderFetch;
}

/**
 * Fetch through the header deadline with redirects always manual.
 * @param _manualRedirect Ignored; retained for call compatibility. Even false uses manual.
 */
export async function fetchWithHeaderTimeout(
  url: string,
  init: Omit<RequestInit, "signal">,
  abortSignal: AbortSignal,
  timeoutMs: number,
  preferIdentityEncoding = false,
  executor: typeof globalThis.fetch = globalThis.fetch,
  // Retained for existing callers; credential-bearing transport no longer opts out.
  _manualRedirect = false,
): Promise<Response> {
  const pacing = executor as ProviderFetch;
  const slot = pacing.waitForPacing ? await pacing.waitForPacing(abortSignal) : undefined;
  const fetchExecutor = pacing.unpacedFetch ?? executor;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new AbortController();
    const deadline: HeaderDeadline = {
      clientSignal: abortSignal,
      pause() { if (timer) clearTimeout(timer); timer = undefined; },
      resume() {
        this.pause();
        // A non-positive budget disables the header deadline: a local upstream (LM Studio, Ollama)
        // can stay silent for minutes during prompt prefill, so the request is bounded only by the
        // caller's own abort signal. See resolveConnectTimeoutMs in src/stall-timeout.ts.
        if (timeoutMs <= 0) return;
        timer = setTimeout(() => {
          if (!timeout.signal.aborted) timeout.abort(new DOMException("Timeout elapsed", "TimeoutError"));
        }, timeoutMs);
      },
    };
    deadline.resume();
    const headers = new Headers(init.headers);
    // Compressed SSE can be held until the decompressor has a complete block. Streaming calls
    // default to identity for low-latency frame delivery, while an explicit caller choice wins.
    if (preferIdentityEncoding && !headers.has("accept-encoding")) {
      headers.set("accept-encoding", "identity");
    }
    const dispatchInit = {
      ...init,
      headers,
      // Never replay provider credentials or request bodies to a redirect destination.
      // Preserve the 3xx for the owner's existing response/health policy (#914, #1471).
      redirect: "manual" as const,
      signal: AbortSignal.any([abortSignal, timeout.signal]),
      [HEADER_DEADLINE]: deadline,
      timeout: 0,
    };
    return pacing.fetchWithPacingSlot
      ? await pacing.fetchWithPacingSlot(slot, url, dispatchInit)
      : await sendTrackingRequestSlot(slot, () => fetchExecutor(url, dispatchInit));
  } finally {
    if (timer) clearTimeout(timer);
    if (!slot?.bodyTracked) slot?.release();
  }
}
