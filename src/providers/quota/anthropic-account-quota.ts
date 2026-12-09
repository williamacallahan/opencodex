import { loadConfig } from "../../config";
import { nativeHarnessOnly } from "../../lib/native-harness";
import type { OcxConfig } from "../../types";
import { credentialGeneration, getAccountCredential, getAccountSet } from "../../oauth/store";
import { captureConfigGeneration, sweepExpiredOnWrite } from "../../lib/state-store-sweeper";
import { configuredAnthropicInstance, type AnthropicInstanceId } from "../anthropic-instance";
import { ACCOUNT_QUOTA_TTL_MS } from "../quota-wire";
import { fetchAnthropicUsageProbeForInstance } from "./vendor-probes-oauth";
import { thrownQuotaFailure } from "./failure-codes";
import type { QuotaFailureCode } from "../quota-types";
import { AnthropicQuotaProbeOwnershipError, anthropicCooldownRecoveryFor, type AnthropicQuotaRecoveryResult } from "./anthropic-cooldown-recovery";
import { pickNewerResetGrant } from "./anthropic-cedar-ember-parse";
import {
  accountCacheKey, accountQuotaCache, accountQuotaInflight, captureProviderAccountQuotaEpoch,
  anthropicQuotaEntryIsCurrent, getTokenForAccountQuotaProbe, hydrateAccountQuotaCache, mayCommitAccountQuotaKey,
  normalizeAnthropicQuota, type AccountQuotaCacheEntry,
} from "./account-cache";

/**
 * Resolve renewal first: a flight always belongs to the credential actually dispatched.
 * `config` is the caller's live object. Currency re-reads that one object, never a fresh file
 * load, so memory/disk drift cannot refuse every probe; commit authority stays with the
 * captured writer generation.
 */
export async function fetchAnthropicAccountQuota(
  instance: AnthropicInstanceId, accountId: string, force: boolean, config: OcxConfig = loadConfig(),
  /** Never join an older account or vendor flight; a reset reread needs post-grant evidence. */
  freshDispatch = false,
): Promise<AccountQuotaCacheEntry> {
  const unavailable = (): AccountQuotaCacheEntry => ({ ts: Date.now(), quota: null, unavailable: true });
  const target = config.providers[instance];
  if (target?.disabled || target && target.authMode !== "oauth" || configuredAnthropicInstance(config, instance) !== instance) return unavailable();
  const targetIdentity = JSON.stringify(target);
  const epoch = captureProviderAccountQuotaEpoch(instance);
  const initialRow = getAccountSet(instance)?.accounts.find(row => row.id === accountId);
  if (!initialRow || initialRow.paused) return unavailable();
  const recovery = anthropicCooldownRecoveryFor(instance);
  const incarnation = recovery.reserveAnthropicAccountIncarnation(accountId);
  const ownerCurrent = () => {
    const row = getAccountSet(instance)?.accounts.find(row => row.id === accountId);
    return epoch === captureProviderAccountQuotaEpoch(instance)
      && configuredAnthropicInstance(config, instance) === instance
      && JSON.stringify(config.providers[instance]) === targetIdentity
      && recovery.anthropicAccountIncarnation(accountId) === incarnation
      && !!row && !row.paused && row.pauseRevision === initialRow.pauseRevision
      && row.loginId === initialRow.loginId && row.addedAt === initialRow.addedAt;
  };
  hydrateAccountQuotaCache();
  const key = accountCacheKey(instance, accountId);
  const candidate = accountQuotaCache.get(key);
  // A row routing cannot see (a revoked flight, or headers recorded under a credential a token
  // refresh has since replaced) is a miss: serving it as fresh left routing blind until the TTL.
  const cached = anthropicQuotaEntryIsCurrent(instance, accountId, candidate) ? candidate : undefined;
  // A setup token (no refresh grant) is inference-only and the usage endpoint refuses it. Its only
  // readings are the ones response headers recorded, so every reader gets those and nothing is sent.
  const headerOnly = initialRow.credential.refresh === "" || nativeHarnessOnly();
  if (cached) {
    const now = Date.now();
    const quota = normalizeAnthropicQuota(cached.quota, now);
    // A window can roll over before the probe TTL. Read its replacement rather than letting
    // a just-expired window drop out of the pool while its cached probe still looks fresh.
    if (headerOnly || !force && quota === cached.quota && now - cached.ts < ACCOUNT_QUOTA_TTL_MS) {
      return { ...cached, quota };
    }
  }
  if (headerOnly) return unavailable();
  let token: string;
  try { token = await getTokenForAccountQuotaProbe(instance, accountId); }
  catch {
    // Missing, signed-out or unrefreshable credential: a reauthentication matter, never a quota fact.
    return { ...unavailable(), quotaFailure: "account_unavailable", quotaFailureIsCurrent: ownerCurrent };
  }
  if (!ownerCurrent()) return unavailable();
  const credential = getAccountCredential(instance, accountId);
  if (!credential || credential.access !== token) return unavailable();
  const generation = credentialGeneration(credential);
  const flightKey = recovery.anthropicCredentialQuotaFlightKey(key, accountId);
  const flightCurrent = () => ownerCurrent()
    && recovery.anthropicCredentialQuotaFlightKey(key, accountId) === flightKey;
  const joinable = freshDispatch ? undefined : accountQuotaInflight.get(flightKey);
  if (joinable) {
    const joined = await joinable;
    return ownerCurrent() && (joined.isCurrent?.() ?? flightCurrent()) ? joined : unavailable();
  }
  const writerGeneration = captureConfigGeneration();
  // One publication path for a result and for a failed dispatch. A null result (HTTP refusal)
  // and a thrown read (network failure) both record the unavailable row over the retained
  // in-flight observations, as the pre-instance A path did, so joined callers and later cached
  // reads agree and windows that expired during the shared probe are normalized away.
  /** Cache the settled probe result for an account and publish its decision evidence only while the flight is still current for its credential and generation. */
  const publish = (result: AnthropicQuotaRecoveryResult | null, failure?: QuotaFailureCode): AccountQuotaCacheEntry => {
    const previous = accountQuotaCache.get(key);
    const retained = anthropicQuotaEntryIsCurrent(instance, accountId, previous) ? previous : undefined;
    const isCurrent = result?.isCurrent ?? flightCurrent;
    const now = Date.now();
    const rawQuota = result?.quota ?? retained?.quota;
    const preservedGrant = result?.quota
      ? pickNewerResetGrant(normalizeAnthropicQuota(retained?.quota, now)?.resetGrant, result.quota.resetGrant)
      : undefined;
    const mergedQuota = rawQuota && preservedGrant && rawQuota.resetGrant !== preservedGrant
      ? { ...rawQuota, resetGrant: preservedGrant }
      : rawQuota;
    const entry: AccountQuotaCacheEntry = {
      ts: now, quota: normalizeAnthropicQuota(mergedQuota, now),
      anthropicCredentialGeneration: generation,
      ...(!result ? { unavailable: true as const } : {}), isCurrent,
      ...(!result && failure ? { quotaFailure: failure, quotaFailureIsCurrent: isCurrent } : {}),
    };
    if (isCurrent() && mayCommitAccountQuotaKey(key, writerGeneration)) { accountQuotaCache.set(key, entry); result?.publishDecisionQuota(); sweepExpiredOnWrite(entry.ts); }
    return entry;
  };
  const probe = (async (): Promise<AccountQuotaCacheEntry> => {
    // The closed reason of the last usage read in this flight: an HTTP status class, an unusable
    // body, or a thrown dispatch. Ownership and cooldown refusals never set it.
    let failure: QuotaFailureCode | undefined;
    try {
      const result = await recovery.probeAnthropicQuotaWithRecovery(accountId, token, fresh => {
        if (!flightCurrent()) throw new AnthropicQuotaProbeOwnershipError("quota flight changed");
        recovery.assertAnthropicQuotaSendAllowed(accountId, token);
        return fetchAnthropicUsageProbeForInstance(instance, token, fresh || freshDispatch).then(
          read => { failure = read.failure; return read.quota; },
          error => { failure = thrownQuotaFailure(error); throw error; },
        );
      }, () => ownerCurrent() && mayCommitAccountQuotaKey(key, writerGeneration));
      if (result && !result.isCurrent()) return unavailable();
      if (!result && !flightCurrent()) return unavailable();
      return publish(result, failure);
    } catch (error) {
      if (error instanceof AnthropicQuotaProbeOwnershipError || !flightCurrent()) return unavailable();
      return publish(null, failure);
    }
  })().finally(() => { if (accountQuotaInflight.get(flightKey) === probe) accountQuotaInflight.delete(flightKey); });
  accountQuotaInflight.set(flightKey, probe);
  return probe;
}
