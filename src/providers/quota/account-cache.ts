import { rawAnthropicHeaderWindows } from "./anthropic-decision-windows";
import { clearDecisionAccountQuotas, decisionQuotaSinkActive } from "../../lib/decision-quota-sink";
import { bindRawDecisionWindows, publishAnthropicDecisionQuota } from "../quota-decision-publication";
import { parseAnthropicFamilyHeaders, mergeAnthropicFamilyWindows } from "./anthropic-family-headers";
import { anthropicModelFamily, anthropicModelQuotaFor, ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS } from "../../oauth/anthropic-model-quota";
import { anthropicRoutingFor, type AnthropicQuotaHoldSnapshot, type AnthropicQuotaWindow } from "../../oauth/anthropic-routing";
import { createHash } from "node:crypto";
import { getValidAccessTokenForAccount } from "../../oauth";
import { credentialGeneration, getAccountCredential, getAccountCredentialWithStatus, getAccountSet } from "../../oauth/store";
import { subscribeOAuthCredentialRotations } from "../../lib/account-selection-events";
import { isAnthropicInstanceId, type AnthropicInstanceId } from "../anthropic-instance-id";
import type { GenerationContext } from "../../lib/state-store-sweeper";
import { ACCOUNT_QUOTA_TTL_MS, PASSIVE_OBSERVATION_MAX_AGE_MS, toFiniteNumber } from "../quota-wire";
import { CODEX_CAPACITY_MAX_QUOTA_AGE_MS } from "../codex-capacity";
import { clearKiroAccountUsageState, hydrateKiroUsageVerdict, kiroPersistableVerdicts, reconcileKiroAccountUsageState } from "../kiro-usage";
import { kiroEvidenceIdentity, sanitizeKiroQuota, type KiroPersistedQuota } from "../kiro-account-state-disk";
import { type AnthropicPersistedQuota, cancelPendingAccountQuotaPersist, DISK_MAX_AGE_MS, readPersistedAccountQuotas, readPersistedKiroVerdicts, schedulePersistAccountQuotas } from "../account-quota-disk";
import type { ProviderAccount } from "../../oauth/types";
import { replaceCachedProviderQuotas } from "../quota-routing-cache";
import { getProviderRegistryEntry } from "../registry";
import { getProviderQuotaReportCache, hasQuotaRows, routingEvidence, setProviderQuotaReportCache } from "./report-cache";
import { isCanonicalCommandCodeBaseUrl, isCanonicalKimiCodeBaseUrl } from "./vendor-probes-key";
import { isWeeklyAllowancePercent, type AccountQuotaMode, type ProviderQuota, type ProviderQuotaResetGrant, type ProviderQuotaWindow, type QuotaFailureCode } from "../quota-types";
import { isProviderQuotaResetGrantCurrent, normalizeProviderQuotaResetGrant, pickNewerResetGrant } from "./anthropic-cedar-ember-parse";
import type { OcxProviderConfig } from "../../types";
import { nativeHarnessOnly } from "../../lib/native-harness";
import { ANTIGRAVITY_OAUTH_STORE_KEY, antigravityLoginIdentity } from "../antigravity-quota-identity";
import { stripAntigravityClaudeQuota } from "../antigravity-window-family";

/** Match oauth/index REFRESH_SKEW_MS — use stored access without refresh when still fresh. */
const ACCOUNT_TOKEN_SKEW_MS = 60_000;

/**
 * Anthropic and Kiro both report usage per CREDENTIAL, so every logged-in account can be
 * probed with its own bearer token — the active-account selection and the local usage log
 * are irrelevant here. Mirrors the Codex pool behaviour
 * (codex/auth-api.ts:fetchPoolAccountQuota), including a per-account TTL so N accounts cost
 * at most N upstream calls per window. `ACCOUNT_QUOTA_TTL_MS` lives in `quota-wire.ts`
 * because the Kiro exhaustion reader applies the same staleness bound.
 */
export type AccountQuotaCacheEntry = {
  ts: number;
  quota: ProviderQuota | null;
  /** Last probe failed (429 / network / expired login); still may hold last-good quota. */
  unavailable?: true;
  quotaFailure?: QuotaFailureCode;
  quotaFailureIsCurrent?: () => boolean;
  /** Private new-reader identity; never persisted or serialized. */
  identity?: string;
  /** Private Anthropic ownership fence; persisted separately from public quota bars. */
  anthropicCredentialGeneration?: string;
  /** Private timestamp of the last relayed shared-window observation; persisted for cold-start hold hydration. */
  anthropicSharedRelayedAt?: number;
  isCurrent?: () => boolean;
};
const validReset = (resetAt: unknown): resetAt is number => typeof resetAt === "number"
  && Number.isFinite(resetAt) && resetAt > 0 && Number.isFinite(new Date(resetAt).getTime());

/** Persisted rows validate only the outer quota object, so window data may be malformed. Null when unchanged. */
function retainedQuotaWindows(value: unknown, now: number): ProviderQuotaWindow[] | null {
  const windows: ProviderQuotaWindow[] = Array.isArray(value) ? value : [];
  const retained: ProviderQuotaWindow[] = [];
  let changed = !Array.isArray(value);
  for (const window of windows) {
    if (!window || typeof window !== "object" || typeof window.label !== "string" || !window.label.trim()
      || typeof window.percent !== "number" || !Number.isFinite(window.percent)
      || window.percent < 0 || window.percent > 100) {
      changed = true;
      continue;
    }
    if ((window.passiveObservedAt !== undefined && (typeof window.passiveObservedAt !== "number"
        || !Number.isFinite(window.passiveObservedAt) || window.passiveObservedAt <= 0 || window.passiveObservedAt > now
        || now - window.passiveObservedAt >= ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS))
      || validReset(window.resetAt) && window.resetAt <= now) {
      changed = true;
      continue;
    }
    const normalized = { ...window };
    if (window.resetAt !== undefined && !validReset(window.resetAt)) delete normalized.resetAt;
    if (window.observedAt !== undefined && !(typeof window.observedAt === "number"
      && Number.isFinite(window.observedAt) && window.observedAt > 0 && window.observedAt <= now)) {
      delete normalized.observedAt;
    }
    // A hand-edited share outside (0, 100] is dropped; the measurement itself stays usable.
    if (window.weeklyAllowancePercent !== undefined && !isWeeklyAllowancePercent(window.weeklyAllowancePercent)) {
      delete normalized.weeklyAllowancePercent;
    }
    const rewritten = "resetAt" in window !== "resetAt" in normalized
      || "observedAt" in window !== "observedAt" in normalized
      || "weeklyAllowancePercent" in window !== "weeklyAllowancePercent" in normalized;
    retained.push(rewritten ? normalized : window);
    if (rewritten) changed = true;
  }
  return changed ? retained : null;
}

/** Expired measurements become unknown; missing reset evidence never implies a fresh allowance. */
export function normalizeAnthropicQuota(quota: ProviderQuota | null | undefined, now: number): ProviderQuota | null {
  if (!quota) return null;
  let result = quota;
  for (const [percent, reset] of [
    ["fiveHourPercent", "fiveHourResetAt"],
    ["weeklyPercent", "weeklyResetAt"],
    ["monthlyPercent", "monthlyResetAt"],
  ] as const) {
    const resetAt = quota[reset];
    if (resetAt === undefined) continue;
    const valid = validReset(resetAt);
    if (valid && resetAt > now) continue;
    if (result === quota) result = { ...quota };
    if (valid) delete result[percent];
    delete result[reset];
  }
  for (const field of ["customWindows", "displayWindows"] as const) {
    // Read the caller's original object; `result` may already be a copy with other fields rewritten.
    if (quota[field] === undefined) {
      continue;
    }
    const retained = retainedQuotaWindows(quota[field], now);
    if (!retained) {
      continue;
    }
    if (result === quota) {
      result = { ...quota };
    }
    if (retained.length) {
      result[field] = retained;
    } else {
      delete result[field];
    }
  }
  if (quota.resetGrant !== undefined) {
    const normalizedGrant = normalizeProviderQuotaResetGrant(quota.resetGrant, now);
    const validGrant = normalizedGrant && isProviderQuotaResetGrantCurrent(normalizedGrant, now) ? normalizedGrant : undefined;
    if (validGrant !== quota.resetGrant) {
      if (result === quota) result = { ...quota };
      if (validGrant) result.resetGrant = validGrant;
      else delete result.resetGrant;
    }
  }
  return result.resetGrant !== undefined || hasQuotaRows(result) ? result : null;
}

function isAnthropicAccountCacheKey(key: string): boolean {
  const separator = key.indexOf("\0");
  return separator > 0 && isAnthropicInstanceId(key.slice(0, separator));
}

export const accountQuotaCache = new Map<string, AccountQuotaCacheEntry>();
export let explicitAccountEpoch = 0;
let allAccountQuotaEpoch = 0;
const providerAccountQuotaEpochs = new Map<string, number>();
const ANTHROPIC_HEADER_PERSIST_TOUCH_INTERVAL_MS = 60_000;
const PASSIVE_QUOTA_PERSIST_TOUCH_INTERVAL_MS = 10 * 60_000;
const lastPersistedAnthropicHeaderQuota = new Map<string, { signature: string; updatedAt: number }>();

function anthropicHeaderPersistSignature(quota: ProviderQuota | null, generation: string | null | undefined): string {
  if (!quota) return "";
  const { updatedAt: _updatedAt, customWindows, ...rest } = quota;
  const normalizedWindows = customWindows?.map(({ passiveObservedAt: _passiveObservedAt, observedAt: _observedAt, ...window }) => window);
  return JSON.stringify([generation ?? "", rest, normalizedWindows ?? null]);
}
/** Instance-owned cache clears do not revoke an unrelated account's probe. */
export function captureProviderAccountQuotaEpoch(provider: string): number {
  return allAccountQuotaEpoch + (providerAccountQuotaEpochs.get(provider) ?? 0);
}

/**
 * Seed the cache from the last run, once.
 *
 * Without this a restart forgets every measurement, so the pool opens its next turn with
 * no idea which account has room — the exact blindness pre-dispatch selection exists to
 * remove. Matching Anthropic ownership can order the first request, but its probe clock
 * starts at zero. Legacy unbound observations remain historical until a live observation.
 */
let diskHydrated = false;
export function hydrateAccountQuotaCache(): void {
  if (diskHydrated) return;
  diskHydrated = true;
  const now = Date.now();
  const liveKiro = new Map<string, ProviderAccount>(getAccountSet("kiro")?.accounts.map(account =>
    [accountCacheKey("kiro", account.id), account]) ?? []);
  for (const [key, quota] of readPersistedAccountQuotas(now)) {
    if (key.startsWith("kiro\0")) {
      const account = liveKiro.get(key);
      if (!account || (quota as KiroPersistedQuota).identity !== kiroEvidenceIdentity(account)
        || typeof quota.monthlyPercent !== "number" || !Number.isFinite(quota.monthlyPercent)
        || quota.monthlyPercent < 0 || quota.monthlyPercent > 100
        || now - quota.updatedAt >= ACCOUNT_QUOTA_TTL_MS
        || (quota.monthlyResetAt !== undefined && (typeof quota.monthlyResetAt !== "number"
          || !Number.isFinite(quota.monthlyResetAt) || quota.monthlyResetAt <= now
          || !Number.isFinite(new Date(quota.monthlyResetAt).getTime())))) continue;
    }
    // Disk stores observation time, not the Anthropic usage probe's clock.
    if (!accountQuotaCache.has(key)) {
      const anthropic = isAnthropicAccountCacheKey(key);
      const agy = key.startsWith(`${ANTIGRAVITY_OAUTH_STORE_KEY}\0`);
      const { anthropicCredentialGeneration, anthropicSharedRelayedAt, ...bars } = quota as AnthropicPersistedQuota;
      const { identity: agyLogin, ...observed } = quota as KiroPersistedQuota;
      const hydratedQuota = anthropic ? normalizeAnthropicQuota(bars, now)
        : key.startsWith("kiro\0") ? sanitizeKiroQuota(quota) : agy ? observed : quota;
      const entry: AccountQuotaCacheEntry = {
        ts: anthropic ? 0 : quota.updatedAt,
        quota: hydratedQuota,
        ...(anthropic ? { anthropicCredentialGeneration } : {}),
        ...(anthropic && anthropicSharedRelayedAt !== undefined ? { anthropicSharedRelayedAt } : {}),
        ...(key.startsWith("kiro\0") ? { identity: (quota as KiroPersistedQuota).identity } : {}),
        // The agy sign-in an observation belongs to rides on disk beside it, never in the quota.
        ...(agy && typeof agyLogin === "string" ? { identity: agyLogin } : {}),
      };
      accountQuotaCache.set(key, entry);
      if (anthropic && hydratedQuota) {
        const separator = key.indexOf("\0");
        const instance = key.slice(0, separator) as AnthropicInstanceId;
        const accountId = key.slice(separator + 1);
        if (entry.anthropicCredentialGeneration && anthropicQuotaEntryIsCurrent(instance, accountId, entry)) {
          for (const window of hydratedQuota.customWindows ?? []) {
            if (
              window.scope === "model"
              && window.rejected === true
              && window.observedAt !== undefined
              && window.passiveObservedAt === undefined
              && window.resetAt !== undefined
              && window.resetAt > now
            ) {
              anthropicModelQuotaFor(instance).observeAnthropicFamilyQuota(accountId, [window], window.observedAt, false, true);
            }
          }
          if (anthropicSharedRelayedAt !== undefined || getAccountCredential(instance, accountId)?.refresh === "") {
            const spent = new Map<AnthropicQuotaWindow, number>();
            if ((hydratedQuota.fiveHourPercent ?? 0) >= 100 && validReset(hydratedQuota.fiveHourResetAt) && hydratedQuota.fiveHourResetAt > now) {
              spent.set("five-hour", hydratedQuota.fiveHourResetAt);
            }
            if ((hydratedQuota.weeklyPercent ?? 0) >= 100 && validReset(hydratedQuota.weeklyResetAt) && hydratedQuota.weeklyResetAt > now) {
              spent.set("weekly", hydratedQuota.weeklyResetAt);
            }
            if (spent.size > 0) {
              anthropicRoutingFor(instance).recordAnthropicRelayedQuotaHold(
                accountId,
                Math.max(anthropicSharedRelayedAt ?? 0, hydratedQuota.updatedAt),
                spent,
                now,
                true,
              );
            }
          }
        }
      }
    }
  }
  for (const [key, verdict] of readPersistedKiroVerdicts(now)) {
    const account = liveKiro.get(key);
    if (account && verdict.identity === kiroEvidenceIdentity(account)) hydrateKiroUsageVerdict(key, verdict, account);
  }
}

export function persistAccountQuotaCache(): void {
  schedulePersistAccountQuotas(function* () {
    const now = Date.now();
    const liveKiro = new Map<string, ProviderAccount>(getAccountSet("kiro")?.accounts.map(account =>
      [accountCacheKey("kiro", account.id), account]) ?? []);
    for (const [key, entry] of accountQuotaCache) {
      const quota = isAnthropicAccountCacheKey(key) ? normalizeAnthropicQuota(entry.quota, now) : entry.quota;
      if (quota && key.startsWith("kiro\0")) {
        const account = liveKiro.get(key);
        if (account && entry.identity === kiroEvidenceIdentity(account))
          yield [key, { ...sanitizeKiroQuota(quota), identity: entry.identity } as KiroPersistedQuota] as [string, KiroPersistedQuota];
      } else if (quota && isAnthropicAccountCacheKey(key)) {
        const separator = key.indexOf("\0");
        const instance = key.slice(0, separator) as AnthropicInstanceId;
        if (entry.anthropicCredentialGeneration && anthropicQuotaEntryIsCurrent(instance, key.slice(separator + 1), entry))
          yield [key, {
            ...quota,
            anthropicCredentialGeneration: entry.anthropicCredentialGeneration,
            ...(entry.anthropicSharedRelayedAt !== undefined ? { anthropicSharedRelayedAt: entry.anthropicSharedRelayedAt } : {}),
          }] as [string, AnthropicPersistedQuota];
      } else if (quota && entry.identity && key.startsWith(`${ANTIGRAVITY_OAUTH_STORE_KEY}\0`)) {
        yield [key, { ...quota, identity: entry.identity }] as [string, KiroPersistedQuota];
      } else if (quota) yield [key, quota] as [string, ProviderQuota];
    }
  }, () => kiroPersistableVerdicts());
}
export const accountQuotaInflight = new Map<string, Promise<AccountQuotaCacheEntry>>();
let lastReconciledGeneration = 0;
let liveAccountQuotaKeys = new Set<string>();
let liveProviderQuotaKeys = new Set<string>();

export function mayCommitAccountQuotaKey(key: string, writerGeneration: number): boolean {
  return writerGeneration >= lastReconciledGeneration || liveAccountQuotaKeys.has(key);
}

export function mayCommitProviderQuotaKey(key: string, writerGeneration: number): boolean {
  return writerGeneration >= lastReconciledGeneration || liveProviderQuotaKeys.has(key);
}

export interface ProviderAccountQuota {
  accountId: string;
  quota: ProviderQuota | null;
  /** Set when the probe could not reach upstream (expired login, 429, network). */
  unavailable?: true;
  quotaFailure?: QuotaFailureCode;
  quotaFailureIsCurrent?: () => boolean;
  isCurrent?: () => boolean;
}

/** Providers whose per-account quota can be probed. Extend as other OAuth APIs are covered. */
export function supportsPerAccountQuota(provider: string): boolean {
  return isAnthropicInstanceId(provider) || provider === "kiro" || provider === "google-antigravity"
    || explicitAccountReader(provider);
}

export function explicitAccountReader(provider: string): boolean {
  return provider === "xai" || provider === "cursor" || provider === "kimi" || provider === "command-code"
    || provider === "devin" || provider === "workbuddy-ai" || provider === "dsh-account";
}

export function providerOAuthAccountQuotaMode(provider: string): AccountQuotaMode {
  return hasPassiveAccountQuota(provider) ? "passive" : supportsPerAccountQuota(provider) ? "probe" : "unsupported";
}

export function accountCacheKey(provider: string, accountId: string): string {
  return `${provider}\u0000${accountId}`;
}

/**
 * Synchronous last-good per-account quota read for routing. Never probes the network.
 * Returns null when nothing is cached (or the cached row has no bars).
 */
/** Whether an Anthropic row still belongs to the account's current credential and flight. */
export function anthropicQuotaEntryIsCurrent(
  instance: AnthropicInstanceId, accountId: string, entry: AccountQuotaCacheEntry | undefined,
): boolean {
  // Only live flight ownership or persisted matching credential ownership can authorize bars.
  if (!entry || (!entry.anthropicCredentialGeneration && !entry.isCurrent)) return false;
  if (entry.anthropicCredentialGeneration) {
    const credential = getAccountCredential(instance, accountId);
    if (!credential || credentialGeneration(credential) !== entry.anthropicCredentialGeneration) return false;
  }
  return !(entry?.isCurrent && !entry.isCurrent());
}

/**
 * A refresh rotates the access token and expiry, so the generation digest changes on every
 * refresh. Usage belongs to the login, not the bearer: a reading that was current for the
 * replaced credential moves to the new generation instead of leaving the account unmeasured
 * (and eligible past its threshold) until the next probe. Login replacements and re-auth do not
 * publish a rotation, so their old readings stay historical. Currency is judged before the store
 * changes; the flight fence is then dropped, as for header observations, because it names the
 * replaced generation.
 */
subscribeOAuthCredentialRotations(({ provider, accountId, previousGeneration, nextGeneration }) => {
  if (!isAnthropicInstanceId(provider)) return;
  hydrateAccountQuotaCache();
  const key = accountCacheKey(provider, accountId);
  const entry = accountQuotaCache.get(key);
  if (entry?.anthropicCredentialGeneration !== previousGeneration || !anthropicQuotaEntryIsCurrent(provider, accountId, entry)) return;
  return () => {
    if (accountQuotaCache.get(key) !== entry) return;
    accountQuotaCache.set(key, { ...entry, anthropicCredentialGeneration: nextGeneration, isCurrent: undefined });
    persistAccountQuotaCache();
  };
});

export function getCachedProviderAccountQuota(provider: string, accountId: string): ProviderQuota | null {
  hydrateAccountQuotaCache();
  const entry = accountQuotaCache.get(accountCacheKey(provider, accountId));
  if (provider === "kiro") {
    const account = getAccountSet("kiro")?.accounts.find(row => row.id === accountId);
    if (!account || entry?.identity !== kiroEvidenceIdentity(account)) return null;
  }
  if (isAnthropicInstanceId(provider) ? !anthropicQuotaEntryIsCurrent(provider, accountId, entry)
    : entry?.isCurrent && !entry.isCurrent()) return null;
  // An agy observation is kept for days so the Accounts tab can show it with its age; routing and
  // the quota pool keep the usual horizon, so a days-old reading never decides or reports state.
  if (provider === ANTIGRAVITY_OAUTH_STORE_KEY && entry?.identity && entry.quota
    && Date.now() - entry.quota.updatedAt > DISK_MAX_AGE_MS) return null;
  return isAnthropicInstanceId(provider) ? normalizeAnthropicQuota(entry?.quota, Date.now()) : entry?.quota ?? null;
}

/** Test-only: seed or clear the per-account quota cache without probing upstream. */
export function setCachedProviderAccountQuotaForTests(
  provider: string,
  accountId: string,
  quota: ProviderQuota | null,
): void {
  const key = accountCacheKey(provider, accountId);
  lastPersistedAnthropicHeaderQuota.delete(key);
  if (quota === null) {
    accountQuotaCache.delete(key);
    return;
  }
  const account = provider === "kiro" ? getAccountSet("kiro")?.accounts.find(row => row.id === accountId) : undefined;
  const credential = isAnthropicInstanceId(provider) ? getAccountCredential(provider, accountId) : undefined;
  accountQuotaCache.set(key, { ts: Date.now(), quota,
    ...(isAnthropicInstanceId(provider) ? { isCurrent: () => true } : {}),
    ...(credential ? { anthropicCredentialGeneration: credentialGeneration(credential) } : {}),
    ...(account ? { identity: kiroEvidenceIdentity(account) } : {}) });
}

/** Unified headers report utilization fractions and epoch-second reset times. */
function anthropicHeaderResetAt(value: string | null): number | undefined {
  const seconds = toFiniteNumber(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  const timestamp = seconds * 1000;
  return Number.isFinite(new Date(timestamp).getTime()) ? timestamp : undefined;
}

export function parseAnthropicRateLimitHeaders(headers: Headers, status?: number): ProviderQuota | null {
  const fiveHourRejected = status === 429 && headers.get("anthropic-ratelimit-unified-5h-status")?.trim() === "rejected";
  const weeklyRejected = status === 429 && headers.get("anthropic-ratelimit-unified-7d-status")?.trim() === "rejected";
  const fiveHourPercent = normalizeUtilizationFraction(headers.get("anthropic-ratelimit-unified-5h-utilization"))
    ?? (fiveHourRejected ? 100 : undefined);
  const weeklyPercent = normalizeUtilizationFraction(headers.get("anthropic-ratelimit-unified-7d-utilization"))
    ?? (weeklyRejected ? 100 : undefined);
  const customWindows = parseAnthropicFamilyHeaders(headers, Date.now(), status);
  if (fiveHourPercent === undefined && weeklyPercent === undefined && !customWindows.length) return null;
  const fiveHourResetAt = anthropicHeaderResetAt(headers.get("anthropic-ratelimit-unified-5h-reset"));
  const weeklyResetAt = anthropicHeaderResetAt(headers.get("anthropic-ratelimit-unified-7d-reset"));
  return {
    ...(fiveHourPercent !== undefined ? { fiveHourPercent } : {}),
    ...(fiveHourPercent !== undefined && fiveHourResetAt !== undefined ? { fiveHourResetAt } : {}),
    ...(weeklyPercent !== undefined ? { weeklyPercent } : {}),
    ...(weeklyPercent !== undefined && weeklyResetAt !== undefined ? { weeklyResetAt } : {}),
    ...(customWindows.length ? { customWindows } : {}),
    updatedAt: Date.now(),
  };
}

/** Project a live 429 shared-quota hold onto an observed quota row so sub-1% rejections, null-cache seats, and in-flight 2xx races read at 100%. */
export function overlayAnthropicQuotaHold(
  quota: ProviderQuota | null,
  hold: AnthropicQuotaHoldSnapshot | null,
  now = Date.now(),
): ProviderQuota | null {
  if (!hold || hold.windows.length === 0) return quota;
  let next: ProviderQuota = quota ?? { updatedAt: now };
  if (quota !== null && now - quota.updatedAt >= CODEX_CAPACITY_MAX_QUOTA_AGE_MS) {
    next = { ...next, updatedAt: now };
  }
  if (hold.windows.includes("five-hour")) {
    const resetAt = next.fiveHourResetAt ?? hold.windowResets?.["five-hour"];
    if (next.fiveHourPercent !== 100 || (next.fiveHourResetAt === undefined && resetAt !== undefined)) {
      next = { ...next, fiveHourPercent: 100, ...(resetAt !== undefined ? { fiveHourResetAt: resetAt } : {}) };
    }
  }
  if (hold.windows.includes("weekly")) {
    const resetAt = next.weeklyResetAt ?? hold.windowResets?.weekly;
    if (next.weeklyPercent !== 100 || (next.weeklyResetAt === undefined && resetAt !== undefined)) {
      next = { ...next, weeklyPercent: 100, ...(resetAt !== undefined ? { weeklyResetAt: resetAt } : {}) };
    }
  }
  return next;
}

/** Reject unknown scales; round fraction conversion for persisted/displayed percentages. */
function normalizeUtilizationFraction(value: string | null): number | undefined {
  const numeric = toFiniteNumber(value);
  if (numeric === undefined || numeric < 0 || numeric > 1) return undefined;
  return Math.round(numeric * 10_000) / 100;
}

/** Merge one reading into the account's row, keeping every window the reading does not name. */
function mergeAnthropicObservedQuota(
  instance: AnthropicInstanceId,
  accountId: string,
  key: string,
  observed: ProviderQuota,
  clearAbsentFiveHour = false,
  sharedRelayedAt?: number,
) {
  // Hydrate before writing, for the same reason `recordPassiveAccountQuota` does: this write
  // arrives unprompted, and `persistAccountQuotaCache` serializes the whole map. Landing before
  // any reader has hydrated would persist this single row and erase every other provider's saved row.
  hydrateAccountQuotaCache();
  const candidate = accountQuotaCache.get(key);
  const credential = getAccountCredential(instance, accountId);
  const generation = credential && credentialGeneration(credential);
  const previous = anthropicQuotaEntryIsCurrent(instance, accountId, candidate) ? candidate : undefined;
  // Normalize against the wall clock, never the reading's date: a reset grant observed after an
  // older relayed reading is current, and judging it as of that reading would drop it as future-dated.
  const now = Date.now();
  const previousNormalized = normalizeAnthropicQuota(previous?.quota, now);
  // A complete shared reading that omits `fiveHourPercent` proves no 5-hour limit applies now;
  // clear any prior 5h bars so an account newly exempt from 5h does not keep stale 5h pressure.
  const base = clearAbsentFiveHour && previousNormalized && observed.weeklyPercent !== undefined && observed.fiveHourPercent === undefined
    ? (({ fiveHourPercent: _pct, fiveHourResetAt: _reset, ...rest }) => rest)(previousNormalized)
    : previousNormalized;
  const resetGrant = pickNewerResetGrant(previousNormalized?.resetGrant, observed.resetGrant);
  const nextQuota = normalizeAnthropicQuota({
    ...base, ...observed,
    ...(resetGrant ? { resetGrant } : {}),
    ...(observed.customWindows ? { customWindows: mergeAnthropicFamilyWindows(previous?.quota?.customWindows, observed.customWindows) } : {}),
  }, now);
  const nextSharedRelayedAt = sharedRelayedAt !== undefined
    ? sharedRelayedAt
    : ((nextQuota?.fiveHourPercent ?? 0) >= 100 || (nextQuota?.weeklyPercent ?? 0) >= 100
      ? previous?.anthropicSharedRelayedAt
      : undefined);
  accountQuotaCache.set(key, {
    ...previous,
    ...(generation ? { anthropicCredentialGeneration: generation, isCurrent: undefined } : {}),
    anthropicSharedRelayedAt: nextSharedRelayedAt,
    // An observation does not prove that the last usage probe succeeded.
    ts: previous?.ts ?? 0,
    quota: nextQuota,
  });
  return { previous, nextQuota, generation };
}

/**
 * Record shared-window usage another reader measured for this account at `observed.updatedAt`.
 * No request of this process reaches an account that routing holds as spent, so its reading
 * stays as it was until the window resets; a reading relayed from outside is the only newer
 * evidence. The newest reading wins: one no newer than the stored reading is ignored.
 */
export function recordAnthropicAccountQuotaObservation(
  instance: AnthropicInstanceId,
  accountId: string,
  observed: ProviderQuota,
  writerGeneration: number,
): boolean {
  const key = accountCacheKey(instance, accountId);
  if (!mayCommitAccountQuotaKey(key, writerGeneration)) return false;
  const stored = getCachedProviderAccountQuota(instance, accountId);
  if (stored && stored.updatedAt >= observed.updatedAt) return false;
  mergeAnthropicObservedQuota(instance, accountId, key, observed, true, observed.updatedAt);
  lastPersistedAnthropicHeaderQuota.delete(key);
  persistAccountQuotaCache();
  return true;
}

/**
 * Record one model family's window another reader measured. Its freshness is judged against the
 * stored window of that family, not the account row: every served response advances the row,
 * so an account still serving other models would refuse every relayed family reading as stale.
 */
export function recordAnthropicFamilyQuotaObservation(
  instance: AnthropicInstanceId,
  accountId: string,
  window: ProviderQuotaWindow & { observedAt: number },
  writerGeneration: number,
): boolean {
  const key = accountCacheKey(instance, accountId);
  if (!mayCommitAccountQuotaKey(key, writerGeneration)) return false;
  const stored = getCachedProviderAccountQuota(instance, accountId);
  const prior = stored?.customWindows?.find(row => row.scope === "model" && row.label === window.label);
  const priorAt = prior?.observedAt ?? prior?.passiveObservedAt ?? (prior ? stored?.updatedAt : undefined);
  if ((priorAt !== undefined && priorAt >= window.observedAt)
    || !anthropicModelQuotaFor(instance).isAnthropicFamilyObservationNewer(accountId, window.label, window.observedAt)) {
    return false;
  }
  // The row's clock never moves back: the window carries its own observation time.
  mergeAnthropicObservedQuota(instance, accountId, key, {
    updatedAt: Math.max(stored?.updatedAt ?? 0, window.observedAt), customWindows: [window],
  });
  lastPersistedAnthropicHeaderQuota.delete(key);
  persistAccountQuotaCache();
  return true;
}

/**
 * Record passively observed Claude Code reset-grant status (`cedar_ember`) for an account.
 * Keeps its own observation clock (`resetGrant.observedAt`) independent of shared bar probes.
 */
export function recordAnthropicAccountResetGrantObservation(
  instance: AnthropicInstanceId,
  accountId: string,
  resetGrant: ProviderQuotaResetGrant,
  writerGeneration: number,
  now = Date.now(),
): boolean {
  const normalized = normalizeProviderQuotaResetGrant(resetGrant, now);
  if (!normalized || !isProviderQuotaResetGrantCurrent(normalized, now) || !accountId) return false;
  const key = accountCacheKey(instance, accountId);
  if (!mayCommitAccountQuotaKey(key, writerGeneration)) return false;
  hydrateAccountQuotaCache();
  const candidate = accountQuotaCache.get(key);
  const previous = anthropicQuotaEntryIsCurrent(instance, accountId, candidate) ? candidate : undefined;
  const stored = normalizeAnthropicQuota(previous?.quota, now);
  if (stored?.resetGrant && stored.resetGrant.observedAt >= normalized.observedAt) return false;
  mergeAnthropicObservedQuota(instance, accountId, key, {
    updatedAt: Math.max(stored?.updatedAt ?? 0, normalized.observedAt),
    resetGrant: normalized,
  });
  lastPersistedAnthropicHeaderQuota.delete(key);
  persistAccountQuotaCache();
  return true;
}

/**
 * Merge serving-account observations without advancing the usage probe's clock or
 * erasing model-specific windows. The caller owns credential attribution; this guard
 * prevents a retired account key from being revived by an older config generation.
 */
export function recordAnthropicAccountQuotaFromHeadersForInstance(
  instance: AnthropicInstanceId,
  accountId: string,
  headers: Headers,
  writerGeneration: number,
  status?: number,
  model?: string,
  decisionCredentialGeneration?: string,
  allowFamilyClear = true,
): void {
  if (!accountId) return;
  const key = accountCacheKey(instance, accountId);
  const { observeAnthropicFamilyQuota, clearAnthropicRequestedFamilyQuota, clearAnthropicPassiveFamilyQuota } = anthropicModelQuotaFor(instance);
  if (!mayCommitAccountQuotaKey(key, writerGeneration)) return;
  const observed = parseAnthropicRateLimitHeaders(headers, status);
  if (status !== undefined && status >= 200 && status < 300) {
    if (!allowFamilyClear) {
      clearAnthropicPassiveFamilyQuota(accountId, model);
    } else {
      const clearedFamily = anthropicModelFamily(model);
      let hadCachedExhausted = false;
      if (clearedFamily && !observed?.customWindows?.some(w => w.scope === "model" && w.label === clearedFamily)) {
        hydrateAccountQuotaCache();
        const candidate = accountQuotaCache.get(key);
        const currentEntry = anthropicQuotaEntryIsCurrent(instance, accountId, candidate) ? candidate : undefined;
        const oldWindows = currentEntry?.quota?.customWindows;
        if (oldWindows?.some(w => w.scope === "model" && w.label === clearedFamily && (w.rejected === true || w.percent >= 100))) {
          hadCachedExhausted = true;
          const remaining = oldWindows.filter(w => !(w.scope === "model" && w.label === clearedFamily));
          const { customWindows: _drop, ...restQuota } = currentEntry!.quota!;
          const nextQuota = normalizeAnthropicQuota(
            remaining.length ? { ...restQuota, customWindows: remaining } : restQuota,
            observed?.updatedAt ?? Date.now(),
          );
          accountQuotaCache.set(key, { ...currentEntry!, quota: nextQuota });
          lastPersistedAnthropicHeaderQuota.delete(key);
          if (!observed) persistAccountQuotaCache();
        }
      }
      clearAnthropicRequestedFamilyQuota(accountId, model, undefined, hadCachedExhausted);
    }
  }
  if (!observed) return;
  const { previous, nextQuota, generation } = mergeAnthropicObservedQuota(instance, accountId, key, observed);
  // After the merge: a family observation moves the generation a probe-written row is current under,
  // and the merge must still read that row.
  if (observed.customWindows) observeAnthropicFamilyQuota(accountId, observed.customWindows, observed.updatedAt);
  // Advisory evidence is published for the primary pool only; Pool 2 stays unknown to decisions.
  if (instance === "anthropic" && generation && generation === decisionCredentialGeneration && decisionQuotaSinkActive()) {
    bindRawDecisionWindows(observed, rawAnthropicHeaderWindows(headers, observed.updatedAt));
    publishAnthropicDecisionQuota(accountId, generation, observed, true);
  }
  const previousPersisted = lastPersistedAnthropicHeaderQuota.get(key);
  const signature = anthropicHeaderPersistSignature(nextQuota, generation);
  const previousSignature = previous
    ? anthropicHeaderPersistSignature(
      normalizeAnthropicQuota(previous.quota, observed.updatedAt),
      previous.anthropicCredentialGeneration,
    )
    : "";
  const observedUpdatedAt = nextQuota?.updatedAt ?? observed.updatedAt;
  const withinTouchCooldown = previous !== undefined
    && previousSignature === signature
    && previousPersisted !== undefined
    && previousPersisted.signature === signature
    && observedUpdatedAt >= previousPersisted.updatedAt
    && observedUpdatedAt - previousPersisted.updatedAt < ANTHROPIC_HEADER_PERSIST_TOUCH_INTERVAL_MS;
  if (!withinTouchCooldown) {
    lastPersistedAnthropicHeaderQuota.set(key, { signature, updatedAt: observedUpdatedAt });
    persistAccountQuotaCache();
  }
}

/** Legacy recorder: config/roster generation is numeric and distinct from bearer ownership. */
export function recordAnthropicAccountQuotaFromHeaders(
  accountId: string, headers: Headers, writerGeneration: number, status?: number, model?: string,
  decisionCredentialGeneration?: string,
): void {
  recordAnthropicAccountQuotaFromHeadersForInstance("anthropic", accountId, headers, writerGeneration, status, model, decisionCredentialGeneration);
}

/**
 * Providers whose per-account quota is OBSERVED in-band, never probed.
 *
 * Deliberately separate from `supportsPerAccountQuota` rather than folded into it. That
 * predicate gates explicit upstream readers. Meta publishes no quota endpoint, so it
 * remains a cache-only observation even when every probe reader is account-scoped.
 * Antigravity is observed while `nativeHarnessOnly` reserves it to agy: the hub then sends Google
 * no quota probe, and the `/agy` lane reads Google's answers to agy's own quota calls instead.
 */
export function hasPassiveAccountQuota(provider: string): boolean {
  return provider === "meta-muse" || (provider === "google-antigravity" && nativeHarnessOnly());
}

/**
 * Record a quota observed in-band on a streaming turn.
 *
 * The CALLER captures `writerGeneration` when it resolves the serving credential, not
 * this function at write time. A streaming turn is a long await, and a generation
 * captured immediately before the write cannot see a config or account change that
 * happened EARLIER in the same turn — which is exactly the case the fence exists for.
 */
export function recordPassiveAccountQuota(
  provider: string,
  accountId: string,
  quota: ProviderQuota,
  writerGeneration: number,
  /** The sign-in this observation belongs to; Antigravity readers ignore a row without the current one. */
  identity?: string,
): void {
  if (!hasPassiveAccountQuota(provider) || !accountId) return;
  const key = accountCacheKey(provider, accountId);
  if (!mayCommitAccountQuotaKey(key, writerGeneration)) return;
  // Hydrate BEFORE writing, not only on the read path. `persistAccountQuotaCache`
  // serializes the whole in-memory map, so a passive write that lands before anything
  // has read the cache would persist this one row and erase every other provider's
  // saved row -- and `diskHydrated` would then stop any later reader from recovering
  // them. A probe writer cannot hit this because its own read hydrates first; an
  // observation arrives unprompted, so it must hydrate itself.
  hydrateAccountQuotaCache();
  const observedAt = Date.now();
  const previous = accountQuotaCache.get(key);
  const nextEntry: AccountQuotaCacheEntry = { ts: observedAt, quota, ...(identity ? { identity } : {}) };
  accountQuotaCache.set(key, nextEntry);
  const previousPersisted = lastPersistedAnthropicHeaderQuota.get(key);
  const signature = anthropicHeaderPersistSignature(quota, identity ?? "");
  const previousSignature = previous
    ? anthropicHeaderPersistSignature(previous.quota, previous.identity ?? "")
    : "";
  const withinTouchCooldown = previous !== undefined
    && previousSignature === signature
    && previousPersisted !== undefined
    && previousPersisted.signature === signature
    && observedAt >= previousPersisted.updatedAt
    && observedAt - previousPersisted.updatedAt < PASSIVE_QUOTA_PERSIST_TOUCH_INTERVAL_MS;
  // Persisted so a restart keeps the last observation: with no probe to re-establish it,
  // a forgotten row stays forgotten until the user happens to run another streaming turn.
  if (!withinTouchCooldown) {
    lastPersistedAnthropicHeaderQuota.set(key, { signature, updatedAt: observedAt });
    persistAccountQuotaCache();
  }
  // sweepExpiredOnWrite is deliberately NOT called. Existing probe writers call it
  // because they run on a poll; this runs on the request path, where a state sweep does
  // not belong. Passive rows are still reclaimed by generation reconciliation
  // (reconcileProviderAccountQuotaRows) and by the disk reader's age bound.
}

/**
 * Cache-only per-account rows for a passive provider. Never probes, never refreshes.
 *
 * An account with no observation is OMITTED rather than returned with `quota: null` and
 * `unavailable`: that pair means "a probe was attempted and failed", and no probe was
 * ever attempted here. A user who has not yet run a streaming turn simply has no
 * measurement, which is not an error state.
 */
export function readPassiveProviderAccountQuotas(provider: string): ProviderAccountQuota[] {
  if (!hasPassiveAccountQuota(provider)) return [];
  // Idempotent, and otherwise only reached from probe paths a passive provider never
  // enters — without it a restart shows nothing until the next streaming turn, even
  // though the row is sitting on disk.
  hydrateAccountQuotaCache();
  const set = getAccountSet(provider);
  if (!set) return [];
  const rows: ProviderAccountQuota[] = [];
  for (const account of set.accounts) {
    const quota = provider === ANTIGRAVITY_OAUTH_STORE_KEY ? observedAntigravityAccountQuota(account.id)
      : accountQuotaCache.get(accountCacheKey(provider, account.id))?.quota;
    if (quota) rows.push({ accountId: account.id, quota });
  }
  return rows;
}

/**
 * An Antigravity account's agy observation, only while it belongs to the slot's current sign-in.
 * A row probed before `nativeHarnessOnly` carries no sign-in and is never shown as an observation.
 */
export function observedAntigravityAccountQuota(
  accountId: string,
  knownCredential?: ReturnType<typeof getAccountCredential>,
): ProviderQuota | null {
  hydrateAccountQuotaCache();
  const entry = accountQuotaCache.get(accountCacheKey(ANTIGRAVITY_OAUTH_STORE_KEY, accountId));
  if (!entry?.quota || !entry.identity) return null;
  const credential = knownCredential !== undefined
    ? knownCredential
    : getAccountCredential(ANTIGRAVITY_OAUTH_STORE_KEY, accountId);
  if (!credential || entry.identity !== antigravityLoginIdentity(accountId, credential)) return null;
  const stripped = stripAntigravityClaudeQuota(entry.quota);
  return hasQuotaRows(stripped) ? stripped : null;
}

export function sweepExpiredProviderAccountQuotaRows(now = Date.now()): number {
  let removed = 0;
  for (const [key, entry] of accountQuotaCache) {
    let retainedAt = entry.ts;
    if (isAnthropicAccountCacheKey(key)) {
      const separator = key.indexOf("\0");
      const instance = key.slice(0, separator) as AnthropicInstanceId;
      const accountId = key.slice(separator + 1);
      if (getAccountCredential(instance, accountId)?.refresh === "") {
        const normalized = normalizeAnthropicQuota(entry.quota, now);
        if (normalized && normalized.updatedAt + PASSIVE_OBSERVATION_MAX_AGE_MS > now) continue;
      }
      // Anthropic observations extend retention, never the usage probe's eligibility clock.
      retainedAt = Math.max(entry.ts, entry.quota?.updatedAt ?? 0);
    } else {
      const separator = key.indexOf("\0");
      const provider = separator >= 0 ? key.slice(0, separator) : "";
      if (hasPassiveAccountQuota(provider) && (provider !== ANTIGRAVITY_OAUTH_STORE_KEY || Boolean(entry.identity))) {
        const passiveAt = Math.max(entry.ts, entry.quota?.updatedAt ?? 0);
        if (entry.quota && passiveAt + PASSIVE_OBSERVATION_MAX_AGE_MS > now) continue;
      }
    }
    if (retainedAt + ACCOUNT_QUOTA_TTL_MS > now) continue;
    accountQuotaCache.delete(key);
    lastPersistedAnthropicHeaderQuota.delete(key);
    removed += 1;
  }
  return removed;
}

export function reconcileProviderAccountQuotaRows(context: GenerationContext): number {
  if (context.generation <= lastReconciledGeneration) return 0;
  hydrateAccountQuotaCache();
  let removed = 0;
  for (const key of accountQuotaCache.keys()) {
    if (context.oauthAccountKeys.has(key)) continue;
    accountQuotaCache.delete(key);
    lastPersistedAnthropicHeaderQuota.delete(key);
    removed += 1;
  }
  // Kiro exhaustion rows are keyed identically, so they retire with their quota row; a
  // verdict outliving its account would hand the replacement a cooldown it never earned.
  removed += reconcileKiroAccountUsageState(context.oauthAccountKeys);
  const cachedReports = getProviderQuotaReportCache();
  if (cachedReports) {
    const reports = cachedReports.response.reports.filter(report => context.providerNames.has(report.provider));
    removed += cachedReports.response.reports.length - reports.length;
    setProviderQuotaReportCache({ ...cachedReports, response: { ...cachedReports.response, reports } });
    replaceCachedProviderQuotas(reports, routingEvidence);
  }
  liveAccountQuotaKeys = new Set(context.oauthAccountKeys);
  liveProviderQuotaKeys = new Set(context.providerNames);
  lastReconciledGeneration = context.generation;
  if (removed > 0) persistAccountQuotaCache();
  return removed;
}

/** Test-only reset so a direct reconcile call in one file cannot leak across files. */
export function resetProviderQuotaReconcileStateForTests(): void {
  lastReconciledGeneration = 0;
  liveAccountQuotaKeys = new Set();
  liveProviderQuotaKeys = new Set();
}

/** Drop cached per-account rows (all, or just one provider's). */
export function clearAccountQuotaCache(provider?: string): void {
  clearDecisionAccountQuotas(provider);
  // Anthropic readers use provider-owned epochs; B cannot revoke an A flight.
  if (provider !== "anthropic2") explicitAccountEpoch += 1;
  if (!provider) {
    allAccountQuotaEpoch += 1;
    accountQuotaCache.clear();
    accountQuotaInflight.clear();
    lastPersistedAnthropicHeaderQuota.clear();
    clearKiroAccountUsageState();
    // A cleared cache must not be re-seeded from the file it was just cleared of, and any
    // pending write of the old rows is abandoned.
    diskHydrated = false;
    cancelPendingAccountQuotaPersist();
    return;
  }
  providerAccountQuotaEpochs.set(provider, (providerAccountQuotaEpochs.get(provider) ?? 0) + 1);
  hydrateAccountQuotaCache();
  const prefix = `${provider}\u0000`;
  for (const key of [...accountQuotaCache.keys()]) {
    if (key.startsWith(prefix)) accountQuotaCache.delete(key);
  }
  for (const key of [...lastPersistedAnthropicHeaderQuota.keys()]) {
    if (key.startsWith(prefix)) lastPersistedAnthropicHeaderQuota.delete(key);
  }
  clearKiroAccountUsageState(prefix);
  // Drop in-flight probes too so a late resolve cannot repopulate after logout/remove.
  for (const key of [...accountQuotaInflight.keys()]) {
    if (key.startsWith(prefix)) accountQuotaInflight.delete(key);
  }
  persistAccountQuotaCache();
}

/**
 * Resolve a bearer for quota probing without silently adopting a newer global
 * Claude CLI credential into a background multiauth slot.
 *
 * - Fresh stored access → use as-is (no refresh).
 * - Active account with expired access → normal refresh path.
 * - Background `local-cli` with expired access → fail closed (unavailable):
 *   `getValidAccessTokenForAccount` can persist a mismatched Claude CLI identity.
 * - Background ordinary OAuth (`source !== "local-cli"`) → safe to refresh;
 *   Anthropic's lock only adopts disk credentials for `local-cli` rows.
 */
export async function getTokenForAccountQuotaProbe(provider: string, accountId: string): Promise<string> {
  const row = getAccountCredentialWithStatus(provider, accountId);
  if (!row) throw new Error("account credential missing");
  // An operator-paused account is excluded from every automatic upstream use, quota reads included.
  // Anthropic instances and DSH (whose grant never refreshes) also skip a needs-reauth row.
  if (row.paused) throw new Error("account is paused; quota probe skipped");
  if (row.needsReauth && (isAnthropicInstanceId(provider) || provider === "dsh-account")) throw new Error("account needs sign-in; quota probe skipped");
  const stored = row.credential;
  if (stored.expires > Date.now() + ACCOUNT_TOKEN_SKEW_MS) return stored.access;
  const activeId = getAccountSet(provider)?.activeAccountId;
  if (activeId !== accountId && stored.source === "local-cli") {
    throw new Error("background local-cli token expired; skip CLI-adopting refresh for quota probe");
  }
  return getValidAccessTokenForAccount(provider, accountId);
}

/**
 * Rows that must not be probed: an unsupported provider reads as unavailable, and a paused
 * account returns its last reading unchanged (its `ts` shows the age) or an unavailable row,
 * without writing the cache. Undefined means "probe normally".
 */
export function accountQuotaProbeSkip(provider: string, accountId: string): AccountQuotaCacheEntry | undefined {
  if (!supportsPerAccountQuota(provider)) return { ts: Date.now(), quota: null, unavailable: true };
  if (getAccountCredentialWithStatus(provider, accountId)?.paused !== true) return undefined;
  const cached = accountQuotaCache.get(accountCacheKey(provider, accountId));
  const current = isAnthropicInstanceId(provider) ? anthropicQuotaEntryIsCurrent(provider, accountId, cached)
    : cached?.isCurrent?.() !== false;
  return cached && current ? cached : { ts: Date.now(), quota: null, unavailable: true };
}

export function explicitQuotaConfig(provider: string, configured?: OcxProviderConfig): OcxProviderConfig | undefined {
  if (configured) return configured;
  const entry = getProviderRegistryEntry(provider);
  return entry ? { adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "oauth" } : undefined;
}

export function explicitQuotaIdentity(provider: string, accountId: string, configured?: OcxProviderConfig): string | undefined {
  const credential = getAccountCredential(provider, accountId);
  const target = explicitQuotaConfig(provider, configured);
  if (!credential || !target) return undefined;
  return quotaCredentialIdentity(provider, accountId, credential, target);
}

export function quotaCredentialIdentity(provider: string, accountId: string, credential: NonNullable<ReturnType<typeof getAccountCredential>>, target: OcxProviderConfig): string {
  return createHash("sha256").update(JSON.stringify([
    provider, accountId, credential.access, credential.refresh, credential.expires,
    credential.accountId, credential.projectId, credential.source,
    target.adapter, target.baseUrl, target.authMode, target.disabled === true,
    // Only credentials that carry their own endpoint (Devin tenants) extend the identity, so
    // every other provider's existing cache keys stay valid.
    ...(provider === "devin" && credential.apiBaseUrl ? [credential.apiBaseUrl] : []),
    ...(provider === "workbuddy-ai" ? [credential.workbuddy] : []),
  ])).digest("hex");
}

export function explicitQuotaDestination(provider: string, config: OcxProviderConfig): boolean {
  if (config.disabled === true || config.authMode !== "oauth") return false;
  if (provider === "kimi") return isCanonicalKimiCodeBaseUrl(config.baseUrl);
  if (provider === "command-code") return isCanonicalCommandCodeBaseUrl(config.baseUrl);
  // These readers use fixed canonical billing origins, never config.baseUrl. Devin reads
  // the credential's own allowlisted api-server host instead (fetchDevinQuota revalidates it).
  return provider === "xai" || provider === "cursor" || provider === "devin" || provider === "workbuddy-ai" || provider === "dsh-account";
}
