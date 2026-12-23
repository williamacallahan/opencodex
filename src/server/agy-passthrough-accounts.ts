/**
 * Which pooled Antigravity account serves one `agy` request on the pass-through lane.
 *
 * The request body is never rewritten, so the account must match what the body already says.
 * Every Cloud Code call except `loadCodeAssist` and `writeTrajectoryAcls` names a `project`, so a
 * project-bearing call goes to an account that owns it. Google can hand several accounts the same
 * project (two pooled Antigravity sign-ins measured on 2026-11-22 shared one), so among owners the
 * caller's own account wins. A caller with no account yet (a restart, or agy refreshing its own
 * token about hourly) takes the least-used owner that is not cooling down, so new callers spread
 * across owners instead of all landing on the first one. A project-less call keeps the account this
 * caller last used. Only `loadCodeAssist` (agy's per-turn "which project am I?" call) may move a
 * caller: off a cooling account, or to a clearly less-used account that owns the same project. A `writeTrajectoryAcls`
 * stays on the caller's account even while it cools, because the trajectory lives there.
 *
 * Project ownership comes from the stored credential and from the project Google returned on a
 * `loadCodeAssist` this lane relayed; a learned project is written back to the stored credential.
 * Caller identity is a digest; the token itself is never stored. The caller map is process-local:
 * a restart forgets it, and agy's next `loadCodeAssist` rebuilds it.
 */
import { createHash, randomInt } from "node:crypto";
import { oauthAccountLogLabel } from "../codex/account-label";
import { getConfigDir } from "../config/paths";
import { recordPoolSeatRelease } from "../lib/pool-seat-release";
import { isTestHomeGuardArmed } from "../lib/test-home-guard";
import { credentialGeneration, getAccountSet, listAccounts, mergeAccountCredential } from "../oauth/store";
import { eligibleFailoverAccounts, genericAccountCooldownRemainingMs, genericFailoverRetryAfterSeconds } from "../oauth/generic-account-failover";
import { classifyModelFamilyForQuota } from "../oauth/account-quota-rank";
import { ANTIGRAVITY_OAUTH_STORE_KEY, antigravityLoginIdentity } from "../providers/antigravity-quota-identity";
import { isAntigravityArgonSummaryLabel, isAntigravityGeminiWindow } from "../providers/antigravity-window-family";
import { DISK_MAX_AGE_MS } from "../providers/account-quota-disk";
import { ARGON_POOL_MODEL_ID } from "../providers/quota/antigravity";
import { observedAntigravityAccountQuota } from "../providers/quota/account-cache";
import { PASSIVE_OBSERVATION_MAX_AGE_MS } from "../providers/quota-wire";
import type { ProviderQuotaWindow } from "../providers/quota-types";
import {
  AGY_CACHE_LIFETIME_MS,
  AgySessionAffinityStore,
  removeAgyAffinityFiles,
  agySessionDigest,
  clearAgyManualSelection,
  flushAgySessionAffinity,
  noteAgyManualSelection,
  takeAgyManualSelection,
} from "./agy-session-affinity-store";

export { AGY_CACHE_LIFETIME_MS, flushAgySessionAffinity, noteAgyManualSelection };

/** Bounded wait before detouring a warm large-context Antigravity session on a short transient cooldown. */
export const AGY_WARM_PIN_TRANSIENT_WAIT_MAX_MS = 12_000;
export const AGY_WARM_PIN_TRANSIENT_WAIT_MIN_BYTES = 100_000;

/**
 * Remaining short transient cooldown in ms when holding the warm-pinned account is preferable to a cold detour.
 * Returns undefined unless the session is warm-pinned, owned by an otherwise usable non-spent seat, has an
 * eligible alternate owner, and the transient cooldown fits inside `AGY_WARM_PIN_TRANSIENT_WAIT_MAX_MS`.
 */
export function agyWarmPinTransientWaitMs(
  request: Pick<AgyAccountRequest, "project" | "session" | "model">,
  now = Date.now(),
): number | undefined {
  if (!request.session || request.project === undefined) return undefined;
  const set = getAccountSet(ANTIGRAVITY_OAUTH_STORE_KEY);
  const roster = set?.accounts ?? [];
  if (roster.length <= 1) return undefined;
  const rosterById = new Map(roster.map(row => [row.id, row]));
  const accountSet = set ?? { activeAccountId: roster[0]!.id, accounts: roster };
  const digest = agySessionDigest(request.session);
  const pinned = sessionAffinity.get(digest, accountSet, now);
  if (!pinned || now - pinned.lastUsedAt >= AGY_CACHE_LIFETIME_MS) return undefined;
  const owners = roster.filter(row => projectOf(row) === request.project);
  const ownerIds = new Set(owners.map(row => row.id));
  if (!ownerIds.has(pinned.accountId)) return undefined;
  const pinnedRow = rosterById.get(pinned.accountId);
  if (!pinnedRow || pinnedRow.paused === true || pinnedRow.needsReauth === true) return undefined;
  if (remainingAgyHoldSeconds(pinned.accountId, now) !== undefined || bindingUsage(pinned.accountId, now, rosterById) >= 100) {
    return undefined;
  }
  const family = request.model ? classifyModelFamilyForQuota(ANTIGRAVITY_OAUTH_STORE_KEY, request.model) : undefined;
  const eligibleOwners = eligibleFailoverAccounts(ANTIGRAVITY_OAUTH_STORE_KEY, now, family, accountSet).filter(id => ownerIds.has(id));
  if (eligibleOwners.length === 0 || eligibleOwners.includes(pinned.accountId)) return undefined;
  const remainingMs = genericAccountCooldownRemainingMs(ANTIGRAVITY_OAUTH_STORE_KEY, pinned.accountId, now, family);
  return remainingMs !== undefined && remainingMs > 0 && remainingMs <= AGY_WARM_PIN_TRANSIENT_WAIT_MAX_MS
    ? remainingMs
    : undefined;
}

const CALLER_AFFINITY_LIMIT = 1024;
const CALLER_AFFINITY_TTL_MS = 6 * 60 * 60_000;
/** An account that sent agy's request to Google within this long counts as serving agy now. */
const SERVING_NOW_MS = 10 * 60_000;
/**
 * At a turn boundary a caller moves to another account only when that one is at least this many
 * percentage points less used, so two nearly equal accounts do not trade the caller every turn.
 * ponytail: fixed margin; becomes a setting if an operator needs to tune it.
 */
const BALANCE_MARGIN_PERCENT = 10;
/**
 * Soft-drain ceiling for non-sticky warm sessions: once an account reaches 98% of its live
 * Gemini budget and an eligible same-project peer has at least `BALANCE_MARGIN_PERCENT` more
 * headroom, rotate before hitting a mid-turn HTTP 429.
 */
export const AGY_SOFT_DRAIN_PERCENT = 98;
/**
 * The longest a used-up account is held out of rotation. After it the account is eligible again but still ranks
 * full until a newer reading shows capacity or its spent window resets (user order 2026-11-29: never assume an
 * unknown account is unused), so agy tries it only when no account with known capacity is left. Google sometimes
 * restores capacity before the reset it states, and the hub sends Google no quota call of its own.
 */
const SPENT_RECHECK_MS = 8 * 60 * 60_000;
/**
 * The hold after a quota refusal with neither a stated delay nor a reading showing a whole Gemini bucket spent. The
 * refusal may name one model, so it does not park the account for the full interval; it still ranks last until a reading.
 */
const UNSTATED_REFUSAL_HOLD_MS = 60 * 60_000;
/** Accounts Google refused for quota with no reading showing them spent: when, and until Google's stated delay. */
const quotaRefusals = new Map<string, { at: number; until: number }>();
/** When the longest hold set on each account ends, so a later, shorter cooldown never cuts it short. */
const heldUntil = new Map<string, number>();
/**
 * How long a recheck run id is honored. An `agy models` run takes about 5 seconds, but its calls may each wait out
 * the 200-second upstream header deadline; an expired id is never given another account.
 */
const RECHECK_RUN_MS = 15 * 60_000;
/** The account each recheck run reads, keyed by the launcher's run id, never by sign-in, so it never moves a caller. */
const recheckRuns = new Map<string, { accountId: string; at: number }>();
/** When a recheck run last read each account. */
const lastRecheck = new Map<string, number>();

/** The project Google returned to a slot, with the sign-in it was returned to; a new sign-in in the slot voids it. */
const learnedProjects = new Map<string, { project: string; login: string }>();
const callerAccounts = new Map<string, { accountId: string; at: number; steered?: boolean }>();
/** Persisted conversation (`body.session`) -> serving account affinity while its Gemini cache is warm. */
const sessionAffinity = new AgySessionAffinityStore();
/** When each slot last sent an agy request to Google, with the pooled sign-in whose token it sent. */
const lastServed = new Map<string, { at: number; login: string | undefined }>();
const agyInFlightByAccountId = new Map<string, number>();
const detourByDigest = new Map<string, { pinnedAccountId: string; detourAccountId: string }>();
const MAX_DETOUR_DIGESTS = 4096;
// A random start spreads callers after a restart instead of sending the first one to account zero.
let rotationCursor = randomInt(1_000_000);

export function beginAgyAccountInFlight(accountId: string): () => void {
  agyInFlightByAccountId.set(accountId, (agyInFlightByAccountId.get(accountId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (agyInFlightByAccountId.get(accountId) ?? 0) - 1;
    if (next <= 0) agyInFlightByAccountId.delete(accountId);
    else agyInFlightByAccountId.set(accountId, next);
  };
}

export type AgyAccountChoice =
  | { kind: "account"; accountId: string }
  | { kind: "project-unowned" }
  | { kind: "project-account-unavailable" }
  | { kind: "pool-empty" }
  | { kind: "pool-exhausted"; retryAfterSeconds: number | null }
  | { kind: "recheck-idle" };

export interface AgyAccountDecisionMeta {
  readonly warmPinned?: boolean;
  readonly detour?: boolean;
  readonly returnedFromDetourAccountId?: string;
  readonly poolMove?: { readonly fromAccountId: string; readonly cause: "pool_usage_limit" | "pool_transient_detour" };
}

export interface AgyAccountRequest {
  readonly project: string | undefined;
  readonly callerKey: string;
  /** True only for `loadCodeAssist`: the one call after which agy re-reads its project. */
  readonly mayRotate: boolean;
  /** Conversation id (`trajectory_id` / `sessionId` / top-level `trajectoryId`) from `agyBodyView`. */
  readonly session?: string | undefined;
  /** Parsed request model id for family-scoped transient 429 cooldown checks. */
  readonly model?: string | undefined;
  /** Stick to the current account until spent/cooldown instead of rebalancing at BALANCE_MARGIN_PERCENT. */
  readonly stickyUntilExhausted?: boolean;
  /** Optional out-of-band callback for warm-pin / transient-detour attribution without altering `AgyAccountChoice`. */
  readonly onDecision?: (meta: AgyAccountDecisionMeta) => void;
}

function rememberDetour(digest: string, pinnedAccountId: string, detourAccountId: string): void {
  if (pinnedAccountId === detourAccountId) return;
  detourByDigest.delete(digest);
  detourByDigest.set(digest, { pinnedAccountId, detourAccountId });
  while (detourByDigest.size > MAX_DETOUR_DIGESTS) {
    const oldest = detourByDigest.keys().next().value;
    if (oldest === undefined) break;
    detourByDigest.delete(oldest);
  }
}

function peekDetour(digest: string | undefined, pinnedAccountId: string): string | undefined {
  if (!digest) return undefined;
  const row = detourByDigest.get(digest);
  return row && row.pinnedAccountId === pinnedAccountId ? row.detourAccountId : undefined;
}

function consumeDetour(digest: string | undefined, pinnedAccountId: string): string | undefined {
  if (!digest) return undefined;
  const row = detourByDigest.get(digest);
  detourByDigest.delete(digest);
  return row && row.pinnedAccountId === pinnedAccountId ? row.detourAccountId : undefined;
}

/** Remember a transport-level transient detour after upstream 2xx so returning home attributes properly. */
export function noteAgyDetourForSession(session: string | undefined, pinnedAccountId: string, detourAccountId: string): void {
  if (!session) return;
  rememberDetour(agySessionDigest(session), pinnedAccountId, detourAccountId);
}

/** Clear detour return provenance strictly after returning home receives upstream 2xx. */
export function confirmAgyDetourHome(session: string | undefined, accountId: string): void {
  if (!session) return;
  const digest = agySessionDigest(session);
  const row = detourByDigest.get(digest);
  if (row?.pinnedAccountId === accountId) detourByDigest.delete(digest);
}

/** Move a cold session or caller pin onto the alternate account that succeeded after refresh or pre-header 503 failure. */
export function rebindAgyFallbackAccount(args: {
  readonly session: string | undefined;
  readonly callerKey: string;
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly now?: number;
}): void {
  const now = args.now ?? Date.now();
  const set = getAccountSet(ANTIGRAVITY_OAUTH_STORE_KEY);
  const roster = set?.accounts ?? [];
  const accountSet = set ?? (roster.length > 0 ? { activeAccountId: roster[0]!.id, accounts: roster } : null);
  if (args.session && accountSet) {
    const digest = agySessionDigest(args.session);
    const existing = sessionAffinity.get(digest, accountSet, now);
    if (!existing || existing.accountId === args.fromAccountId) {
      detourByDigest.delete(digest);
      sessionAffinity.set(digest, args.toAccountId, accountSet, now);
    }
  }
  const previousCaller = callerAccounts.get(args.callerKey);
  if (previousCaller?.accountId === args.fromAccountId) {
    rememberCaller(args.callerKey, args.toAccountId, now, Boolean(previousCaller.steered));
  }
}

function rememberCaller(callerKey: string, accountId: string, now: number, steered = false): void {
  callerAccounts.delete(callerKey);
  callerAccounts.set(callerKey, steered ? { accountId, at: now, steered: true } : { accountId, at: now });
  while (callerAccounts.size > CALLER_AFFINITY_LIMIT) {
    const oldest = callerAccounts.keys().next().value;
    if (oldest === undefined) break;
    callerAccounts.delete(oldest);
  }
}

function rememberLearnedProject(accountId: string, project: string, login: string): void {
  learnedProjects.delete(accountId);
  learnedProjects.set(accountId, { project, login });
  while (learnedProjects.size > CALLER_AFFINITY_LIMIT) {
    const oldest = learnedProjects.keys().next().value;
    if (oldest === undefined) break;
    learnedProjects.delete(oldest);
  }
}

/** A Gemini window that has not reset yet. */
function liveGeminiWindow(window: ProviderQuotaWindow, now: number): boolean {
  return isAntigravityGeminiWindow(window) && (window.resetAt === undefined || window.resetAt > now);
}

/** A whole-family Gemini bucket (the 5-hour or weekly window) used up; one spent model row does not count. */
function spentGeminiFamily(window: ProviderQuotaWindow, now: number): boolean {
  return window.modelId === undefined && window.percent >= 100 && liveGeminiWindow(window, now);
}

/**
 * Un-elapsed (`resetAt > now`) whole-family or Argon summary Gemini windows are retained up to
 * `PASSIVE_OBSERVATION_MAX_AGE_MS` because cumulative quota cannot fall before the reset time;
 * resetless windows count for `DISK_MAX_AGE_MS` (6h) unless spent.
 */
function retainedGeminiWindow(window: ProviderQuotaWindow, ageMs: number, now: number): boolean {
  if (!liveGeminiWindow(window, now)) return false;
  if (ageMs <= DISK_MAX_AGE_MS || spentGeminiFamily(window, now)) return true;
  return ageMs <= PASSIVE_OBSERVATION_MAX_AGE_MS
    && window.resetAt !== undefined
    && window.resetAt > now
    && (window.modelId === undefined || (window.modelId === ARGON_POOL_MODEL_ID && isAntigravityArgonSummaryLabel(window.label)));
}

/**
 * An account's most-used current Gemini window (excluding Claude windows and stale readings),
 * from agy's own reading of the slot's current sign-in. Readings with `resetAt > now` stay as a
 * floor until their reset (bounded by `PASSIVE_OBSERVATION_MAX_AGE_MS`); resetless readings
 * count for `DISK_MAX_AGE_MS` (6 hours) or until replaced if spent.
 * A quota refusal with no newer reading counts as full until Google's stated delay passes.
 * An account with neither counts as unused, so it is chosen and agy reads it next.
 */
function bindingUsage(
  accountId: string,
  now: number,
  rosterById?: ReadonlyMap<string, ReturnType<typeof listAccounts>[number]>,
): number {
  const knownCredential = rosterById ? (rosterById.get(accountId)?.credential ?? null) : undefined;
  const quota = observedAntigravityAccountQuota(accountId, knownCredential);
  if (activeRefusal(accountId, quota, now)) return 100;
  if (!quota) return 0;
  const age = now - quota.updatedAt;
  return (quota.customWindows ?? []).reduce((most, window) => retainedGeminiWindow(window, age, now)
    // A single spent model window (e.g. Argon 100%) still ranks higher for balancing,
    // but only whole-family buckets (`modelId === undefined`) may reach 100 (spent).
    ? Math.max(most, window.modelId !== undefined ? Math.min(window.percent, 99) : window.percent) : most, 0);
}

/** A quota refusal that still stands: its stated delay has not passed and no reading has come in since. */
function activeRefusal(accountId: string, quota: ReturnType<typeof observedAntigravityAccountQuota>, now: number) {
  const refusal = quotaRefusals.get(accountId);
  return refusal && now < refusal.until && !(quota && quota.updatedAt > refusal.at) ? refusal : undefined;
}

/**
 * A fixed per-account offset of up to an hour off the hold cap, so accounts held at the same moment (a burst of
 * 429s, or a restart) come back one at a time instead of all drawing callers together.
 */
function recheckStaggerMs(accountId: string): number {
  return Number.parseInt(createHash("sha256").update(accountId).digest("hex").slice(0, 8), 16) % (60 * 60_000);
}

/**
 * Seconds to hold a used-up account out of rotation: until the last of its spent Gemini windows resets, else,
 * after Google refused it for quota (`refusal`, remembered until a newer reading), for Google's stated delay or
 * the full cap. The cap is `SPENT_RECHECK_MS` less the account's stagger. Undefined when nothing shows the
 * account spent. A reading of any kept age counts here: the caller asks because Google just refused the account,
 * agy just read it, or a 429 must not cut an existing hold short.
 */
export function agySpentHoldSeconds(accountId: string, now = Date.now(),
  refusal?: { readonly statedSeconds: number | undefined }): number | undefined {
  const quota = observedAntigravityAccountQuota(accountId);
  const resets = (quota?.customWindows ?? []).filter(window => spentGeminiFamily(window, now))
    .map(window => window.resetAt ?? now + SPENT_RECHECK_MS);
  if (refusal && resets.length === 0) {
    quotaRefusals.set(accountId, {
      at: now,
      until: refusal.statedSeconds !== undefined ? now + refusal.statedSeconds * 1000 : Number.POSITIVE_INFINITY,
    });
  }
  const refused = activeRefusal(accountId, quota, now);
  const cap = SPENT_RECHECK_MS - recheckStaggerMs(accountId);
  const until = resets.length > 0 ? Math.min(Math.max(...resets), now + cap)
    : refused ? Math.min(refused.until, refused.at + (Number.isFinite(refused.until) ? cap : UNSTATED_REFUSAL_HOLD_MS)) : undefined;
  const seconds = until === undefined ? 0 : Math.ceil((until - now) / 1000);
  return seconds > 0 ? seconds : undefined;
}

/** The labels of the account's whole-family Gemini buckets that its current reading shows spent. */
export function spentGeminiLabels(accountId: string, now = Date.now()): ReadonlySet<string> {
  return new Set((observedAntigravityAccountQuota(accountId)?.customWindows ?? [])
    .filter(window => spentGeminiFamily(window, now)).map(window => window.label));
}

/**
 * Whether the account's current reading proves capacity: every bucket in `spentBefore` (what held it) is present and
 * below 100%, and at least one whole-family Gemini bucket is. A reading that leaves out the bucket that was spent
 * (a 5-hour-only answer for a weekly-spent account) proves nothing about it.
 */
export function agyReadingShowsCapacity(accountId: string, spentBefore: ReadonlySet<string>, now = Date.now()): boolean {
  const family = (observedAntigravityAccountQuota(accountId)?.customWindows ?? [])
    .filter(window => window.modelId === undefined && liveGeminiWindow(window, now));
  return family.some(window => window.percent < 100)
    && [...spentBefore].every(label => family.some(window => window.label === label && window.percent < 100));
}

/** Record a hold of `seconds` and return the seconds to send: the longer of it and a hold still running. */
export function extendAgyHold(accountId: string, seconds: number, now = Date.now()): number {
  const until = Math.max(heldUntil.get(accountId) ?? 0, now + seconds * 1000);
  heldUntil.set(accountId, until);
  return Math.ceil((until - now) / 1000);
}

/** Seconds left on the account's running hold, if any. */
export function remainingAgyHoldSeconds(accountId: string, now = Date.now()): number | undefined {
  const until = heldUntil.get(accountId);
  return until !== undefined && until > now ? Math.ceil((until - now) / 1000) : undefined;
}

/** A reading showed capacity again: forget the hold so nothing re-applies it. */
export function releaseAgyHold(accountId: string): void {
  heldUntil.delete(accountId);
}

/** The least-used of `candidates`; equally used accounts take turns. Call it only for a selection that is used. */
function leastUsed(
  candidates: readonly string[],
  now: number,
  rosterById?: ReadonlyMap<string, ReturnType<typeof listAccounts>[number]>,
): string | undefined {
  if (candidates.length === 0) return undefined;
  const usage = new Map(candidates.map(id => [id, bindingUsage(id, now, rosterById)]));
  const lowest = Math.min(...usage.values());
  const tiedByUsage = candidates.filter(id => usage.get(id) === lowest);
  const minInFlight = Math.min(...tiedByUsage.map(id => agyInFlightByAccountId.get(id) ?? 0));
  const tied = tiedByUsage.filter(id => (agyInFlightByAccountId.get(id) ?? 0) === minInFlight);
  const id = tied[rotationCursor % tied.length];
  rotationCursor = (rotationCursor + 1) % Number.MAX_SAFE_INTEGER;
  return id;
}

/** Pick an alternate healthy eligible owner for a pre-header 503 retry without moving project ownership. */
export function chooseAgy503RetryAccount(
  currentAccountId: string,
  project: string | undefined,
  model?: string,
  now = Date.now(),
  excludeAccountIds?: ReadonlySet<string>,
): string | undefined {
  const set = getAccountSet(ANTIGRAVITY_OAUTH_STORE_KEY);
  const roster = set?.accounts ?? [];
  if (roster.length <= 1) return undefined;
  const rosterById = new Map(roster.map(row => [row.id, row]));
  const family = model ? classifyModelFamilyForQuota(ANTIGRAVITY_OAUTH_STORE_KEY, model) : undefined;
  const eligible = eligibleFailoverAccounts(ANTIGRAVITY_OAUTH_STORE_KEY, now, family, set ?? { activeAccountId: roster[0]!.id, accounts: roster })
    .filter(id => id !== currentAccountId && !excludeAccountIds?.has(id));
  if (eligible.length === 0) return undefined;
  const targetProject = project ?? (() => {
    const currentRow = rosterById.get(currentAccountId);
    return currentRow !== undefined ? projectOf(currentRow) : undefined;
  })();
  const candidates = targetProject !== undefined
    ? eligible.filter(id => {
      const row = rosterById.get(id);
      return row !== undefined && projectOf(row) === targetProject;
    })
    : eligible;
  return leastUsed(candidates, now, rosterById);
}

/** Pick an alternate healthy eligible owner when pre-send token refresh fails on the chosen seat. */
export function chooseAlternateAgyOwnerOnRefreshFailure(
  failedAccountId: string,
  project: string | undefined,
  model?: string,
  now = Date.now(),
): string | undefined {
  return chooseAgy503RetryAccount(failedAccountId, project, model, now);
}

/** The project a roster row owns: what Google told its current sign-in, else its stored project. */
function projectOf(row: ReturnType<typeof listAccounts>[number]): string | undefined {
  const learned = learnedProjects.get(row.id);
  return learned && row.credential && learned.login === antigravityLoginIdentity(row.id, row.credential)
    ? learned.project : row.credential?.projectId;
}

function rebalancedAccount(
  currentId: string,
  otherSameProject: readonly string[],
  now: number,
  rosterById: ReadonlyMap<string, ReturnType<typeof listAccounts>[number]>,
): string {
  if (otherSameProject.length === 0) return currentId;
  const emptiest = Math.min(...otherSameProject.map(id => bindingUsage(id, now, rosterById)));
  return bindingUsage(currentId, now, rosterById) - emptiest >= BALANCE_MARGIN_PERCENT
    ? leastUsed(otherSameProject, now, rosterById) ?? currentId
    : currentId;
}

function sameProjectEligible(
  accountId: string | undefined,
  rosterById: ReadonlyMap<string, ReturnType<typeof listAccounts>[number]>,
  eligible: readonly string[],
): string[] {
  const current = accountId !== undefined ? rosterById.get(accountId) : undefined;
  const project = current && projectOf(current);
  if (project === undefined) return [];
  return eligible.filter(id => {
    if (id === accountId) return false;
    const row = rosterById.get(id);
    return row !== undefined && projectOf(row) === project;
  });
}

export function chooseAgyAccount(request: AgyAccountRequest, now = Date.now()): AgyAccountChoice {
  const set = getAccountSet(ANTIGRAVITY_OAUTH_STORE_KEY);
  const roster = set?.accounts ?? [];
  if (roster.length === 0) return { kind: "pool-empty" };
  const rosterById = new Map(roster.map(row => [row.id, row]));
  const usableRow = (row: (typeof roster)[number] | undefined) =>
    row !== undefined && row.paused !== true && row.needsReauth !== true;
  const usable = (accountId: string) => usableRow(rosterById.get(accountId));
  const accountSet = set ?? { activeAccountId: roster[0]!.id, accounts: roster };
  const family = request.model ? classifyModelFamilyForQuota(ANTIGRAVITY_OAUTH_STORE_KEY, request.model) : undefined;
  const eligible = eligibleFailoverAccounts(ANTIGRAVITY_OAUTH_STORE_KEY, now, family, accountSet);
  const eligibleSet = new Set(eligible);
  const digest = request.session ? agySessionDigest(request.session) : undefined;
  const pinned = digest ? sessionAffinity.get(digest, accountSet, now) : undefined;
  const warmPinned = pinned !== undefined && now - pinned.lastUsedAt < AGY_CACHE_LIFETIME_MS;
  const isSpent = (id: string) => bindingUsage(id, now, rosterById) >= 100;
  const stickyOnly = request.stickyUntilExhausted === true;
  const exhaustedWithAlternate = (id: string, pool: readonly string[]) =>
    stickyOnly && isSpent(id) && pool.some(other => other !== id && !isSpent(other));
  const pickNextCapacity = (pool: readonly string[]) => {
    const nonSpent = stickyOnly ? pool.filter(id => !isSpent(id)) : pool;
    return leastUsed(nonSpent.length > 0 ? nonSpent : pool, now, rosterById);
  };
  const softDrainTarget = (currentId: string, candidates: readonly string[]): string | undefined => {
    if (stickyOnly || bindingUsage(currentId, now, rosterById) < AGY_SOFT_DRAIN_PERCENT) return undefined;
    const nextId = rebalancedAccount(currentId, candidates.filter(id => id !== currentId), now, rosterById);
    return nextId !== currentId ? nextId : undefined;
  };

  if (request.project !== undefined) {
    const owners = roster.filter(row => projectOf(row) === request.project);
    if (owners.length === 0) return { kind: "project-unowned" };
    const ownerIds = new Set(owners.map(row => row.id));
    const eligibleOwners = eligible.filter(id => ownerIds.has(id));
    const eligibleOwnerSet = new Set(eligibleOwners);

    // Keep warm session conversations pinned to their owner while usable and eligible, without touching caller affinity,
    // except pre-429 soft drain when nearing exhaustion with a healthier same-project owner available.
    if (pinned && warmPinned && !exhaustedWithAlternate(pinned.accountId, eligibleOwners)
      && (eligibleOwnerSet.has(pinned.accountId) || (eligibleOwners.length === 0 && ownerIds.has(pinned.accountId) && usable(pinned.accountId)))) {
      const drained = eligibleOwnerSet.has(pinned.accountId) ? softDrainTarget(pinned.accountId, eligibleOwners) : undefined;
      if (drained !== undefined) {
        const returnedFrom = consumeDetour(digest, pinned.accountId);
        recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
        request.onDecision?.({ poolMove: { fromAccountId: returnedFrom ?? pinned.accountId, cause: "pool_usage_limit" } });
        sessionAffinity.set(digest!, drained, accountSet, now);
        return { kind: "account", accountId: drained };
      }
      sessionAffinity.set(digest!, pinned.accountId, accountSet, now);
      const returnedFromDetourAccountId = peekDetour(digest, pinned.accountId);
      request.onDecision?.({ warmPinned: true, ...(returnedFromDetourAccountId ? { returnedFromDetourAccountId } : {}) });
      return { kind: "account", accountId: pinned.accountId };
    }
    // A short transient RPM cooldown (no long hold, not spent) detours one turn without evicting the warm pin.
    if (pinned && warmPinned && ownerIds.has(pinned.accountId) && usable(pinned.accountId)
      && eligibleOwners.length > 0 && remainingAgyHoldSeconds(pinned.accountId, now) === undefined && !isSpent(pinned.accountId)) {
      const detourId = leastUsed(eligibleOwners, now, rosterById);
      if (detourId !== undefined) {
        request.onDecision?.({ detour: true, poolMove: { fromAccountId: pinned.accountId, cause: "pool_transient_detour" } });
        return { kind: "account", accountId: detourId };
      }
    }
    const callerEntry = callerAccounts.get(request.callerKey);
    const callerAccount = callerEntry?.accountId;
    const callerFresh = callerEntry !== undefined && now - callerEntry.at < CALLER_AFFINITY_TTL_MS;
    // Keep sessionless calls (e.g. agent_monitoring) on the caller's fresh existing owner so they do not consume a one-shot manual pick.
    if (digest === undefined && callerFresh && callerAccount !== undefined && eligibleOwnerSet.has(callerAccount)
      && !exhaustedWithAlternate(callerAccount, eligibleOwners)) {
      rememberCaller(request.callerKey, callerAccount, now, Boolean(callerEntry.steered));
      return { kind: "account", accountId: callerAccount };
    }
    // Cache-expired bound sessions (30m–24h) rebalance only by the 10pp rule and never spend manual active-account picks.
    if (pinned && !exhaustedWithAlternate(pinned.accountId, eligibleOwners)
      && (eligibleOwnerSet.has(pinned.accountId) || (eligibleOwners.length === 0 && ownerIds.has(pinned.accountId) && usable(pinned.accountId)))) {
      const accountId = eligibleOwners.length === 0 || stickyOnly
        ? pinned.accountId
        : rebalancedAccount(pinned.accountId, eligibleOwners.filter(id => id !== pinned.accountId), now, rosterById);
      if (accountId !== pinned.accountId) {
        const returnedFrom = consumeDetour(digest, pinned.accountId);
        recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
        request.onDecision?.({ poolMove: { fromAccountId: returnedFrom ?? pinned.accountId, cause: "pool_usage_limit" } });
      } else {
        const returnedFrom = peekDetour(digest, pinned.accountId);
        if (returnedFrom) request.onDecision?.({ returnedFromDetourAccountId: returnedFrom });
      }
      sessionAffinity.set(digest!, accountId, accountSet, now);
      return { kind: "account", accountId };
    }
    const detourFrom = pinned ? peekDetour(digest, pinned.accountId) : undefined;
    const evictedPinnedFrom = pinned && usable(pinned.accountId) && ownerIds.has(pinned.accountId)
      ? (detourFrom ?? pinned.accountId)
      : undefined;
    const manualId = takeAgyManualSelection(accountSet, eligibleOwners, eligibleSet, isSpent);
    if (manualId !== undefined) {
      if (pinned) consumeDetour(digest, pinned.accountId);
      if (digest) sessionAffinity.set(digest, manualId, accountSet, now);
      if (digest === undefined || callerEntry?.steered === true || callerAccount === undefined) {
        rememberCaller(request.callerKey, manualId, now, digest === undefined);
      }
      if (evictedPinnedFrom && evictedPinnedFrom !== manualId && pinned) {
        recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
        request.onDecision?.({ poolMove: { fromAccountId: evictedPinnedFrom, cause: "pool_usage_limit" } });
      }
      return { kind: "account", accountId: manualId };
    }
    const preferCaller = callerFresh && callerEntry?.steered === true && callerAccount !== undefined && eligibleOwnerSet.has(callerAccount)
      && !exhaustedWithAlternate(callerAccount, eligibleOwners);
    const ownerId = preferCaller ? callerAccount : pickNextCapacity(eligibleOwners) ?? owners.find(usableRow)?.id;
    if (!ownerId) return { kind: "project-account-unavailable" };
    if (pinned) consumeDetour(digest, pinned.accountId);
    if (digest) sessionAffinity.set(digest, ownerId, accountSet, now);
    if (digest === undefined || callerEntry?.steered === true || callerAccount === undefined) rememberCaller(request.callerKey, ownerId, now);
    if (evictedPinnedFrom && evictedPinnedFrom !== ownerId && pinned) {
      recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
      request.onDecision?.({ poolMove: { fromAccountId: evictedPinnedFrom, cause: "pool_usage_limit" } });
    }
    return { kind: "account", accountId: ownerId };
  }

  if (digest !== undefined) {
    if (pinned && (warmPinned || !request.mayRotate)
      && !(request.mayRotate && exhaustedWithAlternate(pinned.accountId, eligible))
      && (request.mayRotate ? eligibleSet.has(pinned.accountId) : usable(pinned.accountId))) {
      if (request.mayRotate) {
        const sameProject = sameProjectEligible(pinned.accountId, rosterById, eligible);
        const drained = softDrainTarget(pinned.accountId, sameProject);
        if (drained !== undefined) {
          const returnedFrom = consumeDetour(digest, pinned.accountId);
          recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
          request.onDecision?.({ poolMove: { fromAccountId: returnedFrom ?? pinned.accountId, cause: "pool_usage_limit" } });
          sessionAffinity.set(digest, drained, accountSet, now);
          return { kind: "account", accountId: drained };
        }
      }
      sessionAffinity.set(digest, pinned.accountId, accountSet, now);
      const returnedFromDetourAccountId = peekDetour(digest, pinned.accountId);
      if (warmPinned || returnedFromDetourAccountId) {
        request.onDecision?.({ ...(warmPinned ? { warmPinned: true } : {}), ...(returnedFromDetourAccountId ? { returnedFromDetourAccountId } : {}) });
      }
      return { kind: "account", accountId: pinned.accountId };
    }
    if (pinned && eligibleSet.has(pinned.accountId) && !exhaustedWithAlternate(pinned.accountId, eligible)) {
      const sameProject = sameProjectEligible(pinned.accountId, rosterById, eligible);
      const accountId = stickyOnly ? pinned.accountId : rebalancedAccount(pinned.accountId, sameProject, now, rosterById);
      if (accountId !== pinned.accountId) {
        const returnedFrom = consumeDetour(digest, pinned.accountId);
        recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
        request.onDecision?.({ poolMove: { fromAccountId: returnedFrom ?? pinned.accountId, cause: "pool_usage_limit" } });
      } else {
        const returnedFrom = peekDetour(digest, pinned.accountId);
        if (returnedFrom) request.onDecision?.({ returnedFromDetourAccountId: returnedFrom });
      }
      sessionAffinity.set(digest, accountId, accountSet, now);
      return { kind: "account", accountId };
    }
    const callerEntry = callerAccounts.get(request.callerKey);
    const callerAccount = callerEntry?.accountId;
    const callerFresh = callerEntry !== undefined && now - callerEntry.at < CALLER_AFFINITY_TTL_MS;
    if (!request.mayRotate && callerFresh && callerAccount !== undefined && usable(callerAccount)) {
      if (pinned && pinned.accountId !== callerAccount) {
        const returnedFrom = consumeDetour(digest, pinned.accountId);
        recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
        request.onDecision?.({ poolMove: { fromAccountId: returnedFrom ?? pinned.accountId, cause: "pool_usage_limit" } });
      }
      sessionAffinity.set(digest, callerAccount, accountSet, now);
      return { kind: "account", accountId: callerAccount };
    }
    const detourFrom = pinned ? peekDetour(digest, pinned.accountId) : undefined;
    const evictedPinnedFrom = pinned && usable(pinned.accountId) ? (detourFrom ?? pinned.accountId) : undefined;
    const manualId = takeAgyManualSelection(accountSet, eligible, eligibleSet, isSpent);
    if (manualId !== undefined) {
      if (pinned) consumeDetour(digest, pinned.accountId);
      sessionAffinity.set(digest, manualId, accountSet, now);
      if (callerEntry?.steered === true || callerAccount === undefined) rememberCaller(request.callerKey, manualId, now);
      if (evictedPinnedFrom && evictedPinnedFrom !== manualId && pinned) {
        recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
        request.onDecision?.({ poolMove: { fromAccountId: evictedPinnedFrom, cause: "pool_usage_limit" } });
      }
      return { kind: "account", accountId: manualId };
    }
    const accountId = pickNextCapacity(eligible);
    if (accountId === undefined) {
      return { kind: "pool-exhausted", retryAfterSeconds: genericFailoverRetryAfterSeconds(ANTIGRAVITY_OAUTH_STORE_KEY, now) };
    }
    if (pinned) consumeDetour(digest, pinned.accountId);
    sessionAffinity.set(digest, accountId, accountSet, now);
    if (callerEntry?.steered === true || callerAccount === undefined) rememberCaller(request.callerKey, accountId, now);
    if (evictedPinnedFrom && evictedPinnedFrom !== accountId && pinned) {
      recordPoolSeatRelease(oauthAccountLogLabel(pinned.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
      request.onDecision?.({ poolMove: { fromAccountId: evictedPinnedFrom, cause: "pool_usage_limit" } });
    }
    return { kind: "account", accountId };
  }

  const previous = callerAccounts.get(request.callerKey);
  // Accounts owning the caller's current project: a move among them keeps agy's cached project and its
  // open trajectories valid on the new token (measured live: every moved writeTrajectoryAcls 200). An account
  // whose project is not known yet is never one: the caller's other sessions would send their trajectory
  // writes to it before its answer showed whether it owns their project.
  const sameProject = sameProjectEligible(previous?.accountId, rosterById, eligible);
  if (previous && now - previous.at < CALLER_AFFINITY_TTL_MS
    && !(request.mayRotate && exhaustedWithAlternate(previous.accountId, sameProject.length > 0 ? sameProject : eligible))
    && (request.mayRotate ? eligibleSet.has(previous.accountId) : usable(previous.accountId))) {
    const accountId = request.mayRotate && !previous.steered && !stickyOnly
      ? rebalancedAccount(previous.accountId, sameProject, now, rosterById)
      : previous.accountId;
    if (accountId !== previous.accountId) recordPoolSeatRelease(oauthAccountLogLabel(previous.accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
    rememberCaller(request.callerKey, accountId, now, Boolean(previous.steered && accountId === previous.accountId));
    return { kind: "account", accountId };
  }
  const nonSpentSameProject = stickyOnly ? sameProject.filter(id => !isSpent(id)) : sameProject;
  const candidatePool = nonSpentSameProject.length > 0 ? nonSpentSameProject : (sameProject.length > 0 && !stickyOnly ? sameProject : eligible);
  const manualCandidates = previous === undefined || now - previous.at >= CALLER_AFFINITY_TTL_MS || !usable(previous.accountId)
    ? eligible
    : candidatePool;
  const manualId = takeAgyManualSelection(accountSet, manualCandidates, eligibleSet, isSpent);
  if (manualId !== undefined) {
    rememberCaller(request.callerKey, manualId, now, true);
    return { kind: "account", accountId: manualId };
  }
  const accountId = pickNextCapacity(candidatePool);
  if (accountId === undefined) {
    return { kind: "pool-exhausted", retryAfterSeconds: genericFailoverRetryAfterSeconds(ANTIGRAVITY_OAUTH_STORE_KEY, now) };
  }
  rememberCaller(request.callerKey, accountId, now);
  return { kind: "account", accountId };
}

/**
 * Held or spent accounts whose recheck interval has elapsed (oldest-read first), else active seats
 * whose quota reading aged past `DISK_MAX_AGE_MS` while serving agy traffic.
 */
function dueAgyRecheckAccounts(
  roster: readonly ReturnType<typeof listAccounts>[number][],
  rosterById: ReadonlyMap<string, ReturnType<typeof listAccounts>[number]>,
  now: number,
): ReturnType<typeof listAccounts>[number][] {
  // Last read is the later of this process's last recheck and the account's saved reading, so the order survives a restart.
  const lastRead = (id: string) => Math.max(lastRecheck.get(id) ?? 0, observedAntigravityAccountQuota(id)?.updatedAt ?? 0);
  const tier1 = roster.filter(row => row.paused !== true && row.needsReauth !== true
    && (bindingUsage(row.id, now, rosterById) >= 100 || remainingAgyHoldSeconds(row.id, now) !== undefined)
    && now - lastRead(row.id) >= SPENT_RECHECK_MS - recheckStaggerMs(row.id))
    .sort((a, b) => lastRead(a.id) - lastRead(b.id));
  if (tier1.length > 0) return tier1;
  return roster.filter(row => {
    if (row.paused === true || row.needsReauth === true) return false;
    const quota = observedAntigravityAccountQuota(row.id, row.credential);
    if (!quota) return false;
    const served = agyServing(row.id, now);
    if (!served || served.lastAt <= quota.updatedAt) return false;
    return now - lastRead(row.id) >= DISK_MAX_AGE_MS;
  }).sort((a, b) => lastRead(a.id) - lastRead(b.id));
}

/** Read-only check sharing `chooseAgyRecheckAccount`'s predicate without mutating recheck runs. */
export function isAgyRecheckDue(now = Date.now()): boolean {
  const roster = listAccounts(ANTIGRAVITY_OAUTH_STORE_KEY);
  if (roster.length === 0) return false;
  return dueAgyRecheckAccounts(roster, new Map(roster.map(row => [row.id, row])), now).length > 0;
}

/**
 * The account a recheck run reads: genuine `agy models` on the `/agy/recheck/<run id>` path, which sends agy's own
 * start-up calls and its quota read but no turn. The hub sends Google nothing of its own, so this is how a held or
 * spent account learns that Google restored it early. Each run takes the due account that has waited longest; an
 * account is due once per `SPENT_RECHECK_MS` less its stagger, so a scheduled run checks one account at a time.
 * A run keeps its account for all its calls, and never touches the caller map, so agy sessions on the same sign-in
 * stay where they are. The relayed quota answer then releases the account or renews its hold as usual.
 */
export function chooseAgyRecheckAccount(request: { readonly project: string | undefined; readonly runId: string },
  now = Date.now()): AgyAccountChoice {
  const roster = listAccounts(ANTIGRAVITY_OAUTH_STORE_KEY);
  if (roster.length === 0) return { kind: "pool-empty" };
  const rosterById = new Map(roster.map(row => [row.id, row]));
  const run = recheckRuns.get(request.runId);
  if (run && (now - run.at >= RECHECK_RUN_MS || !rosterById.has(run.accountId))) return { kind: "recheck-idle" };
  let accountId = run?.accountId;
  if (accountId === undefined) {
    // A run starts at agy's project-less first call; a call naming a project first must not spend an account's check.
    if (request.project !== undefined) return { kind: "project-unowned" };
    const due = dueAgyRecheckAccounts(roster, rosterById, now);
    if (due.length === 0) return { kind: "recheck-idle" };
    accountId = due[0]!.id;
    lastRecheck.set(accountId, now);
    for (const [key, entry] of recheckRuns) if (now - entry.at >= 4 * RECHECK_RUN_MS) recheckRuns.delete(key);
    recheckRuns.set(request.runId, { accountId, at: now });
  }
  const row = rosterById.get(accountId)!;
  if (request.project !== undefined && projectOf(row) !== request.project) return { kind: "project-unowned" };
  return { kind: "account", accountId };
}

const inFlightProjectWrites = new Map<string, string>();

/**
 * Record the project Google returned on a relayed `loadCodeAssist`, and store it, only while the slot
 * still holds `login`, the sign-in whose token the request was sent with.
 */
export function learnAgyAccountProject(accountId: string, project: string, login: string | undefined): void {
  const account = listAccounts(ANTIGRAVITY_OAUTH_STORE_KEY).find(row => row.id === accountId);
  if (!login || !account?.credential || antigravityLoginIdentity(accountId, account.credential) !== login) return;
  rememberLearnedProject(accountId, project, login);
  if (account.credential.projectId === project || inFlightProjectWrites.get(accountId) === project) return;
  inFlightProjectWrites.set(accountId, project);
  void mergeAccountCredential(ANTIGRAVITY_OAUTH_STORE_KEY, accountId, { ...account.credential, projectId: project },
    { expectedGeneration: credentialGeneration(account.credential) })
    .catch(() => {
      // The in-memory ownership still serves this process; the next relayed answer retries the write.
    })
    .finally(() => {
      if (inFlightProjectWrites.get(accountId) === project) inFlightProjectWrites.delete(accountId);
    });
}

/** Record that `accountId` sent an agy request to Google (whatever Google answered) with `login`'s token. */
export function noteAgySent(accountId: string, login: string | undefined, now = Date.now()): void {
  lastServed.set(accountId, { at: now, login });
}

/**
 * Whether this account sent agy's request to Google in the last ten minutes and when it last did;
 * null when its current sign-in has sent none since the hub started. Process-local, like the caller map.
 */
export function agyServing(accountId: string, now = Date.now()): { active: boolean; lastAt: number } | null {
  const sent = lastServed.get(accountId);
  const credential = listAccounts(ANTIGRAVITY_OAUTH_STORE_KEY).find(row => row.id === accountId)?.credential;
  if (!sent || !credential || sent.login !== antigravityLoginIdentity(accountId, credential)) return null;
  return { active: now - sent.at < SERVING_NOW_MS, lastAt: sent.at };
}

/** Test seam: forget process-local ownership, manual selection, and (unless preserved) persisted session pins. */
export function resetAgyAccountState(options?: { readonly preservePersisted?: boolean }): void {
  inFlightProjectWrites.clear();
  learnedProjects.clear();
  callerAccounts.clear();
  lastServed.clear();
  agyInFlightByAccountId.clear();
  detourByDigest.clear();
  quotaRefusals.clear();
  heldUntil.clear();
  recheckRuns.clear();
  lastRecheck.clear();
  rotationCursor = 0;
  clearAgyManualSelection();
  sessionAffinity.resetMemory();
  if (!options?.preservePersisted && isTestHomeGuardArmed()) {
    removeAgyAffinityFiles(getConfigDir());
  }
}
