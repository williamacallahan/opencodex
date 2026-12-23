/** Process-local cooldown state shared by selection validation and key failover. */
import type { UsageLimitEvidence } from "../lib/usage-limit";

const KEY_PROBE_LEASE_MS = 10_000;
const keyCooldowns = new Map<string, { cooldownUntil: number; probeInFlightUntil?: number; spent?: UsageLimitEvidence }>();
const clearListeners = new Set<(providerName?: string, keyId?: string) => void>();
const clearAtByProvider = new Map<string, number>();
let lastClearAllAt = 0;

function cooldownKey(providerName: string, keyId: string): string {
  return `${providerName}\0${keyId}`;
}

export function registerKeyCooldownClearListener(listener: (providerName?: string, keyId?: string) => void): () => void {
  clearListeners.add(listener);
  return () => { clearListeners.delete(listener); };
}

export function getLastKeyCooldownClearAt(providerName: string): number {
  return Math.max(lastClearAllAt, clearAtByProvider.get(providerName) ?? 0);
}

export function setKeyCooldown(
  providerName: string, keyId: string, cooldownUntil: number, spent?: UsageLimitEvidence, now = Date.now(),
): void {
  const key = cooldownKey(providerName, keyId);
  const old = keyCooldowns.get(key);
  // A later ordinary refusal inside a running hold does not hand a spent allowance back.
  const mark = spent ?? (old && old.cooldownUntil > now ? old.spent : undefined);
  keyCooldowns.set(key, { cooldownUntil: Math.max(old?.cooldownUntil ?? 0, cooldownUntil), ...(mark ? { spent: mark } : {}) });
}

/** The spent allowance stated by the refusal behind a key's running cooldown; it dies with that cooldown. */
export function getKeySpentAllowance(providerName: string, keyId: string, now = Date.now()): UsageLimitEvidence | undefined {
  const entry = keyCooldowns.get(cooldownKey(providerName, keyId));
  return entry && entry.cooldownUntil > now ? entry.spent : undefined;
}

export function isKeyInCooldown(providerName: string, keyId: string, now = Date.now()): boolean {
  const key = cooldownKey(providerName, keyId);
  const entry = keyCooldowns.get(key);
  if (!entry) return false;
  if (entry.cooldownUntil > now) return true;
  if (entry.probeInFlightUntil !== undefined) {
    if (entry.probeInFlightUntil > now) return true;
    keyCooldowns.delete(key);
  }
  return false;
}

/** Claim a single-flight probe lease when selecting an API key whose cooldown just elapsed. */
export function claimApiKeyProbeIfExpired(providerName: string, keyId: string, now = Date.now()): boolean {
  const key = cooldownKey(providerName, keyId);
  const entry = keyCooldowns.get(key);
  if (!entry || entry.cooldownUntil > now) return false;
  if (entry.probeInFlightUntil !== undefined && entry.probeInFlightUntil > now) return false;
  entry.probeInFlightUntil = now + KEY_PROBE_LEASE_MS;
  return true;
}

/** Release a single-flight probe lease once the key succeeds or completes recovery. */
export function clearApiKeyProbeLease(providerName: string, keyId: string, now = Date.now()): void {
  const key = cooldownKey(providerName, keyId);
  const entry = keyCooldowns.get(key);
  if (entry && entry.cooldownUntil <= now) keyCooldowns.delete(key);
}

export function getKeyCooldownUntil(providerName: string, keyId: string, now = Date.now()): number | null {
  const entry = keyCooldowns.get(cooldownKey(providerName, keyId));
  if (!entry) return null;
  if (entry.cooldownUntil > now) return entry.cooldownUntil;
  if (entry.probeInFlightUntil !== undefined && entry.probeInFlightUntil > now) return entry.probeInFlightUntil;
  return null;
}

export function sweepExpiredApiKeyCooldowns(now = Date.now()): number {
  let removed = 0;
  for (const [key, cooldown] of keyCooldowns) {
    if (cooldown.cooldownUntil > now || (cooldown.probeInFlightUntil ?? 0) > now) continue;
    keyCooldowns.delete(key);
    removed += 1;
  }
  return removed;
}

export function clearKeyCooldown(providerName: string, keyId: string): void {
  const key = cooldownKey(providerName, keyId);
  keyCooldowns.delete(key);
  for (const listener of clearListeners) listener(providerName, keyId);
  // Listeners may hydrate from disk before deleting; clear memory again so keyId never lingers.
  keyCooldowns.delete(key);
}

/** Manual key management clears this provider's cooldowns. */
export function clearKeyCooldowns(providerName?: string, now = Date.now()): void {
  if (!providerName) {
    lastClearAllAt = Math.max(lastClearAllAt, now);
    keyCooldowns.clear();
  } else {
    clearAtByProvider.set(providerName, Math.max(clearAtByProvider.get(providerName) ?? 0, now));
    const prefix = `${providerName}\0`;
    for (const key of keyCooldowns.keys()) {
      if (key.startsWith(prefix)) keyCooldowns.delete(key);
    }
  }
  for (const listener of clearListeners) listener(providerName);
}

/** Test seam: reset process-local cooldown memory without invoking persistent-clear listeners. */
export function resetKeyCooldownsForTests(providerName?: string): void {
  if (!providerName) {
    lastClearAllAt = 0;
    clearAtByProvider.clear();
    keyCooldowns.clear();
    return;
  }
  clearAtByProvider.delete(providerName);
  const prefix = `${providerName}\0`;
  for (const key of keyCooldowns.keys()) {
    if (key.startsWith(prefix)) keyCooldowns.delete(key);
  }
}

export const MAX_QUOTA_COOLDOWN_MS = 32 * 24 * 60 * 60_000;

export function startOfNextUtcDayMs(now = Date.now()): number {
  const current = new Date(now);
  return Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate() + 1, 0, 0, 0, 0);
}

export function morphUltraDailyAllowanceResetAt(
  headers: Headers | null | undefined,
  now = Date.now(),
): number | undefined {
  const value = headers?.get("x-morph-ultra-daily-allowance");
  if (typeof value !== "string" || !value.toLowerCase().includes("exceeded")) return undefined;
  const nextMidnight = startOfNextUtcDayMs(now);
  return nextMidnight > now ? Math.min(nextMidnight, now + MAX_QUOTA_COOLDOWN_MS) : undefined;
}

export function parseSyntheticQuotasHeader(
  headerValue: string | null | undefined,
  now = Date.now(),
): { percentRemaining: number; resetAt?: number } | undefined {
  if (typeof headerValue !== "string" || !headerValue.trim() || headerValue.length > 16_384) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerValue);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const weekly = (parsed as { planWeeklyLimit?: unknown }).planWeeklyLimit;
  if (!weekly || typeof weekly !== "object" || Array.isArray(weekly)) return undefined;
  const percentRemaining = (weekly as { percentRemaining?: unknown }).percentRemaining;
  if (typeof percentRemaining !== "number" || !Number.isFinite(percentRemaining)) return undefined;
  const nextRegenRaw = (weekly as { nextRegenAt?: unknown }).nextRegenAt;
  let resetAt: number | undefined;
  if (typeof nextRegenRaw === "string" && nextRegenRaw.trim()) {
    const parsedTs = Date.parse(nextRegenRaw.trim());
    if (Number.isFinite(parsedTs) && parsedTs > now) {
      resetAt = Math.min(parsedTs, now + MAX_QUOTA_COOLDOWN_MS);
    }
  }
  return {
    percentRemaining,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

export function responseHeaderQuotaResetAt(
  headers: Headers | null | undefined,
  now = Date.now(),
): number | undefined {
  const morphReset = morphUltraDailyAllowanceResetAt(headers, now);
  if (morphReset !== undefined) return morphReset;
  const synthetic = parseSyntheticQuotasHeader(headers?.get("x-synthetic-quotas"), now);
  if (synthetic && synthetic.percentRemaining <= 0 && synthetic.resetAt !== undefined) {
    return synthetic.resetAt;
  }
  return undefined;
}

/**
 * Cool the active key immediately when response headers (including HTTP 200 Morph Ultra list-rate
 * transitions or exhausted Synthetic headers) signal an exhausted renewable quota window.
 */
export function observeProviderResponseQuotaHeaders(
  providerName: string,
  provider: {
    apiKey?: string;
    apiKeyPool?: ReadonlyArray<{ id: string; key: string; disabled?: boolean }>;
    _apiKeyAttempt?: { entryId?: string };
  } | undefined,
  response: Pick<Response, "headers">,
  now = Date.now(),
): number | undefined {
  const resetAt = responseHeaderQuotaResetAt(response.headers, now);
  if (resetAt === undefined || !provider) return undefined;
  const entryId = provider._apiKeyAttempt?.entryId
    ?? (provider.apiKeyPool ?? []).find(entry => !entry.disabled && entry.key === provider.apiKey)?.id;
  if (!entryId) return resetAt;
  setKeyCooldown(providerName, entryId, resetAt);
  return resetAt;
}
