import { bindRawCodexDecisionResets, publishCodexDecisionQuota } from "../providers/quota-decision-publication";
import { clearDecisionAccountQuotas, decisionQuotaSinkActive } from "../lib/decision-quota-sink";
import { forgetMainAccountUsage, observeMainAccountUsage, type FreshWindow } from "./main-account-external-usage";
import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir } from "../config";
import { atomicWriteFileAsync, windowsHardeningApplies } from "../config/atomic-write";
import { withConfigDirHardeningSettled } from "../config/paths";
import { registerInferenceHold } from "../lib/inference-hold";
import { boundedAcknowledge, boundedSettle, registerOptionalAsyncFlushHook } from "../lib/optional-shutdown-hooks";
import { redactSecretString } from "../lib/redact";
import { recordStorageFailure } from "../lib/runtime-telemetry-store";
import { captureConfigGeneration, type GenerationContext } from "../lib/state-store-sweeper";
import { stampCodexQuotaUsageObservation } from "./quota-observation-freshness";
import { observeCodexLowQuota } from "./low-quota-observer";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { getObservedMainQuotaIdentityKey, mainDecisionQuotaWriterGeneration, isMainQuotaWriterLive, type MainQuotaWriter } from "./main-account-cache";

import { CodexQuotaHistory, QUOTA_HISTORY_LIMITS, type QuotaHistoryWindow } from "./quota-history";
import { quotaStorePath, readQuotaStore, type QuotaRow, type QuotaStoreChanges, type QuotaStoreContents } from "./quota-store";
import { closeQuotaStoreWorkerHandle, quotaStoreRequestInFlight, runQuotaStoreRequest } from "./quota-store-client";
import { isPoolQuotaWriterLive, poolQuotaHistoryIdentity, poolQuotaHistoryIdentityOf } from "./account-store";
import type { CodexAccountCredentialRecord } from "../types";
import { detectWeeklyWindowConflicts, type WeeklyWindowConflict } from "./quota-window-conflict";
import { CODEX_EXHAUSTED_USAGE_PERCENT, MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT, hasSpendableCodexCredits, resetAtToMs } from "./quota-types";
import type { PoolQuotaWriter, StoredAccountQuota, WhamUsageResponse } from "./quota-types";
import {
  HIGH_WATER_INTERVAL_MS, LegacyQuotaCacheInvalidError, QUOTA_CACHE_FILENAME, QuotaOwnershipAmbiguousError, decideOwnership, markerNamesSqlite, readHighWater,
  readOwnerMarker, readQuotaCacheBounded, scheduleHighWater, settleHighWater, snapshotFromStore, supersedeHighWater, writeDurableFile, writeHighWater, writeOwnerMarker,
  type MainPolicyQuota, type QuotaDiskFile, type QuotaHandoffAction, type QuotaHandoffResult, type QuotaOwnership,
} from "./quota-handoff";
import {
  codexQuotaWindowForPlan, filterMainPolicyMonthlyQuota, finitePercent, hasKnownQuotaValue, isExplicitMonthlyWindowMinutes,
  isExplicitShortWindowMinutes, isInvalidPolicyUsagePercent, normalizeResetAt, normalizeUsagePercent, parseUsageQuota,
  snapshotHasCredits, snapshotHasCustom, snapshotHasMonthly, snapshotHasShort, snapshotHasUsage, snapshotHasWeekly, windowMinutes_, type MainPolicyQuotaObservation,
} from "./quota-wham-parse";

export type { StoredAccountQuota, WhamUsageResponse } from "./quota-types";
export { CODEX_EXHAUSTED_USAGE_PERCENT } from "./quota-types";
export {
  codexQuotaWindowForPlan, isValidWhamHistoryObservation, normalizeUsagePercent, parseMainPolicyUsageQuota,
  parseUsageQuota, poolWhamPolicyObservation, withWhamShortWindowAbsence,
} from "./quota-wham-parse";
export type { QuotaHandoffAction, QuotaHandoffResult } from "./quota-handoff";

/** Keep last-known bars across restarts; WHAM still refreshes on TTL in live/prime paths. */
const QUOTA_DISK_MAX_AGE_MS = 6 * 60 * 60_000;
const QUOTA_PERSIST_DEBOUNCE_MS = 2_000;
const QUOTA_FLUSH_BOUND_MS = 500;
/** The store commit crosses to a worker thread, so its shutdown acknowledgment gets longer than the in-process write did. */
const QUOTA_STORE_SHUTDOWN_BOUND_MS = 2_000;
/** Match the reset ledger's maximum deferral under sustained quota observations. */
const QUOTA_PERSIST_MAX_DEFERRAL_MS = 10_000;

let mainPolicyQuota: MainPolicyQuota | null = null;
let diskHydrated = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
/** The scheduled timer's body, kept so a shutdown flush can run it now instead of losing it. */
let pendingPersistFire: (() => void) | null = null;
let persistStartedAt: number | null = null;
/** The latest admitted snapshot write; settles even when admission times out. */
let persistWrite: Promise<void> = Promise.resolve();
/** The coalesced write waiting for its turn; a slot belongs to one clear generation and never serves another. */
let queuedPersist: { generation: number; run: () => Promise<void> } | undefined;
/** Bumped by a full clear so a fired callback still waiting for ACL admission writes nothing. */
let persistGeneration = 0;
const CODEX_HEADER_PERSIST_TOUCH_INTERVAL_MS = 5 * 60_000;
const CODEX_RESETLESS_SHORT_TOUCH_INTERVAL_MS = 60_000;
const CODEX_HEADER_HISTORY_TOUCH_INTERVAL_MS = 5 * 60_000;
const lastPersistedCodexQuota = new Map<string, { signature: string; updatedAt: number }>();
/** Accounts whose `quota` row (display quota and/or main policy evidence) changed since the last committed flush. */
const dirtyQuotaAccounts = new Set<string>();
let lastPersistedContent: { dir: string; content: string } | null = null;
let coalescedCodexTouchDir: string | null = null;
let coalescedCodexTouchEpoch = 0;

function historyWindowsEqual(a: readonly QuotaHistoryWindow[], b: readonly QuotaHistoryWindow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.family !== right.family
      || left.window !== right.window
      || left.usedPercent !== right.usedPercent
      || left.resetAtMs !== right.resetAtMs
      || left.windowSeconds !== right.windowSeconds
      || left.monthlyIsPrimaryWindow !== right.monthlyIsPrimaryWindow
    ) {
      return false;
    }
  }
  return true;
}

function stableStoredQuotaShape(quota: StoredAccountQuota | undefined): unknown {
  if (!quota) return null;
  const { updatedAt: _updatedAt, shortObservedAt: _shortObservedAt, ...rest } = quota;
  return rest;
}

function codexQuotaPersistSignature(
  next: StoredAccountQuota,
  policy: MainPolicyQuota | null,
): string {
  return JSON.stringify([
    stableStoredQuotaShape(next),
    policy ? [policy.identityKey, stableStoredQuotaShape(policy.quota)] : null,
  ]);
}
/** Test seam: wait for a fired persistence callback's admitted write. */
export function settleQuotaPersistenceForTests(): Promise<void> { return persistWrite.then(() => highWaterCheckpointRun).then(settleHighWater); }

/**
 * Seconds/milliseconds split for a stored reset instant: below it the value is Unix seconds,
 * at or above it milliseconds.
 *
 * Both units reach storage — `normalizeResetAt` does not scale, and the GUI disambiguates by
 * magnitude at read time — so a comparison written against one assumption is off by 1000x
 * against the other. In the seconds-read-as-milliseconds direction every reading looks like it
 * elapsed in 1970, which is a check that passes its own test and does nothing.
 *
 * The split now lives on `./quota-types`, the leaf the dashboard can also import, because the
 * dashboard was the reader that did not have it (#5045). Re-exported here so the existing
 * callers of this module keep their import path.
 */
export { resetAtToMs };

const accountQuota = new Map<string, StoredAccountQuota>();
const quotaHistory = new CodexQuotaHistory();
let lastReconciledGeneration = 0;
let liveAccountIds = new Set<string>();

function mayCommitAccountQuota(accountId: string, writerGeneration: number): boolean {
  return writerGeneration >= lastReconciledGeneration || liveAccountIds.has(accountId);
}

// Valid upstream percentages are normalized to 0..100. Keep "unknown" outside that domain so an
// actually exhausted account is still eligible for threshold rotation.
export const CODEX_UNKNOWN_USAGE_SCORE = 101;
export function isCodexQuotaExhausted(
  quota: Pick<StoredAccountQuota, "weeklyPercent" | "monthlyPercent" | "shortPercent" | "credits"> | null,
  plan?: unknown,
  allowCredits = false,
): boolean {
  if (!quota) return false;
  if (allowCredits && hasSpendableCodexCredits(quota)) return false;
  return exhaustedCodexQuotaWindows(quota, plan).length > 0;
}

/** The windows at or past the exhaustion line; `isCodexQuotaExhausted` is "any of these". */
export function exhaustedCodexQuotaWindows(
  quota: Pick<StoredAccountQuota, "weeklyPercent" | "monthlyPercent" | "shortPercent">,
  plan?: unknown,
): Array<"weekly" | "monthly" | "short"> {
  // The burst window counts on EVERY plan. It is upstream-enforced independently, so an
  // account at 100% there is blocked regardless of which longer window governs its plan;
  // omitting it would route traffic straight into a 429 (#1791).
  const windows = codexQuotaWindowForPlan(plan) === "monthly"
    ? ["monthly", "short"] as const
    : ["weekly", "monthly", "short"] as const;
  return windows.filter(window => {
    const value = quota[`${window}Percent`];
    return typeof value === "number" && Number.isFinite(value) && value >= CODEX_EXHAUSTED_USAGE_PERCENT;
  });
}


export function isCompleteCodexQuotaRecoverySnapshot(
  quota: Pick<StoredAccountQuota, "weeklyPercent" | "monthlyPercent" | "monthlyIsPrimaryWindow" | "shortPercent" | "credits"> | null,
  plan?: unknown,
  allowCredits = false,
): boolean {
  if (!quota || isCodexQuotaExhausted(quota, plan, allowCredits)) return false;
  // Recovery still fails closed on MISSING EVIDENCE — a credits-only or windowless payload
  // carries no usage reading at all and must never clear a cooldown. What it does not do is
  // fail closed on an unfamiliar plan NAME, which only ever meant "cooled forever".
  //
  // The parser classifies windows by DURATION, not by plan name: a Team response whose
  // primary window is explicitly monthly parses to monthlyPercent only (no secondary
  // window exists), so requiring weeklyPercent because the plan is not go/free would
  // strand exactly those accounts until their predicted expiry. Accept whichever window(s)
  // the parser actually wrote; Go/Free never carry a weekly value, so monthly-only is
  // required there.
  //
  // Audit correction: "the parser wrote monthlyPercent" is NOT by itself evidence for a
  // weekly-quota plan. A tertiary-only response also writes monthlyPercent, and it says
  // nothing about the weekly quota that actually gates a Team/Plus account — accepting it
  // would clear the cooldown on a reading of a different window. Only an explicitly-monthly
  // PRIMARY window is the governing reading, which is what `monthlyIsPrimaryWindow` records.
  if (codexQuotaWindowForPlan(plan) === "monthly") {
    return finitePercent(quota.monthlyPercent);
  }
  if (finitePercent(quota.weeklyPercent)) return true;
  return quota.monthlyIsPrimaryWindow === true && finitePercent(quota.monthlyPercent);
}


function shortResetHasElapsed(resetAt: number | undefined, now: number): boolean {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return false;
  return resetAtToMs(resetAt) <= now;
}

/**
 * Whether the account's reset tickets went DOWN, which means one was just redeemed.
 *
 * A manual reset zeroes the current window's usage without ending it: the deadline moves further
 * out, but the account keeps spending in what is effectively a fresh window. The percentage we
 * cached before the redemption measures the window that was thrown away, so it must not be
 * carried into the reset one — the user has, by definition, just bought themselves an empty
 * window, and reporting the old 98% keeps them locked out of the quota they paid to recover.
 *
 * Only a DECREASE counts. Upstream periodically grants new tickets (`available_count` rising),
 * which says nothing about current usage and must never invalidate a reading.
 *
 * This is the one signal that catches a redemption made outside this process — in the ChatGPT web
 * UI, or on another machine. The header stream carries no reset-ticket field at all, so it can
 * only ever be learned from the `/wham/usage` payload, and the hard lock delays that probe by
 * minutes-to-an-hour. Keeping the judgement data-driven and here means the moment any observation
 * does carry the new count, the stale percentage is retired instead of replayed.
 */
function resetTicketWasRedeemed(
  incoming: Omit<StoredAccountQuota, "updatedAt">,
  existing: StoredAccountQuota | undefined,
): boolean {
  const previousCount = existing?.resetCredits;
  const nextCount = incoming.resetCredits;
  if (typeof previousCount !== "number" || !Number.isFinite(previousCount)) return false;
  if (typeof nextCount !== "number" || !Number.isFinite(nextCount)) return false;
  return nextCount < previousCount;
}

/**
 * Whether the stored weekly reading belongs to a window that is demonstrably over.
 *
 * This is the weekly counterpart of `shortResetHasElapsed`. The short (5h) branch has always
 * expired a carried tuple whose reset had passed; the weekly branch never did, so a stale
 * weekly percentage could outlive its own deadline indefinitely as long as observations omitted
 * the weekly header. Either of these retires the reading (an observation that carries the weekly
 * window itself, including a later deadline, already replaces the tuple before this is consulted):
 *
 * 1. The stored deadline has already elapsed. Usage only accumulates inside an open window, so a
 *    percentage pinned to a closed one is history, not current state. This is exactly the rule
 *    `shortResetHasElapsed` applies to the 5h tuple and it is what lets a stuck account re-measure.
 * 2. A reset ticket was redeemed (`resetTicketWasRedeemed`) — the window's usage was zeroed on
 *    purpose, so the pre-redemption percentage describes a window nobody is spending in any more.
 *
 * Why this matters beyond a cosmetic bar: this display/rotation snapshot feeds quota exhaustion and
 * the pool rotation score. A percentage that can never expire keeps a recovered account excluded and
 * its card at "usage limit reached" while upstream shows a nearly-empty window. The main-account hard
 * lock is unaffected: it reads the separate policy snapshot, which these signals never touch.
 *
 * Policy callers must NOT use these signals. The hard lock's contract is that only an explicit
 * observation that replaces a blocking reading may release it — "a predicted reset is not
 * recovery evidence". There, a clock elapsing, an advanced deadline, and a redeemed ticket are
 * all non-events; the arriving low percentage is what releases it.
 *
 * Observed live, twice:
 * - Upstream had rolled the window over while every response carried only credits headers, so the
 *   old 98% was replayed for ~20h against a true 4%.
 * - The user then redeemed a reset ticket in the web UI. Upstream reported 0% used with a deadline
 *   4.84 days further out, but the cache still said 98%, so the hard lock kept refusing to send.
 * Both times only manual cache surgery recovered the account.
 */
function weeklyWindowRolledOver(
  incoming: Omit<StoredAccountQuota, "updatedAt">,
  existing: StoredAccountQuota | undefined,
  now: number,
): boolean {
  if (resetTicketWasRedeemed(incoming, existing)) return true;
  const previousReset = existing?.weeklyResetAt;
  if (typeof previousReset !== "number" || !Number.isFinite(previousReset) || previousReset <= 0) return false;
  return resetAtToMs(previousReset) <= now;
}

/** Display/rotation carry expires; a reset clock cannot retract blocking hard-lock evidence. */
function assignCarriedShort(
  next: StoredAccountQuota,
  existing: StoredAccountQuota | undefined,
  now: number,
  policyEvidence = false,
): void {
  if (!existing) return;
  const existingShortPercent = existing.shortPercent;
  const preserveBlockingEvidence = policyEvidence
    && finitePercent(existingShortPercent)
    && existingShortPercent >= MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT
    && existingShortPercent <= 100;
  if (!preserveBlockingEvidence && shortResetHasElapsed(existing.shortResetAt, now)) return;
  if (existing.shortPercent !== undefined) next.shortPercent = existing.shortPercent;
  if (existing.shortObservedAt !== undefined) next.shortObservedAt = existing.shortObservedAt;
  if (existing.shortResetAt !== undefined) next.shortResetAt = existing.shortResetAt;
  if (existing.shortWindowSeconds !== undefined) next.shortWindowSeconds = existing.shortWindowSeconds;
}

/**
 * Publish parsed display quota and separately validated policy evidence after writer checks.
 * A null policy observation retains only the matching main identity's previous evidence;
 * transient replacement markers are consumed during merging and never enter stored snapshots.
 */
export function setAccountQuotaFromParsed(
  accountId: string,
  quota: Omit<StoredAccountQuota, "updatedAt"> | null,
  writerGeneration = captureConfigGeneration(),
  mainWriter?: MainQuotaWriter,
  policyQuota: MainPolicyQuotaObservation | null = accountId === MAIN_CODEX_ACCOUNT_ID ? quota : null,
  historyEvidence?: QuotaObservationEvidence,
  // Pool responses carry their credential provenance separately from the optional history
  // writer: when capture failed before dispatch, an absent writer must fail closed instead
  // of reading as a writer-free legacy/login observation.
  poolRequest = false,
  decisionObservationPartial = true,
  // Advisory publication is explicit opt-in evidence: display or policy data never becomes it by default.
  decisionRaw: Omit<StoredAccountQuota, "updatedAt"> | null = null,
): void {
  quota = withoutRetiredCodexQuota(quota);
  policyQuota = withoutRetiredCodexQuota(policyQuota);
  if (!quota || (!snapshotHasUsage(quota) && !snapshotHasCredits(quota))) return;
  if (!mayCommitAccountQuota(accountId, writerGeneration)) return;
  const isMain = accountId === MAIN_CODEX_ACCOUNT_ID;
  if (isMain && mainWriter && !isMainQuotaWriterLive(mainWriter)) return;
  hydrateAccountQuotasFromDisk();
  const legacyExisting = accountQuota.get(accountId);
  const previousPolicyBeforeSet = accountId === MAIN_CODEX_ACCOUNT_ID ? mainPolicyQuota : null;
  const updatedAt = Date.now();
  const livePoolEvidence = historyEvidence
    ? historyEvidence.writer.accountId === accountId && isPoolQuotaWriterLive(historyEvidence.writer)
    : !poolRequest;
  let historyAppended = false;
  if (historyEvidence && livePoolEvidence) {
    publishCodexDecisionQuota(accountId, historyEvidence.writer.credentialGeneration, historyEvidence.raw, historyEvidence.observedAt, "codex", historyEvidence.source === "response-header");
    const windows = historyWindows(historyEvidence.raw);
    const previousSamples = quotaHistory.peekSamples(historyEvidence.writer.accountId, historyEvidence.writer.historyIdentity);
    const previousSample = previousSamples.at(-1);
    const duplicateRecentSameSourceSample = previousSample !== undefined
      && previousSample.source === historyEvidence.source
      && previousSample.credentialGeneration === historyEvidence.writer.credentialGeneration
      && historyEvidence.observedAt >= previousSample.observedAt
      && historyEvidence.observedAt - previousSample.observedAt < CODEX_HEADER_HISTORY_TOUCH_INTERVAL_MS
      && historyWindowsEqual(previousSample.windows, windows);
    if (!duplicateRecentSameSourceSample) {
      quotaHistory.append(historyEvidence.writer, { observedAt: historyEvidence.observedAt, source: historyEvidence.source,
        credentialGeneration: historyEvidence.writer.credentialGeneration, windows,
      }, updatedAt);
      historyAppended = true;
    }
  }
  // Rotation shares validated main-window retirement, but never inherits policy-only
  // evidence that outlived its disk TTL. Policy has a separate, identity-checked base.
  const mainDecisionGeneration = mainWriter && mainDecisionQuotaWriterGeneration(mainWriter);
  if (isMain && mainDecisionGeneration !== undefined && decisionRaw)
    publishCodexDecisionQuota(accountId, mainDecisionGeneration, decisionRaw, updatedAt, "codex-main", decisionObservationPartial);
  // Retiring a short tuple releases a routing block, so it needs the same writer proof as
  // history: a live main writer for main, a live captured pool writer for pool requests.
  const mayRetireShort = isMain ? mainWriter !== undefined : livePoolEvidence;
  // Monthly-window absence (#8067) comes from the same complete topology and needs the same proof.
  const displayQuota: MainPolicyQuotaObservation = {
    ...quota,
    ...(mayRetireShort && policyQuota?.shortWindowAbsent === true ? { shortWindowAbsent: true as const } : {}),
    ...(mayRetireShort && policyQuota?.monthlyWindowAbsent === true ? { monthlyWindowAbsent: true as const } : {}),
  };
  const next = mergeAccountQuota(displayQuota, legacyExisting, updatedAt);
  accountQuota.set(accountId, next);
  dirtyQuotaAccounts.add(accountId);
  if (isMain) {
    if (mainWriter && policyQuota && snapshotHasUsage(policyQuota)) {
      const windows: FreshWindow[] = [];
      const add = (kind: FreshWindow["kind"], percent: number | undefined, reset: number | undefined) => {
        if (finitePercent(percent) && percent >= 0 && percent <= 100
          && typeof reset === "number" && Number.isFinite(reset) && reset > 0) {
          windows.push({ kind, percent, resetAtMs: resetAtToMs(reset) });
        }
      };
      add("short", policyQuota.shortPercent, policyQuota.shortResetAt);
      if (policyQuota.monthlyIsPrimaryWindow === true) add("long", policyQuota.monthlyPercent, policyQuota.monthlyResetAt);
      else add("long", policyQuota.weeklyPercent, policyQuota.weeklyResetAt);
      observeMainAccountUsage(mainWriter.identityKey, windows, updatedAt);
    }
    const policyExisting = mainWriter && mainPolicyQuota?.identityKey === mainWriter.identityKey
      ? mainPolicyQuota.quota
      : undefined;
    mainPolicyTouched = true;
    if (policyQuota) {
      mainAbsenceBeforeHydration.short = policyQuota.shortWindowAbsent === true || (mainAbsenceBeforeHydration.short && !snapshotHasShort(policyQuota));
      mainAbsenceBeforeHydration.monthly = policyQuota.monthlyWindowAbsent === true || (mainAbsenceBeforeHydration.monthly && !snapshotHasMonthly(policyQuota));
    }
    mainPolicyQuota = mainWriter && (policyQuota || policyExisting)
      ? {
        identityKey: mainWriter.identityKey,
        quota: policyQuota
          ? structuredClone(mergeAccountQuota(policyQuota, policyExisting, updatedAt, true))
          : policyExisting!,
      }
      : null;
  }
  const policyForSignature = isMain ? mainPolicyQuota : null;
  const previousPolicy = isMain ? previousPolicyBeforeSet : null;
  const signature = codexQuotaPersistSignature(next, policyForSignature);
  const previousPersisted = lastPersistedCodexQuota.get(accountId);
  const previousSignature = legacyExisting
    ? codexQuotaPersistSignature(legacyExisting, previousPolicy)
    : "";
  const isResetlessExhaustedShort = (stored: StoredAccountQuota | undefined): boolean =>
    stored !== undefined
    && stored.shortPercent !== undefined
    && stored.shortPercent >= CODEX_EXHAUSTED_USAGE_PERCENT
    && (stored.shortResetAt === undefined || stored.shortResetAt <= 0);
  const resetlessShortRefreshed =
    (isResetlessExhaustedShort(next) && next.shortObservedAt !== legacyExisting?.shortObservedAt)
    || (isResetlessExhaustedShort(policyForSignature?.quota)
      && policyForSignature?.quota.shortObservedAt !== previousPolicy?.quota.shortObservedAt);
  const touchIntervalMs = resetlessShortRefreshed
    ? CODEX_RESETLESS_SHORT_TOUCH_INTERVAL_MS
    : CODEX_HEADER_PERSIST_TOUCH_INTERVAL_MS;
  const withinTouchCooldown = !historyAppended
    && legacyExisting !== undefined
    && previousSignature === signature
    && previousPersisted !== undefined
    && previousPersisted.signature === signature
    && updatedAt >= previousPersisted.updatedAt
    && updatedAt - previousPersisted.updatedAt < touchIntervalMs;
  if (!withinTouchCooldown) {
    lastPersistedCodexQuota.set(accountId, { signature, updatedAt });
    schedulePersistAccountQuotas();
  } else {
    coalescedCodexTouchDir = getConfigDir();
    coalescedCodexTouchEpoch += 1;
  }
  // Credits carry the previous usage tuple; they must not refresh its observation clock.
  if (!(snapshotHasCredits(quota) && !snapshotHasUsage(quota))) {
    if (!isMain && policyQuota && livePoolEvidence) observeCodexLowQuota(accountId, policyQuota);
    notifyCodexQuotaSnapshot(accountId, next);
  }
}

/**
 * Merge a partial observation into the legacy or identity-bound policy snapshot.
 * Policy mode retains omitted blocking short usage unless this observation authorizes replacement;
 * the returned snapshot contains quota fields only, without the transient replacement marker.
 */
function mergeAccountQuota(
  quota: MainPolicyQuotaObservation,
  existing: StoredAccountQuota | undefined,
  updatedAt: number,
  policyEvidence = false,
): StoredAccountQuota {
  quota = withoutRetiredCodexQuota(quota) ?? {};
  existing = withoutRetiredCodexQuota(existing ?? null) ?? undefined;
  const next: StoredAccountQuota = { updatedAt };
  const creditsOnly = snapshotHasCredits(quota) && !snapshotHasUsage(quota);
  // An explicit empty/invalid credits summary retracts the old balance. Partial headers
  // retain the original observation clock instead of extending its spending authority.
  const creditSource = quota.credits !== undefined ? quota : existing;
  if (creditSource?.credits !== undefined) next.credits = creditSource.credits;
  if (creditSource?.credits === null && creditSource.creditObservationUnavailable === true) {
    next.creditObservationUnavailable = true;
  }

  if (creditsOnly) {
    // A credits-only refresh says nothing about usage windows, so it normally carries the known
    // ones. The exception is a weekly window upstream has already rolled over: replaying that
    // percentage would report the previous window's usage as the current one, and a
    // credits-only-only stream would keep doing so indefinitely. Policy evidence is exempt for
    // the same reason as below: only an explicit lower observation may release the hard lock.
    const weeklyRolledOver = !policyEvidence && weeklyWindowRolledOver(quota, existing, updatedAt);
    if (existing?.weeklyPercent !== undefined && !weeklyRolledOver) next.weeklyPercent = existing.weeklyPercent;
    if (existing?.weeklyResetAt !== undefined && !weeklyRolledOver) next.weeklyResetAt = existing.weeklyResetAt;
    if (existing?.monthlyPercent !== undefined) next.monthlyPercent = existing.monthlyPercent;
    if (existing?.monthlyResetAt !== undefined) next.monthlyResetAt = existing.monthlyResetAt;
    if (existing?.monthlyIsPrimaryWindow === true) next.monthlyIsPrimaryWindow = true;
    assignCarriedShort(next, existing, updatedAt, policyEvidence);
    if (existing?.customWindows !== undefined) next.customWindows = existing.customWindows;
    if (quota.resetCredits !== undefined) next.resetCredits = quota.resetCredits;
    else if (existing?.resetCredits !== undefined) next.resetCredits = existing.resetCredits;
    return stampCodexQuotaUsageObservation(next, quota, existing);
  }

  const existingWeeklyPercent = existing?.weeklyPercent;
  // The one thing a stale reading must never survive: proof that its window is over.
  // Display only. Policy evidence obeys a stricter contract — see preserveKnownWeekly below.
  const weeklyRolledOver = weeklyWindowRolledOver(quota, existing, updatedAt);
  // A reset-only weekly observation is not a lower reading. Policy mode keeps a blocking weekly
  // tuple whole, exactly like preserveKnownShort; a governing monthly-primary observation still
  // replaces it, so that release path does not depend on this guard.
  //
  // This guard is deliberately NOT relaxed for a rolled-over or advanced window. Policy evidence
  // is the hard lock's only input, and "a predicted reset is not recovery evidence" is a pinned
  // contract: `main-account-hard-lock-policy` asserts that advancing `weeklyResetAt` from now+60s
  // to now+120s alone must NOT clear a retained 99. Releasing the lock has to stay a deliberate,
  // explicitly-observed decision, so the policy path is left exactly as upstream wrote it. The
  // display path below is where a dead reading is allowed to expire.
  const preserveKnownWeekly = policyEvidence
    && quota.weeklyPercent === undefined
    && quota.monthlyIsPrimaryWindow !== true
    && finitePercent(existingWeeklyPercent)
    && existingWeeklyPercent >= MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT
    && existingWeeklyPercent <= 100;
  if (snapshotHasWeekly(quota) && !preserveKnownWeekly) {
    if (quota.weeklyPercent !== undefined) next.weeklyPercent = quota.weeklyPercent;
    if (quota.weeklyResetAt !== undefined) next.weeklyResetAt = quota.weeklyResetAt;
  } else if (snapshotHasMonthly(quota)
    && (!policyEvidence || quota.monthlyIsPrimaryWindow === true)) {
    // Legacy monthly-only clearing is unchanged (#382). Policy needs a governing
    // monthly-primary observation: a tertiary-only header cannot retract weekly99.
  } else if (existing?.weeklyPercent !== undefined
    && (policyEvidence || !weeklyRolledOver)) {
    // Carry-forward is for windows whose deadline upstream has not moved. Once it has, the
    // percentage we hold belongs to the closed window; re-publishing it would hand the next
    // window a usage figure it never earned. Leaving the field unset is correct here — the
    // caller treats "unknown" as "needs a fresh measurement", which is exactly the state that
    // lets quota auto-refresh recover.
    //
    // Policy mode is exempt and always carries: it must only ever change through an explicit
    // observation, so it never expires on its own clock. That is the pinned contract above, and
    // admitting either signal here re-opens the "predicted reset releases the lock" hole.
    next.weeklyPercent = existing.weeklyPercent;
    if (existing.weeklyResetAt !== undefined) next.weeklyResetAt = existing.weeklyResetAt;
  }

  if (snapshotHasMonthly(quota)) {
    if (quota.monthlyPercent !== undefined) next.monthlyPercent = quota.monthlyPercent;
    if (quota.monthlyResetAt !== undefined) next.monthlyResetAt = quota.monthlyResetAt;
    // Carry the provenance with the value it describes. Recovery reads `freshQuota` directly,
    // so this is not on its path today — but a cached snapshot that kept `monthlyPercent`
    // while silently dropping `monthlyIsPrimaryWindow` would look like tertiary-only data to
    // any future reader, and that failure would be invisible.
    if (quota.monthlyIsPrimaryWindow === true) next.monthlyIsPrimaryWindow = true;
  } else if (quota.monthlyWindowAbsent !== true
      && (snapshotHasWeekly(quota) || snapshotHasShort(quota) || snapshotHasCustom(quota))
      && existing?.monthlyPercent !== undefined) {
    // A complete topology with no monthly-length window retires the carried tuple, so a plan
    // change away from a monthly primary (Free to Pro Lite) cannot keep its old exhausted reading.
    next.monthlyPercent = existing.monthlyPercent;
    if (existing.monthlyResetAt !== undefined) next.monthlyResetAt = existing.monthlyResetAt;
    if (existing.monthlyIsPrimaryWindow === true) next.monthlyIsPrimaryWindow = true;
  }

  const existingShortPercent = existing?.shortPercent;
  const preserveKnownShort = policyEvidence
    && quota.shortPercent === undefined
    && finitePercent(existingShortPercent)
    && existingShortPercent >= MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT
    && existingShortPercent <= 100;
  if (snapshotHasShort(quota) && !preserveKnownShort) {
    if (quota.shortPercent !== undefined) {
      next.shortPercent = quota.shortPercent;
      if (Number.isFinite(quota.shortPercent)) next.shortObservedAt = next.updatedAt;
    }
    if (quota.shortResetAt !== undefined) next.shortResetAt = quota.shortResetAt;
    if (quota.shortWindowSeconds !== undefined) next.shortWindowSeconds = quota.shortWindowSeconds;
  } else if (quota.shortWindowAbsent !== true) {
    // Unknown usage is not a lower reading. Retain the entire known tuple: pairing
    // its percentage with new metadata would silently extend or shorten its reset.
    // An elapsed reset is the exception. It describes a window that has already rolled over,
    // and carrying it republishes updatedAt, which is exactly what kept a Spark-polluted Pro
    // row alive past the six-hour disk TTL that #4122 expected to expire it.
    assignCarriedShort(next, existing, updatedAt, policyEvidence);
  }

  if (snapshotHasCustom(quota)) next.customWindows = quota.customWindows;
  // Ordinary response headers omit model-specific windows reported by WHAM.
  // Absence is a partial update; an explicit list (including []) still replaces it.
  else if (existing?.customWindows !== undefined) next.customWindows = existing.customWindows;

  if (quota.resetCredits !== undefined) next.resetCredits = quota.resetCredits;
  else if (existing?.resetCredits !== undefined) next.resetCredits = existing.resetCredits;

  return stampCodexQuotaUsageObservation(next, quota, existing);
}

/**
 * Hand a committed snapshot to the optional quota-reset observer.
 *
 * Lazy import on purpose. This file is statically reachable from
 * src/server/responses/core.ts (via codex/auth-context.ts), and
 * applyAccountQuotaFromUpstreamHeaders runs it once per pooled response. A static import
 * would load the observer, its config resolution, and its sink registry into every install,
 * including installs that never enable the feature — the same failure mode
 * tests/core-lab-boundary.test.ts exists to prevent for src/lab/.
 *
 * The previous snapshot is deliberately NOT passed. The observer keeps its own persisted
 * baseline (see swapLastObservedWindows), so every committed write must reach it — including
 * the first one, which is what establishes that baseline. An earlier version of this
 * function skipped the call when the in-map `existing` was undefined; that left the observer
 * with no baseline to compare against, so the write AFTER a rollover was silently treated as
 * the first observation and no reset ever fired.
 *
 * The snapshot is COPIED synchronously, before the import resolves. `next` is the live map
 * value and the next write mutates it, so an observation that read it after awaiting could
 * see a later snapshot than the one it was called for.
 *
 * Observations are SERIALIZED through a module-level promise chain, because the baseline
 * swap must happen in call order. An earlier version awaited two imports and then swapped,
 * and Bun does not resolve concurrent import() calls in call order: a burst of 21
 * rising-usage writes (10% -> 90%, no reset at all) arrived reordered and fired a false
 * "surprise" reset on every run. Worse, the false event CLAIMED the durable idempotence
 * key, so the genuine reset on that window was then permanently suppressed.
 *
 * `pendingObservation` is reassigned SYNCHRONOUSLY here, so each link is queued in call
 * order and only starts once the previous one has committed its baseline. A FIFO queue
 * entered after the await would not have fixed it — the enqueue itself would race.
 */
let pendingObservation: Promise<void> = Promise.resolve();

function notifyCodexQuotaSnapshot(accountId: string, next: StoredAccountQuota): void {
  // Copy before the boundary: `next` is the live map value and the following write mutates
  // it, so an observation that read it after awaiting could see a later snapshot than the
  // one it was called for.
  const retained = withoutRetiredCodexQuota(next);
  if (!retained) return;
  const snapshot = { ...retained };
  pendingObservation = pendingObservation
    .then(async () => {
      const observer = await import("../quota/reset-observer");
      if (!observer.hasQuotaResetSink()) return;
      const { codexWindowObservations } = await import("../quota/window-mapping");
      observer.observeQuotaSnapshot({
        scope: "codex",
        accountKey: accountId,
        windows: codexWindowObservations(snapshot),
        retainAbsentShortWindow: true,
      });
    })
    .catch(() => {
      // Detection is best-effort: a quota write must never fail because of it. Swallowing
      // here also keeps the chain alive — a rejected link would poison every later one.
    });
}

/** Await the observation chain. Tests only: production never needs to join it. */
export function flushQuotaObservationsForTests(): Promise<void> {
  return pendingObservation;
}

/** Exact retired model evidence, including account/provider-qualified selectors. */
export function isRetiredCodexSparkModel(modelId: string | undefined): boolean {
  return modelId?.trim().toLowerCase().split("/").at(-1) === "gpt-5.3-codex-spark";
}

/** Tombstone old cache/DTO labels without changing unrelated custom windows or stores. */
export function withoutRetiredCodexQuota<T extends Omit<StoredAccountQuota, "updatedAt"> | null>(quota: T): T | null {
  if (!quota?.customWindows?.length) return quota;
  const kept = quota.customWindows.filter(window =>
    window.label !== "GPT-5.3-Codex-Spark 5h" && window.label !== "GPT-5.3-Codex-Spark Weekly");
  if (kept.length === quota.customWindows.length) return quota;
  const next = { ...quota };
  if (kept.length > 0) next.customWindows = kept;
  else delete next.customWindows;
  return snapshotHasUsage(next) || snapshotHasCredits(next) ? next as T : null;
}

/** Parse `x-codex-*` rate-limit headers into a quota observation, binding the raw reset values so decision evidence can keep invalid resets distinct from the display fields. */
export function parseUpstreamQuotaHeaders(headers: Headers, options?: { modelId?: string }): Omit<StoredAccountQuota, "updatedAt"> | null {
  if (isRetiredCodexSparkModel(options?.modelId)) return null;
  const primaryRaw = headers.get("x-codex-primary-used-percent");
  const secondaryRaw = headers.get("x-codex-secondary-used-percent");
  const tertiaryRaw = headers.get("x-codex-tertiary-used-percent");
  const primaryResetRaw = headers.get("x-codex-primary-reset-at");
  const secondaryResetRaw = headers.get("x-codex-secondary-reset-at");
  const tertiaryResetRaw = headers.get("x-codex-tertiary-reset-at");
  const primaryWindowMinutes = headers.get("x-codex-primary-window-minutes");
  const secondaryWindowMinutes = headers.get("x-codex-secondary-window-minutes");

  const quota: Omit<StoredAccountQuota, "updatedAt"> = {};
  const primaryPercent = normalizeUsagePercent(primaryRaw);
  const secondaryPercent = normalizeUsagePercent(secondaryRaw);
  const tertiaryPercent = normalizeUsagePercent(tertiaryRaw);
  const primaryResetAt = normalizeResetAt(primaryResetRaw);
  const secondaryResetAt = normalizeResetAt(secondaryResetRaw);
  const tertiaryResetAt = normalizeResetAt(tertiaryResetRaw);
  const primaryIsMonthly = primaryRaw !== null && isExplicitMonthlyWindowMinutes(primaryWindowMinutes);
  // Codex removed the 5-hour window and has now restored it for Plus and Team (Pro stays
  // weekly-only). A primary window that DECLARES a sub-day duration is a burst window: folding
  // it into weeklyPercent both discards the real weekly reading and leaves the account looking
  // exhausted long after the burst window resets. Duration decides, exactly as parseUsageQuota
  // already does for the WHAM payload — the two parsers must not disagree about the same data.
  const primaryIsShort = isExplicitShortWindowMinutes(primaryWindowMinutes);

  if (primaryIsMonthly) {
    if (primaryPercent !== undefined) {
      quota.monthlyPercent = primaryPercent;
      if (primaryResetAt !== undefined) quota.monthlyResetAt = primaryResetAt;
      // Same provenance rule as parseUsageQuota(): this monthly value is the governing
      // primary window, not a supplementary tertiary one. Not on the recovery path today,
      // but the two parsers must agree on what a bare monthlyPercent means.
      quota.monthlyIsPrimaryWindow = true;
    }
    if (secondaryPercent !== undefined) {
      quota.weeklyPercent = secondaryPercent;
      if (secondaryResetAt !== undefined) quota.weeklyResetAt = secondaryResetAt;
    }
  } else if (primaryIsShort) {
    if (primaryPercent !== undefined) quota.shortPercent = primaryPercent;
    if (primaryResetAt !== undefined) quota.shortResetAt = primaryResetAt;
    const minutes = windowMinutes_(primaryWindowMinutes);
    if (minutes !== undefined) quota.shortWindowSeconds = Math.round(minutes * 60);
    // The burst window vacates the primary slot, so the weekly reading is the secondary — which
    // is where it was all along. Without this the true weekly value is silently dropped.
    if (secondaryPercent !== undefined) {
      quota.weeklyPercent = secondaryPercent;
      if (secondaryResetAt !== undefined) quota.weeklyResetAt = secondaryResetAt;
    }
  } else {
    const weeklyPercent = primaryPercent ?? secondaryPercent;
    const weeklyResetAt = primaryPercent !== undefined
      ? primaryResetAt
      : secondaryResetAt;
    if (weeklyPercent !== undefined) {
      quota.weeklyPercent = weeklyPercent;
      if (weeklyResetAt !== undefined) quota.weeklyResetAt = weeklyResetAt;
    }
  }

  if (tertiaryPercent !== undefined && quota.monthlyPercent === undefined) {
    quota.monthlyPercent = tertiaryPercent;
    if (tertiaryResetAt !== undefined) quota.monthlyResetAt = tertiaryResetAt;
  }

  if (decisionQuotaSinkActive()) bindRawCodexDecisionResets(quota, {
    short: primaryResetRaw,
    weekly: primaryIsMonthly || primaryIsShort || primaryPercent === undefined ? secondaryResetRaw : primaryResetRaw,
    monthly: primaryIsMonthly && primaryPercent !== undefined ? primaryResetRaw : tertiaryResetRaw,
  }, Date.now());
  return hasKnownQuotaValue(quota) ? quota : null;
}

/** Apply upstream rate-limit headers for an account: publish display and policy quota and, only for a valid observation, the advisory decision evidence. */
export function applyAccountQuotaFromUpstreamHeaders(
  accountId: string,
  headers: Headers,
  writerGeneration = captureConfigGeneration(),
  mainWriter?: MainQuotaWriter,
  options?: { modelId?: string; poolWriter?: PoolQuotaWriter; poolResponse?: boolean; poolReserve?: boolean },
): void {
  // Request mode owns this decision. Writer capture is optional, so a missing writer
  // cannot make Reserve headers eligible to replace the ordinary display quota.
  if (options?.poolWriter?.poolReserve || options?.poolReserve === true
    || options?.modelId?.trim().toLowerCase() === "gpt-reserve") return;
  const quota = parseUpstreamQuotaHeaders(headers, options);
  if (!quota) return;
  const policyQuota = [
    "x-codex-primary-used-percent", "x-codex-secondary-used-percent", "x-codex-tertiary-used-percent",
  ].some(name => isInvalidPolicyUsagePercent(headers.get(name))) ? null : filterMainPolicyMonthlyQuota(quota);
  const validHistory = !["x-codex-primary-used-percent", "x-codex-secondary-used-percent", "x-codex-tertiary-used-percent"]
    .some(name => isInvalidPolicyUsagePercent(headers.get(name)));
  setAccountQuotaFromParsed(accountId, quota, writerGeneration, mainWriter, policyQuota,
    options?.poolWriter && validHistory ? { writer: options.poolWriter, observedAt: Date.now(), source: "response-header", raw: quota } : undefined,
    options?.poolResponse === true, true, validHistory ? quota : null);
}

export function updateAccountQuota(
  accountId: string,
  weekly: unknown,
  weeklyResetAt?: unknown,
  monthly?: unknown,
  monthlyResetAt?: unknown,
  resetCredits?: number,
  writerGeneration = captureConfigGeneration(),
): void {
  if (!mayCommitAccountQuota(accountId, writerGeneration)) return;
  const nextWeekly = normalizeUsagePercent(weekly);
  const nextMonthly = normalizeUsagePercent(monthly);
  if (nextWeekly === undefined && nextMonthly === undefined && resetCredits === undefined) return;
  hydrateAccountQuotasFromDisk();
  const existing = accountQuota.get(accountId);
  // The WHAM/usage path carries the same staleness hazard as `mergeAccountQuota`: pre-seeding
  // from `existing` and only overwriting when a new value arrives replays an expired weekly
  // reading forever, because a caller that omits the weekly window never clears it. That is the
  // second half of the "weekly bar stuck at 98%" bug - the header path is fixed above, and
  // without this the WHAM path would keep the stale value alive on its own.
  const now = Date.now();
  const weeklyExpired = weeklyWindowRolledOver({}, existing, now);

  const quota: StoredAccountQuota = {
    ...(existing?.weeklyPercent !== undefined && !weeklyExpired ? { weeklyPercent: existing.weeklyPercent } : {}),
    ...(existing?.monthlyPercent !== undefined ? { monthlyPercent: existing.monthlyPercent } : {}),
    // Carry provenance with the value it describes. Dropping it here would downgrade a proven
    // explicit-primary reading to "unproven" on the next unrelated weekly update.
    ...(existing?.monthlyPercent !== undefined && existing.monthlyIsPrimaryWindow === true
      ? { monthlyIsPrimaryWindow: true }
      : {}),
    ...(existing?.weeklyResetAt !== undefined && !weeklyExpired ? { weeklyResetAt: existing.weeklyResetAt } : {}),
    ...(existing?.monthlyResetAt !== undefined ? { monthlyResetAt: existing.monthlyResetAt } : {}),
    ...(existing?.customWindows !== undefined ? { customWindows: existing.customWindows } : {}),
    ...(existing?.resetCredits !== undefined ? { resetCredits: existing.resetCredits } : {}),
    ...(existing?.credits !== undefined ? { credits: existing.credits } : {}),
    ...(existing?.credits === null && existing.creditObservationUnavailable === true
      ? { creditObservationUnavailable: true as const } : {}),
    updatedAt: now,
  };
  assignCarriedShort(quota, existing, quota.updatedAt);

  const nextWeeklyResetAt = normalizeResetAt(weeklyResetAt);
  const nextMonthlyResetAt = normalizeResetAt(monthlyResetAt);
  if (nextWeekly !== undefined) {
    quota.weeklyPercent = nextWeekly;
    if (nextWeeklyResetAt !== undefined) quota.weeklyResetAt = nextWeeklyResetAt;
  }
  if (nextMonthly !== undefined) {
    quota.monthlyPercent = nextMonthly;
    if (nextMonthlyResetAt !== undefined) quota.monthlyResetAt = nextMonthlyResetAt;
    // A caller-supplied monthly value arrives without window provenance, so it REPLACES the
    // proven reading and must not inherit its flag — otherwise an unproven number would be
    // treated as governing evidence.
    delete quota.monthlyIsPrimaryWindow;
  }
  if (resetCredits !== undefined) quota.resetCredits = resetCredits;

  stampCodexQuotaUsageObservation(quota, { weeklyPercent: nextWeekly, monthlyPercent: nextMonthly }, existing);
  accountQuota.set(accountId, quota);
  dirtyQuotaAccounts.add(accountId);
  // This legacy writer has no physical credential provenance.
  if (accountId === MAIN_CODEX_ACCOUNT_ID) { mainPolicyTouched = true; mainPolicyQuota = null; }
  schedulePersistAccountQuotas();
  // Observed like the other committed write. This function has no in-repo caller today, but it
  // is re-exported as public API through src/codex/auth-api.ts, so a future caller would
  // otherwise bypass detection AND leave a stale baseline that corrupts the next real diff.
  // The credits-only path at setAccountQuotaFromParsed deliberately does not notify; this one
  // writes window percentages and deadlines, so it must.
  if (accountId !== MAIN_CODEX_ACCOUNT_ID && nextWeekly !== undefined && !isInvalidPolicyUsagePercent(weekly)) observeCodexLowQuota(accountId, {
    weeklyPercent: nextWeekly, weeklyResetAt: nextWeeklyResetAt,
  });
  notifyCodexQuotaSnapshot(accountId, quota);
}

/** Bounded, known policy fields only: disk input cannot extend a DTO or retain credentials. */
function readMainPolicyQuota(value: unknown): MainPolicyQuota | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.identityKey !== "string" || !/^[a-f0-9]{64}$/.test(entry.identityKey)) return null;
  if (!entry.quota || typeof entry.quota !== "object" || Array.isArray(entry.quota)) return null;
  const raw = entry.quota as Record<string, unknown>;
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return null;
  const quota: StoredAccountQuota = { updatedAt: raw.updatedAt };
  for (const field of ["weeklyPercent", "monthlyPercent", "shortPercent"] as const) {
    const number = raw[field];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0 && number <= 100) {
      quota[field] = number;
    }
  }
  for (const field of [
    "weeklyResetAt", "monthlyResetAt", "shortResetAt", "shortObservedAt", "shortWindowSeconds", "resetCredits",
  ] as const) {
    const number = raw[field];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) quota[field] = number;
  }
  if (quota.monthlyPercent !== undefined && raw.monthlyIsPrimaryWindow === true) quota.monthlyIsPrimaryWindow = true;
  // Retain the independent credit timestamp on restart; it still expires at its original deadline.
  if (raw.credits === null) {
    quota.credits = null;
    if (raw.creditObservationUnavailable === true) quota.creditObservationUnavailable = true;
  }
  else if (raw.credits && typeof raw.credits === "object" && !Array.isArray(raw.credits)) {
    const stored = raw.credits as Record<string, unknown>;
    if (typeof stored.observedAt === "number" && Number.isFinite(stored.observedAt) && stored.observedAt >= 0) {
      quota.credits = { observedAt: stored.observedAt };
      for (const key of ["hasCredits", "unlimited", "overageLimitReached", "allowed"] as const) {
        if (typeof stored[key] === "boolean") quota.credits[key] = stored[key];
      }
      if (typeof stored.balance === "number" && Number.isFinite(stored.balance) && stored.balance >= 0) {
        quota.credits.balance = stored.balance;
      }
    }
  }
  return { identityKey: entry.identityKey, quota };
}

/** A failed read is retried, but at most once a second so a broken disk cannot tax every routing read. */
const QUOTA_HYDRATE_RETRY_MS = 1_000;
const QUOTA_PERSIST_RETRY_CAP_MS = 60_000;
let hydrateRetryAt = 0;
let persistFailures = 0;
/** The shadow store holds nothing trustworthy about the current state: the next commit replaces it entirely. */
let shadowNeedsFullSync = false;
/** The legacy snapshot a previous image reads; it stays warm until the contract release stops writing it. */
let legacySnapshotStale = false;

type LegacyQuotaRead = { kind: "absent" } | { kind: "invalid" } | { kind: "snapshot"; snapshot: QuotaDiskFile };

/**
 * `OPENCODEX_QUOTA_SQLITE=1` enables the SQLite shadow store. Unset, the legacy JSON file is the only
 * read and write path: no database, worker or migration.
 */
function quotaSqliteEnabled(): boolean { return process.env.OPENCODEX_QUOTA_SQLITE === "1"; }

/**
 * `OPENCODEX_QUOTA_SQLITE_AUTHORITY=1` (effective only with the store on) makes SQLite the read and
 * write authority. Ownership moves one way: the first start imports the JSON once and stamps the store
 * and the marker (`quota-handoff.ts`); the only way back is the operator's export. The JSON stays beside
 * the store untouched until then.
 */
function quotaSqliteAuthority(): boolean { return quotaSqliteEnabled() && process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY === "1"; }

/** The first whole-state commit of this process reached the store: until then its evidence is unconfirmed. */
let startupCommitAcknowledged = false;
/** When this process began reading the store, for the one startup-to-first-acknowledgment log line. */
let hydrationStartedAt: number | undefined;

/** The store this process loaded or is importing into; every authority commit names its identity. `commitSeq` counts acknowledged commits. */
/**
 * `commitSeq` counts acknowledged commits; `durableCommitSeq` is the highest one a completed checkpoint (or the
 * import's FULL commit) proved on the database file. Only the latter may reach the high-water mark.
 */
let ownedStore: { storeId: string; generation: number; commitSeq: number; durableCommitSeq?: number } | undefined;
/** The import's commit has not been acknowledged yet: it stamps the identity. */
let importMarkerPending = false;
/** The import committed but its marker is not durable yet: saves stay paused and the write is retried in place. */
let markerWritePending = false;
let markerRetryTimer: ReturnType<typeof setTimeout> | null = null;
/** A clear-all arrived while the marker was owed: the store is emptied as soon as the marker lands, so the cleared rows cannot return. */
let clearAfterMarker = false;
/** An export failed part way: the hold stays, but the operator may repeat the action. */
let exportRetryable = false;
let exportInFlight: Promise<QuotaHandoffResult> | undefined;
/** When the last durability checkpoint for the mark was requested; spaces them by the mark's interval. */
let highWaterCheckpointAt: number | undefined;
let lastWrittenHighWaterSeq: number | undefined;
let highWaterCheckpointInFlight = false;
let highWaterCheckpointRun: Promise<void> = Promise.resolve();
/** Ownership the marker and the database do not settle (or an export that ended this process's authority). */
let ownershipHold: string | undefined;
let ownershipHoldLoggedAt: number | undefined;
const OWNERSHIP_LOG_INTERVAL_MS = 60_000;
/** Store saves are paused by an export (or a failed marker write): they stay paused, never dropped silently. */
let storeWritesPaused = false;
/** The data was handed to the JSON: this process never writes the store again. */
let exportedToJson = false;

/**
 * Ambiguous ownership is never resolved by picking a side: inference stays held and neither store is
 * written. It is logged at most once a minute with the exact reason and counted on the existing
 * `opencodex_storage_write_failures_total{store="quota_store"}` series, so an alert on its rate fires while it lasts.
 */
function holdOwnership(reason: string): void {
  ownershipHold = reason;
  const now = performance.now();
  if (ownershipHoldLoggedAt !== undefined && now - ownershipHoldLoggedAt < OWNERSHIP_LOG_INTERVAL_MS) return;
  ownershipHoldLoggedAt = now;
  recordStorageFailure("quota_store");
  console.error(`[codex-quota] quota ownership is held: ${reason}; inference stays held and neither store is written`);
}

/**
 * Whether quota evidence may back an admission decision. Held ownership never does, and with authority
 * on that also needs the store read and the first commit acknowledged: a hub that cannot read or write
 * its store would otherwise treat a lost hard lock as unknown, and unknown admits. Without authority
 * and without a marker the JSON path is unchanged and always ready.
 */
export function quotaEvidenceReadyForAdmission(): boolean {
  hydrateAccountQuotasFromDisk();
  if (ownershipHold !== undefined) return false;
  if (!quotaSqliteAuthority()) return true;
  return diskHydrated && startupCommitAcknowledged;
}

/**
 * Inference waits until the quota evidence is settled: a main-bound turn released earlier can meet a
 * real usage-limit refusal the held lock would have prevented. Evaluating it starts hydration, so
 * readiness polling alone brings the store up.
 */
registerInferenceHold(() => (quotaSqliteAuthority() || ownershipHold !== undefined) && !quotaEvidenceReadyForAdmission());

/** Config directories whose clear-all has not committed to the store yet. */
const pendingClearDirs = new Set<string>();

/** What owns the data, from the marker and (with authority on) the database's own identity. A failed read throws. */
function resolveOwnership(dir: string): { ownership: QuotaOwnership; stored?: QuotaStoreContents } {
  const marker = readOwnerMarker(dir);
  const authority = quotaSqliteAuthority();
  if (!authority) return { ownership: decideOwnership({ authority, marker, stored: undefined }) };
  // An unreadable marker settles nothing, so the database is not even opened.
  if (marker.kind === "unreadable") return { ownership: decideOwnership({ authority, marker, stored: undefined }) };
  // A log or shared-memory file with no database beside it would be adopted by the next commit that creates one.
  const path = quotaStorePath(dir);
  if (!existsSync(path) && (existsSync(`${path}-wal`) || existsSync(`${path}-shm`)))
    return { ownership: { kind: "held", reason: "a -wal or -shm file exists without its database; remove both with the database before replacing it" } };
  const stored = readQuotaStore(dir);
  return { ownership: decideOwnership({ authority, marker, stored, highWater: marker.kind === "found" ? readHighWater(dir) : undefined }), stored };
}

const newStoreIdentity = (): { storeId: string; generation: number } => ({ storeId: randomBytes(16).toString("hex"), generation: 1 });

/** The commit's identity guard: the import stamps the identity once, every later commit proves it is still the same database. */
function storeGuard(): Pick<QuotaStoreChanges, "identity" | "expectStoreId"> {
  if (!quotaSqliteAuthority() || !ownedStore) return {};
  return importMarkerPending ? { identity: { storeId: ownedStore.storeId, generation: ownedStore.generation } } : { expectStoreId: ownedStore.storeId };
}

/** With the switches unset only a marker naming SQLite takes the JSON away; a malformed or unreadable one is ignored as it always was. */
function jsonMayWrite(dir: string): boolean { return !markerNamesSqlite(readOwnerMarker(dir)); }

/** The in-memory state as the snapshot the legacy JSON holds. */
function memorySnapshot(): QuotaDiskFile {
  const quotas: Record<string, StoredAccountQuota> = {};
  for (const [accountId, quota] of accountQuota.entries()) quotas[accountId] = quota;
  return { version: 1, quotas, ...(mainPolicyQuota ? { mainPolicyQuota } : {}), history: quotaHistory.serialize() };
}

/** Ownership nobody has repaired is re-read this often: it needs an operator, so it is polled gently. */
const QUOTA_OWNERSHIP_RETRY_MS = 5_000;

/**
 * Operator rollback, the only way ownership goes back to the JSON. In order: pause every store save
 * (a save already in flight finishes or fails, never dropped; a failed one is still in memory),
 * write the in-memory state, pending hard locks included, to the legacy JSON durably, then flip the
 * marker to `json` with a higher generation. Any failure leaves the marker on SQLite, the saves paused,
 * and the action retryable. On success this process stays held until it restarts with the switches unset.
 */
export async function runQuotaHandoffAction(action: QuotaHandoffAction): Promise<QuotaHandoffResult> {
  if (action !== "export") throw new Error("the only quota handoff action is export");
  // Concurrent requests share one export, so the generation is bumped once.
  if (exportInFlight) return exportInFlight;
  if (exportedToJson && ownedStore) return { action, owner: "json", generation: ownedStore.generation, changed: false };
  if (!quotaSqliteAuthority() || !diskHydrated || (ownershipHold !== undefined && !exportRetryable) || !ownedStore || importMarkerPending || markerWritePending)
    throw new Error("this process does not hold quota state loaded from a store it owns, so there is nothing to export");
  storeWritesPaused = true;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  pendingPersistFire = null;
  persistStartedAt = null;
  const run = persistWrite.then((): QuotaHandoffResult => exportMemoryToJson(ownedStore!));
  persistWrite = run.then(() => undefined, () => undefined);
  exportInFlight = run;
  void run.then(() => { exportInFlight = undefined; }, () => { exportInFlight = undefined; });
  return run;
}

function exportMemoryToJson(store: { storeId: string; generation: number }): QuotaHandoffResult {
  const dir = getConfigDir();
  const generation = store.generation + 1;
  try {
    writeDurableFile(join(dir, QUOTA_CACHE_FILENAME), `${JSON.stringify(memorySnapshot())}\n`);
    writeOwnerMarker(dir, { owner: "json", storeId: store.storeId, generation });
  } catch (error) {
    // Hard locks may now live only in memory: stay held and counted, with saves paused, until the action succeeds.
    exportRetryable = true;
    holdOwnership(`the export failed and the quota state is held in memory only (${redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 120)}); repeat the export`);
    throw error;
  }
  store.generation = generation;
  exportedToJson = true;
  exportRetryable = false;
  persistFailures = 0;
  holdOwnership("the quota data was exported to the JSON; restart with both switches unset");
  return { action: "export", owner: "json", generation, changed: true };
}

/**
 * Accounts cleared, and the roster of the latest reconcile, while the disk read was still pending.
 * The late read merges beneath live state and never undoes either; both reset once it succeeds.
 */
const clearedBeforeHydration = new Set<string>();
let rosterBeforeHydration: ReadonlySet<string> | null = null;
/** Short or monthly absence a live main observation proved while the disk read was pending; the late read must not undo it. */
const mainAbsenceBeforeHydration = { short: false, monthly: false };
/** A live observation or clear replaced the main policy before the disk read: stale disk policy must not return. */
let mainPolicyTouched = false;

function forgetPendingHydrationState(): void {
  clearedBeforeHydration.clear();
  rosterBeforeHydration = null;
  mainPolicyTouched = false;
  mainAbsenceBeforeHydration.short = false;
  mainAbsenceBeforeHydration.monthly = false;
}

/** Apply a legacy snapshot beneath whatever live state exists. */
function applyLegacyQuotaSnapshot(snapshot: QuotaDiskFile): void {
  const excluded = (accountId: string) => clearedBeforeHydration.has(accountId) || (rosterBeforeHydration !== null && !rosterBeforeHydration.has(accountId));
  const skipped = new Set(Object.keys(snapshot.quotas).filter(excluded));
  if (snapshot.history && typeof snapshot.history === "object" && "accounts" in snapshot.history
    && snapshot.history.accounts && typeof snapshot.history.accounts === "object")
    for (const accountId of Object.keys(snapshot.history.accounts)) if (excluded(accountId)) skipped.add(accountId);
  quotaHistory.hydrate(snapshot.history, Date.now(), skipped);
  if (!excluded(MAIN_CODEX_ACCOUNT_ID)) {
    const hydrated = readMainPolicyQuota(snapshot.mainPolicyQuota);
    if (!mainPolicyTouched) mainPolicyQuota = hydrated;
    else if (hydrated && mainPolicyQuota && mainPolicyQuota.identityKey === hydrated.identityKey) {
      // Live readings made while the read was pending replay over the hydrated policy: a partial one
      // updates its own windows and leaves a blocking window it did not measure in place.
      const { updatedAt, ...live } = mainPolicyQuota.quota;
      // The live merge dropped the absence markers, so they are replayed or a retired window would return from disk.
      const replayed: MainPolicyQuotaObservation = {
        ...live,
        ...(mainAbsenceBeforeHydration.short ? { shortWindowAbsent: true as const } : {}),
        ...(mainAbsenceBeforeHydration.monthly ? { monthlyWindowAbsent: true as const } : {}),
      };
      mainPolicyQuota = { identityKey: hydrated.identityKey, quota: structuredClone(mergeAccountQuota(replayed, hydrated.quota, updatedAt, true)) };
    }
    // A live policy for another identity, or one cleared meanwhile (null), stands: it is newer than the disk.
  }
  const now = Date.now();
  for (const [accountId, raw] of Object.entries(snapshot.quotas)) {
    if (excluded(accountId)) continue;
    const quota = retainedQuota(raw, now);
    if (quota && !accountQuota.has(accountId)) accountQuota.set(accountId, quota);
  }
}

/**
 * With the store switches off the JSON snapshot is the only read authority and a missing or corrupt
 * file never blocks routing (the read is latched, exactly as before the store). With the store on, the
 * shadow is written from the same memory and never read, unless authority makes it the owner; an I/O
 * failure then leaves the cache unhydrated (retried at most once a second) and no flush rewrites
 * anything while it is unread. Ownership the marker and the database do not settle holds inference and
 * writes nothing, and keeps being re-evaluated so an operator's repair takes effect without a restart.
 */
function hydrateAccountQuotasFromDisk(force = false): void {
  if (diskHydrated) return;
  const attemptedAt = performance.now();
  if (!force && attemptedAt < hydrateRetryAt) return;
  const dir = getConfigDir();
  // The clear in flight owns the database; hydration resumes once it has committed.
  if (quotaSqliteAuthority() && pendingClearDirs.has(dir)) return;
  // An owed marker keeps its hold until it has landed durably: a file left behind by a failed write must not read as ownership.
  if (markerWritePending && storeWritesPaused) return;
  const sqlite = quotaSqliteEnabled();
  if (sqlite) hydrationStartedAt ??= attemptedAt;
  try {
    const { ownership, stored } = resolveOwnership(dir);
    if (ownership.kind === "held") throw new QuotaOwnershipAmbiguousError(ownership.reason);
    ownershipHold = undefined;
    ownershipHoldLoggedAt = undefined;
    if (!sqlite) {
      hydrateRetryAt = 0;
      diskHydrated = true;
      try {
        const legacy = readLegacyQuotaSnapshot(join(dir, QUOTA_CACHE_FILENAME));
        if (legacy.kind === "snapshot") applyLegacyQuotaSnapshot(legacy.snapshot);
      } catch {
        // Corrupt/missing cache must never block routing or the dashboard.
      }
      return;
    }
    importMarkerPending = false;
    markerWritePending = false;
    if (ownership.kind === "load") {
      applyLegacyQuotaSnapshot(snapshotFromStore(stored!));
      ownedStore = { storeId: ownership.storeId, generation: ownership.generation, commitSeq: ownership.commitSeq };
    } else {
      const legacy = readLegacyQuotaSnapshot(join(dir, QUOTA_CACHE_FILENAME));
      if (legacy.kind === "snapshot") applyLegacyQuotaSnapshot(legacy.snapshot);
      else if (ownership.kind === "import" && stored) applyLegacyQuotaSnapshot(snapshotFromStore(stored));
      if (ownership.kind === "import") { ownedStore = { ...newStoreIdentity(), commitSeq: 0 }; importMarkerPending = true; }
    }
    diskHydrated = true;
    hydrateRetryAt = 0;
    forgetPendingHydrationState();
    // The shadow has never seen this state: the first commit replaces it wholesale.
    shadowNeedsFullSync = true;
    schedulePersistAccountQuotas();
    // Admission waits on that commit, so it is not left to the debounce.
    if (quotaSqliteAuthority() && !startupCommitAcknowledged && persistTimer) {
      clearTimeout(persistTimer);
      pendingPersistFire?.();
    }
  } catch (error) {
    const ambiguous = error instanceof QuotaOwnershipAmbiguousError;
    hydrateRetryAt = attemptedAt + (ambiguous ? QUOTA_OWNERSHIP_RETRY_MS : QUOTA_HYDRATE_RETRY_MS);
    if (ambiguous) holdOwnership(error.message);
    else console.warn(`[codex-quota] quota snapshot unreadable: ${redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
  }
}

function retainedQuota(raw: unknown, now: number): StoredAccountQuota | undefined {
  const quota = raw as StoredAccountQuota | null | undefined;
  if (!quota || typeof quota !== "object" || typeof quota.updatedAt !== "number") return undefined;
  if (now - quota.updatedAt > QUOTA_DISK_MAX_AGE_MS) return undefined;
  return withoutRetiredCodexQuota(quota) ?? undefined;
}

/** Bounded legacy read: invalid data imports nothing (as the old reader ignored it); an I/O failure throws. */
function readLegacyQuotaSnapshot(path: string): LegacyQuotaRead {
  let text: string;
  try {
    text = readQuotaCacheBounded(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    if (error instanceof LegacyQuotaCacheInvalidError || code === "EISDIR" || code === "ELOOP") return { kind: "invalid" };
    throw error;
  }
  let parsed: QuotaDiskFile;
  try { parsed = JSON.parse(text) as QuotaDiskFile; } catch { return { kind: "invalid" }; }
  return parsed && parsed.version === 1 && parsed.quotas && typeof parsed.quotas === "object"
    ? { kind: "snapshot", snapshot: parsed } : { kind: "invalid" };
}

/**
 * Drain everything dirty into one batch. A batch that fails to commit is not requeued: the next one
 * is a full replacement of the shadow (`shadowNeedsFullSync`), so nothing recorded since can be lost.
 */
function collectQuotaChanges(now = Date.now()): QuotaStoreChanges {
  const quotaUpserts: QuotaRow[] = [];
  const quotaDeletes: string[] = [];
  if (shadowNeedsFullSync) {
    shadowNeedsFullSync = false;
    dirtyQuotaAccounts.clear();
    quotaHistory.discardChanges();
    const accounts = new Set(accountQuota.keys());
    if (mainPolicyQuota) accounts.add(MAIN_CODEX_ACCOUNT_ID);
    for (const accountId of accounts) {
      const quota = accountQuota.get(accountId);
      const policy = accountId === MAIN_CODEX_ACCOUNT_ID ? mainPolicyQuota : null;
      quotaUpserts.push({ accountId, quotaJson: quota ? JSON.stringify(quota) : null, mainPolicyJson: policy ? JSON.stringify(policy) : null });
    }
    return { replaceAll: true, ...storeGuard(), quotaUpserts, quotaDeletes, sampleInserts: quotaHistory.allRows(now), sampleDeletes: [] };
  }
  for (const accountId of dirtyQuotaAccounts) {
    const quota = accountQuota.get(accountId);
    const policy = accountId === MAIN_CODEX_ACCOUNT_ID ? mainPolicyQuota : null;
    if (!quota && !policy) quotaDeletes.push(accountId);
    else quotaUpserts.push({ accountId, quotaJson: quota ? JSON.stringify(quota) : null, mainPolicyJson: policy ? JSON.stringify(policy) : null });
  }
  dirtyQuotaAccounts.clear();
  const history = quotaHistory.takeChanges(now);
  return { ...storeGuard(), quotaUpserts, quotaDeletes, sampleInserts: history.inserts, sampleDeletes: history.deletes };
}

/** An owned commit was acknowledged: count it, and keep the high-water mark outside the database current. */
function noteOwnedCommit(dir: string, durable: boolean): void {
  if (!ownedStore) return;
  ownedStore.commitSeq += 1;
  // The import commit synced its log (FULL), so it is already on disk; every other commit is not until a checkpoint says so.
  if (durable) ownedStore.durableCommitSeq = ownedStore.commitSeq;
  const now = performance.now();
  if (highWaterCheckpointAt !== undefined && now - highWaterCheckpointAt < HIGH_WATER_INTERVAL_MS) return;
  if (!durable) {
    if (ownedStore.durableCommitSeq === ownedStore.commitSeq && lastWrittenHighWaterSeq === ownedStore.commitSeq) return;
    requestDurableHighWater(dir);
    return;
  }
  scheduleDurableHighWater(dir);
}

function scheduleDurableHighWater(dir: string): void {
  highWaterCheckpointAt = performance.now();
  const targetSeq = ownedStore?.durableCommitSeq;
  scheduleHighWater(dir, currentDurableHighWater, {
    onWritten: () => { if (targetSeq !== undefined) lastWrittenHighWaterSeq = Math.max(lastWrittenHighWaterSeq ?? -1, targetSeq); },
    onFailed: warnHighWaterNotWritten,
  });
}

function currentDurableHighWater(): { storeId: string; commitSeq: number } | undefined {
  return ownedStore?.durableCommitSeq === undefined ? undefined : { storeId: ownedStore.storeId, commitSeq: ownedStore.durableCommitSeq };
}

/**
 * The mark is written from the sequence a checkpoint proved durable, never from the acknowledged count: under
 * synchronous=NORMAL a power loss can drop commits the count already includes, which would leave the mark
 * ahead of the database and read as a restored backup. A checkpoint that does not cover the whole log keeps the previous mark.
 * Runs on the store's worker beside the commits, off the acknowledgement path.
 */
function requestDurableHighWater(dir: string): Promise<void> {
  if (highWaterCheckpointInFlight) return Promise.resolve();
  const store = ownedStore;
  if (!store) return Promise.resolve();
  highWaterCheckpointInFlight = true;
  highWaterCheckpointAt = performance.now();
  highWaterCheckpointRun = runQuotaStoreRequest({ op: "checkpoint", dir }).then((reply) => {
    if (reply.durableCommitSeq === undefined || ownedStore !== store) return;
    if (reply.durableCommitSeq <= (store.durableCommitSeq ?? -1) && lastWrittenHighWaterSeq === reply.durableCommitSeq) return;
    store.durableCommitSeq = Math.max(store.durableCommitSeq ?? -1, reply.durableCommitSeq);
    scheduleDurableHighWater(dir);
  }).catch(warnHighWaterNotWritten).finally(() => { highWaterCheckpointInFlight = false; });
  return highWaterCheckpointRun;
}

function warnHighWaterNotWritten(error: unknown): void {
  // The mark only narrows what a restore can slip past; the next commit tries again.
  console.warn(`[codex-quota] quota high-water mark not written: ${redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
}

/** Synchronous, for the owner marker's landing and shutdown, where the caller needs the mark on disk before it continues. */
function writeHighWaterNow(dir: string): void {
  if (!ownedStore) return;
  const target = currentDurableHighWater();
  if (!target) return;
  supersedeHighWater();
  try { writeHighWater(dir, target.storeId, target.commitSeq); } catch (error) {
    warnHighWaterNotWritten(error);
  }
}

/** Write the owner marker the import is owed. Failure pauses saves, holds, and retries on the ownership tick until it lands. */
function writePendingMarker(dir: string): boolean {
  if (!ownedStore) return false;
  try {
    writeOwnerMarker(dir, { owner: "sqlite", storeId: ownedStore.storeId, generation: ownedStore.generation });
  } catch (error) {
    storeWritesPaused = true;
    holdOwnership(`the import committed but the ownership marker could not be written (${redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 120)}); retrying`);
    if (!markerRetryTimer) {
      markerRetryTimer = setTimeout(() => {
        markerRetryTimer = null;
        if (markerWritePending) landPendingMarker(getConfigDir());
      }, QUOTA_OWNERSHIP_RETRY_MS);
      (markerRetryTimer as { unref?: () => void }).unref?.();
    }
    return false;
  }
  markerWritePending = false;
  writeHighWaterNow(dir);
  return true;
}

/** Retry the owed marker now; once it lands the hold lifts and any clear-all that arrived during the hold is applied to the store first. */
function landPendingMarker(dir: string): boolean {
  if (!writePendingMarker(dir)) return false;
  storeWritesPaused = false;
  ownershipHold = undefined;
  ownershipHoldLoggedAt = undefined;
  startupCommitAcknowledged = true;
  if (clearAfterMarker && ownedStore) {
    clearAfterMarker = false;
    const storeId = ownedStore.storeId;
    pendingClearDirs.add(dir);
    persistWrite = persistWrite.then(() => wipeQuotaStoreWithRetry({ op: "commit", dir, changes: { replaceAll: true, expectStoreId: storeId, quotaUpserts: [], quotaDeletes: [], sampleInserts: [], sampleDeletes: [] } })).catch((error) => {
      console.warn(`[codex-quota] quota store could not be cleared: ${redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
    }).finally(() => { pendingClearDirs.delete(dir); });
  }
  schedulePersistAccountQuotas();
  return true;
}

function hasUnpersistedQuotaState(): boolean {
  return dirtyQuotaAccounts.size > 0 || quotaHistory.hasChanges() || legacySnapshotStale || shadowNeedsFullSync;
}

function schedulePersistAccountQuotas(minDelayMs = 0): void {
  if (storeWritesPaused) return;
  const now = performance.now();
  persistStartedAt ??= now;
  const delay = Math.max(minDelayMs, Math.min(QUOTA_PERSIST_DEBOUNCE_MS,
    QUOTA_PERSIST_MAX_DEFERRAL_MS - (now - persistStartedAt)));
  if (persistTimer) clearTimeout(persistTimer);
  const fire = () => {
    persistTimer = null;
    pendingPersistFire = null;
    persistStartedAt = null;
    // Admitted after an overlapping optional config-root ACL flight (#7815); the batch is
    // taken inside the callback, and a timed-out admission skips this best-effort write.
    const dir = getConfigDir();
    const generation = persistGeneration;
    // A slot left by an earlier clear generation is not shared: this write queues behind the wipe, not ahead of it.
    const alreadyQueued = queuedPersist !== undefined && queuedPersist.generation === generation;
    const run = () => {
      let capturedTouchDir = coalescedCodexTouchDir;
      let capturedTouchEpoch = coalescedCodexTouchEpoch;
      if (capturedTouchDir === dir) coalescedCodexTouchDir = null;
      let committed = false;
      const restoreCapturedTouch = () => {
        if (
          generation === persistGeneration
          && capturedTouchDir === dir
          && coalescedCodexTouchEpoch === capturedTouchEpoch
          && coalescedCodexTouchDir === null
        ) {
          coalescedCodexTouchDir = dir;
        }
      };
      return withConfigDirHardeningSettled(dir, () => {
        if (generation !== persistGeneration || storeWritesPaused) return;
        if (coalescedCodexTouchDir === dir) {
          capturedTouchDir = dir;
          capturedTouchEpoch = coalescedCodexTouchEpoch;
          coalescedCodexTouchDir = null;
        }
        const sqlite = quotaSqliteEnabled();
        if (!diskHydrated) hydrateAccountQuotasFromDisk(true);
        // An unread store, held ownership, or an unread legacy snapshot is never written over: this flush fails and the retry reads again.
        if (!diskHydrated) throw new Error("quota store has not been read yet");
        const changes = sqlite ? collectQuotaChanges() : undefined;
        const stored = changes && (changes.replaceAll || changes.quotaUpserts.length || changes.quotaDeletes.length || changes.sampleInserts.length || changes.sampleDeletes.length)
          ? runQuotaStoreRequest({ op: "commit", dir, changes }).then(() => {
            // Whatever a clear-all did meanwhile, a committed import is owed its marker: without it the next start is held.
            if (changes.identity && importMarkerPending && ownedStore) {
              importMarkerPending = false;
              markerWritePending = true;
            }
            if (changes.identity || changes.expectStoreId !== undefined) noteOwnedCommit(dir, changes.identity !== undefined);
            if (markerWritePending && !writePendingMarker(dir)) throw new Error("the import committed but its ownership marker could not be written");
            if (changes.replaceAll && generation === persistGeneration) {
              if (!startupCommitAcknowledged && quotaSqliteAuthority() && hydrationStartedAt !== undefined)
                console.info(`[codex-quota] store ready ${Math.round(performance.now() - hydrationStartedAt)} ms after startup read began`);
              startupCommitAcknowledged = true;
            }
          }).catch((error: unknown) => {
            // A batch from before a clear says nothing about the shadow of the state that followed it.
            if (generation === persistGeneration) shadowNeedsFullSync = true;
            throw error;
          })
          : undefined;
        let legacy: Promise<void> | undefined;
        // With authority the JSON is the rollback copy and is never written again.
        if (quotaSqliteAuthority()) committed = true;
        else try { legacy = writeLegacyQuotaSnapshot(dir, generation, () => { committed = true; }); } catch (error) { legacy = Promise.reject(error); }
        return Promise.allSettled([stored, legacy]).then((outcomes) => {
          for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
        });
      }).then(
        () => {
          if (!committed) restoreCapturedTouch();
        },
        (error) => {
          restoreCapturedTouch();
          throw error;
        },
      );
    };
    queuedPersist = { generation, run };
    if (!alreadyQueued) persistWrite = persistWrite.then(() => {
      const write = queuedPersist;
      if (write?.generation !== generation) return;
      queuedPersist = undefined;
      return write.run().then(() => { persistFailures = 0; });
    }).catch((error) => {
      const detail = redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 200);
      console.warn(`[codex-quota] quota snapshot persist failed: ${detail}`);
      // Nothing else would retry an idle failure: back off (capped) and flush the dirty state again.
      if (!quotaSqliteEnabled() && diskHydrated) return;
      persistFailures += 1;
      if (!persistTimer && hasUnpersistedQuotaState())
        schedulePersistAccountQuotas(Math.min(QUOTA_PERSIST_RETRY_CAP_MS, QUOTA_PERSIST_DEBOUNCE_MS * 2 ** persistFailures));
    });
  };
  pendingPersistFire = fire;
  persistTimer = setTimeout(fire, delay);
}

/**
 * The snapshot the previous image reads, rewritten in full for as long as a rollback has to stay
 * warm. Returns the in-flight write, or undefined when nothing needed writing.
 */
function writeLegacyQuotaSnapshot(dir: string, generation: number, onCommitted: () => void): Promise<void> | undefined {
  const path = join(dir, QUOTA_CACHE_FILENAME);
  const content = `${JSON.stringify(memorySnapshot())}\n`;
  if (lastPersistedContent?.dir === dir && lastPersistedContent.content === content) {
    onCommitted();
    return undefined;
  }
  legacySnapshotStale = true;
  // Windows needs a synchronous publication to exclude overlapping root ACL propagation.
  if (windowsHardeningApplies()) {
    atomicWriteFile(path, content);
    lastPersistedContent = { dir, content };
    legacySnapshotStale = false;
    onCommitted();
    return undefined;
  }
  return atomicWriteFileAsync(path, content, undefined, undefined, {
    atomicSyncRename: true,
    ownershipRoot: dir,
    shouldCommit: () => {
      const committed = generation === persistGeneration;
      if (committed) onCommitted();
      return committed;
    },
  }).then(() => {
    if (generation === persistGeneration) {
      lastPersistedContent = { dir, content };
      legacySnapshotStale = false;
    }
  });
}

/**
 * Shutdown flush: a snapshot whose debounce timer has not fired, or whose write is still in
 * flight, would otherwise be lost to the restart. Fires the pending timer now and waits for the
 * write, bounded so a wedged filesystem cannot hold the drain.
 */
export async function flushQuotaPersistence(boundMs = QUOTA_FLUSH_BOUND_MS, forceCoalesced = false): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    pendingPersistFire?.();
  } else if (queuedPersist === undefined && ((forceCoalesced && coalescedCodexTouchDir === getConfigDir()) || (persistFailures > 0 && hasUnpersistedQuotaState()))) {
    schedulePersistAccountQuotas();
    if (persistTimer) clearTimeout(persistTimer);
    pendingPersistFire?.();
  }
  if (!quotaSqliteEnabled()) return boundedSettle(persistWrite, boundMs);
  // With the store on, a final save that was not acknowledged is reported, never passed off as success.
  const storeBoundMs = Math.max(boundMs, QUOTA_STORE_SHUTDOWN_BOUND_MS);
  let acknowledged = await boundedAcknowledge(persistWrite, storeBoundMs);
  // A shutdown with the marker still owed makes one last attempt, so the next start loads instead of holding.
  // Landing it queues the clear-all wipe and a whole-state save: both run now and are awaited, because the
  // process exits next and a wipe without the save after it would lose what was learned since the clear.
  if (markerWritePending && quotaSqliteAuthority() && landPendingMarker(getConfigDir())) {
    if (persistTimer) clearTimeout(persistTimer);
    pendingPersistFire?.();
    acknowledged = await boundedAcknowledge(persistWrite, storeBoundMs);
  }
  if (acknowledged && quotaSqliteAuthority() && ownedStore && !exportedToJson && !markerWritePending) {
    // Prove the last commits durable first, then write the mark from that proof.
    const dir = getConfigDir();
    highWaterCheckpointInFlight = false;
    await boundedSettle(runQuotaStoreRequest({ op: "checkpoint", dir }).then((reply) => {
      if (reply.durableCommitSeq !== undefined && ownedStore) ownedStore.durableCommitSeq = Math.max(ownedStore.durableCommitSeq ?? 0, reply.durableCommitSeq);
    }, warnHighWaterNotWritten), boundMs);
    writeHighWaterNow(dir);
  }
  // An async high-water write still running (a superseded one is unlinking its temp) must finish before exit, or it leaves a temp file behind.
  await boundedSettle(settleHighWater(), boundMs);
  // The last commit is in: closing the write handle checkpoints the log, so the next start reads a settled database.
  await boundedSettle(closeQuotaStoreWorkerHandle(), boundMs);
  if (!acknowledged || persistFailures > 0) {
    const reason = acknowledged ? "the commit failed" : "the commit was not acknowledged in time";
    console.error(`[codex-quota] final quota save not stored: ${reason}`);
    throw new Error(`final quota save not stored: ${reason}`);
  }
}
registerOptionalAsyncFlushHook("codex-quota-cache", () => flushQuotaPersistence(QUOTA_FLUSH_BOUND_MS, true));

/** Test seam: drop the in-memory state as a restart does, leaving the store and its pending rows alone. */
export function restartQuotaCacheForTests(): void {
  accountQuota.clear();
  dirtyQuotaAccounts.clear();
  quotaHistory.clear();
  quotaHistory.discardChanges();
  lastPersistedCodexQuota.clear();
  mainPolicyQuota = null;
  diskHydrated = false;
  startupCommitAcknowledged = false;
  ownedStore = undefined;
  importMarkerPending = false;
  markerWritePending = false;
  clearAfterMarker = false;
  if (markerRetryTimer) clearTimeout(markerRetryTimer);
  markerRetryTimer = null;
  exportRetryable = false;
  exportInFlight = undefined;
  highWaterCheckpointAt = undefined;
  lastWrittenHighWaterSeq = undefined;
  highWaterCheckpointInFlight = false;
  supersedeHighWater();
  ownershipHold = undefined;
  ownershipHoldLoggedAt = undefined;
  storeWritesPaused = false;
  exportedToJson = false;
  hydrateRetryAt = 0;
  forgetPendingHydrationState();
}

export function getAccountQuota(accountId: string): StoredAccountQuota | null {
  hydrateAccountQuotasFromDisk();
  return accountQuota.get(accountId) ?? null;
}

/** No physical-auth reads; unrelated legacy quota consumers cannot mutate this evidence. */
export function getMainPolicyQuota(): StoredAccountQuota | null {
  hydrateAccountQuotasFromDisk();
  if (!mainPolicyQuota || mainPolicyQuota.identityKey !== getObservedMainQuotaIdentityKey()) return null;
  return structuredClone(mainPolicyQuota.quota);
}

/** An owned identity observation may retire legacy main quota only when its retained policy tag proves replacement. */
export function discardMismatchedMainQuota(): void {
  hydrateAccountQuotasFromDisk();
  const observedIdentity = getObservedMainQuotaIdentityKey();
  // Untagged/malformed snapshots and a matching identity retain their existing restrictions.
  if (observedIdentity !== undefined && mainPolicyQuota
    && mainPolicyQuota.identityKey !== observedIdentity) clearAccountQuota(MAIN_CODEX_ACCOUNT_ID);
}

export function listAccountQuotas(): IterableIterator<[string, StoredAccountQuota]> {
  hydrateAccountQuotasFromDisk();
  return accountQuota.entries();
}

/**
 * Tell the observer to drop the baseline for a row that was deliberately cleared.
 *
 * Queued on the same chain as observations so it cannot overtake an in-flight one and be
 * immediately re-established by it. Without this, reauth of a used account left the observer
 * holding the pre-clear percentages and the first fresh write fired a false surprise reset
 * (measured 91% -> 0%).
 */
function forgetCodexQuotaBaseline(accountId?: string): void {
  pendingObservation = pendingObservation
    .then(async () => {
      const observer = await import("../quota/reset-observer");
      observer.forgetQuotaBaseline({
        scope: "codex",
        ...(accountId !== undefined ? { accountKey: accountId } : {}),
      });
    })
    .catch(() => {
      // Best-effort; a failure can only cost a re-baseline.
    });
}

/** Clear stored quota, advisory decision evidence and history for one account, or for all accounts when no id is given. */
export function clearAccountQuota(accountId?: string): void {
  clearDecisionAccountQuotas("codex", accountId);
  if (!accountId || accountId === MAIN_CODEX_ACCOUNT_ID) clearDecisionAccountQuotas("codex-main");
  if (!accountId || accountId === MAIN_CODEX_ACCOUNT_ID) forgetMainAccountUsage();
  if (accountId) hydrateAccountQuotasFromDisk();
  quotaHistory.clear(accountId);
  if (accountId) {
    hydrateAccountQuotasFromDisk();
    accountQuota.delete(accountId);
    dirtyQuotaAccounts.add(accountId);
    lastPersistedCodexQuota.delete(accountId);
    if (!diskHydrated) clearedBeforeHydration.add(accountId);
    if (accountId === MAIN_CODEX_ACCOUNT_ID) { mainPolicyTouched = true; mainPolicyQuota = null; }
    schedulePersistAccountQuotas();
    forgetCodexQuotaBaseline(accountId);
    return;
  }
  accountQuota.clear();
  dirtyQuotaAccounts.clear();
  quotaHistory.discardChanges();
  lastPersistedCodexQuota.clear();
  coalescedCodexTouchDir = null;
  coalescedCodexTouchEpoch += 1;
  forgetCodexQuotaBaseline();
  mainPolicyQuota = null;
  diskHydrated = false;
  forgetPendingHydrationState();
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  pendingPersistFire = null;
  persistStartedAt = null;
  persistGeneration += 1;
  queuedPersist = undefined;
  lastPersistedContent = null;
  legacySnapshotStale = false;
  persistFailures = 0;
  hydrateRetryAt = 0;
  shadowNeedsFullSync = false;
  const dir = getConfigDir();
  const authority = quotaSqliteAuthority();
  // Held ownership, or a marker naming SQLite with authority off, means neither store may be touched.
  if (ownershipHold !== undefined || (!authority && !jsonMayWrite(dir))) {
    // Nothing is written while held, so the cleared state must still reach the store once the hold lifts.
    if (authority && markerWritePending) clearAfterMarker = true;
    shadowNeedsFullSync = quotaSqliteEnabled();
    return;
  }
  try {
    const legacy = join(dir, QUOTA_CACHE_FILENAME);
    // With authority the JSON is the rollback copy: never deleted or written.
    if (!authority && existsSync(legacy)) unlinkSync(legacy);
  } catch {
    // Best-effort; memory is already cleared.
  }
  if (quotaSqliteEnabled() && (authority || existsSync(quotaStorePath(dir)) || quotaStoreRequestInFlight(dir))) {
    // One transaction on the database thread, queued behind any flush already posted. Until it commits the
    // directory is not read back, so cleared rows cannot return to memory.
    shadowNeedsFullSync = true;
    pendingClearDirs.add(dir);
    persistWrite = persistWrite.then(() => authority ? clearOwnedStore(dir) : wipeQuotaStoreWithRetry({ op: "wipe", dir })).catch((error) => {
      const detail = redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 200);
      console.warn(`[codex-quota] quota store could not be cleared: ${detail}`);
    }).finally(() => { pendingClearDirs.delete(dir); });
  }
}

/**
 * Clear-all with authority on empties the store it owns in one transaction that proves the identity. A
 * first start that has not imported yet adopts an empty store instead, so the JSON can never be
 * imported over the clear. Held ownership clears nothing.
 */
async function clearOwnedStore(dir: string): Promise<void> {
  if (storeWritesPaused) return;
  const { ownership } = resolveOwnership(dir);
  const empty = { replaceAll: true as const, quotaUpserts: [], quotaDeletes: [], sampleInserts: [], sampleDeletes: [] };
  if (ownership.kind === "held") { holdOwnership(ownership.reason); return; }
  if (ownership.kind === "load") { await wipeQuotaStoreWithRetry({ op: "commit", dir, changes: { ...empty, expectStoreId: ownership.storeId } }); return; }
  if (ownership.kind !== "import") return;
  const identity = newStoreIdentity();
  await wipeQuotaStoreWithRetry({ op: "commit", dir, changes: { ...empty, identity } });
  // The identity is committed: the marker is owed, with the same hold and in-place retry as an import's.
  ownedStore = { ...identity, commitSeq: 1, durableCommitSeq: 1 };
  importMarkerPending = false;
  markerWritePending = true;
  writePendingMarker(dir);
}

const QUOTA_WIPE_ATTEMPTS = 3;
async function wipeQuotaStoreWithRetry(request: Parameters<typeof runQuotaStoreRequest>[0]): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runQuotaStoreRequest(request);
      return;
    } catch (error) {
      if (attempt >= QUOTA_WIPE_ATTEMPTS) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 250 * 4 ** (attempt - 1)));
    }
  }
}

export function reconcileCodexQuotaAccounts(context: GenerationContext): number {
  if (context.generation <= lastReconciledGeneration) return 0;
  hydrateAccountQuotasFromDisk();
  let removed = quotaHistory.reconcile(context.codexAccountIds);
  for (const accountId of accountQuota.keys()) {
    if (context.codexAccountIds.has(accountId)) continue;
    accountQuota.delete(accountId);
    dirtyQuotaAccounts.add(accountId);
    lastPersistedCodexQuota.delete(accountId);
    removed += 1;
  }
  if (!diskHydrated) rosterBeforeHydration = new Set(context.codexAccountIds);
  liveAccountIds = new Set(context.codexAccountIds);
  lastReconciledGeneration = context.generation;
  if (removed > 0) schedulePersistAccountQuotas();
  return removed;
}



export interface QuotaObservationEvidence {
  writer: PoolQuotaWriter;
  observedAt: number;
  source: "wham" | "response-header";
  raw: Omit<StoredAccountQuota, "updatedAt">;
}


function historyWindows(quota: Omit<StoredAccountQuota, "updatedAt">): QuotaHistoryWindow[] {
  const windows: QuotaHistoryWindow[] = [];
  for (const window of ["short", "weekly", "monthly"] as const) {
    const percent = quota[`${window}Percent`];
    const reset = quota[`${window}ResetAt`];
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    windows.push({ family: "account", window, usedPercent: percent,
      ...(typeof reset === "number" && Number.isFinite(reset) && reset >= 0 ? { resetAtMs: resetAtToMs(reset) } : {}),
      ...(window === "short" && quota.shortWindowSeconds ? { windowSeconds: quota.shortWindowSeconds } : {}),
      ...(window === "monthly" && quota.monthlyIsPrimaryWindow ? { monthlyIsPrimaryWindow: true } : {}),
    });
  }
  // No observation path emits retired Spark custom windows any more: the header parser refuses the
  // retired model and the WHAM parser no longer derives its family, so recording one here could only
  // resurrect evidence `withoutRetiredCodexQuota` tombstones on the way in. The `spark` family stays
  // in the history schema so samples already persisted by older builds still parse.
  return windows;
}


/** Cached pool observations only. An unavailable identity never authorizes publication or deletion. */
export function getAccountQuotaHistory(accountId: string, limit: number = QUOTA_HISTORY_LIMITS.perAccount) {
  hydrateAccountQuotasFromDisk();
  const result = quotaHistory.read(accountId, poolQuotaHistoryIdentity(accountId), Date.now(), limit);
  return { observations: result.samples.map(({ credentialGeneration: _generation, ...sample }) => sample),
    truncated: result.truncated, retention: { maxObservations: QUOTA_HISTORY_LIMITS.perAccount, maxAgeDays: 30 } };
}

/**
 * Where the newest stored reading for a pool account came from (a WHAM usage body or upstream
 * response headers), or undefined when no current history exists. Read-only: unlike
 * `getAccountQuotaHistory` it never prunes or clears a mismatched bucket.
 */
export function latestCodexQuotaObservationSource(accountId: string): "wham" | "response-header" | undefined {
  hydrateAccountQuotasFromDisk();
  return quotaHistory.peekLatestSource(accountId, poolQuotaHistoryIdentity(accountId));
}

/**
 * Live weekly windows the current credential generation has reported in contradiction (#8574),
 * read from the cached history only. Display evidence: admission, routing and credit consent
 * never read it.
 *
 * The caller passes the account's credential record, normally one entry of a single store
 * snapshot, so a roster listing costs no store read per account. The history is peeked, never
 * pruned or cleared, because a passive read (`/api/quota-pool`) reaches this.
 */
export function getAccountWeeklyQuotaConflicts(
  accountId: string,
  record: CodexAccountCredentialRecord | null | undefined,
  now = Date.now(),
): WeeklyWindowConflict[] {
  hydrateAccountQuotasFromDisk();
  const identity = poolQuotaHistoryIdentityOf(record);
  if (!identity || !record) return [];
  return detectWeeklyWindowConflicts(quotaHistory.peekSamples(accountId, identity), record.generation, now);
}
