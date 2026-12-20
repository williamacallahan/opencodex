/**
 * Atomic lossless compression and progressive migration of rotated `usage-archive/` segments.
 *
 * Compresses `<label>_<ino>-<bytes>.jsonl` into `<label>_<ino>-<bytes>.jsonl.gz` in bounded
 * slices, preserves original mtimes, round-trip verifies exact uncompressed length and SHA-256
 * through streaming gunzip, updates or builds the paired `.hourly.json`, and unlinks `.jsonl`
 * only after all durable syncs succeed.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync,
  statSync, unlinkSync, type BigIntStats,
} from "node:fs";
import { open as openAsync, rename as renameAsync, unlink as unlinkAsync, utimes as utimesAsync } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getConfigDir } from "../config";
import { hashAndMeasureGunzipFd, writeGzipRangeFromFd } from "./archive-gzip";
import {
  archiveSegmentName, archiveTotalsName, noteArchiveChanged, parseArchiveSegmentName, usageArchiveDirectory,
  type ArchiveSegmentName,
} from "./archive-segments";
import {
  ARCHIVE_TOTALS_FORMAT_VERSION, archiveTotalsPath, buildArchiveTotals, readArchiveTotals, type ArchiveTotalsFile,
} from "./archive-totals";

export const DEFAULT_ARCHIVE_COMPRESS_FIRST_MS = 30_000;
export const DEFAULT_ARCHIVE_COMPRESS_INTERVAL_MS = 2_000;

const HASH_CHUNK_BYTES = 64 * 1024;
const revisionOf = (stat: BigIntStats): string => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const totalsSourceOf = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;

const lstatOrUndefined = (path: string): BigIntStats | undefined => {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

const openNoFollowReadOnly = (path: string): number =>
  openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

const openExclusiveTempAsync = (path: string) =>
  openAsync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);

async function syncDirectoryAsync(dir: string): Promise<void> {
  const handle = await openAsync(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeAllAsync(handle: Awaited<ReturnType<typeof openAsync>>, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
    if (bytesWritten <= 0) throw new Error("short write while writing archive totals file");
    offset += bytesWritten;
  }
}

async function hashFdRanges(fd: number, size: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let position = 0;
  let lastYieldAt = performance.now();
  while (position < size) {
    signal?.throwIfAborted();
    const want = Math.min(HASH_CHUNK_BYTES, size - position);
    const read = readSync(fd, buffer, 0, want, position);
    if (read <= 0) throw new Error("source shrank while hashing archive segment");
    hash.update(buffer.subarray(0, read));
    position += read;
    if (position < size && performance.now() - lastYieldAt >= 8) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      lastYieldAt = performance.now();
    }
  }
  return hash.digest("hex");
}

async function writeTotalsAtomically(totalsPath: string, totals: ArchiveTotalsFile): Promise<void> {
  const dir = dirname(totalsPath);
  const tmpPath = join(dir, `.${basename(totalsPath)}.tmp.${randomUUID()}`);
  const payload = Buffer.from(JSON.stringify(totals));
  let renamed = false;
  try {
    const handle = await openExclusiveTempAsync(tmpPath);
    try {
      await writeAllAsync(handle, payload);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameAsync(tmpPath, totalsPath);
    renamed = true;
    await syncDirectoryAsync(dir);
  } finally {
    if (!renamed) {
      try {
        await unlinkAsync(tmpPath);
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

export type CompressionCrashStage = "verified-tmp" | "before-totals" | "before-unlink";

export interface CompressArchiveSegmentOptions {
  signal?: AbortSignal;
  /** Build missing or stale `.hourly.json` beside the compressed segment (default: true). */
  buildTotals?: boolean;
  shouldContinue?: () => void;
  /** Test seam to simulate a crash or inject corruption before durable cutover steps. */
  onStage?: (stage: CompressionCrashStage, paths: { jsonlPath: string; gzPath: string; tmpPath?: string; totalsPath: string }) => void;
}

export type CompressArchiveSegmentOutcome =
  | { kind: "compressed"; segment: string; originalBytes: number; compressedBytes: number }
  | { kind: "skipped"; reason: "already-compressed" | "invalid-name" | "missing" | "unsuitable" | "size-mismatch" | "changed" };

/**
 * Compress one legacy `<label>_<ino>-<bytes>.jsonl` file to `.jsonl.gz`, verifying exact
 * decompressed byte count and SHA-256 before updating/building `.hourly.json` and unlinking `.jsonl`.
 */
export async function compressArchiveSegmentFile(
  jsonlPath: string,
  options: CompressArchiveSegmentOptions = {},
): Promise<CompressArchiveSegmentOutcome> {
  const name = basename(jsonlPath);
  const parsed = parseArchiveSegmentName(name);
  if (!parsed) return { kind: "skipped", reason: "invalid-name" };
  if (parsed.compressed) return { kind: "skipped", reason: "already-compressed" };

  const dir = dirname(jsonlPath);
  const gzName = archiveSegmentName(parsed.label, parsed.ino, parsed.bytes, { compressed: true });
  const gzPath = join(dir, gzName);
  const totalsPath = archiveTotalsPath(jsonlPath);

  let sourceFd: number;
  try {
    sourceFd = openNoFollowReadOnly(jsonlPath);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { kind: "skipped", reason: "missing" };
    }
    throw error;
  }

  const checkContinue = (): void => {
    options.signal?.throwIfAborted();
    options.shouldContinue?.();
  };

  let sourceStat: BigIntStats;
  let sourceSha256: string;
  let sourceSize: number;
  try {
    checkContinue();
    sourceStat = fstatSync(sourceFd, { bigint: true });
    const lstat = lstatOrUndefined(jsonlPath);
    if (!sourceStat.isFile() || sourceStat.nlink !== 1n || !lstat || !lstat.isFile() || lstat.dev !== sourceStat.dev || lstat.ino !== sourceStat.ino) {
      return { kind: "skipped", reason: "unsuitable" };
    }
    sourceSize = Number(sourceStat.size);
    if (sourceSize !== parsed.bytes) {
      return { kind: "skipped", reason: "size-mismatch" };
    }
    const sourceRevision = revisionOf(sourceStat);

    let reusedExisting = false;
    const existingGzStat = lstatOrUndefined(gzPath);
    if (existingGzStat !== undefined) {
      if (existingGzStat.isFile() && existingGzStat.nlink === 1n) {
        let gzFd: number | undefined;
        try {
          gzFd = openNoFollowReadOnly(gzPath);
          const openedGzStat = fstatSync(gzFd, { bigint: true });
          sourceSha256 = await hashFdRanges(sourceFd, sourceSize, options.signal);
          checkContinue();
          const verifiedExisting = await hashAndMeasureGunzipFd(gzFd, Number(openedGzStat.size), {
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.shouldContinue ? { shouldContinue: options.shouldContinue } : {}),
          });
          if (verifiedExisting.bytes === sourceSize && verifiedExisting.sha256 === sourceSha256) {
            reusedExisting = true;
          }
        } catch {
          checkContinue();
        } finally {
          if (gzFd !== undefined) closeSync(gzFd);
        }
      }
    }

    if (!reusedExisting) {
      const tmpPath = join(dir, `.${gzName}.tmp.${randomUUID()}`);
      let tmpRemoved = false;
      const removeTemp = (): void => {
        if (tmpRemoved) return;
        tmpRemoved = true;
        try {
          unlinkSync(tmpPath);
        } catch {
          // already gone or renamed
        }
      };
      try {
        const tmpHandle = await openExclusiveTempAsync(tmpPath);
        let compressedBytes: number;
        try {
          const written = await writeGzipRangeFromFd({
            sourceFd,
            destFd: tmpHandle.fd,
            startOffset: 0,
            endOffset: sourceSize,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.shouldContinue ? { shouldContinue: options.shouldContinue } : {}),
          });
          if (written.uncompressedBytes !== sourceSize) {
            throw new Error(`compressed byte count mismatch: ${written.uncompressedBytes} != ${sourceSize}`);
          }
          sourceSha256 = written.uncompressedSha256;
          compressedBytes = written.compressedBytes;
          await tmpHandle.sync();
        } finally {
          await tmpHandle.close();
        }

        // Preserve original segment modification/access timestamps before moving into place.
        await utimesAsync(tmpPath, Number(sourceStat.atimeNs) / 1e9, Number(sourceStat.mtimeNs) / 1e9);

        const verifyFd = openNoFollowReadOnly(tmpPath);
        try {
          const verifiedTmp = await hashAndMeasureGunzipFd(verifyFd, compressedBytes, {
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.shouldContinue ? { shouldContinue: options.shouldContinue } : {}),
          });
          if (verifiedTmp.bytes !== sourceSize || verifiedTmp.sha256 !== sourceSha256) {
            throw new Error(`gzip verification mismatch for ${name}: bytes=${verifiedTmp.bytes}/${sourceSize}`);
          }
        } finally {
          closeSync(verifyFd);
        }

        checkContinue();
        if (revisionOf(fstatSync(sourceFd, { bigint: true })) !== sourceRevision) {
          return { kind: "skipped", reason: "changed" };
        }
        options.onStage?.("verified-tmp", { jsonlPath, gzPath, tmpPath, totalsPath });
        checkContinue();
        await renameAsync(tmpPath, gzPath);
        tmpRemoved = true;
        await syncDirectoryAsync(dir);
      } finally {
        removeTemp();
      }
    }

    checkContinue();
    const gzStat = statSync(gzPath, { bigint: true });
    const gzSource = totalsSourceOf(gzStat);
    const oldSource = totalsSourceOf(sourceStat);

    options.onStage?.("before-totals", { jsonlPath, gzPath, totalsPath });
    checkContinue();
    const existingOldTotals = await readArchiveTotals(jsonlPath, sourceSize, options.signal);
    checkContinue();
    if (existingOldTotals && (existingOldTotals.source === undefined || existingOldTotals.source === oldSource)) {
      const updatedTotals: ArchiveTotalsFile = {
        ...existingOldTotals,
        segment: gzName,
        ...(existingOldTotals.version === ARCHIVE_TOTALS_FORMAT_VERSION ? { source: gzSource } : {}),
      };
      checkContinue();
      await writeTotalsAtomically(totalsPath, updatedTotals);
    } else {
      const existingGzTotals = await readArchiveTotals(gzPath, sourceSize, options.signal);
      checkContinue();
      if (!existingGzTotals || (existingGzTotals.source !== undefined && existingGzTotals.source !== gzSource)) {
        if (options.buildTotals !== false) {
          const built = await buildArchiveTotals(gzPath, options.signal ? { signal: options.signal } : {});
          if (!built || built.bytes !== sourceSize || built.source !== gzSource) {
            throw new Error(`could not build matching totals for compressed segment ${gzName}`);
          }
          checkContinue();
          await writeTotalsAtomically(totalsPath, built);
        }
      }
    }

    options.onStage?.("before-unlink", { jsonlPath, gzPath, totalsPath });
    checkContinue();

    // Confirm `.jsonl` still names the identical single-link inode before unlinking it.
    const latestJsonl = lstatOrUndefined(jsonlPath);
    if (!latestJsonl || !latestJsonl.isFile() || latestJsonl.nlink !== 1n
      || latestJsonl.dev !== sourceStat.dev || latestJsonl.ino !== sourceStat.ino
      || revisionOf(latestJsonl) !== sourceRevision) {
      return { kind: "skipped", reason: "changed" };
    }
    checkContinue();
    await unlinkAsync(jsonlPath);
    await syncDirectoryAsync(dir);
    noteArchiveChanged();

    return { kind: "compressed", segment: gzName, originalBytes: sourceSize, compressedBytes: Number(gzStat.size) };
  } finally {
    closeSync(sourceFd);
  }
}

export type ArchiveMigrationOutcome =
  | { kind: "idle"; remaining: number }
  | { kind: "compressed"; segment: string; originalBytes: number; compressedBytes: number; remaining: number }
  | { kind: "failed"; segment: string; error: string; remaining: number };

function pendingLegacySegments(archiveDir: string, skip?: ReadonlySet<string>): ArchiveSegmentName[] {
  let names: string[];
  try {
    names = readdirSync(archiveDir);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const segments: ArchiveSegmentName[] = [];
  for (const name of names) {
    if (skip?.has(name)) continue;
    const parsed = parseArchiveSegmentName(name);
    if (parsed && !parsed.compressed) segments.push(parsed);
  }
  return segments.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Compress at most one uncompressed legacy `.jsonl` segment inside `usage-archive/`.
 * Safe to invoke repeatedly across background ticks; returns how many remain afterwards.
 */
export async function migrateNextLegacyArchiveSegment(
  configDir = getConfigDir(),
  options: CompressArchiveSegmentOptions & { skip?: ReadonlySet<string> } = {},
): Promise<ArchiveMigrationOutcome> {
  const archiveDir = usageArchiveDirectory(configDir);
  const candidates = pendingLegacySegments(archiveDir, options.skip);
  const target = candidates[0];
  if (!target) return { kind: "idle", remaining: 0 };
  const remainingAfter = candidates.length - 1;
  try {
    const result = await compressArchiveSegmentFile(join(archiveDir, target.name), options);
    if (result.kind === "compressed") {
      return {
        kind: "compressed",
        segment: result.segment,
        originalBytes: result.originalBytes,
        compressedBytes: result.compressedBytes,
        remaining: remainingAfter,
      };
    }
    return { kind: "failed", segment: target.name, error: result.reason, remaining: remainingAfter };
  } catch (error) {
    options.signal?.throwIfAborted();
    options.shouldContinue?.();
    return {
      kind: "failed",
      segment: target.name,
      error: error instanceof Error ? error.message : String(error),
      remaining: remainingAfter,
    };
  }
}

/**
 * Progressively compress up to `maxSegments` uncompressed legacy `.jsonl` segments,
 * yielding cleanly between each segment so the event loop stays responsive.
 */
export async function migrateLegacyArchiveSegments(
  configDir = getConfigDir(),
  options: CompressArchiveSegmentOptions & { maxSegments?: number } = {},
): Promise<{ compressed: number; failed: string[]; remaining: number }> {
  const maxSegments = options.maxSegments ?? Number.POSITIVE_INFINITY;
  const skip = new Set<string>();
  let compressed = 0;
  const failed: string[] = [];
  for (let count = 0; count < maxSegments; count += 1) {
    options.signal?.throwIfAborted();
    const outcome = await migrateNextLegacyArchiveSegment(configDir, { ...options, skip });
    if (outcome.kind === "idle") return { compressed, failed, remaining: 0 };
    if (outcome.kind === "compressed") {
      compressed += 1;
    } else {
      skip.add(outcome.segment);
      failed.push(outcome.segment);
    }
    if (outcome.remaining === 0) return { compressed, failed, remaining: 0 };
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  const remaining = pendingLegacySegments(usageArchiveDirectory(configDir), skip).length;
  return { compressed, failed, remaining };
}
