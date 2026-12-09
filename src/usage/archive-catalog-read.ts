/**
 * What the serving process may know about a bound archive store without owning it: a short read-only
 * snapshot of the catalog, and a descriptor opened on one catalog object only after the object proves to
 * be the one the catalog names. Nothing here resolves a trim, rolls a journal back, takes the lease or writes.
 */
import { closeSync, fstatSync, lstatSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import {
  catalogTotalsFileName, identityOf, resolveStoreSegmentPath, sameIdentity, type ArchiveRefusalReason, type FileIdentity,
} from "./archive-binding";
import { isCompressedArchivePath } from "./archive-gzip";
import { ArchiveCatalogError, inspectArchiveBinding, openArchiveCatalog, type ArchiveCatalog, type BoundArchiveBinding } from "./archive-catalog";
import type { AttachedTotals, CatalogTotalsRecord } from "./archive-catalog-totals";
import { ArchiveTrimError, type LiveState, type PublishedSegment } from "./archive-catalog-trim";
import type { PendingArchiveDeletion } from "./archive-catalog-expiry";
import { tryFileFlock } from "../lib/file-flock";
import { registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { openReadOnly, revisionOf } from "./ledger-retention-files";
import { usageLogPath } from "./log";

/** Why a snapshot cannot be served now; every kind is retryable, none changes what is stored. */
export class ArchiveCatalogViewError extends Error {
  constructor(readonly kind: "pending-trim" | "changed" | "unavailable", readonly reason?: ArchiveRefusalReason | "creating") {
    super(`archive catalog view ${kind}${reason ? `: ${reason}` : ""}`);
    this.name = "ArchiveCatalogViewError";
  }
}

/** A changed version between the transaction and the check means a newer state: read again, this many times. */
const LOAD_ATTEMPTS = 3;

export interface ArchiveCatalogView {
  binding: BoundArchiveBinding;
  live: LiveState;
  segments: readonly PublishedSegment[];
  /** Every record, whatever its phase; only attached ones are readable. */
  totals: readonly CatalogTotalsRecord[];
  /** The span of every retired segment's rows; a legacy copy overlapping it stays withheld. */
  retired: { fromMs: number; throughMs: number } | null;
}

const lstatOrNothing = (path: string): BigIntStats | undefined => {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

/** The same file again, by inode and birth time; undefined when nothing is at the path. */
const stampOf = (path: string): string | undefined => {
  const stat = lstatOrNothing(path);
  return stat && `${stat.ino}:${stat.birthtimeNs}`;
};

/**
 * One retained read-only connection per bound home, and the last view read through it. While the connection's
 * `data_version` and the cheap identities (marker, store directory, catalog file, live ledger) are unchanged the
 * view is served without touching the store; a changed version rereads the records in one short read transaction and
 * redoes the full inspection, store inventory included. A foreign file that appears in the store directory is
 * therefore noticed at the next version change, not before; object reads verify their own identity regardless.
 */
interface Retained {
  binding: BoundArchiveBinding;
  catalog: ArchiveCatalog;
  markerStamp: string | undefined;
  version: number;
  /** Absent while a trim is pending, which is what the next read refuses with. */
  view: ArchiveCatalogView | undefined;
}

const retained = new Map<string, Retained>();
const spellings = new Map<string, string>();
const readAt = new WeakMap<ArchiveCatalogView, { catalog: ArchiveCatalog; version: number }>();
let hookRegistered = false;

/** A lock another connection holds (a worker's commit) is a retryable "changed", never a raw SQLite error. */
function contended<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code === "SQLITE_READONLY_ROLLBACK" || (error instanceof ArchiveTrimError && error.kind === "busy")) {
      throw new ArchiveCatalogViewError("changed");
    }
    throw error;
  }
}

function drop(home: string): void {
  const known = retained.get(home);
  retained.delete(home);
  try { known?.catalog.close(); } catch { /* already unusable */ }
}

const viewCloseListeners = new Set<() => void>();

/** Register a cleanup hook invoked whenever retained archive catalog views close. */
export function onArchiveCatalogViewsClose(listener: () => void): void {
  viewCloseListeners.add(listener);
}

/** Close every retained connection and forget the views; the process-shutdown hook and tests call it. */
export function closeArchiveCatalogViews(): void {
  for (const home of [...retained.keys()]) drop(home);
  spellings.clear();
  for (const listener of viewCloseListeners) {
    try { listener(); } catch { /* teardown must not throw */ }
  }
}

/** Marker, store directory and catalog file are still the files the view was read from. */
function intact(known: Retained): boolean {
  const { binding } = known;
  const file = (identity: { ino: string; birthNs: string } | null): string | undefined => identity ? `${identity.ino}:${identity.birthNs}` : undefined;
  return stampOf(binding.markerPath) === known.markerStamp && stampOf(binding.storeDir) === file(binding.identities.store)
    && stampOf(binding.catalogPath) === file(binding.identities.catalog);
}

/** The file readers will count beside the archive must be the published successor: a pre-trim ledger restored over it holds the archived rows again. */
function ledgerIsPublished(binding: BoundArchiveBinding, live: LiveState): boolean {
  if (live.epoch === 0) return true;
  const ledger = lstatOrNothing(usageLogPath(binding.home));
  return live.identity !== null && ledger !== undefined && ledger.isFile() && sameIdentity(live.identity, identityOf(ledger));
}

function serve(known: Retained): ArchiveCatalogView {
  if (!known.view) throw new ArchiveCatalogViewError("pending-trim");
  if (!ledgerIsPublished(known.binding, known.view.live)) throw new ArchiveCatalogViewError("changed");
  return known.view;
}

/** A lock or a hot journal another process holds is a retry; every other refusal is a catalog that cannot be read. */
const unavailable = (reason: ArchiveRefusalReason | "creating"): ArchiveCatalogViewError =>
  new ArchiveCatalogViewError(reason === "catalog-busy" || reason === "rollback-required" ? "changed" : "unavailable", reason);

/** A changed version, or a first look: reinspect the store, reuse the connection when it is still the catalog's, and read the records once. */
function refresh(home: string): ArchiveCatalogView | undefined {
  const marker = inspectArchiveBinding(home, "marker");
  if (marker.state === "unbound") { drop(spellings.get(home) ?? home); return undefined; }
  if (marker.state !== "bound") { drop(spellings.get(home) ?? home); throw unavailable(marker.state === "refused" ? marker.reason : "creating"); }
  const binding = inspectArchiveBinding(home, "reader");
  if (binding.state !== "bound") { drop(marker.home); throw unavailable(binding.state === "refused" ? binding.reason : "creating"); }
  let known = retained.get(binding.home);
  if (known && (known.binding.storeId !== binding.storeId || !sameIdentity(known.binding.identities.catalog, binding.identities.catalog))) {
    drop(binding.home);
    known = undefined;
  }
  if (!known) {
    try {
      // Passive: the store's raw entries were inventoried just above, and belong to the worker while it builds.
      known = { binding, catalog: openArchiveCatalog(binding, "read-only", undefined, "passive"), markerStamp: undefined, version: 0, view: undefined };
    } catch (error) {
      if (error instanceof ArchiveCatalogError) throw unavailable(error.reason);
      throw error;
    }
    if (!hookRegistered) {
      hookRegistered = true;
      registerOptionalShutdownHook("usage-archive-catalog-views", closeArchiveCatalogViews);
    }
    retained.set(binding.home, known);
  }
  spellings.set(home, binding.home);
  const { catalog } = known;
  for (let attempt = 0; attempt < LOAD_ATTEMPTS; attempt++) {
    try {
      const read = contended(() => catalog.readSnapshot(() => {
        const live = catalog.liveState();
        const retired = catalog.retiredSpan();
        const version = catalog.dataVersion();
        if (catalog.pendingTrim()) return { live, version, retired, segments: undefined, totals: [] };
        const segments = catalog.publishedSegments();
        const ids = new Set(segments.map(segment => segment.segmentId));
        return { live, version, retired, segments, totals: catalog.totalsRecords().filter(record => ids.has(record.segmentId)) };
      }));
      // A commit after the transaction ended is a newer state than the one just read: read again.
      if (contended(() => catalog.dataVersion()) !== read.version) continue;
      known.binding = binding;
      known.markerStamp = stampOf(binding.markerPath);
      known.version = read.version;
      known.view = read.segments && { binding, live: read.live, segments: read.segments, totals: read.totals, retired: read.retired };
      if (known.view) readAt.set(known.view, { catalog, version: read.version });
      return serve(known);
    } catch (error) {
      // A hot journal on the read connection is the worker's unfinished commit; the connection is reopened on the retry.
      if (error instanceof ArchiveCatalogViewError && error.kind === "changed") drop(binding.home);
      // A committed record that does not decode is damage, not contention: the connection is dropped and the next read starts over.
      if (error instanceof ArchiveTrimError && error.kind === "corrupt-record") { drop(binding.home); throw unavailable("binding-invalid"); }
      throw error;
    }
  }
  throw new ArchiveCatalogViewError("changed");
}

/** The home's catalog as it is now; undefined for a home with no archive binding, which keeps its legacy reads. */
export function readArchiveCatalogView(home: string): ArchiveCatalogView | undefined {
  const known = retained.get(spellings.get(home) ?? home);
  if (known && intact(known)) {
    let current: number | undefined;
    try { current = contended(() => known.catalog.dataVersion()); } catch (error) { drop(known.binding.home); if (error instanceof ArchiveCatalogViewError) throw error; }
    if (current === known.version) return serve(known);
  }
  return refresh(home);
}

/** Throws unless the connection's version is the one the view was read at and the files are still the ones it was read from; it rereads nothing. */
export function assertArchiveCatalogViewCurrent(view: ArchiveCatalogView): void {
  const known = retained.get(view.binding.home);
  const stamp = readAt.get(view);
  if (!known || !stamp || known.catalog !== stamp.catalog || !intact(known) || contended(() => known.catalog.dataVersion()) !== stamp.version
    || !ledgerIsPublished(view.binding, view.live)) throw new ArchiveCatalogViewError("changed");
}

/** What an open descriptor must still be: a regular single-link file on the store's device with the recorded identity, length and revision, and the one its name resolves to. */
function matchesRecorded(
  fd: number, path: string, store: BigIntStats, recorded: { identity: FileIdentity; bytes: number; revision: string; compressed?: boolean },
): boolean {
  const stat = fstatSync(fd, { bigint: true });
  const named = lstatOrNothing(path);
  const recordedSize = recorded.compressed ? Number(recorded.revision.split(":")[0]) : recorded.bytes;
  return stat.isFile() && stat.nlink === 1n && stat.dev === store.dev && sameIdentity(recorded.identity, identityOf(stat))
    && Number(stat.size) === recordedSize && revisionOf(stat) === recorded.revision
    && named !== undefined && named.isFile() && named.dev === stat.dev && named.ino === stat.ino;
}

/** The store directory, only while it is the one the binding recorded. */
function verifiedStore(binding: BoundArchiveBinding): BigIntStats | undefined {
  const store = lstatOrNothing(binding.storeDir);
  return store && store.isDirectory() && sameIdentity(binding.identities.store, identityOf(store)) ? store : undefined;
}

const isMissing = (error: unknown): boolean => error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";

/**
 * Open the named catalog object and hand `read` a descriptor, only while it is that object: a regular
 * single-link file on the store's current device (a persisted device number is never compared, since btrfs
 * can renumber it across a boot), with the recorded identity, length and nanosecond revision, and the one
 * the name resolves to. The same is checked again after `read`; any mismatch, or a segment whose receipt
 * recorded no revision, returns nothing and the caller treats the object as failed. A shared lock on that
 * same descriptor is taken before the first check and held until it closes, so expiry cannot unlink the
 * object under a reader: an exclusive holder is "changed" (retry), and a platform without `flock` is "unavailable".
 */
export async function withVerifiedArchiveObject<T>(
  binding: BoundArchiveBinding, object: PublishedSegment | AttachedTotals, read: (fd: number, path: string) => Promise<T>,
): Promise<T | undefined> {
  if (object.revision === undefined) return undefined;
  const path = "phase" in object
    ? join(binding.storeDir, catalogTotalsFileName(object.segmentId))
    : resolveStoreSegmentPath(binding.storeDir, object.segmentId);
  const recorded = {
    identity: object.identity, bytes: object.bytes, revision: object.revision,
    compressed: !("phase" in object) && isCompressedArchivePath(path),
  };
  const store = verifiedStore(binding);
  if (!store) return undefined;
  let fd: number;
  try {
    fd = openReadOnly(path);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") return undefined;
    throw error;
  }
  try {
    const lock = tryFileFlock(fd, "shared");
    if (lock !== "locked") throw new ArchiveCatalogViewError(lock === "contended" ? "changed" : "unavailable");
    if (!matchesRecorded(fd, path, store, recorded)) return undefined;
    const result = await read(fd, path);
    return matchesRecorded(fd, path, store, recorded) ? result : undefined;
  } finally {
    closeSync(fd);
  }
}

export type ArchiveObjectForExpiry = { kind: "locked"; fd: number; path: string } | { kind: "absent" | "held" | "unverified" };

/**
 * One object of a pending deletion, opened for removal: the exclusive lock is taken first, and only then is the
 * object checked against the recorded identity, length and revision by the predicate readers use. `locked` hands the
 * descriptor to the caller, which closes it (closing drops the lock); `held` is a reader or a build holding the
 * object; `absent` is a missing name (or an object the slot does not record); anything else, a substituted or
 * hard-linked file or no locking support, is `unverified` and is left alone.
 */
export function openArchiveObjectForExpiry(binding: BoundArchiveBinding, deletion: PendingArchiveDeletion, object: "raw" | "totals"): ArchiveObjectForExpiry {
  const recorded = object === "raw" ? deletion.raw : deletion.totals;
  if (recorded === null) return { kind: "absent" };
  if (!("revision" in recorded) || recorded.revision === undefined) return { kind: "unverified" };
  const store = verifiedStore(binding);
  if (!store) return { kind: "unverified" };
  const path = object === "raw"
    ? resolveStoreSegmentPath(binding.storeDir, deletion.raw.segmentId)
    : join(binding.storeDir, catalogTotalsFileName(deletion.raw.segmentId));
  let fd: number;
  try {
    fd = openReadOnly(path);
  } catch (error) {
    return { kind: isMissing(error) ? "absent" : "unverified" };
  }
  // The descriptor is the caller's only once it is handed over: any other exit, a verifier that throws included, closes it and drops the lock.
  let handedOver = false;
  try {
    const lock = tryFileFlock(fd, "exclusive");
    if (lock === "locked" && matchesRecorded(fd, path, store, {
      identity: recorded.identity, bytes: recorded.bytes, revision: recorded.revision,
      compressed: object === "raw" && isCompressedArchivePath(path),
    })) {
      handedOver = true;
      return { kind: "locked", fd, path };
    }
    return { kind: lock === "contended" ? "held" : "unverified" };
  } finally {
    if (!handedOver) closeSync(fd);
  }
}
