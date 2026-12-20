/**
 * File primitives of the ledger trim: exact-offset copying with a running hash, bounded re-reads,
 * row-time bounds, and LF boundary searches. Nothing here knows about the catalog or the appender.
 *
 * Every read and write handles short counts, and a copy never reserializes: the bytes of a range on
 * disk are the bytes in the copy.
 */
import { createHash, type Hash } from "node:crypto";
import { closeSync, constants, fdatasyncSync, fstatSync, openSync, readSync, writeSync, type BigIntStats } from "node:fs";
import { USAGE_LEDGER_MAX_LINE_BYTES, usageLedgerRowTime } from "./ledger-scanner";
import type { RowTimes } from "./archive-catalog-trim";

export const COPY_CHUNK_BYTES = 1024 * 1024;
/** Unsynced bytes the copier may have outstanding: a synchronous append on the serving thread can stall behind a larger backlog. */
export const MAX_UNSYNCED_BYTES = 64 * 1024 * 1024;
export const LF = 0x0a;

const yieldToLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Size, nanosecond mtime and ctime: what a rewrite or an append moves and nothing else does. */
export const revisionOf = (stat: BigIntStats): string => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

export function readFully(fd: number, buffer: Buffer, position: number, length: number): number {
  let filled = 0;
  while (filled < length) {
    const read = readSync(fd, buffer, filled, length - filled, position + filled);
    if (read <= 0) break;
    filled += read;
  }
  return filled;
}

export function writeFully(fd: number, buffer: Buffer, length: number, position: number): void {
  let written = 0;
  while (written < length) {
    const progressed = writeSync(fd, buffer, written, length - written, position + written);
    if (progressed <= 0) throw new Error("a short write made no progress");
    written += progressed;
  }
}

/** Create a private file that must not exist yet; `readable` is for a file read back after it is written. */
export function openExclusive(path: string, readable = false): number {
  const access = readable ? constants.O_RDWR : constants.O_WRONLY;
  return openSync(path, access | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
}

/** Never blocks on a FIFO or device at the path; the caller checks the descriptor's type and link count before reading. */
export const openReadOnly = (path: string): number => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

/**
 * The one owner of a descriptor number. `close` is idempotent, so no path can close a number twice
 * after another thread has been handed it again.
 */
export class OwnedFd {
  private opened = true;

  constructor(readonly fd: number) {}

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    try { closeSync(this.fd); } catch { /* the kernel already dropped it */ }
  }
}

/** Run before each chunk of a long read or copy: throws to stop it (cancellation, deadline). */
export type ChunkCheck = () => void;

/** Index after the first LF in `[from, from + limit)` clipped to `end`, or undefined. */
export function firstBoundaryAtOrAfter(fd: number, from: number, end: number, limit: number, check?: ChunkCheck): number | undefined {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const stop = Math.min(end, from + limit);
  for (let position = from; position < stop;) {
    check?.();
    const read = readFully(fd, buffer, position, Math.min(buffer.length, stop - position));
    if (read <= 0) return undefined;
    const index = buffer.subarray(0, read).indexOf(LF);
    if (index >= 0) return position + index + 1;
    position += read;
  }
  return undefined;
}

/** Offset just past the last LF in `[from, end)`, or undefined when the range holds none. */
export function lastBoundaryBefore(fd: number, from: number, end: number, check?: ChunkCheck): number | undefined {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  for (let stop = end; stop > from;) {
    check?.();
    const start = Math.max(from, stop - buffer.length);
    const read = readFully(fd, buffer, start, stop - start);
    if (read < stop - start) return undefined;
    const index = buffer.subarray(0, read).lastIndexOf(LF);
    if (index >= 0) return start + index + 1;
    stop = start;
  }
  return undefined;
}

/**
 * Minimum and maximum raw row times of a stream of bytes, taken from the same chunks the copy reads.
 * Rows are LF-framed as the scanner frames them and a row split across chunks is carried. Any non-blank
 * row that is oversized, malformed or has no finite integer timestamp makes the result unknown, because
 * a bound that skips a row could let the later expiry rule drop rows it never saw.
 */
export class RowTimeBounds {
  private min: number | undefined;
  private max: number | undefined;
  private unreadable = false;
  private partial: Buffer[] = [];
  private partialBytes = 0;
  private overlong = false;

  push(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(LF, start);
      if (end < 0) { this.hold(chunk.subarray(start)); return; }
      const line = this.partial.length === 0 ? chunk.subarray(start, end) : Buffer.concat([...this.partial, chunk.subarray(start, end)]);
      this.row(line, this.overlong || line.length > USAGE_LEDGER_MAX_LINE_BYTES);
      this.partial = [];
      this.partialBytes = 0;
      this.overlong = false;
      start = end + 1;
    }
  }

  private hold(bytes: Buffer): void {
    if (bytes.length === 0 || this.overlong) return;
    this.partialBytes += bytes.length;
    if (this.partialBytes > USAGE_LEDGER_MAX_LINE_BYTES) {
      this.overlong = true;
      this.partial = [];
      return;
    }
    this.partial.push(Buffer.from(bytes));
  }

  private row(line: Buffer, overlong: boolean): void {
    if (this.unreadable) return;
    if (overlong) { this.unreadable = true; return; }
    const time = usageLedgerRowTime(line);
    if (time.kind === "blank") return;
    if (time.kind === "invalid") { this.unreadable = true; return; }
    if (this.min === undefined || time.timestamp < this.min) this.min = time.timestamp;
    if (this.max === undefined || time.timestamp > this.max) this.max = time.timestamp;
  }

  /** Bytes after the last LF are an unfinished row: they make the times unknown unless blank. */
  result(): RowTimes {
    if (this.partialBytes > 0 || this.overlong) this.row(Buffer.concat(this.partial), this.overlong);
    if (this.unreadable || this.min === undefined || this.max === undefined) return { known: false };
    return { known: true, firstMs: this.min, lastMs: this.max };
  }
}

export interface CopyTarget {
  readonly fd: number;
  readonly hash: Hash;
  /** Bytes written so far; the next write lands here. */
  length: number;
  unsynced: number;
}

export const newCopyTarget = (fd: number): CopyTarget => ({ fd, hash: createHash("sha256"), length: 0, unsynced: 0 });

/** Flush only the bytes written since the last copy sync. */
export function syncCopyTarget(target: CopyTarget): void {
  if (target.unsynced === 0) return;
  fdatasyncSync(target.fd);
  target.unsynced = 0;
}

/**
 * Copy `[from, to)` of `sourceFd` onto the end of `target` in chunks of at most 1 MiB. A chunk that would
 * take the unsynced backlog past 64 MiB is preceded by a sync, so the backlog never exceeds it, and the
 * event loop gets a turn after each chunk. `check` runs before each chunk; `onChunk` sees the bytes before
 * they are written.
 */
export async function copyRange(
  sourceFd: number, from: number, to: number, target: CopyTarget, check: ChunkCheck, onChunk?: (chunk: Buffer) => void,
): Promise<void> {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  for (let position = from; position < to;) {
    check();
    const want = Math.min(buffer.length, to - position);
    const read = readFully(sourceFd, buffer, position, want);
    if (read < want) throw new Error("the ledger ended before the copied range did");
    const chunk = buffer.subarray(0, read);
    onChunk?.(chunk);
    target.hash.update(chunk);
    if (target.unsynced + read > MAX_UNSYNCED_BYTES) syncCopyTarget(target);
    writeFully(target.fd, chunk, read, target.length);
    target.length += read;
    target.unsynced += read;
    position += read;
    await yieldToLoop();
  }
}

/** Read both staged ranges back and hash the matching bytes. A mismatch or a short read is unverified. */
export async function hashMatchingRanges(
  sourceFd: number, cut: number, successorFd: number, length: number, check: ChunkCheck,
): Promise<string | undefined> {
  const successorRevision = revisionOf(fstatSync(successorFd, { bigint: true }));
  const hash = createHash("sha256");
  const source = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const successor = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  for (let position = 0; position < length;) {
    const want = Math.min(source.length, length - position);
    check();
    if (readFully(sourceFd, source, cut + position, want) < want) return undefined;
    check();
    if (readFully(successorFd, successor, position, want) < want) return undefined;
    const verified = source.subarray(0, want);
    if (!verified.equals(successor.subarray(0, want))) return undefined;
    hash.update(verified);
    position += want;
    await yieldToLoop();
  }
  // An already-compared chunk can change while we read the rest. The source can still grow by appending.
  if (revisionOf(fstatSync(successorFd, { bigint: true })) !== successorRevision) return undefined;
  return hash.digest("hex");
}

/** SHA-256 of `[from, from + length)` of a descriptor, read in chunks; undefined when the file is shorter. */
export async function hashRange(fd: number, from: number, length: number, check?: ChunkCheck): Promise<string | undefined> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  for (let position = from; position < from + length;) {
    check?.();
    const want = Math.min(buffer.length, from + length - position);
    const read = readFully(fd, buffer, position, want);
    if (read < want) return undefined;
    hash.update(buffer.subarray(0, read));
    position += read;
    await yieldToLoop();
  }
  return hash.digest("hex");
}

export const sizeOf = (fd: number): number => Number(fstatSync(fd, { bigint: true }).size);
