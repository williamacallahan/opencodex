import { statSync } from "node:fs";

/** Acquire stats with { bigint: true }; never widen a Number to form an identity. */
export type FileIdentity = Readonly<{ dev: bigint; ino: bigint }>;

/** Matches the numeric stat's *Ms value, so a bigint observation can be compared with a numeric or persisted one. */
export function statTimeMs(ns: bigint): number {
  return Number(ns / 1_000_000_000n) * 1e3 + Number(ns % 1_000_000_000n) / 1e6;
}

export function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function fileIdentityKey(id: FileIdentity): string {
  return `${id.dev}:${id.ino}`;
}

/** Everything `stat` reports that moves when a file's bytes can have changed. */
export type FileRevision = Readonly<{ dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }>;

export function sameFileRevision(a: FileRevision, b: FileRevision): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * A second write inside the filesystem's timestamp granularity can leave a revision unchanged, so
 * a revision is trusted only once the file has been unmodified this long.
 */
export const FILE_REVISION_SETTLE_MS = 50;

/**
 * A filesystem that rounds timestamps to whole seconds (FAT, some network mounts, old ext3) shows
 * mtime and ctime with a zero nanosecond part; a rewrite of the same size anywhere in that second
 * leaves the revision unchanged, so such a revision settles only after two seconds.
 */
export const COARSE_FILE_REVISION_SETTLE_MS = 2_000;

const NS_PER_SECOND = 1_000_000_000n;

/** A write moves mtime, but a restored or copied-over mtime leaves only ctime recent, so age counts from the later of the two. */
function lastChangeNs(revision: FileRevision): bigint {
  return revision.mtimeNs > revision.ctimeNs ? revision.mtimeNs : revision.ctimeNs;
}

function settleMsFor(revision: FileRevision): number {
  return revision.mtimeNs % NS_PER_SECOND === 0n && revision.ctimeNs % NS_PER_SECOND === 0n
    ? COARSE_FILE_REVISION_SETTLE_MS
    : FILE_REVISION_SETTLE_MS;
}

/**
 * One parsed file, served while its revision is the one it was parsed from.
 *
 * The revision is the only invalidation: no time to live. `privateFile` also requires mode 0600
 * off Windows, so a credential file whose permissions were loosened takes the caller's uncached
 * path, which hardens it. A value is shared by every reader until the file changes; a caller that
 * edits what it reads must load its own copy instead.
 */
export class FileRevisionMemo<T> {
  private entry: { path: string; revision: FileRevision; value: T } | null = null;

  constructor(private readonly options: { privateFile: boolean; now?: () => number }) {}

  /**
   * The current revision of `path`, stamped with the clock at this stat, for {@link remember}'s
   * `readFrom`; null when it cannot be read. Take it immediately before reading the bytes.
   */
  revisionOf(path: string): (FileRevision & { mode: bigint; takenAtMs: number }) | null {
    try {
      const { dev, ino, size, mtimeNs, ctimeNs, mode } = statSync(path, { bigint: true });
      return { dev, ino, size, mtimeNs, ctimeNs, mode, takenAtMs: (this.options.now ?? Date.now)() };
    } catch {
      return null;
    }
  }

  recall(path: string): T | undefined {
    const entry = this.entry;
    if (!entry || entry.path !== path) return undefined;
    const now = this.revisionOf(path);
    if (!now || !sameFileRevision(now, entry.revision)) {
      this.entry = null;
      return undefined;
    }
    if (this.options.privateFile && process.platform !== "win32" && (now.mode & 0o7777n) !== 0o600n) return undefined;
    return entry.value;
  }

  /**
   * Keep `value` for `path`. `readFrom` is the revision taken before the bytes were read: a file
   * replaced between that read and now must not lend its revision to the older content. It must
   * also have been settled when the read started, not merely by now: a file changed (mtime or
   * ctime, whichever is later) within {@link FILE_REVISION_SETTLE_MS} (or
   * {@link COARSE_FILE_REVISION_SETTLE_MS} when its timestamps are whole seconds) of the read
   * start can be rewritten in place inside the timestamp granularity while the read is under way,
   * leaving the same revision over different bytes, and a slow read must not turn that window into
   * a kept value.
   */
  remember(path: string, value: T, readFrom: (FileRevision & { takenAtMs: number }) | null): void {
    const after = this.revisionOf(path);
    this.entry = after && readFrom && sameFileRevision(readFrom, after)
      && readFrom.takenAtMs - statTimeMs(lastChangeNs(readFrom)) >= settleMsFor(readFrom)
      ? { path, revision: after, value }
      : null;
  }

  forget(): void {
    this.entry = null;
  }
}
