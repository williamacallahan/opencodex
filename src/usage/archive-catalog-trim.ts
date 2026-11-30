/**
 * The durable state machine of one ledger trim in the archive catalog: one operation at a time, moving
 * `PREPARING` -> `PREFIX_SEALED` -> `CUTOVER_READY` -> `PUBLISHED`, or to `ABORTED` before `PUBLISHED`. Each call is
 * one transaction, refused with a typed `ArchiveTrimError` unless the operation is in the preceding phase. The catalog
 * records what the caller proved about files and never touches one; publication makes the successor live and the prefix a segment.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { immediateTransaction } from "./archive-catalog-lock-retry";
import type { LeaseAuthority } from "./archive-lease";
import { isCanonicalObjectId, sameIdentity, type FileIdentity, type MountRecord } from "./archive-binding";
import { archiveExpiryKey, catalogExpiryOperations, type CatalogExpiryOperations } from "./archive-catalog-expiry";
import { isBusyError } from "./archive-catalog-schema";
import { catalogTotalsOperations, readPublishedSegments, type CatalogTotalsOperations } from "./archive-catalog-totals";

export type TrimPhase = "PREPARING" | "PREFIX_SEALED" | "CUTOVER_READY" | "PUBLISHED" | "ABORTED";
export const UNRESOLVED: readonly TrimPhase[] = ["PREPARING", "PREFIX_SEALED", "CUTOVER_READY"];

export type ArchiveTrimErrorKind =
  | "read-only" | "stale-lease" | "operation-unresolved" | "no-operation" | "wrong-operation" | "wrong-phase"
  | "unknown-object" | "object-conflict" | "object-not-recorded" | "invalid-input" | "successor-mismatch" | "corrupt-record"
  | "catalog-closed" | "busy"
  /** `abortTrim` at `CUTOVER_READY` without an observation equal to the recorded source / with one showing the successor (call `finishTrim`). */
  | "cutover-unresolved" | "cutover-happened"
  /** An aborted operation's objects were not confirmed cleaned up / the plan's source is not the committed live identity. */
  | "cleanup-outstanding" | "source-not-live"
  /** Retirement while a retired segment's objects are not confirmed removed / before the segment's expiry key, or without a provable one. */
  | "deletion-pending" | "not-expired";

/** A refused trim call. `expected` and `actual` are set for `wrong-phase`. */
export class ArchiveTrimError extends Error {
  constructor(
    readonly kind: ArchiveTrimErrorKind, message: string,
    readonly expected?: readonly TrimPhase[], readonly actual?: TrimPhase,
  ) {
    super(message);
    this.name = "ArchiveTrimError";
  }
}

/** A file the hub names across restarts: inode and birth time, plus the mount line of the home it lives in. */
export interface LiveIdentity extends FileIdentity { readonly mount: MountRecord }

export interface TrimPlan {
  /** The ledger as captured: its identity, byte length and revision (nanosecond mtime and ctime as the caller records them). */
  readonly source: LiveIdentity;
  readonly capturedBytes: number;
  readonly capturedRevision: string;
  /** The prefix P is bytes `[0, cutOffset)`; the successor S starts with byte `cutOffset`. */
  readonly cutOffset: number;
  readonly maxBytes: number;
  /** The spend-ledger lease generation the operation runs under, and a nonce that names this boot. */
  readonly leaseGeneration: number;
  readonly bootNonce: string;
}

/** An object the operation created: its fixed id and the inode and birth time of the exact file that was opened. */
export interface OwnedObject extends FileIdentity { readonly objectId: string }

export type RowTimes =
  | { readonly known: true; readonly firstMs: number; readonly lastMs: number }
  | { readonly known: false };

/** The finished prefix P. The caller has synced it; readers do not see it before `finishTrim`. */
export interface SealedPrefix {
  readonly objectId: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly rows: RowTimes;
}

export interface CutoverReady {
  /** The hashed prefix's revision (size, nanosecond mtime and ctime) as `verifyStaged` read it from the descriptor it hashed. */
  readonly prefixRevision?: string;
  /** The ledger's identity and the final captured end of file; `finalBytes - cutOffset` is the successor's length. */
  readonly source: { readonly identity: LiveIdentity; readonly finalBytes: number; readonly revision: string };
  readonly successor: { readonly objectId: string; readonly identity: LiveIdentity; readonly bytes: number; readonly sha256: string };
  readonly prefix: SealedPrefix;
}

export interface PendingTrim {
  readonly opId: string;
  readonly phase: TrimPhase;
  readonly plan: TrimPlan;
  readonly prefixObjectId: string;
  readonly successorObjectId: string;
  readonly prefixObject: OwnedObject | null;
  readonly successorObject: OwnedObject | null;
  /** The sealed prefix and the catalog's own clock reading at the seal, which starts the segment's retention. */
  readonly sealed: (SealedPrefix & { readonly sealedAtMs: number }) | null;
  readonly ready: CutoverReady | null;
  readonly abortReason: string | null;
  /** True once `confirmTrimCleanup` recorded that an aborted operation's objects were removed or accounted for. */
  readonly cleanupConfirmed: boolean;
}

/** What the caller saw at the live ledger path while the append fence was held. */
export interface ObservedLive { readonly identity: LiveIdentity; readonly bytes: number; readonly revision: string }

export interface PublishedSegment {
  readonly segmentId: string;
  readonly opId: string;
  readonly identity: FileIdentity;
  readonly bytes: number;
  readonly sha256: string;
  readonly rows: RowTimes;
  /** The live epoch at which this segment became visible. */
  readonly epoch: number;
  /** The revision of the prefix as hashed, kept in the receipt; a segment without one is never opened for reading. */
  readonly revision?: string;
}

export interface PublishedCutover {
  readonly opId: string;
  /** Increases by one at every publication. */
  readonly epoch: number;
  readonly live: LiveIdentity;
  readonly segment: PublishedSegment;
  readonly trimmedPrefixBytes: number; // bytes ever cut from the ledger's front, this cut included
}

export interface LiveState {
  readonly epoch: number;
  /** Null when the home had no ledger when it was bound and no trim has published one. */
  readonly identity: LiveIdentity | null;
  readonly trimmedPrefixBytes: number; // bytes ever cut from the ledger's front; 0 at epoch 0
}

export interface TrimOperations extends CatalogTotalsOperations, CatalogExpiryOperations {
  /** Owner mode only; `operation-unresolved` while an operation is before `PUBLISHED`. */
  beginTrim(plan: TrimPlan): PendingTrim;
  /** The prefix object in `PREPARING`, the successor in `PREPARING` or `PREFIX_SEALED`; an identical repeat is a no-op. */
  recordOwnedTrimObject(opId: string, object: OwnedObject): void;
  sealPrefix(opId: string, segment: SealedPrefix): void;
  recordCutoverReady(opId: string, record: CutoverReady): void;
  /** Publishes in one transaction and writes an immutable receipt; a repeat, even after a later operation began, returns that publication and writes nothing. */
  finishTrim(opId: string, successor: LiveIdentity): PublishedCutover;
  /**
   * From any phase before `PUBLISHED`. At `CUTOVER_READY` it needs `observedLive` equal to the recorded source (identity,
   * final length, revision); the successor is `cutover-happened`, anything else `cutover-unresolved`. Object records stay readable until `confirmTrimCleanup`.
   */
  abortTrim(opId: string, reason: string, observedLive?: ObservedLive): void;
  /** `ABORTED` only: the caller removed or accounted for the operation's objects, so a new operation may begin. */
  confirmTrimCleanup(opId: string): void;
  /** The unresolved operation, if any. Also on a read-only catalog. */
  pendingTrim(): PendingTrim | undefined;
  /** The latest operation in any phase. */
  lastTrim(): PendingTrim | undefined;
  publishedSegments(): readonly PublishedSegment[];
  liveState(): LiveState;
}

export const digits = z.string().regex(/^\d+$/);
export const birthTime = z.string().regex(/^[1-9]\d*$/);
export const count = z.number().int().safe().nonnegative();
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const liveIdentitySchema = z.object({
  ino: digits, birthNs: birthTime,
  mount: z.object({ root: z.string().min(1), source: z.string().min(1), fsType: z.string().min(1) }),
});
export const rowTimesSchema = z.discriminatedUnion("known", [
  z.object({ known: z.literal(true), firstMs: z.number().int().safe(), lastMs: z.number().int().safe() }),
  z.object({ known: z.literal(false) }),
]);
const sealedSchema = z.object({ objectId: z.string().min(1), bytes: count, sha256, rows: rowTimesSchema });
const storedSealedSchema = sealedSchema.extend({ sealedAtMs: z.number().int().safe() });
const planSchema = z.object({
  source: liveIdentitySchema, capturedBytes: count, capturedRevision: z.string().min(1), cutOffset: count,
  maxBytes: count.positive(), leaseGeneration: count, bootNonce: z.string().min(1),
});
const readySchema = z.object({
  source: z.object({ identity: liveIdentitySchema, finalBytes: count, revision: z.string().min(1) }),
  successor: z.object({ objectId: z.string().min(1), identity: liveIdentitySchema, bytes: count, sha256 }),
  prefix: sealedSchema, prefixRevision: z.string().min(1).optional(),
});
const publishedSegmentSchema = z.object({
  segmentId: z.string().min(1), opId: z.string().min(1), identity: z.object({ ino: digits, birthNs: birthTime }), bytes: count, sha256,
  rows: rowTimesSchema, epoch: z.number().int().safe().min(1), prefixRevision: z.string().min(1).optional(),
});
const ownedObjectSchema = z.object({ objectId: z.string().min(1), ino: digits, birthNs: birthTime });
const observedLiveSchema = z.object({ identity: liveIdentitySchema, bytes: count, revision: z.string().min(1) });

interface OperationRow {
  op_id: string; phase: TrimPhase; plan: string; sealed: string | null; ready: string | null;
  abort_reason: string | null; cleanup_confirmed: number;
}
interface ReceiptRow { op_id: string; epoch: number; successor: string; segment: string; trimmed_prefix_bytes: number }
/** The operation joined with one object row; the object columns are null when it has none. */
interface JoinedRow extends OperationRow { object_id: string | null; role: "prefix" | "successor" | null; ino: string | null; birth_ns: string | null }

const refuse = (kind: ArchiveTrimErrorKind, message: string): ArchiveTrimError => new ArchiveTrimError(kind, message);
const sameMount = (left: MountRecord, right: MountRecord): boolean =>
  left.root === right.root && left.source === right.source && left.fsType === right.fsType;
const sameLive = (left: LiveIdentity, right: LiveIdentity): boolean =>
  left.ino === right.ino && left.birthNs === right.birthNs && sameMount(left.mount, right.mount);
// The seal time is the catalog's own, so the caller's copy of the prefix never carries it.
const sameSealed = (left: SealedPrefix, right: SealedPrefix): boolean => JSON.stringify({ ...left, sealedAtMs: undefined }) === JSON.stringify({ ...right, sealedAtMs: undefined });

function parseInput<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw refuse("invalid-input", `${what} is malformed`);
  return parsed.data;
}

export function parseStored<T>(schema: z.ZodType<T>, text: string, what: string): T {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw refuse("corrupt-record", `stored ${what} is not JSON`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw refuse("corrupt-record", `stored ${what} is malformed`);
  return parsed.data;
}

export interface TrimSession { readonly operations: TrimOperations; close(): void }

/** The operations on one catalog connection, which only this closure reaches. Writes need owner mode and a `lease` that still answers held; an unexpected SQLite failure closes it. */
export function trimOperations(db: Database, mode: "read-only" | "owner", homeMount: MountRecord, lease: LeaseAuthority | null): TrimSession {
  let closed = false;
  const shut = (): void => {
    if (closed) return;
    closed = true;
    try { db.close(); } catch { /* already unusable */ }
  };
  const assertOpen = (): void => { if (closed) throw refuse("catalog-closed", "the catalog is closed"); };

  function guard(): void {
    assertOpen();
    if (mode !== "owner" || lease === null) throw refuse("read-only", "a read-only catalog never writes");
  }

  /** One write transaction; the lease generation is checked last, right before it begins. */
  function transact<T>(body: () => T): T {
    try {
      return immediateTransaction(db, body, () => { if (!lease!.held()) throw refuse("stale-lease", "the spend-ledger lease this catalog was opened under is no longer held"); });
    } catch (error) {
      if (error instanceof ArchiveTrimError) throw error;
      if (isBusyError(error)) throw refuse("busy", "another connection holds the catalog");
      shut();
      throw error;
    }
  }

  function reading<T>(body: () => T): T {
    assertOpen();
    try {
      return body();
    } catch (error) {
      if (isBusyError(error)) throw refuse("busy", "another connection holds the catalog");
      throw error;
    }
  }

  function readOperation(): PendingTrim | undefined {
    return reading(() => {
      // One statement, so the phase and its object rows come from the same snapshot.
      const rows = db.query<JoinedRow, []>(
        `SELECT o.op_id, o.phase, o.plan, o.sealed, o.ready, o.abort_reason, o.cleanup_confirmed, t.object_id, t.role, t.ino, t.birth_ns
         FROM trim_operation o LEFT JOIN trim_object t ON t.op_id = o.op_id`,
      ).all();
      const row = rows[0];
      if (!row) return undefined;
      const prefix = rows.find(object => object.role === "prefix");
      const successor = rows.find(object => object.role === "successor");
      if (!prefix?.object_id || !successor?.object_id || rows.length !== 2) throw refuse("corrupt-record", "stored trim objects are incomplete");
      // Ids become file names, so nothing else may be built from one that is not a canonical UUID.
      if (!isCanonicalObjectId(prefix.object_id) || !isCanonicalObjectId(successor.object_id)) throw refuse("corrupt-record", "a stored object id is not a canonical id");
      const owned = (object: JoinedRow & { object_id: string }): OwnedObject | null => (object.ino === null || object.birth_ns === null
        ? null : { objectId: object.object_id, ino: object.ino, birthNs: object.birth_ns });
      const sealed = row.sealed === null ? null : parseStored(storedSealedSchema, row.sealed, "sealed prefix");
      const ready = row.ready === null ? null : parseStored(readySchema, row.ready, "cutover record");
      // Ids nested in stored records must be the ones reserved for this operation: they decide which files later steps touch.
      if ((sealed && sealed.objectId !== prefix.object_id) || (ready && (ready.prefix.objectId !== prefix.object_id || ready.successor.objectId !== successor.object_id))) {
        throw refuse("corrupt-record", "a stored record names an object this operation did not reserve");
      }
      return {
        opId: row.op_id, phase: row.phase, plan: parseStored(planSchema, row.plan, "plan"),
        prefixObjectId: prefix.object_id, successorObjectId: successor.object_id,
        prefixObject: owned({ ...prefix, object_id: prefix.object_id }), successorObject: owned({ ...successor, object_id: successor.object_id }),
        sealed, ready, abortReason: row.abort_reason, cleanupConfirmed: row.cleanup_confirmed === 1,
      };
    });
  }

  /** The operation `opId` names, in one of `expected`. */
  function operationIn(opId: string, expected: readonly TrimPhase[], call: string): PendingTrim {
    const operation = readOperation();
    if (!operation) throw refuse("no-operation", `${call}: no trim operation exists`);
    if (operation.opId !== opId) throw refuse("wrong-operation", `${call}: the current trim operation is not the one named`);
    if (!expected.includes(operation.phase)) {
      throw new ArchiveTrimError(
        "wrong-phase", `${call} requires phase ${expected.join(" or ")} but the operation is in ${operation.phase}`, expected, operation.phase,
      );
    }
    return operation;
  }

  const setPhase = (opId: string, phase: TrimPhase, column: "sealed" | "ready", value: unknown): void => {
    db.query(`UPDATE trim_operation SET phase = ?, ${column} = ? WHERE op_id = ?`).run(phase, JSON.stringify(value), opId);
  };

  function publicationOf(receipt: ReceiptRow): PublishedCutover {
    const segment = parseStored(publishedSegmentSchema, receipt.segment, "publication receipt");
    if (!isCanonicalObjectId(segment.segmentId)) throw refuse("corrupt-record", "a stored receipt id is not a canonical id");
    const { prefixRevision, ...published } = segment;
    return {
      opId: receipt.op_id, epoch: receipt.epoch, live: parseStored(liveIdentitySchema, receipt.successor, "publication receipt"),
      trimmedPrefixBytes: receipt.trimmed_prefix_bytes,
      segment: { ...published, ...(prefixRevision === undefined ? {} : { revision: prefixRevision }) },
    };
  }

  const write = <T>(body: () => T): T => { guard(); return transact(body); };
  const operations: TrimOperations = {
    ...catalogTotalsOperations(db, reading, write),
    ...catalogExpiryOperations(db, reading, write),
    beginTrim(candidate) {
      guard();
      const plan = parseInput(planSchema, candidate, "the trim plan");
      if (plan.cutOffset === 0 || plan.cutOffset > plan.capturedBytes) throw refuse("invalid-input", "the cut offset must lie inside the captured bytes");
      if (!sameMount(plan.source.mount, homeMount)) throw refuse("invalid-input", "the source is not on the home's recorded mount");
      if (plan.leaseGeneration !== lease!.generation || !lease!.held()) throw refuse("stale-lease", "the plan's lease generation is not the current one");
      return transact(() => {
        const existing = readOperation();
        if (existing && UNRESOLVED.includes(existing.phase)) {
          throw refuse("operation-unresolved", `a trim operation is unresolved in phase ${existing.phase}`);
        }
        if (existing?.phase === "ABORTED" && !existing.cleanupConfirmed) {
          throw refuse("cleanup-outstanding", "the aborted operation's objects were not confirmed cleaned up");
        }
        // At epoch 0 the marker's recorded identity may predate the caller's ledger, so the caller's descriptor proof stands.
        const live = db.query<{ epoch: number; identity: string | null }, []>("SELECT epoch, identity FROM live").get();
        if (!live) throw refuse("corrupt-record", "the live row is missing");
        if (live.epoch >= 1) {
          const committed = live.identity === null ? undefined : parseStored(liveIdentitySchema, live.identity, "live identity");
          if (!committed || !sameLive(committed, plan.source)) throw refuse("source-not-live", "the plan's source is not the committed live identity");
        }
        const opId = randomUUID();
        db.query("DELETE FROM trim_operation").run();
        db.query("INSERT INTO trim_operation (singleton, op_id, phase, plan) VALUES (1, ?, 'PREPARING', ?)").run(opId, JSON.stringify(plan));
        const insertObject = db.query("INSERT INTO trim_object (object_id, op_id, role) VALUES (?, ?, ?)");
        insertObject.run(randomUUID(), opId, "prefix");
        insertObject.run(randomUUID(), opId, "successor");
        const begun = readOperation();
        if (!begun) throw refuse("corrupt-record", "a begun operation cannot be read back");
        return begun;
      });
    },

    recordOwnedTrimObject(opId, candidate) {
      guard();
      const object = parseInput(ownedObjectSchema, candidate, "the owned object");
      transact(() => {
        const operation = operationIn(opId, ["PREPARING", "PREFIX_SEALED"], "recordOwnedTrimObject");
        const isPrefix = object.objectId === operation.prefixObjectId;
        if (!isPrefix && object.objectId !== operation.successorObjectId) throw refuse("unknown-object", "the object id was not reserved by this operation");
        if (isPrefix && operation.phase !== "PREPARING") {
          throw new ArchiveTrimError(
            "wrong-phase", `recordOwnedTrimObject for the prefix requires phase PREPARING but the operation is in ${operation.phase}`,
            ["PREPARING"], operation.phase,
          );
        }
        const recorded = isPrefix ? operation.prefixObject : operation.successorObject;
        if (recorded) {
          if (sameIdentity(recorded, object)) return;
          throw refuse("object-conflict", "the object is already recorded with another identity");
        }
        const other = isPrefix ? operation.successorObject : operation.prefixObject;
        if (sameIdentity(object, operation.plan.source) || (other && sameIdentity(object, other))) {
          throw refuse("object-conflict", "the object has the identity of the ledger or of the operation's other object");
        }
        db.query("UPDATE trim_object SET ino = ?, birth_ns = ? WHERE object_id = ?").run(object.ino, object.birthNs, object.objectId);
      });
    },

    sealPrefix(opId, candidate) {
      guard();
      const segment = parseInput(sealedSchema, candidate, "the sealed prefix");
      transact(() => {
        const operation = operationIn(opId, ["PREPARING"], "sealPrefix");
        if (segment.objectId !== operation.prefixObjectId) throw refuse("unknown-object", "the sealed object is not this operation's prefix");
        if (!operation.prefixObject) throw refuse("object-not-recorded", "the prefix object's identity was not recorded before sealing");
        if (segment.bytes !== operation.plan.cutOffset) throw refuse("invalid-input", "the prefix length is not the planned cut offset");
        setPhase(opId, "PREFIX_SEALED", "sealed", { ...segment, sealedAtMs: Date.now() });
      });
    },

    recordCutoverReady(opId, candidate) {
      guard();
      const record = parseInput(readySchema, candidate, "the cutover record");
      transact(() => {
        const operation = operationIn(opId, ["PREFIX_SEALED"], "recordCutoverReady");
        const { plan, sealed, successorObject } = operation;
        if (!sealed) throw refuse("corrupt-record", "a sealed operation has no sealed prefix");
        if (!successorObject) throw refuse("object-not-recorded", "the successor object's identity was not recorded before cutover");
        if (!sameSealed(sealed, record.prefix)) throw refuse("invalid-input", "the prefix differs from the one sealed");
        if (!sameLive(plan.source, record.source.identity)) throw refuse("invalid-input", "the source is not the one planned");
        if (record.source.finalBytes < plan.capturedBytes) throw refuse("invalid-input", "the final end of file is before the captured one");
        const { successor } = record;
        if (sameIdentity(successor.identity, record.source.identity)) throw refuse("invalid-input", "the successor is the source");
        if (successor.objectId !== operation.successorObjectId || !sameIdentity(successor.identity, successorObject)
          || !sameMount(successor.identity.mount, homeMount)) {
          throw refuse("successor-mismatch", "the successor is not the object recorded for this operation");
        }
        if (successor.bytes !== record.source.finalBytes - plan.cutOffset) {
          throw refuse("invalid-input", "the successor length is not the final end of file minus the cut offset");
        }
        setPhase(opId, "CUTOVER_READY", "ready", record);
      });
    },

    finishTrim(opId, candidate) {
      guard();
      const successor = parseInput(liveIdentitySchema, candidate, "the successor identity");
      return transact(() => {
        const receipt = db.query<ReceiptRow, [string]>("SELECT op_id, epoch, successor, segment, trimmed_prefix_bytes FROM trim_receipt WHERE op_id = ?").get(opId);
        if (receipt) {
          const published = publicationOf(receipt);
          if (!sameLive(published.live, successor)) throw refuse("successor-mismatch", "the operation published another successor");
          return published;
        }
        const operation = operationIn(opId, ["CUTOVER_READY"], "finishTrim");
        const { ready, prefixObject, sealed } = operation;
        if (!ready || !sameLive(ready.successor.identity, successor)) {
          throw refuse("successor-mismatch", "the successor is not the one the cutover record names");
        }
        if (!prefixObject || !sealed) throw refuse("corrupt-record", "a cutover-ready operation has no prefix object or seal");
        const live = db.query<{ epoch: number; trimmed: number }, []>("SELECT epoch, trimmed_prefix_bytes AS trimmed FROM live").get();
        if (!live) throw refuse("corrupt-record", "the live row is missing");
        const epoch = live.epoch + 1;
        const trimmedPrefixBytes = live.trimmed + ready.prefix.bytes;
        const identity = JSON.stringify(ready.successor.identity);
        db.query("UPDATE live SET epoch = ?, identity = ?, trimmed_prefix_bytes = ? WHERE singleton = 1").run(epoch, identity, trimmedPrefixBytes);
        db.query(
          `INSERT INTO segments (id, bytes, sha256, ino, birth_ns, first_row_ms, last_row_ms, op_id, epoch, expires_after_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          prefixObject.objectId, ready.prefix.bytes, ready.prefix.sha256, prefixObject.ino, prefixObject.birthNs,
          ready.prefix.rows.known ? ready.prefix.rows.firstMs : null, ready.prefix.rows.known ? ready.prefix.rows.lastMs : null,
          opId, epoch, archiveExpiryKey(sealed.sealedAtMs, ready.prefix.rows),
        );
        const segment: PublishedSegment = {
          segmentId: prefixObject.objectId, opId, identity: { ino: prefixObject.ino, birthNs: prefixObject.birthNs },
          bytes: ready.prefix.bytes, sha256: ready.prefix.sha256, rows: ready.prefix.rows, epoch,
          ...(ready.prefixRevision === undefined ? {} : { revision: ready.prefixRevision }),
        };
        db.query("INSERT INTO trim_receipt (op_id, epoch, successor, segment, trimmed_prefix_bytes, source_bytes, archived_bytes, successor_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(opId, epoch, identity, JSON.stringify({ ...segment, revision: undefined, prefixRevision: segment.revision }),
            trimmedPrefixBytes, ready.source.finalBytes, ready.prefix.bytes, ready.successor.bytes);
        db.query("UPDATE trim_operation SET phase = 'PUBLISHED' WHERE op_id = ?").run(opId);
        return { opId, epoch, live: ready.successor.identity, segment, trimmedPrefixBytes };
      });
    },

    abortTrim(opId, reason, observedLive) {
      guard();
      if (reason.length === 0 || reason.length > 1_024) throw refuse("invalid-input", "the abort reason must be 1 to 1024 characters");
      const observed = observedLive === undefined ? undefined : parseInput(observedLiveSchema, observedLive, "the live observation");
      transact(() => {
        const operation = operationIn(opId, UNRESOLVED, "abortTrim");
        if (operation.phase === "CUTOVER_READY") {
          const { ready } = operation;
          if (!ready) throw refuse("corrupt-record", "a cutover-ready operation has no cutover record");
          if (observed && sameLive(observed.identity, ready.successor.identity) && observed.bytes === ready.successor.bytes) {
            throw refuse("cutover-happened", "the live ledger is the successor: finish the operation instead of aborting it");
          }
          if (!observed || !sameLive(observed.identity, ready.source.identity) || observed.bytes !== ready.source.finalBytes
            || observed.revision !== ready.source.revision) {
            throw refuse("cutover-unresolved", "aborting at the cutover needs an observation equal to the recorded source");
          }
        }
        db.query("UPDATE trim_operation SET phase = 'ABORTED', abort_reason = ? WHERE op_id = ?").run(reason, opId);
      });
    },

    confirmTrimCleanup(opId) {
      guard();
      transact(() => {
        operationIn(opId, ["ABORTED"], "confirmTrimCleanup");
        db.query("UPDATE trim_operation SET cleanup_confirmed = 1 WHERE op_id = ?").run(opId);
      });
    },

    pendingTrim() {
      const operation = readOperation();
      return operation && UNRESOLVED.includes(operation.phase) ? operation : undefined;
    },

    lastTrim: readOperation,

    publishedSegments: () => reading(() => readPublishedSegments(db)),

    liveState() {
      const row = reading(() => db.query<{ epoch: number; identity: string | null; trimmed: number }, []>("SELECT epoch, identity, trimmed_prefix_bytes AS trimmed FROM live").get());
      if (!row) throw refuse("corrupt-record", "the live row is missing");
      return { epoch: row.epoch, identity: row.identity === null ? null : parseStored(liveIdentitySchema, row.identity, "live identity"), trimmedPrefixBytes: row.trimmed };
    },
  };
  return { operations, close: shut };
}
