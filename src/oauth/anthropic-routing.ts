import { clearAllAnthropicFamilyQuota, anthropicModelQuotaFor, anthropicModelFamily, formatPoolSeatProviderId, anthropicModelRankPercent, anthropicModelWeeklyPercent } from "./anthropic-model-quota";
/**
 * Opt-in Anthropic OAuth account pool (#294).
 *
 * Default OFF. When enabled:
 * - Sticky session affinity across requests that share a session key
 * - Shared-quota 429s and classified pre-output account 403s cool the sender and fail over
 * - Transient throttles preserve affinity; family refusals apply only to their model family
 * - New sessions use `strategy` (default quota): lowest known fiveHour usage (#493),
 *   round-robin, or fill-first — affinity still wins for bound sessions
 *
 * Intentionally narrower than the Codex pool: no mid-session quota rotation,
 * soft-avoid ladders, or probe leases. Anthropic OAuth is ToS-sensitive.
 *
 * Affinity survives restart in a private digest-only snapshot. Cooldown uses Retry-After when present, else
 * the reset time of whichever rate-limit window upstream reports as rejected, else a default
 * backoff. Classified entitlement/billing 403s use a ten-minute default cooldown.
 * Token refresh failures retain the existing store needsReauth policy.
 */
import {
  ANTHROPIC_RETRY_HINT_MARGIN_MS, clearAllAnthropicRatePauses, anthropicRatePolicyFor, classifyAnthropic429,
  anthropicRetryAfterMs, delayUntil, parseRateLimitReset, parseRetryAfterMs, rejectedQuotaWindowsIn, rejectedWindowResetsIn, rejectedWindowsResetAt,
  anthropicHealthMatchesCredential, mergeAnthropicRelayedQuotaHold, projectAnthropicQuotaHold, pruneAnthropicOpenQuotaWindows, recoverableQuotaWindows,
  type AnthropicAccountHealthEntry, type AnthropicQuotaHoldSnapshot, type AnthropicQuotaWindow,
} from "./anthropic-rate-limit-policy";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { captureOAuthAccountSelection, commitOAuthAccountSelection, credentialGeneration, getAccountSet, getAccountCredential, getAccountCredentialWithStatus } from "./store";
import type { OAuthAccessSnapshot } from "./index";
import { getCachedProviderAccountQuota, hydrateAccountQuotaCache } from "../providers/quota/account-cache";
import { fallbackCodexAccountLogLabel } from "../codex/account-label";
import {
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  notePoolRotationFailure,
  notePoolRotationSuccess,
  pickRoundRobinAccount,
  peekRoundRobinAccount,
  seedPoolRotationAccount,
} from "../codex/pool-rotation";
import type { OcxAccountPoolQuotaWindow, OcxAccountPoolRotationStrategy, OcxConfig } from "../types";
import { sweepExpiredOnWrite } from "../lib/state-store-sweeper";
import { recordPoolSeatRelease } from "../lib/pool-seat-release";
import { retainedUtf8Bytes } from "../lib/admission";
import { resolveAnthropicModelRouteForInstance, routeCandidates, type AnthropicRouteDecision } from "./anthropic-model-routes";
import type { ProviderQuota } from "../providers/quota-types";
import { clearAllAnthropicCooldownGenerations, anthropicCooldownRecoveryFor } from "../providers/quota/anthropic-cooldown-recovery";
import { subscribeAccountSelections, subscribeOAuthAccountPauseChanges, subscribeOAuthAccountRoutingPolicyChanges, subscribeOAuthCredentialRotations } from "../lib/account-selection-events";
import { effectiveAnthropicAccountThresholdForInstance } from "./anthropic-account-threshold";

import type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";
import { configuredAnthropicInstance, isAnthropicInstanceId, type AnthropicInstanceId } from "../providers/anthropic-instance";
import { resolveAnthropicAccountPoolConfig } from "./anthropic-pool-config";
import { anthropicPoolKey } from "./pool-kernel";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { AnthropicSessionAffinityStore, anthropicAffinityDigest, AFFINITY_IDLE_TTL_MS, type AnthropicPoolMove } from "./anthropic-session-affinity-store";
export type { AnthropicPoolMove } from "./anthropic-session-affinity-store";
import { anthropicSessionMovesFor } from "./anthropic-session-moves";
import { anthropicAdmission, anthropicBindingSurvives, anthropicCooled, anthropicPausedOrHeld, anthropicPlacementCandidates, anthropicRecoverable, anthropicSteeredUntil, type AnthropicAccountHold, type AnthropicAdmission, type AnthropicAdmissionProbes, type AnthropicAdmissionQuery, type AnthropicCandidateAudience } from "./anthropic-admission";

/**
 * The read side of a `Headers` object, so a caller can pass the live upstream response's
 * headers without this module importing anything from the server layer -- and so a test can
 * hand it a plain `new Headers({...})`.
 */
export type AnthropicRateLimitHeaders = Pick<Headers, "get">;

/** Backoff only when upstream supplies no usable deadline. */
const DEFAULT_COOLDOWN_MS = 60_000;
const ACCOUNT_REFUSAL_COOLDOWN_MS = 10 * 60_000;
const MAX_AFFINITY_COMPONENT_BYTES = 512;
const UNKNOWN_USAGE_SCORE = 100;
const DEFAULT_AUTO_SWITCH_THRESHOLD = 80;
/**
 * The longest lifetime of an Anthropic prompt cache entry (`cache_control.ttl: "1h"`): a session idle
 * longer holds no cache on its account.
 * ponytail: not the session's own lifetime, so a five-minute session counts as cached for up to 55
 * minutes more; record the request's lifetime on the binding if that hold ever costs something.
 */
const PROMPT_CACHE_MAX_LIFETIME_MS = 60 * 60_000;
const LARGE_PROMPT_PLACEMENT_BYTES = 200_000;
const DEFAULT_QUOTA_WINDOW: OcxAccountPoolQuotaWindow = "five-hour";
const VALID_QUOTA_WINDOWS = new Set<OcxAccountPoolQuotaWindow>(["five-hour", "weekly", "max-utilization"]);
/** Cap same-request 429 rotations so short Retry-After cannot infinite-loop. */
export const ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST = 3;

export type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";

/** Local admission refusal across async dispatch; never treat it as provider reachability evidence. */
export class AnthropicAccountCooldownError extends Error {
  /** The retryable wording, kept unchanged for combo children: combo failover classifies by prose too. */
  readonly retryableMessage: string;
  constructor(
    readonly retryAfterSeconds: number | null,
    readonly routePosition?: number,
    /**
     * Set only when no account the route can use is admissible and every held one is out on
     * spent quota (#6991). `resetsAt` is the earliest upstream window reset among them (epoch
     * ms), or null when any held account's reset is unknown. Null overall means at least one hold
     * is a transient throttle or an entitlement refusal, which a client retry may outlast.
     */
    readonly usageLimit: { readonly resetsAt: number | null } | null = null,
    /** Set when only a model-scoped sub-limit (Fable) is exhausted while shared Claude capacity remains admissible. */
    readonly modelFamilyExhausted?: "Fable",
  ) {
    const scope = routePosition === undefined ? "All Anthropic OAuth accounts" : "Anthropic OAuth accounts for this model route";
    const retryable = `${scope} are temporarily rate-limited`;
    super(usageLimit === null ? retryable
      : usageLimit.resetsAt === null ? `${scope} have reached their usage limit`
        : `${scope} have reached their usage limit; the first one resets at ${new Date(usageLimit.resetsAt).toISOString()}`);
    this.retryableMessage = retryable;
    this.name = "AnthropicAccountCooldownError";
  }
}

export type { AnthropicQuotaHoldSnapshot, AnthropicQuotaWindow } from "./anthropic-rate-limit-policy";

function normalizeAffinityComponent(value: string | null | undefined): string {
  const normalized = value?.trim() ?? "";
  return normalized && retainedUtf8Bytes(normalized) <= MAX_AFFINITY_COMPONENT_BYTES ? normalized : "";
}

const ANTHROPIC_IN_FLIGHT_USAGE_BAND = 5;

interface ScoredAccount {
  accountId: string;
  hasKnownUsage: boolean;
  score: number;
  fiveHourTieBreak: number;
  inFlight: number;
  /** True only under the opt-in weekly window; see compareScoredAccounts. */
  knownFirst: boolean;
}

function compareScoredAccounts(a: ScoredAccount, b: ScoredAccount): number {
  // known-before-unknown belongs to the OPT-IN windows (weekly, max-utilization), not the
  // legacy five-hour default. Applying it unconditionally changed ordering for operators who
  // never opted in: an account measured at 100% would sort ahead of an unmeasured one purely
  // because it had a reading. The accepted scope preserves the five-hour default exactly.
  if (a.knownFirst && b.knownFirst && a.hasKnownUsage !== b.hasKnownUsage) {
    return a.hasKnownUsage ? -1 : 1;
  }
  return a.score - b.score || a.fiveHourTieBreak - b.fiveHourTieBreak;
}

function usesDeclaredRouteOrder(eligible: readonly string[], decision: AnthropicRouteDecision | null): boolean {
  return decision !== null && (!decision.fallback || eligible.some(id => decision.accounts.includes(id)));
}

type OAuthAccountSelection = NonNullable<ReturnType<typeof captureOAuthAccountSelection>>;

export function parseAccountPoolQuotaWindow(raw: unknown): OcxAccountPoolQuotaWindow | null {
  if (typeof raw === "string" && VALID_QUOTA_WINDOWS.has(raw as OcxAccountPoolQuotaWindow)) {
    return raw as OcxAccountPoolQuotaWindow;
  }
  return null;
}

export function normalizeAccountPoolQuotaWindow(raw: unknown): OcxAccountPoolQuotaWindow {
  return parseAccountPoolQuotaWindow(raw) ?? DEFAULT_QUOTA_WINDOW;
}

export function anthropicQuotaWindow(config: AnthropicAccountPoolConfig): OcxAccountPoolQuotaWindow {
  return normalizeAccountPoolQuotaWindow(config.quotaWindow);
}

export function formatAnthropicAccountOrdinal(accountId: string): string {
  return fallbackCodexAccountLogLabel(accountId);
}

export function formatAnthropicProviderForLog(
  providerName: string,
  accountId: string | null | undefined,
  _config?: OcxConfig,
): string {
  if (!accountId) return providerName;
  return formatPoolSeatProviderId(providerName, accountId);
}

export { oauthSessionKeyFromParts as anthropicSessionKeyFromParts } from "./session-affinity-key";

export type AnthropicCooldownRecoveryClaim = Readonly<{
  instance: AnthropicInstanceId;
  accountId: string;
  cooldownGeneration: number;
  refusalGeneration: number;
  claimedAt: number;
  /** False for a reset-derived refusal that named no window: a usage read can only retain it. */
  namesRejectedWindow: boolean;
}>;

export type AnthropicCooldownRecoverySettlement = "cleared" | "retained" | "superseded";

export type AnthropicAccountSelectionReason =
  | "pool-disabled"
  | "affinity"
  | "active"
  | "lowest-usage"
  | "only-eligible"
  | "round-robin"
  | "manual"
  | "fill-first"
  | "none"
  | "paused"
  | "all-cooled";

export interface AnthropicAccountSelection {
  accountId: string | null;
  reason: AnthropicAccountSelectionReason;
  routePosition?: number;
  /** The session's live binding stays on another account: this pick serves a detour and must be committed as "serve". */
  detour?: true;
  /** True when a model-family limit detoured a multi-model session so the replacement pins that family only. */
  familyAffinityBind?: true;
  /** Present when this selection moves or detours a bound session off another account, or returns it home from one. */
  poolMove?: AnthropicPoolMove;
  /** True when the affinity seat became unusable (paused, needs-reauth, or invalid credential) rather than held or throttled. */
  unusable?: true;
}

/** "serve" is a recovery or detour answered by an account other than the session's binding, which must stay put; default "place". */
export type AnthropicCommitIntent = "place" | "serve";
export interface AnthropicResolveOptions { readOnly?: boolean; allowFamilyAffinityBind?: boolean; ignoreFamilyAffinity?: boolean; recordDetour?: boolean; detourAgentId?: string; estimatedPromptBytes?: number }

export interface AnthropicSelectionRoutingOptions {
  config: OcxConfig;
  sessionKey?: string | null;
  reason?: AnthropicAccountSelectionReason;
  expectedCredentialGeneration?: string;
  routeDecision?: AnthropicRouteDecision | null;
  model?: string;
  intent?: AnthropicCommitIntent;
  familyAffinityBind?: boolean;
  ignoreFamilyAffinity?: boolean;
}

/** No health/affinity bucket is allocated by a read or an event for a dormant instance. */
class RoutingMap<K, V> implements Iterable<[K, V]> {
  private rows?: Map<K, V>;
  get size(): number { return this.rows?.size ?? 0; }
  get(key: K): V | undefined { return this.rows?.get(key); }
  set(key: K, value: V): void { (this.rows ??= new Map()).set(key, value); }
  delete(key: K): boolean { return this.rows?.delete(key) ?? false; }
  clear(): void { this.rows = undefined; }
  *entries(): IterableIterator<[K, V]> { if (this.rows) yield* this.rows; }
  [Symbol.iterator](): IterableIterator<[K, V]> { return this.entries(); }
}
type RoutingFacadeSymbol =
  | "captureAnthropicManualSelectionGeneration"
  | "anthropicAccountPoolConfig"
  | "isAnthropicAccountPoolEnabled"
  | "anthropicAutoSwitchThreshold"
  | "anthropicAccountAutoSwitchThreshold"
  | "captureAnthropicCooldownRecovery"
  | "settleAnthropicCooldownRecovery"
  | "getAnthropicAccountHealthSnapshot"
  | "peekAnthropicQuotaHold"
  | "recordAnthropicRelayedQuotaHold"
  | "clearAnthropicAccountCooldown"
  | "clearAnthropicAccountCooldownForReading"
  | "sweepExpiredAnthropicRoutingHealth"
  | "clearAnthropicAccountPoolState"
  | "anthropicSessionAffinitySizeForTests"
  | "hasAnthropicSessionBinding"
  | "getEligibleAnthropicAccounts"
  | "hasAnthropicFailoverQuorum"
  | "forgetAnthropicFailoverQuorum"
  | "getAnthropicPoolRetryAfterSeconds"
  | "anthropicPoolCooldownError"
  | "anthropicPoolUsageLimitAfterRefusal"
  | "anthropicRetryHasAlternate"
  | "pickAlternateAnthropicAccount"
  | "resolveAnthropicAccountForSession"
  | "resolveAnthropicDispatchAccountId"
  | "bindAnthropicSessionAffinity"
  | "bindAnthropicFamilyAffinity"
  | "clearAnthropicSessionAffinityForAccount"
  | "rotateAnthropicAccountOn429"
  | "rotateAnthropicAccountOnRefusal"
  | "recordAnthropicAccount429"
  | "recordAnthropicAccountRefusal"
  | "promoteAnthropicActiveAccount"
  | "commitAnthropicSelectionRouting"
  | "resetAnthropicRoutingForManualSelection"
  | "flushAnthropicManualSelectionReset"
  | "resetAnthropicSessionAffinityConfirmed"
  | "flushAnthropicAccountPause"
  | "getAnthropicPoolAccessToken"
  | "getAnthropicPoolAccessSnapshot"
  | "canRefreshAnthropicPoolAccount"
  | "trackAnthropicInFlight"
  | "getAnthropicInFlightCount";
export type AnthropicRouting = Readonly<{ instance: AnthropicInstanceId; affinityResetGeneration(): number; resolveAnthropicDispatchSelection(config: OcxConfig, sessionKey?: string | null, decision?: AnthropicRouteDecision | null, model?: string, options?: AnthropicResolveOptions): Promise<AnthropicAccountSelection & { accountId: string }>; moveAnthropicSessionAffinity(sessionKey: string | null | undefined, fromAccountId: string, toAccountId: string, resetGeneration: number, now?: number): boolean; confirmAnthropicSessionAffinity(sessionKey: string | null | undefined, accountId: string, now?: number, model?: string, agentId?: string): void; recordAnthropicDetourOrigin(sessionKey: string | null | undefined, homeAccountId: string, detourAccountId: string, cause: AnthropicPoolMove["cause"], model?: string, now?: number, agentId?: string): void; releaseUnconfirmedAnthropicSessionAffinity(sessionKey: string | null | undefined, accountId: string): boolean; isAnthropicAccountAdmitted(accountId: string, query: AnthropicAdmissionQuery): boolean; anthropicAdmissionFor(accountId: string, now: number, model?: string): AnthropicAdmission } & Pick<typeof import("./anthropic-routing"), RoutingFacadeSymbol>>;
type RoutingHandlers = {
  onPause(): void;
  onPolicy: Parameters<typeof subscribeOAuthAccountRoutingPolicyChanges>[0];
  onSelection: Parameters<typeof subscribeAccountSelections>[0];
  onCredentialRotation(accountId: string, previousGeneration: string, nextGeneration: string): (() => void) | undefined;
  reconcile(context: GenerationContext, config?: OcxConfig): number;
};
const instances = new Map<AnthropicInstanceId, AnthropicRouting>();
const handlers = new Map<AnthropicInstanceId, RoutingHandlers>();
function createAnthropicRouting(instance: AnthropicInstanceId): AnthropicRouting {
  const PROVIDER = instance;
  const poolKey = anthropicPoolKey(instance);
  const { anthropicFamilyRejected, anthropicFamilyRetryAt, anthropicFamilyHoldState, anthropicModelExhausted, anthropicAccountQuotaExhausted, clearAnthropicFamilyQuota } = anthropicModelQuotaFor(instance);
  const { anthropicRatePauseUntil, anthropicSteerUntil, clearAnthropicRatePauses, pauseAnthropicRateAdmission } =anthropicRatePolicyFor(instance);
  const { anthropicCooldownGeneration, clearAnthropicCooldownGenerations, noteAnthropicCooldownMutation } = anthropicCooldownRecoveryFor(instance);
  // Request-owned config authorizes selection/commit. Namespace-only credential and roster
  // methods carry no ambient disk authority; physical consumers recheck their captured config/target.
  function admitted(config: OcxConfig): boolean { return configuredAnthropicInstance(config, instance) === instance; }
  const upstreamHealth = new RoutingMap<string, AnthropicAccountHealthEntry>();
  /** The credential each account held when upstream last refused it; a replaced credential starts clean. */
  const refusedCredential = new Map<string, string>();
  const inFlightByAccountId = new Map<string, number>();
  let inFlightGeneration = 0;
  function trackAnthropicInFlight(accountId: string): () => void {
    const gen = inFlightGeneration;
    inFlightByAccountId.set(accountId, (inFlightByAccountId.get(accountId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released || gen !== inFlightGeneration) return;
      released = true;
      const next = (inFlightByAccountId.get(accountId) ?? 0) - 1;
      if (next <= 0) inFlightByAccountId.delete(accountId);
      else inFlightByAccountId.set(accountId, next);
    };
  }
  function getAnthropicInFlightCount(accountId: string): number {
    return inFlightByAccountId.get(accountId) ?? 0;
  }
  const sessionAffinity = new AnthropicSessionAffinityStore(instance);
  const MAX_UNCONFIRMED_BINDS = 2_000, UNCONFIRMED_BIND_TTL_MS = 10 * 60_000;
  const unconfirmedNewBinds = new Map<string, { accountId: string; at: number; hadKnownBase: boolean; previousBinding?: { accountId: string; lastUsedAt: number; loginFence?: string } }>();
  const sessionMoves = anthropicSessionMovesFor(instance);
  const affinityKey = (key: string | null | undefined) => anthropicAffinityDigest(instance, normalizeAffinityComponent(key));
  // Undefined means this runtime has not admitted a selection yet; null means consumed.
  // The startup baseline comes from the authoritative store, never a second persisted pin.
  type PendingManualPreference = { accountId: string; storeAccountId: string; revision: string | undefined };
  let manualPreference: PendingManualPreference | null | undefined;
  let clearedManualBeforeCommit: { before: PendingManualPreference; after: OAuthAccountSelection } | null = null;
  let manualSelectionGeneration = 0;
  let affinityResetGeneration = 0;
  let manualResetPending = false;
  /** Automatic pointer moves preserve affinity; manual selection revokes older bindings. */
  function captureAnthropicManualSelectionGeneration(): number { return manualSelectionGeneration; }

  function anthropicAccountPoolConfig(config: OcxConfig): AnthropicAccountPoolConfig {
    return resolveAnthropicAccountPoolConfig(config, instance);
  }

  function isAnthropicAccountPoolEnabled(config: OcxConfig): boolean {
    return anthropicAccountPoolConfig(config).enabled === true;
  }

  function anthropicAutoSwitchThreshold(config: OcxConfig): number {
    const value = anthropicAccountPoolConfig(config).autoSwitchThreshold;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100) return value;
    return DEFAULT_AUTO_SWITCH_THRESHOLD;
  }

  /** Read live policy at selection, not a credential snapshot captured before an await. */
  function anthropicAccountAutoSwitchThreshold(config: OcxConfig, accountId: string): number {
    return effectiveAnthropicAccountThresholdForInstance(instance, config, getAccountSet(PROVIDER)?.accounts.find(row => row.id === accountId));
  }

  function liveHealthEntry(accountId: string, now: number): AnthropicAccountHealthEntry | undefined {
    const entry = upstreamHealth.get(accountId);
    if (!entry) return undefined;
    if (entry.cooldownUntil <= now || !anthropicHealthMatchesCredential(PROVIDER, accountId, entry)) {
      upstreamHealth.delete(accountId);
      noteAnthropicCooldownMutation(accountId);
      return undefined;
    }
    return entry;
  }

  /** Capture the exact quota refusal a fresh usage probe is allowed to recover (generation-fenced). */
  function captureAnthropicCooldownRecovery(accountId: string, now = Date.now()): AnthropicCooldownRecoveryClaim | null {
    hydrateAccountQuotaCache();
    const entry = liveHealthEntry(accountId, now);
    const windows = entry ? recoverableQuotaWindows(entry) : null;
    if (!entry || windows === null) return null;
    return { instance, accountId, cooldownGeneration: entry.cooldownGeneration, refusalGeneration: entry.refusalGeneration,
      claimedAt: now, namesRejectedWindow: windows.length > 0 };
  }

  /** Clear or prune the claimed quota cooldown when a fresh usage result proves headroom in held windows. */
  function settleAnthropicCooldownRecovery(claim: AnthropicCooldownRecoveryClaim, quota: ProviderQuota): AnthropicCooldownRecoverySettlement {
    if (claim.instance !== instance) return "superseded";
    const entry = upstreamHealth.get(claim.accountId);
    if (!entry || !anthropicHealthMatchesCredential(PROVIDER, claim.accountId, entry)) {
      if (entry) { upstreamHealth.delete(claim.accountId); noteAnthropicCooldownMutation(claim.accountId); }
      return "superseded";
    }
    const windows = recoverableQuotaWindows(entry);
    if (windows === null
      || entry.cooldownGeneration !== claim.cooldownGeneration
      || anthropicCooldownGeneration(claim.accountId) !== claim.cooldownGeneration
      || !Number.isFinite(quota.updatedAt) || quota.updatedAt < claim.claimedAt) return "superseded";
    if (!windows.length) return "retained";
    const open = new Set<AnthropicQuotaWindow>();
    if (typeof quota.fiveHourPercent === "number" && Number.isFinite(quota.fiveHourPercent) && quota.fiveHourPercent >= 0 && quota.fiveHourPercent < 100) open.add("five-hour");
    if (typeof quota.weeklyPercent === "number" && Number.isFinite(quota.weeklyPercent) && quota.weeklyPercent >= 0 && quota.weeklyPercent < 100) open.add("weekly");
    if (pruneAnthropicOpenQuotaWindows(entry, open, () => noteAnthropicCooldownMutation(claim.accountId), quota.updatedAt) !== "cleared") {
      return "retained";
    }
    upstreamHealth.delete(claim.accountId);
    noteAnthropicCooldownMutation(claim.accountId);
    return "cleared";
  }

  function getAnthropicAccountHealthSnapshot(
    accountId: string,
    now = Date.now(),
  ): { cooldownUntil?: number; cooldownSource?: AnthropicAccountHealthEntry["cooldownSource"] } | null {
    hydrateAccountQuotaCache();
    const entry = liveHealthEntry(accountId, now);
    return entry ? { cooldownUntil: entry.cooldownUntil, cooldownSource: entry.cooldownSource } : null;
  }

  /** Pure passive inspection of a live 429 shared-quota hold without mutating health or sweeper state. */
  function peekAnthropicQuotaHold(accountId: string, now = Date.now()): AnthropicQuotaHoldSnapshot | null {
    hydrateAccountQuotaCache();
    return projectAnthropicQuotaHold(PROVIDER, accountId, upstreamHealth.get(accountId), now);
  }

  /** Hold an account whose externally relayed usage reading shows one or more shared windows at 100%. */
  function recordAnthropicRelayedQuotaHold(
    accountId: string,
    observedAt: number,
    spentWindows: ReadonlyMap<AnthropicQuotaWindow, number>,
    now = Date.now(),
    silent = false,
  ): boolean {
    const existing = upstreamHealth.get(accountId);
    const liveExisting = existing && existing.cooldownUntil > now && anthropicHealthMatchesCredential(PROVIDER, accountId, existing)
      ? existing : undefined;
    const cred = getAccountCredential(PROVIDER, accountId);
    const next = mergeAnthropicRelayedQuotaHold(
      liveExisting, observedAt, spentWindows, cred ? credentialGeneration(cred) : undefined,
      () => noteAnthropicCooldownMutation(accountId), now,
    );
    if (!next) return false;
    upstreamHealth.set(accountId, next);
    quorumCache = null;
    if (!silent && !liveExisting) {
      console.warn(`[${instance}-pool] relayed usage limit on ${formatAnthropicAccountOrdinal(accountId)};`
        + ` held ${Math.max(1, Math.ceil((next.cooldownUntil - now) / 1000))}s, its sessions move on their next turn`);
      sessionAffinity.markReleasedForAccount(accountId);
      clearAnthropicSessionAffinityForAccount(accountId);
      recordPoolSeatRelease(formatAnthropicProviderForLog(instance, accountId), now);
      notePoolRotationFailure(poolKey, accountId);
    }
    return true;
  }

  function clearAnthropicAccountCooldown(accountId: string): boolean {
    const cleared = upstreamHealth.delete(accountId);
    if (cleared) noteAnthropicCooldownMutation(accountId);
    return cleared;
  }

  /** Lift or prune a quota cooldown whose named windows a newer usage reading at `readAt` disproves. */
  function clearAnthropicAccountCooldownForReading(
    accountId: string,
    readAt: number,
    openWindows: ReadonlySet<AnthropicQuotaWindow>,
  ): boolean {
    const entry = upstreamHealth.get(accountId);
    if (!entry) return false;
    if (!anthropicHealthMatchesCredential(PROVIDER, accountId, entry)) {
      upstreamHealth.delete(accountId);
      noteAnthropicCooldownMutation(accountId);
      return false;
    }
    if (entry.recordedAt >= readAt) return false;
    if (pruneAnthropicOpenQuotaWindows(entry, openWindows, () => noteAnthropicCooldownMutation(accountId), readAt) !== "cleared") {
      return false;
    }
    upstreamHealth.delete(accountId);
    noteAnthropicCooldownMutation(accountId);
    return true;
  }

  function sweepExpiredAnthropicRoutingHealth(now = Date.now()): number {
    let removed = 0;
    for (const [accountId, health] of upstreamHealth) {
      if (health.cooldownUntil > now) continue;
      upstreamHealth.delete(accountId);
      noteAnthropicCooldownMutation(accountId);
      removed += 1;
    }
    return removed;
  }

  /** Test / logout helper. */
  function clearAnthropicAccountPoolState(): void {
    for (const [id] of upstreamHealth) noteAnthropicCooldownMutation(id);
    upstreamHealth.clear();
    refusedCredential.clear();
    inFlightGeneration += 1;
    inFlightByAccountId.clear();
    clearAnthropicRatePauses();
    clearAnthropicFamilyQuota();
    clearAnthropicCooldownGenerations();
    sessionAffinity.resetMemory();
    unconfirmedNewBinds.clear();
    sessionMoves.clear();
    manualPreference = undefined;
    clearedManualBeforeCommit = null;
    manualSelectionGeneration++;
    manualResetPending = false;
    quorumCache = null;
  }

  function anthropicSessionAffinitySizeForTests(): number {
    return sessionAffinity.size;
  }

  /** Whether this session ever held a binding the pool has not just released for a usage limit. */
  function hasAnthropicSessionBinding(sessionKey: string | null | undefined, model?: string): boolean {
    const key = affinityKey(sessionKey);
    if (!key) return false;
    return sessionAffinity.hasCredentialBinding(key, model !== undefined ? anthropicModelFamily(model) : undefined);
  }

  function isCooled(accountId: string, now: number): boolean {
    return getAnthropicAccountHealthSnapshot(accountId, now) !== null;
  }

  function fiveHourKnown(accountId: string): boolean {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.fiveHourPercent;
    return typeof percent === "number" && Number.isFinite(percent);
  }

  function weeklyKnown(accountId: string): boolean {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.weeklyPercent;
    return typeof percent === "number" && Number.isFinite(percent);
  }

  function fiveHourScore(accountId: string): number {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.fiveHourPercent;
    return typeof percent === "number" && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, percent))
      : UNKNOWN_USAGE_SCORE;
  }

  function weeklyScore(accountId: string): number {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.weeklyPercent;
    return typeof percent === "number" && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, percent))
      : UNKNOWN_USAGE_SCORE;
  }

  /** A seat with a measured weekly bar and no 5-hour bar has no 5-hour limit applied. */
  function fiveHourExempt(accountId: string): boolean {
    return !fiveHourKnown(accountId) && weeklyKnown(accountId);
  }

  function exhausted5h(accountId: string): boolean {
    return fiveHourKnown(accountId) && fiveHourScore(accountId) >= 100;
  }

  function hasKnownUsage(config: OcxConfig, accountId: string, model?: string): boolean {
    if (model) return hasKnownUsage(config, accountId) || anthropicModelWeeklyPercent(getCachedProviderAccountQuota(PROVIDER, accountId), model) !== undefined;
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    switch (window) {
      case "five-hour": return fiveHourKnown(accountId) || weeklyKnown(accountId);
      case "weekly": return weeklyKnown(accountId);
      case "max-utilization": return fiveHourKnown(accountId) || weeklyKnown(accountId);
    }
  }

  /**
   * `rank` compares accounts, restating a family allowance on the weekly scale where the configured
   * window ranks on weekly usage. Five-hour ranking has no five-hour tie-break, so a fresh Fable
   * seat's 50 would mask every lower five-hour reading there; it and thresholds keep the family's own percent.
   */
  function usageScore(config: OcxConfig, accountId: string, model?: string, rank = false): number {
    if (model) {
      const quota = getCachedProviderAccountQuota(PROVIDER, accountId);
      const weeklyScale = rank && anthropicQuotaWindow(anthropicAccountPoolConfig(config)) !== "five-hour";
      const family = weeklyScale ? anthropicModelRankPercent(quota, model) : anthropicModelWeeklyPercent(quota, model);
      if (family === undefined) return usageScore(config, accountId);
      return hasKnownUsage(config, accountId) ? Math.max(family, usageScore(config, accountId)) : family;
    }
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    switch (window) {
      case "five-hour": return fiveHourKnown(accountId) ? fiveHourScore(accountId) : weeklyScore(accountId);
      case "weekly": return weeklyScore(accountId);
      case "max-utilization": {
        const scores = [
          ...(fiveHourKnown(accountId) ? [fiveHourScore(accountId)] : []),
          ...(weeklyKnown(accountId) ? [weeklyScore(accountId)] : []),
        ];
        return scores.length > 0 ? Math.max(...scores) : UNKNOWN_USAGE_SCORE;
      }
    }
  }

  /** Background `local-cli` slots with expired access are not pool-eligible (identity adoption risk). */
  function isPoolCredentialUsable(
    accountId: string,
    now: number,
    set: ReturnType<typeof getAccountSet> = getAccountSet(PROVIDER),
  ): boolean {
    const cred = set?.accounts.find(account => account.id === accountId)?.credential;
    if (!cred) return false;
    if (instance === "anthropic2" && cred.source === "local-cli") return false;
    if (cred.source !== "local-cli") return true;
    if (canRefreshAnthropicPoolAccount(accountId, set)) return true;
    return cred.expires > now + REFRESH_SKEW_MS;
  }

  function admissionProbes(set: ReturnType<typeof getAccountSet>): AnthropicAdmissionProbes {
    return { cooled: isCooled, ratePauseUntil: anthropicRatePauseUntil, steerUntil: anthropicSteerUntil, familyRejected: anthropicFamilyRejected,
      credentialUsable: (accountId, now) => isPoolCredentialUsable(accountId, now, set), hold: anthropicAccountHold };
  }

  function anthropicAdmissionFor(
    accountId: string,
    now: number,
    model?: string,
    set: ReturnType<typeof getAccountSet> = getAccountSet(PROVIDER),
  ): AnthropicAdmission {
    return anthropicAdmission(accountId, set?.accounts.find(account => account.id === accountId), admissionProbes(set), now, model);
  }

  function getEligibleAnthropicAccounts(
    now = Date.now(),
    model?: string,
    set: ReturnType<typeof getAccountSet> = getAccountSet(PROVIDER),
  ): string[] {
    if (!set) return [];
    const probes = admissionProbes(set);
    return set.accounts
      .filter(account => anthropicAdmission(account.id, account, probes, now, model).kind === "ok")
      .map(account => account.id);
  }

  // The one candidate list for every pick, peek, alternate and commit. `placement` drops steered accounts before the route
  // filter so a fallback route can widen; `own` never does, so a re-check cannot withdraw a session's account.
  function admittedCandidates(set: ReturnType<typeof getAccountSet>, now: number, model: string | undefined, decision: AnthropicRouteDecision | null,
    audience: AnthropicCandidateAudience, { widen }: { widen: boolean }): string[] {
    const steered = (id: string) => anthropicSteeredUntil(anthropicAdmissionFor(id, now, model, set)) !== undefined;
    const eligible = getEligibleAnthropicAccounts(now, model, set);
    const placement = anthropicPlacementCandidates(eligible, steered, decision, widen);
    // `own` also admits what placement could choose: a fallback route widened past a steered account sends there.
    return audience === "placement" ? placement : [...new Set([...routeCandidates(eligible, decision), ...placement])];
  }

  const isAnthropicAccountAdmitted = (accountId: string, { model, decision, now = Date.now() }: AnthropicAdmissionQuery): boolean =>
    admittedCandidates(getAccountSet(PROVIDER), now, model, decision, "own", { widen: true }).includes(accountId);

  /**
   * How long a quorum answer may be reused before the store is consulted again.
   *
   * This predicate now runs on the INITIAL resolution of every Anthropic request, not just after a
   * 429, so an uncached implementation puts a synchronous file read in front of ordinary traffic:
   * `getAccountSet` goes through `loadAuthStore`, which `stat`s the store on every call and, whenever
   * its signature cache misses, chmods the config dir, chmods the secret, reads the whole file and
   * normalizes it.
   *
   * Two seconds matches the generic module's `PRESENCE_CACHE_TTL_MS` for the same reason: short
   * enough that a login in another window is visible before the operator can switch back and send a
   * prompt, long enough that a burst of requests shares one read. The cache holds a BOOLEAN derived
   * from a count — never a credential, never an account id.
   *
   * Staleness is bounded by consequence, not only by the TTL. Explicit invalidation covers the
   * roster mutations this module can see (rotation, pool-state reset, affinity clear on account
   * removal, manual selection), but not one it cannot: a 401 elsewhere flagging an account
   * `needsReauth` drops the real quorum to one while a cached `true` survives for up to 2s.
   *
   * That window is harmless in both directions, which is why it is left rather than plumbed
   * through the store. A stale `true` only lets the caller ASK for an alternate;
   * `pickAlternateAnthropicAccount` re-reads the roster through `admittedCandidates`,
   * skips the reauth-flagged account and returns `null`, so the 429 surfaces exactly as it would
   * have. A stale `false` costs one un-rotated 429 and self-corrects on the next read. Neither
   * can dispatch on an unusable credential, which is the only outcome worth adding a store hook
   * to prevent.
   */
  const QUORUM_CACHE_TTL_MS = 2_000;

  let quorumCache: { value: boolean; readAt: number } | null = null;

  /**
   * Whether a 429 has somewhere to go: two or more accounts that could serve traffic if asked.
   *
   * Reactive failover is a safety net, not a routing policy. It runs only AFTER upstream refused,
   * it cannot spread load across a healthy session, and it cannot fire at all unless the operator
   * deliberately logged in twice. So it activates on presence, exactly like an `apiKeyPool` of two
   * keys does in `providers/key-failover.ts` -- and unlike the PROACTIVE pool (affinity,
   * quota-ranked new-session picks, `autoSwitchThreshold`, `strategy`), which changes which
   * account serves a healthy request and therefore stays behind `anthropicAccountPool.enabled`.
   *
   * Cooldowns are deliberately ignored here. They are transient and per-request, while this
   * answers the durable question "did the operator store a second account". Counting a cooled
   * account as absent would switch the feature off for the length of the cooldown -- precisely
   * when it is needed.
   *
   * The verdict's `recoverable` is the count (holds ignored), so the fail-closed background
   * `local-cli` rule holds: an expired background slot is not a quorum and cannot be adopted.
   */
  function hasAnthropicFailoverQuorum(now = Date.now()): boolean {
    // Monotonic guard: a caller-supplied `now` that predates the cached read (tests pass explicit
    // clocks) must not be served from a future entry.
    if (quorumCache && now >= quorumCache.readAt && now - quorumCache.readAt < QUORUM_CACHE_TTL_MS) {
      return quorumCache.value;
    }
    const set = getAccountSet(PROVIDER);
    let value = false;
    if (set) {
      let usable = 0;
      for (const account of set.accounts) {
        if (!anthropicRecoverable(account.id, account, (id, ts) => isPoolCredentialUsable(id, ts, set), now)) continue;
        if (++usable >= 2) { value = true; break; }
      }
    }
    quorumCache = { value, readAt: now };
    return value;
  }

  /** Test seam and manual-recovery hook: force the next quorum question to re-read the store. */
  function forgetAnthropicFailoverQuorum(): void {
    quorumCache = null;
  }

  /** Earliest remaining cooldown among cooled Anthropic accounts, for client Retry-After. */
  function getAnthropicPoolRetryAfterSeconds(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): number | null {
    return anthropicPoolCooldownError(now, decision, model).retryAfterSeconds;
  }

  /**
   * What keeps one account out of admission, and whether that is spent quota (#6991).
   *
   * Every hold must lift before the account can serve, so the latest one decides. A 429 health
   * entry is quota by construction (only a shared-quota classification records one), whatever its
   * deadline source; a 403 entry is an entitlement refusal; an admission pause is a transient
   * throttle; a family exclusion is a spent family window unless a revalidation send is already
   * in flight. A tie goes to the transient hold, because then a retry at that instant may succeed.
   *
   * The reported reset is computed apart from that admission order: the account's usage reopens
   * when the last of its quota holds' upstream windows resets, and it is unknown when any of them
   * lacks a known reset. Admission deadlines are not resets: they may be Retry-After, the
   * sixty-second default or the thirty-minute family evidence lifetime.
   */
  function anthropicAccountHold(accountId: string, now: number, model?: string): AnthropicAccountHold | null {
    const latest = { until: 0, quota: false };
    let quotaResetAt = 0;
    let quotaResetKnown = true;
    const consider = (until: number | undefined, quota: boolean, reset?: number) => {
      if (until === undefined || until <= now) return;
      if (quota) {
        if (reset === undefined || reset <= now) quotaResetKnown = false;
        else quotaResetAt = Math.max(quotaResetAt, reset);
      }
      if (until < latest.until || (until === latest.until && quota)) return;
      latest.until = until;
      latest.quota = quota;
    };
    const entry = getAnthropicAccountHealthSnapshot(accountId, now) ? upstreamHealth.get(accountId) : undefined;
    consider(entry?.cooldownUntil, entry?.refusalStatus === 429, entry?.quotaResetAt);
    consider(anthropicRatePauseUntil(accountId, now), false);
    const family = anthropicFamilyHoldState(accountId, model);
    consider(anthropicFamilyRetryAt(accountId, model, now), family?.revalidating === false, family?.resetAt);
    if (latest.until === 0) return null;
    return { until: latest.until, quota: latest.quota,
      ...(latest.quota && quotaResetKnown && quotaResetAt > 0 ? { resetAt: quotaResetAt } : {}) };
  }

  /**
   * The local refusal for a pool (or model route) with no admissible account. Retry-After is the
   * earliest hold among accounts the route can use once they recover. The refusal is a usage limit
   * only when no account the route can use is admissible and every held one is out on spent quota;
   * then a client retry before that instant cannot succeed, and Codex should stop and show the
   * reset instead of retrying. The reset is the earliest known window reset, and is omitted when
   * any held account's reset is unknown, since that account could reopen first.
   */
  function anthropicPoolCooldownError(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError {
    const set = getAccountSet(PROVIDER);
    if (!set) return new AnthropicAccountCooldownError(null, decision?.position);
    const eligibleIds = getEligibleAnthropicAccounts(now, model, set);
    // Once an explicit fallback route has no eligible declared account, selection may use
    // the ordinary pool. Its earliest usable cooldown must determine the advertised wait.
    const fallbackExpanded = decision?.fallback === true
      && !eligibleIds.some(id => decision.accounts.includes(id));
    let earliest: number | null = null;
    let allQuota = true;
    let earliestReset: number | null = null;
    let resetsKnown = true;
    for (const account of set.accounts) {
      const admission = anthropicAdmissionFor(account.id, now, model, set);
      if (!admission.recoverable) continue;
      if (decision && !fallbackExpanded && !decision.accounts.includes(account.id)) continue;
      const hold = admission.kind === "held" ? admission.hold : null;
      if (!hold) continue;
      if (!hold.quota) allQuota = false;
      else if (hold.resetAt === undefined) resetsKnown = false;
      else if (earliestReset === null || hold.resetAt < earliestReset) earliestReset = hold.resetAt;
      if (earliest === null || hold.until < earliest) earliest = hold.until;
    }
    if (earliest === null) return new AnthropicAccountCooldownError(null, decision?.position);
    const exhausted = allQuota && routeCandidates(eligibleIds, decision).length === 0;
    const fableOnly = exhausted && anthropicModelFamily(model) === "Fable"
      && routeCandidates(
        getEligibleAnthropicAccounts(now, undefined, set).filter(id => !anthropicAccountQuotaExhausted(id)),
        decision,
      ).length > 0;
    return new AnthropicAccountCooldownError(Math.max(1, Math.ceil((earliest - now) / 1000)), decision?.position,
      exhausted ? { resetsAt: resetsKnown ? earliestReset : null } : null,
      fableOnly ? "Fable" : undefined);
  }

  /**
   * After an upstream refusal found no replacement: the usage-limit refusal when the pool is
   * exhausted as defined above, else null. A refusal that left an admissible sibling (a send
   * budget ran out, a request-scoped 429) or a sibling on a transient hold is not exhaustion.
   */
  function anthropicPoolUsageLimitAfterRefusal(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError | null {
    const refusal = anthropicPoolCooldownError(now, decision, model);
    return refusal.usageLimit === null ? null : refusal;
  }

  /**
   * True only when a client retry sent `retryDelayMs` from now is sure to leave the refused account:
   * the account is excluded for this route and model for longer than the delay plus a margin (a spent-quota
   * hold, an account-refusal hold, or no deadline at all: paused, needs reauth, unusable credential), and every admissible
   * account can still authenticate then (a refresh grant, or an access token outlasting the refresh skew).
   * Read-only; false whenever either fact is not proven.
   */
  function anthropicRetryHasAlternate(now: number, decision: AnthropicRouteDecision | null, model: string, refusedAccountId: string, retryDelayMs: number): boolean {
    const set = getAccountSet(PROVIDER);
    if (!set) return false;
    const horizon = now + retryDelayMs + ANTHROPIC_RETRY_HINT_MARGIN_MS;
    const candidates = admittedCandidates(set, now, model, decision, "placement", { widen: false });
    if (candidates.includes(refusedAccountId)) return false;
    const refused = anthropicAdmissionFor(refusedAccountId, now, model, set);
    if (refused.recoverable) {
      const hold = refused.kind === "held" ? refused.hold : null;
      // An account refusal (403) ends only on expiry, an operator clear or a new credential; no usage reading lifts it.
      const refusal = upstreamHealth.get(refusedAccountId);
      const accountRefused = refusal?.refusalStatus === 403 && refusal.cooldownUntil >= horizon;
      if (!accountRefused && (hold?.quota !== true || hold.until < horizon)) return false;
    }
    // Every candidate must still authenticate at the retry: admission uses a stored token only while it outlasts the refresh skew.
    return candidates.length > 0 && candidates.every(id => {
      const credential = set.accounts.find(account => account.id === id)?.credential;
      return credential !== undefined && (credential.refresh !== "" || credential.expires > horizon + REFRESH_SKEW_MS);
    });
  }

  function pickLowestUsage(
    config: OcxConfig,
    excludeId: string | undefined,
    candidates: readonly string[],
    model?: string,
    excludedAccountIds?: ReadonlySet<string>,
    set: ReturnType<typeof getAccountSet> = getAccountSet(PROVIDER),
  ): string | null {
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    const unfiltered = candidates.filter(id => id !== excludeId && !excludedAccountIds?.has(id));
    const available = window === "weekly" ? unfiltered.filter(id => !exhausted5h(id)
      || isAnthropicAccountPoolEnabled(config) && anthropicAccountAutoSwitchThreshold(config, id) === 0) : unfiltered;
    const modelAvailable = available.filter(id => !anthropicModelExhausted(id, model));
    const availableOrFallback = modelAvailable.length > 0 ? modelAvailable : available.length > 0 ? available : unfiltered;
    // Thresholds are preferences, never eligibility. Keep the old lowest-usage fallback
    // when every candidate is drained, and keep pool-off reactive recovery policy inert.
    const hasKnownUnderThreshold = isAnthropicAccountPoolEnabled(config)
      && availableOrFallback.some(id => hasKnownUsage(config, id, model) && isActiveUnderFillFirstThreshold(config, id, model));
    const eligible = hasKnownUnderThreshold
      ? availableOrFallback.filter(id => isActiveUnderFillFirstThreshold(config, id, model)) : availableOrFallback;
    if (eligible.length === 0) return null;
    const scored: ScoredAccount[] = eligible.map(accountId => {
      const known = hasKnownUsage(config, accountId, model);
      // No probe can measure a setup token (empty refresh grant); only a served request can.
      // Ranked as unknown, it would wait behind every measured seat and never be measured, so one
      // seat would hold every session. Until its first response it ranks as an unused seat.
      // A refusal that left no reading (a 403, a 429 without usage headers) is not "unused": that
      // credential waits behind the measured seats again instead of retaking the front each time its hold lapses.
      const credential = known ? undefined : set?.accounts.find(account => account.id === accountId)?.credential;
      const unusedSetupToken = credential?.refresh === "" && refusedCredential.get(accountId) !== credentialGeneration(credential);
      return {
        accountId,
        hasKnownUsage: known || unusedSetupToken,
        score: unusedSetupToken ? 0 : usageScore(config, accountId, model, true),
        fiveHourTieBreak: window === "five-hour" || unusedSetupToken || fiveHourExempt(accountId) ? 0 : fiveHourScore(accountId),
        inFlight: inFlightByAccountId.get(accountId) ?? 0,
        // Every window EXCEPT the legacy five-hour default is an explicit opt-in, so
        // known-before-unknown applies to all of them and to none of the default path.
        knownFirst: window !== "five-hour",
      };
    });
    let anchor = scored[0]!;
    for (let i = 1; i < scored.length; i++) {
      const candidate = scored[i]!;
      // Strict `< 0` keeps the earliest eligible account on an exact tie.
      if (compareScoredAccounts(candidate, anchor) < 0) anchor = candidate;
    }
    let best = anchor;
    for (let i = 0; i < scored.length; i++) {
      const candidate = scored[i]!;
      if (candidate === anchor) continue;
      if (anchor.knownFirst && candidate.hasKnownUsage !== anchor.hasKnownUsage) continue;
      if (candidate.score - anchor.score > ANTHROPIC_IN_FLIGHT_USAGE_BAND) continue;
      if (Math.abs(candidate.fiveHourTieBreak - anchor.fiveHourTieBreak) > ANTHROPIC_IN_FLIGHT_USAGE_BAND) continue;
      if (candidate.inFlight < best.inFlight
        || (candidate.inFlight === best.inFlight && compareScoredAccounts(candidate, best) < 0)) {
        best = candidate;
      }
    }
    return best.accountId;
  }

  /** Next eligible Anthropic account in stable order after `afterId` (wrapping). */
  function pickNextFillFirstAnthropicAccount(
    config: OcxConfig,
    afterId: string,
    eligible: string[],
    decision: AnthropicRouteDecision | null,
    model?: string,
    set: ReturnType<typeof getAccountSet> = getAccountSet(PROVIDER),
  ): string | null {
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    const available = window === "weekly" ? eligible.filter(id => !exhausted5h(id)
      || anthropicAccountAutoSwitchThreshold(config, id) === 0) : eligible;
    const modelAvailable = available.filter(id => !anthropicModelExhausted(id, model));
    const candidates = modelAvailable.length > 0 ? modelAvailable : available.length > 0 ? available : eligible;
    if (candidates.length === 0) return null;
    const routeOrder = usesDeclaredRouteOrder(eligible, decision);
    const ordered = routeOrder ? candidates : [...candidates].sort((a, b) => a.localeCompare(b));
    const stableAll = routeOrder ? [...decision!.accounts] : set
      ? [...set.accounts.map(a => a.id)].sort((a, b) => a.localeCompare(b))
      : ordered;
    const startIdx = stableAll.indexOf(afterId);
    if (startIdx < 0) {
      for (const id of ordered) {
        if (isActiveUnderFillFirstThreshold(config, id, model)) return id;
      }
      return ordered[0] ?? null;
    }
    // Skip successors that are also at/above threshold (known drained usage).
    let fallback: string | null = null;
    for (let step = 1; step <= stableAll.length; step++) {
      const candidate = stableAll[(startIdx + step) % stableAll.length]!;
      if (!candidates.includes(candidate)) continue;
      if (!fallback) fallback = candidate;
      if (isActiveUnderFillFirstThreshold(config, candidate, model)) return candidate;
    }
    return fallback ?? ordered[0] ?? null;
  }

  function pickAlternateAnthropicAccount(
    config: OcxConfig,
    excludeId: string,
    now: number,
    decision: AnthropicRouteDecision | null,
    model?: string,
    excludedAccountIds?: ReadonlySet<string>,
  ): string | null {
    if (!admitted(config)) return null;
    const strategy = isAnthropicAccountPoolEnabled(config) ? anthropicPoolStrategy(config) : "quota";
    const eligible = admittedCandidates(getAccountSet(PROVIDER), now, model, decision, "placement", { widen: false }).filter(id => id !== excludeId && !excludedAccountIds?.has(id));
    if (manualPreference && eligible.includes(manualPreference.accountId) && !anthropicModelExhausted(manualPreference.accountId, model)) return manualPreference.accountId;
    if (strategy === "round-robin") {
      return peekRoundRobinAccount(poolKey, roundRobinCandidates(config, eligible, model), stickyLimitForPool(config));
    }
    if (strategy === "fill-first") {
      return pickNextFillFirstAnthropicAccount(config, excludeId, eligible, decision, model);
    }
    return pickLowestUsage(config, excludeId, eligible, model, excludedAccountIds);
  }

  /**
   * The accounts round-robin rotates a new session over: those with measured headroom, and among
   * them those under their switch threshold when any is. Resolve peeks and the commit advances this
   * one list. When the commit also counted spent accounts, each mismatch re-seeded the ring and
   * every new session landed on the first account.
   */
  function roundRobinCandidates(config: OcxConfig, eligible: readonly string[], model?: string): readonly string[] {
    const headroom = eligible.filter(id => !anthropicModelExhausted(id, model));
    const open = headroom.length ? headroom : eligible;
    const underThreshold = open.filter(id => isActiveUnderFillFirstThreshold(config, id, model));
    return underThreshold.length ? underThreshold : open;
  }

  function stickyLimitForPool(config: OcxConfig): number {
    return normalizeAccountPoolStickyLimit(anthropicAccountPoolConfig(config).stickyLimit);
  }

  function anthropicPoolStrategy(config: OcxConfig): OcxAccountPoolRotationStrategy {
    return normalizeAccountPoolStrategy(anthropicAccountPoolConfig(config).strategy);
  }

  function isActiveUnderFillFirstThreshold(config: OcxConfig, accountId: string, model?: string): boolean {
    const threshold = anthropicAccountAutoSwitchThreshold(config, accountId);
    if (threshold <= 0) return true;
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    if (window === "weekly" && exhausted5h(accountId)) return false;
    // Unknown usage must not force fill-first to abandon the active account.
    if (!hasKnownUsage(config, accountId, model)) return true;
    return usageScore(config, accountId, model) < threshold;
  }

  /**
   * Fill-first: keep eligible active under threshold; otherwise advance to the next
   * eligible id in stable sorted order after the current active (wrapping).
   */
  function pickFillFirstAnthropicAccount(
    config: OcxConfig,
    decision: AnthropicRouteDecision | null,
    model: string | undefined,
    set: ReturnType<typeof getAccountSet>,
    eligible: string[],
  ): string | null {
    if (eligible.length === 0) return null;

    const active = set?.activeAccountId;
    if (active && eligible.includes(active) && !anthropicModelExhausted(active, model) && isActiveUnderFillFirstThreshold(config, active, model)) {
      return active;
    }

    if (!active || !set) {
      const ordered = usesDeclaredRouteOrder(eligible, decision) ? eligible : [...eligible].sort((a, b) => a.localeCompare(b));
      for (const id of ordered) {
        if (isActiveUnderFillFirstThreshold(config, id, model)) return id;
      }
      return ordered[0] ?? null;
    }

    return pickNextFillFirstAnthropicAccount(config, active, eligible, decision, model, set);
  }

  /**
   * Unbound new-session pick for round-robin / fill-first. Returns null to fall through
   * to the legacy quota path (or when the strategy is quota).
   */
  function pickUnboundStrategyAccount(
    config: OcxConfig,
    decision: AnthropicRouteDecision | null,
    model: string | undefined,
    set: ReturnType<typeof getAccountSet>,
    eligible: string[],
  ): { accountId: string; reason: "round-robin" | "fill-first" } | null {
    const strategy = anthropicPoolStrategy(config);
    if (strategy === "quota") return null;

    if (strategy === "round-robin") {
      const limit = stickyLimitForPool(config);
      const picked = peekRoundRobinAccount(poolKey, roundRobinCandidates(config, eligible, model), limit);
      if (!picked) return null;
      return { accountId: picked, reason: "round-robin" };
    }

    if (strategy === "fill-first") {
      const picked = pickFillFirstAnthropicAccount(config, decision, model, set, eligible);
      if (!picked) return null;
      return { accountId: picked, reason: "fill-first" };
    }

    return null;
  }

  /**
   * Resolve which Anthropic OAuth account should serve this session.
   * When the pool is disabled, retain the active account unless the operator paused it.
   */
  function resolveAnthropicAccountForSession(
    sessionKey: string | null | undefined,
    config: OcxConfig,
    now = Date.now(),
    decision: AnthropicRouteDecision | null = null,
    model?: string,
    options?: AnthropicResolveOptions,
  ): AnthropicAccountSelection {
    if (!admitted(config)) return { accountId: null, reason: "none", routePosition: decision?.position };
    const set = getAccountSet(PROVIDER);
    if (!set || set.accounts.length === 0) return { accountId: null, reason: "none", ...(decision ? { routePosition: decision.position } : {}) };
    const scoped = decision && !decision.fallback
      ? set.accounts.filter(account => decision.accounts.includes(account.id)) : set.accounts;
    if (scoped.length > 0 && scoped.every(account => account.paused === true)) {
      return { accountId: null, reason: "paused", routePosition: decision?.position };
    }

    if (manualPreference === undefined) {
      manualPreference = set.selectionRevision !== undefined
        ? { accountId: set.activeAccountId, storeAccountId: set.activeAccountId, revision: set.selectionRevision }
        : null;
    }

    const eligible = admittedCandidates(set, now, model, decision, "placement", { widen: true });
    if (eligible.length === 0) {
      // Pause, removal and reauthentication are not cooldown evidence. Classify only
      // usable members of this strict route (or the ordinary pool after fallback widens).
      const recoverable = set.accounts
        .filter(account => !decision || decision.fallback || decision.accounts.includes(account.id))
        .map(account => anthropicAdmissionFor(account.id, now, model, set))
        .filter(admission => admission.recoverable);
      const cooled = recoverable.length > 0 && recoverable.every(admission => admission.kind === "held");
      if (cooled || decision) return { accountId: null, reason: cooled ? "all-cooled" : "none", routePosition: decision?.position };
    }

    if (!isAnthropicAccountPoolEnabled(config)) {
      // Disabled proactive rotation does not authorize a paused slot or an entirely cooled pool.
      if (anthropicPausedOrHeld(anthropicAdmissionFor(set.activeAccountId, now, model, set))) {
        return { accountId: eligible[0] ?? null, reason: eligible.length > 0 ? "only-eligible" : "none" };
      }
      return { accountId: set.activeAccountId, reason: "pool-disabled" };
    }

    if (manualPreference && (manualPreference.storeAccountId !== set.activeAccountId || manualPreference.revision !== set.selectionRevision)) {
      manualPreference = null;
    }
    const key = affinityKey(sessionKey);
    const family = model ? anthropicModelFamily(model) : undefined;
    const useFamilyAffinity = options?.readOnly === true && options?.ignoreFamilyAffinity !== true;
    const canMutateFamily = !options?.readOnly || options?.allowFamilyAffinityBind === true;
    const preserveBaseOnFamilyLimit = useFamilyAffinity && options?.allowFamilyAffinityBind === true;
    const baseAffined = key ? sessionAffinity.get(key, set, now, options?.readOnly) : undefined;
    const validFamilyAffined = useFamilyAffinity && key && family ? sessionAffinity.getFamily(key, family, set, now, !canMutateFamily) : undefined;

    let detour = false, familyDetourRetires = false, usingFamilyAffinity = false, baseAffinedId: string | undefined, affinedId: string | undefined, resolvedPoolMove: AnthropicPoolMove | undefined, unusableBinding = false;
    const finishResolvedMove = (pickedAccountId: string, pickedReason: AnthropicAccountSelectionReason): AnthropicAccountSelection => {
      const returningHome = usingFamilyAffinity && familyDetourRetires && pickedAccountId === baseAffinedId;
      const keepDetour = detour && !returningHome;
      const bindFamily = keepDetour && family !== undefined && familyDetourRetires && pickedAccountId !== baseAffinedId;
      const move = resolvedPoolMove?.fromAccountId !== pickedAccountId ? resolvedPoolMove : undefined;
      if (key && move && !bindFamily && (options?.readOnly ? Boolean(options?.recordDetour) && (!returningHome || !canMutateFamily) : keepDetour)) {
        sessionAffinity.recordDetourOrigin(key, move.fromAccountId, pickedAccountId, move.cause, model, set, options?.detourAgentId);
      }
      return { accountId: pickedAccountId, reason: pickedReason, routePosition: decision?.position,
        ...(keepDetour ? { detour: true as const } : {}), ...(bindFamily ? { familyAffinityBind: true as const } : {}),
        ...(move ? { poolMove: move } : unusableBinding && pickedAccountId !== affinedId ? { unusable: true as const } : {}) };
    };
    if (key) {
      baseAffinedId = baseAffined?.accountId;
      usingFamilyAffinity = validFamilyAffined !== undefined;
      const affined = validFamilyAffined ?? baseAffined;
      affinedId = affined?.accountId;
      if (affined && now - affined.lastUsedAt <= AFFINITY_IDLE_TTL_MS) {
        const affinedAdmission = anthropicAdmissionFor(affined.accountId, now, model, set);
        const stillUsable = anthropicBindingSurvives(affinedAdmission);
        const leavesIdle = !manualPreference && now - affined.lastUsedAt > PROMPT_CACHE_MAX_LIFETIME_MS
          && !isActiveUnderFillFirstThreshold(config, affined.accountId, model)
          && eligible.some(id => id !== affined.accountId && hasKnownUsage(config, id, model)
            && isActiveUnderFillFirstThreshold(config, id, model) && (!model || !anthropicModelExhausted(id, model)));
        const accountQuota = model ? anthropicAccountQuotaExhausted(affined.accountId) : anthropicModelExhausted(affined.accountId);
        const modelQuota = model !== undefined && anthropicModelExhausted(affined.accountId, model);
        const familyRejected = model !== undefined && anthropicFamilyRejected(affined.accountId, model, now);
        const familyQuotaExhausted = modelQuota || familyRejected;
        const bindingSurvivesForRequest = !leavesIdle && stillUsable && !accountQuota
          && (preserveBaseOnFamilyLimit || !familyQuotaExhausted);
        const modelCanUseBinding = bindingSurvivesForRequest && !familyQuotaExhausted;
        // A chat refused twice here is sent to the sibling proposed for it while its binding stays until that sibling serves it.
        const moveTo = modelCanUseBinding && sessionKey ? sessionMoves.proposedTarget(sessionKey, affined.accountId, now, affinityResetGeneration) : undefined;
        if (moveTo && eligible.includes(moveTo) && !(model && anthropicModelExhausted(moveTo, model))) {
          if (!options?.readOnly || options?.recordDetour) sessionAffinity.recordDetourOrigin(key, affined.accountId, moveTo, "pool_transient_detour", model, set, options?.detourAgentId);
          return { accountId: moveTo, reason: "only-eligible", routePosition: decision?.position, detour: true,
            poolMove: { fromAccountId: affined.accountId, cause: "pool_transient_detour" } };
        }
        if (modelCanUseBinding && admittedCandidates(set, now, model, decision, "own", { widen: true }).includes(affined.accountId)) {
          if (usingFamilyAffinity && family) {
            if (canMutateFamily) sessionAffinity.setFamily(key, family, affined.accountId, now, set);
          } else if (!options?.readOnly) sessionAffinity.set(key, { ...affined, lastUsedAt: now }, set);
          const returnMove = sessionAffinity.detourReturnMove(key, affined.accountId, model, set, options?.detourAgentId);
          return { accountId: affined.accountId, reason: "affinity", routePosition: decision?.position, ...(returnMove ? { poolMove: returnMove } : {}) };
        }
        if (usingFamilyAffinity) {
          familyDetourRetires = !stillUsable || !modelCanUseBinding || leavesIdle || familyRejected;
          if (canMutateFamily && family && familyDetourRetires) sessionAffinity.deleteFamily(key, family);
          detour = baseAffined !== undefined
            ? anthropicBindingSurvives(anthropicAdmissionFor(baseAffined.accountId, now, model, set))
              && !anthropicAccountQuotaExhausted(baseAffined.accountId)
            : bindingSurvivesForRequest;
        } else {
          if (!stillUsable && !options?.readOnly) sessionAffinity.delete(key);
          detour = bindingSurvivesForRequest;
          familyDetourRetires = preserveBaseOnFamilyLimit && familyQuotaExhausted;
        }
        if (affinedAdmission.recoverable) {
          const quotaHold = affinedAdmission.kind === "held" && (affinedAdmission.reason === "family" || affinedAdmission.hold?.quota === true);
          const quotaOrIdle = quotaHold || leavesIdle || accountQuota || familyQuotaExhausted;
          resolvedPoolMove = { fromAccountId: affined.accountId, cause: quotaOrIdle ? "pool_usage_limit" : "pool_transient_detour" };
          if (quotaOrIdle && (!options?.readOnly || (usingFamilyAffinity && canMutateFamily))) recordPoolSeatRelease(formatPoolSeatProviderId(instance, affined.accountId), now);
        } else unusableBinding = true;
      }
    }

    const rerouting = resolvedPoolMove !== undefined || unusableBinding;

    // A manual choice is a one-dispatch preference, not a lower-priority quota hint.
    // Consume it only after admission commits, so a failed token lookup cannot spend it.
    // Applied after checking any surviving/retired family affinity so poolMove and
    // detour provenance are preserved cleanly without bypassing finishResolvedMove.
    if (manualPreference && (!baseAffined || rerouting)) {
      const chosen = manualPreference.accountId;
      if (!anthropicModelExhausted(chosen, model) && eligible.includes(chosen)) {
        return finishResolvedMove(chosen, "manual");
      }
    }

    const strategy = anthropicPoolStrategy(config);
    // No session identity (Desktop turns without a sticky key): hold the current
    // active under RR/fill-first instead of treating every turn as a new session.
    // Round-robin only when there is a real new-session key (or active is unusable).
    const activeOk = eligible.includes(set.activeAccountId) && !anthropicModelExhausted(set.activeAccountId, model);
    if (!key && (strategy === "round-robin" || strategy === "fill-first") && activeOk) return { accountId: set.activeAccountId, reason: "active", routePosition: decision?.position };

    const strategyPick = pickUnboundStrategyAccount(config, decision, model, set, eligible);
    if (strategyPick) {
      return finishResolvedMove(strategyPick.accountId, strategyPick.reason);
    }

    const threshold = anthropicAccountAutoSwitchThreshold(config, set.activeAccountId);

    let accountId: string | null = null;
    let reason: AnthropicAccountSelectionReason = "none";

    if (rerouting) {
      const picked = pickLowestUsage(config, affinedId, eligible, model, undefined, set)
        ?? pickLowestUsage(config, undefined, eligible, model, undefined, set);
      if (picked) {
        accountId = picked;
        reason = "lowest-usage";
      } else if (activeOk) {
        accountId = set.activeAccountId;
        reason = "active";
      }
    } else if (threshold > 0) {
      const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
      const preferHighHeadroom = (options?.estimatedPromptBytes ?? 0) >= LARGE_PROMPT_PLACEMENT_BYTES
        || (model !== undefined && anthropicModelFamily(model) === "Fable");
      // Unknown usage must NOT force a switch away from the healthy active account.
      // Large prompts (>= 50k tokens) and Fable sessions skip the sticky active shortcut and start on the
      // lowest-utilization seat so multi-hundred-thousand-token caches are not immediately evicted.
      if (activeOk
        && !preferHighHeadroom
        && !(window === "weekly" && exhausted5h(set.activeAccountId))
        && (!hasKnownUsage(config, set.activeAccountId, model) || usageScore(config, set.activeAccountId, model) < threshold)) {
        accountId = set.activeAccountId;
        reason = "active";
      } else {
        const picked = pickLowestUsage(config, undefined, eligible, model, undefined, set);
        if (picked) {
          accountId = picked;
          reason = activeOk && picked === set.activeAccountId ? "active" : "lowest-usage";
        } else if (activeOk) {
          accountId = set.activeAccountId;
          reason = "active";
        }
      }
    } else if (activeOk) {
      accountId = set.activeAccountId;
      reason = "active";
    } else {
      const picked = pickLowestUsage(config, set.activeAccountId, eligible, model, undefined, set);
      if (picked) {
        accountId = picked;
        reason = "only-eligible";
      }
    }

    if (!accountId) {
      const anyCooled = set.accounts.some(a => (!decision || decision.accounts.includes(a.id)) && anthropicCooled(anthropicAdmissionFor(a.id, now, model, set)));
      return { accountId: null, reason: anyCooled ? "all-cooled" : "none", routePosition: decision?.position };
    }

    return finishResolvedMove(accountId, reason);
  }

  /** Shared local refusal policy for Responses and native Messages after asynchronous waits. */
  async function resolveAnthropicDispatchSelection(
    config: OcxConfig,
    sessionKey: string | null = null,
    decision: AnthropicRouteDecision | null = null,
    model?: string,
    options?: AnthropicResolveOptions,
  ): Promise<AnthropicAccountSelection & { accountId: string }> {
    const now = Date.now();
    const selection = resolveAnthropicAccountForSession(sessionKey, config, now, decision, model, options);
    if (selection.reason === "all-cooled") throw anthropicPoolCooldownError(now, decision, model);
    if (selection.reason === "paused" || !selection.accountId || anthropicAdmissionFor(selection.accountId, now, model).kind !== "ok") {
      const { OAuthAccountPausedError, OAuthLoginRequiredError } = await import("./index");
      const active = getAccountSet(PROVIDER)?.activeAccountId;
      if (selection.reason === "paused" || (!isAnthropicAccountPoolEnabled(config) && active
        && getAccountCredentialWithStatus(PROVIDER, active)?.paused)) throw new OAuthAccountPausedError();
      throw new OAuthLoginRequiredError(PROVIDER);
    }
    return selection as AnthropicAccountSelection & { accountId: string };
  }
  const resolveAnthropicDispatchAccountId = async (
    config: OcxConfig, sessionKey: string | null = null, decision: AnthropicRouteDecision | null = null, model?: string, options?: AnthropicResolveOptions,
  ): Promise<string> => (await resolveAnthropicDispatchSelection(config, sessionKey, decision, model, options)).accountId;

  function bindAnthropicSessionAffinity(sessionKey: string | null | undefined, accountId: string, now = Date.now(), set?: ReturnType<typeof getAccountSet>, deferAuxClear = false): void {
    const key = affinityKey(sessionKey);
    if (!key || !normalizeAffinityComponent(accountId)) return;
    unconfirmedNewBinds.delete(key);
    if (!deferAuxClear) {
      const previous = sessionAffinity.get(key, set, now);
      if (previous !== undefined && previous.accountId !== accountId) {
        sessionAffinity.clearFamilyForKey(key);
        sessionAffinity.clearDetourForKey(key);
      } else {
        sessionAffinity.clearFamilyForKey(key, accountId);
      }
    }
    sessionAffinity.set(key, { accountId, lastUsedAt: now }, set, deferAuxClear);
  }

  function keepHealthyFamilyBinding(key: string, family: string, accountId: string, model: string, now: number, set: ReturnType<typeof getAccountSet>): boolean {
    const existing = sessionAffinity.getFamily(key, family, set, now);
    return existing !== undefined && existing.accountId !== accountId && now - existing.lastUsedAt <= PROMPT_CACHE_MAX_LIFETIME_MS
      && anthropicBindingSurvives(anthropicAdmissionFor(existing.accountId, now, model, set))
      && !anthropicModelExhausted(existing.accountId, model) && !anthropicFamilyRejected(existing.accountId, model, now);
  }
  function bindAnthropicFamilyAffinity(sessionKey: string | null | undefined, model: string, accountId: string, now = Date.now()): void {
    const key = affinityKey(sessionKey), family = anthropicModelFamily(model), set = getAccountSet(PROVIDER);
    if (!key || !family || !normalizeAffinityComponent(accountId) || !set?.accounts.some(r => r.id === accountId && !r.paused && !r.needsReauth)) return;
    if (sessionAffinity.get(key, set, now, true)?.accountId === accountId) sessionAffinity.deleteFamily(key, family);
    else if (!keepHealthyFamilyBinding(key, family, accountId, model, now, set)) sessionAffinity.setFamily(key, family, accountId, now, set);
  }

  function recordAnthropicDetourOrigin(sessionKey: string | null | undefined, homeAccountId: string, detourAccountId: string, cause: AnthropicPoolMove["cause"], model?: string, _now = Date.now(), agentId?: string): void {
    const key = affinityKey(sessionKey);
    if (key && normalizeAffinityComponent(homeAccountId) && normalizeAffinityComponent(detourAccountId)) sessionAffinity.recordDetourOrigin(key, homeAccountId, detourAccountId, cause, model, getAccountSet(PROVIDER), agentId);
  }

  /** Confirm a fresh Turn-1 binding on its first 2xx; if a detour served Turn 1, rebind to it. */
  function confirmAnthropicSessionAffinity(sessionKey: string | null | undefined, accountId: string, now = Date.now(), model?: string, agentId?: string): void {
    const key = affinityKey(sessionKey);
    if (!key) return;
    sessionAffinity.confirmDetourHome(key, accountId, model, agentId);
    if (agentId) return;
    const pending = unconfirmedNewBinds.get(key);
    if (!pending) return;
    unconfirmedNewBinds.delete(key);
    if (now - pending.at <= UNCONFIRMED_BIND_TTL_MS && pending.accountId !== accountId) bindAnthropicSessionAffinity(sessionKey, accountId, now);
    else if (pending.previousBinding && pending.previousBinding.accountId !== accountId) {
      sessionAffinity.clearFamilyForKey(key);
      sessionAffinity.clearDetourForKey(key);
    } else sessionAffinity.clearFamilyForKey(key, accountId);
  }

  type UnconfirmedBind = { accountId: string; at: number; hadKnownBase: boolean; previousBinding?: { accountId: string; lastUsedAt: number; loginFence?: string } };
  function restoreOrDropUnconfirmed(key: string, pending: UnconfirmedBind, set: ReturnType<typeof getAccountSet>): void {
    if (sessionAffinity.get(key, set)?.accountId !== pending.accountId) return;
    if (
      pending.previousBinding
      && pending.previousBinding.accountId !== pending.accountId
      && sessionAffinity.matchesLoginFence(pending.previousBinding.accountId, pending.previousBinding.loginFence, set)
      && anthropicBindingSurvives(anthropicAdmissionFor(pending.previousBinding.accountId, Date.now(), undefined, set))
    ) {
      sessionAffinity.set(key, pending.previousBinding, set, true);
    } else {
      sessionAffinity.deleteBase(key, !pending.hadKnownBase);
    }
  }
  /** Drop an unconfirmed Turn-1 cold binding (or restore its prior binding on a failed move) before any 2xx. */
  function releaseUnconfirmedAnthropicSessionAffinity(sessionKey: string | null | undefined, accountId: string): boolean {
    const key = affinityKey(sessionKey);
    const pending = key ? unconfirmedNewBinds.get(key) : undefined;
    if (!key || !pending || pending.accountId !== accountId) return false;
    unconfirmedNewBinds.delete(key);
    restoreOrDropUnconfirmed(key, pending, getAccountSet(PROVIDER));
    return true;
  }

  /** Apply a settled proposal only to a chat still bound to `fromAccountId` under the reset generation it was proposed in. */
  function moveAnthropicSessionAffinity(sessionKey: string | null | undefined, fromAccountId: string, toAccountId: string, resetGeneration: number, now = Date.now()): boolean {
    const key = affinityKey(sessionKey);
    if (!key || resetGeneration !== affinityResetGeneration || sessionAffinity.get(key, undefined, now)?.accountId !== fromAccountId) return false;
    bindAnthropicSessionAffinity(sessionKey, toAccountId, now);
    return true;
  }

  function clearAnthropicSessionAffinityForAccount(accountId: string): void {
    const set = getAccountSet(PROVIDER);
    for (const [key, row] of unconfirmedNewBinds) {
      if (row.previousBinding?.accountId === accountId) delete row.previousBinding;
      if (row.accountId === accountId) {
        unconfirmedNewBinds.delete(key);
        restoreOrDropUnconfirmed(key, row, set);
      }
    }
    sessionAffinity.invalidate(set, id => id !== accountId);
    // The roster just lost or changed a member. This is the account-removal path, so the next
    // activation question must re-read rather than answer from a count taken while the account
    // was still present -- otherwise a delete leaves a stale quorum for the length of the TTL.
    quorumCache = null;
  }

  /**
   * Record a 429 for `failedAccountId`, cool it, clear its affinity, and pick a failover
   * account. Does NOT promote the store active account — caller should promote only after a
   * successful retry (or token resolve).
   */
  function rotateAnthropicAccountOn429(
    config: OcxConfig,
    failedAccountId: string,
    retryAfterHeader: string | null | undefined,
    sessionKey?: string | null,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
    decision: AnthropicRouteDecision | null = null,
    model?: string,
  ): string | null {
    return rotateAnthropicAccountOnRefusal(config, failedAccountId, 429, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model);
  }

  /** The caller proves that a 403 is an account refusal before entering this pool policy. */
  function rotateAnthropicAccountOnRefusal(
    config: OcxConfig,
    failedAccountId: string,
    status: 429 | 403,
    retryAfterHeader: string | null | undefined,
    sessionKey?: string | null,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
    decision: AnthropicRouteDecision | null = null,
    model?: string,
    excludedAccountIds?: ReadonlySet<string>,
  ): string | null {
    if (!recordAnthropicAccountRefusal(config, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders)) return null;

    // The pool's strategy is a PROACTIVE policy. When the pool is disabled, reactive
    // presence-only recovery must not silently reactivate round-robin/fill-first merely
    // because those dormant values remain in config. The quota picker is the neutral
    // recovery policy already used by the default strategy.
    const next = isAnthropicAccountPoolEnabled(config)
      ? pickAlternateAnthropicAccount(config, failedAccountId, now, decision, model, excludedAccountIds)
      : pickLowestUsage(config, failedAccountId, admittedCandidates(getAccountSet(PROVIDER), now, model, null, "placement", { widen: false }), model, excludedAccountIds);
    if (!next) {
      console.warn(`[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}no eligible replacement; returning ${status}`);
      return null;
    }

    console.warn(status === 403
      ? `[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}account unavailable (403); failing over`
      : `[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}429 on ${formatAnthropicAccountOrdinal(failedAccountId)}; failing over to ${formatAnthropicAccountOrdinal(next)}`);

    return next;
  }

  /** Record the account refusal even when this request has no remaining retry sends. */
  function recordAnthropicAccount429(
    config: OcxConfig,
    failedAccountId: string,
    retryAfterHeader: string | null | undefined,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  ): boolean {
    return recordAnthropicAccountRefusal(config, failedAccountId, 429, retryAfterHeader, now, rateLimitHeaders);
  }

  /** Account entitlement refusals use a finite backoff; renewing a plan does not require login. */
  function recordAnthropicAccountRefusal(
    config: OcxConfig,
    failedAccountId: string,
    status: 429 | 403,
    retryAfterHeader: string | null | undefined,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  ): boolean {
    if (!admitted(config)) return false;
    const refused = getAccountCredential(PROVIDER, failedAccountId);
    if (refused) refusedCredential.set(failedAccountId, credentialGeneration(refused));
    // Reactive 429 failover is NOT gated on the pool flag. That flag buys PROACTIVE routing --
    // session affinity, quota-ranked new-session selection, autoSwitchThreshold, strategy -- all
    // of which move a HEALTHY request and stay opt-in. Rotating away from an account upstream has
    // just rate-limited is a different thing: it only ever runs after a refusal, and stranding a
    // 429 while a second logged-in account sits idle is a defect, not a configuration choice.
    // Presence is the activation rule, the same one an apiKeyPool of two keys already uses.
    // A sent turn may finish after its account is paused; its one remaining successor is
    // still a valid reactive recovery even though the current unpaused quorum is now one.
    if (!isAnthropicAccountPoolEnabled(config) && !hasAnthropicFailoverQuorum(now)
      && !getAccountCredentialWithStatus(PROVIDER, failedAccountId)?.paused) return false;

    if (status === 429) {
      const headers = rateLimitHeaders ?? new Headers();
      const kind = classifyAnthropic429({ get: name => name === "retry-after" ? retryAfterHeader ?? null : headers.get(name) }, now);
      if (kind !== "shared-quota") {
        if (kind === "transient-rate") pauseAnthropicRateAdmission(failedAccountId, now + (anthropicRetryAfterMs(retryAfterHeader, now) ?? 100));
        return false;
      }
    }

    // Retry-After first: it is the header written FOR this decision. The rejected window's
    // reset is the fallback, because a 429 that omits Retry-After still carries it -- and
    // without that fallback such a refusal cools for the 60s default and the exhausted
    // account is back in the rotation a minute later.
    const parsedRetry = parseRetryAfterMs(retryAfterHeader, now);
    const resetDerived = status === 429 && parsedRetry === undefined ? parseRateLimitReset(rateLimitHeaders, now) : undefined;
    const quotaResetAt = status === 429 ? rejectedWindowsResetAt(rateLimitHeaders, now) : undefined;
    const windowResets = status === 429 ? rejectedWindowResetsIn(rateLimitHeaders, now) : {};
    const refusedGen = refused ? credentialGeneration(refused) : undefined;
    const cooldownMs = parsedRetry ?? resetDerived?.delayMs ?? (status === 403 ? ACCOUNT_REFUSAL_COOLDOWN_MS : DEFAULT_COOLDOWN_MS);
    const cooldownGeneration = noteAnthropicCooldownMutation(failedAccountId);
    upstreamHealth.set(failedAccountId, {
      cooldownUntil: now + cooldownMs,
      cooldownSource: parsedRetry !== undefined
        ? "retry-after"
        : resetDerived !== undefined ? "reset-derived" : "default",
      ...(resetDerived ? { rejectedQuotaWindows: resetDerived.rejectedQuotaWindows } : {}),
      cooldownGeneration,
      refusalGeneration: cooldownGeneration,
      recordedAt: now,
      refusalStatus: status,
      refusedQuotaWindows: status === 429 ? rejectedQuotaWindowsIn(rateLimitHeaders) : [],
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      ...(Object.keys(windowResets).length > 0 ? { windowResets } : {}),
      ...(refusedGen !== undefined ? { credentialGeneration: refusedGen } : {}),
    });
    sweepExpiredOnWrite(now);
    console.warn(`[${instance}-pool] ${status === 403 ? "account unavailable (403)" : "usage limit (429)"} on ${formatAnthropicAccountOrdinal(failedAccountId)};`
      + ` held ${Math.max(1, Math.ceil(cooldownMs / 1000))}s, its sessions move on their next turn`);
    // A released seat's sessions are placed anew; that placement is the pool's, so a later
    // read-only request that finds no binding must not be reported as a credential change.
    if (status === 429) sessionAffinity.markReleasedForAccount(failedAccountId);
    clearAnthropicSessionAffinityForAccount(failedAccountId);
    // Every conversation bound to this seat moves on its next turn because the seat ran out, not
    // because its account changed for any other reason: the outcome line names that cause.
    if (status === 429) recordPoolSeatRelease(formatAnthropicProviderForLog(instance, failedAccountId), now);
    notePoolRotationFailure(poolKey, failedAccountId);
    // The refused account changed the eligible roster even when no retry send remains.
    quorumCache = null;

    return true;
  }

  /** Commit the selected account before dispatch; rejected proposals have no routing side effects. */
  async function promoteAnthropicActiveAccount(
    accountId: string,
    expectedSelection: OAuthAccountSelection | null,
    options: AnthropicSelectionRoutingOptions,
  ): Promise<OAuthAccountSelection | null> {
    if (!admitted(options.config)) return null;
    if (!expectedSelection || !isAnthropicAccountAdmitted(accountId, { model: options.model, decision: options.routeDecision ?? null })) return null;
    const committed = await commitOAuthAccountSelection(PROVIDER, accountId, {
      expectedSelection,
      expectedCredentialGeneration: options.expectedCredentialGeneration,
      requireUsableAccount: true,
    });
    if (!committed) return null;
    return commitAnthropicSelectionRouting(accountId, expectedSelection, committed, options) ? committed : null;
  }

  /** Main's shared selection owner calls this only after its authoritative commit succeeds. */
  function commitAnthropicSelectionRouting(
    accountId: string,
    expectedSelection: OAuthAccountSelection,
    committed: OAuthAccountSelection,
    options: AnthropicSelectionRoutingOptions,
  ): boolean {
    const finalizeManualPreference = (now: number, committedOk: boolean): void => {
      const restored = clearedManualBeforeCommit;
      clearedManualBeforeCommit = null;
      if (manualPreference === undefined) {
        if (committedOk) manualPreference = null;
        return;
      }
      const keep = (candidateId: string) =>
        !committedOk || (options.reason !== "manual" && candidateId !== accountId && (options.intent === "serve" || anthropicSteerUntil(candidateId, now) !== undefined));
      if (restored
        && restored.before.storeAccountId === expectedSelection.accountId
        && restored.before.revision === expectedSelection.revision
        && restored.after.accountId === committed.accountId
        && restored.after.revision === committed.revision) {
        if (keep(restored.before.accountId)) {
          manualPreference = { accountId: restored.before.accountId, storeAccountId: committed.accountId, revision: committed.revision };
        }
      } else if (manualPreference
        && manualPreference.storeAccountId === expectedSelection.accountId
        && manualPreference.revision === expectedSelection.revision
        && !keep(manualPreference.accountId)) {
        manualPreference = null;
      }
    };
    const now = Date.now();
    if (!admitted(options.config)) { finalizeManualPreference(now, false); return false; }
    const set = getAccountSet(PROVIDER);
    const targetAccount = set?.accounts.find(account => account.id === accountId);
    if (!set || targetAccount?.paused || committed.accountId !== accountId
      || ((options.routeDecision || isAnthropicAccountPoolEnabled(options.config) || options.intent === "serve")
        && !admittedCandidates(set, now, options.model, options.routeDecision ?? null, "own", { widen: true }).includes(accountId))) {
      finalizeManualPreference(now, false);
      return false;
    }
    if (set.activeAccountId !== committed.accountId || set.selectionRevision !== committed.revision) {
      finalizeManualPreference(now, false);
      return false;
    }
    if (isAnthropicAccountPoolEnabled(options.config)) {
      // Only a placement the ring made, or an operator's pick, advances it. A keyless turn on the active
      // account or a refusal's alternate is not a placement, and re-seeding the ring for one cleared its
      // weights, so the next new session took the first account again. A rotation that disagrees with its
      // peek (a reading crossed the threshold between the two) keeps the ring as advanced.
      if (anthropicPoolStrategy(options.config) === "round-robin" && options.intent !== "serve" && (options.reason === "round-robin" || options.reason === "manual")) {
        const limit = stickyLimitForPool(options.config);
        const picked = pickRoundRobinAccount(poolKey,
          roundRobinCandidates(options.config, admittedCandidates(set, now, options.model, options.routeDecision ?? null, "placement", { widen: true }), options.model), limit);
        if (picked !== accountId && options.reason === "manual") seedPoolRotationAccount(poolKey, accountId);
        notePoolRotationSuccess(poolKey, accountId, limit);
      }
      const key = affinityKey(options.sessionKey);
      const bound = key ? sessionAffinity.get(key, set, now) : undefined;
      const family = options.model !== undefined ? anthropicModelFamily(options.model) : undefined;
      const boundAccountExhausted = options.model !== undefined && bound !== undefined
        && anthropicAccountQuotaExhausted(bound.accountId);
      const boundSurvives = bound !== undefined && anthropicBindingSurvives(anthropicAdmissionFor(bound.accountId, now, options.model, set));
      const boundFamilyExhausted = bound !== undefined && options.model !== undefined
        && (anthropicModelExhausted(bound.accountId, options.model) || anthropicFamilyRejected(bound.accountId, options.model, now));
      const boundQuotaExhausted = boundAccountExhausted || boundFamilyExhausted;
      const boundFamily = key && family !== undefined ? sessionAffinity.getFamily(key, family, set, now, true) : undefined;
      const boundFamilySurvives = boundFamily !== undefined && boundFamily.accountId !== accountId
        && anthropicBindingSurvives(anthropicAdmissionFor(boundFamily.accountId, now, options.model, set))
        && !anthropicAccountQuotaExhausted(boundFamily.accountId);
      const preParentFamilyRetire = bound === undefined && family !== undefined && options.familyAffinityBind === true;
      if (key && options.intent === "serve" && preParentFamilyRetire) {
        if (!keepHealthyFamilyBinding(key, family, accountId, options.model!, now, set)) sessionAffinity.setFamily(key, family, accountId, now, set);
      } else if (!(options.intent === "serve" && ((bound !== undefined && bound.accountId !== accountId && boundSurvives && !boundQuotaExhausted) || (!options.ignoreFamilyAffinity && bound === undefined && boundFamilySurvives)))) {
        const priorUnconfirmed = key ? unconfirmedNewBinds.get(key) : undefined;
        const previousBinding = priorUnconfirmed && bound && priorUnconfirmed.accountId === bound.accountId
          ? priorUnconfirmed.previousBinding
          : bound && bound.accountId !== accountId
            ? { accountId: bound.accountId, lastUsedAt: bound.lastUsedAt, loginFence: bound.loginFence }
            : undefined;
        const hadKnownBase = priorUnconfirmed && bound && priorUnconfirmed.accountId === bound.accountId
          ? priorUnconfirmed.hadKnownBase
          : key ? (bound !== undefined || sessionAffinity.hasKnownBaseKey(key)) : false;
        const trackUnconfirmed = Boolean(key && (!bound || bound.accountId !== accountId) && (options.intent === "place" || boundQuotaExhausted));
        bindAnthropicSessionAffinity(options.sessionKey, accountId, now, set, trackUnconfirmed);
        if (trackUnconfirmed && key) {
          for (const [k, row] of unconfirmedNewBinds) { if (now - row.at > UNCONFIRMED_BIND_TTL_MS) unconfirmedNewBinds.delete(k); else break; }
          unconfirmedNewBinds.delete(key);
          unconfirmedNewBinds.set(key, { accountId, at: now, hadKnownBase, ...(previousBinding ? { previousBinding } : {}) });
          for (const oldest of unconfirmedNewBinds.keys()) { if (unconfirmedNewBinds.size <= MAX_UNCONFIRMED_BINDS) break; unconfirmedNewBinds.delete(oldest); }
        }
      }
    }
    finalizeManualPreference(now, true);
    return true;
  }

  /**
   * Manual selection steers sessions that hold no usable binding: it fences in-flight automatic
   * picks and seeds the RR ring so the next unbound session takes the operator-chosen account.
   * A bound session keeps its account, where its prompt cache lives, until that account can no
   * longer serve it; `resetAnthropicSessionAffinityConfirmed` is the explicit evacuation.
   */
  function resetAnthropicRoutingForManualSelection(accountId: string): void {
    manualSelectionGeneration++;
    const selected = captureOAuthAccountSelection(PROVIDER);
    manualPreference = selected ? { accountId: selected.accountId, storeAccountId: selected.accountId, revision: selected.revision } : null;
    clearedManualBeforeCommit = null;
    seedPoolRotationAccount(poolKey, accountId);
    // A manual account selection is an operator statement about the roster; do not answer the
    // next activation question from a count read before it.
    quorumCache = null;
  }

  async function flushAnthropicManualSelectionReset(): Promise<boolean> {
    if (!manualResetPending) return true;
    const generation = manualSelectionGeneration;
    const persisted = await sessionAffinity.flushConfirmed();
    if (persisted && generation === manualSelectionGeneration) manualResetPending = false;
    return persisted && generation === manualSelectionGeneration;
  }

  /** Complete a reset without selecting, resuming or requiring an account. */
  async function resetAnthropicSessionAffinityConfirmed(): Promise<boolean> {
    affinityResetGeneration++;
    sessionAffinity.clear();
    unconfirmedNewBinds.clear();
    manualSelectionGeneration++;
    manualResetPending = true;
    return flushAnthropicManualSelectionReset();
  }

  /** Publish pause invalidation without clearing bindings of unrelated eligible accounts. */
  async function flushAnthropicAccountPause(): Promise<boolean> {
    sessionAffinity.invalidate(); // Also hydrates when the pause event preceded this routing owner.
    if (manualResetPending) return flushAnthropicManualSelectionReset();
    return sessionAffinity.flushConfirmed();
  }

  /**
   * Resolve a bearer for pool traffic without adopting a newer global Claude CLI
   * credential into a background multiauth `local-cli` slot (same fail-closed rule
   * as quota probes).
   */
  async function getAnthropicPoolAccessToken(accountId: string): Promise<string> {
    const row = getAccountCredentialWithStatus(PROVIDER, accountId);
    if (row?.paused) {
      const { OAuthAccountPausedError } = await import("./index");
      throw new OAuthAccountPausedError();
    }
    const stored = row?.credential;
    if (!stored) {
      const { OAuthLoginRequiredError } = await import("./index");
      throw new OAuthLoginRequiredError(PROVIDER);
    }
    if (instance === "anthropic2" && stored.source === "local-cli") {
      const { OAuthLoginRequiredError } = await import("./index");
      throw new OAuthLoginRequiredError(instance);
    }
    if (stored.expires > Date.now() + REFRESH_SKEW_MS) return stored.access;
    if (!canRefreshAnthropicPoolAccount(accountId)) {
      throw new Error("background local-cli token expired; refuse CLI-adopting refresh for pool");
    }
    const { getValidAccessTokenForAccount } = await import("./index");
    return getValidAccessTokenForAccount(PROVIDER, accountId);
  }

  /** Resolve through the pool's local-CLI restrictions, then bind the exact returned generation. */
  async function getAnthropicPoolAccessSnapshot(accountId: string): Promise<OAuthAccessSnapshot> {
    const accessToken = await getAnthropicPoolAccessToken(accountId);
    const row = getAccountCredentialWithStatus(PROVIDER, accountId);
    if (row?.paused) {
      const { OAuthAccountPausedError } = await import("./index");
      throw new OAuthAccountPausedError();
    }
    if (!row || row.needsReauth || row.credential.access !== accessToken
      || row.credential.expires <= Date.now()) {
      throw new Error("Anthropic pool credential changed during account selection");
    }
    return { provider: PROVIDER, accountId, accessToken, generation: credentialGeneration(row.credential) };
  }

  /**
   * Whether the pool may refresh this account's token. Background `local-cli` slots must not
   * adopt the global Claude CLI credential (same fail-closed rule as quota probes).
   */
  function canRefreshAnthropicPoolAccount(
    accountId: string,
    set: ReturnType<typeof getAccountSet> = getAccountSet(PROVIDER),
  ): boolean {
    const account = set?.accounts.find(row => row.id === accountId);
    if (!account || account.paused) return false;
    const cred = account.credential;
    if (!cred) return false;
    if (instance === "anthropic2" && cred.source === "local-cli") return false;
    if (cred.source !== "local-cli") return true;
    return set?.activeAccountId === accountId;
  }

  // Pause changes eligibility, not health. Do not reset cooldowns or cancel sent turns.
  function onPause(): void {
    quorumCache = null;
    sessionAffinity.invalidate();
  }
  // A threshold write must fence in-flight automatic proposals, but it does not
  // revoke an operator's one-dispatch choice. Rebase only that still-owned choice;
  // an intervening account change clears it, so an ABA selection is not resurrected.
  function onPolicy(event: Parameters<Parameters<typeof subscribeOAuthAccountRoutingPolicyChanges>[0]>[0]): void {
    if (event.provider !== PROVIDER || !manualPreference) return;
    if (manualPreference.storeAccountId !== event.before.accountId || manualPreference.revision !== event.before.revision) return;
    manualPreference = event.after.accountId === manualPreference.storeAccountId
      ? { accountId: manualPreference.accountId, storeAccountId: event.after.accountId, revision: event.after.revision } : null;
  }
  // Any non-policy selection generation supersedes the pending one-shot choice.
  // Threshold mutations rebase it first, before this generic notification runs.
  function onSelection(event: Parameters<Parameters<typeof subscribeAccountSelections>[0]>[0]): void {
    if (event.provider !== PROVIDER || event.kind !== "oauth") return;
    const snapshot = getAccountSet(PROVIDER);
    sessionAffinity.invalidate(snapshot);
    if (!manualPreference) return;
    if (snapshot?.activeAccountId !== manualPreference.storeAccountId || snapshot.selectionRevision !== manualPreference.revision) {
      clearedManualBeforeCommit = snapshot?.activeAccountId !== undefined && snapshot.selectionRevision !== undefined
        ? { before: manualPreference, after: { accountId: snapshot.activeAccountId, revision: snapshot.selectionRevision } } : null;
      manualPreference = null;
    }
  }
  function onCredentialRotation(accountId: string, previousGeneration: string, nextGeneration: string): (() => void) | undefined {
    const entry = upstreamHealth.get(accountId);
    if (!entry || entry.credentialGeneration !== previousGeneration || !anthropicHealthMatchesCredential(PROVIDER, accountId, entry)) return undefined;
    return () => { if (upstreamHealth.get(accountId) === entry) entry.credentialGeneration = nextGeneration; };
  }
  function reconcile(context: GenerationContext, config?: OcxConfig): number {
    let removed = 0;
    const valid = (id: string) => context.oauthAccountKeys.has(`${instance}\0${id}`) && (!config || admitted(config));
    for (const [id] of upstreamHealth) {
      if (valid(id)) continue;
      noteAnthropicCooldownMutation(id); upstreamHealth.delete(id); removed++;
    }
    removed += sessionAffinity.invalidate(getAccountSet(PROVIDER), valid);
    if (manualPreference && !valid(manualPreference.accountId)) { manualPreference = null; clearedManualBeforeCommit = null; removed++; }
    if (removed > 0) manualSelectionGeneration++;
    quorumCache = null;
    return removed;
  }
  handlers.set(instance, { onPause, onPolicy, onSelection, onCredentialRotation, reconcile });
  return Object.freeze({
    instance, affinityResetGeneration: () => affinityResetGeneration, captureAnthropicManualSelectionGeneration, anthropicAccountPoolConfig,
    isAnthropicAccountPoolEnabled, isAnthropicAccountAdmitted, anthropicAdmissionFor, anthropicAutoSwitchThreshold, anthropicAccountAutoSwitchThreshold,
    captureAnthropicCooldownRecovery, settleAnthropicCooldownRecovery, getAnthropicAccountHealthSnapshot,
    peekAnthropicQuotaHold, recordAnthropicRelayedQuotaHold,
    clearAnthropicAccountCooldown, clearAnthropicAccountCooldownForReading, sweepExpiredAnthropicRoutingHealth, clearAnthropicAccountPoolState,
    anthropicSessionAffinitySizeForTests, hasAnthropicSessionBinding, getEligibleAnthropicAccounts, hasAnthropicFailoverQuorum,
    forgetAnthropicFailoverQuorum, getAnthropicPoolRetryAfterSeconds, anthropicPoolCooldownError,
    anthropicPoolUsageLimitAfterRefusal, anthropicRetryHasAlternate, pickAlternateAnthropicAccount,
    resolveAnthropicAccountForSession, resolveAnthropicDispatchSelection, resolveAnthropicDispatchAccountId, bindAnthropicSessionAffinity, bindAnthropicFamilyAffinity, moveAnthropicSessionAffinity,
    confirmAnthropicSessionAffinity, recordAnthropicDetourOrigin, releaseUnconfirmedAnthropicSessionAffinity,
    clearAnthropicSessionAffinityForAccount, rotateAnthropicAccountOn429, rotateAnthropicAccountOnRefusal,
    recordAnthropicAccount429, recordAnthropicAccountRefusal, promoteAnthropicActiveAccount,
    commitAnthropicSelectionRouting, resetAnthropicRoutingForManualSelection, flushAnthropicManualSelectionReset, resetAnthropicSessionAffinityConfirmed, flushAnthropicAccountPause, getAnthropicPoolAccessToken,
    getAnthropicPoolAccessSnapshot, canRefreshAnthropicPoolAccount,
    trackAnthropicInFlight, getAnthropicInFlightCount,
  });
}
export function anthropicRoutingFor(instance: AnthropicInstanceId): AnthropicRouting {
  let routing = instances.get(instance);
  if (!routing) { routing = createAnthropicRouting(instance); instances.set(instance, routing); }
  return routing;
}
export function sweepAllAnthropicRoutingHealth(now = Date.now()): number {
  let removed = 0; for (const routing of instances.values()) removed += routing.sweepExpiredAnthropicRoutingHealth(now); return removed;
}
export function reconcileAnthropicRoutingState(context: GenerationContext, config?: OcxConfig): number {
  let removed = 0; for (const handler of handlers.values()) removed += handler.reconcile(context, config); return removed;
}
export function clearAllAnthropicAccountPoolState(): void {
  for (const routing of instances.values()) routing.clearAnthropicAccountPoolState();
  clearAllAnthropicFamilyQuota();
  clearAllAnthropicRatePauses();
  clearAllAnthropicCooldownGenerations();
}
subscribeOAuthAccountPauseChanges(provider => { if (isAnthropicInstanceId(provider)) handlers.get(provider)?.onPause(); });
subscribeOAuthAccountRoutingPolicyChanges(event => { if (isAnthropicInstanceId(event.provider)) handlers.get(event.provider)?.onPolicy(event); });
subscribeAccountSelections(event => { if (isAnthropicInstanceId(event.provider)) handlers.get(event.provider)?.onSelection(event); });
subscribeOAuthCredentialRotations(({ provider, accountId, previousGeneration, nextGeneration }) =>
  isAnthropicInstanceId(provider) ? handlers.get(provider)?.onCredentialRotation(accountId, previousGeneration, nextGeneration) : undefined);

export const captureAnthropicManualSelectionGeneration = (): number => anthropicRoutingFor("anthropic").captureAnthropicManualSelectionGeneration();
export const anthropicAccountPoolConfig = (config: OcxConfig): AnthropicAccountPoolConfig => anthropicRoutingFor("anthropic").anthropicAccountPoolConfig(config);
export const isAnthropicAccountPoolEnabled = (config: OcxConfig): boolean => anthropicRoutingFor("anthropic").isAnthropicAccountPoolEnabled(config);
export const anthropicAutoSwitchThreshold = (config: OcxConfig): number => anthropicRoutingFor("anthropic").anthropicAutoSwitchThreshold(config);
export const anthropicAccountAutoSwitchThreshold = (config: OcxConfig, accountId: string): number => anthropicRoutingFor("anthropic").anthropicAccountAutoSwitchThreshold(config, accountId);
export const captureAnthropicCooldownRecovery = (accountId: string, now = Date.now()): AnthropicCooldownRecoveryClaim | null => anthropicRoutingFor("anthropic").captureAnthropicCooldownRecovery(accountId, now);
export const settleAnthropicCooldownRecovery = (claim: AnthropicCooldownRecoveryClaim, quota: ProviderQuota): AnthropicCooldownRecoverySettlement => anthropicRoutingFor("anthropic").settleAnthropicCooldownRecovery(claim, quota);
export const getAnthropicAccountHealthSnapshot = (accountId: string, now = Date.now()): { cooldownUntil?: number; cooldownSource?: AnthropicAccountHealthEntry["cooldownSource"] } | null => anthropicRoutingFor("anthropic").getAnthropicAccountHealthSnapshot(accountId, now);
export const peekAnthropicQuotaHold = (accountId: string, now = Date.now()): AnthropicQuotaHoldSnapshot | null => anthropicRoutingFor("anthropic").peekAnthropicQuotaHold(accountId, now);
export const recordAnthropicRelayedQuotaHold = (accountId: string, observedAt: number, spentWindows: ReadonlyMap<AnthropicQuotaWindow, number>, now = Date.now(), silent = false): boolean => anthropicRoutingFor("anthropic").recordAnthropicRelayedQuotaHold(accountId, observedAt, spentWindows, now, silent);
export const clearAnthropicAccountCooldown = (accountId: string): boolean => anthropicRoutingFor("anthropic").clearAnthropicAccountCooldown(accountId);
export const clearAnthropicAccountCooldownForReading = (accountId: string, readAt: number, openWindows: ReadonlySet<AnthropicQuotaWindow>): boolean => anthropicRoutingFor("anthropic").clearAnthropicAccountCooldownForReading(accountId, readAt, openWindows);
export const sweepExpiredAnthropicRoutingHealth = (now = Date.now()): number => anthropicRoutingFor("anthropic").sweepExpiredAnthropicRoutingHealth(now);
export const clearAnthropicAccountPoolState = (): void => anthropicRoutingFor("anthropic").clearAnthropicAccountPoolState();
export const anthropicSessionAffinitySizeForTests = (): number => anthropicRoutingFor("anthropic").anthropicSessionAffinitySizeForTests();
export const hasAnthropicSessionBinding = (sessionKey: string | null | undefined, model?: string): boolean => anthropicRoutingFor("anthropic").hasAnthropicSessionBinding(sessionKey, model);
export const getEligibleAnthropicAccounts = (now = Date.now(), model?: string): string[] => anthropicRoutingFor("anthropic").getEligibleAnthropicAccounts(now, model);
export const hasAnthropicFailoverQuorum = (now = Date.now()): boolean => anthropicRoutingFor("anthropic").hasAnthropicFailoverQuorum(now);
export const forgetAnthropicFailoverQuorum = (): void => anthropicRoutingFor("anthropic").forgetAnthropicFailoverQuorum();
export const getAnthropicPoolRetryAfterSeconds = (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): number | null => anthropicRoutingFor("anthropic").getAnthropicPoolRetryAfterSeconds(now, decision, model);
export const anthropicPoolCooldownError = (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError => anthropicRoutingFor("anthropic").anthropicPoolCooldownError(now, decision, model);
export const anthropicPoolUsageLimitAfterRefusal = (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError | null => anthropicRoutingFor("anthropic").anthropicPoolUsageLimitAfterRefusal(now, decision, model);
export const anthropicRetryHasAlternate = (now: number, decision: AnthropicRouteDecision | null, model: string, refusedAccountId: string, retryDelayMs: number): boolean => anthropicRoutingFor("anthropic").anthropicRetryHasAlternate(now, decision, model, refusedAccountId, retryDelayMs);
export const pickAlternateAnthropicAccount = (config: OcxConfig, excludeId: string, now: number, decision: AnthropicRouteDecision | null, model?: string, excludedAccountIds?: ReadonlySet<string>): string | null => anthropicRoutingFor("anthropic").pickAlternateAnthropicAccount(config, excludeId, now, decision, model, excludedAccountIds);
export const resolveAnthropicAccountForSession = (sessionKey: string | null | undefined, config: OcxConfig, now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string, options?: AnthropicResolveOptions): AnthropicAccountSelection => anthropicRoutingFor("anthropic").resolveAnthropicAccountForSession(sessionKey, config, now, decision, model, options);
export const resolveAnthropicDispatchAccountId = (config: OcxConfig, sessionKey: string | null = null, decision: AnthropicRouteDecision | null = null, model?: string, options?: AnthropicResolveOptions): Promise<string> => anthropicRoutingFor("anthropic").resolveAnthropicDispatchAccountId(config, sessionKey, decision, model, options);
export const bindAnthropicSessionAffinity = (sessionKey: string | null | undefined, accountId: string, now = Date.now()): void => anthropicRoutingFor("anthropic").bindAnthropicSessionAffinity(sessionKey, accountId, now);
export const bindAnthropicFamilyAffinity = (sessionKey: string | null | undefined, model: string, accountId: string, now = Date.now()): void => anthropicRoutingFor("anthropic").bindAnthropicFamilyAffinity(sessionKey, model, accountId, now);
export const clearAnthropicSessionAffinityForAccount = (accountId: string): void => anthropicRoutingFor("anthropic").clearAnthropicSessionAffinityForAccount(accountId);
export const rotateAnthropicAccountOn429 = (config: OcxConfig, failedAccountId: string, retryAfterHeader: string | null | undefined, sessionKey?: string | null, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null, decision: AnthropicRouteDecision | null = null, model?: string): string | null => anthropicRoutingFor("anthropic").rotateAnthropicAccountOn429(config, failedAccountId, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model);
export const rotateAnthropicAccountOnRefusal = (config: OcxConfig, failedAccountId: string, status: 429 | 403, retryAfterHeader: string | null | undefined, sessionKey?: string | null, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null, decision: AnthropicRouteDecision | null = null, model?: string, excludedAccountIds?: ReadonlySet<string>): string | null => anthropicRoutingFor("anthropic").rotateAnthropicAccountOnRefusal(config, failedAccountId, status, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model, excludedAccountIds);
export const recordAnthropicAccount429 = (config: OcxConfig, failedAccountId: string, retryAfterHeader: string | null | undefined, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null): boolean => anthropicRoutingFor("anthropic").recordAnthropicAccount429(config, failedAccountId, retryAfterHeader, now, rateLimitHeaders);
export const recordAnthropicAccountRefusal = (config: OcxConfig, failedAccountId: string, status: 429 | 403, retryAfterHeader: string | null | undefined, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null): boolean => anthropicRoutingFor("anthropic").recordAnthropicAccountRefusal(config, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders);
export const promoteAnthropicActiveAccount = (accountId: string, expectedSelection: OAuthAccountSelection | null, options: AnthropicSelectionRoutingOptions): Promise<OAuthAccountSelection | null> => anthropicRoutingFor("anthropic").promoteAnthropicActiveAccount(accountId, expectedSelection, options);
export const commitAnthropicSelectionRouting = (accountId: string, expectedSelection: OAuthAccountSelection, committed: OAuthAccountSelection, options: AnthropicSelectionRoutingOptions): boolean => anthropicRoutingFor("anthropic").commitAnthropicSelectionRouting(accountId, expectedSelection, committed, options);
export const resetAnthropicRoutingForManualSelection = (accountId: string): void => anthropicRoutingFor("anthropic").resetAnthropicRoutingForManualSelection(accountId);
export const flushAnthropicManualSelectionReset = (): Promise<boolean> => anthropicRoutingFor("anthropic").flushAnthropicManualSelectionReset();
export const resetAnthropicSessionAffinityConfirmed = (): Promise<boolean> => anthropicRoutingFor("anthropic").resetAnthropicSessionAffinityConfirmed();
export const flushAnthropicAccountPause = (): Promise<boolean> => anthropicRoutingFor("anthropic").flushAnthropicAccountPause();
export const getAnthropicPoolAccessToken = (accountId: string): Promise<string> => anthropicRoutingFor("anthropic").getAnthropicPoolAccessToken(accountId);
export const getAnthropicPoolAccessSnapshot = (accountId: string): Promise<OAuthAccessSnapshot> => anthropicRoutingFor("anthropic").getAnthropicPoolAccessSnapshot(accountId);
export const canRefreshAnthropicPoolAccount = (accountId: string): boolean => anthropicRoutingFor("anthropic").canRefreshAnthropicPoolAccount(accountId);
export const trackAnthropicInFlight = (accountId: string): (() => void) => anthropicRoutingFor("anthropic").trackAnthropicInFlight(accountId);
export const getAnthropicInFlightCount = (accountId: string): number => anthropicRoutingFor("anthropic").getAnthropicInFlightCount(accountId);

export async function getAnthropicSidecarAccessTokenForInstance(instance: AnthropicInstanceId, model: string, config: OcxConfig): Promise<string> {
  if (configuredAnthropicInstance(config, instance) !== instance) {
    const { OAuthLoginRequiredError } = await import("./index");
    throw new OAuthLoginRequiredError(instance);
  }
  const routing = anthropicRoutingFor(instance);
  const route = resolveAnthropicModelRouteForInstance(instance, config, model);
  if (route.error) throw new Error("Invalid Anthropic model route configuration");
  const selection = routing.resolveAnthropicAccountForSession(null, config, Date.now(), route.decision, model);
  if (!selection.accountId) throw new Error("No permitted Anthropic account is available for this model");
  return (await routing.getAnthropicPoolAccessSnapshot(selection.accountId)).accessToken;
}
export async function getAnthropicSidecarAccessToken(providerName: string, model: string, config?: OcxConfig): Promise<string> {
  if (providerName === "anthropic2") {
    if (!config) { const { OAuthLoginRequiredError } = await import("./index"); throw new OAuthLoginRequiredError(providerName); }
    return getAnthropicSidecarAccessTokenForInstance("anthropic2", model, config);
  }
  if (providerName !== "anthropic" || !config || !isAnthropicAccountPoolEnabled(config)) {
    const { getValidAccessToken } = await import("./index");
    return getValidAccessToken(providerName);
  }
  return getAnthropicSidecarAccessTokenForInstance("anthropic", model, config);
}
