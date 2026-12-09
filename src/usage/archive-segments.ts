/**
 * Names and identity of the usage archive's files: the segments a ledger trim writes, and the
 * hourly totals file built beside each one.
 *
 * A segment is `<first row UTC>_<ledger inode>-<cut offset>.jsonl` (or `.jsonl.gz` once compressed)
 * and holds uncompressed bytes `[0, cut)` of the ledger file that inode named. A completed trim publishes
 * the new ledger through a rename, so every published segment comes from a different file and covers rows
 * no other published segment holds. Earlier builds also left copies: several segments of one file, and a
 * segment named with the live ledger's inode and first row. Nothing on disk tells a published segment from a
 * crashed copy of the same bytes, so {@link countedArchiveSegments} counts neither and reports both.
 */
import { readSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config";

const ROW_READ_CHUNK_BYTES = 1024 * 1024;
export const SEGMENT_SUFFIX = ".jsonl";
export const COMPRESSED_SEGMENT_SUFFIX = ".jsonl.gz";
const TOTALS_SUFFIX = ".hourly.json";
const SEGMENT_NAME = /^([^_/\\]+)_(\d+)-(\d+)\.jsonl(\.gz)?$/;
const TIME_LABEL = /^(\d{4}-\d{2}-\d{2}T)(\d{2})-(\d{2})-(\d{2}(?:\.\d+)?Z)$/;
/** Names a segment whose cut span holds no row with a usable timestamp, in place of the row time. */
const UNTIMED_SEGMENT_MARKER = "untimed";
/** Rows read for a timestamp before the segment is named from the trim time instead. */
const MAX_TIMESTAMP_SCAN_ROWS = 64;

export interface ArchiveSegmentName {
  name: string;
  /** The first timed row's UTC time with `:` replaced by `-`, or `untimed-<trim time>`. */
  label: string;
  /** Exact decimal inode of the ledger file the segment was cut from. */
  ino: string;
  /** The uncompressed cut offset, which is also the segment's uncompressed byte length. */
  bytes: number;
  /** Whether the segment on disk is gzip-compressed (`.jsonl.gz`). */
  compressed: boolean;
}

let archiveGeneration = 0;

/**
 * Called after every in-process write to the archive (a segment, a totals file, a deletion), so a
 * cached listing is never staler than this process's own writes; another process's writes are seen
 * once the listing's short time-to-live expires.
 */
export function noteArchiveChanged(): void {
  archiveGeneration += 1;
}

export function archiveChangeGeneration(): number {
  return archiveGeneration;
}

export function usageArchiveDirectory(configDir = getConfigDir()): string {
  return join(configDir, "usage-archive");
}

export const isCompressedArchiveSegmentName = (name: string): boolean => name.endsWith(COMPRESSED_SEGMENT_SUFFIX);

/** Strip `.jsonl.gz` or `.jsonl` from a segment filename, returning undefined if neither suffix matches. */
export function archiveSegmentStem(name: string): string | undefined {
  if (name.endsWith(COMPRESSED_SEGMENT_SUFFIX)) return name.slice(0, -COMPRESSED_SEGMENT_SUFFIX.length);
  if (name.endsWith(SEGMENT_SUFFIX)) return name.slice(0, -SEGMENT_SUFFIX.length);
  return undefined;
}

export function parseArchiveSegmentName(name: string): ArchiveSegmentName | undefined {
  const match = SEGMENT_NAME.exec(name);
  if (!match) return undefined;
  const bytes = Number(match[3]);
  return Number.isSafeInteger(bytes)
    ? { name, label: match[1]!, ino: match[2]!, bytes, compressed: match[4] !== undefined }
    : undefined;
}

export function archiveSegmentName(label: string, ino: string, bytes: number, options?: { compressed?: boolean }): string {
  const suffix = options?.compressed ? COMPRESSED_SEGMENT_SUFFIX : SEGMENT_SUFFIX;
  return `${label}_${ino}-${bytes}${suffix}`;
}

/** The hourly totals file that belongs to a segment: the same stem with `.hourly.json` for `.jsonl` or `.jsonl.gz`. */
export function archiveTotalsName(segmentName: string): string {
  const stem = archiveSegmentStem(segmentName);
  return stem !== undefined ? `${stem}${TOTALS_SUFFIX}` : `${segmentName}${TOTALS_SUFFIX}`;
}

/** Both candidate segment names `[compressed, uncompressed]` for a totals filename, or undefined if not a totals file. */
export function segmentCandidateNamesOfTotals(name: string): readonly [string, string] | undefined {
  if (!name.endsWith(TOTALS_SUFFIX)) return undefined;
  const stem = name.slice(0, -TOTALS_SUFFIX.length);
  return [`${stem}${COMPRESSED_SEGMENT_SUFFIX}`, `${stem}${SEGMENT_SUFFIX}`];
}

/** The segment a totals file belongs to, preferring whichever exists in `present`, or undefined when not a totals file. */
export function segmentNameOfTotals(name: string, present?: ReadonlySet<string>): string | undefined {
  const candidates = segmentCandidateNamesOfTotals(name);
  if (!candidates) return undefined;
  const [compressed, uncompressed] = candidates;
  if (present) {
    if (present.has(compressed)) return compressed;
    if (present.has(uncompressed)) return uncompressed;
  }
  return uncompressed;
}

/** The instant a time label names, or undefined for an untimed label. */
export function archiveLabelTime(label: string): number | undefined {
  const match = TIME_LABEL.exec(label);
  if (!match) return undefined;
  const at = Date.parse(`${match[1]}${match[2]}:${match[3]}:${match[4]}`);
  return Number.isNaN(at) ? undefined : at;
}

function timeLabel(at: Date): string {
  return at.toISOString().replaceAll(":", "-");
}

/**
 * The first LF at or after `from`, so a span starts on a row boundary.
 *
 * Any nonempty suffix that is not LF-terminated is uncommitted by the scanner's definition, even
 * if it happens to parse. Starting anywhere but after an LF would publish half a row as a whole
 * one, which is the shape that makes a ledger unreadable rather than merely shorter.
 */
export function firstRowBoundary(fd: number, from: number, end: number): number | null {
  const buffer = Buffer.allocUnsafe(ROW_READ_CHUNK_BYTES);
  for (let position = from; position < end;) {
    const read = readSync(fd, buffer, 0, Math.min(buffer.byteLength, end - position), position);
    if (read <= 0) return null;
    const index = buffer.subarray(0, read).indexOf(0x0a);
    if (index >= 0) return position + index + 1;
    position += read;
  }
  return null;
}

function readRange(fd: number, from: number, to: number): Buffer {
  const bytes = Buffer.allocUnsafe(to - from);
  for (let offset = 0; offset < bytes.byteLength;) {
    const read = readSync(fd, bytes, offset, bytes.byteLength - offset, from + offset);
    if (read <= 0) throw new Error("usage ledger shrank while it was read");
    offset += read;
  }
  return bytes;
}

function rowTimestamp(line: Buffer): Date | undefined {
  let row: unknown;
  try {
    row = JSON.parse(line.toString("utf8"));
  } catch {
    // A hand-edited or torn row cannot name the segment; the next row may.
    return undefined;
  }
  const at = typeof row === "object" && row !== null && "timestamp" in row && typeof row.timestamp === "number"
    ? new Date(row.timestamp)
    : undefined;
  return at && !Number.isNaN(at.getTime()) ? at : undefined;
}

/** The timestamp of the first of the span's first 64 rows that parses with a numeric one. */
export function firstTimedRow(fd: number, end: number): Date | undefined {
  for (let position = 0, rows = 0; position < end && rows < MAX_TIMESTAMP_SCAN_ROWS; rows++) {
    const rowEnd = firstRowBoundary(fd, position, end);
    if (rowEnd === null) break;
    const at = rowTimestamp(readRange(fd, position, rowEnd - 1));
    if (at) return at;
    position = rowEnd;
  }
  return undefined;
}

/**
 * The name prefix of the segment archiving `[0, end)`: the timestamp of the first row in that span
 * that parses with a numeric one, else the marker plus the trim time. A row that cannot name it
 * never stops the trim, which would otherwise leave the ledger growing past its limit for good.
 */
export function segmentTimeLabel(fd: number, end: number, now: Date): string {
  const at = firstTimedRow(fd, end);
  return at ? timeLabel(at) : `${UNTIMED_SEGMENT_MARKER}-${timeLabel(now)}`;
}

/** The label a segment cut from the head of this ledger would carry, when its first rows name one. */
export function ledgerHeadLabel(fd: number, size: number): string | undefined {
  const at = firstTimedRow(fd, size);
  return at ? timeLabel(at) : undefined;
}

/** The live ledger's inode and head label, which identify a segment of it that never published. */
export interface LiveLedgerHead {
  ino: string;
  label: string | undefined;
}

/**
 * Which segments to count so every archived row is counted once, and which cannot be decided.
 *
 * A segment is counted when it is the only one cut from its ledger file (inode) and nothing says it
 * may be a prefix of the live ledger. Every other segment is `ambiguous`: one sharing its inode with
 * another; one named with the live ledger's inode (no trim of that file ever published, since a
 * publish renames a new ledger into place); one whose label is the live head's (a ledger restored
 * onto a new inode keeps its head, so a different inode is no evidence); and, while the live head has
 * no timed row to compare, an untimed one. A crashed copy taken before a trim's rename, a published
 * segment, and a published segment beside a restored ledger can hold identical bytes, so neither the
 * newest mtime nor the name proves which rows are archived once. Only a different first row (a
 * different label) is evidence of disjointness. Ambiguous segments are only read and reported; they
 * are never counted, skipped silently, adopted, or deleted.
 */
export function countedArchiveSegments<T extends ArchiveSegmentName>(
  segments: readonly T[],
  live: LiveLedgerHead | null,
): { counted: T[]; ambiguous: T[] } {
  // Collapse dual `.jsonl` + `.jsonl.gz` entries for the same `(label, ino, bytes)` stem during migration, preferring compressed.
  const canonical = new Map<string, T>();
  for (const segment of segments) {
    const key = `${segment.label}\0${segment.ino}\0${segment.bytes}`;
    const existing = canonical.get(key);
    if (!existing || (!existing.compressed && segment.compressed)) {
      canonical.set(key, segment);
    }
  }
  const byInode = new Map<string, T[]>();
  for (const segment of canonical.values()) {
    const group = byInode.get(segment.ino);
    if (group) group.push(segment);
    else byInode.set(segment.ino, [segment]);
  }
  const counted: T[] = [];
  const ambiguous: T[] = [];
  for (const group of byInode.values()) {
    const [only] = group;
    const liveHead = (segment: T): boolean => live !== null && (segment.ino === live.ino
      || (live.label !== undefined ? segment.label === live.label : segment.label.startsWith(`${UNTIMED_SEGMENT_MARKER}-`)));
    if (group.length === 1 && !liveHead(only!)) counted.push(only!);
    else ambiguous.push(...group);
  }
  return { counted, ambiguous };
}
