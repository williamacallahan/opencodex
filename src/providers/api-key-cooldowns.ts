/** Process-local cooldown state shared by selection validation and key failover. */
const KEY_PROBE_LEASE_MS = 10_000;
const keyCooldowns = new Map<string, { cooldownUntil: number; probeInFlightUntil?: number }>();
const clearListeners = new Set<(providerName?: string) => void>();
const clearAtByProvider = new Map<string, number>();
let lastClearAllAt = 0;

function cooldownKey(providerName: string, keyId: string): string {
  return `${providerName}\0${keyId}`;
}

export function registerKeyCooldownClearListener(listener: (providerName?: string) => void): () => void {
  clearListeners.add(listener);
  return () => { clearListeners.delete(listener); };
}

export function getLastKeyCooldownClearAt(providerName: string): number {
  return Math.max(lastClearAllAt, clearAtByProvider.get(providerName) ?? 0);
}

export function setKeyCooldown(providerName: string, keyId: string, cooldownUntil: number): void {
  const key = cooldownKey(providerName, keyId);
  keyCooldowns.set(key, { cooldownUntil: Math.max(keyCooldowns.get(key)?.cooldownUntil ?? 0, cooldownUntil) });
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
