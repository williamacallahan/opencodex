import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import {
  archiveRows, bruteForce, hourOf, jsonl, writeArchiveTotals, writeSegment,
} from "../helpers/usage-archive-rows";
import {
  ARCHIVE_TOTALS_FORMAT_VERSION, ARCHIVE_TOTALS_LEGACY_VERSION, archiveTotalsBuildFailure, archiveTotalsPath, buildArchiveTotals, readArchiveTotals,
  uncountedCoverage,
  type ArchiveTotalsFile,
} from "../../src/usage/archive-totals";
import {
  scheduleArchiveTotalsStartupBuild, stopArchiveTotalsStartupBuild,
} from "../../src/server/usage-archive-totals-schedule";
import { answerArchiveTotals, type ArchiveFilter } from "../../src/usage/archive-answer";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { createUsageSummaryAccumulator } from "../../src/usage/summary";
import type { ArchiveListing, ArchiveSegmentEntry } from "../../src/usage/archive-query";

let home: string;
let previousHome: string | undefined;

const archiveDirectory = (): string => join(home, "usage-archive");

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(25);
  }
}

/** Sum the file's buckets by one projection, in the shape `bruteForce` produces. */
function totalsBy(totals: ArchiveTotalsFile, keyOf: (bucket: ArchiveTotalsFile["buckets"][number]) => string): ReturnType<typeof bruteForce> {
  const sums: ReturnType<typeof bruteForce> = new Map();
  for (const bucket of totals.buckets) {
    const key = keyOf(bucket);
    const current = sums.get(key) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, totalTokens: 0 };
    current.requests += bucket.requests;
    current.inputTokens += bucket.inputTokens;
    current.outputTokens += bucket.outputTokens;
    current.cacheReadInputTokens += bucket.cacheReadInputTokens;
    current.cacheCreationInputTokens += bucket.cacheCreationInputTokens;
    current.totalTokens += bucket.totalTokens;
    sums.set(key, current);
  }
  return sums;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-archive-totals-"));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(archiveDirectory(), { mode: 0o700 });
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("usage archive hourly totals", () => {
  test("a segment's totals equal a plain sum of its rows in every dimension", async () => {
    const archived = archiveRows(200);
    const segmentPath = writeSegment(archiveDirectory(), "4240", jsonl(archived));
    const segment = basename(segmentPath);
    const totals = (await buildArchiveTotals(segmentPath))!;

    expect(totals).toMatchObject({
      version: ARCHIVE_TOTALS_FORMAT_VERSION, segment, bytes: statSync(segmentPath).size, rows: archived.length, unparsableRows: 0,
      firstRowAt: archived[0]!.timestamp, lastRowAt: archived.at(-1)!.timestamp,
    });
    const key = (parts: Array<string | number | undefined>): string => parts.map(part => part ?? "").join("|");
    expect(totalsBy(totals, bucket => key([new Date(bucket.hour).toISOString(), bucket.provider, bucket.model, bucket.harness,
      bucket.workloadLauncher, bucket.workloadSource, bucket.clientHost, bucket.clientAddress, bucket.account])))
      .toEqual(bruteForce(archived, row => key([hourOf(row.timestamp), row.provider, row.model, row.client,
        row.workload?.split(":")[0], row.workloadSource, row.clientHost, row.clientAddress, row.accountLogLabel])));
    // A row without attribution is stored under explicit empty values, not dropped.
    expect(totals.buckets.some(bucket => bucket.harness === "" && bucket.clientAddress === "" && bucket.account === "")).toBe(true);
    for (const bucket of totals.buckets) {
      expect(bucket.pricedRequests + bucket.unpricedRequests + bucket.unmeteredRequests).toBe(bucket.requests);
    }
  });

  test("a build sums a segment by provider and records where each hour's first row starts", async () => {
    const rows = archiveRows(40);
    const path = writeSegment(archiveDirectory(), "4242", jsonl(rows));
    const totals = await buildArchiveTotals(path);
    expect(totals?.rows).toBe(40);
    expect(totalsBy(totals!, bucket => bucket.provider)).toEqual(bruteForce(rows, row => row.provider));
    // Each hour's offset is where its first row starts in the file.
    const expectedOffsets: Array<{ hour: number; offset: number }> = [];
    let offset = 0;
    for (const row of rows) {
      const hour = Date.parse(hourOf(row.timestamp));
      if (!expectedOffsets.some(entry => entry.hour === hour)) expectedOffsets.push({ hour, offset });
      offset += Buffer.byteLength(`${JSON.stringify(row)}\n`);
    }
    expect(totals?.hourOffsets).toEqual(expectedOffsets);
  });

  test("the startup pass over segments without totals is refused and writes nothing into the archive", async () => {
    const path = writeSegment(archiveDirectory(), "4246", jsonl(archiveRows(5)));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    scheduleArchiveTotalsStartupBuild(200);
    try {
      // Nothing is asked for before the pass is due.
      await Bun.sleep(50);
      expect(archiveTotalsBuildFailure(path)).toBeUndefined();
      expect(await waitFor(() => archiveTotalsBuildFailure(path))).toEqual({ reason: "publishing-suspended" });
      expect(readdirSync(archiveDirectory())).toEqual([basename(path)]);
    } finally {
      warn.mockRestore();
      stopArchiveTotalsStartupBuild();
    }
  });

  test("a corrupt row and a torn final row are counted as unparsable and the rest is still summed", async () => {
    const rows = archiveRows(12);
    const content = `${jsonl(rows.slice(0, 5))}{"requestId": not json\n${jsonl(rows.slice(5))}{"requestId":"torn","provider":"alpha"`;
    const path = writeSegment(archiveDirectory(), "4243", content);
    const totals = await buildArchiveTotals(path);
    expect(totals).toMatchObject({ rows: 12, unparsableRows: 2 });
    expect(totalsBy(totals!, () => "all").get("all")).toEqual(bruteForce(rows, () => "all").get("all")!);
  });

  test("totals of an unknown format version, or of a different segment length, are not served", async () => {
    const path = writeSegment(archiveDirectory(), "4244", jsonl(archiveRows(3)));
    const built = await writeArchiveTotals(path);
    const size = statSync(path).size;
    expect(await readArchiveTotals(path, size)).toEqual(built!);
    expect(await readArchiveTotals(path, size + 1)).toBeUndefined();
    writeFileSync(archiveTotalsPath(path), JSON.stringify({ ...built, version: ARCHIVE_TOTALS_LEGACY_VERSION - 1 }));
    expect(await readArchiveTotals(path, size)).toBeUndefined();
    // A current-version file without its uncounted-row record is not one this build wrote.
    const { uncounted: _uncounted, ...withoutCoverage } = built!;
    writeFileSync(archiveTotalsPath(path), JSON.stringify(withoutCoverage));
    expect(await readArchiveTotals(path, size)).toBeUndefined();
  });

  test("a previous-version file is still served, but its unparsable rows may lie in any window", async () => {
    const path = writeSegment(archiveDirectory(), "4246", `${jsonl(archiveRows(3))}{"requestId": not json\n`);
    const built = await writeArchiveTotals(path);
    const { uncounted: _uncounted, oversizedRows: _oversized, ...legacy } = { ...built!, version: ARCHIVE_TOTALS_LEGACY_VERSION };
    writeFileSync(archiveTotalsPath(path), JSON.stringify(legacy));
    const read = await readArchiveTotals(path, statSync(path).size);
    expect(read?.version).toBe(ARCHIVE_TOTALS_LEGACY_VERSION);
    expect(uncountedCoverage(read!)).toBe("anywhere");
    // The current version records that row as malformed, whose time was never read: also anywhere.
    expect(uncountedCoverage(built!)).toBe("anywhere");
    expect(built).toMatchObject({ malformedRows: 1 });
    const clean = await buildArchiveTotals(writeSegment(archiveDirectory(), "4247", jsonl(archiveRows(3))));
    expect(uncountedCoverage(clean!)).toBe("exact");
    // A torn final row is an uncommitted write, not an excluded record.
    const torn = await buildArchiveTotals(writeSegment(archiveDirectory(), "4248", `${jsonl(archiveRows(3))}{"requestId":"torn"`));
    expect(torn).toMatchObject({ malformedRows: 0 });
    expect(uncountedCoverage(torn!)).toBe("exact");
  });

  describe("split requests", () => {
    const attempt = (ordinal: number, provider: string, fields: Record<string, unknown> = {}) => ({
      ordinal, adapter: "openai-responses", status: fields.usage ? 200 : 429, durationMs: 10, sendCount: 1, recoveryKinds: [], provider, model: "gpt-5.5",
      usageStatus: fields.usage ? "reported" : "unreported", ...fields,
    });
    const requestOf = (attempts: unknown[], usage: Record<string, number> = { inputTokens: 5, outputTokens: 1 }) => ({
      requestId: "split", timestamp: archiveRows(1)[0]!.timestamp, provider: "combo", model: "c", status: 200, durationMs: 20, usageStatus: "reported", usage, attempts,
    });
    const served = { inputTokens: 5, outputTokens: 1 };
    const failover = requestOf([attempt(1, "a", { usage: { inputTokens: 7, outputTokens: 2 } }), attempt(2, "b", { usage: served })]);
    /** What the catalog worker builds: a catalog object through a borrowed descriptor, with the segment's own name. */
    async function catalogBuild(path: string): Promise<ArchiveTotalsFile> {
      const fd = openSync(path, "r");
      try {
        return (await buildArchiveTotals(path, { borrowedFd: fd, catalog: true }))!;
      } finally {
        closeSync(fd);
      }
    }
    const asText = (file: ArchiveTotalsFile, change: (copy: ArchiveTotalsFile) => void = () => undefined): string => {
      const copy = structuredClone(file);
      change(copy);
      return JSON.stringify(copy);
    };
    /** A listing of one segment, as a catalog entry when `catalog` and as a legacy file otherwise. */
    function listingOf(path: string, totals: ArchiveTotalsFile, catalog: boolean): ArchiveListing {
      const entry = {
        name: basename(path), label: "2026-11-01T08-30-00.000Z", ino: "1", bytes: totals.bytes, path, mtimeMs: 0, segmentRevision: "", totalsRevision: undefined,
        ...(catalog ? { catalog: { binding: undefined, raw: { segmentId: "segment", rows: { known: false } } } } : {}),
      } as unknown as ArchiveSegmentEntry;
      return { segments: [entry], ambiguous: [], missing: [], liveLedgerSince: null, liveLedgerPresent: false, liveLedgerVerified: false };
    }
    const answerFor = (listing: ArchiveListing, totals: ArchiveTotalsFile, filter: ArchiveFilter) => {
      const since = Date.parse(hourOf(totals.firstRowAt!));
      return answerArchiveTotals(listing, since, since + 3_600_000, filter, { load: async () => totals });
    };
    /** The live summary's own figures for the row under a filter: the oracle for requests and tokens. */
    function live(row: object, filter: { provider?: string } = {}) {
      const accumulator = createUsageSummaryAccumulator({ filter: { provider: filter.provider ?? null, model: null, apiKeyId: null } });
      accumulator.add(row as PersistedUsageEntry);
      return accumulator.summarize("all", Date.now()).summary;
    }
    const figures = (sums: { requests: number; inputTokens: number; outputTokens: number; totalTokens: number }) =>
      ({ requests: sums.requests, inputTokens: sums.inputTokens, outputTokens: sums.outputTokens, totalTokens: sums.totalTokens });

    test("a legacy build writes the trunk overlap and no counter, and the legacy decoder ignores the catalog fields", async () => {
      const path = writeSegment(archiveDirectory(), "4250", jsonl([...archiveRows(3), failover]));
      const legacy = (await buildArchiveTotals(path))!;
      const size = statSync(path).size;
      expect(Object.keys(legacy.overlaps[0]!).sort()).toEqual(["buckets", "count", "final"]);
      expect(legacy).not.toHaveProperty("nonAdditiveRows");
      const catalog = await catalogBuild(path);
      expect(catalog.nonAdditiveRows).toBe(0);
      expect({ ...catalog, nonAdditiveRows: undefined }).toEqual({ ...legacy, nonAdditiveRows: undefined });
      for (const damaged of [null, "junk", -1]) {
        writeFileSync(archiveTotalsPath(path), asText(catalog, copy => { Object.assign(copy.overlaps[0]!, { rowCharge: damaged, partialCharges: damaged }); Object.assign(copy, { nonAdditiveRows: damaged }); }));
        expect((await readArchiveTotals(path, size))?.overlaps).toHaveLength(1);
      }
    });

    test("a catalog object needs its counter, a final bucket and strictly ascending buckets", async () => {
      const path = writeSegment(archiveDirectory(), "4251", jsonl([...archiveRows(3), failover]));
      const size = statSync(path).size;
      const built = await catalogBuild(path);
      expect(await readArchiveTotals(path, size, undefined, asText(built))).toEqual(built);
      const refused: Record<string, (copy: ArchiveTotalsFile) => void> = {
        "legacy version": copy => { copy.version = ARCHIVE_TOTALS_LEGACY_VERSION; },
        "no counter": copy => { delete copy.nonAdditiveRows; },
        "fractional counter": copy => { copy.nonAdditiveRows = 0.5; },
        "no final": copy => { delete copy.overlaps[0]!.final; },
        "buckets descending": copy => { copy.overlaps[0]!.buckets.reverse(); },
        "buckets repeated": copy => { copy.overlaps[0]!.buckets = [built.overlaps[0]!.buckets[0]!, built.overlaps[0]!.buckets[0]!]; },
        "bucket out of range": copy => { copy.overlaps[0]!.buckets = [built.overlaps[0]!.buckets[0]!, built.buckets.length]; },
      };
      for (const [label, change] of Object.entries(refused)) {
        expect({ label, decoded: await readArchiveTotals(path, size, undefined, asText(built, change)) }).toEqual({ label, decoded: undefined });
      }
    });

    test("a catalog segment's partial provider selection stays complete with the live requests and tokens, and withholds every pricing figure", async () => {
      const path = writeSegment(archiveDirectory(), "4252", jsonl([failover]));
      const built = await catalogBuild(path);
      const answer = await answerFor(listingOf(path, built, true), built, { provider: "a" });
      expect(answer.inexactSegments).toEqual([]);
      expect(answer.pricingWithheld).toBe(true);
      expect(figures(answer.summary)).toEqual(figures(live(failover, { provider: "a" })));
      expect(answer.summary.requests).toBe(1);
      // An unfiltered answer and a selection of every bucket take no part in the rule.
      const whole = await answerFor(listingOf(path, built, true), built, {});
      expect(whole.pricingWithheld).toBe(false);
      expect(figures(whole.summary)).toEqual(figures(live(failover)));
    });

    test("the same selection over a legacy sidecar declines as it always has", async () => {
      const path = writeSegment(archiveDirectory(), "4253", jsonl([failover]));
      const legacy = (await buildArchiveTotals(path))!;
      const answer = await answerFor(listingOf(path, legacy, false), legacy, { provider: "a" });
      expect(answer.inexactSegments).toEqual([{ segment: basename(path), reason: "split-overlap" }]);
      expect(answer.pricingWithheld).toBe(false);
    });

    test("an account filter over a partial selection declines even for a catalog segment", async () => {
      const row = requestOf([attempt(1, "a", { usage: served, accountLogLabel: "p0a1b2c" }), attempt(2, "b", { usage: served })]);
      const path = writeSegment(archiveDirectory(), "4254", jsonl([row]));
      const built = await catalogBuild(path);
      expect((await answerFor(listingOf(path, built, true), built, { account: "p0a1b2c" })).inexactSegments).toEqual([{ segment: basename(path), reason: "split-overlap" }]);
    });

    test("an attempt that stores a total without usage makes a filtered catalog answer decline, and leaves the unfiltered one exact", async () => {
      // Both attempts are provider a's, one bucket: the live projection counts the stored 20, the bucket's attempt sums do not.
      const row = requestOf([attempt(1, "a", { usage: { inputTokens: 5, outputTokens: 5 } }), attempt(2, "a", { totalTokens: 20 })], { inputTokens: 5, outputTokens: 5 });
      const path = writeSegment(archiveDirectory(), "4255", jsonl([row, ...archiveRows(2)]));
      const built = await catalogBuild(path);
      expect(built.nonAdditiveRows).toBe(1);
      const listing = listingOf(path, built, true);
      expect((await answerFor(listing, built, { provider: "a" })).inexactSegments).toEqual([{ segment: basename(path), reason: "non-additive-rows" }]);
      const whole = await answerFor(listing, built, {});
      expect(whole.inexactSegments).toEqual([]);
      expect(whole.summary.requests).toBe(3);
      expect(whole.summary.inputTokens).toBe(5 + archiveRows(2).reduce((sum, item) => sum + item.usage.inputTokens, 0));
      expect(figures(live(row))).toMatchObject({ requests: 1, inputTokens: 5, outputTokens: 5 });
    });

    test("a request spanning a normal bucket and the folded (other) bucket decodes and answers", async () => {
      const single = (index: number) => ({ ...requestOf([attempt(1, `p${index}`, { usage: served })]), requestId: `r${index}` });
      const rows = [...Array.from({ length: 1_001 }, (_, index) => single(index)), requestOf([attempt(1, "p0", { usage: served }), attempt(2, "late", { usage: served })])];
      const path = writeSegment(archiveDirectory(), "4256", jsonl(rows));
      const built = await catalogBuild(path);
      const [overlap] = built.overlaps;
      expect(built.overflowRows.provider).toBeGreaterThan(0);
      expect(built.buckets[overlap!.buckets[1]!]!.provider).toBe("(other)");
      expect(await readArchiveTotals(path, statSync(path).size, undefined, asText(built))).toEqual(built);
      const answer = await answerFor(listingOf(path, built, true), built, {});
      expect(answer.inexactSegments).toEqual([]);
      expect(answer.summary.requests).toBe(1_002);
    });
  });

  test("a legacy caller that borrows a descriptor still writes the legacy shape, and only an explicit catalog build records the counter", async () => {
    const path = writeSegment(archiveDirectory(), "4260", jsonl(archiveRows(3)));
    const byPath = (await buildArchiveTotals(path))!;
    const fd = openSync(path, "r");
    try {
      const borrowed = (await buildArchiveTotals(join(archiveDirectory(), "named-only.jsonl"), { borrowedFd: fd }))!;
      expect({ ...borrowed, segment: byPath.segment }).toEqual(byPath);
      expect(borrowed).not.toHaveProperty("nonAdditiveRows");
      expect(await buildArchiveTotals(path, { borrowedFd: fd, catalog: true })).toMatchObject({ nonAdditiveRows: 0 });
    } finally { closeSync(fd); }
  });

  test("the build yields to the event loop between chunks instead of reading the segment in one turn", async () => {
    const path = writeSegment(archiveDirectory(), "4245", jsonl(archiveRows(3_000, 1_000)));
    let timerRan = false;
    const build = buildArchiveTotals(path, { chunkBytes: 4096 });
    setTimeout(() => { timerRan = true; }, 0);
    const totals = await build;
    expect(timerRan).toBe(true);
    expect(totals?.rows).toBe(3_000);
  });
});
