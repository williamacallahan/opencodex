/**
 * The bounded tail reader of `usage.jsonl`: the newest rows from a window at the end of the file, each with the
 * byte offset just past its LF. The window grows (4x per step) only until it holds `limit` valid rows, so a
 * startup hydration never reads the whole ledger. Row parsing is the caller's, so this module imports nothing
 * from `log.ts` at run time. The caller supplies a parser factory, called once per window parsed, because a parser
 * may hold a credential snapshot that must be fresh for each pass.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import type { LocatedUsageEntry, PersistedUsageEntry } from "./log";

/** One LF-terminated row per call; a line that does not parse is skipped, as are blank lines. */
export type UsageLineParser = (line: string) => PersistedUsageEntry | undefined;

/** The LF-terminated rows of `bytes`, whose first byte sits at `origin` in the file. Bytes after the last LF are a torn write. */
function locatedRows(bytes: Buffer, origin: number, parseLine: UsageLineParser): LocatedUsageEntry[] {
  const rows: LocatedUsageEntry[] = [];
  let from = 0;
  for (let lf = bytes.indexOf(0x0a); lf >= 0; from = lf + 1, lf = bytes.indexOf(0x0a, from)) {
    const text = bytes.toString("utf-8", from, lf);
    if (!text.trim()) continue;
    try {
      const entry = parseLine(text);
      if (entry) rows.push({ entry, endOffset: origin + lf + 1 });
    } catch {
      /* skip partial / hand-edited lines */
    }
  }
  return rows;
}

export function readLocatedUsageTail(path: string, limit: number, maxReadBytes: number, newLineParser: () => UsageLineParser): LocatedUsageEntry[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  if (!existsSync(path)) return [];
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    // Trace-sized rows need a larger per-row budget than the pre-trace ledger,
    // but startup hydration must never grow into an unbounded whole-file read.
    const maxWindowBytes = Math.min(size, maxReadBytes);
    let windowBytes = Math.min(maxWindowBytes, Math.max(64 * 1024, Math.ceil(limit) * 20 * 1024));
    while (true) {
      const start = Math.max(0, size - windowBytes);
      const buf = Buffer.alloc(size - start);
      // Decode only what the read returned; a file that shrank mid-read leaves the tail zeroed.
      let bytes = buf.subarray(0, readSync(fd, buf, 0, buf.length, start));
      let origin = start;
      if (start > 0) {
        const firstLf = bytes.indexOf(0x0a);
        if (firstLf < 0) {
          if (windowBytes >= maxWindowBytes) break;
          windowBytes = Math.min(maxWindowBytes, windowBytes * 4);
          continue;
        }
        bytes = bytes.subarray(firstLf + 1);
        origin += firstLf + 1;
      }
      // Parse ALL lines first, then take the last N valid entries, so corrupt or partial lines never
      // displace a valid row from the newest N.
      const rows = locatedRows(bytes, origin, newLineParser());
      if (rows.length >= limit || start === 0 || windowBytes >= maxWindowBytes) return rows.slice(-limit);
      windowBytes = Math.min(maxWindowBytes, windowBytes * 4);
    }
    return [];
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}
