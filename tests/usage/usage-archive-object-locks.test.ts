import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeSync, linkSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryFileFlock } from "../../src/lib/file-flock";
import { archiveSegmentFileName, catalogTotalsFileName, identityOf } from "../../src/usage/archive-binding";
import type { PendingArchiveDeletion } from "../../src/usage/archive-catalog-expiry";
import { ArchiveCatalogViewError, openArchiveObjectForExpiry, withVerifiedArchiveObject } from "../../src/usage/archive-catalog-read";
import { deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { settleLedgerTrim } from "../../src/usage/ledger-retention";
import { lockObjects } from "../../src/usage/ledger-retention-expiry";
import { revisionOf } from "../../src/usage/ledger-retention-files";
import { publishSegment } from "../helpers/published-segment";
import { TrimHome, trimDescribe } from "../helpers/trim-home";
import { FIRST_AT, HOUR, archiveGet, attachTotals, catalogRows, rowsGet } from "../helpers/usage-catalog-http";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(async () => {
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

const T0 = Date.UTC(2026, 10, 30);

/** A retired segment whose raw and attached totals objects are still on disk, as a restart finds them. */
function retiredWithTotals(): { binding: ReturnType<TrimHome["bound"]>; deletion: PendingArchiveDeletion } {
  const binding = fixture.bound();
  const owner = fixture.ownerCatalog(binding);
  const raw = publishSegment(fixture, owner, { rows: { known: true, firstMs: T0, lastMs: T0 } });
  owner.reserveTotals(raw);
  const path = join(fixture.storeDir, catalogTotalsFileName(raw.segmentId));
  writeFileSync(path, "{}", { mode: 0o600, flag: "wx" });
  const stat = statSync(path, { bigint: true });
  owner.recordTotalsObject(raw, identityOf(stat));
  owner.attachTotals(raw, { segmentId: raw.segmentId, phase: "attached", identity: identityOf(stat), bytes: Number(stat.size), revision: revisionOf(stat) });
  const candidate = owner.archiveExpiryCandidate(raw.segmentId)!;
  owner.retireExpiredSegment(candidate, owner.nextArchiveExpiry()!.expiresAfterMs + 1);
  return { binding, deletion: owner.pendingArchiveDeletion()! };
}

trimDescribe("archive objects are locked while they are read or removed", () => {
  test("a reader holding an object makes the removal's open answer held until the reader closes", async () => {
    const { binding, deletion } = retiredWithTotals();
    let sawWhileHeld: string | undefined;
    const read = await withVerifiedArchiveObject(binding, deletion.raw, async () => {
      sawWhileHeld = openArchiveObjectForExpiry(binding, deletion, "raw").kind;
      // The other object is not the reader's.
      const other = openArchiveObjectForExpiry(binding, deletion, "totals");
      expect(other.kind).toBe("locked");
      if (other.kind === "locked") closeSync(other.fd);
      return "read";
    });
    expect(read).toBe("read");
    expect(sawWhileHeld).toBe("held");
    const after = openArchiveObjectForExpiry(binding, deletion, "raw");
    expect(after.kind).toBe("locked");
    if (after.kind === "locked") closeSync(after.fd);
  });

  test("an exclusive holder makes a read throw changed, and releasing it lets the read through", async () => {
    const { binding, deletion } = retiredWithTotals();
    const held = openArchiveObjectForExpiry(binding, deletion, "raw");
    if (held.kind !== "locked") throw new Error(`expected the removal's open to lock, got ${held.kind}`);
    let reads = 0;
    const blocked = withVerifiedArchiveObject(binding, deletion.raw, async () => { reads += 1; });
    await expect(blocked).rejects.toBeInstanceOf(ArchiveCatalogViewError);
    await expect(blocked).rejects.toMatchObject({ kind: "changed" });
    expect(reads).toBe(0);
    closeSync(held.fd);
    expect(await withVerifiedArchiveObject(binding, deletion.raw, async () => "read")).toBe("read");
  });

  test("a missing, substituted or hard-linked object is never handed over", () => {
    const { binding, deletion } = retiredWithTotals();
    const rawPath = join(fixture.storeDir, archiveSegmentFileName(deletion.raw.segmentId));
    const totalsPath = join(fixture.storeDir, catalogTotalsFileName(deletion.raw.segmentId));
    unlinkSync(totalsPath);
    expect(openArchiveObjectForExpiry(binding, deletion, "totals").kind).toBe("absent");
    // Another file of the same length at the raw name.
    const swap = join(fixture.home, "swap.tmp");
    writeFileSync(swap, Buffer.alloc(statSync(rawPath).size, 0x20));
    renameSync(swap, rawPath);
    expect(openArchiveObjectForExpiry(binding, deletion, "raw").kind).toBe("unverified");
  });

  test("a hard-linked object is unverified and a slot without totals has no totals object", () => {
    const { binding, deletion } = retiredWithTotals();
    linkSync(join(fixture.storeDir, archiveSegmentFileName(deletion.raw.segmentId)), join(fixture.home, "operator-link"));
    expect(openArchiveObjectForExpiry(binding, deletion, "raw").kind).toBe("unverified");
    expect(openArchiveObjectForExpiry(binding, { ...deletion, totals: null }, "totals").kind).toBe("absent");
  });
});

trimDescribe("a verifier that throws releases what it took", () => {
  /** Whether a reader can still take the totals object, which only a leaked exclusive lock prevents. */
  const readable = (binding: ReturnType<TrimHome["bound"]>, deletion: PendingArchiveDeletion) =>
    withVerifiedArchiveObject(binding, deletion.totals as never, async () => "read");

  test("a throw while verifying one object leaves it readable", async () => {
    const { binding, deletion } = retiredWithTotals();
    const forged = { ...deletion, totals: { ...deletion.totals, identity: undefined } } as unknown as PendingArchiveDeletion;
    expect(() => openArchiveObjectForExpiry(binding, forged, "totals")).toThrow();
    expect(await readable(binding, deletion)).toBe("read");
  });

  test("a throw while locking the second object releases the first", async () => {
    const { binding, deletion } = retiredWithTotals();
    const forged = { ...deletion, raw: { ...deletion.raw, identity: undefined } } as unknown as PendingArchiveDeletion;
    expect(() => lockObjects(binding, forged, true)).toThrow();
    expect(await readable(binding, deletion)).toBe("read");
  });
});

trimDescribe("a catalog object another process holds is a retry for the archive routes", () => {
  test.each(["totals", "rows"] as const)("an exclusive holder of a raw object answers the %s request 503 with Retry-After, and a release answers it again", async route => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const content = catalogRows(0, 40);
    const raw = publishSegment(fixture, owner, { content, rows: { known: true, firstMs: FIRST_AT, lastMs: FIRST_AT + 39 * 7 * 60_000 } });
    await attachTotals(fixture, raw.segmentId);
    const request = () => (route === "totals" ? archiveGet() : rowsGet(FIRST_AT, FIRST_AT + 5 * HOUR));
    const fd = openSync(join(fixture.storeDir, archiveSegmentFileName(raw.segmentId)), "r");
    try {
      expect(tryFileFlock(fd, "exclusive")).toBe("locked");
      const held = await request();
      expect(held.status).toBe(503);
      expect(held.retryAfter).not.toBeNull();
    } finally { closeSync(fd); }
    expect((await request()).status).toBe(200);
  });
});
