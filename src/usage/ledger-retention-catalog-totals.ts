/**
 * The worker's build of one published segment's totals object. It scans the segment through a descriptor
 * verified against the catalog, writes the totals as the catalog-owned file `totals-<segment id>.json` in the
 * store directory (never in the legacy archive directory), and attaches it. The crash rule is the catalog's
 * three phases: the name is reserved first, the created file's identity is recorded before its first byte,
 * and only a synced, complete file is attached. A later build removes an object it recorded but never
 * attached by that identity and starts over; a file at the name that no record explains is refused, never adopted.
 */
import { closeSync, constants, fstatSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import { catalogTotalsFileName, identityOf, syncDirectory, type FileIdentity } from "./archive-binding";
import { ArchiveCatalogError, openArchiveCatalog, recoverArchiveBinding, type ArchiveCatalog, type BoundArchiveBinding } from "./archive-catalog";
import { ArchiveCatalogViewError, withVerifiedArchiveObject } from "./archive-catalog-read";
import { CATALOG_TOTALS_MAX_BYTES } from "./archive-catalog-totals";
import { ArchiveTrimError, type PublishedSegment } from "./archive-catalog-trim";
import type { LeaseAuthority } from "./archive-lease";
import { workerLease } from "./archive-worker-lease";
import { installUserCostSnapshot } from "./user-cost-overlays";
import { buildArchiveTotals, type ArchiveBuildFailure } from "./archive-totals";
import { OwnedFd, openExclusive, revisionOf, writeFully } from "./ledger-retention-files";
import { lstatOrUndefined, prefixPathOf, removeIfOwned } from "./ledger-retention-objects";
import type { RetentionRequest } from "./ledger-retention-protocol";

export type CatalogTotalsOutcome =
  | { kind: "attached" } | { kind: "pending" } | { kind: "failed"; failure: ArchiveBuildFailure };

type Checkpoint = (phase: "reserved" | "created" | "synced" | "attached") => void;
const failed = (failure: ArchiveBuildFailure): CatalogTotalsOutcome => ({ kind: "failed", failure });
const SCAN_WATCH_MS = 200;

/**
 * The build's object: created exclusively, or, when a build killed between create and record left an empty file under
 * this `reserved` record, that file opened through its own descriptor (no create, no truncate, no link followed) and
 * adopted only if it is a regular, single-link, zero-length file on the store's device. Nothing is unlinked here;
 * anything else is refused and left as it is.
 */
function openOwnObject(path: string, storeDir: string): number {
  try {
    return openExclusive(path);
  } catch (error) {
    if (!(error !== null && typeof error === "object" && "code" in error && error.code === "EEXIST")) throw error;
    let fd: number;
    try { fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw error; }
    const stat = fstatSync(fd, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n && stat.size === 0n && stat.dev === lstatOrUndefined(storeDir)?.dev) return fd;
    closeSync(fd);
    throw error;
  }
}

async function build(
  catalog: ArchiveCatalog, binding: BoundArchiveBinding, lease: LeaseAuthority, raw: PublishedSegment, checkpoint?: Checkpoint,
): Promise<CatalogTotalsOutcome> {
  const { segmentId } = raw;
  const path = join(binding.storeDir, catalogTotalsFileName(segmentId));
  if (catalog.pendingTrim()) return { kind: "pending" };
  const record = catalog.reserveTotals(raw);
  if (record.phase === "attached") return { kind: "attached" };
  checkpoint?.("reserved");
  // Only the file with the recorded identity goes, and the directory is synced before the record returns to `reserved`.
  const dropRecordedObject = (identity: FileIdentity): boolean => {
    if (removeIfOwned(path, { objectId: segmentId, ...identity }, { lease }, () => lease.held()) === "unexplained") return false;
    syncDirectory(binding.storeDir);
    catalog.resetTotalsObject(raw, identity);
    return true;
  };
  // An earlier build died holding this object.
  if (record.phase === "created" && !dropRecordedObject(record.identity)) return failed({ reason: "io-error", code: "EEXIST" });
  const abort = new AbortController();
  const watch = setInterval(() => { if (!lease.held()) abort.abort(); }, SCAN_WATCH_MS);
  let totals;
  try {
    totals = await withVerifiedArchiveObject(binding, raw, fd => buildArchiveTotals(prefixPathOf(binding, segmentId), { borrowedFd: fd, catalog: true, signal: abort.signal }));
  } catch (error) {
    // Expiry holds the segment: nothing was built, and the next request asks again.
    if (error instanceof ArchiveCatalogViewError && error.kind === "changed") return { kind: "pending" };
    throw error;
  } finally {
    clearInterval(watch);
  }
  if (!totals || totals.bytes !== raw.bytes) return failed({ reason: "segment-changed" });
  // A reader decodes at most this much, so a larger object would be attached and never read: refuse before any file exists.
  const bytes = Buffer.from(JSON.stringify(totals));
  if (bytes.length > CATALOG_TOTALS_MAX_BYTES) {
    if (!lease.held()) return { kind: "pending" };
    if (lstatOrUndefined(path)) {
      // A build killed between create and record left its empty file at the name. Take it as that build would have
      // (the same adoption rule, then its identity recorded) and drop it by that identity, so the reservation can
      // go and the segment can expire. Any other occupant is refused and left, as in a build that fits.
      const leftover = new OwnedFd(openOwnObject(path, binding.storeDir));
      let identity: FileIdentity;
      try {
        identity = identityOf(fstatSync(leftover.fd, { bigint: true }));
        catalog.recordTotalsObject(raw, identity);
      } finally {
        leftover.close();
      }
      if (!dropRecordedObject(identity)) return failed({ reason: "io-error", code: "EEXIST" });
    }
    catalog.clearTotalsReservation(raw);
    return failed({ reason: "build-error" });
  }
  // A cancelled build creates nothing: the catalog would refuse to record the file.
  if (!lease.held()) return { kind: "pending" };
  const file = new OwnedFd(openOwnObject(path, binding.storeDir));
  let attached = false;
  let created: FileIdentity | undefined;
  try {
    const identity = identityOf(fstatSync(file.fd, { bigint: true }));
    created = identity;
    try {
      catalog.recordTotalsObject(raw, identity);
    } catch (error) {
      // The file is this call's own, so it goes by identity even when the cancellation that refused the record also revoked the lease cell.
      removeIfOwned(path, { objectId: segmentId, ...identity }, { lease }, () => true);
      syncDirectory(binding.storeDir);
      throw error;
    }
    checkpoint?.("created");
    writeFully(file.fd, bytes, bytes.length, 0);
    fsyncSync(file.fd);
    syncDirectory(binding.storeDir);
    checkpoint?.("synced");
    const stat = fstatSync(file.fd, { bigint: true });
    const named = lstatOrUndefined(path);
    if (!named || named.ino !== stat.ino || stat.nlink !== 1n) return failed({ reason: "segment-changed" });
    catalog.attachTotals(raw, { segmentId, phase: "attached", identity, bytes: Number(stat.size), revision: revisionOf(stat) });
    attached = true;
    checkpoint?.("attached");
  } finally {
    file.close();
    // A cancelled build takes its own object away by identity (the catalog refuses further writes, so its record stays `created`, which a later build clears).
    if (!attached && created && !lease.held()) {
      removeIfOwned(path, { objectId: segmentId, ...created }, { lease }, () => true);
      syncDirectory(binding.storeDir);
    }
  }
  return { kind: "attached" };
}

/** A transient condition is `pending`, an expected refusal or I/O failure is typed, and anything else is a defect and propagates. */
function outcomeOf(error: unknown, lease: LeaseAuthority): CatalogTotalsOutcome {
  if (!lease.held()) return { kind: "pending" };
  if (error instanceof ArchiveTrimError) {
    return ["operation-unresolved", "busy", "stale-lease"].includes(error.kind) ? { kind: "pending" } : failed({ reason: "build-error" });
  }
  const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
  if (typeof code === "string") return failed({ reason: "io-error", code });
  throw error;
}

export async function buildCatalogTotals(
  command: Extract<RetentionRequest, { type: "build-totals" }>, checkpoint?: Checkpoint,
): Promise<CatalogTotalsOutcome> {
  const { ticket } = command;
  // Rows are priced with the serving process's rates; the worker's own registry starts empty.
  installUserCostSnapshot(command.pricing);
  const lease = workerLease(ticket);
  if (!lease.held()) return { kind: "pending" };
  const binding = recoverArchiveBinding(ticket.home, lease);
  if (binding.state !== "bound" || (ticket.storeId !== undefined && binding.storeId !== ticket.storeId)) {
    return binding.state === "refused" && binding.reason === "catalog-busy" ? { kind: "pending" } : failed({ reason: "build-error" });
  }
  let catalog: ArchiveCatalog;
  try {
    catalog = openArchiveCatalog(binding, "owner", lease);
  } catch (error) {
    if (error instanceof ArchiveCatalogError) return error.reason === "catalog-busy" ? { kind: "pending" } : failed({ reason: "build-error" });
    throw error;
  }
  try {
    const raw = catalog.publishedSegments().find(segment => segment.segmentId === command.segmentId);
    // A segment whose receipt kept no revision can never be opened for reading, so no totals are built for it.
    if (!raw || raw.revision === undefined) return failed({ reason: "segment-changed" });
    return await build(catalog, binding, lease, raw, checkpoint);
  } catch (error) {
    return outcomeOf(error, lease);
  } finally {
    catalog.close();
  }
}
