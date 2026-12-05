/**
 * Published segments as readers see them, and the totals object that belongs to each: one row per
 * segment in `totals`, moving `reserved` -> `created` -> `attached`. The catalog records what the caller
 * proved about a file (its name is fixed by the segment id, its identity is recorded before its first
 * byte, and only a complete file is attached); it never opens, creates or deletes one. Only an attached
 * record is readable, and attaching needs the raw segment to be the committed one and no trim pending.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { isCanonicalObjectId, sameIdentity, type FileIdentity } from "./archive-binding";
import { ArchiveTrimError, type ArchiveTrimErrorKind, type PublishedSegment } from "./archive-catalog-trim-leaf";

export type CatalogTotalsRecord = { readonly segmentId: string } & (
  | { readonly phase: "reserved" }
  | { readonly phase: "created"; readonly identity: FileIdentity }
  | { readonly phase: "attached"; readonly identity: FileIdentity; readonly bytes: number; readonly revision: string }
);
/** The most a reader decodes from one totals object, so a worker never attaches a larger one. */
export const CATALOG_TOTALS_MAX_BYTES = 4 * 1024 * 1024;
export type AttachedTotals = Extract<CatalogTotalsRecord, { phase: "attached" }>;

export interface CatalogTotalsOperations {
  /** Every record, whatever its phase; a reader uses only the attached ones. */
  totalsRecords(): readonly CatalogTotalsRecord[];
  /** The segment's record, creating it `reserved` when there is none; refused unless `raw` is the committed segment and carries its revision. */
  reserveTotals(raw: PublishedSegment): CatalogTotalsRecord;
  /** Before the object's first byte is written; an identical repeat is a no-op. */
  recordTotalsObject(raw: PublishedSegment, identity: FileIdentity): void;
  /** After the caller removed the recorded object by identity: back to `reserved`. */
  resetTotalsObject(raw: PublishedSegment, identity: FileIdentity): void;
  /** After the caller proves the reserved name absent, remove the unused reservation. */
  clearTotalsReservation(raw: PublishedSegment): void;
  /** Needs the recorded identity and no pending trim; an identical repeat is a no-op. */
  attachTotals(raw: PublishedSegment, totals: AttachedTotals): void;
}

interface TotalsRow {
  segment_id: string; phase: "reserved" | "created" | "attached"; ino: string | null; birth_ns: string | null; bytes: number | null; revision: string | null;
}
interface SegmentRow {
  id: string; bytes: number; sha256: string; ino: string; birth_ns: string; first_row_ms: number | null; last_row_ms: number | null;
  op_id: string; epoch: number; receipt: string | null;
}

const refuse = (kind: ArchiveTrimErrorKind, message: string): ArchiveTrimError => new ArchiveTrimError(kind, message);
const receiptRevision = z.object({ prefixRevision: z.string().min(1).optional() });

/** The segments in publication order, each with the revision its receipt recorded for the hashed prefix; none when the receipt has none. */
export function readPublishedSegments(db: Database, segmentId?: string): PublishedSegment[] {
  return db.query<SegmentRow, string[]>(
    `SELECT s.id, s.bytes, s.sha256, s.ino, s.birth_ns, s.first_row_ms, s.last_row_ms, s.op_id, s.epoch, r.segment AS receipt
     FROM segments s LEFT JOIN trim_receipt r ON r.op_id = s.op_id ${segmentId === undefined ? "" : "WHERE s.id = ?"} ORDER BY s.epoch`,
  ).all(...(segmentId === undefined ? [] : [segmentId])).map(row => {
    if (!isCanonicalObjectId(row.id)) throw refuse("corrupt-record", "a stored segment id is not a canonical id");
    let revision: string | undefined;
    if (row.receipt !== null) {
      let stored: unknown;
      try { stored = JSON.parse(row.receipt); } catch { throw refuse("corrupt-record", "a stored publication receipt is not JSON"); }
      const parsed = receiptRevision.safeParse(stored);
      if (!parsed.success) throw refuse("corrupt-record", "a stored publication receipt is malformed");
      revision = parsed.data.prefixRevision;
    }
    return {
      segmentId: row.id, opId: row.op_id, identity: { ino: row.ino, birthNs: row.birth_ns }, bytes: row.bytes, sha256: row.sha256, epoch: row.epoch,
      rows: row.first_row_ms === null || row.last_row_ms === null ? { known: false } : { known: true, firstMs: row.first_row_ms, lastMs: row.last_row_ms },
      ...(revision === undefined ? {} : { revision }),
    };
  });
}

const recordedIdentity = (row: TotalsRow): FileIdentity | null => (row.ino === null || row.birth_ns === null ? null : { ino: row.ino, birthNs: row.birth_ns });

function recordOf(row: TotalsRow): CatalogTotalsRecord {
  if (!isCanonicalObjectId(row.segment_id)) throw refuse("corrupt-record", "a stored totals id is not a canonical id");
  const identity = recordedIdentity(row);
  if (row.phase === "reserved") return { segmentId: row.segment_id, phase: "reserved" };
  if (!identity) throw refuse("corrupt-record", "a stored totals object has no identity");
  if (row.phase === "created") return { segmentId: row.segment_id, phase: "created", identity };
  if (row.bytes === null || row.revision === null) throw refuse("corrupt-record", "an attached totals object has no length or revision");
  return { segmentId: row.segment_id, phase: "attached", identity, bytes: row.bytes, revision: row.revision };
}

/** One segment's totals record as stored, whatever its phase. */
export function readTotalsRecord(db: Database, segmentId: string): CatalogTotalsRecord | undefined {
  const row = db.query<TotalsRow, [string]>("SELECT segment_id, phase, ino, birth_ns, bytes, revision FROM totals WHERE segment_id = ?").get(segmentId);
  return row ? recordOf(row) : undefined;
}

export function catalogTotalsOperations(
  db: Database, read: <T>(fn: () => T) => T, write: <T>(fn: () => T) => T,
): CatalogTotalsOperations {
  const rowOf = (segmentId: string): TotalsRow | undefined => db.query<TotalsRow, [string]>(
    "SELECT segment_id, phase, ino, birth_ns, bytes, revision FROM totals WHERE segment_id = ?",
  ).get(segmentId) ?? undefined;

  /** `raw` must be exactly what the catalog publishes now: identity, length, hash, revision and epoch. */
  function assertCommitted(raw: PublishedSegment): void {
    const committed = readPublishedSegments(db).find(segment => segment.segmentId === raw.segmentId);
    if (!committed) throw refuse("unknown-object", "the segment is not published");
    if (raw.revision === undefined || committed.revision !== raw.revision || committed.bytes !== raw.bytes || committed.sha256 !== raw.sha256
      || committed.epoch !== raw.epoch || !sameIdentity(committed.identity, raw.identity)) {
      throw refuse("object-conflict", "the segment is not the committed one");
    }
  }

  /** The row `raw` owns, in one of `phases`. */
  function rowIn(raw: PublishedSegment, phases: readonly TotalsRow["phase"][], call: string): TotalsRow {
    assertCommitted(raw);
    const row = rowOf(raw.segmentId);
    if (!row) throw refuse("unknown-object", `${call}: no totals were reserved for the segment`);
    if (!phases.includes(row.phase)) throw refuse("wrong-phase", `${call}: the totals object is ${row.phase}`);
    return row;
  }

  return {
    totalsRecords: () => read(() => db.query<TotalsRow, []>(
      "SELECT segment_id, phase, ino, birth_ns, bytes, revision FROM totals ORDER BY segment_id",
    ).all().map(recordOf)),

    reserveTotals: raw => write(() => {
      assertCommitted(raw);
      const existing = rowOf(raw.segmentId);
      if (existing) return recordOf(existing);
      db.query("INSERT INTO totals (segment_id, phase) VALUES (?, 'reserved')").run(raw.segmentId);
      return { segmentId: raw.segmentId, phase: "reserved" };
    }),

    recordTotalsObject: (raw, identity) => write(() => {
      const row = rowIn(raw, ["reserved", "created"], "recordTotalsObject");
      if (sameIdentity(identity, raw.identity)) throw refuse("object-conflict", "the totals object has the identity of its segment");
      if (row.phase === "created") {
        if (sameIdentity(identity, recordedIdentity(row))) return;
        throw refuse("object-conflict", "the totals object is already recorded with another identity");
      }
      db.query("UPDATE totals SET phase = 'created', ino = ?, birth_ns = ? WHERE segment_id = ?").run(identity.ino, identity.birthNs, raw.segmentId);
    }),

    resetTotalsObject: (raw, identity) => write(() => {
      const row = rowIn(raw, ["reserved", "created"], "resetTotalsObject");
      if (row.phase === "reserved") return;
      if (!sameIdentity(identity, recordedIdentity(row))) throw refuse("object-conflict", "another totals object is recorded");
      db.query("UPDATE totals SET phase = 'reserved', ino = NULL, birth_ns = NULL WHERE segment_id = ?").run(raw.segmentId);
    }),

    clearTotalsReservation: raw => write(() => {
      rowIn(raw, ["reserved"], "clearTotalsReservation");
      db.query("DELETE FROM totals WHERE segment_id = ? AND phase = 'reserved'").run(raw.segmentId);
    }),

    attachTotals: (raw, totals) => write(() => {
      if (totals.segmentId !== raw.segmentId || !Number.isSafeInteger(totals.bytes) || totals.bytes < 0 || totals.revision.length === 0) {
        throw refuse("invalid-input", "the attached totals do not describe this segment");
      }
      const row = rowIn(raw, ["created", "attached"], "attachTotals");
      const pending = db.query<{ phase: string }, []>("SELECT phase FROM trim_operation").get();
      if (pending && ["PREPARING", "PREFIX_SEALED", "CUTOVER_READY"].includes(pending.phase)) throw refuse("operation-unresolved", "a trim is pending");
      if (!sameIdentity(recordedIdentity(row), totals.identity)) throw refuse("object-conflict", "the attached object is not the recorded one");
      if (row.phase === "attached") {
        if (row.bytes === totals.bytes && row.revision === totals.revision) return;
        throw refuse("object-conflict", "the totals are already attached with another length or revision");
      }
      db.query("UPDATE totals SET phase = 'attached', bytes = ?, revision = ? WHERE segment_id = ?").run(totals.bytes, totals.revision, raw.segmentId);
    }),
  };
}
