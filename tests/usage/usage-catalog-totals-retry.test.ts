import { afterEach, beforeEach, expect, test } from "bun:test";
import { queueCatalogBatch, queueCatalogSegmentTotals, setCatalogBuildClockForTests } from "../../src/usage/archive-catalog-entries";
import { readArchiveListing } from "../../src/usage/archive-query";
import { settleLedgerTrim } from "../../src/usage/ledger-retention";
import { publishSegment } from "../helpers/published-segment";
import { TrimHome, row, testWorker } from "../helpers/trim-home";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(async () => {
  await settleLedgerTrim();
  setCatalogBuildClockForTests(null);
  fixture.teardown();
});

test("failed catalog totals remain outstanding until a delayed retry attaches them", async () => {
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

test("a segment whose totals build keeps failing stops being counted once its retry delay reaches the cap", async () => {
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
