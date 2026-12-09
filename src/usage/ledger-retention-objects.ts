/**
 * Where a trim's objects live, how the live ledger is observed, and how an aborted trim's objects go.
 *
 * Only an object whose recorded identity matches the file at its fixed path is ever removed. A file at
 * a reserved name that the catalog does not account for is left in place, which also leaves the aborted
 * operation's cleanup unconfirmed, so the next trim is refused until a person looks at it.
 */
import { fstatSync, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import {
  archiveSegmentFileName, assertCanonicalObjectId, identityOf, liveLedgerRefusal, syncDirectory, type FileIdentity,
} from "./archive-binding";
import type { LeaseAuthority } from "./archive-lease";
import type { ArchiveCatalog, BoundArchiveBinding } from "./archive-catalog";
import { ArchiveTrimError, type LiveIdentity, type ObservedLive, type OwnedObject, type PendingTrim } from "./archive-catalog-trim";
import { revisionOf } from "./ledger-retention-files";
import { usageLogPath } from "./log";

export const livePathOf = (binding: BoundArchiveBinding): string => usageLogPath(binding.home);
/** The prefix of `usage.jsonl.` is reserved: uninstall preserves everything under it. */
export const successorPathOf = (binding: BoundArchiveBinding, objectId: string): string => join(binding.home, `usage.jsonl.${assertCanonicalObjectId(objectId)}`);
export const prefixPathOf = (binding: BoundArchiveBinding, objectId: string): string =>
  join(binding.storeDir, archiveSegmentFileName(objectId, { compressed: true }));

export const liveIdentityOf = (binding: BoundArchiveBinding, stat: BigIntStats): LiveIdentity => ({
  ...identityOf(stat), mount: binding.identities.home.mount,
});

export function sameLiveIdentity(left: LiveIdentity, right: LiveIdentity): boolean {
  return left.ino === right.ino && left.birthNs === right.birthNs && left.mount.root === right.mount.root
    && left.mount.source === right.mount.source && left.mount.fsType === right.mount.fsType;
}

/** Whether the ledger is a regular single-link file of this user on the mount the home was bound on (`liveLedgerRefusal`); a mount table that cannot say is a no. */
export const onHomeMount = (binding: BoundArchiveBinding, stat: BigIntStats): boolean =>
  liveLedgerRefusal(livePathOf(binding), stat, binding.identities.home.mount) === undefined;

export function lstatOrUndefined(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** What the live path names now: its identity, length and revision; undefined when nothing is there. */
export function observeLive(binding: BoundArchiveBinding): ObservedLive | undefined {
  const stat = lstatOrUndefined(livePathOf(binding));
  if (!stat || !stat.isFile() || stat.nlink !== 1n) return undefined;
  return { identity: liveIdentityOf(binding, stat), bytes: Number(stat.size), revision: revisionOf(stat) };
}

const sameFile = (recorded: FileIdentity, stat: BigIntStats): boolean => {
  const actual = identityOf(stat);
  return recorded.ino === actual.ino && recorded.birthNs === actual.birthNs;
};

/** Whether the prefix path still names the recorded object at its sealed length: a regular single-link file of that identity. */
export function prefixIsRecorded(binding: BoundArchiveBinding, objectId: string, recorded: FileIdentity, bytes: number): boolean {
  const stat = lstatOrUndefined(prefixPathOf(binding, objectId));
  return stat !== undefined && stat.isFile() && stat.nlink === 1n && sameFile(recorded, stat) && Number(stat.size) === bytes;
}

/** Remove one recorded object by identity. `unexplained` leaves whatever is at the path untouched. */
export function removeIfOwned(path: string, recorded: OwnedObject | null, cleanup: CleanupContext, mayUnlink: () => boolean): "removed" | "absent" | "unexplained" {
  const stat = lstatOrUndefined(path);
  if (!stat) return "absent";
  if (!recorded || !stat.isFile() || stat.nlink !== 1n || !sameFile(recorded, stat)) return "unexplained";
  // A cancelled worker must not start another unlink.
  if (!mayUnlink()) return "unexplained";
  unlinkSync(path);
  cleanup.afterUnlink?.();
  return "removed";
}

/**
 * Record a file this call has just created exclusively. When the record fails, the caller is the only code that knows the file is its own:
 * it removes it if the path still names its descriptor's inode, syncs the directory, and rethrows. A file that was replaced is left alone.
 */
export function recordCreated(path: string, fd: number, directory: string, record: () => void): void {
  try {
    record();
  } catch (error) {
    try {
      const named = lstatOrUndefined(path);
      const own = fstatSync(fd, { bigint: true });
      if (named?.isFile() && named.ino === own.ino && named.dev === own.dev) { unlinkSync(path); syncDirectory(directory); }
    } catch { /* the original failure is the one to report */ }
    throw error;
  }
}

export interface CleanupContext {
  readonly lease: LeaseAuthority;
  /** Called between an unlink and the sync of its parent; a crash test kills the process here. */
  readonly afterUnlink?: () => void;
}

/**
 * Remove both objects of an `ABORTED` operation; true when nothing unexplained remains. Each parent is
 * synced whether or not its object was still there, because a prior run may have unlinked it and died
 * before the sync.
 */
export function removeOwnedObjects(binding: BoundArchiveBinding, operation: PendingTrim, cleanup: CleanupContext): boolean {
  // The authority must be for this home as well as live: a ticket for another home cancels nothing here and unlinks nothing here.
  const mayUnlink = (): boolean => cleanup.lease.home === binding.home && cleanup.lease.held();
  const outcomes = [
    removeIfOwned(prefixPathOf(binding, operation.prefixObjectId), operation.prefixObject, cleanup, mayUnlink),
    removeIfOwned(join(binding.storeDir, archiveSegmentFileName(operation.prefixObjectId)), operation.prefixObject, cleanup, mayUnlink),
    removeIfOwned(successorPathOf(binding, operation.successorObjectId), operation.successorObject, cleanup, mayUnlink),
  ];
  syncDirectory(binding.storeDir);
  syncDirectory(binding.home);
  return !outcomes.includes("unexplained");
}

export type AbortOutcome =
  | { readonly kind: "cleaned" }
  /** The operation is aborted but an object at a reserved name is not accounted for; the next trim is refused. */
  | { readonly kind: "cleanup-outstanding"; readonly defect?: { readonly name: string; readonly message: string; readonly stack?: string } }
  /** The catalog would not record the abort, so the operation is still pending and no file was touched. */
  | { readonly kind: "abort-refused"; readonly refusal: string };

/**
 * Abort the operation, then remove its objects by identity, then confirm. Files are touched only after
 * the abort is durable, so a crash in between leaves an `ABORTED` operation the next start cleans up.
 */
export function abortAndClean(
  catalog: ArchiveCatalog, binding: BoundArchiveBinding, opId: string, reason: string, cleanup: CleanupContext, observed?: ObservedLive,
): AbortOutcome {
  try {
    if (catalog.lastTrim()?.phase !== "ABORTED") catalog.abortTrim(opId, reason.slice(0, 1_024), observed);
  } catch (error) {
    if (error instanceof ArchiveTrimError) return { kind: "abort-refused", refusal: error.kind };
    throw error;
  }
  // From here the abort is durable; the same cleanup runs for an operation resolution found already aborted.
  return cleanAborted(catalog, binding, opId, cleanup);
}

/** Cleanup of an operation already `ABORTED`; confirms only when every object is removed or was never there. */
export function cleanAborted(catalog: ArchiveCatalog, binding: BoundArchiveBinding, opId: string, cleanup: CleanupContext): AbortOutcome {
  const operation = catalog.lastTrim();
  if (!operation || operation.opId !== opId || operation.phase !== "ABORTED") return { kind: "abort-refused", refusal: "wrong-operation" };
  try {
    if (!removeOwnedObjects(binding, operation, cleanup)) return { kind: "cleanup-outstanding" };
  } catch (error) {
    // An errno-coded failure of an unlink, stat or sync leaves cleanup outstanding; anything else is a defect for the caller to raise.
    if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" && error.code.startsWith("E")) return { kind: "cleanup-outstanding" };
    const defect = error instanceof Error ? { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) } : { name: "Error", message: String(error) };
    return { kind: "cleanup-outstanding", defect };
  }
  try {
    catalog.confirmTrimCleanup(opId);
  } catch (error) {
    if (error instanceof ArchiveTrimError) return { kind: "cleanup-outstanding" };
    throw error;
  }
  return { kind: "cleaned" };
}
