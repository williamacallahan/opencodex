import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { writeArchiveTotals, writeSegment } from "../helpers/usage-archive-rows";
import { archiveSegmentFileName, catalogTotalsFileName, identityOf, syncDirectory } from "../../src/usage/archive-binding";
import type { ArchiveCatalog, BoundArchiveBinding } from "../../src/usage/archive-catalog";
import { reachesCatalogSegments } from "../../src/usage/archive-catalog-entries";
import { closeArchiveCatalogViews, readArchiveCatalogView } from "../../src/usage/archive-catalog-read";
import { accountedObjectNames } from "../../src/usage/archive-catalog-schema";
import { ArchiveTrimError, type PublishedSegment } from "../../src/usage/archive-catalog-trim";
import { deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { settleLedgerTrim } from "../../src/usage/ledger-retention";
import { RowTimeBounds, revisionOf } from "../../src/usage/ledger-retention-files";
import { publishSegment } from "../helpers/published-segment";
import { TrimHome, row, trimDescribe } from "../helpers/trim-home";
import { FIRST_AT, HOUR, archiveGet, attachTotals, catalogRows, rowsGet } from "../helpers/usage-catalog-http";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(async () => {
  setSystemTime();
  closeArchiveCatalogViews();
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 30);
/** The last of `catalogRows(0, 40)`: rows are seven minutes apart from `FIRST_AT`. */
const LAST_CATALOG_ROW_AT = FIRST_AT + 39 * 7 * 60_000;

/** What a retirement refusal is called; "none" when the call succeeded. */
function refusedAs(call: () => void): string {
  try {
    call();
    return "none";
  } catch (error) {
    if (error instanceof ArchiveTrimError) return error.kind;
    throw error;
  }
}

const rowAt = (timestamp: number): string => row(`row-${timestamp}`, 1, timestamp);
/** The raw row bounds the trim engine itself would record for this content. */
function scannedRows(content: string): PublishedSegment["rows"] {
  const bounds = new RowTimeBounds();
  bounds.push(Buffer.from(content));
  return bounds.result();
}

/** Publish a prefix of rows stamped `times`, sealed while the clock reads `sealedAt`. */
function publishSealedAt(owner: ArchiveCatalog, sealedAt: number, ...times: number[]): PublishedSegment {
  setSystemTime(new Date(sealedAt));
  const content = times.length === 0 ? "not a row\n" : times.map(rowAt).join("");
  return publishSegment(fixture, owner, { content, rows: scannedRows(content) });
}

/** What the caller does before `completeArchiveDeletion`: both objects gone and the store directory synced. */
function removeObjects(segmentId: string): void {
  for (const name of [archiveSegmentFileName(segmentId), catalogTotalsFileName(segmentId)]) {
    const path = join(fixture.storeDir, name);
    if (existsSync(path)) unlinkSync(path);
  }
  syncDirectory(fixture.storeDir);
}

const candidateOf = (owner: ArchiveCatalog, segment: PublishedSegment) => owner.archiveExpiryCandidate(segment.segmentId)!;

/** Open an `owner`-mode catalog connection with `PRAGMA synchronous = OFF` in place of EXTRA, restoring `Database.prototype.exec` immediately after open. */
function ownerCatalogWithoutDurableSyncs(binding: BoundArchiveBinding): ArchiveCatalog {
  const realExec = Database.prototype.exec;
  const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args: Parameters<Database["exec"]>) {
    return realExec.apply(this, args[0] === "PRAGMA synchronous = EXTRA" ? ["PRAGMA synchronous = OFF"] as unknown as typeof args : args);
  } as never);
  try {
    return fixture.ownerCatalog(binding);
  } finally {
    exec.mockRestore();
  }
}

trimDescribe("when a prefix may expire", () => {
  // Five publications and four retirements are about forty catalog commits, each several fsyncs under journal DELETE with
  // synchronous EXTRA: on any platform the case would spend its budget on storage latency. The real catalog operations run
  // unchanged except for that one pragma at open; the next describe asserts that production still issues EXTRA on a real disk.
  test("the youngest raw row and the seal time both protect the prefix", () => {
    const owner = ownerCatalogWithoutDurableSyncs(fixture.bound());
    // Every row is far older than the seal: the seal time starts the 31 days.
    const sealed = publishSealedAt(owner, T0, T0 - 200 * DAY, T0 - 100 * DAY);
    // The newest row sits in the middle of the prefix and after the seal: it, not the first or last row, starts the 31 days.
    const middle = publishSealedAt(owner, T0 + DAY, T0 - 90 * DAY, T0 + 10 * DAY, T0 - 80 * DAY);
    // The newest row is stamped at the instant of the seal.
    const atSeal = publishSealedAt(owner, T0 + 2 * DAY, T0 + 2 * DAY);
    const future = publishSealedAt(owner, T0 + 3 * DAY, T0 + 60 * DAY);
    const unknown = publishSealedAt(owner, T0 + 4 * DAY);
    setSystemTime();

    const keys = [[sealed, T0 + 31 * DAY], [atSeal, T0 + 33 * DAY], [middle, T0 + 41 * DAY], [future, T0 + 91 * DAY]] as const;
    for (const [segment, key] of keys) {
      expect(owner.nextArchiveExpiry()).toEqual({ segmentId: segment.segmentId, expiresAfterMs: key });
      const candidate = candidateOf(owner, segment);
      expect(candidate.raw.segmentId).toBe(segment.segmentId);
      // The key itself and every instant before it protect the prefix; the first instant after it does not.
      expect(refusedAs(() => owner.retireExpiredSegment(candidate, 0))).toBe("not-expired");
      expect(refusedAs(() => owner.retireExpiredSegment(candidate, key - 1))).toBe("not-expired");
      expect(refusedAs(() => owner.retireExpiredSegment(candidate, key))).toBe("not-expired");
      expect(owner.publishedSegments().map(published => published.segmentId)).toContain(segment.segmentId);
      owner.retireExpiredSegment(candidate, key + 1);
      expect(owner.pendingArchiveDeletion()?.raw.segmentId).toBe(segment.segmentId);
      removeObjects(segment.segmentId);
      owner.completeArchiveDeletion(segment.segmentId);
    }

    // A prefix whose row times are unknown has no key: it is never listed, never a candidate and never retired.
    expect(owner.nextArchiveExpiry()).toBeUndefined();
    expect(owner.archiveExpiryCandidate(unknown.segmentId)).toBeUndefined();
    const forged = { raw: { ...unknown, revision: unknown.revision! }, totals: null };
    expect(refusedAs(() => owner.retireExpiredSegment(forged, T0 + 1000 * DAY))).toBe("not-expired");
    expect(owner.publishedSegments().map(published => published.segmentId)).toEqual([unknown.segmentId]);
  });

  test("control: the synchronous-OFF override applies only during catalog open and restores on throw", () => {
    const execBefore = Database.prototype.exec;
    const binding = fixture.bound();
    ownerCatalogWithoutDurableSyncs(binding);
    expect(Database.prototype.exec).toBe(execBefore);

    const db = new Database(":memory:");
    try {
      db.exec("PRAGMA synchronous = EXTRA");
      expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 3 });
    } finally {
      db.close();
    }

    fixture.closeCatalogs();
    unlinkSync(fixture.catalogPath);
    expect(() => ownerCatalogWithoutDurableSyncs(binding)).toThrow();
    expect(Database.prototype.exec).toBe(execBefore);
  });
});

trimDescribe("the catalog's durable commit on the real disk", () => {
  test("the owner connection commits with synchronous EXTRA and a publication leaves no journal, WAL or shared-memory sidecar", () => {
    expect(fixture.home.startsWith("/dev/shm")).toBe(false);
    const statements: string[] = [];
    const realExec = Database.prototype.exec;
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args: Parameters<Database["exec"]>) {
      statements.push(String(args[0]));
      return realExec.apply(this, args);
    } as never);
    try {
      const owner = fixture.ownerCatalog(fixture.bound());
      publishSealedAt(owner, T0, T0 - 5 * DAY);
    } finally { exec.mockRestore(); }
    // In rollback-journal mode only EXTRA syncs the directory after the journal is deleted, so a committed phase cannot return after power loss.
    expect(statements).toContain("PRAGMA synchronous = EXTRA");
    expect(readdirSync(fixture.storeDir).filter(name => /^catalog\.sqlite-(journal|wal|shm)$/.test(name))).toEqual([]);
  });
});

trimDescribe("retiring a segment", () => {
  test("retirement removes membership, keeps the receipt, and keeps a legacy copy withheld", async () => {
    const binding = fixture.bound();
    const owner = fixture.ownerCatalog(binding);
    const content = catalogRows(0, 40);
    const raw = publishSegment(fixture, owner, { content, rows: scannedRows(content) });
    await attachTotals(fixture, raw.segmentId);
    const copy = writeSegment(fixture.archiveDir, "999", content);
    await writeArchiveTotals(copy);
    const copyBytes = readFileSync(copy);
    const beforeRows = await rowsGet(FIRST_AT, FIRST_AT + 5 * HOUR);
    expect(beforeRows.body.entries.length).toBeGreaterThan(0);

    const candidate = candidateOf(owner, raw);
    const live = owner.liveState();
    const key = owner.nextArchiveExpiry()!.expiresAfterMs;
    owner.retireExpiredSegment(candidate, key + 1);

    expect(readArchiveCatalogView(fixture.home)).toMatchObject({ segments: [], totals: [], retired: { fromMs: FIRST_AT, throughMs: LAST_CATALOG_ROW_AT } });
    expect(owner.publishedSegments()).toEqual([]);
    // A late repeat of the publication is answered from the immutable receipt, with the live epoch unchanged.
    const repeat = owner.finishTrim(raw.opId, live.identity!);
    expect(repeat.segment).toEqual(raw);
    expect(repeat.epoch).toBe(raw.epoch);
    expect(owner.liveState()).toEqual(live);
    // The slot holds exactly what was removed from membership, and the store still accounts both objects.
    expect(owner.pendingArchiveDeletion()).toEqual(candidate);
    expect(candidate.totals?.phase).toBe("attached");
    const accounted = accountedObjectNames(fixture.catalogPath);
    expect(accounted.has(archiveSegmentFileName(raw.segmentId))).toBe(true);
    expect(accounted.has(catalogTotalsFileName(raw.segmentId))).toBe(true);
    // Nothing is unlinked in this step.
    expect(existsSync(join(fixture.storeDir, archiveSegmentFileName(raw.segmentId)))).toBe(true);
    expect(existsSync(join(fixture.storeDir, catalogTotalsFileName(raw.segmentId)))).toBe(true);

    // The legacy copy of the retired span is still not counted, and its bytes are untouched.
    const totals = await archiveGet();
    expect(totals.body).toMatchObject({ complete: false, summary: null, coverage: { pending: false, failed: [], ambiguousSegments: [basename(copy)] } });
    const rows = await rowsGet(FIRST_AT, FIRST_AT + 5 * HOUR);
    expect(rows.body).toMatchObject({ entries: [], incomplete: true, coverage: { ambiguousSegments: [basename(copy)] } });
    expect(readFileSync(copy).equals(copyBytes)).toBe(true);

    // Once the caller has removed both objects and synced, completing the slot leaves a store every read accepts.
    removeObjects(raw.segmentId);
    owner.completeArchiveDeletion(raw.segmentId);
    expect(owner.pendingArchiveDeletion()).toBeUndefined();
    expect(readArchiveCatalogView(fixture.home)).toMatchObject({ segments: [], retired: { fromMs: FIRST_AT, throughMs: LAST_CATALOG_ROW_AT } });
    const left = accountedObjectNames(fixture.catalogPath);
    expect(left.has(archiveSegmentFileName(raw.segmentId))).toBe(false);
    expect(left.has(catalogTotalsFileName(raw.segmentId))).toBe(false);
  });

  test("the archive route stops counting a retired segment", async () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const content = catalogRows(0, 40);
    const raw = publishSegment(fixture, owner, { content, rows: scannedRows(content) });
    await attachTotals(fixture, raw.segmentId);
    expect((await archiveGet()).body).toMatchObject({ complete: true, summary: { requests: 40 } });
    owner.retireExpiredSegment(candidateOf(owner, raw), owner.nextArchiveExpiry()!.expiresAfterMs + 1);
    expect((await archiveGet()).body).toMatchObject({ complete: true, summary: { requests: 0 } });
  });

  test("completing clears only the matching slot", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const raw = publishSealedAt(owner, T0, T0 - DAY);
    setSystemTime();
    const candidate = candidateOf(owner, raw);
    owner.retireExpiredSegment(candidate, T0 + 31 * DAY + 1);
    expect(owner.retiredSpan()).toEqual({ fromMs: T0 - DAY, throughMs: T0 - DAY });

    owner.completeArchiveDeletion("11111111-2222-4333-8444-555555555555");
    expect(owner.pendingArchiveDeletion()).toEqual(candidate);
    expect(refusedAs(() => owner.completeArchiveDeletion("../segment"))).toBe("invalid-input");
    removeObjects(raw.segmentId);
    owner.completeArchiveDeletion(raw.segmentId);
    expect(owner.pendingArchiveDeletion()).toBeUndefined();
    owner.completeArchiveDeletion(raw.segmentId);
    // Clearing the slot restores neither the segment nor the retired span.
    expect(owner.publishedSegments()).toEqual([]);
    expect(owner.retiredSpan()).toEqual({ fromMs: T0 - DAY, throughMs: T0 - DAY });
  });

  test("a second candidate is not retired while a slot is pending", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const first = publishSealedAt(owner, T0, T0 - 5 * DAY);
    const second = publishSealedAt(owner, T0 + DAY, T0 - 2 * DAY);
    setSystemTime();
    const late = T0 + 40 * DAY;
    owner.retireExpiredSegment(candidateOf(owner, first), late);

    expect(refusedAs(() => owner.retireExpiredSegment(candidateOf(owner, second), late))).toBe("deletion-pending");
    expect(owner.publishedSegments().map(published => published.segmentId)).toEqual([second.segmentId]);
    expect(owner.pendingArchiveDeletion()?.raw.segmentId).toBe(first.segmentId);

    removeObjects(first.segmentId);
    owner.completeArchiveDeletion(first.segmentId);
    owner.retireExpiredSegment(candidateOf(owner, second), late);
    expect(owner.pendingArchiveDeletion()?.raw.segmentId).toBe(second.segmentId);
    // The retired span only widens: the earlier first row and the later last row both stay.
    expect(owner.retiredSpan()).toEqual({ fromMs: T0 - 5 * DAY, throughMs: T0 - 2 * DAY });
  });

  test("a segment whose totals are reserved or created is not a candidate", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const raw = publishSealedAt(owner, T0, T0 - DAY);
    setSystemTime();
    const late = T0 + 40 * DAY;
    const plain = candidateOf(owner, raw);

    owner.reserveTotals(raw);
    expect(owner.archiveExpiryCandidate(raw.segmentId)).toBeUndefined();
    expect(refusedAs(() => owner.retireExpiredSegment(plain, late))).toBe("not-expired");

    const path = join(fixture.storeDir, catalogTotalsFileName(raw.segmentId));
    writeFileSync(path, "{}", { mode: 0o600, flag: "wx" });
    const stat = statSync(path, { bigint: true });
    owner.recordTotalsObject(raw, identityOf(stat));
    expect(owner.archiveExpiryCandidate(raw.segmentId)).toBeUndefined();
    expect(refusedAs(() => owner.retireExpiredSegment(plain, late))).toBe("not-expired");

    owner.attachTotals(raw, { segmentId: raw.segmentId, phase: "attached", identity: identityOf(stat), bytes: Number(stat.size), revision: revisionOf(stat) });
    const attached = candidateOf(owner, raw);
    expect(attached.totals?.phase).toBe("attached");
    // A candidate read before the totals were attached no longer matches what the catalog holds.
    expect(refusedAs(() => owner.retireExpiredSegment(plain, late))).toBe("object-conflict");
    expect(owner.publishedSegments().map(published => published.segmentId)).toEqual([raw.segmentId]);
    owner.retireExpiredSegment(attached, late);
    expect(owner.pendingArchiveDeletion()).toEqual(attached);
  });
});

trimDescribe("what blocks or withholds a retirement", () => {
  test("a retirement is refused while any trim is pending", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const first = publishSealedAt(owner, T0, T0 - DAY);
    const late = T0 + 40 * DAY;
    const candidate = candidateOf(owner, first);
    const phases: string[] = [];
    const second = publishSegment(fixture, owner, {
      content: rowAt(T0 - 2 * DAY), rows: scannedRows(rowAt(T0 - 2 * DAY)),
      onPhase: phase => {
        phases.push(phase);
        expect(refusedAs(() => owner.retireExpiredSegment(candidate, late))).toBe("operation-unresolved");
        expect(owner.publishedSegments().map(published => published.segmentId)).toEqual([first.segmentId]);
        expect(owner.pendingArchiveDeletion()).toBeUndefined();
      },
    });
    expect(phases).toEqual(["PREPARING", "PREFIX_SEALED", "CUTOVER_READY"]);
    // The second trim is published, nothing is pending, and the first segment retires.
    owner.retireExpiredSegment(candidate, late);
    expect(owner.pendingArchiveDeletion()?.raw.segmentId).toBe(first.segmentId);
    expect(owner.publishedSegments().map(published => published.segmentId)).toEqual([second.segmentId]);
  });

  test("row bounds that cannot be proved leave no key and no candidate", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const publishRows = (rows: PublishedSegment["rows"]): PublishedSegment => publishSegment(fixture, owner, { content: rowAt(T0), rows });
    setSystemTime(new Date(T0));
    const negative = publishRows({ known: true, firstMs: -1, lastMs: T0 - DAY });
    const inverted = publishRows({ known: true, firstMs: T0, lastMs: T0 - DAY });
    const beyondDate = publishRows({ known: true, firstMs: T0, lastMs: 8.64e15 + 1 });
    setSystemTime();
    expect(owner.nextArchiveExpiry()).toBeUndefined();
    for (const segment of [negative, inverted, beyondDate]) expect(owner.archiveExpiryCandidate(segment.segmentId)).toBeUndefined();
    expect(owner.publishedSegments()).toHaveLength(3);
  });

  test("the next expiry skips a segment that cannot be retired, so it never holds back a later one", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const unsettled = publishSealedAt(owner, T0, T0 - DAY);
    setSystemTime(new Date(T0 + DAY));
    const noRevision = publishSegment(fixture, owner, { content: rowAt(T0 - DAY), rows: scannedRows(rowAt(T0 - DAY)), revision: false });
    const eligible = publishSealedAt(owner, T0 + 2 * DAY, T0 - DAY);
    setSystemTime();
    expect(owner.nextArchiveExpiry()?.segmentId).toBe(unsettled.segmentId);
    owner.reserveTotals(unsettled);
    expect(owner.archiveExpiryCandidate(noRevision.segmentId)).toBeUndefined();
    expect(owner.nextArchiveExpiry()).toEqual({ segmentId: eligible.segmentId, expiresAfterMs: T0 + 33 * DAY });
  });
});

trimDescribe("legacy files beside a retired span", () => {
  /** Retire a segment holding `catalogRows(0, 40)` and remove its objects, leaving only the retired span. */
  async function retireCatalogRows(): Promise<void> {
    const owner = fixture.ownerCatalog(fixture.bound());
    const content = catalogRows(0, 40);
    const raw = publishSegment(fixture, owner, { content, rows: scannedRows(content) });
    await attachTotals(fixture, raw.segmentId);
    owner.retireExpiredSegment(candidateOf(owner, raw), owner.nextArchiveExpiry()!.expiresAfterMs + 1);
    removeObjects(raw.segmentId);
    owner.completeArchiveDeletion(raw.segmentId);
  }

  // The listing's own rule is what the route applies to every legacy file. The route's answer cannot isolate it here: while the
  // live ledger's earliest time is unverified, every legacy file in the window is withheld whatever its span.
  test("a legacy span wholly before the retired span is not withheld, an overlapping one is, and one with no span is", async () => {
    await retireCatalogRows();
    const catalog = readArchiveCatalogView(fixture.home)!;
    expect(catalog.segments).toEqual([]);
    const withheld = (span: Parameters<typeof reachesCatalogSegments>[0]): boolean => reachesCatalogSegments(span, { catalog });
    expect(withheld({ firstRowAt: FIRST_AT - 5 * DAY, lastRowAt: FIRST_AT - 4 * DAY })).toBe(false);
    expect(withheld({ firstRowAt: LAST_CATALOG_ROW_AT + 1, lastRowAt: LAST_CATALOG_ROW_AT + DAY })).toBe(false);
    expect(withheld({ firstRowAt: FIRST_AT - DAY, lastRowAt: FIRST_AT })).toBe(true);
    expect(withheld({ firstRowAt: FIRST_AT + HOUR, lastRowAt: FIRST_AT + 2 * HOUR })).toBe(true);
    expect(withheld({ firstRowAt: LAST_CATALOG_ROW_AT, lastRowAt: LAST_CATALOG_ROW_AT + DAY })).toBe(true);
    expect(withheld(null)).toBe(true);
    expect(withheld({ firstRowAt: null, lastRowAt: null })).toBe(true);
    // Before any retirement the same view withholds nothing.
    expect(reachesCatalogSegments({ firstRowAt: 0, lastRowAt: 1 }, { catalog: { ...catalog, retired: null } })).toBe(false);
  });
});
