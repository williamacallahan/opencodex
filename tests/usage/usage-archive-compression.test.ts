import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, statSync, truncateSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  setUsageLedgerStartupTestOptions, startUsageLedgerRetention, stopUsageLedgerRetention, usageLedgerRetentionStatus,
} from "../../src/server/usage-ledger-retention";
import { settleArchiveCompression } from "../../src/server/usage-ledger-scheduler";
import type { OcxConfig } from "../../src/types";
import { archiveSegmentFileName, archiveSegmentIdOf, isStoreObjectName } from "../../src/usage/archive-binding";
import { accountedObjectNames } from "../../src/usage/archive-catalog-schema";
import {
  compressArchiveSegmentFile, migrateLegacyArchiveSegments, migrateNextLegacyArchiveSegment,
} from "../../src/usage/archive-compress";
import { loadTotals, readArchiveListing } from "../../src/usage/archive-query";
import {
  archiveSegmentName, archiveTotalsName, countedArchiveSegments, noteArchiveChanged, parseArchiveSegmentName,
  segmentCandidateNamesOfTotals, segmentNameOfTotals,
} from "../../src/usage/archive-segments";
import { archiveTotalsPath, buildArchiveTotals, readArchiveTotals } from "../../src/usage/archive-totals";
import { setUsageLedgerAdmissionStatus } from "../../src/usage/ledger-admission";
import { activateFencedLedgerAppends, deactivateFencedLedgerAppends, heldLedgerAppendsDrained } from "../../src/usage/ledger-append";
import { closeUsageFilterIndexReader } from "../../src/usage/filter-index-reader";
import { runArchiveExpiry, runCatalogTotals, runLedgerTrim, settleLedgerTrim } from "../../src/usage/ledger-retention";
import { UsageLedgerRebuildRequiredError, scanUsageLedgerCooperatively } from "../../src/usage/ledger-scanner";
import { appendUsageEntry, resetUsageReadCacheForTests } from "../../src/usage/log";
import { resetUsageRevisionObservationsForTests } from "../../src/usage/revision-observation";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { MAX_BYTES, TrimHome, rowsFrom, testWorker, trimDescribe, trimTest } from "../helpers/trim-home";
import {
  ARCHIVE_FIRST_ROW_AT, archiveRows, bruteForce, jsonl, writeArchiveTotals, writeSegment,
} from "../helpers/usage-archive-rows";

const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };
const HOUR = 3_600_000;
const iso = (at: number): string => new Date(at).toISOString();

let home: string;
let previousHome: string | undefined;
const archiveDir = (): string => join(home, "usage-archive");

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-archive-gz-"));
  process.env.OPENCODEX_HOME = home;
  noteArchiveChanged();
  resetUsageReadCacheForTests();
  resetUsageRevisionObservationsForTests();
});

afterEach(async () => {
  await stopUsageLedgerRetention(5_000);
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  setUsageLedgerAdmissionStatus("ready");
  setUsageLedgerStartupTestOptions(undefined);
  closeUsageFilterIndexReader();
  resetUsageReadCacheForTests();
  resetUsageRevisionObservationsForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  await removeTreeWithRetry(home);
});

async function getJson<T>(path: string): Promise<{ status: number; body: T }> {
  const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
  const res = await handleManagementAPI(req, new URL(req.url), config, {});
  if (!res) throw new Error(`missing route ${path}`);
  return { status: res.status, body: (await res.json()) as T };
}

test("segment name helpers support both .jsonl and .jsonl.gz and deduplicate colliding stems in countedArchiveSegments", () => {
  const label = "2026-11-01T08-30-00.000Z";
  const plainName = archiveSegmentName(label, "101", 4096);
  const gzName = archiveSegmentName(label, "101", 4096, { compressed: true });
  expect(plainName).toBe(`${label}_101-4096.jsonl`);
  expect(gzName).toBe(`${label}_101-4096.jsonl.gz`);

  expect(parseArchiveSegmentName(plainName)).toEqual({ name: plainName, label, ino: "101", bytes: 4096, compressed: false });
  expect(parseArchiveSegmentName(gzName)).toEqual({ name: gzName, label, ino: "101", bytes: 4096, compressed: true });

  const totalsName = archiveTotalsName(plainName);
  expect(archiveTotalsName(gzName)).toBe(totalsName);
  expect(totalsName).toBe(`${label}_101-4096.hourly.json`);
  expect(segmentCandidateNamesOfTotals(totalsName)).toEqual([gzName, plainName]);
  expect(segmentNameOfTotals(totalsName)).toBe(plainName);
  expect(segmentNameOfTotals(totalsName, new Set([gzName, plainName]))).toBe(gzName);
  expect(segmentNameOfTotals(totalsName, new Set([plainName]))).toBe(plainName);

  const uuid = "11111111-2222-4333-8444-555555555555";
  expect(archiveSegmentFileName(uuid)).toBe(`segment-${uuid}.jsonl`);
  expect(archiveSegmentFileName(uuid, { compressed: true })).toBe(`segment-${uuid}.jsonl.gz`);
  expect(archiveSegmentIdOf(`segment-${uuid}.jsonl`)).toBe(uuid);
  expect(archiveSegmentIdOf(`segment-${uuid}.jsonl.gz`)).toBe(uuid);
  expect(isStoreObjectName(`segment-${uuid}.jsonl.gz`)).toBe(true);

  const sameStemPair = [parseArchiveSegmentName(plainName)!, parseArchiveSegmentName(gzName)!];
  const deduped = countedArchiveSegments(sameStemPair, null);
  expect(deduped.ambiguous).toEqual([]);
  expect(deduped.counted.map(entry => entry.name)).toEqual([gzName]);

  const differentCut = parseArchiveSegmentName(archiveSegmentName(label, "101", 8192, { compressed: true }))!;
  const distinctOffsets = countedArchiveSegments([sameStemPair[1]!, differentCut], null);
  expect(distinctOffsets.counted).toEqual([]);
  expect(distinctOffsets.ambiguous).toHaveLength(2);
});

test("scanner and totals read .jsonl.gz across chunk boundaries, seek by uncompressed offset, and fail closed on corrupt gzip", async () => {
  const rows = [...archiveRows(6, 5 * 60_000, 0), ...archiveRows(6, 5 * 60_000, 100).map((r, i) => ({
    ...r, timestamp: ARCHIVE_FIRST_ROW_AT + 3 * HOUR + i * 5 * 60_000,
  }))];
  const raw = jsonl(rows);
  const gzPath = writeSegment(archiveDir(), "202", raw, "2026-11-01T08-30-00.000Z", { compressed: true });
  const compressedBytes = statSync(gzPath).size;
  expect(compressedBytes).toBeLessThan(Buffer.byteLength(raw));

  const scanned: Array<{ requestId: string; offset: number }> = [];
  const full = await scanUsageLedgerCooperatively({
    path: gzPath,
    chunkBytes: 96,
    onEntry: (entry, offset) => { scanned.push({ requestId: entry.requestId, offset }); },
  });
  expect(full.parsedRows).toBe(rows.length);
  expect(full.uncompressedBytes).toBe(Buffer.byteLength(raw));

  const totals = await buildArchiveTotals(gzPath, { chunkBytes: 96 });
  expect(totals).not.toBeNull();
  expect(totals!.segment).toBe(basename(gzPath));
  expect(totals!.bytes).toBe(Buffer.byteLength(raw));
  expect(totals!.rows).toBe(rows.length);
  expect(totals!.hourOffsets).toHaveLength(2);

  // Seek directly to the second hour using the uncompressed offset.
  const secondHourOffset = totals!.hourOffsets[1]!.offset;
  const seekedIds: string[] = [];
  const seekScan = await scanUsageLedgerCooperatively({
    path: gzPath,
    startAtBytes: secondHourOffset,
    chunkBytes: 64,
    onEntry: entry => { seekedIds.push(entry.requestId); },
  });
  expect(seekScan.parsedRows).toBe(6);
  expect(seekedIds).toEqual(rows.slice(6).map(r => r.requestId));

  // Non-LF seek offset inside compressed stream raises boundary_mismatch.
  await expect(scanUsageLedgerCooperatively({
    path: gzPath,
    startAtBytes: secondHourOffset + 5,
    onEntry: () => undefined,
  })).rejects.toThrow(UsageLedgerRebuildRequiredError);

  // Truncated and bit-flipped .jsonl.gz files fail closed rather than silently dropping tail rows.
  const truncatedPath = join(archiveDir(), "truncated.jsonl.gz");
  const validGz = readFileSync(gzPath);
  writeFileSync(truncatedPath, validGz.subarray(0, validGz.length - 10));
  await expect(scanUsageLedgerCooperatively({ path: truncatedPath, onEntry: () => undefined })).rejects.toThrow();

  const corruptPath = join(archiveDir(), "corrupt.jsonl.gz");
  const flipped = Buffer.from(validGz);
  flipped[Math.floor(flipped.length / 2)]! ^= 0xff;
  writeFileSync(corruptPath, flipped);
  await expect(scanUsageLedgerCooperatively({ path: corruptPath, onEntry: () => undefined })).rejects.toThrow();
});

test("archive HTTP totals and rows routes read mixed .jsonl and .jsonl.gz archives seamlessly, including collision recovery", async () => {
  const firstBatch = archiveRows(5, 10 * 60_000, 0);
  const secondBatch = archiveRows(5, 10 * 60_000, 20).map((r, i) => ({
    ...r, timestamp: ARCHIVE_FIRST_ROW_AT + 4 * HOUR + i * 10 * 60_000,
  }));
  const firstSegment = writeSegment(archiveDir(), "301", jsonl(firstBatch), "2026-11-01T08-30-00.000Z", { compressed: false });
  const secondSegment = writeSegment(archiveDir(), "302", jsonl(secondBatch), "2026-11-01T12-30-00.000Z", { compressed: true });
  await writeArchiveTotals(firstSegment);
  await writeArchiveTotals(secondSegment);

  const windowSince = iso(ARCHIVE_FIRST_ROW_AT - HOUR);
  const windowUntil = iso(ARCHIVE_FIRST_ROW_AT + 8 * HOUR);
  const { status, body } = await getJson<{
    complete: boolean;
    summary: { requests: number; inputTokens: number; outputTokens: number; totalTokens: number } | null;
    coverage: { segments: number; missingSegments?: string[]; ambiguousSegments?: string[] };
  }>(`/api/usage/archive?since=${encodeURIComponent(windowSince)}&until=${encodeURIComponent(windowUntil)}`);

  expect(status).toBe(200);
  const allRows = [...firstBatch, ...secondBatch];
  const expectedTotals = bruteForce(allRows, () => "all").get("all")!;
  expect(body.complete).toBe(true);
  expect(body.coverage.segments).toBe(2);
  expect(body.coverage.missingSegments ?? []).toEqual([]);
  expect(body.coverage.ambiguousSegments ?? []).toEqual([]);
  expect(body.summary).toMatchObject({
    requests: expectedTotals.requests,
    inputTokens: expectedTotals.inputTokens,
    outputTokens: expectedTotals.outputTokens,
    totalTokens: expectedTotals.totalTokens,
  });

  const rowsRes = await getJson<{
    entries: Array<{ requestId: string }>;
    incomplete: boolean;
    coverage: { segments: Array<{ segment: string; endedBy: string }> };
  }>(`/api/usage/archive/rows?since=${encodeURIComponent(iso(ARCHIVE_FIRST_ROW_AT + 3 * HOUR))}&until=${encodeURIComponent(iso(ARCHIVE_FIRST_ROW_AT + 6 * HOUR))}`);
  expect(rowsRes.status).toBe(200);
  expect(rowsRes.body.incomplete).toBe(false);
  expect(rowsRes.body.entries.map(e => e.requestId)).toEqual(secondBatch.map(r => r.requestId));

  // Dual-file collision during migration (both .jsonl and .jsonl.gz present alongside .jsonl-matched .hourly.json):
  // counts once without ambiguity or missing-segment errors.
  writeFileSync(`${firstSegment}.gz`, gzipSync(readFileSync(firstSegment)));
  noteArchiveChanged();
  const collisionListing = await readArchiveListing(home);
  expect(collisionListing.segments).toHaveLength(2);
  expect(collisionListing.ambiguous).toEqual([]);
  expect(collisionListing.missing).toEqual([]);
  const duringCollision = await getJson<{ complete: boolean; summary: { requests: number } | null }>(
    `/api/usage/archive?since=${encodeURIComponent(windowSince)}&until=${encodeURIComponent(windowUntil)}`,
  );
  expect(duringCollision.body.complete).toBe(true);
  expect(duringCollision.body.summary?.requests).toBe(allRows.length);

  // Orphaned `.hourly.json` built for `.jsonl.gz` whose segment vanished is validated in missingWindowSegments for non-overlapping exclusion.
  unlinkSync(secondSegment);
  noteArchiveChanged();
  const missOutOfWindow = await getJson<{ complete: boolean; coverage: { missingSegments?: string[] } }>(
    `/api/usage/archive?since=${encodeURIComponent(iso(ARCHIVE_FIRST_ROW_AT - 2 * HOUR))}&until=${encodeURIComponent(iso(ARCHIVE_FIRST_ROW_AT + 2 * HOUR))}`,
  );
  expect(missOutOfWindow.body.complete).toBe(true);
  expect(missOutOfWindow.body.coverage.missingSegments ?? []).toEqual([]);
});

// The compression cutover fsyncs its directory, which Windows refuses; the archive host is POSIX-only (archive-host.ts).
trimTest("compressArchiveSegmentFile performs lossless migration, updates or builds .hourly.json, and recovers safely from crashes", async () => {
  const rows = archiveRows(18, 4 * 60_000, 0);
  const payload = jsonl(rows);
  const segA = writeSegment(archiveDir(), "401", payload, "2026-11-01T08-30-00.000Z");
  await writeArchiveTotals(segA);
  const origStat = statSync(segA);

  // Simulate mid-compression abort right after temp verification: original .jsonl and temp cleanup must leave state clean.
  await expect(compressArchiveSegmentFile(segA, {
    onStage: stage => {
      if (stage === "verified-tmp") throw new Error("simulated crash before rename");
    },
  })).rejects.toThrow("simulated crash before rename");
  expect(existsSync(segA)).toBe(true);
  expect(existsSync(`${segA}.gz`)).toBe(false);
  expect(readdirSync(archiveDir()).some(name => name.includes(".tmp."))).toBe(false);

  // Plant a corrupted pre-existing .jsonl.gz to prove verification overwrites bad compressed state before unlinking .jsonl.
  writeFileSync(`${segA}.gz`, Buffer.from("corrupted-gzip-garbage"));
  const compressed = await compressArchiveSegmentFile(segA);
  expect(compressed).toMatchObject({ kind: "compressed", segment: `${basename(segA)}.gz`, originalBytes: Buffer.byteLength(payload) });
  expect(existsSync(segA)).toBe(false);
  expect(existsSync(`${segA}.gz`)).toBe(true);
  expect(gunzipSync(readFileSync(`${segA}.gz`)).equals(Buffer.from(payload))).toBe(true);
  expect(Math.abs(statSync(`${segA}.gz`).mtimeMs - origStat.mtimeMs)).toBeLessThan(100);

  // `.hourly.json` was updated to reference the compressed segment and passes strict readArchiveTotals.
  const updatedTotals = await readArchiveTotals(`${segA}.gz`, Buffer.byteLength(payload));
  expect(updatedTotals).toBeDefined();
  expect(updatedTotals!.segment).toBe(`${basename(segA)}.gz`);
  expect(updatedTotals!.bytes).toBe(Buffer.byteLength(payload));

  // Crash right before unlink with missing .hourly.json, then re-run to recover idempotently and build missing .hourly.json.
  const segB = writeSegment(archiveDir(), "402", payload, "2026-11-01T10-30-00.000Z");
  await expect(compressArchiveSegmentFile(segB, {
    onStage: stage => {
      if (stage === "before-unlink") throw new Error("simulated crash before unlink");
    },
  })).rejects.toThrow("simulated crash before unlink");
  expect(existsSync(segB)).toBe(true);
  expect(existsSync(`${segB}.gz`)).toBe(true);
  expect(existsSync(archiveTotalsPath(segB))).toBe(true);

  const recovered = await compressArchiveSegmentFile(segB);
  expect(recovered.kind).toBe("compressed");
  expect(existsSync(segB)).toBe(false);
  expect(await readArchiveTotals(`${segB}.gz`, Buffer.byteLength(payload))).toBeDefined();

  // Size-mismatch .jsonl is never compressed or unlinked.
  const mismatch = writeSegment(archiveDir(), "403", payload, "2026-11-01T18-30-00.000Z");
  truncateSync(mismatch, Math.floor(Buffer.byteLength(payload) / 2));
  expect(await compressArchiveSegmentFile(mismatch)).toEqual({ kind: "skipped", reason: "size-mismatch" });
  expect(existsSync(mismatch)).toBe(true);

  // Single-step and bounded batch migration handle remaining files cleanly while skipping unreadable/invalid entries.
  const segC = writeSegment(archiveDir(), "404", payload, "2026-11-01T14-30-00.000Z");
  const segD = writeSegment(archiveDir(), "405", payload, "2026-11-01T16-30-00.000Z");
  const firstStep = await migrateNextLegacyArchiveSegment(home);
  expect(firstStep).toMatchObject({ kind: "compressed", remaining: 2 });
  const batch = await migrateLegacyArchiveSegments(home, { maxSegments: 5 });
  expect(batch.compressed).toBe(1);
  expect(batch.failed).toEqual([basename(mismatch)]);
  expect(existsSync(segC)).toBe(false);
  expect(existsSync(segD)).toBe(false);
  expect(existsSync(`${segC}.gz`) || existsSync(`${segD}.gz`)).toBe(true);
  expect(existsSync(`${segD}.gz`)).toBe(true);
});

trimDescribe("bound scheduler background migration and compressed catalog cuts", () => {
  test("newly rotated catalog segments are stored as .jsonl.gz, totals build, reads match, and expiry removes them", async () => {
    const fixture = new TrimHome();
    fixture.setup();
    try {
      const samplePayload = rowsFrom(0, 1300);
      writeFileSync(fixture.ledger, samplePayload);
      const binding = fixture.bound();
      activateFencedLedgerAppends();

      const trim = await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker });
      if (trim.kind !== "published") throw new Error(JSON.stringify(trim));
      await heldLedgerAppendsDrained();
      await settleLedgerTrim();
      const { segmentId, bytes } = trim.publication.segment;

      const compressedFile = archiveSegmentFileName(segmentId, { compressed: true });
      const gzPath = join(binding.storeDir, compressedFile);
      expect(existsSync(gzPath)).toBe(true);
      expect(existsSync(join(binding.storeDir, archiveSegmentFileName(segmentId)))).toBe(false);
      expect(gunzipSync(readFileSync(gzPath)).byteLength).toBe(bytes);
      expect(accountedObjectNames(fixture.catalogPath).has(compressedFile)).toBe(true);

      const totalsOutcome = await runCatalogTotals({ home: fixture.home, segmentId }, { spawn: testWorker });
      expect(totalsOutcome).toEqual({ kind: "attached" });
      const totalsJson = JSON.parse(readFileSync(join(binding.storeDir, `totals-${segmentId}.json`), "utf8")) as { segment: string; bytes: number };
      expect(totalsJson.segment).toBe(compressedFile);
      expect(totalsJson.bytes).toBe(bytes);

      const listing = await readArchiveListing(fixture.home);
      const entry = listing.segments.find(item => item.catalog?.raw.segmentId === segmentId);
      expect(entry).toMatchObject({ name: compressedFile, compressed: true, bytes });

      // Retire the compressed segment once expired and let the real expiry worker unlink both files.
      const owner = fixture.ownerCatalog(binding);
      try {
        const candidate = owner.archiveExpiryCandidate(segmentId)!;
        const expiryKey = owner.nextArchiveExpiry()!.expiresAfterMs;
        expect(owner.retireExpiredSegment(candidate, expiryKey + 1)).toBe(true);
      } finally {
        owner.close();
      }
      const expiry = await runArchiveExpiry({ home: fixture.home }, { spawn: testWorker });
      expect(expiry).toEqual({ kind: "settled", removed: 1 });
      expect(existsSync(gzPath)).toBe(false);
      expect(existsSync(join(binding.storeDir, `totals-${segmentId}.json`))).toBe(false);
    } finally {
      await settleLedgerTrim();
      deactivateFencedLedgerAppends();
      fixture.teardown();
    }
  });

  test("bound scheduler progressively compresses legacy .jsonl segments while unbound homes leave them untouched", async () => {
    const fixture = new TrimHome();
    fixture.setup();
    try {
      const rowsA = archiveRows(10, 5 * 60_000, 0);
      const rowsB = archiveRows(10, 5 * 60_000, 30);
      const segA = writeSegment(fixture.archiveDir, "501", jsonl(rowsA), "2026-11-01T08-30-00.000Z");
      const segB = writeSegment(fixture.archiveDir, "502", jsonl(rowsB), "2026-11-01T10-30-00.000Z");
      await writeArchiveTotals(segA);

      writeFileSync(fixture.ledger, rowsFrom(0, 10));
      fixture.bound();

      setUsageLedgerStartupTestOptions(
        { spawn: testWorker },
        { tickMs: 25, compressFirstMs: 15, compressIntervalMs: 15, expiryFirstMs: 60_000 },
      );
      startUsageLedgerRetention(fixture.home, undefined);

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && (existsSync(segA) || existsSync(segB))) {
        await Bun.sleep(25);
      }
      expect(existsSync(segA)).toBe(false);
      expect(existsSync(segB)).toBe(false);
      expect(existsSync(`${segA}.gz`)).toBe(true);
      expect(existsSync(`${segB}.gz`)).toBe(true);
      expect(existsSync(archiveTotalsPath(segA))).toBe(true);
      expect(existsSync(archiveTotalsPath(segB))).toBe(true);
      expect(usageLedgerRetentionStatus().phase).toBe("idle");
      await stopUsageLedgerRetention(5_000);
    } finally {
      setUsageLedgerStartupTestOptions(undefined);
      await stopUsageLedgerRetention(5_000);
      deactivateFencedLedgerAppends();
      fixture.teardown();
    }

    // Unbound home: legacy files stay untouched.
    const segUnbound = writeSegment(archiveDir(), "601", jsonl(archiveRows(4, 60_000, 0)), "2026-11-01T08-30-00.000Z");
    appendUsageEntry({ requestId: "unbound-live", timestamp: Date.now(), provider: "mock", model: "m", status: 200, durationMs: 1 });
    startUsageLedgerRetention(home, undefined);
    await Bun.sleep(80);
    expect(existsSync(segUnbound)).toBe(true);
    expect(existsSync(`${segUnbound}.gz`)).toBe(false);
  });
});

test("sample JSONL usage rows achieve >3x gzip compression ratio losslessly", () => {
  const sample = jsonl(archiveRows(500, 60_000, 0));
  const rawBytes = Buffer.byteLength(sample);
  const gz = gzipSync(Buffer.from(sample));
  const ratio = rawBytes / gz.length;
  expect(ratio).toBeGreaterThan(3);
  expect(gunzipSync(gz).toString("utf8")).toBe(sample);
});

trimTest("abort/shouldContinue before cutover stops totals write and unlink, and stop awaits settleArchiveCompression", async () => {
  const fixture = new TrimHome();
  fixture.setup();
  try {
    const seg = writeSegment(fixture.archiveDir, "701", jsonl(archiveRows(8, 60_000, 0)), "2026-11-01T08-30-00.000Z");
    const abortAtTotals = new AbortController();
    await expect(
      compressArchiveSegmentFile(seg, {
        signal: abortAtTotals.signal,
        onStage: stage => { if (stage === "before-totals") abortAtTotals.abort(); },
      }),
    ).rejects.toThrow();
    expect(existsSync(archiveTotalsPath(seg))).toBe(false);
    expect(existsSync(seg)).toBe(true);

    let fenced = false;
    await expect(
      compressArchiveSegmentFile(seg, {
        shouldContinue: () => { if (fenced) throw new Error("fenced"); },
        onStage: stage => { if (stage === "before-unlink") fenced = true; },
      }),
    ).rejects.toThrow("fenced");
    expect(existsSync(seg)).toBe(true);
    expect(existsSync(`${seg}.gz`)).toBe(true);
    expect(existsSync(archiveTotalsPath(seg))).toBe(true);

    // Scheduler stop awaits any in-flight archive compression pass before releasing lease.
    const rows = archiveRows(200, 5_000, 0);
    writeSegment(fixture.archiveDir, "702", jsonl(rows), "2026-11-01T10-30-00.000Z");
    writeFileSync(fixture.ledger, rowsFrom(0, 10));
    fixture.bound();
    setUsageLedgerStartupTestOptions(
      { spawn: testWorker },
      { tickMs: 25, compressFirstMs: 5, compressIntervalMs: 50, expiryFirstMs: 60_000 },
    );
    startUsageLedgerRetention(fixture.home, undefined);
    await Bun.sleep(15);
    const stopped = await stopUsageLedgerRetention(5_000);
    expect(stopped).toBe(true);
    await settleArchiveCompression();
  } finally {
    setUsageLedgerStartupTestOptions(undefined);
    await stopUsageLedgerRetention(5_000);
    deactivateFencedLedgerAppends();
    fixture.teardown();
  }
});

trimTest("unusableTotals mismatch recorded for .jsonl does not poison .jsonl.gz with identical .hourly.json revision", async () => {
  const fixture = new TrimHome();
  fixture.setup();
  try {
    const raw = jsonl(archiveRows(6, 60_000, 0));
    const seg = writeSegment(fixture.archiveDir, "801", raw, "2026-11-01T08-30-00.000Z");
    await writeArchiveTotals(seg);
    const totalsPath = archiveTotalsPath(seg);
    const compressed = await compressArchiveSegmentFile(seg, {
      onStage: () => {},
      shouldContinue: () => { throw new Error("halt-before-totals-or-unlink"); },
    }).catch(() => null);
    expect(compressed).toBeNull();

    // Update totals to describe .jsonl.gz while keeping the uncompressed .jsonl temporarily alongside it.
    const gzPath = `${seg}.gz`;
    writeFileSync(gzPath, gzipSync(Buffer.from(raw)));
    const gzStat = statSync(gzPath, { bigint: true });
    const parsedTotals = JSON.parse(readFileSync(totalsPath, "utf8")) as Record<string, unknown>;
    parsedTotals.segment = basename(gzPath);
    parsedTotals.source = `${gzStat.dev}:${gzStat.ino}:${gzStat.size}:${gzStat.mtimeNs}`;
    writeFileSync(totalsPath, JSON.stringify(parsedTotals));

    // Read under the colliding listing (or simulate mismatched .jsonl entry before unlink): .jsonl sees incompatible totals -> undefined.
    const beforeUnlink = await readArchiveListing(fixture.home);
    const gzEntryFirst = beforeUnlink.segments.find(entry => entry.path === gzPath);
    if (gzEntryFirst) {
      // Simulate loading with an outdated .jsonl segment entry against the updated .hourly.json revision.
      const fakeJsonlEntry = { ...gzEntryFirst, path: seg, name: basename(seg), compressed: false };
      expect(await loadTotals(fakeJsonlEntry)).toBeUndefined();
    }
    unlinkSync(seg);
    noteArchiveChanged();
    const afterUnlink = await readArchiveListing(fixture.home);
    const gzEntry = afterUnlink.segments.find(entry => entry.path === gzPath);
    expect(gzEntry).toBeDefined();
    expect(await loadTotals(gzEntry!)).toBeDefined();
  } finally {
    fixture.teardown();
  }
});
