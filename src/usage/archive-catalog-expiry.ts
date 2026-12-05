/**
 * Expiry of published archive segments, as far as the catalog goes: when a prefix becomes eligible, and the one
 * transaction that takes it out of visible membership. The catalog records and decides; it never opens, locks or
 * unlinks a file, so retiring a segment leaves both objects on disk. They are named by `pending_deletion`, a
 * self-contained copy of the raw and totals records that has no key into visible membership, until the caller
 * has removed them and clears that slot. Receipts and object ids are not touched, so a publication is still answered.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { isCanonicalObjectId, sameIdentity } from "./archive-binding";
import { readPublishedSegments, readTotalsRecord, type AttachedTotals, type CatalogTotalsRecord } from "./archive-catalog-totals";
import {
  ArchiveTrimError, UNRESOLVED, birthTime, count, digits, parseStored, rowTimesSchema, sha256, type ArchiveTrimErrorKind, type PublishedSegment, type RowTimes,
  type TrimPhase,
} from "./archive-catalog-trim-leaf";
import { USAGE_ARCHIVE_RETENTION_DAYS } from "./retention-contract";

/** The segment and totals records a retirement removed from membership, and which the caller still has to remove from disk. */
export type PendingArchiveDeletion = Readonly<{ raw: PublishedSegment & { revision: string }; totals: CatalogTotalsRecord | null }>;

export interface CatalogExpiryOperations {
  /** The retired segment whose objects are not confirmed removed, if any. Also on a read-only catalog. */
  pendingArchiveDeletion(): PendingArchiveDeletion | undefined;
  /** The earliest expiry key among segments `archiveExpiryCandidate` would return, so one that cannot be retired never holds back a later one. With `after`, only keys past that key and id, so a caller scans in order without starting over. */
  nextArchiveExpiry(after?: { segmentId: string; expiresAfterMs: number }): { segmentId: string; expiresAfterMs: number } | undefined;
  /** The segment's records as a retirement would take them: undefined without a key or a recorded revision, and while its totals are `reserved` or `created`. */
  archiveExpiryCandidate(segmentId: string): PendingArchiveDeletion | undefined;
  /**
   * Strictly later than the segment's expiry key, with the candidate still exactly what the catalog holds; one transaction, no file I/O, refused while a slot is pending.
   * `mayRetire` is asked inside the transaction, once the write lock is held, and false writes nothing and returns false.
   */
  retireExpiredSegment(candidate: PendingArchiveDeletion, nowMs: number, mayRetire?: () => boolean): boolean;
  /** Clears the slot when it names `segmentId`, and nothing else; a repeat after a lost acknowledgement is a no-op. Call it only after both objects are proved absent and the store directory is synced: a file the catalog no longer accounts for makes the store foreign. */
  completeArchiveDeletion(segmentId: string): void;
  /** The oldest first row and newest last row of every retired segment, or null before the first retirement; it only widens. A retired segment always had both bounds, since a key needs them. */
  retiredSpan(): { fromMs: number; throughMs: number } | null;
}

/** The latest instant a `Date` holds; a time outside `[0, MAX_DATE_MS]` is no proof of age. */
const MAX_DATE_MS = 8.64e15;
const validTime = (ms: number): boolean => Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_DATE_MS;

/** Expiry is `USAGE_ARCHIVE_RETENTION_DAYS` after the later of the seal time and the newest raw row, or null when either is unknown or invalid. */
export function archiveExpiryKey(sealedAtMs: number, rows: RowTimes): number | null {
  if (!rows.known || !validTime(rows.firstMs) || !validTime(rows.lastMs) || rows.firstMs > rows.lastMs || !validTime(sealedAtMs)) return null;
  return Math.max(sealedAtMs, rows.lastMs) + USAGE_ARCHIVE_RETENTION_DAYS * 86_400_000;
}

// Built on first use: this module and the trim module import each other, so a schema cannot be evaluated while either loads.
let schemas: { raw: z.ZodType<PendingArchiveDeletion["raw"]>; totals: z.ZodType<AttachedTotals> } | undefined;
function slotSchemas(): NonNullable<typeof schemas> {
  schemas ??= {
    raw: z.object({
      segmentId: z.string().min(1), opId: z.string().min(1), identity: z.object({ ino: digits, birthNs: birthTime }), bytes: count, sha256,
      rows: rowTimesSchema, epoch: z.number().int().safe().min(1), revision: z.string().min(1),
    }),
    totals: z.object({
      segmentId: z.string().min(1), phase: z.literal("attached"), identity: z.object({ ino: digits, birthNs: birthTime }), bytes: count, revision: z.string().min(1),
    }),
  };
  return schemas;
}

interface SlotRow { segment_id: string; raw: string; totals: string | null }

const refuse = (kind: ArchiveTrimErrorKind, message: string): ArchiveTrimError => new ArchiveTrimError(kind, message);
const sameRaw = (left: PublishedSegment, right: PublishedSegment): boolean =>
  left.opId === right.opId && left.bytes === right.bytes && left.sha256 === right.sha256 && left.epoch === right.epoch
  && left.revision === right.revision && sameIdentity(left.identity, right.identity);
const sameTotals = (left: CatalogTotalsRecord | null | undefined, right: CatalogTotalsRecord | null | undefined): boolean => {
  if (!left || !right) return !left && !right;
  return left.phase === "attached" && right.phase === "attached"
    && left.segmentId === right.segmentId && sameIdentity(left.identity, right.identity) && left.bytes === right.bytes && left.revision === right.revision;
};

export function catalogExpiryOperations(db: Database, read: <T>(fn: () => T) => T, write: <T>(fn: () => T) => T): CatalogExpiryOperations {
  const slotRow = (): SlotRow | undefined => db.query<SlotRow, []>("SELECT segment_id, raw, totals FROM pending_deletion").get() ?? undefined;
  const keyOf = (segmentId: string): number | null | undefined =>
    db.query<{ expires_after_ms: number | null }, [string]>("SELECT expires_after_ms FROM segments WHERE id = ?").get(segmentId)?.expires_after_ms;

  /** The segment's records if they are retirable now. A totals object that is not attached blocks it. */
  function candidateOf(segmentId: string): PendingArchiveDeletion | undefined {
    if (!isCanonicalObjectId(segmentId) || keyOf(segmentId) == null) return undefined;
    const [raw] = readPublishedSegments(db, segmentId);
    if (!raw || raw.revision === undefined || !raw.rows.known) return undefined;
    const totals = readTotalsRecord(db, segmentId) ?? null;
    if (totals && totals.phase !== "attached") return undefined;
    return { raw: { ...raw, revision: raw.revision }, totals };
  }

  return {
    pendingArchiveDeletion: () => read(() => {
      const row = slotRow();
      if (!row) return undefined;
      const { raw: rawSchema, totals: totalsSchema } = slotSchemas();
      const raw = parseStored(rawSchema, row.raw, "pending deletion");
      const totals = row.totals === null ? null : parseStored(totalsSchema, row.totals, "pending deletion totals");
      // Ids become file names, so a slot is read back only when its three copies of the id agree and are canonical.
      if (!isCanonicalObjectId(row.segment_id) || raw.segmentId !== row.segment_id || (totals && totals.segmentId !== row.segment_id)) {
        throw refuse("corrupt-record", "a stored pending deletion names more than one segment");
      }
      return { raw, totals };
    }),

    nextArchiveExpiry: after => read(() => {
      // Walks the key index in order and stops at the first segment retirable now (one predicate, `candidateOf`), visiting at most 64 rows per call.
      for (const row of db.query<{ id: string; expires_after_ms: number }, Array<string | number>>(
        `SELECT id, expires_after_ms FROM segments WHERE expires_after_ms IS NOT NULL ${after ? "AND (expires_after_ms, id) > (?, ?)" : ""} ORDER BY expires_after_ms, id LIMIT 64`,
      ).iterate(...(after ? [after.expiresAfterMs, after.segmentId] : []))) if (candidateOf(row.id)) return { segmentId: row.id, expiresAfterMs: row.expires_after_ms };
      return undefined;
    }),

    archiveExpiryCandidate: segmentId => read(() => candidateOf(segmentId)),

    retireExpiredSegment: (candidate, nowMs, mayRetire) => write(() => {
      if (!validTime(nowMs)) throw refuse("invalid-input", "the retirement time is not a valid instant");
      const { raw } = candidate;
      if (slotRow()) throw refuse("deletion-pending", "a retired segment's objects are not yet confirmed removed");
      const trim = db.query<{ phase: TrimPhase }, []>("SELECT phase FROM trim_operation").get();
      if (trim && UNRESOLVED.includes(trim.phase)) throw refuse("operation-unresolved", `a trim operation is unresolved in phase ${trim.phase}`);
      const key = keyOf(raw.segmentId);
      if (key === undefined) throw refuse("unknown-object", "the segment is not published");
      // Everything below is read again here: the candidate was read outside this transaction.
      const current = candidateOf(raw.segmentId);
      if (key === null || !current || !raw.rows.known) throw refuse("not-expired", "the segment has no provable expiry or its totals are not settled");
      if (nowMs <= key) throw refuse("not-expired", "the segment is not strictly past its expiry key");
      if (!sameRaw(current.raw, raw) || !sameTotals(current.totals, candidate.totals)) throw refuse("object-conflict", "the segment is not the candidate that was read");
      // Asked last, with the write lock held: a permission withdrawn while this call waited for the lock or checked the candidate stops the write.
      if (mayRetire && !mayRetire()) return false;
      db.query("INSERT INTO pending_deletion (singleton, segment_id, raw, totals) VALUES (1, ?, ?, ?)")
        .run(raw.segmentId, JSON.stringify(current.raw), current.totals === null ? null : JSON.stringify(current.totals));
      db.query("DELETE FROM totals WHERE segment_id = ?").run(raw.segmentId);
      db.query("DELETE FROM segments WHERE id = ?").run(raw.segmentId);
      const { rows } = current.raw;
      if (!rows.known) throw refuse("corrupt-record", "a retirable segment has no row bounds");
      const { firstMs, lastMs } = rows;
      db.query("UPDATE live SET retired_from_ms = min(ifnull(retired_from_ms, ?), ?), retired_through_ms = max(ifnull(retired_through_ms, ?), ?) WHERE singleton = 1")
        .run(firstMs, firstMs, lastMs, lastMs);
      return true;
    }),

    completeArchiveDeletion: segmentId => write(() => {
      if (!isCanonicalObjectId(segmentId)) throw refuse("invalid-input", "the segment id is not a canonical id");
      db.query("DELETE FROM pending_deletion WHERE segment_id = ?").run(segmentId);
    }),

    retiredSpan: () => read(() => {
      const row = db.query<{ retired_from_ms: number | null; retired_through_ms: number | null }, []>("SELECT retired_from_ms, retired_through_ms FROM live").get();
      return row?.retired_from_ms == null || row.retired_through_ms === null ? null : { fromMs: row.retired_from_ms, throughMs: row.retired_through_ms };
    }),
  };
}
