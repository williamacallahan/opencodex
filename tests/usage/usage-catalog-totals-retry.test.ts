import { afterEach, beforeEach, expect } from "bun:test";
import { entryBuildFailure, queueCatalogBatch, queueCatalogSegmentTotals, setCatalogBuildClockForTests } from "../../src/usage/archive-catalog-entries";
import { readArchiveListing } from "../../src/usage/archive-query";
import { settleLedgerTrim } from "../../src/usage/ledger-retention";
import { publishSegment } from "../helpers/published-segment";
import { TrimHome, row, testWorker, trimTest } from "../helpers/trim-home";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(async () => {
  await settleLedgerTrim();
  setCatalogBuildClockForTests(null);
  fixture.teardown();
});

trimTest("failed catalog totals remain outstanding until a delayed retry attaches them", async () => {
  let now = 1_000_000;
  setCatalogBuildClockForTests(() => now);
  const binding = fixture.bound();
  const raw = publishSegment(fixture, fixture.ownerCatalog(binding), { content: row("r1") });
  const broken = (): Worker => { throw new Error("no worker"); };
  const left = await queueCatalogSegmentTotals(fixture.home, raw.segmentId, { spawn: broken });
  const delayed = await queueCatalogBatch((await readArchiveListing(fixture.home)).segments, 4, { spawn: testWorker });
  expect(left).toBeGreaterThan(0);
  expect(delayed).toBeGreaterThan(0);
  expect(fixture.durable(binding, catalog => catalog.totalsRecords())).toEqual([]);
  now += 60_001;
  expect(await queueCatalogBatch((await readArchiveListing(fixture.home)).segments, 4, { spawn: testWorker })).toBe(0);
  expect((await readArchiveListing(fixture.home)).segments.find(entry => entry.catalog?.raw.segmentId === raw.segmentId)?.catalog?.totals).toBeDefined();
});

trimTest("a timed-out build is reported and waits for its retry delay", async () => {
  setCatalogBuildClockForTests(() => 1_000_000);
  const binding = fixture.bound();
  const raw = publishSegment(fixture, fixture.ownerCatalog(binding), { content: row("timeout") });
  fixture.closeCatalogs();
  const silent = (): Worker => {
    const worker = testWorker();
    worker.postMessage = (() => {}) as Worker["postMessage"];
    return worker;
  };
  const entries = (await readArchiveListing(fixture.home)).segments;
  await queueCatalogBatch(entries, 4, { spawn: silent, attemptMs: 25 });
  const entry = (await readArchiveListing(fixture.home)).segments.find(candidate => candidate.catalog?.raw.segmentId === raw.segmentId)!;
  expect(entryBuildFailure(entry)).toEqual({ reason: "build-error" });
  expect(await queueCatalogBatch([entry], 4, { spawn: testWorker })).toBe(1);
  expect(fixture.durable(binding, catalog => catalog.totalsRecords())).toEqual([]);
});

trimTest("a segment whose totals build keeps failing stops being counted once its retry delay reaches the cap", async () => {
  let now = 1_000_000;
  setCatalogBuildClockForTests(() => now);
  publishSegment(fixture, fixture.ownerCatalog(fixture.bound()), { content: row("r1") });
  const broken = (): Worker => { throw new Error("no worker"); };
  const counts: number[] = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    counts.push(await queueCatalogBatch((await readArchiveListing(fixture.home)).segments, 4, { spawn: broken }));
    now += 15 * 60_000;
  }

  expect(counts[0]).toBe(1);
  expect(counts.at(-1)).toBe(0);
  // Once it stops being counted it stays so: no later failure starts the pass again.
  expect(counts.slice(counts.indexOf(0))).toEqual(counts.slice(counts.indexOf(0)).map(() => 0));
});

trimTest("segments that keep failing do not take the pass's turns from an older segment that can be built", async () => {
  let now = 1_000_000;
  setCatalogBuildClockForTests(() => now);
  const binding = fixture.bound();
  const owner = fixture.ownerCatalog(binding);
  const healthy = publishSegment(fixture, owner, { content: row("old") });
  const failing = [publishSegment(fixture, owner, { content: row("new1") }), publishSegment(fixture, owner, { content: row("new2") })];
  const broken = (): Worker => { throw new Error("no worker"); };
  const only = async (ids: readonly string[]) => (await readArchiveListing(fixture.home)).segments.filter(entry => ids.includes(entry.catalog?.raw.segmentId ?? ""));
  // The two newer segments fail until their delay is at its cap; the older one has not been tried.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await queueCatalogBatch(await only(failing.map(raw => raw.segmentId)), 4, { spawn: broken });
    now += 15 * 60_000;
  }

  // A pass with room for two: both go to the older segment's side of the list, not to the capped ones.
  expect(await queueCatalogBatch((await readArchiveListing(fixture.home)).segments, 2, { spawn: testWorker })).toBe(0);
  expect((await only([healthy.segmentId]))[0]?.catalog?.totals).toBeDefined();
  expect((await only(failing.map(raw => raw.segmentId))).every(entry => entry.catalog?.totals === undefined)).toBe(true);
});
