import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentSpendLedgerOwnerGeneration } from "../../src/lib/spend-ledger-owner";
import { inspectArchiveBinding, type ArchiveCatalog } from "../../src/usage/archive-catalog";
import {
  ArchiveCatalogViewError, assertArchiveCatalogViewCurrent, closeArchiveCatalogViews, readArchiveCatalogView, withVerifiedArchiveObject,
} from "../../src/usage/archive-catalog-read";
import type { AttachedTotals } from "../../src/usage/archive-catalog-totals";
import { ArchiveTrimError, type PublishedSegment } from "../../src/usage/archive-catalog-trim";
import { publishSegment } from "../helpers/published-segment";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { TrimHome, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();
const PREFIX_TEXT = "x".repeat(60);

beforeEach(() => fixture.setup());
afterEach(() => {
  closeArchiveCatalogViews();
  fixture.teardown();
});

const publish = (owner: ArchiveCatalog, options: { revision?: boolean } = {}): PublishedSegment => publishSegment(fixture, owner, options);
const prefixPath = (segment: PublishedSegment): string => join(fixture.storeDir, `segment-${segment.segmentId}.jsonl`);
const readText = async (fd: number): Promise<string> => readFileSync(fd, "utf8");

trimDescribe("the read-only catalog view", () => {
  test("a home with no archive binding has none, and asking creates nothing", () => {
    const before = readdirSync(fixture.home).sort();
    expect(readArchiveCatalogView(fixture.home)).toBeUndefined();
    expect(readdirSync(fixture.home).sort()).toEqual(before);
  });

  test("a home with no marker is unbound even when its archive directory, or the home itself, is a link", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "ocx-view-link-"));
    try {
      writeFileSync(join(elsewhere, "legacy.jsonl"), "{}\n");
      renameSync(fixture.archiveDir, join(elsewhere, "real-archive"));
      symlinkSync(join(elsewhere, "real-archive"), fixture.archiveDir);
      expect(readArchiveCatalogView(fixture.home)).toBeUndefined();
      symlinkSync(fixture.home, join(elsewhere, "home-link"));
      expect(readArchiveCatalogView(join(elsewhere, "home-link"))).toBeUndefined();
    } finally {
      unlinkSync(fixture.archiveDir);
      mkdirSync(fixture.archiveDir, { mode: 0o700 });
      removeTreeWithRetry(elsewhere);
    }
  });

  test("a bound home shows its epoch, live identity, segments and every totals record, and writes nothing", () => {
    const binding = fixture.bound();
    const owner = fixture.ownerCatalog(binding);
    const segment = publish(owner);
    const reserved = owner.reserveTotals(segment);
    const catalogBefore = readFileSync(fixture.catalogPath);

    const view = readArchiveCatalogView(fixture.home)!;
    expect(view.live).toEqual(owner.liveState());
    expect(view.segments).toEqual([segment]);
    expect(view.totals).toEqual([reserved]);
    expect(view.binding.storeId).toBe(binding.storeId);
    expect(readFileSync(fixture.catalogPath).equals(catalogBefore)).toBe(true);
    expect(() => assertArchiveCatalogViewCurrent(view)).not.toThrow();
  });

  test("a pre-trim ledger restored over the live file makes the view stale or refused, and a ledger that is the successor does not", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    publish(owner);
    const view = readArchiveCatalogView(fixture.home)!;
    expect(() => assertArchiveCatalogViewCurrent(view)).not.toThrow();

    writeFileSync(`${fixture.ledger}.restored`, "pre-trim rows\n");
    renameSync(`${fixture.ledger}.restored`, fixture.ledger);

    expect(() => assertArchiveCatalogViewCurrent(view)).toThrow(expect.objectContaining({ kind: "changed" }));
    expect(() => readArchiveCatalogView(fixture.home)).toThrow(expect.objectContaining({ kind: "changed" }));
  });

  test("a pending trim is refused without being resolved, and a publication since the view makes it stale", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    publish(owner);
    const view = readArchiveCatalogView(fixture.home)!;

    publish(owner);
    expect(() => assertArchiveCatalogViewCurrent(view)).toThrow(expect.objectContaining({ kind: "changed" }));

    const live = owner.liveState();
    owner.beginTrim({
      source: live.identity!, capturedBytes: 100, capturedRevision: "r", cutOffset: 10, maxBytes: 80, leaseGeneration: currentSpendLedgerOwnerGeneration(), bootNonce: "t",
    });
    const catalogBefore = readFileSync(fixture.catalogPath);
    expect(() => readArchiveCatalogView(fixture.home)).toThrow(ArchiveCatalogViewError);
    expect(() => readArchiveCatalogView(fixture.home)).toThrow(expect.objectContaining({ kind: "pending-trim" }));
    expect(owner.pendingTrim()?.phase).toBe("PREPARING");
    expect(readFileSync(fixture.catalogPath).equals(catalogBefore)).toBe(true);
  });

  test("a cached view is served while nothing changes; a trim, a totals attachment or a foreign file each show only at the next version change", async () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const segment = publish(owner);
    const first = readArchiveCatalogView(fixture.home)!;
    expect(readArchiveCatalogView(fixture.home)).toBe(first);

    // A file nothing accounts for is not looked for until the catalog commits again; reads of objects verify their own identity regardless.
    const stray = "totals-11111111-1111-4111-8111-111111111111.json";
    writeFileSync(join(fixture.storeDir, stray), "operator");
    expect(readArchiveCatalogView(fixture.home)).toBe(first);
    expect(await withVerifiedArchiveObject(first.binding, segment, readText)).toBe(PREFIX_TEXT);
    expect(() => assertArchiveCatalogViewCurrent(first)).not.toThrow();

    owner.reserveTotals(segment);
    expect(() => assertArchiveCatalogViewCurrent(first)).toThrow(expect.objectContaining({ kind: "changed" }));
    expect(() => readArchiveCatalogView(fixture.home)).toThrow(expect.objectContaining({ kind: "unavailable", reason: "foreign-store" }));
    expect(inspectArchiveBinding(fixture.home)).toEqual({ state: "refused", reason: "foreign-store", detail: stray });

    unlinkSync(join(fixture.storeDir, stray));
    owner.recordTotalsObject(segment, { ino: "5000", birthNs: "7000" });
    const second = readArchiveCatalogView(fixture.home)!;
    expect(second).not.toBe(first);
    expect(second.totals).toEqual([{ segmentId: segment.segmentId, phase: "created", identity: { ino: "5000", birthNs: "7000" } }]);
    expect(() => assertArchiveCatalogViewCurrent(second)).not.toThrow();

    owner.attachTotals(segment, { segmentId: segment.segmentId, phase: "attached", identity: { ino: "5000", birthNs: "7000" }, bytes: 9, revision: "9:1:2" });
    expect(() => assertArchiveCatalogViewCurrent(second)).toThrow(expect.objectContaining({ kind: "changed" }));
    expect(readArchiveCatalogView(fixture.home)!.totals).toMatchObject([{ phase: "attached" }]);

    publish(owner);
    const third = readArchiveCatalogView(fixture.home)!;
    expect(third.live.epoch).toBe(2);
    expect(third.segments).toHaveLength(2);
  });
});

trimDescribe("a catalog another connection holds locked", () => {
  test("is a typed, retryable change for the cached read and for the currency check, and reads normally once released", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    publish(owner);
    const view = readArchiveCatalogView(fixture.home)!;
    const writer = new Database(fixture.catalogPath, { readwrite: true });
    try {
      writer.exec("BEGIN EXCLUSIVE");
      expect(() => assertArchiveCatalogViewCurrent(view)).toThrow(expect.objectContaining({ kind: "changed" }));
      expect(() => readArchiveCatalogView(fixture.home)).toThrow(expect.objectContaining({ kind: "changed" }));
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    const again = readArchiveCatalogView(fixture.home)!;
    expect(again.segments).toEqual(view.segments);
    expect(() => assertArchiveCatalogViewCurrent(again)).not.toThrow();
  });
});

trimDescribe("a committed record that does not decode", () => {
  test("is unavailable, and a read after the record is repaired succeeds on a fresh connection", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const segment = publish(owner);
    owner.reserveTotals(segment);
    expect(readArchiveCatalogView(fixture.home)!.totals).toHaveLength(1);

    const raw = new Database(fixture.catalogPath, { readwrite: true });
    try {
      raw.query("UPDATE totals SET phase = 'attached', ino = '1', birth_ns = '2', bytes = NULL, revision = NULL").run();
    } catch { raw.exec("PRAGMA ignore_check_constraints = ON"); raw.query("UPDATE totals SET phase = 'attached', ino = '1', birth_ns = '2', bytes = NULL, revision = NULL").run(); }
    expect(() => readArchiveCatalogView(fixture.home)).toThrow(expect.objectContaining({ kind: "unavailable" }));
    raw.exec("PRAGMA ignore_check_constraints = ON");
    raw.query("UPDATE totals SET phase = 'reserved', ino = NULL, birth_ns = NULL").run();
    raw.close();

    expect(readArchiveCatalogView(fixture.home)!.totals).toEqual([{ segmentId: segment.segmentId, phase: "reserved" }]);
  });
});

trimDescribe("the totals record of a published segment", () => {
  const attached = (segment: PublishedSegment, identity: { ino: string; birthNs: string }, bytes = 200): AttachedTotals =>
    ({ segmentId: segment.segmentId, phase: "attached", identity, bytes, revision: `${bytes}:1:2` });
  const kind = (call: () => unknown): unknown => {
    try { call(); } catch (error) { if (error instanceof ArchiveTrimError) return error.kind; throw error; }
    return "accepted";
  };

  test("moves reserved, created, attached, and a repeat of each step changes nothing", () => {
    const binding = fixture.bound();
    const owner = fixture.ownerCatalog(binding);
    const segment = publish(owner);
    const identity = { ino: "5000", birthNs: "7000" };

    expect(owner.reserveTotals(segment)).toEqual({ segmentId: segment.segmentId, phase: "reserved" });
    expect(owner.reserveTotals(segment).phase).toBe("reserved");
    owner.recordTotalsObject(segment, identity);
    owner.recordTotalsObject(segment, identity);
    expect(owner.totalsRecords()).toEqual([{ segmentId: segment.segmentId, phase: "created", identity }]);
    owner.attachTotals(segment, attached(segment, identity));
    owner.attachTotals(segment, attached(segment, identity));
    expect(owner.reserveTotals(segment)).toEqual(attached(segment, identity));
    expect(fixture.durable(binding, reader => reader.totalsRecords())).toEqual([attached(segment, identity)]);
    expect(kind(() => owner.attachTotals(segment, attached(segment, identity, 201)))).toBe("object-conflict");
  });

  test("refuses an object that is not the recorded one, a segment that is not the committed one, a pending trim and a read-only catalog", () => {
    const binding = fixture.bound();
    const owner = fixture.ownerCatalog(binding);
    const segment = publish(owner);
    const identity = { ino: "5000", birthNs: "7000" };

    expect(kind(() => owner.recordTotalsObject(segment, identity))).toBe("unknown-object");
    owner.reserveTotals(segment);
    expect(kind(() => owner.attachTotals(segment, attached(segment, identity)))).toBe("wrong-phase");
    expect(kind(() => owner.recordTotalsObject(segment, segment.identity))).toBe("object-conflict");
    expect(kind(() => owner.reserveTotals({ ...segment, sha256: "c".repeat(64) }))).toBe("object-conflict");
    expect(kind(() => owner.reserveTotals({ ...segment, revision: undefined }))).toBe("object-conflict");
    owner.recordTotalsObject(segment, identity);
    expect(kind(() => owner.recordTotalsObject(segment, { ino: "5001", birthNs: "7000" }))).toBe("object-conflict");
    expect(kind(() => owner.attachTotals(segment, attached(segment, { ino: "5001", birthNs: "7000" })))).toBe("object-conflict");

    owner.beginTrim({
      source: owner.liveState().identity!, capturedBytes: 100, capturedRevision: "r", cutOffset: 10, maxBytes: 80, leaseGeneration: currentSpendLedgerOwnerGeneration(), bootNonce: "t",
    });
    expect(kind(() => owner.attachTotals(segment, attached(segment, identity)))).toBe("operation-unresolved");
    expect(kind(() => fixture.durable(binding, reader => reader.reserveTotals(segment)))).toBe("read-only");
    expect(owner.totalsRecords()).toEqual([{ segmentId: segment.segmentId, phase: "created", identity }]);
  });

  test("a reset forgets only the recorded identity, so the name can be reserved again", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const segment = publish(owner);
    const identity = { ino: "5000", birthNs: "7000" };
    owner.reserveTotals(segment);
    owner.recordTotalsObject(segment, identity);

    expect(kind(() => owner.resetTotalsObject(segment, { ino: "5001", birthNs: "7000" }))).toBe("object-conflict");
    owner.resetTotalsObject(segment, identity);
    expect(owner.totalsRecords()).toEqual([{ segmentId: segment.segmentId, phase: "reserved" }]);
    expect(kind(() => owner.attachTotals(segment, attached(segment, identity)))).toBe("wrong-phase");
  });
});

trimDescribe("the verified open of a catalog object", () => {
  test("hands the callback the segment's own descriptor", async () => {
    const binding = fixture.bound();
    const segment = publish(fixture.ownerCatalog(binding));
    expect(await withVerifiedArchiveObject(binding, segment, readText)).toBe(PREFIX_TEXT);
  });

  test.each([
    ["grew", (path: string) => appendFileSync(path, "y")],
    ["was touched without changing a byte", (path: string) => utimesSync(path, new Date(1_000), new Date(1_000))],
    ["gained a second link", (path: string) => linkSync(path, `${path}.alias`)],
    ["was replaced by a copy of the same bytes", (path: string) => { writeFileSync(`${path}.copy`, PREFIX_TEXT, { mode: 0o600 }); renameSync(`${path}.copy`, path); }],
    ["went away", (path: string) => unlinkSync(path)],
  ] as const)("returns nothing when the object %s before the open", async (_name, damage) => {
    const binding = fixture.bound();
    const segment = publish(fixture.ownerCatalog(binding));
    damage(prefixPath(segment));
    let called = false;
    expect(await withVerifiedArchiveObject(binding, segment, async fd => { called = true; return readText(fd); })).toBeUndefined();
    expect(called).toBe(false);
  });

  test("returns nothing when the object is touched while it is being read", async () => {
    const binding = fixture.bound();
    const segment = publish(fixture.ownerCatalog(binding));
    expect(await withVerifiedArchiveObject(binding, segment, async fd => {
      utimesSync(prefixPath(segment), new Date(2_000), new Date(2_000));
      return readText(fd);
    })).toBeUndefined();
  });

  test("a segment whose receipt kept no revision is never opened, whatever the file holds", async () => {
    const binding = fixture.bound();
    const segment = publish(fixture.ownerCatalog(binding), { revision: false });
    expect(await withVerifiedArchiveObject(binding, segment, readText)).toBeUndefined();
  });
});
