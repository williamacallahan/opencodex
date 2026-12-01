/**
 * Hydration of request-history rows from the canonical ledger.
 *
 * The index stores where each row sits in `usage.jsonl` (byte offset and LF-inclusive length), not
 * the row itself. A reader selects locators from SQLite, releases that read, and only then reads the
 * ledger through the shared offset reader, which verifies on the opened descriptor that the file is
 * still the one that was indexed and that every span still frames the row that was selected.
 */

import type { Database } from "bun:sqlite";
import type { upstreamDiagnosticLogFields } from "../../server/request-log-terminal-status";
import {
  readUsageLedgerRowsAtOffsets,
  UsageLedgerRebuildRequiredError,
} from "../../usage/ledger-scanner";
import { usageLogIdentityKey, type PersistedUsageEntry } from "../../usage/log";
import { metaValue } from "./ingest";
import { HISTORY_META_KEYS } from "./schema";

/** Rows hydrated per ledger read; bounds the bytes one analytics batch holds. */
export const HISTORY_HYDRATION_BATCH_ROWS = 500;

export interface HistoryRowLocator {
  byteOffset: number;
  byteLength: number;
  requestId: string;
  timestamp: number;
}

/** What the index recorded about the ledger it was built from, read in the same snapshot as the locators. */
export interface HistoryLedgerSource {
  identityKey: string;
  indexedOffset: number;
  archivedBytes?: number;
}

/** The ledger no longer matches the index: replaced, shrunk, or a span frames different bytes. */
export class HistoryLedgerMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryLedgerMismatchError";
  }
}

export function readHistoryLedgerSource(handle: Database, requireCursor = false): HistoryLedgerSource {
  const text = (key: string): string => metaValue(handle, key) ?? "";
  const path = text(HISTORY_META_KEYS.sourcePath);
  const indexedOffset = Number(text(HISTORY_META_KEYS.indexedOffset) || NaN);
  return {
    // An index built with no ledger holds no rows, so no read ever compares this key.
    identityKey: path
      ? usageLogIdentityKey({
        path,
        dev: text(HISTORY_META_KEYS.sourceDev),
        ino: text(HISTORY_META_KEYS.sourceIno),
        birthtimeMs: Number(text(HISTORY_META_KEYS.sourceBirthtimeMs)),
        size: 0,
        mtimeMs: 0,
        ctimeMs: 0,
      })
      : usageLogIdentityKey(null),
    indexedOffset: Number.isFinite(indexedOffset) ? indexedOffset : requireCursor ? -1 : 0,
  };
}

/**
 * The normalized entry for each locator, in the locators' own order, or `null` for a row that is
 * verified but no longer normalizes (a page has always skipped those). Throws
 * `HistoryLedgerMismatchError` when any span fails verification: the whole answer is discarded,
 * never a partial one.
 */
export async function hydrateHistoryRows(
  locators: readonly HistoryRowLocator[],
  source: HistoryLedgerSource,
  projectDiagnostics?: typeof upstreamDiagnosticLogFields,
): Promise<Array<PersistedUsageEntry | null>> {
  if (locators.length === 0) return [];
  // The offset reader walks the file forward; the caller's order is restored afterwards.
  const order = locators.map((_, index) => index).sort((a, b) => locators[a]!.byteOffset - locators[b]!.byteOffset);
  const ascending = order.map(index => locators[index]!);
  let read: Awaited<ReturnType<typeof readUsageLedgerRowsAtOffsets>>;
  try {
    read = await readUsageLedgerRowsAtOffsets({
      offsets: ascending.map(locator => locator.byteOffset - (source.archivedBytes ?? 0)),
      spans: ascending.map(locator => ({
        length: locator.byteLength,
        requestId: locator.requestId,
        timestamp: locator.timestamp,
      })),
      expectedIdentityKey: source.identityKey,
      expectedProcessedThroughBytes: source.indexedOffset,
      ...(projectDiagnostics ? { projectDiagnostics } : {}),
    });
  } catch (error) {
    if (error instanceof UsageLedgerRebuildRequiredError) throw new HistoryLedgerMismatchError(error.message);
    throw error;
  }
  if (read.unreadableOffsets.length > 0) {
    throw new HistoryLedgerMismatchError("usage ledger rows no longer match the request-history index");
  }
  const byRequestId = new Map(read.entries.map(entry => [entry.requestId, entry]));
  const hydrated: Array<PersistedUsageEntry | null> = Array.from({ length: locators.length }, () => null);
  order.forEach((originalIndex, position) => {
    hydrated[originalIndex] = byRequestId.get(ascending[position]!.requestId) ?? null;
  });
  return hydrated;
}
