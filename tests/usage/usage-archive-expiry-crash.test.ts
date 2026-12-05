import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { closeSync, existsSync, linkSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryFileFlock } from "../../src/lib/file-flock";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { ArchiveRefusalError, archiveSegmentFileName, catalogTotalsFileName, identityOf } from "../../src/usage/archive-binding";
import { assertSegmentEntriesAccounted } from "../../src/usage/archive-catalog";
import { closeArchiveCatalogViews, readArchiveCatalogView } from "../../src/usage/archive-catalog-read";
import type { PublishedSegment } from "../../src/usage/archive-catalog-trim";
import { runArchiveExpiry, runCatalogTotals, settleLedgerTrim } from "../../src/usage/ledger-retention";
import type { ArchiveExpiryOutcome } from "../../src/usage/ledger-retention-expiry";
import type { ExpiryClock } from "../../src/usage/ledger-retention-run";
import { revisionOf } from "../../src/usage/ledger-retention-files";
import { publishSegment } from "../helpers/published-segment";
import { ARCHIVE_MOUNT, HOME_MOUNT, TrimHome, row, testWorker, trimDescribe } from "../helpers/trim-home";

const REPO = join(import.meta.dir, "..", "..");
const fixture = new TrimHome();
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 30);
/** Every segment is sealed at T0, so the old one is due 31 days on and the future-dated one 91 days on; every pass reads this cutoff. */
const NOW = T0 + 40 * DAY;

beforeEach(() => fixture.setup());
afterEach(async () => {
  setSystemTime();
  closeArchiveCatalogViews();
  await settleLedgerTrim();
  fixture.teardown();
});

const PRELUDE = `
const repo = process.env.REPO;
const c = JSON.parse(process.env.CASE);
const binding = await import(repo + "/src/usage/archive-binding.ts");
binding.setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === c.archiveDir ? c.archiveMount : c.homeMount) });
`;

/** One pass in a child that takes the lease itself and kills itself right after the named durable step. */
const EXPIRE_CHILD = `${PRELUDE}
const owner = await import(repo + "/src/lib/spend-ledger-owner.ts");
owner.acquireSpendLedgerOwner(c.home);
const catalogs = await import(repo + "/src/usage/archive-catalog.ts");
const lease = await import(repo + "/src/usage/archive-lease.ts");
const expiry = await import(repo + "/src/usage/ledger-retention-expiry.ts");
const bound = catalogs.inspectArchiveBinding(c.home);
const catalog = catalogs.openArchiveCatalog(bound, "owner");
const outcome = expiry.expireArchive({
  binding: bound, catalog, lease: lease.servingThreadLease(c.home), nowMs: c.nowMs,
  checkpoint: step => { if (step === c.crashAt) process.kill(process.pid, "SIGKILL"); },
});
process.stdout.write(JSON.stringify(outcome));
process.exit(0);
`;

/** A verified reader that holds one object until the release file appears. */
const READER_CHILD = `${PRELUDE}
const catalogs = await import(repo + "/src/usage/archive-catalog.ts");
const read = await import(repo + "/src/usage/archive-catalog-read.ts");
const fs = await import("node:fs");
const bound = catalogs.inspectArchiveBinding(c.home);
const catalog = catalogs.openArchiveCatalog(bound, "read-only");
const object = c.object === "raw" ? catalog.publishedSegments().find(s => s.segmentId === c.segmentId) : catalog.totalsRecords().find(r => r.segmentId === c.segmentId);
await read.withVerifiedArchiveObject(bound, object, async () => {
  fs.writeFileSync(c.readyFile, "held");
  while (!fs.existsSync(c.releaseFile)) await Bun.sleep(10);
});
process.exit(0);
`;

const childCase = (extra: Record<string, unknown>) => JSON.stringify({
  home: fixture.home, archiveDir: fixture.archiveDir, homeMount: HOME_MOUNT, archiveMount: ARCHIVE_MOUNT, nowMs: NOW, ...extra,
});

function expireInChild(crashAt: string): { signalCode: string | null; stdout: string } {
  // The child takes the spend lease itself, so this process lets go of it for the child's lifetime.
  fixture.closeCatalogs();
  fixture.lease?.release();
  const child = Bun.spawnSync([process.execPath, "-e", EXPIRE_CHILD], { env: { ...process.env, OPENCODEX_HOME: fixture.home, REPO, CASE: childCase({ crashAt }) } });
  fixture.lease = acquireSpendLedgerOwner(fixture.home);
  return { signalCode: child.signalCode, stdout: child.stdout.toString() };
}

/** A clock a test moves by hand; its anchor, once a pass is admitted, lives on it. */
function testClock(wall = NOW): ExpiryClock & { wall: number; mono: number } {
  const clock: ExpiryClock & { wall: number; mono: number } = { wall, mono: 0, wallMs: () => clock.wall, monotonicMs: () => clock.mono };
  return clock;
}
const pass = (clock: ExpiryClock = testClock(), home = fixture.home): Promise<ArchiveExpiryOutcome> => runArchiveExpiry({ home }, { spawn: testWorker, clock });

interface Staged { old: PublishedSegment; later: PublishedSegment; oldRaw: string; oldTotals: string; laterRaw: string; secondRaw?: string }

/** Two published segments, real files for both: the first due at T0 + 31 days with attached totals, the second not due until T0 + 91 days. */
function stage(options: { totals?: boolean; dueSecond?: boolean } = {}): Staged {
  const binding = fixture.bound();
  const owner = fixture.ownerCatalog(binding);
  setSystemTime(new Date(T0));
  const old = publishSegment(fixture, owner, { content: row("old", 1, T0 - DAY), rows: { known: true, firstMs: T0 - DAY, lastMs: T0 - DAY } });
  const second = options.dueSecond ? (setSystemTime(new Date(T0 + DAY)), publishSegment(fixture, owner, { content: row("second", 1, T0 - DAY), rows: { known: true, firstMs: T0 - DAY, lastMs: T0 - DAY } })) : undefined;
  setSystemTime(new Date(T0));
  const later = publishSegment(fixture, owner, { content: row("later", 1, T0 + 60 * DAY), rows: { known: true, firstMs: T0 + 60 * DAY, lastMs: T0 + 60 * DAY } });
  setSystemTime();
  const oldTotals = join(fixture.storeDir, catalogTotalsFileName(old.segmentId));
  if (options.totals !== false) {
    owner.reserveTotals(old);
    writeFileSync(oldTotals, "{}", { mode: 0o600, flag: "wx" });
    const stat = statSync(oldTotals, { bigint: true });
    owner.recordTotalsObject(old, identityOf(stat));
    owner.attachTotals(old, { segmentId: old.segmentId, phase: "attached", identity: identityOf(stat), bytes: Number(stat.size), revision: revisionOf(stat) });
  }
  fixture.closeCatalogs();
  return {
    old, later, oldTotals, ...(second ? { secondRaw: join(fixture.storeDir, archiveSegmentFileName(second.segmentId)) } : {}), oldRaw: join(fixture.storeDir, archiveSegmentFileName(old.segmentId)), laterRaw: join(fixture.storeDir, archiveSegmentFileName(later.segmentId)),
  };
}

/** Files that are not the hub's: in the home and in the legacy archive directory, a link among them. */
function operatorFiles(): Array<{ path: string; bytes: string }> {
  const files = [{ path: join(fixture.home, "operator-notes.txt"), bytes: "keep me" }, { path: join(fixture.archiveDir, "operator.jsonl"), bytes: "{}\n" }];
  for (const file of files) writeFileSync(file.path, file.bytes);
  symlinkSync(files[0]!.path, join(fixture.archiveDir, "operator-link"));
  return files;
}

const state = (_staged: Staged) => fixture.durable(fixture.bound(), catalog => ({
  members: catalog.publishedSegments().map(segment => segment.segmentId),
  pending: catalog.pendingArchiveDeletion()?.raw.segmentId,
  publishedOps: catalog.lastTrim()?.phase,
}));

trimDescribe("a fresh process completes only the recorded deletion at every boundary", () => {
  test.each([
    ["the intent is committed", "retired", 1],
    ["the totals object is unlinked", "totals-unlinked", 1],
    ["the raw object is unlinked", "raw-unlinked", 1],
    ["the directory is synced", "directory-synced", 1],
    ["the slot is cleared", "slot-cleared", 0],
  ] as const)("killed after %s", async (_name, crashAt, resumed) => {
    const staged = stage();
    const operator = operatorFiles();
    const laterBytes = readFileSync(staged.laterRaw);
    expect(expireInChild(crashAt).signalCode).toBe("SIGKILL");

    const outcome = await pass();
    expect(outcome).toEqual({ kind: "settled", removed: resumed, nextExpiryAtMs: T0 + 91 * DAY });
    expect(existsSync(staged.oldRaw)).toBe(false);
    expect(existsSync(staged.oldTotals)).toBe(false);
    expect(state(staged)).toMatchObject({ members: [staged.later.segmentId], pending: undefined, publishedOps: "PUBLISHED" });
    // Nothing else was touched: the segment that is not due, the operator's files and the link.
    expect(readFileSync(staged.laterRaw).equals(laterBytes)).toBe(true);
    for (const file of operator) expect(readFileSync(file.path, "utf8")).toBe(file.bytes);
    expect(existsSync(join(fixture.archiveDir, "operator-link"))).toBe(true);
    // A repeat finds nothing to do.
    expect(await pass()).toEqual({ kind: "settled", removed: 0, nextExpiryAtMs: T0 + 91 * DAY });
  });

  test.each(["substituted", "hard-linked"] as const)("a %s object at an authorized name is left intact and the slot stays", async kind => {
    const staged = stage();
    expect(expireInChild("retired").signalCode).toBe("SIGKILL");
    if (kind === "substituted") {
      const swap = join(fixture.home, "swap.tmp");
      writeFileSync(swap, Buffer.alloc(statSync(staged.oldRaw).size, 0x20));
      renameSync(swap, staged.oldRaw);
    } else {
      linkSync(staged.oldRaw, join(fixture.home, "operator-link"));
    }
    const before = readFileSync(staged.oldRaw);
    // A second link is refused by the store inventory before any object is opened; a substituted file by the exclusive open.
    expect(await pass()).toEqual({ kind: "deferred", removed: 0, reason: kind === "substituted" ? "object-unverified" : "catalog-refused" });
    expect(readFileSync(staged.oldRaw).equals(before)).toBe(true);
    // The totals object is not unlinked either: both objects are verified under lock before the first unlink.
    expect(existsSync(staged.oldTotals)).toBe(true);
    // The store inventory refuses a hard-linked object, so the catalog cannot even be inspected until the operator removes the link.
    if (kind === "substituted") expect(state(staged)).toMatchObject({ pending: staged.old.segmentId, members: [staged.later.segmentId] });
  });

  test("an object that fails verification before retirement keeps its membership", async () => {
    const staged = stage();
    const swap = join(fixture.home, "swap.tmp");
    writeFileSync(swap, Buffer.alloc(statSync(staged.oldRaw).size, 0x20));
    renameSync(swap, staged.oldRaw);
    expect(await pass()).toEqual({ kind: "deferred", removed: 0, reason: "object-unverified" });
    expect(state(staged)).toMatchObject({ pending: undefined, members: [staged.old.segmentId, staged.later.segmentId] });
    expect(existsSync(staged.oldTotals)).toBe(true);
  });

  test("a totals file no record explains is left intact and nothing is retired", async () => {
    const staged = stage({ totals: false });
    writeFileSync(staged.oldTotals, "operator's own file");
    expect(await pass()).toEqual({ kind: "deferred", removed: 0, reason: "catalog-refused" });
    expect(readFileSync(staged.oldTotals, "utf8")).toBe("operator's own file");
    expect(existsSync(staged.oldRaw)).toBe(true);
  });
});

trimDescribe("readers and builds keep their objects", () => {
  test.each(["raw", "totals"] as const)("a verified reader of the %s object in another process keeps it until it closes", async object => {
    const staged = stage();
    const readyFile = join(fixture.home, "reader-ready");
    const releaseFile = join(fixture.home, "reader-release");
    const reader = Bun.spawn([process.execPath, "-e", READER_CHILD], {
      env: { ...process.env, OPENCODEX_HOME: fixture.home, REPO, CASE: childCase({ object, segmentId: staged.old.segmentId, readyFile, releaseFile }) },
      stdout: "ignore", stderr: "inherit",
    });
    try {
      for (let waited = 0; !existsSync(readyFile); waited += 10) {
        if (waited > 15_000) throw new Error("the reader never took its object");
        await Bun.sleep(10);
      }
      expect(await pass()).toEqual({ kind: "deferred", removed: 0, reason: "reader-held" });
      expect(existsSync(staged.oldRaw) && existsSync(staged.oldTotals)).toBe(true);
      expect(state(staged)).toMatchObject({ pending: undefined, members: [staged.old.segmentId, staged.later.segmentId] });
    } finally {
      writeFileSync(releaseFile, "go");
      await reader.exited;
    }
    expect(await pass()).toEqual({ kind: "settled", removed: 1, nextExpiryAtMs: T0 + 91 * DAY });
    expect(existsSync(staged.oldRaw) || existsSync(staged.oldTotals)).toBe(false);
  });

  test("a running totals build keeps the worker slot, and the next pass removes what the build attached", async () => {
    const staged = stage({ totals: false });
    const build = runCatalogTotals({ home: fixture.home, segmentId: staged.old.segmentId }, { spawn: testWorker });
    const during = await pass();
    expect(during).toEqual({ kind: "deferred", removed: 0, reason: "busy" });
    expect(await build).toEqual({ kind: "attached" });
    expect(existsSync(staged.oldRaw)).toBe(true);
    expect(await pass()).toMatchObject({ kind: "settled", removed: 1 });
    expect(existsSync(staged.oldRaw) || existsSync(staged.oldTotals)).toBe(false);
  });
});

trimDescribe("the cutoff", () => {
  test("an invalid wall reading is refused, and a call refused before the pass is admitted leaves no anchor", async () => {
    const staged = stage();
    expect(await pass(testClock(Number.NaN))).toEqual({ kind: "deferred", removed: 0, reason: "clock-untrusted" });
    // A far-future reading that never reaches an admitted pass (an unbound home) sets no floor for a later, correct one.
    const early = testClock(T0 + 4000 * DAY);
    const unbound = mkdtempSync(join(tmpdir(), "ocx-expiry-unbound-"));
    try {
      expect(await pass(early, unbound)).toEqual({ kind: "deferred", removed: 0, reason: "catalog-refused" });
    } finally { rmSync(unbound, { recursive: true, force: true }); }
    expect(early.anchor).toBeUndefined();
    early.wall = T0 + 20 * DAY;
    expect(await pass(early)).toEqual({ kind: "settled", removed: 0, nextExpiryAtMs: T0 + 31 * DAY });
    expect(existsSync(staged.oldRaw)).toBe(true);
  });

  test("a wall clock that jumps forward a year between passes expires nothing", async () => {
    const staged = stage();
    const clock = testClock(T0 + 20 * DAY);
    expect(await pass(clock)).toEqual({ kind: "settled", removed: 0, nextExpiryAtMs: T0 + 31 * DAY });
    clock.wall = T0 + 385 * DAY;
    clock.mono += 1000;
    expect(await pass(clock)).toEqual({ kind: "settled", removed: 0, nextExpiryAtMs: T0 + 31 * DAY });
    expect(existsSync(staged.oldRaw) && existsSync(staged.laterRaw)).toBe(true);
    expect(state(staged)).toMatchObject({ members: [staged.old.segmentId, staged.later.segmentId] });
  });

  test("a backwards jump does not move the cutoff back", async () => {
    const staged = stage();
    const clock = testClock(NOW);
    // A reader holds the due object, so this pass ratchets the cutoff to NOW and removes nothing.
    const fd = openSync(staged.oldRaw, "r");
    expect(tryFileFlock(fd, "shared")).toBe("locked");
    expect(await pass(clock)).toEqual({ kind: "deferred", removed: 0, reason: "reader-held" });
    closeSync(fd);
    clock.wall = T0;
    clock.mono += 10;
    expect(await pass(clock)).toEqual({ kind: "settled", removed: 1, nextExpiryAtMs: T0 + 91 * DAY });
    expect(existsSync(staged.oldRaw)).toBe(false);
  });
});

trimDescribe("what a pass takes and what it leaves", () => {
  test("a recorded deletion is not resumed while a trim is unresolved, and completes once the trim settles", async () => {
    const staged = stage();
    expect(expireInChild("retired").signalCode).toBe("SIGKILL");
    const owner = fixture.ownerCatalog(fixture.bound());
    expect(() => publishSegment(fixture, owner, { onPhase: phase => { if (phase === "CUTOVER_READY") throw new Error("stop at the cutover"); } })).toThrow("stop at the cutover");
    const pending = owner.pendingTrim()!;
    expect(pending.phase).toBe("CUTOVER_READY");
    fixture.closeCatalogs();
    expect(await pass()).toEqual({ kind: "deferred", removed: 0, reason: "busy" });
    expect(existsSync(staged.oldRaw) && existsSync(staged.oldTotals)).toBe(true);

    const settling = fixture.ownerCatalog(fixture.bound());
    settling.finishTrim(pending.opId, pending.ready!.successor.identity);
    fixture.closeCatalogs();
    expect(await pass()).toMatchObject({ kind: "settled", removed: 1 });
    expect(existsSync(staged.oldRaw) || existsSync(staged.oldTotals)).toBe(false);
  });

  test("an unverifiable due segment does not hold back the next one, and is reported", async () => {
    const staged = stage({ dueSecond: true });
    rmSync(staged.oldRaw);
    expect(await pass()).toEqual({ kind: "settled", removed: 1, nextExpiryAtMs: T0 + 31 * DAY, obstruction: "object-unverified" });
    expect(existsSync(staged.secondRaw!)).toBe(false);
    expect(existsSync(staged.oldTotals)).toBe(true);
    expect(state(staged)).toMatchObject({ members: [staged.old.segmentId, staged.later.segmentId], pending: undefined });
  });

  test("a pass examines at most sixteen due segments", async () => {
    const binding = fixture.bound();
    const owner = fixture.ownerCatalog(binding);
    const segments: PublishedSegment[] = [];
    for (let index = 0; index < 18; index += 1) {
      setSystemTime(new Date(T0 + index * 60_000));
      segments.push(publishSegment(fixture, owner, { content: row(`r${index}`, 1, T0 - DAY), rows: { known: true, firstMs: T0 - DAY, lastMs: T0 - DAY } }));
    }
    setSystemTime();
    fixture.closeCatalogs();
    const raw = (segment: PublishedSegment): string => join(fixture.storeDir, archiveSegmentFileName(segment.segmentId));
    for (const segment of segments.slice(0, 17)) rmSync(raw(segment));
    // The eighteenth is due and intact, but sixteen obstructed ones come first in key order.
    expect(await pass()).toEqual({ kind: "deferred", removed: 0, reason: "object-unverified" });
    expect(existsSync(raw(segments[17]!))).toBe(true);
    expect(state({} as Staged).members).toHaveLength(18);
    // Eighteen real publications each commit the catalog with synchronous=EXTRA, so the setup alone outlasts the default 5s on a slow disk.
  }, 30_000);
});

trimDescribe("the store inventory while objects disappear", () => {
  test("a listed name that is unlinked before its check is skipped, and a present unaccounted entry is still refused", () => {
    const staged = stage();
    const binding = fixture.bound();
    const owner = fixture.ownerCatalog(binding);
    owner.retireExpiredSegment(owner.archiveExpiryCandidate(staged.old.segmentId)!, NOW);
    expect(owner.pendingArchiveDeletion()?.raw.segmentId).toBe(staged.old.segmentId);
    const names = [archiveSegmentFileName(staged.old.segmentId), catalogTotalsFileName(staged.old.segmentId)];
    // The slot names both objects, which the expiry pass is about to unlink: the listing saw them, the check does not.
    rmSync(staged.oldRaw);
    rmSync(staged.oldTotals);
    expect(() => assertSegmentEntriesAccounted(binding, names)).not.toThrow();
    expect(readArchiveCatalogView(fixture.home)).toMatchObject({ segments: [{ segmentId: staged.later.segmentId }] });

    const stray = "segment-11111111-2222-4333-8444-555555555555.jsonl";
    writeFileSync(join(fixture.storeDir, stray), "operator's file");
    let refused: unknown;
    try { assertSegmentEntriesAccounted(binding, [...names, stray]); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(ArchiveRefusalError);
    expect(refused).toMatchObject({ reason: "foreign-store", detail: stray });
  });
});
