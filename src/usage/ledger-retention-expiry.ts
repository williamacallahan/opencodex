/**
 * The worker's pass over expired archive segments: resume the one recorded deletion first, then retire due segments
 * one at a time, each removed from disk before the next begins. The catalog decides and records (it never touches a
 * file); every removal here is of an object the catalog recorded, found under an exclusive lock and verified by its
 * recorded identity, length and revision, and unlinked by identity with the lock still held and the lease still held.
 * The slot is cleared only after both names are proved absent and the store directory is synced, so a process killed
 * anywhere in between is finished by the next pass, which repeats only what the slot records.
 */
import { closeSync } from "node:fs";
import { syncDirectory } from "./archive-binding";
import { ArchiveCatalogError, openArchiveCatalog, recoverArchiveBinding, type ArchiveCatalog, type BoundArchiveBinding } from "./archive-catalog";
import type { PendingArchiveDeletion } from "./archive-catalog-expiry";
import { openArchiveObjectForExpiry } from "./archive-catalog-read";
import { ArchiveTrimError } from "./archive-catalog-trim";
import { LIVENESS_HELD, type LeaseAuthority } from "./archive-lease";
import { workerLease } from "./archive-worker-lease";
import { removeIfOwned } from "./ledger-retention-objects";
import type { RetentionRequest } from "./ledger-retention-protocol";

export type ArchiveExpiryDeferral =
  | "lease-not-held" | "busy" | "reader-held" | "catalog-refused" | "object-unverified" | "clock-untrusted" | "io-error" | "worker-failed" | "attempt-timeout" | "cancelled";

export type ArchiveExpiryOutcome =
  /**
   * `nextExpiryAtMs` is the earliest key still waiting, including an obstructed segment.
   * `moreDue` means the next unexamined segment is strictly older than this pass's cutoff.
   * `obstruction` is why the first due segment this pass could not take was skipped, whether or not another was removed.
   */
  | { kind: "settled"; removed: number; nextExpiryAtMs?: number; moreDue?: true; obstruction?: ArchiveExpiryDeferral }
  /** Nothing was removed past `removed`; with a recorded deletion pending it is the reason that one is stuck, otherwise the first obstruction. */
  | { kind: "deferred"; removed: number; reason: ArchiveExpiryDeferral };

/** A pass finishes at most this many deletions, a resumed one included, so one pass never holds the lease for long. */
export const ARCHIVE_EXPIRY_PASS_LIMIT = 4;
/** A pass looks at most this many due segments, in key order, so unverifiable ones cannot make it scan without end. */
export const ARCHIVE_EXPIRY_EXAMINE_LIMIT = 16;

/** Where a crash test kills the process: after each durable step of one deletion. */
export type ExpiryCheckpoint = "retired" | "totals-unlinked" | "raw-unlinked" | "directory-synced" | "slot-cleared" | "verified";

interface LockedObject { readonly fd: number; readonly path: string; readonly object: "raw" | "totals" }

const deferred = (removed: number, reason: ArchiveExpiryDeferral): ArchiveExpiryOutcome => ({ kind: "deferred", removed, reason });
const release = (locked: readonly LockedObject[]): void => { for (const object of locked) closeSync(object.fd); };

/**
 * Take the exclusive lock on each object of the deletion, totals first. An object that is already gone is fine for a
 * deletion in progress and never for a segment about to be retired, whose published objects must both be there.
 */
export function lockObjects(binding: BoundArchiveBinding, deletion: PendingArchiveDeletion, resumed: boolean): { locked: LockedObject[] } | { reason: ArchiveExpiryDeferral } {
  const locked: LockedObject[] = [];
  let handedOver = false;
  try {
    for (const object of ["totals", "raw"] as const) {
      const opened = openArchiveObjectForExpiry(binding, deletion, object);
      if (opened.kind === "locked") {
        locked.push({ fd: opened.fd, path: opened.path, object });
      } else if (opened.kind !== "absent" || !(resumed || (object === "totals" && deletion.totals === null))) {
        return { reason: opened.kind === "held" ? "reader-held" : "object-unverified" };
      }
    }
    handedOver = true;
    return { locked };
  } finally {
    // A refusal, or a verifier that throws on the second object, must not leave the first one's exclusive lock held.
    if (!handedOver) release(locked);
  }
}

/** Unlink each locked object by identity, totals then raw, while its lock and the lease are held. */
function unlinkObjects(
  binding: BoundArchiveBinding, deletion: PendingArchiveDeletion, locked: readonly LockedObject[], lease: LeaseAuthority, checkpoint?: (step: ExpiryCheckpoint) => void,
): ArchiveExpiryDeferral | undefined {
  const mayUnlink = (): boolean => lease.home === binding.home && lease.held();
  for (const { path, object } of locked) {
    const recorded = object === "raw" ? deletion.raw.identity : deletion.totals && "identity" in deletion.totals ? deletion.totals.identity : undefined;
    const afterUnlink = (): void => checkpoint?.(object === "totals" ? "totals-unlinked" : "raw-unlinked");
    const outcome = removeIfOwned(path, recorded ? { objectId: deletion.raw.segmentId, ...recorded } : null, { lease, afterUnlink }, mayUnlink);
    if (outcome === "unexplained") return mayUnlink() ? "object-unverified" : "lease-not-held";
  }
  return undefined;
}

export function expireArchive(
  input: {
    binding: BoundArchiveBinding; catalog: ArchiveCatalog; lease: LeaseAuthority; nowMs: number; checkpoint?: (step: ExpiryCheckpoint) => void;
    /** Asked before each new retirement, never before a deletion already recorded, which always completes. */
    mayRetire?: () => boolean;
  },
): ArchiveExpiryOutcome {
  const { binding, catalog, lease, nowMs, checkpoint, mayRetire } = input;
  let removed = 0;
  let examined = 0;
  let cursor: { segmentId: string; expiresAfterMs: number } | undefined;
  let obstruction: { reason: ArchiveExpiryDeferral; expiresAfterMs: number } | undefined;
  const alive = (): boolean => lease.home === binding.home && lease.held();
  /** The end of a pass that took no more candidates: settled, unless nothing was removed and something obstructed. */
  const finish = (next: { expiresAfterMs: number } | undefined): ArchiveExpiryOutcome => {
    if (removed === 0 && obstruction) return deferred(0, obstruction.reason);
    const waiting = [obstruction?.expiresAfterMs, next?.expiresAfterMs].filter((at): at is number => at !== undefined);
    return {
      kind: "settled",
      removed,
      ...(waiting.length > 0 ? { nextExpiryAtMs: Math.min(...waiting) } : {}),
      ...(next && next.expiresAfterMs < nowMs ? { moreDue: true } : {}),
      ...(obstruction ? { obstruction: obstruction.reason } : {}),
    };
  };
  if (!alive()) return deferred(0, "lease-not-held");
  // An unresolved trim owns the store's objects until it settles, a recorded deletion included.
  if (catalog.pendingTrim()) return deferred(0, "busy");
  for (;;) {
    // The lease cell is also the cancellation request, so this is the check between candidates.
    if (!alive()) return deferred(removed, "lease-not-held");
    let deletion = catalog.pendingArchiveDeletion();
    let locked: LockedObject[];
    let retired = false;
    if (!deletion) {
      if (mayRetire && !mayRetire()) return deferred(removed, "cancelled");
      const next = catalog.nextArchiveExpiry(cursor);
      if (!next || next.expiresAfterMs >= nowMs || removed >= ARCHIVE_EXPIRY_PASS_LIMIT || examined >= ARCHIVE_EXPIRY_EXAMINE_LIMIT) return finish(next);
      examined += 1;
      cursor = next;
      const candidate = catalog.archiveExpiryCandidate(next.segmentId);
      const taken = candidate ? lockObjects(binding, candidate, false) : { reason: "catalog-refused" as const };
      if (!candidate || "reason" in taken) {
        // A segment that cannot be taken now does not hold back the ones after it.
        obstruction ??= { reason: "reason" in taken ? taken.reason : "catalog-refused", expiresAfterMs: next.expiresAfterMs };
        continue;
      }
      checkpoint?.("verified");
      // The write boundary is inside the catalog transaction: a permission withdrawn while the objects were verified, or while the write lock was awaited, stops this retirement.
      let retiredNow: boolean;
      try {
        retiredNow = catalog.retireExpiredSegment(candidate, nowMs, mayRetire);
      } catch (error) {
        release(taken.locked);
        throw error;
      }
      if (!retiredNow) {
        release(taken.locked);
        return deferred(removed, "cancelled");
      }
      deletion = candidate;
      locked = taken.locked;
      retired = true;
    } else {
      // A recorded deletion stays fail-closed: an object that cannot be proved the recorded one stops the pass.
      if (removed >= ARCHIVE_EXPIRY_PASS_LIMIT) return finish(undefined);
      const taken = lockObjects(binding, deletion, true);
      if ("reason" in taken) return deferred(removed, taken.reason);
      locked = taken.locked;
    }
    try {
      if (retired) checkpoint?.("retired");
      const refused = unlinkObjects(binding, deletion, locked, lease, checkpoint);
      if (refused) return deferred(removed, refused);
    } finally {
      release(locked);
    }
    syncDirectory(binding.storeDir);
    checkpoint?.("directory-synced");
    catalog.completeArchiveDeletion(deletion.raw.segmentId);
    checkpoint?.("slot-cleared");
    removed += 1;
  }
}

/** A catalog refusal or a filesystem failure as the reason a pass stopped; anything else is a defect and propagates. */
function deferralOf(error: unknown, lease: LeaseAuthority): ArchiveExpiryDeferral {
  if (!lease.held()) return "lease-not-held";
  if (error instanceof ArchiveTrimError) return error.kind === "busy" ? "busy" : error.kind === "stale-lease" ? "lease-not-held" : "catalog-refused";
  const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
  if (typeof code === "string") return "io-error";
  throw error;
}

export function expireArchiveCommand(command: Extract<RetentionRequest, { type: "expire-archive" }>, checkpoint?: (step: ExpiryCheckpoint) => void): ArchiveExpiryOutcome {
  const { ticket } = command;
  const lease = workerLease(ticket);
  if (!lease.held()) return deferred(0, "lease-not-held");
  const binding = recoverArchiveBinding(ticket.home, lease);
  if (binding.state !== "bound" || (ticket.storeId !== undefined && binding.storeId !== ticket.storeId)) {
    return deferred(0, binding.state === "refused" && binding.reason === "catalog-busy" ? "busy" : "catalog-refused");
  }
  let catalog: ArchiveCatalog;
  try {
    catalog = openArchiveCatalog(binding, "owner", lease);
  } catch (error) {
    if (error instanceof ArchiveCatalogError) return deferred(0, error.reason === "catalog-busy" ? "busy" : error.reason === "not-owner" ? "lease-not-held" : "catalog-refused");
    throw error;
  }
  try {
    const permission = command.permission === undefined ? undefined : new Int32Array(command.permission);
    return expireArchive({
      binding, catalog, lease, nowMs: command.nowMs, ...(checkpoint ? { checkpoint } : {}),
      ...(permission ? { mayRetire: () => Atomics.load(permission, 0) === LIVENESS_HELD } : {}),
    });
  } catch (error) {
    return deferred(0, deferralOf(error, lease));
  } finally {
    catalog.close();
  }
}
