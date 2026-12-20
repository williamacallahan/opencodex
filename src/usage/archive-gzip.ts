/**
 * Bounded, cooperative streaming gzip/gunzip primitives for `usage-archive` segments and catalog cuts.
 *
 * Uses `node:zlib` streams in fixed 64 KiB slices so large segments stay well under 1 MiB of working memory,
 * yield cooperatively to timers and signal aborts, and fail closed on truncation or CRC/deflate corruption.
 */
import { createHash, type Hash } from "node:crypto";
import { fstatSync, readSync, writeSync } from "node:fs";
import { createGunzip, createGzip } from "node:zlib";

export const ARCHIVE_GZIP_SUFFIX = ".gz";
const GZIP_STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_SLICE_MS = 8;

export const isCompressedArchivePath = (path: string): boolean => path.endsWith(ARCHIVE_GZIP_SUFFIX);

const throwIfAborted = (signal?: AbortSignal): void => {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  throw reason instanceof Error ? reason : new DOMException("Aborted", "AbortError");
};

function writeAllSync(fd: number, data: Uint8Array, position: number): number {
  let writtenTotal = 0;
  while (writtenTotal < data.length) {
    const written = writeSync(fd, data, writtenTotal, data.length - writtenTotal, position + writtenTotal);
    if (written <= 0) throw new Error("short write while writing compressed archive bytes");
    writtenTotal += written;
  }
  return writtenTotal;
}

const yieldSlice = async (): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, 0));

export interface StreamGunzipFdOptions {
  fd: number;
  /** Upper bound in compressed bytes (captured at scan start). */
  scanEnd: number;
  signal?: AbortSignal;
  chunkBytes?: number;
  /** Return `false` to stop reading early (e.g. caller hit its row limit). */
  onChunk: (chunk: Buffer) => boolean | void;
  /** Called on raw compressed bytes as read from disk, preserving prefix tamper hashes. */
  onCompressedChunk?: (compressedChunk: Buffer) => void;
  /** Cooperative gate checked between compressed slices (e.g. worker lease loss). */
  shouldContinue?: () => void;
}

export interface StreamGunzipFdResult {
  compressedBytesRead: number;
  decompressedBytes: number;
  stoppedEarly: boolean;
}

/**
 * Stream and decompress `[0, scanEnd)` from an already-open descriptor without loading the segment in memory.
 * Rejects on empty input, truncation, gzip CRC/deflate errors, aborts, or `onChunk` / `shouldContinue` throws.
 */
export async function streamGunzipFd(options: StreamGunzipFdOptions): Promise<StreamGunzipFdResult> {
  const { fd, scanEnd, signal, onChunk, onCompressedChunk, shouldContinue } = options;
  const chunkBytes = Math.max(1, options.chunkBytes ?? GZIP_STREAM_CHUNK_BYTES);
  throwIfAborted(signal);
  shouldContinue?.();
  if (scanEnd <= 0) {
    throw new Error("unexpected end of gzip file");
  }

  const gunzip = createGunzip({ chunkSize: GZIP_STREAM_CHUNK_BYTES });

  let decompressedBytes = 0;
  let compressedBytesRead = 0;
  let stoppedEarly = false;
  let finished = false;
  let streamError: unknown;
  let drainResolve: (() => void) | undefined;
  let endResolve: (() => void) | undefined;
  let endReject: ((error: unknown) => void) | undefined;

  const endPromise = new Promise<void>((resolve, reject) => {
    endResolve = resolve;
    endReject = reject;
  });
  endPromise.catch(() => undefined);

  const fail = (error: unknown): void => {
    if (finished) return;
    finished = true;
    streamError = error;
    drainResolve?.();
    drainResolve = undefined;
    gunzip.destroy();
    endReject?.(error);
  };

  gunzip.on("data", (chunk: Buffer) => {
    if (finished || stoppedEarly) return;
    try {
      throwIfAborted(signal);
      shouldContinue?.();
      decompressedBytes += chunk.length;
      if (onChunk(chunk) === false) {
        stoppedEarly = true;
        finished = true;
        drainResolve?.();
        drainResolve = undefined;
        gunzip.destroy();
        endResolve?.();
      }
    } catch (error) {
      fail(error);
    }
  });

  gunzip.on("drain", () => {
    drainResolve?.();
    drainResolve = undefined;
  });

  gunzip.on("error", (error: Error) => {
    if (stoppedEarly) return;
    fail(error);
  });

  gunzip.on("end", () => {
    if (finished) return;
    finished = true;
    drainResolve?.();
    drainResolve = undefined;
    endResolve?.();
  });

  let lastYieldAt = performance.now();
  try {
    while (compressedBytesRead < scanEnd && !finished && !stoppedEarly) {
      throwIfAborted(signal);
      shouldContinue?.();
      const requested = Math.min(chunkBytes, scanEnd - compressedBytesRead);
      const readBuffer = Buffer.allocUnsafe(requested);
      const read = readSync(fd, readBuffer, 0, requested, compressedBytesRead);
      if (read === 0) {
        throw new Error("unexpected short read from compressed archive segment");
      }
      compressedBytesRead += read;
      // A short read must keep unread backing bytes out of the callback's buffer.
      const slice = read === requested ? readBuffer : Buffer.from(readBuffer.subarray(0, read));
      onCompressedChunk?.(slice);
      if (!gunzip.write(slice) && !finished && !stoppedEarly) {
        await new Promise<void>(resolve => {
          drainResolve = resolve;
        });
      }
      if (streamError !== undefined) throw streamError;
      if (compressedBytesRead < scanEnd && !finished && !stoppedEarly && performance.now() - lastYieldAt >= DEFAULT_SLICE_MS) {
        await yieldSlice();
        lastYieldAt = performance.now();
      }
    }

    if (!finished && !stoppedEarly) {
      throwIfAborted(signal);
      shouldContinue?.();
      gunzip.end();
      await endPromise;
    } else if (streamError !== undefined) {
      throw streamError;
    }
  } catch (error) {
    fail(error);
    throw error;
  }

  return { compressedBytesRead, decompressedBytes, stoppedEarly };
}

/** Hash and measure uncompressed payload by streaming `[0, compressedSize)` through gunzip. */
export async function hashAndMeasureGunzipFd(
  fd: number,
  compressedSize: number,
  options: { signal?: AbortSignal; shouldContinue?: () => void } = {},
): Promise<{ bytes: number; sha256: string }> {
  const hash: Hash = createHash("sha256");
  const { decompressedBytes } = await streamGunzipFd({
    fd,
    scanEnd: compressedSize,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.shouldContinue ? { shouldContinue: options.shouldContinue } : {}),
    onChunk(chunk) {
      hash.update(chunk);
    },
  });
  return { bytes: decompressedBytes, sha256: hash.digest("hex") };
}

export interface WriteGzipRangeOptions {
  sourceFd: number;
  destFd: number;
  startOffset: number;
  endOffset: number;
  destOffset?: number;
  signal?: AbortSignal;
  chunkBytes?: number;
  shouldContinue?: () => void;
  /** Receives each uncompressed source slice as read (e.g. for tracking row timestamp bounds). */
  onSourceChunk?: (chunk: Buffer) => void;
}

export interface WriteGzipRangeResult {
  uncompressedBytes: number;
  uncompressedSha256: string;
  compressedBytes: number;
}

/**
 * Compress `[startOffset, endOffset)` from `sourceFd` sequentially into `destFd` in bounded slices,
 * yielding cooperatively and hashing the exact uncompressed source bytes consumed.
 */
export async function writeGzipRangeFromFd(options: WriteGzipRangeOptions): Promise<WriteGzipRangeResult> {
  const { sourceFd, destFd, startOffset, endOffset, signal, shouldContinue, onSourceChunk } = options;
  const chunkBytes = Math.max(1, options.chunkBytes ?? GZIP_STREAM_CHUNK_BYTES);
  const destStart = options.destOffset ?? 0;

  throwIfAborted(signal);
  shouldContinue?.();

  const gzip = createGzip({ chunkSize: GZIP_STREAM_CHUNK_BYTES });
  const hash = createHash("sha256");

  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let finished = false;
  let streamError: unknown;
  let drainResolve: (() => void) | undefined;
  let endResolve: (() => void) | undefined;
  let endReject: ((error: unknown) => void) | undefined;

  const endPromise = new Promise<void>((resolve, reject) => {
    endResolve = resolve;
    endReject = reject;
  });
  endPromise.catch(() => undefined);

  const fail = (error: unknown): void => {
    if (finished) return;
    finished = true;
    streamError = error;
    drainResolve?.();
    drainResolve = undefined;
    gzip.destroy();
    endReject?.(error);
  };

  gzip.on("data", (chunk: Buffer) => {
    if (finished) return;
    try {
      throwIfAborted(signal);
      shouldContinue?.();
      writeAllSync(destFd, chunk, destStart + compressedBytes);
      compressedBytes += chunk.length;
    } catch (error) {
      fail(error);
    }
  });

  gzip.on("drain", () => {
    drainResolve?.();
    drainResolve = undefined;
  });

  gzip.on("error", (error: Error) => fail(error));

  gzip.on("end", () => {
    if (finished) return;
    finished = true;
    drainResolve?.();
    drainResolve = undefined;
    endResolve?.();
  });

  let lastYieldAt = performance.now();
  try {
    let position = startOffset;
    while (position < endOffset && !finished) {
      throwIfAborted(signal);
      shouldContinue?.();
      const requested = Math.min(chunkBytes, endOffset - position);
      const readBuffer = Buffer.allocUnsafe(requested);
      const read = readSync(sourceFd, readBuffer, 0, requested, position);
      if (read <= 0) {
        const currentSize = Number(fstatSync(sourceFd, { bigint: true }).size);
        throw new Error(`source shrank while compressing archive segment (${position}..${endOffset}, size ${currentSize})`);
      }
      position += read;
      uncompressedBytes += read;
      const slice = read === requested ? readBuffer : Buffer.from(readBuffer.subarray(0, read));
      hash.update(slice);
      onSourceChunk?.(slice);
      if (!gzip.write(slice) && !finished) {
        await new Promise<void>(resolve => {
          drainResolve = resolve;
        });
      }
      if (streamError !== undefined) throw streamError;
      if (position < endOffset && !finished && performance.now() - lastYieldAt >= DEFAULT_SLICE_MS) {
        await yieldSlice();
        lastYieldAt = performance.now();
      }
    }

    if (!finished) {
      throwIfAborted(signal);
      shouldContinue?.();
      gzip.end();
      await endPromise;
    } else if (streamError !== undefined) {
      throw streamError;
    }
  } catch (error) {
    fail(error);
    throw error;
  }

  return { uncompressedBytes, uncompressedSha256: hash.digest("hex"), compressedBytes };
}
