/** Model-scoped passive quota evidence. Reimplemented from documented behavior, not ported code. */
import { credentialGeneration, getAccountCredential } from "./store";
import { fallbackCodexAccountLogLabel } from "../codex/account-label";
import { recordPoolSeatRelease } from "../lib/pool-seat-release";
import { getCachedProviderAccountQuota, hydrateAccountQuotaCache } from "../providers/quota/account-cache";
import type { ProviderQuota, ProviderQuotaWindow } from "../providers/quota-types";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { familyWeeklyEquivalentPercent } from "../providers/quota/anthropic-usage-windows";

export const ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS = 30 * 60_000;
import { anthropicModelFamily } from "./anthropic-model-family";
export { anthropicModelFamily, type AnthropicModelFamily } from "./anthropic-model-family";

export function anthropicAccountPercents(quota: ProviderQuota | null): number[] {
  return [
    quota?.fiveHourPercent,
    quota?.weeklyPercent,
    ...(quota?.customWindows ?? [])
      .filter(window => window.scope !== "model")
      .map(window => window.percent),
  ].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

export function anthropicModelPercents(quota: ProviderQuota | null, model?: string): number[] {
  const family = anthropicModelFamily(model);
  return [quota?.fiveHourPercent, quota?.weeklyPercent, ...(!model ? [quota?.monthlyPercent] : []),
    ...(quota?.customWindows ?? []).filter(window => !model || window.scope !== "model" || (family && window.label === family)).map(window => window.percent)]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}
/** The provider id a seat carries in logs and in the pool-seat release record (`anthropic-p4d9928`). */
export function formatPoolSeatProviderId(providerName: string, accountId: string): string {
  return `${providerName}-${fallbackCodexAccountLogLabel(accountId)}`;
}
interface FamilyObservation { generation: string; seenAt: number; resetAt?: number; busy: boolean; persistent?: true; }
const keyFor = (id: string, family: string) => `${id}\0${family}`;
function createAnthropicModelQuota(instance: AnthropicInstanceId) {
  let spentFamilies: Map<string, FamilyObservation> | undefined;
  let exhaustedWindows: Map<string, string> | undefined;
  let familyClearedAt: Map<string, { generation: string; clearedAt: number }> | undefined;
  let familyGenerations: Map<string, number> | undefined;
  let nextFamilyGeneration = 1;
  let emptyGeneration = 0;
  function bump(id: string): void { (familyGenerations ??= new Map()).set(id, nextFamilyGeneration++); }
  function anthropicFamilyQuotaGeneration(id: string): number { return familyGenerations?.get(id) ?? emptyGeneration; }
  /** Reserving an asynchronous probe is a write; ordinary generation reads stay allocation-free. */
  function captureAnthropicFamilyQuotaGeneration(id: string): number {
    if (!familyGenerations?.has(id)) bump(id);
    return anthropicFamilyQuotaGeneration(id);
  }
  function anthropicModelExhausted(accountId: string, model?: string): boolean {
    return anthropicModelPercents(getCachedProviderAccountQuota(instance, accountId), model).some(percent => percent >= 100);
  }

  function anthropicAccountQuotaExhausted(accountId: string): boolean {
    return anthropicAccountPercents(getCachedProviderAccountQuota(instance, accountId)).some(percent => percent >= 100);
  }
  function ownedObservation(id: string, family: string): FamilyObservation | undefined {
    hydrateAccountQuotaCache();
    const key = keyFor(id, family);
    const entry = spentFamilies?.get(key);
    if (!entry) return undefined;
    const credential = getAccountCredential(instance, id);
    if (!credential || credentialGeneration(credential) !== entry.generation) { spentFamilies!.delete(key); bump(id); return undefined; }
    return entry;
  }
  function ownedClearedAt(id: string, family: string, gen?: string): number | undefined {
    const key = keyFor(id, family);
    const entry = familyClearedAt?.get(key);
    if (!entry) return undefined;
    const currentGen = gen ?? (() => {
      const credential = getAccountCredential(instance, id);
      return credential ? credentialGeneration(credential) : undefined;
    })();
    if (!currentGen || currentGen !== entry.generation) { familyClearedAt!.delete(key); return undefined; }
    return entry.clearedAt;
  }
  function isAnthropicFamilyObservationNewer(id: string, family: string, observedAt: number): boolean {
    hydrateAccountQuotaCache();
    const clearedAt = ownedClearedAt(id, family);
    if (clearedAt !== undefined && observedAt <= clearedAt) return false;
    const entry = ownedObservation(id, family);
    if (entry && observedAt <= entry.seenAt) return false;
    return true;
  }
  function observeAnthropicFamilyQuota(id: string, windows: ProviderQuotaWindow[], now: number, authoritative = false, silent = false): void {
    const credential = getAccountCredential(instance, id);
    if (!credential) return;
    const gen = credentialGeneration(credential);
    if (!authoritative && !windows.some(window => window.scope === "model")) return;
    bump(id);
    const observations = spentFamilies ??= new Map();
    // Read before an authoritative reading replaces the account's rows, so a still-spent window is not announced again.
    const alreadySpent = new Set(
      [...observations.entries()]
        .filter(([key, entry]) => key.startsWith(`${id}\0`) && entry.generation === gen)
        .map(([key]) => key),
    );
    if (authoritative) for (const key of observations.keys()) if (key.startsWith(`${id}\0`)) observations.delete(key);
    if (exhaustedWindows && authoritative) {
      const prefix = `${id}\0`;
      for (const key of exhaustedWindows.keys()) {
        if (key.startsWith(prefix)) {
          const label = key.slice(prefix.length);
          if (!windows.some(w => w.scope === "model" && w.label === label && ((w.percent !== undefined && w.percent >= 100) || w.rejected))) {
            exhaustedWindows.delete(key);
          }
        }
      }
    }
    let recordedRelease = false;
    for (const window of windows) {
      if (window.scope !== "model") continue;
      const key = keyFor(id, window.label);
      if (silent && observations.has(key)) continue;
      const persistentWindow = window.observedAt !== undefined && window.passiveObservedAt === undefined;
      if (!authoritative && persistentWindow) {
        const clearedAt = ownedClearedAt(id, window.label, gen);
        if (clearedAt !== undefined && now <= clearedAt) continue;
      }
      const reached100 = window.percent !== undefined && Number.isFinite(window.percent) && window.percent >= 100;
      if (!window.rejected && !reached100) {
        observations.delete(key);
        exhaustedWindows?.delete(key);
        continue;
      }
      const wasExhausted = exhaustedWindows?.get(key) === gen;
      if (!silent) {
        if (window.rejected && !alreadySpent.has(key)) {
          console.warn(`[${instance}-pool] ${window.label} usage limit on ${fallbackCodexAccountLogLabel(id)};`
            + ` requests for ${window.label} models go to another account until it resets`);
          // The hold moves conversations off this seat exactly as a 429 does, so a later move names it as its cause.
          if (!wasExhausted && !recordedRelease) {
            recordPoolSeatRelease(formatPoolSeatProviderId(instance, id), now);
            recordedRelease = true;
          }
        } else if (!alreadySpent.has(key) && !wasExhausted && !recordedRelease) {
          recordPoolSeatRelease(formatPoolSeatProviderId(instance, id), now);
          recordedRelease = true;
        }
      }
      (exhaustedWindows ??= new Map()).set(key, gen);
      if (window.rejected) {
        familyClearedAt?.delete(key);
        const persistent = persistentWindow && window.resetAt !== undefined;
        observations.set(key, { generation: gen, seenAt: now, resetAt: window.resetAt, busy: false, ...(persistent ? { persistent: true as const } : {}) });
      } else observations.delete(key);
    }
  }
  function anthropicFamilyRejected(id: string, model?: string, now = Date.now()): boolean {
    hydrateAccountQuotaCache();
    const family = anthropicModelFamily(model);
    const entry = family && ownedObservation(id, family);
    if (!entry) return false;
    if (entry.resetAt !== undefined && entry.resetAt <= now) return entry.busy;
    return entry.busy || entry.persistent === true || now - entry.seenAt < ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS;
  }
  /** Only stale passive family exclusions require a request-driven single-flight physical send. */
  function claimAnthropicFamilyRevalidation(id: string, model?: string, now = Date.now()): (() => void) | null {
    hydrateAccountQuotaCache();
    const family = anthropicModelFamily(model);
    const entry = family && ownedObservation(id, family);
    if (!entry) return () => {};
    if (anthropicFamilyRejected(id, model, now)) return null;
    entry.busy = true;
    return () => { if (spentFamilies?.get(keyFor(id, family!)) === entry) entry.busy = false; };
  }
  /** An owned successful send proves admission for its requested family even without headers. */
  function clearAnthropicRequestedFamilyQuota(id: string, model?: string, now = Date.now(), hadCachedExhausted = false): void {
    const family = anthropicModelFamily(model);
    if (!family) return;
    const key = keyFor(id, family);
    const credential = getAccountCredential(instance, id);
    if (credential) {
      (familyClearedAt ??= new Map()).set(key, { generation: credentialGeneration(credential), clearedAt: now });
    }
    const removedSpent = spentFamilies?.delete(key) ?? false;
    const removedExhausted = exhaustedWindows?.delete(key) ?? false;
    if (removedSpent || removedExhausted || hadCachedExhausted) bump(id);
  }
  /** Passive revalidation on read-only paths clears only non-persistent passive holds without fencing relays. */
  function clearAnthropicPassiveFamilyQuota(id: string, model?: string): void {
    const family = anthropicModelFamily(model);
    if (!family) return;
    const entry = ownedObservation(id, family);
    if (!entry || entry.persistent) return;
    if (spentFamilies?.delete(keyFor(id, family))) bump(id);
  }
  function clearAnthropicFamilyQuota(): void {
    // A prior zero-generation claim must stay stale even after an identical account is re-added.
    emptyGeneration = nextFamilyGeneration++;
    spentFamilies = undefined;
    exhaustedWindows = undefined;
    familyClearedAt = undefined;
    familyGenerations = undefined;
  }
  function reconcileAnthropicFamilyQuota(context: GenerationContext): number {
    let removed = 0;
    const retired = new Set<string>();
    for (const [key] of spentFamilies ?? []) {
      const id = key.slice(0, key.indexOf("\0"));
      if (context.oauthAccountKeys.has(`${instance}\0${id}`)) continue;
      spentFamilies!.delete(key); retired.add(id); removed++;
    }
    for (const [key] of exhaustedWindows ?? []) {
      const id = key.slice(0, key.indexOf("\0"));
      if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) exhaustedWindows!.delete(key);
    }
    for (const [key] of familyClearedAt ?? []) {
      const id = key.slice(0, key.indexOf("\0"));
      if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) familyClearedAt!.delete(key);
    }
    for (const id of familyGenerations?.keys() ?? []) {
      if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) retired.add(id);
    }
    for (const id of retired) bump(id);
    return removed;
  }
  function anthropicFamilyRetryAt(id: string, model?: string, now = Date.now()): number | undefined {
    const family = anthropicModelFamily(model);
    const entry = family && ownedObservation(id, family);
    if (!entry || !anthropicFamilyRejected(id, model, now)) return undefined;
    return entry.busy ? now + 1000
      : entry.persistent ? entry.resetAt
      : Math.min(entry.resetAt ?? Infinity, entry.seenAt + ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS);
  }
  /**
   * The requested family's exclusion as a usage-limit fact: whether a revalidation send is in flight
   * (its answer may reopen the family within the second) and the upstream window reset, when known.
   * The admission deadline `anthropicFamilyRetryAt` is not that reset: passive evidence also expires
   * after thirty minutes.
   */
  function anthropicFamilyHoldState(id: string, model?: string): { revalidating: boolean; resetAt?: number } | undefined {
    const family = anthropicModelFamily(model);
    const entry = family && ownedObservation(id, family);
    return entry ? { revalidating: entry.busy, ...(entry.resetAt !== undefined ? { resetAt: entry.resetAt } : {}) } : undefined;
  }
  return Object.freeze({ instance, anthropicModelExhausted, anthropicAccountQuotaExhausted, anthropicFamilyQuotaGeneration,
    captureAnthropicFamilyQuotaGeneration, isAnthropicFamilyObservationNewer,
    observeAnthropicFamilyQuota, anthropicFamilyRejected, claimAnthropicFamilyRevalidation,
    clearAnthropicRequestedFamilyQuota, clearAnthropicPassiveFamilyQuota, clearAnthropicFamilyQuota, anthropicFamilyRetryAt, anthropicFamilyHoldState,
    reconcileAnthropicFamilyQuota });
}

export type AnthropicModelQuota = ReturnType<typeof createAnthropicModelQuota>;
const instances = new Map<AnthropicInstanceId, AnthropicModelQuota>();
export function anthropicModelQuotaFor(instance: AnthropicInstanceId): AnthropicModelQuota {
  let facade = instances.get(instance);
  if (!facade) { facade = createAnthropicModelQuota(instance); instances.set(instance, facade); }
  return facade;
}
export function reconcileAllAnthropicFamilyQuota(context: GenerationContext): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.reconcileAnthropicFamilyQuota(context);
  return removed;
}
export function clearAllAnthropicFamilyQuota(): void {
  for (const facade of instances.values()) facade.clearAnthropicFamilyQuota();
}
export function anthropicModelExhausted(accountId: string, model?: string): boolean {
  return anthropicModelQuotaFor("anthropic").anthropicModelExhausted(accountId, model);
}

export function anthropicAccountQuotaExhausted(accountId: string): boolean {
  return anthropicModelQuotaFor("anthropic").anthropicAccountQuotaExhausted(accountId);
}
export function anthropicFamilyQuotaGeneration(id: string): number {
  return anthropicModelQuotaFor("anthropic").anthropicFamilyQuotaGeneration(id);
}
export function observeAnthropicFamilyQuota(id: string, windows: ProviderQuotaWindow[], now: number, authoritative = false, silent = false): void {
  anthropicModelQuotaFor("anthropic").observeAnthropicFamilyQuota(id, windows, now, authoritative, silent);
}
export function anthropicFamilyRejected(id: string, model?: string, now = Date.now()): boolean {
  return anthropicModelQuotaFor("anthropic").anthropicFamilyRejected(id, model, now);
}
export function claimAnthropicFamilyRevalidation(id: string, model?: string, now = Date.now()): (() => void) | null {
  return anthropicModelQuotaFor("anthropic").claimAnthropicFamilyRevalidation(id, model, now);
}
export function clearAnthropicRequestedFamilyQuota(id: string, model?: string, now?: number, hadCachedExhausted = false): void {
  anthropicModelQuotaFor("anthropic").clearAnthropicRequestedFamilyQuota(id, model, now, hadCachedExhausted);
}
export function clearAnthropicFamilyQuota(): void { anthropicModelQuotaFor("anthropic").clearAnthropicFamilyQuota(); }
export function anthropicFamilyRetryAt(id: string, model?: string, now = Date.now()): number | undefined {
  return anthropicModelQuotaFor("anthropic").anthropicFamilyRetryAt(id, model, now);
}

export function anthropicModelWeeklyPercent(quota: ProviderQuota | null, model?: string): number | undefined {
  const family = anthropicModelFamily(model);
  return family ? quota?.customWindows?.find(window => window.scope === "model" && window.label === family)?.percent : undefined;
}

/**
 * The requested family's usage for comparing accounts, restated on the shared weekly scale when
 * upstream reported its allowance. Thresholds keep `anthropicModelWeeklyPercent`: a fresh Fable
 * seat reads 50 here, which ranks correctly but is not usage an operator's threshold means.
 */
export function anthropicModelRankPercent(quota: ProviderQuota | null, model?: string): number | undefined {
  const family = anthropicModelFamily(model);
  const window = family ? quota?.customWindows?.find(window => window.scope === "model" && window.label === family) : undefined;
  return window ? familyWeeklyEquivalentPercent(window) : undefined;
}
