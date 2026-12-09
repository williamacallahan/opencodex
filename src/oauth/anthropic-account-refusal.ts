import { wasAccountAutoPaused } from "./account-auto-pause";
import { logOAuthEvent } from "./log";
import { anthropicModelFamily, anthropicModelQuotaFor } from "./anthropic-model-quota";
/** Narrow pre-output account recovery, fenced to the bearer that physically sent the turn. */
import { readBoundedResponseBody, type BoundedBodyOptions } from "../lib/bounded-body";
import { classifyAnthropic429, anthropicRetryAfterMs, anthropicRatePolicyFor, ANTHROPIC_SHORT_RETRY_MS, ANTHROPIC_MAX_INLINE_THROTTLE_MS, type AnthropicRateLimitKind } from "./anthropic-rate-limit-policy";
import { isNonReplayableResponse, sleepWithAbort } from "../lib/upstream-retry";
import { credentialGeneration, getAccountCredentialWithStatus, markAccountNeedsReauthIfGeneration } from "./store";
import type { OAuthAccessSnapshot } from "./index";
import type { OcxConfig } from "../types";
import type { AnthropicRouteDecision } from "./anthropic-model-routes";
import { anthropicRoutingFor, formatAnthropicAccountOrdinal } from "./anthropic-routing";
import { anthropicSessionMovesFor } from "./anthropic-session-moves";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { registerProviderResponseProvenance } from "../providers/request-pacing";
import { captureAnthropicPhysicalSendOwnership, anthropicPhysicalSendOwnershipIsCurrent,
  type AnthropicPhysicalSendOwnership } from "./anthropic-send-ownership";

const responseCredentials = new WeakMap<Response, AnthropicPhysicalSendOwnership & { providerAccountUuid?: string; checkProviderUuid: boolean; rateLimitKind?: AnthropicRateLimitKind }>();
type RetryState = { firstAccountId: string; sameAccount: boolean; detour: boolean };
const retryStatesByInstance = new Map<AnthropicInstanceId, WeakMap<object, RetryState>>();
const strikeCountedRequests = new WeakMap<object, Set<string>>();
const moveCountedRequests = new WeakMap<object, Set<string>>();
const verdicts = new WeakMap<Response, Promise<boolean>>();
registerProviderResponseProvenance(responseCredentials);
registerProviderResponseProvenance(verdicts);
/**
 * Anthropic's code for a 403 refusing subscription OAuth for the account's organization, recorded on
 * 2026-12-05 with `permission_error` and "OAuth authentication is currently not allowed for this
 * organization". Claude Code shows it as "Your organization has disabled Claude subscription access".
 */
const ORG_OAUTH_REFUSED_CODE = "oauth_not_allowed_for_organization";

/** Legacy compatibility only; physical callers must capture ownership before fetch and use ForSend. */
export function bindAnthropicRefusalCredential(response: Response, snapshot: OAuthAccessSnapshot, providerAccountUuid?: string): void {
  const owner = captureAnthropicPhysicalSendOwnership(snapshot);
  if (!owner) { responseCredentials.delete(response); return; }
  if (arguments.length >= 3) bindAnthropicRefusalCredentialForSend(response, owner, providerAccountUuid);
  else bindAnthropicRefusalCredentialForSend(response, owner);
}

/** True when a 429 was settled on one pool account (cooldown, pause, steer, family reject, or request-scoped refusal). */
export function isAnthropicAccountScoped429(
  instance: AnthropicInstanceId,
  accountId: string,
  response?: Response,
  modelId?: string,
  now = Date.now(),
): boolean {
  if (anthropicRoutingFor(instance).getAnthropicAccountHealthSnapshot(accountId)) return true;
  const ratePolicy = anthropicRatePolicyFor(instance);
  if (ratePolicy.anthropicRatePauseUntil(accountId, now) !== undefined
    || ratePolicy.anthropicSteerUntil(accountId, now) !== undefined) return true;
  if (modelId && anthropicModelQuotaFor(instance).anthropicFamilyRejected(accountId, modelId, now)) return true;
  if (response?.status !== 429) return false;
  const sent = responseCredentials.get(response);
  return !!sent && sent.provider === instance && sent.accountId === accountId
    && (sent.rateLimitKind === "request-scoped-unknown" || sent.rateLimitKind === "family-quota");
}

/** Retain the pre-send owner even when stale; binding a returned response cannot renew its authority. */
export function bindAnthropicRefusalCredentialForSend(response: Response, owner: AnthropicPhysicalSendOwnership, providerAccountUuid?: string): void {
  const rateLimitKind = response.status === 429 ? classifyAnthropic429(response.headers) : undefined;
  responseCredentials.set(response, Object.freeze({ ...owner, providerAccountUuid, checkProviderUuid: arguments.length >= 3, rateLimitKind }));
  if (!response.ok && response.status < 500) return;
  if (!anthropicRefusalCredentialIsCurrent(response, owner.provider, owner.accountId)) return;
  if (!response.ok) {
    // The one 5xx site (native Messages, Responses and sidecar sends all bind here): a sibling failing the chat releases its proposal.
    if (owner.sessionKey) anthropicSessionMovesFor(owner.provider).cancel(owner.sessionKey, owner.accountId);
    return;
  }
  anthropicRatePolicyFor(owner.provider).noteAnthropicRateSuccess(owner.accountId);
  // The one 2xx site: a chat's proposed move off a refusing account is settled by the account that answered it.
  const move = owner.sessionKey ? anthropicSessionMovesFor(owner.provider).served(owner.sessionKey, owner.accountId, Date.now(), owner.startedAt) : undefined;
  const routing = anthropicRoutingFor(owner.provider);
  if (move) routing.moveAnthropicSessionAffinity(owner.sessionKey, move.from, move.to, move.resetGeneration);
  if (owner.sessionKey) routing.confirmAnthropicSessionAffinity(owner.sessionKey, owner.accountId, Date.now(), owner.model);
}

/** Preserve the original send proof across internal error normalization, without renewing it. */
export function carryAnthropicRefusalCredential(source: Response, target: Response): void {
  const sent = responseCredentials.get(source);
  if (sent) responseCredentials.set(target, sent);
}

/** Recheck after body consumption: a late refusal cannot acquire a replacement login's authority. */
export function anthropicRefusalCredentialIsCurrent(response: Response, instance: AnthropicInstanceId, accountId: string): boolean {
  const sent = responseCredentials.get(response);
  if (!sent || sent.provider !== instance || sent.accountId !== accountId
    || !anthropicPhysicalSendOwnershipIsCurrent(sent)) return false;
  const row = getAccountCredentialWithStatus(instance, accountId);
  return !!row && !row.paused && !row.needsReauth
    && (!sent.checkProviderUuid || row.credential.accountId === sent.providerAccountUuid);
}

async function isRevokedOAuthToken(response: Response, signal?: AbortSignal, decodeBody?: BoundedBodyOptions["decodeBody"]): Promise<boolean> {
  if (response.status !== 401) return false;
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true, decodeBody });
    if (!body.displaySafe || body.truncated) return false;
    const payload: unknown = JSON.parse(body.text);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || !("type" in payload) || payload.type !== "error" || !("error" in payload)) return false;
    const error = payload.error;
    return !!error && typeof error === "object" && !Array.isArray(error)
      && "type" in error && error.type === "authentication_error"
      && "message" in error && error.message === "OAuth access token has been revoked."
      && (!("code" in error) || error.code == null);
  } catch { return false; }
}

async function isAccountRefusal(response: Response, signal?: AbortSignal, decodeBody?: BoundedBodyOptions["decodeBody"]): Promise<boolean> {
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true, decodeBody });
    if (!body.displaySafe || body.truncated) return false;
    const payload: unknown = JSON.parse(body.text);
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("error" in payload)) return false;
    const error = payload.error;
    if (!error || typeof error !== "object" || Array.isArray(error) || !("type" in error) || !("message" in error)
      || typeof error.message !== "string") return false;
    // Whole-message patterns: request-policy/model/resource refusals and quoted diagnostics
    // must not acquire account authority merely by containing entitlement keywords.
    if ("code" in error && error.code != null
      && (typeof error.code !== "string" || !["subscription_required", "insufficient_quota", "permission_denied", "oauth_org_not_allowed", ORG_OAUTH_REFUSED_CODE].includes(error.code))) return false;
    // The organization refuses subscription OAuth (a lapsed renewal reads the same): an account-scoped verdict.
    if (error.type === "oauth_org_not_allowed" || ("code" in error && error.code === "oauth_org_not_allowed")) return true;
    // Anthropic's code names the organization, but a contradictory type keeps it terminal.
    if ("code" in error && error.code === ORG_OAUTH_REFUSED_CODE) return error.type === "permission_error";
    const message = error.message.trim();
    if (error.type === "permission_error" && /^(?:Your account does not have access to Claude Code|Your (?:Claude )?subscription (?:has expired|is (?:expired|inactive))|Your account does not have an active subscription|OAuth authentication is (?:currently )?not allowed for this organi[sz]ation)[.!]?$/i.test(message)) return true;
    return (error.type === "billing_error" || error.type === "permission_error")
      && /^Your credit balance is too low to access the Anthropic API\.(?: Please go to Plans & Billing to upgrade or purchase credits\.)?$/i.test(message);
  } catch {
    // Malformed, over-limit, interrupted and unreadable error bodies are never authority.
    return false;
  }
}

/** The account-refusal verdict a settlement already read for this response; false when none read it. */
export function anthropicAccountRefusalVerdict(response: Response): Promise<boolean> {
  return verdicts.get(response) ?? Promise.resolve(false);
}

export async function rotateAnthropicAccountOnResponseForInstance(
  instance: AnthropicInstanceId,
  response: Response,
  options: {
    config: OcxConfig;
    accountId: string;
    model?: string;
    sessionKey?: string | null;
    decision?: AnthropicRouteDecision | null;
    signal?: AbortSignal;
    canRetry: boolean;
    /** Only for an upstream response received with decompression disabled. */
    decodeBody?: BoundedBodyOptions["decodeBody"];
    /** Shared by main, continuation and sidecar consumers of one logical request. */
    requestKey?: object;
    /** Shared across combo attempts of one request so strike tallies count at most once per account. */
    strikeRequestKey?: object;
    allow429Recovery?: boolean;
    allowAccountRefusal?: boolean;
    /** Applies to alternate ranking only; the shared same-account throttle remains allowed. */
    excludedAccountIds?: ReadonlySet<string>;
    /** Native dispatch re-reads operator policy after asynchronous classification/waits. */
    currentDecision?: () => AnthropicRouteDecision | null;
  },
): Promise<string | null> {
  if (options.signal?.aborted || isNonReplayableResponse(response)
    || configuredAnthropicInstance(options.config, instance) !== instance) return null;
  const sent = responseCredentials.get(response);
  if (!sent || sent.provider !== instance || sent.accountId !== options.accountId) return null;
  const ratePolicy = anthropicRatePolicyFor(instance);
  if (response.ok) return null;
  const routing = anthropicRoutingFor(instance);
  // The route as it stands now: native dispatch re-reads operator policy after each wait.
  const routeNow = () => options.currentDecision ? options.currentDecision() : options.decision ?? null;
  const { pauseAnthropicRateAdmission, anthropicRatePauseUntil, anthropicSteerUntil, recordAnthropicRateRefusal } = ratePolicy;
  const { recordAnthropicAccountRefusal, rotateAnthropicAccountOnRefusal,
    hasAnthropicFailoverQuorum, isAnthropicAccountPoolEnabled, pickAlternateAnthropicAccount } = routing;
  if (wasAccountAutoPaused(response)) {
    routing.clearAnthropicSessionAffinityForAccount(sent.accountId);
    if (!options.canRetry || options.signal?.aborted) return null;
    return pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(),
      routeNow(), options.model, options.excludedAccountIds);
  }
  const ownedCurrent = () => {
    if (configuredAnthropicInstance(options.config, instance) !== instance
      || !anthropicPhysicalSendOwnershipIsCurrent(sent)) return undefined;
    const row = getAccountCredentialWithStatus(instance, sent.accountId);
    return row && !row.needsReauth && row.credential.access === sent.accessToken
      && credentialGeneration(row.credential) === sent.generation
      && (!sent.checkProviderUuid || row.credential.accountId === sent.providerAccountUuid) ? row : undefined;
  };
  if (response.status === 401) {
    if (options.allowAccountRefusal === false) return null;
    let verdict = verdicts.get(response);
    if (!verdict) { verdict = isRevokedOAuthToken(response, options.signal, options.decodeBody); verdicts.set(response, verdict); }
    if (!await verdict || options.signal?.aborted || !ownedCurrent()) return null;
    options.currentDecision?.();
    let marked: false | "marked" | "already";
    try {
      marked = await markAccountNeedsReauthIfGeneration(instance, sent.accountId, sent.generation, undefined, undefined, store => {
        const row = store[instance]?.accounts.find(account => account.id === sent.accountId);
        return !options.signal?.aborted && configuredAnthropicInstance(options.config, instance) === instance
          && anthropicPhysicalSendOwnershipIsCurrent(sent, store)
          && (!sent.checkProviderUuid || row?.credential.accountId === sent.providerAccountUuid);
      });
    } catch { return null; }
    if (marked === "marked") {
      logOAuthEvent("level=warn Anthropic request refused; account needs reauth", {
        provider: instance, accountId: sent.accountId, cause: "access_token_revoked", httpStatus: 401,
      });
    }
    if (!marked || configuredAnthropicInstance(options.config, instance) !== instance
      || !anthropicPhysicalSendOwnershipIsCurrent(sent)) return null;
    routing.clearAnthropicSessionAffinityForAccount(sent.accountId);
    if (!options.canRetry || options.signal?.aborted) return null;
    const decision = options.currentDecision ? options.currentDecision() : options.decision ?? null;
    return pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), decision, options.model, options.excludedAccountIds);
  }
  if (response.status === 429) {
    const current = ownedCurrent();
    if (!current) return null;
    if (options.sessionKey) anthropicSessionMovesFor(instance).cancel(options.sessionKey, sent.accountId);
    const decision = options.currentDecision ? options.currentDecision() : options.decision ?? null;
    const kind = classifyAnthropic429(response.headers);
    if (kind === "family-quota" && anthropicModelFamily(options.model) === "Fable") {
      const beganOn = options.requestKey ? retryStatesByInstance.get(instance)?.get(options.requestKey)?.firstAccountId : undefined;
      const releaseFableUnconfirmed = () => {
        if (!options.sessionKey) return;
        routing.releaseUnconfirmedAnthropicSessionAffinity(options.sessionKey, sent.accountId);
        if (beganOn && beganOn !== sent.accountId) routing.releaseUnconfirmedAnthropicSessionAffinity(options.sessionKey, beganOn);
      };
      if (!options.canRetry || options.allow429Recovery === false) {
        releaseFableUnconfirmed();
        return null;
      }
      const alternate = pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), decision, options.model, options.excludedAccountIds);
      if (!alternate) releaseFableUnconfirmed();
      return alternate;
    }
    if (kind !== "shared-quota") {
      if (!isAnthropicAccountPoolEnabled(options.config) && !hasAnthropicFailoverQuorum() && !current.paused) return null;
      const now = Date.now();
      const parsedDelay = anthropicRetryAfterMs(response.headers.get("retry-after"), now);
      // One request supplies one strike per account, however many of its sends are refused.
      const strikeKey = options.strikeRequestKey ?? options.requestKey;
      const countStrike = !strikeKey
        || !(strikeCountedRequests.get(strikeKey)?.has(sent.accountId));
      if (strikeKey && countStrike) {
        let seen = strikeCountedRequests.get(strikeKey);
        if (!seen) { seen = new Set(); strikeCountedRequests.set(strikeKey, seen); }
        seen.add(sent.accountId);
      }
      const alternate = pickAlternateAnthropicAccount(options.config, sent.accountId, now, decision, options.model, options.excludedAccountIds);
      if (options.allow429Recovery === false) {
        if (kind === "transient-rate") pauseAnthropicRateAdmission(sent.accountId, now + (parsedDelay ?? ANTHROPIC_SHORT_RETRY_MS));
        return null;
      }
      // A refusal is evidence about the request it answered. Every other session bound to this
      // account is still being served by it, and moving one costs its whole prompt cache and its
      // earlier thinking, so no number of these refusals releases the account's other bindings.
      // A repeat of a headerless refusal steers new sessions to a sibling and leaves the account serving the
      // sessions bound to it; a stated delay pauses admission for everyone. On 2026-11-30 the release on a
      // second consecutive refusal moved up to five bystander sessions per 429 and they re-read 21.4 million
      // tokens uncached in four hours.
      const strike = countStrike
        ? recordAnthropicRateRefusal(sent.accountId, now, {
          kind,
          minPauseMs: parsedDelay ?? (kind === "transient-rate" ? ANTHROPIC_SHORT_RETRY_MS : 0),
        })
        : undefined;
      if (!countStrike && parsedDelay !== undefined) pauseAnthropicRateAdmission(sent.accountId, now + parsedDelay);
      const repeated = (strike?.strikes ?? 1) >= 2;
      // A session leaves its account only on its own evidence: its second refused request here
      // inside the detour grace window. One request counts once, like the account's strike, and a
      // later send of that request reads the same tally. A refusal with no sibling to move to is not
      // counted: it would outlive the moment and owe a move later on one refusal. The move is only
      // proposed, where this request has no same-account retry left; the sibling's 2xx applies it.
      const sessionKey = options.sessionKey;
      const moveKey = strikeKey && sessionKey ? `${sent.accountId}\0${sessionKey}` : null;
      const countMove = !!alternate && (!strikeKey || !moveKey || !moveCountedRequests.get(strikeKey)?.has(moveKey));
      if (strikeKey && moveKey && countMove) {
        let seenMoves = moveCountedRequests.get(strikeKey);
        if (!seenMoves) { seenMoves = new Set(); moveCountedRequests.set(strikeKey, seenMoves); }
        seenMoves.add(moveKey);
      }
      const refuseSession = (counted: boolean, to?: string): boolean => !!sessionKey && anthropicSessionMovesFor(instance).refused({
        sessionKey, accountId: sent.accountId, now, resetGeneration: routing.affinityResetGeneration(), counted, to,
      });
      const moveOwed = refuseSession(countMove);
      const beganOn = options.requestKey ? retryStatesByInstance.get(instance)?.get(options.requestKey)?.firstAccountId : undefined;
      const releaseCold = () => { if (sessionKey) routing.releaseUnconfirmedAnthropicSessionAffinity(sessionKey, beganOn ?? sent.accountId); };
      if (!options.canRetry) {
        releaseCold();
        const route = decision ? `route:#${decision.position} ` : "";
        // Never back to the account this request began on: after a detour that account just refused it.
        if (moveOwed && alternate && alternate !== beganOn) {
          refuseSession(false, alternate);
          console.warn(`[${instance}-pool] ${route}429 (${kind}) on ${formatAnthropicAccountOrdinal(sent.accountId)} twice for one session;`
            + ` moving that session to ${formatAnthropicAccountOrdinal(alternate)} once it serves it`);
        }
        const holdUntil = strike?.pauseUntil ?? strike?.steerUntil;
        if (holdUntil) {
          const account = formatAnthropicAccountOrdinal(sent.accountId);
          console.warn(`[${instance}-pool] ${route}${repeated ? "repeated " : ""}429 (${kind}) on ${account}; ${strike?.steerUntil
            ? `steering new sessions away from ${account} for` : "pausing"} ${Math.max(1, Math.ceil((holdUntil - now) / 1000))}s`);
        }
        return null;
      }
      if (!options.requestKey) { releaseCold(); return null; }
      const delay = parsedDelay ?? ANTHROPIC_SHORT_RETRY_MS;
      let retryStates = retryStatesByInstance.get(instance);
      if (!retryStates) { retryStates = new WeakMap(); retryStatesByInstance.set(instance, retryStates); }
      let state = retryStates.get(options.requestKey);
      if (!state) { state = { firstAccountId: sent.accountId, sameAccount: false, detour: false }; retryStates.set(options.requestKey, state); }
      // A concurrent committed selection may have moved the same-account proposal.
      if (state.firstAccountId !== sent.accountId) state.detour = true;
      const wait = Math.max(delay, (anthropicRatePauseUntil(sent.accountId) ?? now) - now);
      // A steered account is refusing repeatedly (bystander successes may have reset this request's strike count):
      // the resend goes to the sibling, not back to the account that just refused it.
      const steered = anthropicSteerUntil(sent.accountId, now) !== undefined;
      if (!state.sameAccount && wait <= ANTHROPIC_MAX_INLINE_THROTTLE_MS && !current.paused && !steered) {
        state.sameAccount = true;
        // Millisecond rounding can wake just before this deadline; later extensions still bind.
        const retryAt = now + wait;
        try { await sleepWithAbort(wait, options.signal); } catch { releaseCold(); return null; }
        const live = ownedCurrent();
        if (!live || live.paused || live.needsReauth || options.signal?.aborted
          || credentialGeneration(live.credential) !== sent.generation
          || sent.checkProviderUuid && live.credential.accountId !== sent.providerAccountUuid
          || anthropicRatePauseUntil(sent.accountId, Math.max(Date.now(), retryAt))) { releaseCold(); return null; }
        options.currentDecision?.();
        return sent.accountId;
      }
      // A session on its own second refused request leaves even when other sessions' successes reset the account's strikes.
      if ((kind === "transient-rate" || repeated || steered || moveOwed) && !state.detour) {
        state.detour = true;
        const detour = pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), routeNow(), options.model, options.excludedAccountIds);
        // The session's own second refusal proposes its move; any other detour keeps its binding for the next turn.
        if (moveOwed && detour) refuseSession(false, detour);
        if (detour && repeated) {
          console.warn(
            `[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}repeated 429 (${kind}) on ${formatAnthropicAccountOrdinal(sent.accountId)};`
            + ` moving to ${formatAnthropicAccountOrdinal(detour)}`,
          );
        }
        if (!detour) releaseCold();
        return detour;
      }
      // This request has no resend left; the session it belongs to still starts its next turn on a sibling,
      // never on the account this request began on (Responses callers pass no excludedAccountIds).
      if (moveOwed && alternate && alternate !== state.firstAccountId) refuseSession(false, alternate);
      releaseCold();
      return null;
    }
    if (options.allow429Recovery === false) {
      options.currentDecision?.();
      if (options.sessionKey) routing.releaseUnconfirmedAnthropicSessionAffinity(options.sessionKey, sent.accountId);
      recordAnthropicAccountRefusal(options.config, options.accountId, 429, response.headers.get("retry-after"), Date.now(), response.headers);
      return null;
    }
  } else {
    if (response.status !== 403 || options.allowAccountRefusal === false) return null;
    let verdict = verdicts.get(response);
    if (!verdict) {
      verdict = isAccountRefusal(response, options.signal, options.decodeBody);
      verdicts.set(response, verdict);
    }
    if (!await verdict || options.signal?.aborted) return null;
    // A late refusal must not cool a new credential stored while its body was being read.
    const current = ownedCurrent();
    if (!current || current.paused || current.needsReauth || credentialGeneration(current.credential) !== sent.generation
      || sent.checkProviderUuid && current.credential.accountId !== sent.providerAccountUuid) return null;
  }
  const decision = routeNow();
  const status = response.status === 429 ? 429 : 403;
  if (!options.canRetry) {
    if (options.sessionKey) routing.releaseUnconfirmedAnthropicSessionAffinity(options.sessionKey, sent.accountId);
    recordAnthropicAccountRefusal(options.config, options.accountId, status,
      response.headers.get("retry-after"), Date.now(), response.headers);
    return null;
  }
  const rotated = rotateAnthropicAccountOnRefusal(options.config, options.accountId, status,
    response.headers.get("retry-after"), options.sessionKey, Date.now(), response.headers, decision, options.model, options.excludedAccountIds);
  if (!rotated && options.sessionKey) {
    const beganOn = options.requestKey ? retryStatesByInstance.get(instance)?.get(options.requestKey)?.firstAccountId : undefined;
    routing.releaseUnconfirmedAnthropicSessionAffinity(options.sessionKey, beganOn ?? sent.accountId);
  }
  return rotated;
}

/** Compatibility entrypoint: legacy consumers always recover inside the primary pool. */
export function rotateAnthropicAccountOnResponse(
  response: Response,
  options: Parameters<typeof rotateAnthropicAccountOnResponseForInstance>[2],
): Promise<string | null> {
  return rotateAnthropicAccountOnResponseForInstance("anthropic", response, options);
}
