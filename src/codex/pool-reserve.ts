import type { OcxConfig } from "../types";
import type { OcxRuntimeProviderConfig } from "./auth-context-provider";
import type { CodexAccountUnusableReason, CodexAccountUsabilityOptions } from "./account-usability";
import { codexUsageLimitResetAt } from "./account-credit-use";
import { NATIVE_RESERVE_MODEL } from "./catalog/native-models";
import { getAccountQuota } from "./quota";
import { POOL_RESERVE_LABEL as LABEL, resetAtToMs, type StoredAccountQuota, type WhamUsageResponse } from "./quota-types";
import { grantsReserve, reserveLimits } from "./reserve-availability";
import { codexAccountSelectionBlock, getEligiblePoolAccounts, isCodexAccountSelectable, shouldFailover } from "./routing/selection";
import { peekConversationStateIssuer, peekConversationStateStoredIssuerAccount, CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER, deleteThreadAffinity, getThreadAffinity, isThreadAffinityExpired, isThreadAffinityGenerationLive, poolMoveCauseForRelease, type CodexAffinityDecision, type CodexAffinityReason, type CodexPoolMove } from "./routing/thread-affinity";
import { isCodexAccountGenerationLive } from "./account-store";
import { hasUnrecoveredCodexQuotaRefusal, scopedHealthFor, type CodexQuotaScope } from "./routing/health-store";
import { canTryUnknownCodexReserve, releaseStaleReserveBackoff } from "./routing/probe-lease";
import { CODEX_QUOTA_PROBE_INTERVAL_MS, CODEX_RESERVE_EVIDENCE_TTL_MS, isReserveRefusalHeld } from "./routing/cooldown-math";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers-destination";

export const POOL_RESERVE_UNAVAILABLE_MESSAGE = "No Codex pool account can serve Luna Reserve right now; nothing was sent.";
/** The one model whose ChatGPT pool seats can hold a separate Reserve window. */
export const modelHasPoolReserve = (modelId: unknown): boolean => modelId === "gpt-6-luna";
/** Request-local capacity for a native Luna leg: Reserve or nothing, or ordinary Luna without ever consulting Reserve. */
export type PoolCapacityIntent = "reserve-only" | "ordinary-only" | "included-only" | "owner-only";
export const permitsPoolWireModel = (intent: PoolCapacityIntent | undefined, wireModel: string | undefined): boolean =>
  intent !== "reserve-only" || wireModel === NATIVE_RESERVE_MODEL;
// Keep reported grants and served evidence for the same six-hour window as refusals.
export const POOL_RESERVE_FRESHNESS_MS = CODEX_RESERVE_EVIDENCE_TTL_MS;

/** Only a capability-aware WHAM read grants or retracts this independently timed window. */
function poolReserveWindows(
  data: WhamUsageResponse, existing: StoredAccountQuota | null, observedAt: number,
): NonNullable<StoredAccountQuota["customWindows"]> {
  const windows = (existing?.customWindows ?? []).filter(window => window.label !== LABEL);
  const window = grantsReserve(data) ? reserveLimits(data)[0]?.rate_limit?.primary_window : undefined;
  if (window && typeof window.used_percent === "number" && Number.isFinite(window.used_percent)
    && window.used_percent >= 0 && typeof window.reset_at === "number" && Number.isFinite(window.reset_at)
    && resetAtToMs(window.reset_at) > observedAt) {
    windows.push({ label: LABEL, percent: window.used_percent, resetAt: window.reset_at, observedAt });
  }
  return windows;
}

/** Even a window-less non-granting WHAM response must retract a previously stored grant. */
export function withPoolReserveQuota(
  data: WhamUsageResponse, quota: Omit<StoredAccountQuota, "updatedAt"> | null,
  existing: StoredAccountQuota | null, observedAt: number,
): Omit<StoredAccountQuota, "updatedAt"> | null {
  const customWindows = poolReserveWindows(data, existing, observedAt);
  const granted = customWindows.some(window => window.label === LABEL);
  // Only a grant or a retraction writes the list: a present list replaces the stored one on merge.
  if (!granted && !existing?.customWindows?.some(window => window.label === LABEL)) return quota;
  return { ...quota, customWindows };
}

/** A stored window remains distinct from a seat whose Reserve grant was never reported. */
export function holdsPoolReserveWindow(accountId: string): boolean {
  return getAccountQuota(accountId)?.customWindows?.some(window => window.label === LABEL) === true;
}

export function hasFreshPoolReserve(accountId: string, now = Date.now()): boolean {
  return getAccountQuota(accountId)?.customWindows?.some(window => window.label === LABEL
    && Number.isFinite(window.percent) && window.percent >= 0 && window.percent < 100
    && typeof window.resetAt === "number" && Number.isFinite(window.resetAt) && resetAtToMs(window.resetAt) > now
    && typeof window.observedAt === "number" && window.observedAt <= now
    && now - window.observedAt <= POOL_RESERVE_FRESHNESS_MS) === true;
}

/**
 * Whether a seat may be offered Luna Reserve: a fresh reported grant, or no Reserve window at all.
 * ChatGPT serves `gpt-reserve` to seats whose usage response never lists a grant (openai/codex#40939),
 * so an unreported seat is tried and the upstream stays the entitlement authority. A stored window
 * that is exhausted, elapsed or stale is evidence against Reserve and keeps the seat out.
 */
export function hasVerifiedPoolReserve(accountId: string, now: number): boolean {
  if (hasFreshPoolReserve(accountId, now)) return true;
  if (holdsPoolReserveWindow(accountId)) return false;
  const success = scopedHealthFor(accountId, "reserve")?.reserveSuccess;
  return success !== undefined && success.at <= now && now - success.at <= POOL_RESERVE_FRESHNESS_MS
    && isCodexAccountGenerationLive(accountId, success.credentialGeneration);
}

function poolReserveOfferable(accountId: string, now: number): boolean {
  return hasFreshPoolReserve(accountId, now) || !holdsPoolReserveWindow(accountId);
}

/** A selected Reserve request must fail closed on a stored exhausted or stale window, even if credits could otherwise serve. */
export function poolReserveHoldResetAt(accountId: string, now = Date.now()): number | undefined {
  if (poolReserveOfferable(accountId, now)) return undefined;
  return now + 60_000;
}

// Request placement never waits for a fresh quota read: exhausted seats holding a Reserve window
// are refreshed every five minutes, and other exhausted seats every fifteen. A stale window is skipped.

export const poolReserveRefusalHeld = (accountId: string, now: number): boolean =>
  isReserveRefusalHeld(accountId, scopedHealthFor(accountId, "reserve"), now);

function reserveSeatEvidence(account: NonNullable<OcxConfig["codexAccounts"]>[number], now: number, pinned: boolean) {
  const { id } = account;
  releaseStaleReserveBackoff(id, account.plan, now);
  if (poolReserveRefusalHeld(id, now)) return;
  if (codexUsageLimitResetAt(getAccountQuota(id), account.plan, now) === undefined
    || scopedHealthFor(id, "reserve")?.probeLeaseId !== undefined) return;
  if (pinned ? hasFreshPoolReserve(id, now) : hasVerifiedPoolReserve(id, now)) return "verified";
  if (!pinned && !holdsPoolReserveWindow(id) && canTryUnknownCodexReserve(id, now)) return "unknown";
}

/** Bound Reserve walk wall-clock deadline so a hung upstream cannot stall a single request indefinitely. */
export const MAX_RESERVE_WALK_DEADLINE_MS = 15_000;

/** Freeze membership, not entitlement: the picker rechecks these seats before every move. */
export interface PoolReserveWalk { remaining: Set<string>; movesSent: number; transientRetries: number; hasHeldSeat: boolean }
export function createPoolReserveWalk(config: OcxConfig, now = Date.now()): PoolReserveWalk {
  const seats = new Set<string>();
  let hasHeldSeat = false;
  for (const account of config.codexAccounts ?? []) {
    if (reserveSeatEvidence(account, now, false)) seats.add(account.id);
    if (hasHeldSeat || codexUsageLimitResetAt(getAccountQuota(account.id), account.plan, now) === undefined) continue;
    const health = scopedHealthFor(account.id, "reserve");
    const unreported = !holdsPoolReserveWindow(account.id);
    const held = health && ((health.cooldownUntil ?? 0) > now || (health.quotaAvoidUntil ?? 0) > now
      || poolReserveRefusalHeld(account.id, now)
      || (unreported && health.lastProbeAt !== undefined && now - health.lastProbeAt < CODEX_QUOTA_PROBE_INTERVAL_MS));
    if (held && (unreported || hasFreshPoolReserve(account.id, now))) {
      hasHeldSeat = isCodexAccountSelectable(config, account.id, now, undefined, { poolCapacity: "reserve", modelEligibleAccountIds: new Set([account.id]) });
    }
  }
  const options: CodexAccountUsabilityOptions = { poolCapacity: "reserve", modelEligibleAccountIds: seats };
  for (const id of seats) if (!isCodexAccountSelectable(config, id, now, "reserve", options)) seats.delete(id);
  return { remaining: seats, movesSent: 0, transientRetries: 0, hasHeldSeat };
}

/**
 * Every Luna request goes first to Reserve on a seat whose included usage is spent. Only when no
 * such seat can serve Reserve does it use Luna on a seat that still has included usage. A soft
 * thread binding to an included seat does not outrank Reserve, and a seat whose Reserve scope is
 * cooling from a refusal is skipped by the same selection. Selection keeps its pause, credential,
 * health, affinity and priority policies.
 */
export function poolLunaReserveSelection(
  config: OcxConfig, modelId: string | undefined, quotaScope: CodexQuotaScope | undefined,
  options: CodexAccountUsabilityOptions, excludeId?: string, affinityKey?: string, now = Date.now(),
  pinnedAccountId?: string, verifiedOnly = false, intent?: PoolCapacityIntent, remainingReserveSeats?: ReadonlySet<string>,
): { options: CodexAccountUsabilityOptions; quotaScope: CodexQuotaScope | undefined; reserve: boolean; discovery?: boolean; servingAccountId?: string; releasedAffinity?: ReleasedReserveAffinity } {
  const needsIssuer = intent === "owner-only" && !pinnedAccountId && !options.modelEligibleAccountIds;
  if ((needsIssuer || (options.retainAccountForUploadedFiles && affinityKey)) && modelHasPoolReserve(modelId)) {
    const issuer = affinityKey ? peekConversationStateIssuer(affinityKey, now) : undefined;
    const owner = issuer === CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER
      ? (!needsIssuer && affinityKey ? peekConversationStateStoredIssuerAccount(affinityKey) : undefined) : issuer;
    if (owner || needsIssuer) options = { ...options, modelEligibleAccountIds: new Set(
      owner && (!options.modelEligibleAccountIds || options.modelEligibleAccountIds.has(owner)) ? [owner] : [],
    ) };
  }
  const unchanged = { options, quotaScope, reserve: false };
  if (intent === "included-only") return { ...unchanged, options: { ...options, poolCapacity: "included" } };
  if (!modelHasPoolReserve(modelId) || intent === "ordinary-only") return unchanged;
  // A pin cannot move after a refusal, so it is offered Reserve only on a fresh reported grant.
  const verified = new Set<string>();
  const unknown = new Set<string>();
  for (const account of config.codexAccounts ?? []) {
    const { id } = account;
    if (id === excludeId || (remainingReserveSeats && !remainingReserveSeats.has(id))
      || (pinnedAccountId !== undefined && id !== pinnedAccountId)
      || (options.modelEligibleAccountIds && !options.modelEligibleAccountIds.has(id))) continue;
    const evidence = reserveSeatEvidence(account, now, pinnedAccountId !== undefined);
    if (evidence === "verified") verified.add(id);
    else if (!verifiedOnly && evidence === "unknown") unknown.add(id);
  }
  const reserveOptions: CodexAccountUsabilityOptions = { ...options, modelEligibleAccountIds: verified, poolCapacity: "reserve" };
  // An operator pin keeps its seat; it only chooses between that seat's own Reserve and the unchanged request.
  if (pinnedAccountId !== undefined) {
    if (verified.size === 0 && unknown.size === 0 && !verifiedOnly) return unchanged;
    return isCodexAccountSelectable(config, pinnedAccountId, now, "reserve", reserveOptions)
      ? { options: reserveOptions, quotaScope: "reserve", reserve: true } : unchanged;
  }
  let releasedAffinity: ReleasedReserveAffinity | undefined;
  // A thread already served by Reserve keeps its seat while that seat can still serve it.
  const serving = affinityKey === undefined ? undefined : getThreadAffinity(affinityKey, "reserve");
  if (serving && !isThreadAffinityExpired(serving, now) && isThreadAffinityGenerationLive(serving)) {
    const id = serving.accountId;
    const success = scopedHealthFor(id, "reserve")?.reserveSuccess;
    const discovery = unknown.has(id) && success !== undefined && success.at <= now
      && isCodexAccountGenerationLive(id, success.credentialGeneration);
    const ownerOptions = { ...reserveOptions, modelEligibleAccountIds: new Set([id]) };
    const quotaRefused = hasUnrecoveredCodexQuotaRefusal(id, "reserve");
    const failoverReady = shouldFailover(config, id, now);
    if ((verified.has(id) || discovery) && isCodexAccountSelectable(config, id, now, "reserve", ownerOptions)
      && !quotaRefused && !failoverReady) {
      return { options: ownerOptions, quotaScope: "reserve", reserve: true, discovery, servingAccountId: id };
    }
    const refusalHeld = poolReserveRefusalHeld(id, now);
    const block = codexAccountSelectionBlock(config, id, now, "reserve", ownerOptions);
    const callerFiltered = verifiedOnly
      || id === excludeId
      || (remainingReserveSeats !== undefined && !remainingReserveSeats.has(id))
      || (options.modelEligibleAccountIds !== undefined && !options.modelEligibleAccountIds.has(id));
    const probeLeased = scopedHealthFor(id, "reserve")?.probeLeaseId !== undefined;
    if (quotaRefused || refusalHeld || block !== undefined || failoverReady || (!callerFiltered && !probeLeased)) {
      const reason: CodexAffinityReason = quotaRefused || refusalHeld ? "quota_refusal" : block?.reason ?? "quota_headroom";
      const unusableReason = reason === "unusable" ? block?.unusableReason : undefined;
      const cause = poolMoveCauseForRelease(reason, failoverReady);
      releasedAffinity = {
        fromAccountId: id,
        reason,
        ...(unusableReason ? { unusableReason } : {}),
        ...(cause ? { poolMove: { fromAccountId: id, cause } } : {}),
      };
      deleteThreadAffinity(affinityKey!, "reserve");
    }
  }
  const withRelease = <T extends { options: CodexAccountUsabilityOptions; quotaScope: CodexQuotaScope | undefined; reserve: boolean; discovery?: boolean }>(result: T) =>
    releasedAffinity ? { ...result, releasedAffinity } : result;
  const reservePromotion = (): ReleasedReserveAffinity | undefined => {
    if (releasedAffinity || (serving && !isThreadAffinityExpired(serving, now) && isThreadAffinityGenerationLive(serving))
      || affinityKey === undefined || excludeId || quotaScope === undefined || quotaScope === "reserve") return releasedAffinity;
    const prior = getThreadAffinity(affinityKey, quotaScope);
    if (!prior || isThreadAffinityExpired(prior, now) || !isThreadAffinityGenerationLive(prior)) return undefined;
    const block = codexAccountSelectionBlock(config, prior.accountId, now, quotaScope, options);
    const reason: CodexAffinityReason = block?.reason ?? "quota_headroom";
    const unusableReason = reason === "unusable" ? block?.unusableReason : undefined;
    const cause = poolMoveCauseForRelease(reason, shouldFailover(config, prior.accountId, now));
    return cause ? {
      fromAccountId: prior.accountId,
      reason,
      ...(unusableReason ? { unusableReason } : {}),
      poolMove: { fromAccountId: prior.accountId, cause },
      kept: true,
    } : undefined;
  };
  const withReservePromotion = <T extends { options: CodexAccountUsabilityOptions; quotaScope: CodexQuotaScope | undefined; reserve: boolean; discovery?: boolean }>(result: T) => {
    const promotion = reservePromotion();
    return promotion ? { ...result, releasedAffinity: promotion } : result;
  };
  if (verified.size === 0 && unknown.size === 0 && !verifiedOnly) return withRelease(unchanged);
  if (verified.size > 0 && getEligiblePoolAccounts(config, excludeId, now, "reserve", reserveOptions).length > 0) {
    return withReservePromotion({ options: reserveOptions, quotaScope: "reserve", reserve: true });
  }
  const discoveryOptions = { ...reserveOptions, modelEligibleAccountIds: unknown };
  if (unknown.size > 0 && getEligiblePoolAccounts(config, excludeId, now, "reserve", discoveryOptions).length > 0) {
    return withReservePromotion({ options: discoveryOptions, quotaScope: "reserve", reserve: true, discovery: true });
  }
  const includedOnly: CodexAccountUsabilityOptions = { ...options, poolCapacity: "included" };
  return withRelease(getEligiblePoolAccounts(config, excludeId, now, quotaScope, includedOnly).length > 0
    ? { ...unchanged, options: includedOnly } : unchanged);
}

interface ReleasedReserveAffinity {
  fromAccountId: string;
  reason: CodexAffinityReason;
  unusableReason?: CodexAccountUnusableReason;
  poolMove?: CodexPoolMove;
  kept?: true;
}

/** Carry a released Reserve binding (or kept non-Reserve binding promoted to Reserve) onto the decision. */
export function withReleasedReserveAffinity(
  decision: CodexAffinityDecision | undefined,
  selected: string | null,
  released: ReleasedReserveAffinity | undefined,
): CodexAffinityDecision | undefined {
  if (!selected || !released || released.fromAccountId === selected || decision?.poolMove) return decision;
  return {
    move: released.kept ? "detour" : decision?.move === "new_bind" || decision?.move === "rebound" ? "rebound" : "cleared",
    reason: released.reason,
    ...(released.unusableReason ? { unusableReason: released.unusableReason } : {}),
    ...(released.poolMove ? { poolMove: released.poolMove } : {}),
  };
}

/** An alternate may have regained included quota or lost eligibility while its request was being built. */
export function liveReserveMoveSeat(config: OcxConfig, remaining: ReadonlySet<string>, id: string, now = Date.now()): boolean {
  if (!remaining.has(id)) return false;
  const seat = config.codexAccounts?.find(account => account.id === id);
  return seat !== undefined && !poolReserveRefusalHeld(id, now) && codexUsageLimitResetAt(getAccountQuota(id), seat.plan, now) !== undefined
    && isCodexAccountSelectable(config, id, now, "reserve", { poolCapacity: "reserve", modelEligibleAccountIds: remaining });
}

/** The shared Responses serialization feeds both HTTP and WebSocket dispatch. */
export function poolReserveWireBody<T>(body: T, provider: OcxRuntimeProviderConfig): T {
  const override = provider._codexAccountOverride;
  if (!override?.poolReserve || !isCanonicalOpenAiForwardProvider(provider)
    || !body || typeof body !== "object" || !("model" in body) || !modelHasPoolReserve(body.model)) return body;
  return { ...body, model: NATIVE_RESERVE_MODEL };
}
