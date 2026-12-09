/**
 * The file work of one ledger trim, as plain functions over paths, descriptors and a catalog object.
 *
 * `prepareTrim` runs with no append fence held: it picks a row-aligned cut, copies the oldest bytes
 * (the prefix P) into the archive store and the newest (the successor S) beside the ledger, verifies
 * both against the source, and catches S up with rows appended meanwhile. `PreparedTrim.finalize`
 * runs with the append fence held and is the only step that may rename: it copies the last delta,
 * records the cutover, renames S over the ledger and publishes. Every failure before the rename aborts
 * the operation and removes only objects it can prove it created; a failure at or after the rename is
 * never an abort. Nothing here touches the appender or schedules a retry.
 */
import { fdatasyncSync, fstatSync, fsyncSync, renameSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { archiveSegmentFileName, identityOf, syncDirectory, type FileIdentity } from "./archive-binding";
import { hashAndMeasureGunzipFd, writeGzipRangeFromFd } from "./archive-gzip";
import type { ArchiveCatalog, BoundArchiveBinding } from "./archive-catalog";
import {
  ArchiveTrimError, type CutoverReady, type LiveIdentity, type PendingTrim, type PublishedCutover, type SealedPrefix,
} from "./archive-catalog-trim";
import type { LeaseAuthority } from "./archive-lease";
import { FENCED_DELTA_LIMIT_BYTES, USAGE_LEDGER_RETENTION_TARGET_RATIO, USAGE_LEDGER_TRIM_ATTEMPT_MS, usageLedgerTrimPreparationHeadroom } from "./retention-contract";
import { USAGE_LEDGER_MAX_LINE_BYTES } from "./ledger-scanner";
import {
  LF, OwnedFd, RowTimeBounds, copyRange, firstBoundaryAtOrAfter, hashRange, lastBoundaryBefore, newCopyTarget, openExclusive,
  openReadOnly, readFully, revisionOf, sizeOf, writeFully, type CopyTarget,
} from "./ledger-retention-files";
import {
  abortAndClean, lstatOrUndefined, recordCreated, liveIdentityOf, livePathOf, observeLive, onHomeMount, prefixIsRecorded, prefixPathOf, sameLiveIdentity, successorPathOf,
  type AbortOutcome, type CleanupContext,
} from "./ledger-retention-objects";

/** Free space beyond the successor and the delta that the live volume must keep for appends. */
const APPEND_RESERVE_BYTES = 64 * 1024 * 1024;
const CATCH_UP_PASSES = 2;

/** The most a successor may hold: what the trim leaves the ledger after its own growth. */
export const successorLimit = (maxBytes: number): number => Math.floor(maxBytes * USAGE_LEDGER_RETENTION_TARGET_RATIO);
/** The most the kept suffix may hold: 90% of the ceiling, or more when `maxPrefixBytes` caps what one cut archives. */
const retainedLimit = (input: TrimInput, size: number): number => Math.max(successorLimit(input.maxBytes),
  size - (input.maxPrefixBytes ?? size) + FENCED_DELTA_LIMIT_BYTES + usageLedgerTrimPreparationHeadroom(input.maxBytes));

export type TrimDeferReason =
  | "source-unavailable" | "source-unsuitable" | "ceiling-too-small" | "no-boundary" | "empty-prefix" | "empty-suffix" | "low-space"
  | "operation-unresolved" | "cleanup-outstanding" | "binding-mismatch" | "object-exists" | "verification-failed" | "oversized-final-delta"
  | "unfenced-tail" | "successor-too-large" | "source-changed" | "attempt-timeout" | "lease-lost" | "catalog-refused" | "io-error" | "appender-unavailable";

/** Named for what has just become durable; a test kills the process or perturbs the files at one. */
export type TrimCheckpoint =
  | "preparing" | "prefix-recorded" | "prefix-chunk" | "prefix-sealed" | "successor-recorded" | "successor-staged" | "catch-up"
  | "cutover-ready" | "before-rename" | "renamed" | "directory-synced" | "published" | "object-unlinked";

export interface TrimInput {
  readonly binding: BoundArchiveBinding;
  /** An owner catalog; the caller closes it. */
  readonly catalog: ArchiveCatalog;
  readonly lease: LeaseAuthority;
  readonly maxBytes: number;
  readonly maxPrefixBytes?: number;
  readonly bootNonce: string;
  /** Free bytes on the filesystem holding `path`; defaults to `statfs`. */
  readonly freeBytes?: (path: string) => number;
  readonly checkpoint?: (name: TrimCheckpoint) => void;
  /** How long an attempt may take before it reaches the fence; defaults to five minutes. */
  readonly attemptMs?: number;
}

export type TrimDeferral = {
  readonly kind: "deferred";
  readonly reason: TrimDeferReason;
  /** `confirmed`: an operation was aborted and its objects are gone; `outstanding`: aborted, an object remains; `pending`: the abort was refused; `none`: no operation began. */
  readonly cleanup: "confirmed" | "outstanding" | "pending" | "none";
  /** An exception that was not an expected I/O failure, raised while cleaning up after a durable abort; the caller rethrows it once the appender is settled. */
  readonly defect?: { readonly name: string; readonly message: string; readonly stack?: string };
};

export interface PublishedTrim {
  readonly kind: "published";
  readonly publication: PublishedCutover;
  readonly prefixBytes: number;
  readonly successorBytes: number;
}

export type FinalizeOutcome =
  | PublishedTrim
  | TrimDeferral
  /** The rename may have happened; the operation stays pending and the appender stays frozen. */
  | { readonly kind: "cutover-uncertain"; readonly detail: string };

export type PrepareOutcome =
  | { readonly kind: "unchanged"; readonly bytes: number }
  | TrimDeferral
  | { readonly kind: "prepared"; readonly trim: PreparedTrim };

export interface PreparedTrim {
  readonly opId: string;
  readonly source: LiveIdentity;
  /** With the append fence held: pass the descriptor `freezeLedgerAppends` detached, or undefined to open the ledger read-only. Takes ownership of it. */
  finalize(detachedFd: number | undefined): FinalizeOutcome;
  /** Give up before any fence: abort, clean up, release descriptors. */
  abandon(reason: TrimDeferReason): TrimDeferral;
}

class Deferred extends Error {
  constructor(readonly reason: TrimDeferReason) {
    super(`trim deferred: ${reason}`);
  }
}

const errnoOf = (error: unknown): unknown => (error !== null && typeof error === "object" && "code" in error ? error.code : undefined);

/** The typed reason a failure maps to; a defect (anything unrecognized) is rethrown by the caller. */
function deferralOf(error: unknown): TrimDeferReason {
  if (error instanceof Deferred) return error.reason;
  if (error instanceof ArchiveTrimError) return error.kind === "stale-lease" ? "lease-lost" : "catalog-refused";
  if (errnoOf(error) === "EEXIST") return "object-exists";
  if (typeof errnoOf(error) === "string") return "io-error";
  throw error;
}

const defaultFree = (path: string): number => {
  const stats = statfsSync(path);
  return Number(stats.bavail) * Number(stats.bsize);
};

/** Whether both volumes can hold what the trim adds; one shared filesystem must hold the sum. */
function hasSpace(input: TrimInput, prefixBytes: number, suffixBytes: number, keep: number): boolean {
  const free = input.freeBytes ?? defaultFree;
  const { binding } = input;
  // The successor may grow to its limit while it is staged, so that, not today's suffix, is what the volume must hold.
  const liveNeed = Math.max(suffixBytes, keep) + FENCED_DELTA_LIMIT_BYTES + APPEND_RESERVE_BYTES;
  if (binding.identities.home.mount.source === binding.identities.archive.mount.source) return free(binding.home) >= prefixBytes + liveNeed;
  return free(binding.storeDir) >= prefixBytes && free(binding.home) >= liveNeed;
}

interface Captured {
  readonly file: OwnedFd;
  readonly identity: LiveIdentity;
  readonly size: number;
  readonly revision: string;
  readonly cut: number;
  /** The most the kept suffix may hold, fixed at capture so growth during the cut is judged against the same bound. */
  readonly keep: number;
}

/** Open and judge the ledger; a `Deferred` carries the reason the caller reports. */
function capture(input: TrimInput, deadline: number): Captured | { readonly bytes: number } | Deferred {
  const { binding } = input;
  let file: OwnedFd;
  try {
    file = new OwnedFd(openReadOnly(livePathOf(binding)));
  } catch (error) {
    if (typeof errnoOf(error) === "string") return new Deferred("source-unavailable");
    throw error;
  }
  let kept = false;
  try {
    const stat = fstatSync(file.fd, { bigint: true });
    const named = lstatOrUndefined(livePathOf(binding));
    const size = Number(stat.size);
    if (!stat.isFile() || stat.nlink !== 1n || !named || named.ino !== stat.ino || !onHomeMount(binding, stat)) return new Deferred("source-unsuitable");
    if (size <= input.maxBytes) return { bytes: size };
    const target = retainedLimit(input, size);
    const room = FENCED_DELTA_LIMIT_BYTES + usageLedgerTrimPreparationHeadroom(input.maxBytes);
    if (target <= room) return new Deferred("ceiling-too-small");
    const check = (): void => {
      if (!input.lease.held()) throw new Deferred("lease-lost");
      if (Date.now() > deadline) throw new Deferred("attempt-timeout");
    };
    // The first row boundary at or after the byte where the kept suffix would start; a row longer than the scanner reads is not searched past.
    const cut = firstBoundaryAtOrAfter(file.fd, size - (target - room) - 1, size, USAGE_LEDGER_MAX_LINE_BYTES + 2, check);
    if (cut === undefined) return new Deferred("no-boundary");
    if (cut <= 0) return new Deferred("empty-prefix");
    if (cut >= size) return new Deferred("empty-suffix");
    if (size - cut > target) return new Deferred("successor-too-large");
    if (!hasSpace(input, cut, size - cut, target)) return new Deferred("low-space");
    kept = true;
    return { file, identity: liveIdentityOf(binding, stat), size, revision: revisionOf(stat), cut, keep: target };
  } catch (error) {
    if (error instanceof Deferred) return error;
    throw error;
  } finally {
    // Only a plan that goes on to stage keeps the descriptor; every other return closes it once, here.
    if (!kept) file.close();
  }
}

/** The staged state of one attempt, shared by the preparation and the fenced finalization. */
interface Attempt {
  readonly input: TrimInput;
  readonly operation: PendingTrim;
  readonly source: Captured;
  readonly deadline: number;
  successor: { readonly file: OwnedFd; readonly target: CopyTarget } | undefined;
  sealed: SealedPrefix | undefined;
  prefixCompressedBytes: number | undefined;
  /** What `recordOwnedTrimObject` was given for P, read from the descriptor that created it. */
  prefixFile: FileIdentity | undefined;
  /** The descriptor whose hash was checked, kept open with its revision so the last look can tell a later rewrite. */
  prefixChecked: { readonly file: OwnedFd; readonly revision: string; readonly compressedBytes: number } | undefined;
  /** Source bytes `[cut, stagedEof)` are in S. */
  stagedEof: number;
}

/** Cancellation and deadline, asked before every chunk and before each new file. */
function ensureAlive(attempt: Attempt): void {
  if (!attempt.input.lease.held()) throw new Deferred("lease-lost");
  if (Date.now() > attempt.deadline) throw new Deferred("attempt-timeout");
}

const cleanupOf = (input: TrimInput): CleanupContext => ({
  lease: input.lease, ...(input.checkpoint ? { afterUnlink: () => input.checkpoint?.("object-unlinked") } : {}),
});

function release(attempt: Attempt): void {
  attempt.source.file.close();
  attempt.successor?.file.close();
  attempt.prefixChecked?.file.close();
}

function conclude(attempt: Attempt, reason: TrimDeferReason, outcome: AbortOutcome): TrimDeferral {
  release(attempt);
  switch (outcome.kind) {
    case "cleaned": return { kind: "deferred", reason, cleanup: "confirmed" };
    case "cleanup-outstanding": return { kind: "deferred", reason, cleanup: "outstanding", ...(outcome.defect ? { defect: outcome.defect } : {}) };
    case "abort-refused": return { kind: "deferred", reason, cleanup: "pending" };
  }
}

async function stagePrefix(attempt: Attempt): Promise<void> {
  const { input, operation, source } = attempt;
  const { binding, catalog, checkpoint } = input;
  // A lease lost before the file exists leaves nothing for the next start to explain.
  ensureAlive(attempt);
  if (lstatOrUndefined(join(binding.storeDir, archiveSegmentFileName(operation.prefixObjectId))) !== undefined) {
    throw new Deferred("object-exists");
  }
  const file = new OwnedFd(openExclusive(prefixPathOf(binding, operation.prefixObjectId)));
  try {
    attempt.prefixFile = identityOf(fstatSync(file.fd, { bigint: true }));
    recordCreated(prefixPathOf(binding, operation.prefixObjectId), file.fd, binding.storeDir, () => catalog.recordOwnedTrimObject(operation.opId, { objectId: operation.prefixObjectId, ...attempt.prefixFile! }));
    checkpoint?.("prefix-recorded");
    const times = new RowTimeBounds();
    const written = await writeGzipRangeFromFd({
      sourceFd: source.file.fd,
      destFd: file.fd,
      startOffset: 0,
      endOffset: source.cut,
      shouldContinue: () => ensureAlive(attempt),
      onSourceChunk: chunk => {
        times.push(chunk);
        checkpoint?.("prefix-chunk");
      },
    });
    if (written.uncompressedBytes !== source.cut) throw new Deferred("source-changed");
    fsyncSync(file.fd);
    syncDirectory(binding.storeDir);
    attempt.prefixCompressedBytes = written.compressedBytes;
    attempt.sealed = { objectId: operation.prefixObjectId, bytes: written.uncompressedBytes, sha256: written.uncompressedSha256, rows: times.result() };
  } finally {
    file.close();
  }
  catalog.sealPrefix(operation.opId, attempt.sealed);
  checkpoint?.("prefix-sealed");
}

async function stageSuccessor(attempt: Attempt): Promise<void> {
  const { input, operation, source } = attempt;
  const { binding, catalog, checkpoint } = input;
  const limit = source.keep;
  ensureAlive(attempt);
  const file = new OwnedFd(openExclusive(successorPathOf(binding, operation.successorObjectId), true));
  const target = newCopyTarget(file.fd);
  attempt.successor = { file, target };
  recordCreated(successorPathOf(binding, operation.successorObjectId), file.fd, binding.home, () => catalog.recordOwnedTrimObject(operation.opId, { objectId: operation.successorObjectId, ...identityOf(fstatSync(file.fd, { bigint: true })) }));
  checkpoint?.("successor-recorded");
  const size = sizeOf(source.file.fd);
  if (size - source.cut > limit) throw new Deferred("successor-too-large");
  const head = lastBoundaryBefore(source.file.fd, source.cut, size, () => ensureAlive(attempt));
  if (head === undefined) throw new Deferred("source-changed");
  await copyRange(source.file.fd, source.cut, head, target, () => ensureAlive(attempt));
  attempt.stagedEof = head;
  fdatasyncSync(file.fd);
  checkpoint?.("successor-staged");
}

/** Prefix and successor must equal the source bytes they were copied from, read back from disk. */
async function verifyStaged(attempt: Attempt): Promise<void> {
  const { input, source, successor, sealed, prefixFile, prefixCompressedBytes } = attempt;
  if (!successor || !sealed || !prefixFile || prefixCompressedBytes === undefined) throw new Deferred("verification-failed");
  const check = (): void => ensureAlive(attempt);
  const prefix = new OwnedFd(openReadOnly(prefixPathOf(input.binding, attempt.operation.prefixObjectId)));
  try {
    const stat = fstatSync(prefix.fd, { bigint: true });
    // The descriptor must be the recorded object itself, alone: a second link means something else can still change it.
    if (!stat.isFile() || stat.nlink !== 1n || identityOf(stat).ino !== prefixFile.ino || identityOf(stat).birthNs !== prefixFile.birthNs || Number(stat.size) !== prefixCompressedBytes) {
      throw new Deferred("verification-failed");
    }
    let decompressed: { bytes: number; sha256: string };
    try {
      decompressed = await hashAndMeasureGunzipFd(prefix.fd, prefixCompressedBytes, { shouldContinue: check });
    } catch (error) {
      if (error instanceof Deferred) throw error;
      throw new Deferred("verification-failed");
    }
    if (decompressed.bytes !== sealed.bytes || decompressed.sha256 !== sealed.sha256) throw new Deferred("verification-failed");
    // Taken after the hash, from the same descriptor: a write between the two would be hashed unseen and published under this hash.
    const hashed = fstatSync(prefix.fd, { bigint: true });
    if (revisionOf(hashed) !== revisionOf(stat)) throw new Deferred("verification-failed");
    attempt.prefixChecked = { file: prefix, revision: revisionOf(hashed), compressedBytes: prefixCompressedBytes };
  } catch (error) {
    prefix.close();
    throw error;
  }
  const stagedLength = attempt.stagedEof - source.cut;
  const [fromSource, fromSuccessor] = [
    await hashRange(source.file.fd, source.cut, stagedLength, check), await hashRange(successor.file.fd, 0, stagedLength, check),
  ];
  if (fromSource === undefined || fromSource !== fromSuccessor || fromSuccessor !== successor.target.hash.copy().digest("hex")) {
    throw new Deferred("verification-failed");
  }
}

/** Append the rows that landed meanwhile, whole rows only; what is left must fit the fenced delta and the successor the ceiling. */
async function catchUp(attempt: Attempt): Promise<void> {
  const { source, successor, input } = attempt;
  const limit = source.keep;
  const check = (): void => ensureAlive(attempt);
  for (let pass = 0; pass < CATCH_UP_PASSES; pass++) {
    input.checkpoint?.("catch-up");
    const size = sizeOf(source.file.fd);
    if (size - source.cut > limit) throw new Deferred("successor-too-large");
    const end = lastBoundaryBefore(source.file.fd, attempt.stagedEof, size, check);
    if (end === undefined || end <= attempt.stagedEof) break;
    await copyRange(source.file.fd, attempt.stagedEof, end, successor!.target, check);
    attempt.stagedEof = end;
  }
  const size = sizeOf(source.file.fd);
  if (size - source.cut > limit) throw new Deferred("successor-too-large");
  if (size - attempt.stagedEof > FENCED_DELTA_LIMIT_BYTES) throw new Deferred("oversized-final-delta");
  fdatasyncSync(successor!.file.fd);
}

function stillTheLedger(attempt: Attempt): void {
  const named = lstatOrUndefined(livePathOf(attempt.input.binding));
  if (!named || String(named.ino) !== attempt.source.identity.ino) throw new Deferred("source-changed");
}

/**
 * Plan and stage a trim. Resolves `unchanged` at or under the ceiling, `deferred` with a typed reason
 * (aborting and cleaning an operation that began), or `prepared`, holding open descriptors until
 * `finalize` or `abandon`.
 */
export async function prepareTrim(input: TrimInput): Promise<PrepareOutcome> {
  // Inputs from two homes or two stores must never meet: nothing is read or written before this holds.
  if (input.binding.home !== input.lease.home || input.binding.storeId !== input.catalog.storeId) {
    return { kind: "deferred", reason: "binding-mismatch", cleanup: "none" };
  }
  // An unresolved operation outranks the size shortcut: a cutover may already have happened under a ledger that now looks small.
  const last = input.catalog.lastTrim();
  if (last && (last.phase === "PREPARING" || last.phase === "PREFIX_SEALED" || last.phase === "CUTOVER_READY" || (last.phase === "ABORTED" && !last.cleanupConfirmed))) {
    return { kind: "deferred", reason: "operation-unresolved", cleanup: "none" };
  }
  // One deadline for the whole attempt, set here and read by every check below.
  const deadline = Date.now() + (input.attemptMs ?? USAGE_LEDGER_TRIM_ATTEMPT_MS);
  const captured = capture(input, deadline);
  if (captured instanceof Deferred) return { kind: "deferred", reason: captured.reason, cleanup: "none" };
  if (!("file" in captured)) return { kind: "unchanged", bytes: captured.bytes };
  let operation: PendingTrim;
  try {
    if (!input.lease.held()) throw new Deferred("lease-lost");
    if (Date.now() > deadline) throw new Deferred("attempt-timeout");
    operation = input.catalog.beginTrim({
      source: captured.identity, capturedBytes: captured.size, capturedRevision: captured.revision, cutOffset: captured.cut,
      maxBytes: input.maxBytes, leaseGeneration: input.lease.generation, bootNonce: input.bootNonce,
    });
  } catch (error) {
    captured.file.close();
    if (error instanceof ArchiveTrimError && (error.kind === "operation-unresolved" || error.kind === "cleanup-outstanding")) {
      return { kind: "deferred", reason: error.kind, cleanup: "none" };
    }
    return { kind: "deferred", reason: deferralOf(error), cleanup: error instanceof Deferred || error instanceof ArchiveTrimError ? "none" : "pending" };
  }
  const attempt: Attempt = {
    input, operation, source: captured, deadline,
    successor: undefined, sealed: undefined, prefixCompressedBytes: undefined, prefixFile: undefined, prefixChecked: undefined, stagedEof: captured.size,
  };
  try {
    input.checkpoint?.("preparing");
    await stagePrefix(attempt);
    stillTheLedger(attempt);
    await stageSuccessor(attempt);
    await verifyStaged(attempt);
    await catchUp(attempt);
  } catch (error) {
    release(attempt);
    const reason = deferralOf(error);
    return conclude(attempt, reason, abortAndClean(input.catalog, input.binding, operation.opId, reason, cleanupOf(input)));
  }
  return { kind: "prepared", trim: preparedTrim(attempt) };
}

function preparedTrim(attempt: Attempt): PreparedTrim {
  let spent = false;
  return {
    opId: attempt.operation.opId,
    source: attempt.source.identity,
    finalize(detachedFd) {
      if (spent) throw new Error("a prepared trim finalizes once");
      spent = true;
      return finalizeTrim(attempt, detachedFd);
    },
    abandon(reason) {
      spent = true;
      const { input, operation } = attempt;
      return conclude(attempt, reason, abortAndClean(input.catalog, input.binding, operation.opId, reason, cleanupOf(input)));
    },
  };
}

/** Copy the bytes `[from, to)` of the fenced source onto S and read them back from S. */
function copyDelta(source: number, from: number, to: number, successor: { file: OwnedFd; target: CopyTarget }): void {
  const length = to - from;
  if (length === 0) return;
  const bytes = Buffer.allocUnsafe(length);
  if (readFully(source, bytes, from, length) < length) throw new Deferred("source-changed");
  successor.target.hash.update(bytes);
  writeFully(successor.file.fd, bytes, length, successor.target.length);
  successor.target.length += length;
  const echoed = Buffer.allocUnsafe(length);
  if (readFully(successor.file.fd, echoed, successor.target.length - length, length) < length || !echoed.equals(bytes)) {
    throw new Deferred("verification-failed");
  }
}

/**
 * Runs with the append fence held. Before the rename every failure aborts; from the rename on none does.
 * The detached descriptor is borrowed, never closed here.
 * Syscalls in order: fdatasync(old fd), fstat(old fd), lstat(ledger path), pread last byte, pread delta,
 * pwrite delta to S, pread it back, fsync(S), fsync(ledger directory), catalog commit `CUTOVER_READY`,
 * fstat(old fd), fstat(S), lstat(ledger path), lstat(S path), lstat(P path), rename(S, ledger),
 * fsync(ledger directory), catalog commit `PUBLISHED`, close.
 */
function finalizeTrim(attempt: Attempt, detachedFd: number | undefined): FinalizeOutcome {
  const { input, operation, source } = attempt;
  const { binding, catalog, checkpoint } = input;
  const ledgerPath = livePathOf(binding);
  const successorPath = successorPathOf(binding, operation.successorObjectId);
  // The detached descriptor is borrowed: the coordinator closes it once the worker's exit is confirmed. Only a fallback open is closed here.
  let fallback: OwnedFd | undefined;
  let oldFd = detachedFd;
  let recorded: CutoverReady | undefined;
  let renamed = false;
  try {
    if (oldFd === undefined) {
      fallback = new OwnedFd(openReadOnly(ledgerPath));
      oldFd = fallback.fd;
      if (!fstatSync(oldFd, { bigint: true }).isFile()) throw new Deferred("source-unsuitable");
    }
    const old = { fd: oldFd };
    const successor = attempt.successor;
    const checked = attempt.prefixChecked;
    if (!successor || !attempt.sealed || !attempt.prefixFile || !checked) throw new Deferred("verification-failed");
    if (!input.lease.held()) throw new Deferred("lease-lost");
    fdatasyncSync(old.fd);
    ensureAlive(attempt);
    const stat = fstatSync(old.fd, { bigint: true });
    const final = liveIdentityOf(binding, stat);
    if (!sameLiveIdentity(final, source.identity) || stat.nlink !== 1n || !onHomeMount(binding, stat)) throw new Deferred("source-changed");
    stillTheLedger(attempt);
    const finalBytes = Number(stat.size);
    if (finalBytes < attempt.stagedEof) throw new Deferred("source-changed");
    if (finalBytes - attempt.stagedEof > FENCED_DELTA_LIMIT_BYTES) throw new Deferred("oversized-final-delta");
    if (finalBytes - source.cut > source.keep) throw new Deferred("successor-too-large");
    const last = Buffer.alloc(1);
    if (readFully(old.fd, last, finalBytes - 1, 1) !== 1 || last[0] !== LF) throw new Deferred("unfenced-tail");
    copyDelta(old.fd, attempt.stagedEof, finalBytes, successor);
    fsyncSync(successor.file.fd);
    syncDirectory(binding.home);
    const successorStat = fstatSync(successor.file.fd, { bigint: true });
    recorded = {
      source: { identity: final, finalBytes, revision: revisionOf(stat) },
      successor: {
        objectId: operation.successorObjectId, identity: liveIdentityOf(binding, successorStat), bytes: successor.target.length,
        sha256: successor.target.hash.copy().digest("hex"),
      },
      prefix: attempt.sealed, prefixRevision: checked.revision,
    };
    catalog.recordCutoverReady(operation.opId, recorded);
    checkpoint?.("cutover-ready");
    // The last look before the irreversible step: the same files, unchanged since they were recorded.
    const again = fstatSync(old.fd, { bigint: true });
    const named = lstatOrUndefined(ledgerPath);
    const staged = lstatOrUndefined(successorPath);
    const successorAgain = fstatSync(successor.file.fd, { bigint: true });
    if (revisionOf(again) !== recorded.source.revision || !named || named.ino !== stat.ino || !staged || staged.ino !== successorStat.ino
      || revisionOf(successorAgain) !== revisionOf(successorStat) || Number(successorAgain.size) !== recorded.successor.bytes) {
      throw new Deferred("source-changed");
    }
    if (revisionOf(fstatSync(checked.file.fd, { bigint: true })) !== checked.revision
      || !prefixIsRecorded(binding, operation.prefixObjectId, attempt.prefixFile, checked.compressedBytes)) throw new Deferred("verification-failed");
    // A cancellation that arrives after the fence still stops the rename.
    if (!input.lease.held()) throw new Deferred("lease-lost");
    checkpoint?.("before-rename");
    renamed = true;
    renameSync(successorPath, ledgerPath);
    checkpoint?.("renamed");
    syncDirectory(binding.home);
    checkpoint?.("directory-synced");
    const publication = catalog.finishTrim(operation.opId, recorded.successor.identity);
    checkpoint?.("published");
    return { kind: "published", publication, prefixBytes: attempt.sealed.bytes, successorBytes: recorded.successor.bytes };
  } catch (error) {
    if (renamed) return { kind: "cutover-uncertain", detail: error instanceof Error ? error.message : String(error) };
    release(attempt);
    const reason = deferralOf(error);
    const observed = recorded ? observeLive(binding) : undefined;
    return conclude(attempt, reason, abortAndClean(catalog, binding, operation.opId, reason, cleanupOf(input), observed));
  } finally {
    fallback?.close();
    release(attempt);
  }
}
