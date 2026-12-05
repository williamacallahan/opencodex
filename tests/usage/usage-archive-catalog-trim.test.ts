import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { trimDescribe } from "../helpers/archive-host";
import {
  chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSpendLedgerOwner, currentSpendLedgerOwnerGeneration, mintSpendLedgerStorage, type SpendLedgerOwnerLease,
} from "../../src/lib/spend-ledger-owner";
import {
  ArchiveRefusalError, setArchiveStorageProbeForTests, type FileIdentity, type MountRecord,
} from "../../src/usage/archive-binding";
import {
  ArchiveCatalogError, bindArchiveStore, inspectArchiveBinding, openArchiveCatalog, type ArchiveCatalog, type BoundArchiveBinding,
} from "../../src/usage/archive-catalog";
import { withVerifiedArchiveObject } from "../../src/usage/archive-catalog-read";
import { CATALOG_DDL, createCatalogFile, rollBackHotJournal } from "../../src/usage/archive-catalog-schema";
import {
  ArchiveTrimError, type CutoverReady, type LiveIdentity, type ObservedLive, type PendingTrim, type PublishedSegment, type SealedPrefix, type TrimPhase, type TrimPlan,
} from "../../src/usage/archive-catalog-trim";
import { revisionOf } from "../../src/usage/ledger-retention-files";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const HOME_MOUNT: MountRecord = { root: "/vol/home", source: "/dev/test", fsType: "ext4" };
const ARCHIVE_MOUNT: MountRecord = { root: "/vol/archive", source: "/dev/test", fsType: "ext4" };
const WRONG_OP = "00000000-0000-4000-8000-000000000000";
const REPO = join(import.meta.dir, "..", "..");

let home: string;
let previousHome: string | undefined;
let lease: SpendLedgerOwnerLease | undefined;
const archiveDirectory = (): string => join(home, "usage-archive");
const storeDirectory = (): string => join(archiveDirectory(), ".opencodex-usage-store");
const catalogPath = (): string => join(storeDirectory(), "catalog.sqlite");
const markerPath = (): string => join(home, "usage-store.json");
const ledgerPath = (): string => join(home, "usage.jsonl");

const probe = (path: string): MountRecord => (path === archiveDirectory() ? ARCHIVE_MOUNT : HOME_MOUNT);
const ticket = () => mintSpendLedgerStorage("usage-store.json");

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-archive-trim-")));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(archiveDirectory(), { mode: 0o700 });
  writeFileSync(ledgerPath(), '{"requestId":"live"}\n'.repeat(5));
  lease = acquireSpendLedgerOwner(home);
  setArchiveStorageProbeForTests({ platform: "linux", mountOf: probe });
});

afterEach(() => {
  setArchiveStorageProbeForTests(null);
  lease?.release();
  lease = undefined;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function bound(): BoundArchiveBinding {
  const state = bindArchiveStore(home, ticket());
  if (state.state !== "bound") throw new Error(`expected a bound binding, got ${JSON.stringify(state)}`);
  return state;
}

const liveIdentityOf = (path: string): LiveIdentity => {
  const stat = statSync(path, { bigint: true });
  return { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: HOME_MOUNT };
};
/** The files a trim publishing at live epoch `epoch` creates; every operation uses fresh identities. */
const prefixFileAt = (epoch: number): FileIdentity => ({ ino: String(1001 + epoch * 10), birthNs: String(5001 + epoch * 10) });
const successorAt = (epoch: number): LiveIdentity => ({ ino: String(1002 + epoch * 10), birthNs: String(5002 + epoch * 10), mount: HOME_MOUNT });
const SUCCESSOR_LIVE = successorAt(0);
const PREFIX_FILE = prefixFileAt(0);

const planFor = (overrides: Partial<TrimPlan> = {}): TrimPlan => ({
  source: liveIdentityOf(ledgerPath()), capturedBytes: 100, capturedRevision: "rev-1", cutOffset: 60, maxBytes: 80,
  leaseGeneration: currentSpendLedgerOwnerGeneration(), bootNonce: "boot-1", ...overrides,
});
const sealedFor = (pending: PendingTrim): SealedPrefix => ({
  objectId: pending.prefixObjectId, bytes: 60, sha256: "a".repeat(64), rows: { known: true, firstMs: 1_700_000_000_000, lastMs: 1_700_000_900_000 },
});
const PREFIX_REVISION = "60:1700000000000000000:1700000000000000001";
const readyFor = (pending: PendingTrim, epoch = 0): CutoverReady => ({
  source: { identity: pending.plan.source, finalBytes: 120, revision: "rev-2" },
  successor: { objectId: pending.successorObjectId, identity: successorAt(epoch), bytes: 60, sha256: "b".repeat(64) },
  prefix: sealedFor(pending), prefixRevision: PREFIX_REVISION,
});
const observedSource = (ready: CutoverReady): ObservedLive => ({ identity: ready.source.identity, bytes: ready.source.finalBytes, revision: ready.source.revision });

const STEPS = ["begin", "prefix-object", "seal", "successor-object", "ready", "finish"] as const;
type Step = (typeof STEPS)[number];

/** Drive the state machine through `through` and return what `beginTrim` returned. */
function runSteps(catalog: ArchiveCatalog, through: Step): PendingTrim {
  const state = catalog.liveState();
  const epoch = state.epoch;
  const pending = catalog.beginTrim(planFor(state.identity ? { source: state.identity } : {}));
  const last = STEPS.indexOf(through);
  const successor = successorAt(epoch);
  if (last >= 1) catalog.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...prefixFileAt(epoch) });
  if (last >= 2) catalog.sealPrefix(pending.opId, sealedFor(pending));
  if (last >= 3) catalog.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ino: successor.ino, birthNs: successor.birthNs });
  if (last >= 4) catalog.recordCutoverReady(pending.opId, readyFor(pending, epoch));
  if (last >= 5) catalog.finishTrim(pending.opId, successor);
  return pending;
}

/** Every table the state machine writes, read through a connection of its own. */
function dump(): string {
  const raw = new Database(catalogPath(), { readonly: true });
  try {
    return JSON.stringify(["live", "segments", "trim_operation", "trim_object", "trim_receipt"].map(table => raw.query(`SELECT * FROM ${table} ORDER BY 1`).all()));
  } finally { raw.close(); }
}

function withOwner<T>(binding: BoundArchiveBinding, body: (catalog: ArchiveCatalog) => T): T {
  const catalog = openArchiveCatalog(binding, "owner");
  try { return body(catalog); } finally { catalog.close(); }
}
function withReader<T>(binding: BoundArchiveBinding, body: (catalog: ArchiveCatalog) => T): T {
  const catalog = openArchiveCatalog(binding, "read-only");
  try { return body(catalog); } finally { catalog.close(); }
}

function refusalOf(call: () => unknown): ArchiveTrimError {
  try { call(); } catch (error) {
    if (error instanceof ArchiveTrimError) return error;
    throw error;
  }
  throw new Error("the call was not refused");
}

trimDescribe("the trim operation", () => {
  test("a full sequence publishes: readers see the segment and the successor only after finishTrim", () => {
    const binding = bound();
    const oldLive = liveIdentityOf(ledgerPath());
    const owner = openArchiveCatalog(binding, "owner");
    try {
      expect(owner.liveState()).toEqual({ epoch: 0, identity: oldLive, trimmedPrefixBytes: 0 });
      const pending = owner.beginTrim(planFor());
      expect(pending).toMatchObject({ phase: "PREPARING", prefixObject: null, successorObject: null, sealed: null, ready: null });
      expect(pending.prefixObjectId).not.toBe(pending.successorObjectId);

      const unpublished = (): void => withReader(binding, reader => {
        expect(reader.publishedSegments()).toEqual([]);
        expect(reader.liveState()).toEqual({ epoch: 0, identity: oldLive, trimmedPrefixBytes: 0 });
      });
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...PREFIX_FILE });
      unpublished();
      owner.sealPrefix(pending.opId, sealedFor(pending));
      expect(owner.pendingTrim()).toMatchObject({ phase: "PREFIX_SEALED", sealed: sealedFor(pending) });
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ino: "1002", birthNs: "5002" });
      owner.recordCutoverReady(pending.opId, readyFor(pending));
      unpublished();
      expect(withReader(binding, reader => reader.pendingTrim())).toMatchObject({ phase: "CUTOVER_READY", ready: readyFor(pending) });

      const published = owner.finishTrim(pending.opId, SUCCESSOR_LIVE);
      const segment = {
        segmentId: pending.prefixObjectId, opId: pending.opId, identity: PREFIX_FILE, bytes: 60, sha256: "a".repeat(64),
        rows: sealedFor(pending).rows, epoch: 1, revision: PREFIX_REVISION,
      };
      expect(published).toEqual({ opId: pending.opId, epoch: 1, live: SUCCESSOR_LIVE, segment, trimmedPrefixBytes: 60 });
      withReader(binding, reader => {
        expect(reader.publishedSegments()).toEqual([segment]);
        expect(reader.liveState()).toEqual({ epoch: 1, identity: SUCCESSOR_LIVE, trimmedPrefixBytes: 60 });
        expect(reader.pendingTrim()).toBeUndefined();
        expect(reader.lastTrim()).toMatchObject({ phase: "PUBLISHED", opId: pending.opId });
      });
    } finally { owner.close(); }
  });

  test("a prefix with unknown row times publishes as unknown", () => {
    const binding = bound();
    withOwner(binding, owner => {
      const pending = owner.beginTrim(planFor());
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...PREFIX_FILE });
      owner.sealPrefix(pending.opId, { ...sealedFor(pending), rows: { known: false } });
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ino: "1002", birthNs: "5002" });
      owner.recordCutoverReady(pending.opId, { ...readyFor(pending), prefix: { ...sealedFor(pending), rows: { known: false } } });
      owner.finishTrim(pending.opId, SUCCESSOR_LIVE);
      expect(owner.publishedSegments().map(segment => segment.rows)).toEqual([{ known: false }]);
    });
  });

  test.each([
    ["PREPARING", "begin"],
    ["PREFIX_SEALED", "seal"],
    ["CUTOVER_READY", "ready"],
    ["PUBLISHED", "finish"],
  ] as const)("every call that does not belong to %s is refused naming both phases, and a wrong opId is refused, with the tables unchanged", (phase, through) => {
    withOwner(bound(), owner => {
      const pending = runSteps(owner, through);
      const calls: Record<string, () => void> = {
        recordPrefix: () => owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ino: "7", birthNs: "7" }),
        sealPrefix: () => owner.sealPrefix(pending.opId, sealedFor(pending)),
        recordReady: () => owner.recordCutoverReady(pending.opId, readyFor(pending)),
        finish: () => owner.finishTrim(pending.opId, SUCCESSOR_LIVE),
        abort: () => owner.abortTrim(pending.opId, "late"),
      };
      // What each call is allowed in; every other phase must refuse it.
      const allowed: Record<string, readonly TrimPhase[]> = {
        recordPrefix: ["PREPARING"], sealPrefix: ["PREPARING"], recordReady: ["PREFIX_SEALED"],
        finish: ["CUTOVER_READY", "PUBLISHED"], abort: ["PREPARING", "PREFIX_SEALED", "CUTOVER_READY"],
      };
      for (const [name, call] of Object.entries(calls)) {
        const before = dump();
        if (allowed[name]!.includes(phase)) continue;
        const error = refusalOf(call);
        expect(error).toMatchObject({ kind: "wrong-phase", actual: phase });
        expect(error.message).toContain(phase);
        expect(error.expected).toEqual(expect.arrayContaining([allowed[name]![0]!]));
        expect(dump()).toBe(before);
      }
      const before = dump();
      const stranger = [
        () => owner.recordOwnedTrimObject(WRONG_OP, { objectId: pending.prefixObjectId, ino: "7", birthNs: "7" }),
        () => owner.sealPrefix(WRONG_OP, sealedFor(pending)),
        () => owner.recordCutoverReady(WRONG_OP, readyFor(pending)),
        () => owner.finishTrim(WRONG_OP, SUCCESSOR_LIVE),
        () => owner.abortTrim(WRONG_OP, "nope"),
      ];
      for (const call of stranger) expect(refusalOf(call).kind).toBe("wrong-operation");
      expect(dump()).toBe(before);
    });
  });

  test("an out-of-order sealing or readiness without its recorded object is refused, and a terminal operation takes no call", () => {
    withOwner(bound(), owner => {
      expect(refusalOf(() => owner.sealPrefix(WRONG_OP, { objectId: "x", bytes: 1, sha256: "a".repeat(64), rows: { known: false } })).kind).toBe("no-operation");
      const pending = owner.beginTrim(planFor());
      const before = dump();
      expect(refusalOf(() => owner.sealPrefix(pending.opId, sealedFor(pending))).kind).toBe("object-not-recorded");
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...PREFIX_FILE });
      owner.sealPrefix(pending.opId, sealedFor(pending));
      expect(refusalOf(() => owner.recordCutoverReady(pending.opId, readyFor(pending))).kind).toBe("object-not-recorded");
      expect(refusalOf(() => owner.recordOwnedTrimObject(pending.opId, { objectId: "unreserved", ino: "1", birthNs: "1" })).kind).toBe("unknown-object");
      expect(dump()).not.toBe(before);
      owner.abortTrim(pending.opId, "caller gave up");
      const aborted = dump();
      for (const call of [
        () => owner.abortTrim(pending.opId, "again"),
        () => owner.finishTrim(pending.opId, SUCCESSOR_LIVE),
        () => owner.sealPrefix(pending.opId, sealedFor(pending)),
      ]) expect(refusalOf(call)).toMatchObject({ kind: "wrong-phase", actual: "ABORTED" });
      expect(dump()).toBe(aborted);
    });
  });

  test("only the recorded prefix and successor, a consistent cut and a matching prefix are accepted", () => {
    withOwner(bound(), owner => {
      expect(refusalOf(() => owner.beginTrim(planFor({ cutOffset: 0 }))).kind).toBe("invalid-input");
      expect(refusalOf(() => owner.beginTrim(planFor({ cutOffset: 101 }))).kind).toBe("invalid-input");
      expect(refusalOf(() => owner.beginTrim(planFor({ source: { ...liveIdentityOf(ledgerPath()), mount: ARCHIVE_MOUNT } }))).kind).toBe("invalid-input");
      expect(refusalOf(() => owner.beginTrim(planFor({ leaseGeneration: currentSpendLedgerOwnerGeneration() + 1 }))).kind).toBe("stale-lease");
      expect(owner.lastTrim()).toBeUndefined();

      const pending = owner.beginTrim(planFor());
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...PREFIX_FILE });
      expect(refusalOf(() => owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ino: "9", birthNs: "9" })).kind).toBe("object-conflict");
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...PREFIX_FILE });
      expect(refusalOf(() => owner.sealPrefix(pending.opId, { ...sealedFor(pending), bytes: 59 })).kind).toBe("invalid-input");
      owner.sealPrefix(pending.opId, sealedFor(pending));
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ino: "1002", birthNs: "5002" });
      const ready = readyFor(pending);
      expect(refusalOf(() => owner.recordCutoverReady(pending.opId, { ...ready, successor: { ...ready.successor, identity: { ...SUCCESSOR_LIVE, ino: "1" } } })).kind).toBe("successor-mismatch");
      expect(refusalOf(() => owner.recordCutoverReady(pending.opId, { ...ready, successor: { ...ready.successor, bytes: 61 } })).kind).toBe("invalid-input");
      expect(refusalOf(() => owner.recordCutoverReady(pending.opId, { ...ready, prefix: { ...ready.prefix, sha256: "c".repeat(64) } })).kind).toBe("invalid-input");
      expect(refusalOf(() => owner.recordCutoverReady(pending.opId, { ...ready, source: { ...ready.source, finalBytes: 99 } })).kind).toBe("invalid-input");
      expect(owner.pendingTrim()?.phase).toBe("PREFIX_SEALED");
    });
  });

  test("a second beginTrim is refused while an operation is unresolved; after abort or finish a new one gets new object ids", () => {
    withOwner(bound(), owner => {
      const seen = new Set<string>();
      for (const through of ["begin", "seal", "ready"] as const) {
        const first = runSteps(owner, through);
        const before = dump();
        expect(refusalOf(() => owner.beginTrim(planFor())).kind).toBe("operation-unresolved");
        expect(dump()).toBe(before);
        owner.abortTrim(first.opId, `abandoned at ${through}`, through === "ready" ? observedSource(readyFor(first)) : undefined);
        expect(owner.pendingTrim()).toBeUndefined();
        expect(owner.lastTrim()).toMatchObject({ phase: "ABORTED", abortReason: `abandoned at ${through}`, prefixObjectId: first.prefixObjectId });
        for (const id of [first.opId, first.prefixObjectId, first.successorObjectId]) { expect(seen.has(id)).toBe(false); seen.add(id); }
        owner.confirmTrimCleanup(first.opId);
      }
      const finished = runSteps(owner, "finish");
      for (const id of [finished.opId, finished.prefixObjectId, finished.successorObjectId]) { expect(seen.has(id)).toBe(false); seen.add(id); }
      const next = owner.beginTrim(planFor({ source: owner.liveState().identity! }));
      for (const id of [next.opId, next.prefixObjectId, next.successorObjectId]) expect(seen.has(id)).toBe(false);
    });
  });

  test("an aborted operation leaves the identities of its recorded objects readable and the catalog deletes nothing", () => {
    const binding = bound();
    const stray = join(archiveDirectory(), "candidate.jsonl");
    writeFileSync(stray, "x");
    withOwner(binding, owner => {
      const pending = runSteps(owner, "successor-object");
      owner.abortTrim(pending.opId, "limit changed");
    });
    withReader(binding, reader => {
      expect(reader.lastTrim()).toMatchObject({
        phase: "ABORTED", prefixObject: { objectId: expect.any(String), ...PREFIX_FILE }, successorObject: { ino: "1002", birthNs: "5002" },
      });
      expect(reader.publishedSegments()).toEqual([]);
    });
    expect(readFileSync(stray, "utf8")).toBe("x");
  });

  test("a repeated finishTrim returns the same publication and writes nothing; another successor is refused", () => {
    withOwner(bound(), owner => {
      const pending = runSteps(owner, "ready");
      const other: LiveIdentity = { ...SUCCESSOR_LIVE, birthNs: "5003" };
      const before = dump();
      expect(refusalOf(() => owner.finishTrim(pending.opId, other)).kind).toBe("successor-mismatch");
      expect(dump()).toBe(before);

      const first = owner.finishTrim(pending.opId, SUCCESSOR_LIVE);
      const published = dump();
      expect(owner.finishTrim(pending.opId, SUCCESSOR_LIVE)).toEqual(first);
      expect(dump()).toBe(published);
      expect(refusalOf(() => owner.finishTrim(pending.opId, other)).kind).toBe("successor-mismatch");
      expect(dump()).toBe(published);
    });
  });

  test("a repeated finishTrim is answered from the receipt even when the segment row is gone", () => {
    withOwner(bound(), owner => {
      const pending = runSteps(owner, "ready");
      const original = owner.finishTrim(pending.opId, SUCCESSOR_LIVE);
      const raw = new Database(catalogPath());
      raw.query("DELETE FROM segments WHERE op_id = ?").run(pending.opId);
      raw.close();
      expect(owner.publishedSegments()).toEqual([]);
      expect(owner.finishTrim(pending.opId, SUCCESSOR_LIVE)).toEqual(original);
    });
  });

  test("each receipt records source, archived and successor bytes, and the cut total grows with every publication", () => {
    withOwner(bound(), owner => {
      const first = runSteps(owner, "finish");
      expect(owner.finishTrim(first.opId, successorAt(0)).trimmedPrefixBytes).toBe(60);
      runSteps(owner, "finish");
      expect(owner.liveState()).toMatchObject({ epoch: 2, trimmedPrefixBytes: 120 });
      const raw = new Database(catalogPath(), { readonly: true });
      try {
        expect(raw.query("SELECT epoch, trimmed_prefix_bytes, source_bytes, archived_bytes, successor_bytes FROM trim_receipt ORDER BY epoch").all()).toEqual([
          { epoch: 1, trimmed_prefix_bytes: 60, source_bytes: 120, archived_bytes: 60, successor_bytes: 60 },
          { epoch: 2, trimmed_prefix_bytes: 120, source_bytes: 120, archived_bytes: 60, successor_bytes: 60 },
        ]);
      } finally { raw.close(); }
      expect(owner.finishTrim(first.opId, successorAt(0)).trimmedPrefixBytes).toBe(60);
    });
  });

  test("a repeated finishTrim for an older operation still returns its own publication after newer ones", () => {
    withOwner(bound(), owner => {
      const older = runSteps(owner, "finish");
      const original = owner.finishTrim(older.opId, successorAt(0));
      const newer = runSteps(owner, "finish");
      expect(newer.opId).not.toBe(older.opId);
      expect(owner.liveState().epoch).toBe(2);
      const before = dump();

      const repeated = owner.finishTrim(older.opId, successorAt(0));
      expect(repeated).toEqual(original);
      expect(repeated).toMatchObject({ epoch: 1, segment: { segmentId: older.prefixObjectId, epoch: 1 } });
      expect(refusalOf(() => owner.finishTrim(older.opId, successorAt(1))).kind).toBe("successor-mismatch");
      expect(owner.finishTrim(newer.opId, successorAt(1))).toMatchObject({ epoch: 2 });
      expect(dump()).toBe(before);
    });
  });

  test("a read-only catalog reads the operation and never writes", () => {
    const binding = bound();
    const pending = withOwner(binding, owner => runSteps(owner, "seal"));
    withReader(binding, reader => {
      expect(reader.pendingTrim()?.opId).toBe(pending.opId);
      for (const call of [
        () => reader.beginTrim(planFor()),
        () => reader.abortTrim(pending.opId, "x"),
        () => reader.finishTrim(pending.opId, SUCCESSOR_LIVE),
        () => reader.sealPrefix(pending.opId, sealedFor(pending)),
      ]) expect(refusalOf(call).kind).toBe("read-only");
    });
  });
});

trimDescribe("what a caller can and cannot do to an operation", () => {
  test("abandoning a cutover needs proof the ledger is still the source, and a successor means finish instead", () => {
    withOwner(bound(), owner => {
      const pending = runSteps(owner, "ready");
      const ready = readyFor(pending);
      const before = dump();
      const sourceSeen = observedSource(ready);
      for (const observation of [
        undefined,
        { ...sourceSeen, bytes: sourceSeen.bytes + 1 },
        { ...sourceSeen, revision: "rev-3" },
        { ...sourceSeen, identity: { ...sourceSeen.identity, ino: "424242" } },
      ]) expect(refusalOf(() => owner.abortTrim(pending.opId, "give up", observation)).kind).toBe("cutover-unresolved");
      // The successor's identity with another length is no proof of the rename.
      expect(refusalOf(() => owner.abortTrim(pending.opId, "give up", { identity: SUCCESSOR_LIVE, bytes: 61, revision: "rev-4" })).kind).toBe("cutover-unresolved");
      expect(refusalOf(() => owner.abortTrim(pending.opId, "give up", { identity: SUCCESSOR_LIVE, bytes: 60, revision: "rev-4" })).kind).toBe("cutover-happened");
      expect(dump()).toBe(before);
      expect(owner.pendingTrim()?.phase).toBe("CUTOVER_READY");

      owner.abortTrim(pending.opId, "ledger unchanged", sourceSeen);
      expect(owner.lastTrim()).toMatchObject({ phase: "ABORTED", abortReason: "ledger unchanged" });
    });
  });

  test("an earlier phase aborts without any observation", () => {
    withOwner(bound(), owner => {
      const pending = runSteps(owner, "seal");
      owner.abortTrim(pending.opId, "no observation needed");
      expect(owner.lastTrim()?.phase).toBe("ABORTED");
    });
  });

  test("the public catalog has no connection, and a second connection holding locks gets typed busy refusals that change nothing", () => {
    const binding = bound();
    const owner = openArchiveCatalog(binding, "owner");
    try {
      expect(Object.keys(owner)).not.toContain("database");
      expect(Object.values(owner).some(value => value instanceof Database)).toBe(false);
      const pending = runSteps(owner, "prefix-object");
      const before = dump();

      const writer = new Database(catalogPath());
      writer.run("BEGIN IMMEDIATE");
      try {
        expect(refusalOf(() => owner.sealPrefix(pending.opId, sealedFor(pending))).kind).toBe("busy");
        expect(refusalOf(() => owner.abortTrim(pending.opId, "blocked")).kind).toBe("busy");
      } finally { writer.run("ROLLBACK"); writer.close(); }
      expect(dump()).toBe(before);

      const reader = new Database(catalogPath());
      reader.run("BEGIN");
      reader.query("SELECT * FROM trim_operation").all();
      try {
        expect(refusalOf(() => owner.sealPrefix(pending.opId, sealedFor(pending))).kind).toBe("busy");
      } finally { reader.run("ROLLBACK"); reader.close(); }
      expect(dump()).toBe(before);
      expect(owner.pendingTrim()?.phase).toBe("PREPARING");
      owner.sealPrefix(pending.opId, sealedFor(pending));
      expect(owner.pendingTrim()?.phase).toBe("PREFIX_SEALED");
    } finally { owner.close(); }
  });

  test("a closed catalog refuses every call with catalog-closed", () => {
    const owner = openArchiveCatalog(bound(), "owner");
    const pending = runSteps(owner, "begin");
    owner.close();
    owner.close();
    for (const call of [
      () => owner.pendingTrim(), () => owner.lastTrim(), () => owner.liveState(), () => owner.publishedSegments(),
      () => owner.sealPrefix(pending.opId, sealedFor(pending)), () => owner.beginTrim(planFor()),
    ]) expect(refusalOf(call).kind).toBe("catalog-closed");
  });

  test("a catalog is bound to the lease generation it was opened under, and a later one can still resolve an older operation", () => {
    const binding = bound();
    const old = openArchiveCatalog(binding, "owner");
    try {
      const pending = runSteps(old, "begin");
      old.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...PREFIX_FILE });
      lease?.release();
      lease = acquireSpendLedgerOwner(home);
      const before = dump();

      expect(refusalOf(() => old.sealPrefix(pending.opId, sealedFor(pending))).kind).toBe("stale-lease");
      expect(refusalOf(() => old.abortTrim(pending.opId, "late")).kind).toBe("stale-lease");
      expect(dump()).toBe(before);

      withOwner(binding, fresh => {
        expect(fresh.pendingTrim()?.plan.leaseGeneration).not.toBe(currentSpendLedgerOwnerGeneration());
        fresh.sealPrefix(pending.opId, sealedFor(pending));
        expect(fresh.pendingTrim()?.phase).toBe("PREFIX_SEALED");
      });
    } finally { old.close(); }
  });

  test("identities: a successor that is the source, a birth time that is not a positive canonical number, and a stale source are refused", () => {
    withOwner(bound(), owner => {
      for (const birthNs of ["0", "05", "-3", "1.5", "", "abc"]) {
        expect(refusalOf(() => owner.beginTrim(planFor({ source: { ...liveIdentityOf(ledgerPath()), birthNs } }))).kind).toBe("invalid-input");
      }
      expect(refusalOf(() => owner.beginTrim(planFor({ source: { ino: "5", mount: HOME_MOUNT } as unknown as LiveIdentity }))).kind).toBe("invalid-input");
      expect(owner.lastTrim()).toBeUndefined();

      const pending = owner.beginTrim(planFor());
      const source = pending.plan.source;
      const before = dump();
      for (const birthNs of ["0", "007", ""]) {
        expect(refusalOf(() => owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ino: "9", birthNs })).kind).toBe("invalid-input");
      }
      expect(refusalOf(() => owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ino: source.ino, birthNs: source.birthNs })).kind).toBe("object-conflict");
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...PREFIX_FILE });
      expect(refusalOf(() => owner.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ...PREFIX_FILE })).kind).toBe("object-conflict");
      expect(dump()).not.toBe(before);

      owner.sealPrefix(pending.opId, sealedFor(pending));
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ino: "1002", birthNs: "5002" });
      const ready = readyFor(pending);
      const asSource = { ...ready, successor: { ...ready.successor, identity: source } };
      expect(refusalOf(() => owner.recordCutoverReady(pending.opId, asSource)).kind).toBe("invalid-input");
      expect(refusalOf(() => owner.recordCutoverReady(pending.opId, { ...ready, successor: { ...ready.successor, identity: { ...SUCCESSOR_LIVE, birthNs: "0" } } })).kind).toBe("invalid-input");
      owner.recordCutoverReady(pending.opId, ready);
      expect(refusalOf(() => owner.finishTrim(pending.opId, { ...SUCCESSOR_LIVE, birthNs: "0" })).kind).toBe("invalid-input");
      owner.finishTrim(pending.opId, SUCCESSOR_LIVE);

      // From epoch 1 on the catalog's committed live identity is authoritative.
      expect(refusalOf(() => owner.beginTrim(planFor())).kind).toBe("source-not-live");
      expect(owner.beginTrim(planFor({ source: SUCCESSOR_LIVE })).phase).toBe("PREPARING");
    });
  });

  test("an aborted operation's objects stay addressable until cleanup is confirmed, and only an aborted operation can be confirmed", () => {
    const binding = bound();
    withOwner(binding, owner => {
      const pending = runSteps(owner, "successor-object");
      expect(refusalOf(() => owner.confirmTrimCleanup(pending.opId))).toMatchObject({ kind: "wrong-phase", actual: "PREFIX_SEALED" });
      owner.abortTrim(pending.opId, "limit changed");
      const before = dump();
      expect(refusalOf(() => owner.beginTrim(planFor())).kind).toBe("cleanup-outstanding");
      expect(refusalOf(() => owner.confirmTrimCleanup(WRONG_OP)).kind).toBe("wrong-operation");
      expect(dump()).toBe(before);
    });
    withReader(binding, reader => {
      expect(reader.lastTrim()).toMatchObject({
        phase: "ABORTED", cleanupConfirmed: false, prefixObject: { ...PREFIX_FILE }, successorObject: { ino: "1002", birthNs: "5002" },
      });
    });
    const confirmed = withOwner(binding, owner => {
      const aborted = owner.lastTrim()!;
      owner.confirmTrimCleanup(aborted.opId);
      owner.confirmTrimCleanup(aborted.opId);
      expect(owner.lastTrim()).toMatchObject({ opId: aborted.opId, cleanupConfirmed: true });
      return owner.beginTrim(planFor());
    });
    expect(withReader(binding, reader => reader.lastTrim()?.opId)).toBe(confirmed.opId);
  });
});

const CHILD = `
const repo = process.env.REPO;
const c = JSON.parse(process.env.CASE);
const binding = await import(repo + "/src/usage/archive-binding.ts");
binding.setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === c.archiveDir ? c.archiveMount : c.homeMount) });
const owner = await import(repo + "/src/lib/spend-ledger-owner.ts");
owner.acquireSpendLedgerOwner(c.home);
const catalogs = await import(repo + "/src/usage/archive-catalog.ts");
const catalog = catalogs.openArchiveCatalog(catalogs.inspectArchiveBinding(c.home), "owner");
const pending = catalog.beginTrim({ ...c.plan, leaseGeneration: owner.currentSpendLedgerOwnerGeneration() });
const sealed = { ...c.sealed, objectId: pending.prefixObjectId };
const ready = { ...c.ready, successor: { ...c.ready.successor, objectId: pending.successorObjectId }, prefix: sealed };
const steps = [
  () => {},
  () => catalog.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ...c.prefixFile }),
  () => catalog.sealPrefix(pending.opId, sealed),
  () => catalog.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ...c.successorFile }),
  () => catalog.recordCutoverReady(pending.opId, ready),
  () => catalog.finishTrim(pending.opId, c.ready.successor.identity),
];
for (let index = 0; index <= c.through; index += 1) steps[index]();
require("node:fs").writeSync(1, JSON.stringify({ opId: pending.opId }));
process.kill(process.pid, "SIGKILL");
`;

trimDescribe("a process killed after each durable phase", () => {
  test.each([
    ["the operation begins", 0, "PREPARING"],
    ["the prefix object is recorded", 1, "PREPARING"],
    ["the prefix is sealed", 2, "PREFIX_SEALED"],
    ["the successor object is recorded", 3, "PREFIX_SEALED"],
    ["the cutover is ready", 4, "CUTOVER_READY"],
    ["the cutover is published", 5, "PUBLISHED"],
  ] as const)("when %s leaves exactly that phase readable by a fresh owner", (_name, through, phase) => {
    const binding = bound();
    const plan = planFor();
    const reference = withOwner(binding, owner => { const pending = owner.beginTrim(plan); owner.abortTrim(pending.opId, "template"); owner.confirmTrimCleanup(pending.opId); return pending; });
    const ready = readyFor(reference);
    lease?.release();
    lease = undefined;
    const child = Bun.spawnSync([process.execPath, "-e", CHILD], {
      env: {
        ...process.env, OPENCODEX_HOME: home, REPO,
        CASE: JSON.stringify({
          home, archiveDir: archiveDirectory(), homeMount: HOME_MOUNT, archiveMount: ARCHIVE_MOUNT, plan, through,
          sealed: sealedFor(reference), ready, prefixFile: PREFIX_FILE, successorFile: { ino: "1002", birthNs: "5002" },
        }),
      },
    });
    const { opId } = JSON.parse(child.stdout.toString()) as { opId: string };
    expect(child.exitCode).not.toBe(0);

    lease = acquireSpendLedgerOwner(home);
    withOwner(binding, owner => {
      const last = owner.lastTrim();
      expect(last).toMatchObject({ opId, phase });
      if (phase === "PUBLISHED") {
        expect(owner.pendingTrim()).toBeUndefined();
        expect(owner.publishedSegments()).toHaveLength(1);
        expect(owner.liveState()).toEqual({ epoch: 1, identity: SUCCESSOR_LIVE, trimmedPrefixBytes: 60 });
        return;
      }
      expect(owner.pendingTrim()?.opId).toBe(opId);
      expect(owner.publishedSegments()).toEqual([]);
      expect(owner.liveState().epoch).toBe(0);
      expect(last?.prefixObject !== null).toBe(through >= 1);
      expect(last?.sealed !== null).toBe(through >= 2);
      expect(last?.successorObject !== null).toBe(through >= 3);
      expect(last?.ready !== null).toBe(through >= 4);
      owner.abortTrim(opId, "recovered", last?.ready ? observedSource(last.ready) : undefined);
      owner.confirmTrimCleanup(opId);
      expect(owner.beginTrim(planFor()).opId).not.toBe(opId);
    });
  });
});

/** A real hot journal: a spilled, uncommitted transaction copied into the catalog's inode and a private `-journal`. */
function plantHotJournal(): void {
  const scratch = mkdtempSync(join(tmpdir(), "ocx-archive-trim-hot-"));
  try {
    const scratchPath = join(scratch, "scratch.sqlite");
    writeFileSync(scratchPath, readFileSync(catalogPath()), { mode: 0o600 });
    const db = new Database(scratchPath, { readwrite: true });
    db.run("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA cache_size = 8; PRAGMA cache_spill = 1");
    db.run("BEGIN");
    const insert = db.query("INSERT INTO trim_object (object_id, op_id, role) VALUES (?, ?, 'prefix')");
    for (let index = 0; index < 5000; index += 1) insert.run(`uncommitted-${index}`, "x".repeat(2000));
    const database = readFileSync(scratchPath);
    const journal = readFileSync(`${scratchPath}-journal`);
    db.run("ROLLBACK");
    db.close();
    writeFileSync(catalogPath(), database);
    writeFileSync(`${catalogPath()}-journal`, journal, { mode: 0o600 });
  } finally { removeTreeWithRetry(scratch); }
}


trimDescribe("a catalog another connection has locked", () => {
  test("readers get a transient refusal and succeed once the lock is released", () => {
    const binding = bound();
    const reader = openArchiveCatalog(binding, "read-only");
    const locker = new Database(catalogPath());
    locker.run("BEGIN EXCLUSIVE");
    try {
      expect(() => openArchiveCatalog(binding, "read-only")).toThrow(expect.objectContaining({ reason: "catalog-busy" }));
      expect(inspectArchiveBinding(home)).toEqual({ state: "refused", reason: "catalog-busy" });
      for (const read of [() => reader.pendingTrim(), () => reader.lastTrim(), () => reader.liveState(), () => reader.publishedSegments()]) {
        expect(refusalOf(read).kind).toBe("busy");
      }
    } finally { locker.run("ROLLBACK"); locker.close(); }
    try {
      expect(reader.pendingTrim()).toBeUndefined();
      expect(reader.liveState().epoch).toBe(0);
      openArchiveCatalog(binding, "read-only").close();
      expect(inspectArchiveBinding(home)).toEqual(binding);
    } finally { reader.close(); }
  });

  test("an owner open with a binding taken before the store was replaced refuses without touching the new store", () => {
    const stale = bound();
    removeTreeWithRetry(storeDirectory());
    removeTreeWithRetry(markerPath());
    const replacement = bound();
    expect(replacement.storeId).not.toBe(stale.storeId);
    plantHotJournal();
    const database = readFileSync(catalogPath());
    const journal = readFileSync(`${catalogPath()}-journal`);

    expect(() => openArchiveCatalog(stale, "owner")).toThrow(expect.objectContaining({ reason: "store-replaced" }));
    expect(readFileSync(catalogPath()).equals(database)).toBe(true);
    expect(readFileSync(`${catalogPath()}-journal`).equals(journal)).toBe(true);
  });
});

trimDescribe("hardening of the landed catalog code", () => {
  test("the catalog identity recorded at creation is the descriptor's, not whatever the path names afterwards", () => {
    const scratch = join(home, "scratch.sqlite");
    const created = createCatalogFile(scratch);
    const createdStat = statSync(scratch, { bigint: true });
    renameSync(scratch, join(home, "moved.sqlite"));
    closeSync(openSync(scratch, "wx", 0o600));
    expect(created).toEqual({ ino: createdStat.ino.toString(), birthNs: createdStat.birthtimeNs.toString() });
    expect(statSync(scratch, { bigint: true }).ino.toString()).not.toBe(created.ino);

    const binding = bound();
    expect(JSON.parse(readFileSync(markerPath(), "utf8")).identities.catalog).toEqual(binding.identities.catalog);
    const stat = statSync(catalogPath(), { bigint: true });
    expect(binding.identities.catalog).toEqual({ ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString() });
  });

  /** Replace one table of the catalog in place with `statement`, keeping every row of the others. */
  function replaceTable(name: string, statement: string): void {
    const db = new Database(catalogPath());
    db.run(`DROP TABLE ${name}`);
    db.run(statement);
    db.close();
  }

  test.each([
    ["a CHECK dropped from a table", "segments", CATALOG_DDL.find(statement => statement.startsWith("CREATE TABLE segments"))!.replace("CHECK (bytes >= 0)", "")],
    ["a foreign key dropped from a table", "totals", CATALOG_DDL.find(statement => statement.startsWith("CREATE TABLE totals"))!.replace(" REFERENCES segments (id)", "")],
    ["a CHECK dropped from the phase column", "trim_operation", CATALOG_DDL.find(statement => statement.startsWith("CREATE TABLE trim_operation"))!.replace(/ CHECK \(phase IN \([^)]*\)\)/, "")],
  ] as const)("%s, with every column unchanged, is a catalog that does not match", (_name, table, statement) => {
    bound();
    replaceTable(table, statement);
    expect(inspectArchiveBinding(home)).toEqual({ state: "refused", reason: "binding-invalid" });
  });

  test("rolling a hot journal back needs the lease itself, whatever its caller checked", () => {
    const binding = bound();
    plantHotJournal();
    const journalBefore = readFileSync(`${catalogPath()}-journal`);
    lease?.release();
    lease = undefined;

    expect(() => rollBackHotJournal(binding)).toThrow(expect.objectContaining({ reason: "not-owner" }));
    expect(readFileSync(`${catalogPath()}-journal`).equals(journalBefore)).toBe(true);

    lease = acquireSpendLedgerOwner(home);
    rollBackHotJournal(binding);
    expect(existsSync(`${catalogPath()}-journal`)).toBe(false);
  });

  test("a rollback SQLite cannot complete is rollback-failed, not a damaged binding", () => {
    const binding = bound();
    plantHotJournal();
    chmodSync(catalogPath(), 0o400);
    try {
      expect(() => openArchiveCatalog(binding, "owner")).toThrow(expect.objectContaining({ reason: "rollback-failed" }));
      expect(bindArchiveStore(home, ticket())).toEqual({ state: "refused", reason: "rollback-failed" });
    } finally { chmodSync(catalogPath(), 0o600); }
    expect(existsSync(`${catalogPath()}-journal`)).toBe(true);
  });

  test.each([
    ["a journal readable by others", (journal: string) => chmodSync(journal, 0o644)],
  ] as const)("%s is not rolled back", (_name, damage) => {
    const binding = bound();
    plantHotJournal();
    damage(`${catalogPath()}-journal`);
    const journalBefore = readFileSync(`${catalogPath()}-journal`);

    expect(() => openArchiveCatalog(binding, "owner")).toThrow(ArchiveCatalogError);
    expect(readFileSync(`${catalogPath()}-journal`).equals(journalBefore)).toBe(true);
    const failure = (() => { try { rollBackHotJournal(binding); } catch (error) { return error; } })();
    expect(failure).toBeInstanceOf(ArchiveRefusalError);
    expect(failure).toMatchObject({ reason: "unsafe-path" });
  });

  test("a bad database header beside a zero-byte journal is the header refusal, not a pending rollback", () => {
    bound();
    writeFileSync(catalogPath(), Buffer.alloc(4096, 7));
    writeFileSync(`${catalogPath()}-journal`, "", { mode: 0o600 });
    expect(inspectArchiveBinding(home)).toEqual({ state: "refused", reason: "binding-invalid" });

    writeFileSync(`${catalogPath()}-journal`, "journal bytes", { mode: 0o600 });
    expect(inspectArchiveBinding(home)).toEqual({ state: "refused", reason: "rollback-required" });
  });

  test("a refusal for a store directory without proof of creation names the entry, never a path", () => {
    mkdirSync(storeDirectory(), { mode: 0o700 });
    const state = inspectArchiveBinding(home);
    expect(state).toEqual({ state: "refused", reason: "foreign-store", detail: ".opencodex-usage-store" });
    removeTreeWithRetry(storeDirectory());

    bound();
    writeFileSync(join(storeDirectory(), "operator.txt"), "x");
    const stray = inspectArchiveBinding(home);
    expect(stray).toEqual({ state: "refused", reason: "foreign-store", detail: "operator.txt" });
    expect(JSON.stringify(stray)).not.toContain(home);
  });

  test("a marker for a schema this code does not read is refused as unsupported, and nothing is changed", () => {
    bound();
    const marker = JSON.parse(readFileSync(markerPath(), "utf8"));
    writeFileSync(markerPath(), `${JSON.stringify({ ...marker, schemaVersion: 1 })}\n`, { mode: 0o600 });
    const before = readFileSync(markerPath());
    const catalogBefore = readFileSync(catalogPath());

    expect(inspectArchiveBinding(home)).toEqual({ state: "refused", reason: "schema-unsupported" });
    expect(bindArchiveStore(home, ticket())).toEqual({ state: "refused", reason: "schema-unsupported" });
    expect(readFileSync(markerPath()).equals(before)).toBe(true);
    expect(readFileSync(catalogPath()).equals(catalogBefore)).toBe(true);
  });

  test("the rollback applies one file rule to the catalog and its journal, refusing before any write", () => {
    const binding = bound();
    plantHotJournal();
    const database = readFileSync(catalogPath());
    const journal = readFileSync(`${catalogPath()}-journal`);
    const refusalReason = (): unknown => { try { rollBackHotJournal(binding); } catch (error) { return error instanceof ArchiveRefusalError ? error.reason : error; } return "rolled-back"; };

    for (const mode of [0o644, 0o640, 0o604]) {
      chmodSync(`${catalogPath()}-journal`, mode);
      expect(refusalReason()).toBe("unsafe-path");
    }
    chmodSync(`${catalogPath()}-journal`, 0o600);
    chmodSync(catalogPath(), 0o644);
    expect(refusalReason()).toBe("unsafe-path");
    chmodSync(catalogPath(), 0o600);
    expect(readFileSync(`${catalogPath()}-journal`).equals(journal)).toBe(true);
    expect(readFileSync(catalogPath()).equals(database)).toBe(true);

    // An owner-only mode other than 0600 is fine.
    chmodSync(catalogPath(), 0o700);
    expect(refusalReason()).toBe("rolled-back");
    expect(existsSync(`${catalogPath()}-journal`)).toBe(false);
  });
});

trimDescribe("the revision of a published prefix", () => {
  /** A real prefix file in the store, published with the revision a trim records from the descriptor it hashed (or none). */
  function publishRealPrefix(binding: BoundArchiveBinding, recordRevision: boolean): { segment: PublishedSegment; path: string } {
    return withOwner(binding, owner => {
      const pending = owner.beginTrim(planFor());
      const path = join(storeDirectory(), `segment-${pending.prefixObjectId}.jsonl`);
      writeFileSync(path, "x".repeat(60), { mode: 0o600 });
      const stat = statSync(path, { bigint: true });
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ino: String(stat.ino), birthNs: String(stat.birthtimeNs) });
      owner.sealPrefix(pending.opId, sealedFor(pending));
      owner.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ino: SUCCESSOR_LIVE.ino, birthNs: SUCCESSOR_LIVE.birthNs });
      const { prefixRevision: _fixture, ...withoutRevision } = readyFor(pending);
      owner.recordCutoverReady(pending.opId, recordRevision ? { ...withoutRevision, prefixRevision: revisionOf(stat) } : withoutRevision);
      const { segment } = owner.finishTrim(pending.opId, SUCCESSOR_LIVE);
      return { segment, path };
    });
  }

  test("a segment carries the revision its hashed prefix had, and the verified open serves that file", async () => {
    const binding = bound();
    const { segment, path } = publishRealPrefix(binding, true);

    expect(segment.revision).toBe(revisionOf(statSync(path, { bigint: true })));
    expect(withReader(binding, reader => reader.publishedSegments())).toEqual([segment]);
    expect(await withVerifiedArchiveObject(binding, segment, async fd => readFileSync(fd, "utf8"))).toBe("x".repeat(60));
  });

  test("a receipt without a revision gives a segment the verified open refuses, though its file is intact", async () => {
    const binding = bound();
    const { segment, path } = publishRealPrefix(binding, false);

    expect(segment.revision).toBeUndefined();
    expect(withReader(binding, reader => reader.publishedSegments())).toEqual([segment]);
    expect(await withVerifiedArchiveObject(binding, segment, async fd => readFileSync(fd, "utf8"))).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe("x".repeat(60));
  });
});
