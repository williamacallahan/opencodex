/**
 * Pooled OAuth account selection, session affinity pinning, cooldowns, and monthly 402 parks
 * for the Meta Muse Code pass-through (`/muse`).
 */
import { createHash, randomInt } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { oauthAccountLogLabel } from "../codex/account-label";
import { atomicWriteFile, getConfigDir } from "../config";
import { atomicWriteFileAsync, windowsHardeningApplies } from "../config/atomic-write";
import { withConfigDirHardeningSettled } from "../config/paths";
import { MUSE_PROVIDER_ID } from "../lib/native-harness";
import { registerOptionalAsyncFlushHook } from "../lib/optional-shutdown-hooks";
import { hasHeadroomEvidence, rankAccountsByHeadroom } from "../oauth/account-quota-rank";
import { accountNeedsReauthForStatus, getAccountSet } from "../oauth/store";
import type { ProviderAccount } from "../oauth/types";
import {
  getKeyCooldownUntil,
  getLastKeyCooldownClearAt,
  isKeyInCooldown,
  registerKeyCooldownClearListener,
  resetKeyCooldownsForTests,
  setKeyCooldown,
} from "../providers/api-key-cooldowns";
import type { OcxProviderConfig } from "../types";

const MAX_AFFINITY_ENTRIES = 2048;
const AFFINITY_TTL_MS = 6 * 60 * 60_000;
const MIN_429_COOLDOWN_MS = 5_000;
const DEFAULT_429_COOLDOWN_MS = 60_000;
const MAX_429_COOLDOWN_MS = 3_600_000;
const AUTH_FAILURE_COOLDOWN_MS = 15 * 60_000;
const MAX_COOLDOWN_FILE_BYTES = 256 * 1024;
const COOLDOWN_FILENAME = "muse-account-cooldowns.json";
const MAX_402_INSPECT_BYTES = 64 * 1024;
const AFFINITY_HEADERS = [
  "x-affinity",
  "x-tbh-root-session-id",
  "x-tbh-session-id",
  "x-meta-ai-gateway-session-id",
] as const;

export interface MusePooledAccount {
  readonly id: string;
  readonly apiKey: string;
  readonly label?: string;
}

export type MuseAccountChoice =
  | { kind: "account"; account: MusePooledAccount; accountLogLabel: string }
  | { kind: "provider-disabled" }
  | { kind: "pool-empty" }
  | { kind: "pool-unavailable" }
  | { kind: "pool-exhausted"; retryAfterSeconds: number };

const affinityMap = new Map<string, { accountId: string; expiresAt: number }>();
const authCooldownDigests = new Map<string, string>();
let rotationCursor = randomInt(1_000_000);
let hydratedConfigDir: string | null = null;
const persistedParks = new Map<string, number>();
let persistQueue: Promise<void> = Promise.resolve();
let persistEpoch = 0;
let resettingState = false;

function credentialDigest(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

function affinitySlotKey(affinityHeader: string): string {
  return createHash("sha256")
    .update(getConfigDir())
    .update("\0")
    .update(affinityHeader.trim())
    .digest("hex");
}

/** Extract the best caller-supplied session continuity marker without trusting arbitrary length. */
export function extractMuseAffinityHeader(headers: Headers): string | null {
  for (const name of AFFINITY_HEADERS) {
    const raw = headers.get(name)?.trim();
    if (raw && raw.length <= 256) return `${name}:${raw}`;
  }
  return null;
}

function hydratePersistedCooldowns(now: number): void {
  const configDir = getConfigDir();
  if (hydratedConfigDir === configDir) return;
  hydratedConfigDir = configDir;
  persistedParks.clear();
  try {
    const filePath = join(configDir, COOLDOWN_FILENAME);
    if (!existsSync(filePath)) return;
    const stat = statSync(filePath);
    if (stat.size > MAX_COOLDOWN_FILE_BYTES) return;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown; savedAt?: unknown; parks?: unknown };
    if (!parsed || parsed.version !== 1 || !parsed.parks || typeof parsed.parks !== "object" || Array.isArray(parsed.parks)) {
      return;
    }
    const lastClearedAt = getLastKeyCooldownClearAt(MUSE_PROVIDER_ID);
    const savedAt = typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt) ? parsed.savedAt : stat.mtimeMs;
    if (lastClearedAt > 0 && savedAt <= lastClearedAt) {
      persistEpoch += 1;
      void schedulePersistParks(now);
      return;
    }
    for (const [accountId, until] of Object.entries(parsed.parks)) {
      if (typeof until === "number" && Number.isFinite(until) && until > now) {
        persistedParks.set(accountId, until);
        setKeyCooldown(MUSE_PROVIDER_ID, accountId, until);
      }
    }
  } catch {
    // Missing or unreadable persistence leaves in-memory cooldowns clean.
  }
}

function schedulePersistParks(now: number): Promise<void> {
  const configDir = getConfigDir();
  const epoch = persistEpoch;
  for (const [accountId, until] of persistedParks) {
    if (until <= now) persistedParks.delete(accountId);
  }
  const snapshot: Record<string, number> = Object.fromEntries(persistedParks);
  const payload = JSON.stringify({ version: 1, savedAt: now, parks: snapshot });
  persistQueue = persistQueue.then(async () => {
    const file = join(configDir, COOLDOWN_FILENAME);
    const shouldWrite = () => persistEpoch === epoch && hydratedConfigDir === configDir;
    await withConfigDirHardeningSettled(configDir, () => {
      if (windowsHardeningApplies() && shouldWrite()) atomicWriteFile(file, payload);
    });
    if (!windowsHardeningApplies() && shouldWrite()) {
      await atomicWriteFileAsync(file, payload, undefined, undefined, { ownershipRoot: configDir, shouldCommit: shouldWrite });
    }
  }).catch(() => {});
  return persistQueue;
}

registerKeyCooldownClearListener((providerName, keyId) => {
  if (resettingState) return;
  if (providerName !== undefined && providerName !== MUSE_PROVIDER_ID) return;
  const now = Date.now();
  const configDir = getConfigDir();
  const hasPersistedFile = existsSync(join(configDir, COOLDOWN_FILENAME));
  if (keyId !== undefined) {
    if (hydratedConfigDir !== configDir && hasPersistedFile) hydratePersistedCooldowns(now);
    authCooldownDigests.delete(keyId);
    if (!persistedParks.delete(keyId)) return;
  } else {
    persistedParks.clear();
    authCooldownDigests.clear();
  }
  persistEpoch += 1;
  if (hydratedConfigDir === configDir || hasPersistedFile) {
    hydratedConfigDir = configDir;
    void schedulePersistParks(now);
  }
});

/** Flush queued disk writes before server shutdown or in tests. */
export function flushMuseAccountCooldownWrites(): Promise<void> {
  return persistQueue;
}

registerOptionalAsyncFlushHook("muse-passthrough-keys", flushMuseAccountCooldownWrites);

export const flushMuseAccountCooldownWritesForTests = flushMuseAccountCooldownWrites;

function effectiveCooldownUntil(accountId: string, now: number, currentApiKey?: string): number | null {
  hydratePersistedCooldowns(now);
  if (!isKeyInCooldown(MUSE_PROVIDER_ID, accountId, now)) {
    authCooldownDigests.delete(accountId);
    return null;
  }
  const stampedDigest = authCooldownDigests.get(accountId);
  // A fresh OAuth login/import replacing the token immediately retires the prior token's auth refusal cooldown.
  if (stampedDigest && currentApiKey && credentialDigest(currentApiKey) !== stampedDigest) {
    authCooldownDigests.delete(accountId);
    setKeyCooldown(MUSE_PROVIDER_ID, accountId, 0);
    return null;
  }
  return getKeyCooldownUntil(MUSE_PROVIDER_ID, accountId, now);
}

/** Whether a Meta Muse OAuth account is presently held out on a passthrough cooldown. */
export function isMuseAccountInCooldown(accountId: string, now = Date.now(), currentApiKey?: string): boolean {
  return effectiveCooldownUntil(accountId, now, currentApiKey) !== null;
}

function collectEnabledAccounts(now: number): {
  totalConfigured: number;
  enabled: MusePooledAccount[];
  accountsById: Map<string, ProviderAccount>;
  activeAccountId: string | undefined;
} {
  const set = getAccountSet(MUSE_PROVIDER_ID);
  if (!set || set.accounts.length === 0) {
    return { totalConfigured: 0, enabled: [], accountsById: new Map(), activeAccountId: undefined };
  }
  const seenTokens = new Set<string>();
  const enabled: MusePooledAccount[] = [];
  const accountsById = new Map<string, ProviderAccount>();
  for (const account of set.accounts) {
    accountsById.set(account.id, account);
    if (account.paused === true) continue;
    if (accountNeedsReauthForStatus(MUSE_PROVIDER_ID, account, now)) continue;
    const token = account.credential.access?.trim();
    if (!token || seenTokens.has(token)) continue;
    seenTokens.add(token);
    const label = account.alias || account.credential.email;
    enabled.push({
      id: account.id,
      apiKey: token,
      ...(label ? { label } : {}),
    });
  }
  return { totalConfigured: set.accounts.length, enabled, accountsById, activeAccountId: set.activeAccountId };
}

/** Promote or insert an affinity pin in O(1), evicting expired/oldest entries above MAX_AFFINITY_ENTRIES. */
export function rememberMuseAffinity(affinityHeader: string | null, accountId: string, now = Date.now()): void {
  const normalized = affinityHeader?.trim();
  if (!normalized) return;
  const slot = affinitySlotKey(normalized);
  let checked = 0;
  for (const [candidateKey, entry] of affinityMap) {
    if (entry.expiresAt <= now) affinityMap.delete(candidateKey);
    if (++checked >= 4) break;
  }
  affinityMap.delete(slot);
  affinityMap.set(slot, { accountId, expiresAt: now + AFFINITY_TTL_MS });
  while (affinityMap.size > MAX_AFFINITY_ENTRIES) {
    const oldest = affinityMap.keys().next().value;
    if (oldest === undefined) break;
    affinityMap.delete(oldest);
  }
}

export function forgetMuseAffinity(affinityHeader: string | null): void {
  const normalized = affinityHeader?.trim();
  if (!normalized) return;
  affinityMap.delete(affinitySlotKey(normalized));
}

function logLabelFor(accountId: string): string {
  return oauthAccountLogLabel(accountId, MUSE_PROVIDER_ID);
}

/** Select the next healthy Meta Muse OAuth account for a passthrough turn. */
export function chooseMuseAccount(
  provider: OcxProviderConfig | undefined,
  affinityHeader: string | null,
  excludeAccountIds?: ReadonlySet<string>,
  now = Date.now(),
): MuseAccountChoice {
  hydratePersistedCooldowns(now);
  if (provider?.disabled === true) return { kind: "provider-disabled" };

  const { totalConfigured, enabled, accountsById } = collectEnabledAccounts(now);
  if (totalConfigured === 0) return { kind: "pool-empty" };
  if (enabled.length === 0) return { kind: "pool-unavailable" };

  const healthy = enabled.filter(entry =>
    (!excludeAccountIds || !excludeAccountIds.has(entry.id)) && !isMuseAccountInCooldown(entry.id, now, entry.apiKey),
  );
  if (healthy.length === 0) {
    let earliestReset: number | null = null;
    for (const entry of enabled) {
      if (excludeAccountIds?.has(entry.id)) continue;
      const until = effectiveCooldownUntil(entry.id, now, entry.apiKey);
      if (until !== null && (earliestReset === null || until < earliestReset)) earliestReset = until;
    }
    if (earliestReset !== null) {
      const retryAfterSeconds = Math.max(1, Math.ceil((earliestReset - now) / 1000));
      return { kind: "pool-exhausted", retryAfterSeconds };
    }
    return { kind: "pool-unavailable" };
  }

  const normalized = affinityHeader?.trim();
  if (normalized) {
    const slot = affinitySlotKey(normalized);
    const pinned = affinityMap.get(slot);
    if (pinned) {
      if (pinned.expiresAt <= now) {
        affinityMap.delete(slot);
      } else {
        const match = healthy.find(entry => entry.id === pinned.accountId);
        if (match) {
          affinityMap.delete(slot);
          affinityMap.set(slot, { accountId: pinned.accountId, expiresAt: now + AFFINITY_TTL_MS });
          return { kind: "account", account: match, accountLogLabel: logLabelFor(match.id) };
        }
      }
    }
  }

  const healthyIds = healthy.map(entry => entry.id);
  if (hasHeadroomEvidence(MUSE_PROVIDER_ID, healthyIds, null, accountsById)) {
    const ranked = rankAccountsByHeadroom(MUSE_PROVIDER_ID, healthyIds, null, accountsById);
    const topId = ranked[0];
    const picked = topId ? healthy.find(entry => entry.id === topId) : undefined;
    if (picked) {
      return { kind: "account", account: picked, accountLogLabel: logLabelFor(picked.id) };
    }
  }

  const selected = healthy[rotationCursor % healthy.length]!;
  rotationCursor = (rotationCursor + 1) % Number.MAX_SAFE_INTEGER;
  return { kind: "account", account: selected, accountLogLabel: logLabelFor(selected.id) };
}

function parseHeaderDelayMs(headers: Headers, now: number): number | undefined {
  const candidates = [
    headers.get("retry-after"),
    headers.get("x-ratelimit-reset-after"),
    headers.get("ratelimit-reset"),
    headers.get("x-ratelimit-reset-tokens-minute"),
    headers.get("x-ratelimit-reset-req-minute"),
    headers.get("x-ratelimit-reset"),
  ];
  for (const rawHeader of candidates) {
    const raw = rawHeader?.trim();
    if (!raw) continue;
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      const numeric = Number(raw);
      if (!Number.isFinite(numeric)) continue;
      const deltaMs = numeric > 1_000_000_000 ? numeric * 1000 - now : numeric * 1000;
      return Math.min(MAX_429_COOLDOWN_MS, Math.max(MIN_429_COOLDOWN_MS, deltaMs));
    }
    const parsedMs = Date.parse(raw);
    if (Number.isFinite(parsedMs)) {
      const deltaMs = parsedMs - now;
      return Math.min(MAX_429_COOLDOWN_MS, Math.max(MIN_429_COOLDOWN_MS, deltaMs));
    }
  }
  return undefined;
}

export function recordMuse429Cooldown(accountId: string, headers: Headers, now = Date.now()): number {
  const delayMs = parseHeaderDelayMs(headers, now) ?? DEFAULT_429_COOLDOWN_MS;
  const until = now + delayMs;
  authCooldownDigests.delete(accountId);
  setKeyCooldown(MUSE_PROVIDER_ID, accountId, until);
  return until;
}

export function recordMuseAuthFailureCooldown(accountId: string, apiKey?: string, now = Date.now()): number {
  const until = now + AUTH_FAILURE_COOLDOWN_MS;
  if (apiKey) authCooldownDigests.set(accountId, credentialDigest(apiKey));
  else authCooldownDigests.delete(accountId);
  setKeyCooldown(MUSE_PROVIDER_ID, accountId, until);
  return until;
}

export function nextMonthUtcTimestamp(now = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

function hasBudgetExhaustedMarker(obj: Record<string, unknown>): boolean {
  const code = obj.code;
  const type = obj.type;
  return code === "budget_exhausted"
    || code === "subscription_quota_exhausted"
    || code === "quota_exhausted"
    || type === "budget_exhausted"
    || type === "subscription_quota_exhausted";
}

/** Detect an upstream HTTP 402 budget-exhaustion marker for Meta Muse subscription accounts. */
export function isMuseBudgetExhausted402(status: number, bodyBytes: Uint8Array): boolean {
  if (status !== 402 || bodyBytes.byteLength === 0 || bodyBytes.byteLength > MAX_402_INSPECT_BYTES) return false;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bodyBytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    if (hasBudgetExhaustedMarker(rec)) return true;
    for (const nestedKey of ["error", "detail"] as const) {
      const nested = rec[nestedKey];
      if (nested && typeof nested === "object" && !Array.isArray(nested)) {
        if (hasBudgetExhaustedMarker(nested as Record<string, unknown>)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function parkMuseAccountUntilNextMonthUtc(accountId: string, now = Date.now()): number {
  hydratePersistedCooldowns(now);
  const until = nextMonthUtcTimestamp(now);
  authCooldownDigests.delete(accountId);
  setKeyCooldown(MUSE_PROVIDER_ID, accountId, until);
  persistedParks.set(accountId, until);
  void schedulePersistParks(now);
  return until;
}

/** Test seam: reset process-local affinity LRU, rotation cursor, and in-memory cooldowns without clearing disk state. */
export function resetMusePassthroughKeyStateForTests(): void {
  resettingState = true;
  try {
    affinityMap.clear();
    authCooldownDigests.clear();
    persistedParks.clear();
    hydratedConfigDir = null;
    persistEpoch += 1;
    rotationCursor = 0;
    resetKeyCooldownsForTests(MUSE_PROVIDER_ID);
  } finally {
    resettingState = false;
  }
}
