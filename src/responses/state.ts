import { noteUpstreamHistory, recordExpandedHistory, isCompleteResponseTranscript, legacyResponseIssuer } from "./state/body-policy";
export { previousResponseReplayPrefixLength, previousResponseRestoredPrefixLength, copyPreviousResponseReplayProvenance } from "./state/body-policy";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { stat as statPromise } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFileAsync, getConfigDir, resolveWriteTarget } from "../config";
import { configuredAppOwnedMemoryBudgetBytes, enforceAppOwnedMemoryBudgetIfNeeded, type RetainedStoreSnapshot } from "../lib/app-owned-memory";
import { isValidProviderContinuationOwner } from "./provider-continuation";
import type { OcxProviderContinuationOwner, OcxProviderContinuationState } from "../types";
import {
  deleteResponseSpill, inspectResponseSpillDir, inspectResponseSpillDirAsync, noteStubSwapForTest, prospectiveResponseSpillBytes,
  readResponseSpill, readResponseSpillAsync, recoverOrphanedResponseSpills, resetPeriodicSpillSweepCursorForTests,
  responseSpillDirectory, responseSpillPayloadCap, sweepOrphanedResponseSpillsPeriodically,
  type ResponseSpillDirInspection, type ResponseSpillReadResult, type ResponseSpillRef,
} from "./spill-store";
import { collectReferencedSpillFileNames, snapshotReferencedSpillFileNames, snapshotReferencedSpillFileNamesAsync } from "./state/spill-inspect";
import { selectSnapshotEntries, snapshotPayload } from "./state/snapshot-select";
import { clientCarriedPrefixLength, providerIssuedIdentity } from "./state/replay-fingerprint";
import { hasPendingClientToolCall, allowsUnforcedStoreFalseReplay } from "./state/unforced-store-false";
import { computeResponseStateMetrics, type ResponseStateMetrics } from "./state/metrics";
export type { ResponseStateMetrics } from "./state/metrics";
export type { ResponseStateTempRecoveryResult, ResponseStateTempRecoveryOptions } from "./state/temp-recovery";
export type { ResponseSpillDirInspection } from "./spill-store";
export { recoverStaleResponseStateTemps, reclaimAbandonedResponseStateTemps, inspectAbandonedResponseStateTemps, sweepAbandonedResponseStateTemps } from "./state/temp-recovery";
import { recoverStaleResponseStateTemps } from "./state/temp-recovery";
export type { ResponseSpillWriteFailureCode, ResponseSpillWriteStatus, ResponseSpillWriteFailureOrigin } from "./state/spill-failure";
export { responseAdmissionCountersForTests } from "./state/spill-failure";
import { admissionCounters, resetSpillCountersForTests, spillCounters, spillWriteHealth } from "./state/spill-failure";
import { loadSnapshotEntry } from "./state/snapshot-codec";
import { isBodyNonPersistable } from "./state/body-policy";
export { isBodyNonPersistable, markBodyNonPersistable } from "./state/body-policy";
export { flushPendingResponseSpillsForTests, awaitResponseSpillPublicationTailForTests, pendingResponseSpillMetricsForTests, setResponseSpillShutdownBudgetForTests, setResponseSpillAsyncAclAttemptBudgetForTests, setResponseSpillShutdownTerminalizationPassLimitForTests } from "./state/spill-queue";
import {
  armSpillQueueDemotionDrainCeiling, bindSpillQueueStore, cancelPendingResponseSpill, clearSpillQueueDemotionDrainCeiling,
  drainResponseSpillPublications, queuePendingResponseSpill, replaceWithPendingResponseSpill, resetSpillQueueForTests,
  spillQueueAccounting, spillQueueHoldsResidentCandidate, spillQueuePendingBytes, spillQueueReferencedSpillFileNames,
  spillQueueResidentCandidates, spillQueueShouldDeferDemotion, spillQueueSupersededSpillFor,
} from "./state/spill-queue";

const MAX_STORED_RESPONSES = 1_000;
/**
 * Retention for locally replayed continuation state.
 *
 * A Codex client chained by `previous_response_id` sends ONLY the new turn and expects this
 * process to hold everything before it, so this constant is the practical memory span of every
 * conversation that does not go to the canonical ChatGPT backend. At the original one hour, a
 * session resumed after lunch expanded to nothing and the delta — one user line — was all the
 * provider ever saw, which reads to the operator as the model losing the conversation.
 *
 * A day is safe to hold because retention is no longer what bounds this store: the resident cap
 * (MAX_STORED_RESPONSE_BYTES), the spill ceiling (MAX_SPILLED_RESPONSE_BYTES) and the entry count
 * all evict oldest-first, and every turn re-stores the whole chain under a fresh id, so the live
 * conversation is the last thing any of those three caps would drop. Raising the TTL therefore
 * moves eviction from the clock to those budgets rather than growing the ceiling.
 */
export const RESPONSE_TTL_MS = 24 * 60 * 60 * 1_000;
const SNAPSHOT_DEBOUNCE_MS = 2_000;
const SNAPSHOT_DEBOUNCE_SCALE_FROM_BYTES = 1 * 1024 * 1024;
const SNAPSHOT_DEBOUNCE_PER_EXTRA_MIB_MS = 21_500;
/** Continuation state is read only on restart and graceful shutdown flushes synchronously,
 *  so a 5-minute ceiling bounds hard-kill exposure while cutting 24 MiB snapshot write amplification 10x. */
const SNAPSHOT_DEBOUNCE_MAX_MS = 300_000;
/** In-memory high-water byte cap across all entries. Forced store:false retention (kiro/cursor
 * continuation chains) stores the full expanded input each turn — ~quadratic bytes per chain —
 * so a count cap alone cannot bound memory. Oldest-first eviction applies past this mark. */
export const MAX_STORED_RESPONSE_BYTES = 64 * 1024 * 1024;
/**
 * Aggregate ceiling for the durable spill directory: the disk-side counterpart to
 * the RAM ceiling above. Without it the spilled set is bounded only per-file
 * (MAX_RESPONSE_SPILL_PAYLOAD_BYTES, 256 MiB) and per-entry (MAX_STORED_RESPONSES,
 * 1000), whose product is 250 GiB — larger than the disk of any host this runs on.
 * The only effective bound was therefore RESPONSE_TTL_MS, which makes disk use a
 * function of client request rate rather than of anything this process controls.
 *
 * Measured on one macOS host, 2026-08-30: a client spilling ~150 MB payloads at
 * ~1.4/min held 6.8 GB after 44 minutes, still climbing toward the ~12 GB an
 * hour-long window implies, and filled the volume. Retention itself was correct
 * throughout — the TTL evicted that whole cohort an hour later — so what was
 * missing is a budget, not a sweep.
 *
 * 1 GiB comes from the same sample (n=31), whose spilled sizes are strongly
 * bimodal: median 1.1 MiB against a p90 of 198.7 MiB, near the per-file ceiling.
 * At that median the count cap and this ceiling bind within 8% of each other
 * (1000 x 1.1 MiB = 1.07 GiB), so ordinary traffic sees no eviction it would not
 * already have seen and only the large tail is cut. Erring small is the safe
 * direction: too low costs a replay miss, an already-handled path surfaced as
 * previous_response_not_found, while too high costs the host's disk and every
 * unrelated process on it.
 */
export const MAX_SPILLED_RESPONSE_BYTES = 1024 * 1024 * 1024;
/** Legacy snapshot selection only. Spill demotion is governed solely by the RAM cap above. */
const SNAPSHOT_ENTRY_MAX_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_TOTAL_MAX_BYTES = 24 * 1024 * 1024;
/** Refuse-to-parse ceiling for an existing snapshot file (above the 24 MiB write
 * bound, so anything we wrote ourselves always loads; guards against externally
 * planted or pre-cap unbounded files being parsed whole). */
const SNAPSHOT_FILE_MAX_BYTES = 32 * 1024 * 1024;
const MAX_SNAPSHOT_REWRITE_ATTEMPTS = 4;
const RESPONSE_SPILL_SHUTDOWN_TERMINALIZATION_MAX_PASSES = MAX_STORED_RESPONSES + 1;

export interface ResidentResponseState {
  kind: "resident";
  createdAt: number;
  clientThreadId?: string;
  clientPrincipalId?: string;
  /** Unpacked items; stored entries hold `compressedItems` instead (read via readResidentItems). */
  items?: unknown[];
  compressedItems?: Uint8Array;
  compressedItemsBytes?: number;
  /** Index in `items` where provider output begins; see clientCarriedPrefixLength. */
  providerOutputStart?: number;
  providers?: OcxProviderContinuationState;
  selfContained?: boolean;
  unforcedStoreFalse?: boolean;
  /** Logical serialized JSON bytes, never the compressed size: every byte budget charges this. */
  sizeBytes: number;
}

export interface SpilledResponseState {
  kind: "spill";
  createdAt: number;
  clientThreadId?: string;
  clientPrincipalId?: string;
  /** Mirrors the spilled payload boundary so a spilled entry keeps its anchor. */
  providerOutputStart?: number;
  providers?: OcxProviderContinuationState;
  selfContained?: boolean;
  unforcedStoreFalse?: boolean;
  spill: ResponseSpillRef;
  sizeBytes: number;
}

export interface SpillFailedResponseState {
  kind: "spill-failed";
  createdAt: number;
  sizeBytes: number;
}

export type StoredResponseState = ResidentResponseState | SpilledResponseState | SpillFailedResponseState;
export type ResidentInput = Omit<ResidentResponseState, "kind" | "sizeBytes" | "items" | "compressedItems" | "compressedItemsBytes"> & { items: unknown[] };

export type PreviousResponseReplayFailure = {
  code: "previous_response_not_found";
  reason: "spill_missing" | "spill_corrupt" | "spill_failed" | "spill_too_large" | "scope_mismatch" | "owner_mismatch"
    /** Retryable: the spill could not be read right now, so its entry and file are kept. */
    | "read_unavailable";
};

const states = new Map<string, StoredResponseState>();
let storedResponseBytes = 0;
let residentResponseBytes = 0;
let spilledStateBytes = 0;
let pendingSpillUnlinkBytes = 0;
let oldestResidentId: string | undefined;
let oldestResidentAt: number | null = null;
let oldestCreatedAt: number | null = null;
let byteCapOverride: number | null = null;
let snapshotTotalCapOverride: number | null = null;
let stateRevision = 0;
/** Byte length and digest of the last snapshot actually written, for the
 *  identical-payload skip and the size-scaled debounce. The payload itself is not
 *  retained: at the 24 MiB bound that would double the snapshot's memory cost. */
interface CachedSnapshotStat { dev: bigint; ino: bigint; size: number; mtimeNs: bigint; ctimeNs: bigint; writtenAt: number }
let lastSnapshotBytes = 0;
let lastSnapshotDigest: string | null = null;
// The resolved file the digest above describes. Keeping it means a config-dir
// change or a retargeted symlink is a miss rather than a false "unchanged".
let lastSnapshotTarget: string | null = null;
let lastSnapshotStat: CachedSnapshotStat | null = null;
let lastSnapshotSpillRefs: Set<string> | null = null;

function captureSnapshotStat(path: string, writtenAt: number): CachedSnapshotStat | null {
  try {
    const s = statSync(path, { bigint: true });
    return { dev: s.dev, ino: s.ino, size: Number(s.size), mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs, writtenAt };
  } catch {
    return null;
  }
}

/**
 * Is the snapshot on disk still byte-for-byte what we last wrote?
 *
 * The cached digest proves what this process wrote, not what is there now. Size and
 * owner-only mode are checked first; when inode + timestamps still match a write at least
 * 1 s old (avoiding coarse-tick same-second overwrite races), skip the 24 MiB file read.
 */
async function snapshotOnDiskMatches(path: string, payload: string, payloadBytes: number): Promise<boolean> {
  try {
    const stat = statSync(path, { bigint: true });
    if (Number(stat.size) !== payloadBytes) return false;
    if (process.platform !== "win32" && (Number(stat.mode) & 0o777) !== 0o600) return false;
    if (
      lastSnapshotStat !== null
      && Date.now() - lastSnapshotStat.writtenAt >= 1_000
      && stat.dev === lastSnapshotStat.dev
      && stat.ino === lastSnapshotStat.ino
      && stat.mtimeNs === lastSnapshotStat.mtimeNs
      && stat.ctimeNs === lastSnapshotStat.ctimeNs
    ) {
      return true;
    }
    return await Bun.file(path).text() === payload;
  } catch {
    return false;
  }
}
let replayScopeMismatchDrops = 0;

// Superseded spill generations awaiting a durable snapshot before unlink
// (review C1-1: unlinking at swap time races a crash against the debounced
// snapshot — the reloaded OLD stub would point at a deleted file).
const pendingSpillUnlinks: ResponseSpillRef[] = [];
// The queue itself must stay bounded (review C2-2: repeated replacements with
// a persistently failing snapshot write would otherwise grow it without
// limit). Beyond the cap the OLDEST superseded generation is unlinked
// immediately: the accepted worst case is that a crash inside that window
// reloads a stub whose file is gone, which fails replay with the explicit
// structured 400 — bounded-loss, never silent corruption or unbounded disk.
const PENDING_SPILL_UNLINKS_MAX = 128;


function deferSpillUnlink(ref: ResponseSpillRef): void {
  pendingSpillUnlinks.push(ref);
  pendingSpillUnlinkBytes += ref.payloadBytes;
  while (pendingSpillUnlinks.length > PENDING_SPILL_UNLINKS_MAX) {
    const evicted = pendingSpillUnlinks.shift()!;
    pendingSpillUnlinkBytes = Math.max(0, pendingSpillUnlinkBytes - evicted.payloadBytes);
    deleteResponseSpill(evicted);
  }
}

function takeOldestPendingSpillUnlink(): ResponseSpillRef | undefined {
  const ref = pendingSpillUnlinks.shift();
  if (ref) pendingSpillUnlinkBytes = Math.max(0, pendingSpillUnlinkBytes - ref.payloadBytes);
  return ref;
}

function deferSupersededSpill(ref: ResponseSpillRef | undefined): void {
  if (ref) deferSpillUnlink(ref);
}


function byteCap(): number {
  return byteCapOverride ?? Math.max(MAX_STORED_RESPONSE_BYTES, Math.floor(configuredAppOwnedMemoryBudgetBytes() / 4));
}

/** Test-only: lower/restore the in-memory byte cap (null restores the default). */
export function setResponseStateByteCapForTests(bytes: number | null): void {
  byteCapOverride = bytes;
}

function snapshotTotalBytes(): number {
  return snapshotTotalCapOverride ?? SNAPSHOT_TOTAL_MAX_BYTES;
}

/** Test-only: lower/restore the durable snapshot byte budget (null restores the default). */
export function setResponseStateSnapshotByteCapForTests(bytes: number | null): void {
  snapshotTotalCapOverride = bytes;
}

/** Test-only: current in-memory byte accounting (proves evictions release their bytes). */
export function getStoredResponseBytesForTests(): number {
  return storedResponseBytes;
}

let spillByteCapOverride: number | null = null;

function spillByteCap(): number {
  return spillByteCapOverride ?? MAX_SPILLED_RESPONSE_BYTES;
}

/**
 * O(1) live total of durable spill payloads maintained alongside `states` and
 * `pendingSpillUnlinks` across the few centralized map/unlink mutation helpers.
 */
function spilledResponseBytes(): number {
  return spilledStateBytes + pendingSpillUnlinkBytes;
}

/**
 * Accounted on-disk bytes: files that exist, plus the peak footprint of publications
 * already in flight.
 *
 * The cap is enforced against this rather than against `spilledResponseBytes()` alone,
 * because a publication that has not finished is still consuming the volume. On Windows
 * the gap between "queued" and "installed" is however long `icacls` takes, and the
 * measured incident this cap answers accumulated 6.8 GiB in 44 minutes.
 */
function accountedResponseSpillBytes(): number {
  // Superseded generations a pending job still owns are files on disk too. A same-id
  // replacement removes the old spill from `states` and hands its ref to the job, so
  // counting only `states` plus `pendingSpillUnlinks` loses it for the whole publication
  // — during a copy fallback that is old generation + new temp + new destination, three
  // envelopes priced as two.
  const accounting = spillQueueAccounting();
  return spilledResponseBytes() + accounting.reservedBytes + accounting.jobOwnedBytes
    + accounting.unreclaimableBytes;
}

/** Test-only: lower/restore the durable spill cap (null restores the default). */
export function setSpilledResponseByteCapForTests(bytes: number | null): void {
  spillByteCapOverride = bytes;
}

/** Test-only: current durable spill accounting (proves evictions unlink their files). */
export function getSpilledResponseBytesForTests(): number {
  return spilledResponseBytes();
}

/** Test-only: on-disk bytes plus in-flight publication reservations. */
export function getAccountedResponseSpillBytesForTests(): number {
  return accountedResponseSpillBytes();
}

import { encodeResidentItemsFrame, measureResidentItemsBytes, readResidentItems, readResidentItemsJson, serializedJsonBytes } from "./state/item-size";

function measureResidentEntry(id: string, entry: ResidentInput, ephemeral = false): ResidentResponseState | null {
  const envelopeBytes = serializedJsonBytes({
    responseId: id,
    createdAt: entry.createdAt,
    ...(entry.clientThreadId ? { clientThreadId: entry.clientThreadId } : {}),
    ...(entry.clientPrincipalId ? { clientPrincipalId: entry.clientPrincipalId } : {}),
    items: [],
    selfContained: entry.selfContained,
    ...(entry.providerOutputStart !== undefined ? { providerOutputStart: entry.providerOutputStart } : {}),
    ...(entry.providers ? { providers: entry.providers } : {}),
    ...(entry.unforcedStoreFalse ? { unforcedStoreFalse: entry.unforcedStoreFalse } : {}),
  });
  if (envelopeBytes === null) return null;
  if (ephemeral) {
    const itemsBytes = measureResidentItemsBytes(entry.items);
    return itemsBytes === null ? null : { kind: "resident", ...entry, sizeBytes: envelopeBytes - 2 + itemsBytes };
  }
  const frame = encodeResidentItemsFrame(entry.items);
  if (frame === null) return null;
  const { items: _items, ...metadata } = entry;
  return {
    kind: "resident",
    ...metadata,
    compressedItems: frame.compressedItems,
    compressedItemsBytes: frame.compressedItems.byteLength,
    sizeBytes: envelopeBytes - 2 + frame.itemsBytes,
  };
}

function recomputeOldestResident(): void {
  oldestResidentId = undefined;
  oldestResidentAt = null;
  for (const [id, state] of states) {
    if (state.kind !== "resident") continue;
    if (spillQueueHoldsResidentCandidate(id, state)) continue;
    if (oldestResidentAt !== null && state.createdAt >= oldestResidentAt) continue;
    oldestResidentId = id;
    oldestResidentAt = state.createdAt;
  }
}

function replaceMapEntry(id: string, next: StoredResponseState, expected?: StoredResponseState): boolean {
  const existing = states.get(id);
  if (expected && existing !== expected) return false;
  if (existing) {
    storedResponseBytes -= existing.sizeBytes;
    if (existing.kind === "resident") residentResponseBytes -= existing.sizeBytes;
    else if (existing.kind === "spill") spilledStateBytes -= existing.spill.payloadBytes;
    if (oldestCreatedAt !== null && existing.createdAt === oldestCreatedAt) oldestCreatedAt = null;
    states.delete(id);
  }
  storedResponseBytes += next.sizeBytes;
  if (next.kind === "resident") residentResponseBytes += next.sizeBytes;
  else if (next.kind === "spill") spilledStateBytes += next.spill.payloadBytes;
  if (storedResponseBytes < 0) storedResponseBytes = 0;
  if (residentResponseBytes < 0) residentResponseBytes = 0;
  if (spilledStateBytes < 0) spilledStateBytes = 0;
  states.set(id, next);
  if (states.size === 1) {
    oldestCreatedAt = next.createdAt;
  } else if (oldestCreatedAt !== null && next.createdAt < oldestCreatedAt) {
    oldestCreatedAt = next.createdAt;
  }
  if (oldestResidentId === id) {
    recomputeOldestResident();
  } else if (next.kind === "resident" && (oldestResidentAt === null || next.createdAt < oldestResidentAt)) {
    oldestResidentId = id;
    oldestResidentAt = next.createdAt;
  }
  stateRevision += 1;
  return true;
}

function stubSize(id: string, entry: Omit<SpilledResponseState, "sizeBytes">): number {
  return serializedJsonBytes({ responseId: id, ...entry }) ?? 0;
}

function tombstone(id: string, createdAt: number): SpillFailedResponseState {
  const base = { kind: "spill-failed" as const, createdAt };
  return { ...base, sizeBytes: serializedJsonBytes({ responseId: id, ...base }) ?? 0 };
}

function deleteOwnedSpills(entry: StoredResponseState): void {
  if (entry.kind === "spill") deleteResponseSpill(entry.spill);
}

/** The ONLY deletion point: TTL, count, byte, and explicit deletes all route here. */
function deleteEntry(id: string, options: { deleteSpill?: boolean } = {}): void {
  const existing = states.get(id);
  if (!existing) return;
  const supersededSpill = cancelPendingResponseSpill(id);
  storedResponseBytes -= existing.sizeBytes;
  if (existing.kind === "resident") residentResponseBytes -= existing.sizeBytes;
  else if (existing.kind === "spill") spilledStateBytes -= existing.spill.payloadBytes;
  if (storedResponseBytes < 0) storedResponseBytes = 0;
  if (residentResponseBytes < 0) residentResponseBytes = 0;
  if (spilledStateBytes < 0) spilledStateBytes = 0;
  states.delete(id);
  if (states.size === 0 || (oldestCreatedAt !== null && existing.createdAt === oldestCreatedAt)) {
    oldestCreatedAt = null;
  }
  if (oldestResidentId === id) recomputeOldestResident();
  stateRevision += 1;
  if (options.deleteSpill !== false) deleteOwnedSpills(existing);
  if (options.deleteSpill !== false && supersededSpill) deleteResponseSpill(supersededSpill);
}

function replaceWithSpillFailure(
  id: string,
  expected?: StoredResponseState,
  options: { deferSpillUnlink?: boolean } = {},
): void {
  const existing = states.get(id);
  if (expected && existing !== expected) return;
  const failed = tombstone(id, expected?.createdAt ?? existing?.createdAt ?? now());
  if (replaceMapEntry(id, failed, expected) && existing) {
    if (options.deferSpillUnlink && existing.kind === "spill") {
      // Crash consistency: the durable snapshot still references this generation
      // until the tombstone itself is durable — queue the unlink for the next stable persist.
      deferSpillUnlink(existing.spill);
    } else {
      deleteOwnedSpills(existing);
    }
  }
}

function replaceEntryWithTombstone(id: string, expected?: StoredResponseState): void {
  const superseded = cancelPendingResponseSpill(id);
  replaceWithSpillFailure(id, expected, { deferSpillUnlink: true });
  if (superseded) deferSpillUnlink(superseded);
}

function swapResidentForSpill(id: string, expected: ResidentResponseState, ref: ResponseSpillRef): boolean {
  const base: Omit<SpilledResponseState, "sizeBytes"> = {
    kind: "spill",
    createdAt: expected.createdAt,
    ...(expected.clientThreadId ? { clientThreadId: expected.clientThreadId } : {}),
    ...(expected.clientPrincipalId ? { clientPrincipalId: expected.clientPrincipalId } : {}),
    ...(expected.providerOutputStart !== undefined ? { providerOutputStart: expected.providerOutputStart } : {}),
    ...(expected.providers ? { providers: expected.providers } : {}),
    selfContained: expected.selfContained,
    ...(expected.unforcedStoreFalse ? { unforcedStoreFalse: expected.unforcedStoreFalse } : {}),
    spill: ref,
  };
  const next: SpilledResponseState = { ...base, sizeBytes: stubSize(id, base) };
  if (!replaceMapEntry(id, next, expected)) {
    deleteResponseSpill(ref);
    return false;
  }
  noteStubSwapForTest();
  return true;
}

function exceedsSpillCap(id: string, candidate: ResidentResponseState, cap: number): boolean {
  // selfContained is snapshot metadata, not part of the versioned spill envelope.
  const payloadBase = candidate.sizeBytes - (candidate.selfContained === undefined ? 0 : Buffer.byteLength(`,"selfContained":${candidate.selfContained}`));
  if (payloadBase > cap) return true;
  // The fresh resident frame only needs decoding when the spill envelope could decide the fit.
  if (!(payloadBase + 16 > cap)) return false;
  const spillInput = candidate.compressedItems && !Array.isArray(candidate.items)
    ? { ...candidate, items: undefined, itemsJson: readResidentItemsJson(candidate) }
    : { ...candidate, items: candidate.items ?? [] };
  return (prospectiveResponseSpillBytes(id, spillInput) ?? Infinity) > cap;
}

// Live writes and oversized snapshot rows use the same spill-ceiling decision.
function admitCandidateToSpill(
  id: string,
  candidate: ResidentResponseState,
  expected: StoredResponseState | undefined,
  exceedsResidentCap: boolean,
): boolean {
  if (exceedsSpillCap(id, candidate, responseSpillPayloadCap())) {
    admissionCounters.oversizedDrops += 1;
    replaceEntryWithTombstone(id, expected);
    return true;
  }
  if (!exceedsResidentCap) return false;
  // Install only the durable stub so the oversized candidate cannot demote unrelated residents.
  replaceWithPendingResponseSpill(id, candidate, expected, { directAdmission: true });
  return true;
}

function setResidentEntry(id: string, entry: ResidentInput): void {
  const expected = states.get(id);
  const candidate = measureResidentEntry(id, entry);
  if (!candidate) {
    replaceEntryWithTombstone(id, expected);
    // A tombstone is tiny but still resident state: the hard-cap invariant
    // must hold on EVERY mutation path (review C2-1 — with a test cap below
    // tombstone size, skipping the prune leaves the store over cap).
    pruneResponses();
    return;
  }
  if (admitCandidateToSpill(id, candidate, expected, candidate.sizeBytes > byteCap())) {
    pruneResponses();
    return;
  }
  if (expected?.kind === "spill" || spillQueueSupersededSpillFor(id)) {
    replaceWithPendingResponseSpill(id, candidate, expected);
  } else {
    cancelPendingResponseSpill(id);
    if (!replaceMapEntry(id, candidate, expected)) return;
  }
  pruneResponses();
}

bindSpillQueueStore({
  swapResidentForSpill,
  replaceWithSpillFailure,
  deleteEntry,
  deferSupersededSpill,
  replaceMapEntry,
  currentEntry: (id: string) => states.get(id),
  residentEntries: () => [...states],
  recomputeOldestResident,
  schedulePersist,
  pruneResponses,
  accountedResponseSpillBytes,
  spillByteCap,
  enforceSpilledResponseBudget,
  terminalizationMaxPasses: () => RESPONSE_SPILL_SHUTDOWN_TERMINALIZATION_MAX_PASSES,
});

const replayFailures = new WeakMap<object, PreviousResponseReplayFailure>();
let loaded = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPersistPath: string | null = null;
/** Single-flight gate: overlapping response-state writes serialize (#612). */
let persistGate: Promise<void> = Promise.resolve();
let persistAttemptHookForTests: (() => void) | null = null;

function now(): number {
  return Date.now();
}

function snapshotPath(): string {
  return join(getConfigDir(), "responses-state.json");
}

/**
 * Best-effort disk snapshot so previous_response_id chains survive a proxy restart (the
 * dominant expansion-miss cause: an in-memory-only store dies with the process, and the next
 * chained turn then reaches the upstream as a naked delta). Load is lazy on first store access;
 * persistence is debounced + unref'd so the hot path never blocks and the process can exit.
 * Every disk failure is swallowed — the snapshot is a cache, not a source of truth.
 */
function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  const path = snapshotPath();
  // Atomic writes place their temp beside the RESOLVED target, so a symlinked
  // snapshot (dotfiles-managed config dir) strands temps in the link's real
  // directory where a scan of the literal config dir would never see them.
  // Both locations are swept; they collapse to one when nothing is symlinked.
  // resolveWriteTarget refuses a dangling link; snapshot loading stays independent.
  let resolvedDir = dirname(path);
  try {
    resolvedDir = dirname(resolveWriteTarget(path));
  } catch {
    /* unresolvable link: sweep the literal dir only */
  }
  for (const dir of new Set([dirname(path), resolvedDir])) {
    try {
      recoverStaleResponseStateTemps(dir);
    } catch {
      /* best-effort cleanup only; snapshot loading must remain independent */
    }
  }
  let snapshotUnreadable = false;
  try {
    if (existsSync(path)) {
      // Bound the read BEFORE parse: the 24 MiB write cap constrains snapshots
      // this process wrote, not a pre-existing oversized file. statSync follows
      // symlinks deliberately — readFileSync below follows them too, so the
      // size gate must measure the same target the read would.
      const stat = statSync(path);
      if (!stat.isFile()) {
        // Symlink to a FIFO/device (e.g. /dev/zero): reading would block or
        // return unbounded input. Only regular files are ever parsed.
        snapshotUnreadable = true;
      } else if (stat.size > SNAPSHOT_FILE_MAX_BYTES) {
        admissionCounters.snapshotOversizedRefusals += 1;
        snapshotUnreadable = true;
      } else {
        const raw = JSON.parse(readFileSync(path, "utf-8")) as { version?: unknown; states?: unknown };
        if ((raw.version === 1 || raw.version === 2) && Array.isArray(raw.states)) {
          const loadedSpills = new Set<string>();
          for (const entry of raw.states) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") continue;
            const rawVal = entry[1] as { kind?: unknown; spill?: { fileName?: unknown } };
            if (rawVal?.kind === "spill" && typeof rawVal.spill?.fileName === "string") {
              loadedSpills.add(rawVal.spill.fileName);
            }
            loadSnapshotEntry(entry[0], entry[1], {
              replaceMapEntry,
              stubSize,
              tombstone,
              measureResidentEntry,
              admitOversizedCandidate: (id, candidate, expected) => {
                admitCandidateToSpill(id, candidate, expected, true);
              },
              byteCap,
            });
          }
          lastSnapshotSpillRefs = loadedSpills;
          try { lastSnapshotTarget = resolveWriteTarget(path); } catch { lastSnapshotTarget = null; }
          lastSnapshotStat = captureSnapshotStat(path, Date.now());
        }
      }
    }
  } catch {
    snapshotUnreadable = true;
  }
  if (!snapshotUnreadable) try { recoverOrphanedResponseSpills(ownedSpillFileNames()); } catch { /* best effort */ }
  const loadedCount = states.size;
  pruneResponses();
  if (states.size < loadedCount) schedulePersist();
}

/** Every file name the process still needs: live stubs, deferred unlinks, and queued publications. */
function ownedSpillFileNames(): Set<string> {
  const referenced = collectReferencedSpillFileNames(states.values(), pendingSpillUnlinks);
  for (const name of spillQueueReferencedSpillFileNames()) referenced.add(name);
  return referenced;
}

/** Liveness-tick counterpart of the orphan GC in ensureLoaded; a no-op until first load. */
export function sweepOrphanedResponseSpills(): number {
  if (!loaded) return 0;
  try {
    return sweepOrphanedResponseSpillsPeriodically(ownedSpillFileNames()).removed;
  } catch {
    return 0;
  }
}

type SnapshotWriteOutcome = "stable" | "unstable" | "failed";

async function writeBoundedSnapshot(path: string, attemptLimit: number): Promise<SnapshotWriteOutcome> {
  try {
    for (let attempt = 0; attempt < attemptLimit; attempt += 1) {
      const revision = stateRevision;
      const selectedEntries = selectSnapshotEntries(states, snapshotTotalBytes(), SNAPSHOT_ENTRY_MAX_BYTES);
      const payload = snapshotPayload(selectedEntries);
      const payloadBytes = Buffer.byteLength(payload, "utf8");
      const payloadDigest = Bun.hash(payload).toString(36);
      const resolvedTarget = resolveWriteTarget(path);
      const unchanged = lastSnapshotDigest !== null
        && payloadDigest === lastSnapshotDigest
        && payloadBytes === lastSnapshotBytes
        && lastSnapshotTarget === resolvedTarget
        && existsSync(path)
        && await snapshotOnDiskMatches(path, payload, payloadBytes);
      if (!unchanged) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        try { chmodSync(dirname(path), 0o700); } catch { /* best-effort (e.g. Windows) */ }
        await atomicWriteFileAsync(path, payload);
        lastSnapshotDigest = payloadDigest;
        lastSnapshotBytes = payloadBytes;
        lastSnapshotTarget = resolveWriteTarget(path);
        lastSnapshotStat = captureSnapshotStat(path, Date.now());
        const refs = new Set<string>();
        for (const [entryId] of selectedEntries) {
          const live = states.get(entryId);
          if (live?.kind === "spill") refs.add(live.spill.fileName);
        }
        lastSnapshotSpillRefs = refs;
      }
      persistAttemptHookForTests?.();
      if (revision === stateRevision) {
        // Cancel only the timer whose mutation this stable revision includes,
        // before an awaiting caller's microtask can record a newer revision.
        if (persistTimer) clearTimeout(persistTimer);
        persistTimer = null;
        pendingPersistPath = null;
        drainPendingSpillUnlinks();
        return "stable";
      }
    }
    return "unstable";
  } catch {
    return "failed";
  }
}

function drainPendingSpillUnlinks(): void {
  let ref = takeOldestPendingSpillUnlink();
  while (ref) {
    deleteResponseSpill(ref);
    ref = takeOldestPendingSpillUnlink();
  }
}

/**
 * Debounce scaled by the size of the last snapshot written.
 *
 * The whole snapshot is re-serialized and atomically replaced on every flush, so at
 * the 24 MiB bound a fixed 2 s debounce is up to ~12 MB/s of write amplification for
 * state nothing reads until the next start (#2460). Small snapshots keep the base
 * cadence; the stretch is linear in size and clamped, so the write rate is roughly
 * flat instead of growing with the file.
 */
function snapshotDebounceMs(): number {
  if (lastSnapshotBytes <= SNAPSHOT_DEBOUNCE_SCALE_FROM_BYTES) return SNAPSHOT_DEBOUNCE_MS;
  const extraMib = (lastSnapshotBytes - SNAPSHOT_DEBOUNCE_SCALE_FROM_BYTES) / SNAPSHOT_DEBOUNCE_SCALE_FROM_BYTES;
  return Math.min(SNAPSHOT_DEBOUNCE_MS + Math.round(extraMib * SNAPSHOT_DEBOUNCE_PER_EXTRA_MIB_MS), SNAPSHOT_DEBOUNCE_MAX_MS);
}

function schedulePersistAt(path: string, replace = false): void {
  if (persistTimer && !replace) return;
  if (persistTimer) clearTimeout(persistTimer);
  pendingPersistPath = path;
  persistTimer = setTimeout(() => { void persistNow(path); }, snapshotDebounceMs());
  (persistTimer as { unref?: () => void }).unref?.();
}

async function persistNow(path: string, awaitFollowUp = false): Promise<void> {
  // Include follow-up scheduling in the gate: releasing after only the disk write
  // lets shutdown observe an empty timer before the background pass re-arms it.
  const previous = persistGate;
  let release!: () => void;
  persistGate = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    pendingPersistPath = null;
    const attemptLimit = awaitFollowUp ? MAX_SNAPSHOT_REWRITE_ATTEMPTS : 1;
    let outcome = await writeBoundedSnapshot(path, attemptLimit);
    if (outcome === "unstable" && awaitFollowUp) {
      if (persistTimer) clearTimeout(persistTimer);
      persistTimer = null;
      pendingPersistPath = null;
      outcome = await writeBoundedSnapshot(path, attemptLimit);
    }
    if (outcome === "unstable" && !awaitFollowUp) schedulePersistAt(path, true);
  } finally {
    release();
  }
}

function schedulePersist(): void {
  // Resolve the target path NOW: tests (and anything else) may swap OPENCODEX_HOME before the
  // debounce fires, and a late write must land in the home that owned the recorded state.
  schedulePersistAt(snapshotPath());
}

async function flushResponseSnapshot(): Promise<void> {
  // The gate includes the background pass's timer decision, not just its write.
  await persistGate;
  if (persistTimer) await persistNow(pendingPersistPath ?? snapshotPath(), true);
}

/** Flush publications and snapshot state; report drain failure only after persistence completes. */
export async function flushResponseState(): Promise<void> {
  const failures: unknown[] = [];
  try {
    await drainResponseSpillPublications();
  } catch (error) {
    failures.push(error);
  }
  try {
    await flushResponseSnapshot();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Response state shutdown flush incomplete");
}

function inputItems(input: unknown): unknown[] {
  if (input === undefined) return [];
  if (Array.isArray(input)) return input;
  if (typeof input === "string") return [{ role: "user", content: input }];
  return [input];
}

let replayOverlapSkips = 0;

/** Test-only: replay prepends skipped because the client already carried the history. */
export function replayOverlapSkipsForTests(): number {
  return replayOverlapSkips;
}

/**
 * Bring the durable spill set inside MAX_SPILLED_RESPONSE_BYTES, and report the
 * bytes released.
 *
 * One owner, three callers: mutation pruning, the lazy load that follows a
 * restart, and the periodic sweep. The periodic caller is not redundant — the
 * mutation path only runs when traffic arrives, and a process can come up over
 * budget from a snapshot written under a larger ceiling and then sit idle. That
 * was observed in production at 1.8 GiB against a 1 GiB cap, held until the first
 * request.
 *
 * NOT covered here: spill files orphaned by a crash. They are absent from
 * `states`, so this function can neither see nor price them, and they stay with
 * recoverOrphanedResponseSpills and its RESPONSE_SPILL_ORPHAN_GRACE_MS window.
 * This ceiling therefore bounds what the store owns, which is every file it can
 * account for, and not the directory as a whole.
 */
function enforceSpilledResponseBudget(requiredHeadroomBytes?: number): number {
  // Price in-flight publications too: a file being created by
  // `writeResponseSpillDurablyAsync` occupies the volume before it reaches `states`.
  let spilledBytes = accountedResponseSpillBytes();
  // Admission (#6747) passes the room its publication needs, 0 included. Evict only while that
  // room is still reachable: re-read accounting after each attempt, since a failed unlink stays
  // charged, and stop the moment the publication cannot fit so no unrelated continuation pays.
  const admission = requiredHeadroomBytes !== undefined;
  const headroom = admission && requiredHeadroomBytes > 0 ? requiredHeadroomBytes : 0;
  const feasible = (): boolean => !admission
    || (spilledBytes = accountedResponseSpillBytes()) - spilledResponseBytes() + headroom <= spillByteCap();
  if (!feasible() || spilledBytes <= spillByteCap() - headroom) return 0;
  const before = spilledBytes;
  // Deferred generations go first. They are already superseded, so releasing one
  // costs only the crash window the queue exists to cover — the same trade
  // PENDING_SPILL_UNLINKS_MAX already makes against unbounded disk. Evicting a
  // live continuation to make room for a dead file would be the wrong order.
  while (spilledBytes > spillByteCap() - headroom && pendingSpillUnlinks.length > 0) {
    const ref = takeOldestPendingSpillUnlink()!;
    spilledBytes -= ref.payloadBytes;
    deleteResponseSpill(ref);
    if (admission) spillCounters.headroomEvictions += 1;
    if (!feasible()) return before - spilledBytes;
  }
  // Ordered by createdAt, not by map order. `states` is not an age index:
  // demotion and spill replacement delete and reinsert entries, and
  // writeBoundedSnapshot serializes the map reversed, so map order can put a
  // newer continuation first — and evicting that one spends a resume the older
  // entry would not have cost. Sorting is O(k log k) over the spilled subset and
  // runs only on a tick already over budget.
  const spilled = [...states]
    .filter((pair): pair is [string, SpilledResponseState] => pair[1].kind === "spill")
    // createdAt is millisecond-resolution, so ties are ordinary under load. A
    // stable sort would then fall back to insertion order — the very order this
    // is avoiding — so break ties on the response id. Not localeCompare: the
    // order must not depend on the host locale.
    .sort((a, b) => a[1].createdAt - b[1].createdAt
      || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [id, entry] of spilled) {
    if (spilledBytes <= spillByteCap() - headroom) break;
    spilledBytes -= entry.spill.payloadBytes;
    deleteEntry(id);
    if (admission) spillCounters.headroomEvictions += 1;
    if (!feasible()) return before - spilledBytes;
  }
  return before - spilledBytes;
}

function expireOldEntries(at: number): number {
  if (states.size === 0 || (oldestCreatedAt !== null && at - oldestCreatedAt <= RESPONSE_TTL_MS)) {
    return 0;
  }
  let removed = 0;
  let minAlive = Number.POSITIVE_INFINITY;
  for (const [id, state] of states) {
    if (at - state.createdAt > RESPONSE_TTL_MS) {
      deleteEntry(id);
      removed += 1;
    } else if (state.createdAt < minAlive) {
      minAlive = state.createdAt;
    }
  }
  oldestCreatedAt = states.size > 0 && Number.isFinite(minAlive) ? minAlive : null;
  return removed;
}

function pruneResponses(at = now()): void {
  expireOldEntries(at);
  while (states.size > MAX_STORED_RESPONSES) {
    const oldest = states.keys().next().value;
    if (!oldest) break;
    deleteEntry(oldest);
  }
  // Demote residents durably; delete stubs/tombstones only when their metadata cannot fit the override.
  const cap = byteCap();
  if (storedResponseBytes - currentPendingResidentBytes() > cap && states.size > 0) {
    const candidates = [...states];
    let candidateIndex = 0, hasPendingResident = false;
    while (storedResponseBytes - currentPendingResidentBytes() > cap && states.size > 0) {
      let oldestId: string | undefined;
      for (; !oldestId && candidateIndex < candidates.length; candidateIndex += 1) {
        const [id, candidate] = candidates[candidateIndex]!;
        if (states.get(id) !== candidate || candidate.kind !== "resident") continue;
        if (spillQueueHoldsResidentCandidate(id, candidate)) hasPendingResident = true;
        else oldestId = id;
      }
      if (!oldestId && hasPendingResident) break;
      if (!(oldestId ??= states.keys().next().value as string | undefined)) break;
      const entry = states.get(oldestId)!;
      if (entry.kind !== "resident") {
        deleteEntry(oldestId);
        continue;
      }
      if (spillQueueShouldDeferDemotion(oldestId, entry, storedResponseBytes - currentPendingResidentBytes(), cap)) break;
      queuePendingResponseSpill(oldestId, entry);
      hasPendingResident = true;
    }
  }
  if (storedResponseBytes - currentPendingResidentBytes() <= cap) clearSpillQueueDemotionDrainCeiling();
  enforceSpilledResponseBudget();
}

/** Periodic TTL-only sweep; count/byte eviction remains owned by mutation paths. */
export function sweepExpiredResponseStates(at = now()): number {
  if (!loaded) {
    try { const s = statSync(snapshotPath()); if (s.isFile() && at - s.mtimeMs > RESPONSE_TTL_MS) ensureLoaded(); } catch { /* absent/unreadable */ }
  }
  const removed = expireOldEntries(at);
  // The disk ceiling needs a caller that does not depend on traffic. The return
  // value stays the TTL count so this function's existing contract is unchanged.
  const reclaimed = enforceSpilledResponseBudget();
  if (removed > 0 || reclaimed > 0) schedulePersist();
  return removed;
}

function currentPendingResidentBytes(): number {
  let pending = 0;
  for (const job of spillQueueResidentCandidates()) {
    if (states.get(job.id) === job.candidate) pending += job.sizeBytes;
  }
  return pending;
}

export function responseContinuationRetainedStoreSnapshot(): RetainedStoreSnapshot {
  const currentPendingBytes = currentPendingResidentBytes();
  const detachedPendingBytes = Math.max(0, spillQueuePendingBytes() - currentPendingBytes);
  const bytes = storedResponseBytes + detachedPendingBytes;
  const evictableBytes = Math.max(0, residentResponseBytes - currentPendingBytes);
  return {
    count: states.size,
    bytes,
    evictableBytes,
    pinnedBytes: Math.max(0, bytes - evictableBytes),
    oldestAt: oldestResidentAt,
  };
}

export function enforceResponseContinuationByteCap(): void {
  const unqueuedBytes = storedResponseBytes - currentPendingResidentBytes();
  if (!loaded || unqueuedBytes <= byteCap()) return;
  armSpillQueueDemotionDrainCeiling(unqueuedBytes);
  pruneResponses();
  schedulePersist();
}

export function evictOldestResponseContinuationForBudget(): number {
  if (oldestResidentId === undefined) return 0;
  const id = oldestResidentId;
  const entry = states.get(id);
  if (!entry || entry.kind !== "resident") return 0;
  if (spillQueueShouldDeferDemotion(id, entry, storedResponseBytes - currentPendingResidentBytes(), byteCap())) return 0;
  queuePendingResponseSpill(id, entry);
  schedulePersist();
  const replacement = states.get(id);
  if (!replacement) return entry.sizeBytes;
  if (replacement.kind !== "resident") return Math.max(0, entry.sizeBytes - replacement.sizeBytes);
  return spillQueueHoldsResidentCandidate(id, entry) ? entry.sizeBytes : 0;
}

function finalizeMaterializedSpill(
  id: string,
  entry: SpilledResponseState,
  result: ResponseSpillReadResult,
): { ok: true; state: ResidentResponseState } | { ok: false; failure: PreviousResponseReplayFailure } {
  if (!result.ok) {
    spillCounters.readFailures += 1;
    if (result.reason === "unavailable") {
      return { ok: false, failure: { code: "previous_response_not_found", reason: "read_unavailable" } };
    }
    const failure: PreviousResponseReplayFailure = {
      code: "previous_response_not_found",
      reason: result.reason === "missing"
        ? "spill_missing"
        : result.reason === "too_large"
          ? "spill_too_large"
          : "spill_corrupt",
    };
    replaceWithSpillFailure(id, entry);
    schedulePersist();
    return { ok: false, failure };
  }
  if (entry.unforcedStoreFalse && (result.payload.unforcedStoreFalse !== true
    || entry.providerOutputStart === undefined || entry.providerOutputStart > result.payload.items.length
    || entry.providerOutputStart !== result.payload.providerOutputStart)) {
    spillCounters.readFailures += 1;
    replaceWithSpillFailure(id, entry);
    schedulePersist();
    return { ok: false, failure: { code: "previous_response_not_found", reason: "spill_corrupt" } };
  }
  const state = measureResidentEntry(id, {
    createdAt: result.payload.createdAt,
    selfContained: entry.selfContained,
    ...(result.payload.clientThreadId ? { clientThreadId: result.payload.clientThreadId } : {}),
    ...(result.payload.clientPrincipalId ? { clientPrincipalId: result.payload.clientPrincipalId } : {}),
    items: result.payload.items,
    ...(result.payload.providerOutputStart !== undefined ? { providerOutputStart: result.payload.providerOutputStart } : {}),
    ...(result.payload.providers ? { providers: result.payload.providers } : {}),
    ...(result.payload.unforcedStoreFalse ? { unforcedStoreFalse: result.payload.unforcedStoreFalse } : {}),
  }, true);
  if (!state) {
    spillCounters.readFailures += 1;
    replaceWithSpillFailure(id, entry);
    schedulePersist();
    return { ok: false, failure: { code: "previous_response_not_found", reason: "spill_corrupt" } };
  }
  spillCounters.reloads += 1;
  return { ok: true, state };
}

function materializeEntry(
  id: string,
  entry: StoredResponseState,
): { ok: true; state: ResidentResponseState } | { ok: false; failure: PreviousResponseReplayFailure } {
  if (entry.kind === "resident") return { ok: true, state: entry };
  if (entry.kind === "spill-failed") {
    return { ok: false, failure: { code: "previous_response_not_found", reason: "spill_failed" } };
  }
  return finalizeMaterializedSpill(id, entry, readResponseSpill(id, entry.spill));
}

async function materializeEntryAsync(
  id: string,
  entry: StoredResponseState,
): Promise<{ ok: true; state: ResidentResponseState } | { ok: false; failure: PreviousResponseReplayFailure }> {
  if (entry.kind === "resident") return { ok: true, state: entry };
  if (entry.kind === "spill-failed") {
    return { ok: false, failure: { code: "previous_response_not_found", reason: "spill_failed" } };
  }
  return finalizeMaterializedSpill(id, entry, await readResponseSpillAsync(id, entry.spill));
}

function normalizedClientThreadId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function applyMaterializedExpansion(
  body: unknown,
  request: Record<string, unknown>,
  materialized: { ok: true; state: ResidentResponseState } | { ok: false; failure: PreviousResponseReplayFailure },
  clientThreadId?: string,
  acceptsLegacyOwner?: (owner: OcxProviderContinuationOwner) => boolean,
  clientPrincipalId?: string,
): unknown {
  if (!materialized.ok) {
    replayFailures.set(request, materialized.failure);
    return body;
  }
  const requestThreadId = normalizedClientThreadId(clientThreadId);
  const storedThreadId = normalizedClientThreadId(materialized.state.clientThreadId);
  const requestPrincipalId = normalizedClientThreadId(clientPrincipalId);
  const storedPrincipalId = normalizedClientThreadId(materialized.state.clientPrincipalId);
  if (requestThreadId !== storedThreadId || requestPrincipalId !== storedPrincipalId) {
    replayFailures.set(request, { code: "previous_response_not_found", reason: "scope_mismatch" });
    replayScopeMismatchDrops += 1;
    return body;
  }
  if (materialized.state.selfContained === false || request.conversation != null) return body;
  const owner = materialized.state.selfContained === undefined ? materialized.state.providers?.__ocxOwner : undefined;
  if (materialized.state.selfContained === undefined) {
    if (!owner) return body;
    if (!isValidProviderContinuationOwner(owner) || !acceptsLegacyOwner?.(owner)) {
      replayFailures.set(request, { code: "previous_response_not_found", reason: "owner_mismatch" });
      return body;
    }
  }
  const clientInput = inputItems(request.input);
  const stored = readResidentItems(materialized.state);
  const carried = clientCarriedPrefixLength(stored, clientInput);
  if (
    materialized.state.unforcedStoreFalse
    && !allowsUnforcedStoreFalseReplay(stored, materialized.state.providerOutputStart, clientInput, carried)
  ) {
    return body;
  }
  const anchor = materialized.state.providerOutputStart;
  if (
    carried === stored.length
    && anchor !== undefined
    && carried > anchor
    && stored.slice(anchor, carried).some(item => providerIssuedIdentity(item) !== null)
  ) {
    replayOverlapSkips += 1;
    const unchanged = { ...request };
    recordExpandedHistory(unchanged, carried, true, owner);
    return unchanged;
  }
  const expanded = { ...request, input: [...stored, ...clientInput] };
  recordExpandedHistory(expanded, stored.length, false, owner);
  return expanded;
}

export function expandPreviousResponseInput(
  body: unknown,
  clientThreadId?: string,
  acceptsLegacyOwner?: (owner: OcxProviderContinuationOwner) => boolean,
  clientPrincipalId?: string,
): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const request = body as Record<string, unknown>;
  const previousId = typeof request.previous_response_id === "string" ? request.previous_response_id : undefined;
  if (request.conversation != null || request.prompt != null || previousId) noteUpstreamHistory(request);
  if (!previousId) return body;
  ensureLoaded();
  pruneResponses();
  const previous = states.get(previousId);
  if (!previous) return body;
  return applyMaterializedExpansion(body, request, materializeEntry(previousId, previous), clientThreadId, acceptsLegacyOwner, clientPrincipalId);
}

/** Async counterpart of `expandPreviousResponseInput`: reads spilled continuations off the event loop. */
export async function expandPreviousResponseInputAsync(
  body: unknown,
  clientThreadId?: string,
  acceptsLegacyOwner?: (owner: OcxProviderContinuationOwner) => boolean,
  clientPrincipalId?: string,
): Promise<unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const request = body as Record<string, unknown>;
  const previousId = typeof request.previous_response_id === "string" ? request.previous_response_id : undefined;
  if (request.conversation != null || request.prompt != null || previousId) noteUpstreamHistory(request);
  if (!previousId) return body;
  ensureLoaded();
  pruneResponses();
  const previous = states.get(previousId);
  if (!previous) return body;
  return applyMaterializedExpansion(body, request, await materializeEntryAsync(previousId, previous), clientThreadId, acceptsLegacyOwner, clientPrincipalId);
}

export function previousResponseReplayFailure(body: unknown): PreviousResponseReplayFailure | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  return replayFailures.get(body);
}

/** True when this exact request could not replay because its task scope did not match. */
export function previousResponseScopeMismatch(body: unknown): boolean {
  return previousResponseReplayFailure(body)?.reason === "scope_mismatch";
}

export function previousResponseConversationId(responseId: string | undefined): string | undefined {
  return previousResponseProviderState(responseId)?.cursor?.conversationId;
}

export function previousResponseProviderState(responseId: string | undefined, clientPrincipalId?: string): OcxProviderContinuationState | undefined {
  if (!responseId) return undefined;
  ensureLoaded();
  pruneResponses();
  const state = states.get(responseId);
  if (!state || state.kind === "spill-failed") return undefined;
  if (normalizedClientThreadId(clientPrincipalId) !== normalizedClientThreadId(state.clientPrincipalId)) return undefined;
  const providers = state.providers;
  return providers ? structuredClone(providers) : undefined;
}

/**
 * Observe-only snapshot of the in-RAM continuation store, surfaced via GET /api/system/memory.
 * Additive and side-effect free — it does NOT lazy-load the disk snapshot, prune, or evict — so a
 * diagnostics probe can sample it without perturbing request handling. `totalBytes` reads the
 * running byte counter and `largestBytes` reads each entry's cached `sizeBytes`, so a probe never
 * re-serializes the whole store (a large transient allocation that would fire exactly when memory
 * is already under pressure). This is the seam for deciding whether RAM growth originates in this
 * store (JS heap) or in the runtime allocator (native).
 */
export function responseStateMetrics(): ResponseStateMetrics {
  return computeResponseStateMetrics({
    states: states.values(),
    stateCount: states.size,
    now: now(),
    totalBytes: responseContinuationRetainedStoreSnapshot().bytes,
    spillWrites: spillCounters.writes,
    spillWriteFailures: spillCounters.writeFailures,
    spillWriteConsecutiveFailures: spillWriteHealth.consecutiveFailures,
    spillLastFailureCode: spillWriteHealth.lastFailureCode,
    spillLastFailureOrigin: spillWriteHealth.lastFailureOrigin,
    spillLastSuccessAt: spillWriteHealth.lastSuccessAt,
    spillAclRetryReturnedTimeouts: spillCounters.aclRetryReturnedTimeouts,
    spillAclTimeoutMemoRefusals: spillCounters.aclTimeoutMemoRefusals,
    spillCapacityRefusals: spillCounters.capacityRefusals, spillHeadroomEvictions: spillCounters.headroomEvictions,
    spillLastFailureAt: spillWriteHealth.lastFailureAt,
    spillReadFailures: spillCounters.readFailures,
    replayScopeMismatchDrops,
  });
}

/**
 * Read-only spill report for `ocx doctor` and /api/system/memory. Owned = live
 * stubs, deferred unlinks, queued publications, and snapshot references (what a
 * restart re-owns). Shares the reclaim's orphan predicate; never unlinks.
 */
export function inspectResponseSpillStorage(): ResponseSpillDirInspection {
  const referenced = ownedSpillFileNames();
  for (const name of snapshotReferencedSpillFileNames(snapshotPath(), SNAPSHOT_FILE_MAX_BYTES)) {
    referenced.add(name);
  }
  return inspectResponseSpillDir(referenced);
}

/** Async counterpart of `inspectResponseSpillStorage` for `/api/system/memory`. */
export async function inspectResponseSpillStorageAsync(): Promise<ResponseSpillDirInspection> {
  const referenced = ownedSpillFileNames();
  const path = snapshotPath();
  let snapRefs: Set<string> | null = null;
  if (lastSnapshotSpillRefs && lastSnapshotStat) {
    let target: string | null = null;
    try { target = resolveWriteTarget(path); } catch { target = null; }
    if (target !== null && target === lastSnapshotTarget) {
      try {
        const s = await statPromise(path, { bigint: true });
        if (s.dev === lastSnapshotStat.dev && s.ino === lastSnapshotStat.ino
          && Number(s.size) === lastSnapshotStat.size && s.mtimeNs === lastSnapshotStat.mtimeNs
          && s.ctimeNs === lastSnapshotStat.ctimeNs) {
          snapRefs = lastSnapshotSpillRefs;
        }
      } catch { /* fall back to async snapshot read */ }
    }
  }
  snapRefs ??= await snapshotReferencedSpillFileNamesAsync(path, SNAPSHOT_FILE_MAX_BYTES);
  for (const name of snapRefs) referenced.add(name);
  return inspectResponseSpillDirAsync(referenced);
}

/**
 * Cache completed output and max_output_tokens partial output for previous_response_id replay.
 * Content-filtered incomplete and failed output are not authoritative replay history.
 */
export function rememberResponseState(
  requestBody: unknown,
  response: { id?: unknown; output?: unknown; status?: unknown; incomplete_details?: unknown },
  providerState?: OcxProviderContinuationState | string,
  opts?: { force?: boolean; clientThreadId?: string; clientPrincipalId?: string; retainForToolContinuation?: boolean },
): void {
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) return;
  const request = requestBody as Record<string, unknown>;
  if (isBodyNonPersistable(request)) return;
  // `force` bypasses only the store:false skip: Codex sends `store:false` on every non-Azure
  // HTTP request (and WS inherits it), yet its WS turns still chain with previous_response_id.
  // The passthrough branch records with force so those chains can be expanded locally; the
  // store stays in-memory under RESPONSE_TTL_MS, so this is a proxy-internal continuation cache, not
  // real server-side response storage.
  if (typeof response.id !== "string" || !Array.isArray(response.output)) return;
  // Only an explicitly opted-in adapter may retain pending client calls despite store:false.
  const unforcedStoreFalse = request.store === false && !opts?.force;
  if (unforcedStoreFalse && !(opts?.retainForToolContinuation === true && hasPendingClientToolCall(response.output))) return;
  if (response.status === "incomplete") {
    const details = response.incomplete_details;
    if (!details || typeof details !== "object" || Array.isArray(details)
      || (details as { reason?: unknown }).reason !== "max_output_tokens") return;
  } else if (response.status !== undefined && response.status !== "completed") return;
  ensureLoaded();
  const normalizedProviderState: OcxProviderContinuationState = typeof providerState === "string"
    ? { cursor: { conversationId: providerState } }
    : structuredClone(providerState ?? {});
  const legacyIssuer = legacyResponseIssuer(request);
  if (legacyIssuer) normalizedProviderState.__ocxOwner = legacyIssuer;
  if (normalizedProviderState.cursor?.conversationId) {
    normalizedProviderState.cursor.checkpointUsable = !response.output.some(item => {
      return !!item && typeof item === "object" && (item as { type?: unknown }).type === "function_call";
    });
  }
  const clientThreadId = normalizedClientThreadId(opts?.clientThreadId);
  const clientPrincipalId = normalizedClientThreadId(opts?.clientPrincipalId);
  // Compute the normalized array once and reuse it for both fields, so the recorded
  // boundary can never disagree with the items it indexes.
  const requestItems = inputItems(request.input);
  setResidentEntry(response.id, {
    createdAt: now(),
    ...(clientThreadId ? { clientThreadId } : {}),
    ...(clientPrincipalId ? { clientPrincipalId } : {}),
    items: [...requestItems, ...response.output],
    selfContained: legacyIssuer ? undefined : isCompleteResponseTranscript(request),
    // Where response.output begins. A replay skip requires a matched item at or past this
    // index that also carries a provider-issued id — position alone proves only that an item
    // sits on the provider side, not that the provider authored it.
    providerOutputStart: requestItems.length,
    // Always preserve the Cursor conversation id so the next tool-result turn can continue the SAME
    // Cursor conversation (multi-turn continuation). Separately track whether Cursor's own
    // checkpoint/cache is safe to reuse: a turn that ended with a pending client tool call produced an
    // incomplete agent turn on the Cursor side (we suspended without a real mcpResult), so its
    // checkpoint must not be reused — but the conversation id string itself is still valid.
    ...(Object.keys(normalizedProviderState).length > 0 ? { providers: normalizedProviderState } : {}),
    ...(unforcedStoreFalse ? { unforcedStoreFalse: true } : {}),
  });
  enforceAppOwnedMemoryBudgetIfNeeded();
  schedulePersist();
}

/** Test-only persistence churn hook; invoked after each atomic snapshot rewrite. */
export function setResponseStatePersistAttemptHookForTests(hook: (() => void) | null): void {
  persistAttemptHookForTests = hook;
}

/** Test-only: deterministically run the pending background debounce pass. */
export async function runPendingResponseStatePersistForTests(): Promise<void> {
  if (!persistTimer) return;
  await persistNow(pendingPersistPath ?? snapshotPath());
}

/** Test-only: observe whether a debounce/follow-up pass is pending. */
export function responseStatePersistPendingForTests(): boolean {
  return persistTimer !== null;
}

/** Memory-only reset (simulates a process restart: the snapshot file survives). */
export function clearResponseStateMemoryForTests(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  pendingPersistPath = null;
  resetSpillQueueForTests();
  resetPeriodicSpillSweepCursorForTests();
  states.clear();
  storedResponseBytes = 0;
  residentResponseBytes = 0;
  spilledStateBytes = 0;
  pendingSpillUnlinkBytes = 0;
  oldestResidentId = undefined;
  oldestResidentAt = null;
  oldestCreatedAt = null;
  stateRevision = 0;
  pendingSpillUnlinks.length = 0;
  resetSpillCountersForTests();
  spillWriteHealth.consecutiveFailures = 0;
  spillWriteHealth.lastFailureCode = null;
  spillWriteHealth.lastFailureOrigin = null;
  spillWriteHealth.lastFailureAt = null;
  spillWriteHealth.lastSuccessAt = null;
  replayScopeMismatchDrops = 0;
  replayOverlapSkips = 0;
  persistAttemptHookForTests = null;
  lastSnapshotBytes = 0;
  lastSnapshotDigest = null;
  lastSnapshotTarget = null;
  lastSnapshotStat = null;
  lastSnapshotSpillRefs = null;
  loaded = false;
}

export function clearResponseStateForTests(): void {
  for (const entry of states.values()) deleteOwnedSpills(entry);
  clearResponseStateMemoryForTests();
  try {
    unlinkSync(snapshotPath());
  } catch {
    /* no snapshot on disk */
  }
  try { rmSync(responseSpillDirectory(), { recursive: true, force: true }); } catch { /* no spill directory */ }
}
