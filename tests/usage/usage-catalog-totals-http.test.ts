import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { open as openAsync } from "node:fs/promises";
import { entryBuildFailure, queueCatalogTotals, setCatalogBuildClockForTests } from "../../src/usage/archive-catalog-entries";
import { readArchiveListing } from "../../src/usage/archive-query";
import { testWorker, trimDescribe } from "../helpers/trim-home";
import { basename, join } from "node:path";
import { currentSpendLedgerOwnerGeneration } from "../../src/lib/spend-ledger-owner";
import { CATALOG_TOTALS_MAX_BYTES } from "../../src/usage/archive-catalog-totals";
import type { PublishedSegment } from "../../src/usage/archive-catalog-trim";
import { catalogTotalsFileName, identityOf } from "../../src/usage/archive-binding";
import type { ArchiveCatalog, BoundArchiveBinding } from "../../src/usage/archive-catalog";
import { archiveTotalsPath, buildArchiveTotals } from "../../src/usage/archive-totals";
import { deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { settleLedgerTrim } from "../../src/usage/ledger-retention";
import { revisionOf } from "../../src/usage/ledger-retention-files";
import { publishSegment } from "../helpers/published-segment";
import { HOME_MOUNT, TrimHome } from "../helpers/trim-home";
import { archiveRows, jsonl, writeArchiveTotals, writeSegment } from "../helpers/usage-archive-rows";
import {
  FIRST_AT, HOUR, WINDOW, archiveGet, attachTotals, attempt, catalogRows, expectByHour, expectFigures, oracle, prefixOf, refillCatalogLedger, rowsGet, segmentName,
  stageCatalogLedger, trimOnce, trimmedSegmentName,
} from "../helpers/usage-catalog-http";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(async () => {
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

const FILTERS: Array<[string, { provider?: string; model?: string; account?: string }]> = [
  ["", {}], ["&provider=openai", { provider: "openai" }], ["&model=gpt-5.5", { model: "gpt-5.5" }],
  // The failover's served attempt is another provider's: the live summary prices only the failed deepseek attempt, unmetered.
  ["&provider=deepseek", { provider: "deepseek" }],
];
const idsOf = (prefixes: readonly string[], since: number, until: number): string[] =>
  prefixes.flatMap(prefix => prefix.split("\n")).filter(line => line !== "").map(line => JSON.parse(line) as { requestId: string; timestamp: number })
    .filter(row => row.timestamp >= since && row.timestamp < until).map(row => row.requestId);

trimDescribe("archive reads of a trimmed home", () => {
  test("a prefix without totals is pending, then every audit filter and a six-hour rows window equal the prefix's own rows", async () => {
    stageCatalogLedger(fixture);
    const id = await trimOnce(fixture);
    fixture.lease!.release();
    const pending = await archiveGet();
    expect(pending.body).toMatchObject({ complete: false, summary: null, coverage: { pending: true, pendingSegments: [trimmedSegmentName(id)], failed: [] } });
    expect((await rowsGet(FIRST_AT, FIRST_AT + 5 * HOUR)).body).toMatchObject({ entries: [], incomplete: true, coverage: { pending: true } });

    await attachTotals(fixture, id);
    const prefix = prefixOf(fixture, id);
    for (const [query, filter] of FILTERS) {
      const { body } = await archiveGet(query);
      const expected = oracle([prefix], WINDOW.since, WINDOW.until, filter);
      expect(body).toMatchObject({ complete: true, coverage: { pending: false, failed: [], capped: false, ambiguousSegments: [] } });
      expectFigures(body.summary, expected.summary, expected.pricing);
      expectByHour(body.byHour, expected);
    }
    // An account filter includes or excludes a whole row live, which the totals do not model: the failover rows decline it.
    expect((await archiveGet("&account=p0a1b2c")).body).toMatchObject({ complete: false, summary: null });
    const everything = await archiveGet();
    const account = oracle([prefix], WINDOW.since, WINDOW.until, { account: "p0a1b2c" }).summary.attemptCount;
    expect(everything.body.byAccount!.rows.find(row => row.key === "p0a1b2c")?.attemptCount).toBe(account);

    const rows = await rowsGet(FIRST_AT + HOUR, FIRST_AT + 6 * HOUR);
    expect(rows.body.incomplete).toBe(false);
    expect(rows.body.entries.map(entry => entry.requestId)).toEqual(idsOf([prefix], FIRST_AT + HOUR, FIRST_AT + 6 * HOUR));
  }, 60_000);

  test("two trims are each folded once, and the second prefix's rows are read", async () => {
    stageCatalogLedger(fixture);
    const first = await trimOnce(fixture);
    await refillCatalogLedger(fixture, 1300);
    const second = await trimOnce(fixture);
    for (const id of [first, second]) await attachTotals(fixture, id);
    const prefixes = [prefixOf(fixture, first), prefixOf(fixture, second)];
    for (const [query, filter] of [FILTERS[0]!, FILTERS[3]!]) {
      const { body } = await archiveGet(query);
      expect(body.complete).toBe(true);
      const expected = oracle(prefixes, WINDOW.since, WINDOW.until, filter);
      expectFigures(body.summary, expected.summary, expected.pricing);
    }
    const since = (JSON.parse(prefixes[1]!.split("\n")[0]!) as { timestamp: number }).timestamp;
    const rows = await rowsGet(since, since + 2 * HOUR);
    expect(rows.body.entries.map(entry => entry.requestId)).toEqual(idsOf(prefixes, since, since + 2 * HOUR));
    expect(rows.body.entries.length).toBeGreaterThan(0);
  }, 90_000);

  test("a legacy copy of a trimmed prefix is withheld as ambiguous and its rows are never returned twice", async () => {
    const content = catalogRows(0, 40);
    const raw = publishSegment(fixture, fixture.ownerCatalog(fixture.bound()), { content });
    await attachTotals(fixture, raw.segmentId);
    const copy = writeSegment(fixture.archiveDir, "999", content);
    await writeArchiveTotals(copy);
    const totals = await archiveGet();
    expect(totals.body).toMatchObject({ complete: false, summary: null, coverage: { pending: false, failed: [], ambiguousSegments: [basename(copy)] } });
    const rows = await rowsGet(FIRST_AT, FIRST_AT + 5 * HOUR);
    const ids = rows.body.entries.map(entry => entry.requestId);
    expect(ids).toEqual(idsOf([content], FIRST_AT, FIRST_AT + 5 * HOUR));
    expect(rows.body).toMatchObject({ incomplete: true, coverage: { ambiguousSegments: [basename(copy)] } });
  });
});

/** One published segment with attached totals, over a home that never had a live ledger. */
async function attachedSegment(): Promise<{ id: string; binding: BoundArchiveBinding; owner: ArchiveCatalog }> {
  const binding = fixture.bound();
  const owner = fixture.ownerCatalog(binding);
  const id = publishSegment(fixture, owner, { content: catalogRows(0, 40) }).segmentId;
  await attachTotals(fixture, id);
  return { id, binding, owner };
}

/** Another file of the same length takes the name, as a restore or an operator's copy would leave it. */
function swapForSameLength(name: string): void {
  const path = join(fixture.storeDir, name);
  const swap = join(fixture.home, "swap.tmp");
  writeFileSync(swap, Buffer.alloc(statSync(path).size, 0x20));
  renameSync(swap, path);
}

/** The segment's real totals, padded with trailing whitespace (still one valid JSON document) to exactly `bytes`, attached as its object. */
async function attachPaddedTotals(owner: ArchiveCatalog, raw: PublishedSegment, bytes: number): Promise<void> {
  const segmentPath = join(fixture.storeDir, segmentName(raw.segmentId));
  const fd = openSync(segmentPath, "r");
  const totals = await buildArchiveTotals(segmentPath, { borrowedFd: fd, catalog: true });
  closeSync(fd);
  const text = JSON.stringify(totals);
  owner.reserveTotals(raw);
  const path = join(fixture.storeDir, catalogTotalsFileName(raw.segmentId));
  writeFileSync(path, text + " ".repeat(bytes - text.length), { mode: 0o600, flag: "wx" });
  const stat = statSync(path, { bigint: true });
  owner.recordTotalsObject(raw, identityOf(stat));
  owner.attachTotals(raw, { segmentId: raw.segmentId, phase: "attached", identity: identityOf(stat), bytes: Number(stat.size), revision: revisionOf(stat) });
}

const failed = (id: string, reason: string) => ({ coverage: { pending: false, failed: [{ segment: segmentName(id), reason }] } });

trimDescribe("archive reads of a trimmed home whose objects fail", () => {
  test("a raw object replaced by a same-length file is failed in both routes, never zero and never counted", async () => {
    const { id } = await attachedSegment();
    swapForSameLength(segmentName(id));
    expect((await archiveGet()).body).toMatchObject({ complete: false, summary: null, ...failed(id, "segment-changed") });
    expect((await rowsGet(FIRST_AT, FIRST_AT + 5 * HOUR)).body).toMatchObject({ entries: [], incomplete: true, ...failed(id, "segment-changed") });
  });

  test("a totals object replaced by a same-length file is failed and none of its offsets is used", async () => {
    const { id } = await attachedSegment();
    swapForSameLength(catalogTotalsFileName(id));
    expect((await archiveGet()).body).toMatchObject({ complete: false, summary: null, ...failed(id, "segment-changed") });
    expect((await rowsGet(FIRST_AT, FIRST_AT + 5 * HOUR)).body).toMatchObject({ entries: [], incomplete: true, ...failed(id, "segment-changed") });
  });

  test("a valid totals object over the size cap is failed, and the same object at the cap is served", async () => {
    for (const [padding, expected] of [[1, "failed"], [0, "served"]] as const) {
      const owner = fixture.ownerCatalog(fixture.bound());
      const raw = publishSegment(fixture, owner, { content: catalogRows(0, 40) });
      await attachPaddedTotals(owner, raw, CATALOG_TOTALS_MAX_BYTES + padding);
      const { body } = await archiveGet();
      if (expected === "failed") expect(body).toMatchObject({ complete: false, summary: null, ...failed(raw.segmentId, "build-error") });
      else expect(body.complete).toBe(true);
      fixture.teardown();
      fixture.setup();
    }
  });

  test("a pending trim is a retryable 503 in both routes, and nothing is resolved or written", async () => {
    const binding = fixture.bound();
    fixture.ownerCatalog(binding).beginTrim({
      source: { ino: "900", birthNs: "9001", mount: HOME_MOUNT }, capturedBytes: 200, capturedRevision: "r1", cutOffset: 100, maxBytes: 80,
      leaseGeneration: currentSpendLedgerOwnerGeneration(), bootNonce: "t",
    });
    const totals = await archiveGet();
    const rows = await rowsGet(FIRST_AT, FIRST_AT + HOUR);
    for (const response of [totals, rows]) {
      expect(response.status).toBe(503);
      expect(response.retryAfter).not.toBeNull();
    }
    expect(fixture.durable(binding, catalog => catalog.pendingTrim()?.phase)).toBe("PREPARING");
  });

  test("a process without the lease reports a missing totals object pending and starts no build", async () => {
    const { binding, owner } = await attachedSegment();
    const missing = publishSegment(fixture, owner, { content: catalogRows(40, 40) });
    fixture.lease!.release();
    for (let request = 0; request < 2; request++) {
      expect((await archiveGet()).body).toMatchObject({ complete: false, summary: null, coverage: { pending: true, pendingSegments: [segmentName(missing.segmentId)], failed: [] } });
    }
    expect(readdirSync(fixture.storeDir).filter(name => name.startsWith("totals-"))).toHaveLength(1);
    expect(fixture.durable(binding, catalog => catalog.totalsRecords().filter(record => record.phase !== "attached"))).toEqual([]);
  });
});

/** The base revision's answers for one 40-row legacy segment (rows archive-0 to archive-39, 7 minutes apart from 08:30), captured by running it there. */
const LEGACY_ALPHA = {
  requests: 20, attemptCount: 20, inputTokens: 2380, outputTokens: 240, cacheReadInputTokens: 20, cacheCreationInputTokens: 0, totalTokens: 2620,
  estimatedCostUsd: 0, pricedRequests: 0, unpricedRequests: 20, unmeteredRequests: 0,
};
const LEGACY_ALL = { ...LEGACY_ALPHA, requests: 40, attemptCount: 40, inputTokens: 4780, outputTokens: 480, cacheReadInputTokens: 39, cacheCreationInputTokens: 20, totalTokens: 5260, unpricedRequests: 40 };
const LEGACY_ALPHA_HOURS = [
  ["2026-11-01T08:00:00.000Z", 3, 342], ["2026-11-01T09:00:00.000Z", 4, 482], ["2026-11-01T10:00:00.000Z", 4, 516],
  ["2026-11-01T11:00:00.000Z", 4, 550], ["2026-11-01T12:00:00.000Z", 5, 730],
];
const LEGACY_SEGMENT = "2026-11-01T08-30-00.000Z_501-15174.jsonl";

async function legacySegment(directory = fixture.archiveDir): Promise<string> {
  const path = writeSegment(directory, "501", jsonl(archiveRows(40)));
  await writeArchiveTotals(path);
  return path;
}

async function expectLegacyAnswers(): Promise<void> {
  const totals = await archiveGet("&provider=alpha");
  expect(totals.status).toBe(200);
  expect(totals.body).toMatchObject({
    complete: true, attribution: "per-attempt", summary: LEGACY_ALPHA,
    coverage: {
      earliestRowAt: "2026-11-01T08:30:00.000Z", latestRowAt: "2026-11-01T13:03:00.000Z", segments: 1, pending: false, pendingSegments: [], failed: [], inexact: [],
      unpricedBreakdowns: [], ambiguousSegments: [], duplicateSegments: 0, missingSegments: [], unparsableRows: 0, capped: false, liveLedgerSince: null,
    },
  });
  expect(totals.body.byHour!.map(hour => [hour.key, hour.requests, hour.totalTokens])).toEqual(LEGACY_ALPHA_HOURS);
  expect((await archiveGet()).body.summary).toEqual(LEGACY_ALL);
  const rows = await rowsGet(FIRST_AT, FIRST_AT + 3 * HOUR);
  expect(rows.status).toBe(200);
  expect(rows.body).toMatchObject({
    endedBy: "window-end", incomplete: false,
    coverage: { segments: [{ segment: LEGACY_SEGMENT, fromByte: 0, endedBy: "segment-end" }], pending: false, ambiguousSegments: [], duplicateSegments: 0, liveLedgerSince: null },
  });
  expect(rows.body.entries.map(entry => entry.requestId)).toEqual(Array.from({ length: 26 }, (_, at) => `archive-${at}`));
}

trimDescribe("a home with no archive binding", () => {
  test("answers both routes with the values the base revision gave", async () => {
    await legacySegment();
    await expectLegacyAnswers();
  });

  test("answers the same when its archive directory is a link to a readable directory", async () => {
    const real = join(fixture.home, "elsewhere");
    rmdirSync(fixture.archiveDir);
    mkdirSync(real);
    symlinkSync(real, fixture.archiveDir);
    await legacySegment();
    await expectLegacyAnswers();
  });
});

trimDescribe("a bound home with no published segment reads its legacy sidecars as an unbound home does", () => {
  test("both sidecar files are checked on every request, so a sidecar rewritten in place is not served from a finished fold", async () => {
    fixture.bound();
    const sidecar = archiveTotalsPath(await legacySegment());
    expect((await archiveGet()).body.complete).toBe(true);
    writeFileSync(sidecar, " ".repeat(statSync(sidecar).size));
    expect((await archiveGet()).body).toMatchObject({ complete: false, summary: null, coverage: { pendingSegments: [LEGACY_SEGMENT] } });
  });

  test("a sidecar that cannot be read for a moment is not remembered as the answer", async () => {
    fixture.bound();
    const sidecar = archiveTotalsPath(await legacySegment());
    chmodSync(sidecar, 0o000);
    expect((await archiveGet()).body).toMatchObject({ complete: false, summary: null });
    chmodSync(sidecar, 0o600);
    expect((await archiveGet()).body).toMatchObject({ complete: true, summary: LEGACY_ALL });
  });
});

trimDescribe("a catalog segment beside a legacy one", () => {
  test("answers from the legacy sidecar as it is now, never from an earlier request", async () => {
    stageCatalogLedger(fixture);
    const id = await trimOnce(fixture);
    await attachTotals(fixture, id);
    // Legacy rows end before the catalog's first row, so neither segment is a copy of the other.
    const earlier = FIRST_AT - 30 * HOUR;
    const legacy = writeSegment(fixture.archiveDir, "777", jsonl(archiveRows(10).map((row, at) => ({ ...row, timestamp: earlier + at * 60_000 }))), new Date(earlier).toISOString().replaceAll(":", "-"));
    await writeArchiveTotals(legacy);
    const sidecar = archiveTotalsPath(legacy);
    const since = { since: FIRST_AT - 48 * HOUR, until: WINDOW.until };
    let warm = await archiveGet("", since);
    for (let attempt = 0; attempt < 40 && !warm.body.complete; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      warm = await archiveGet("", since);
    }
    expect(warm.body).toMatchObject({ complete: true });
    writeFileSync(sidecar, " ".repeat(statSync(sidecar).size));
    expect((await archiveGet("", since)).body).toMatchObject({ complete: false, summary: null });
  }, 90_000);
});

/**
 * A trimmed catalog segment beside two legacy ones, all in one window and all counted. The later legacy sidecar
 * is then swapped for a FIFO, so a request that reaches it stays suspended inside its read until the test opens the FIFO.
 */
async function mixedHomeWithSuspendableSidecar(): Promise<{ early: string; late: string; fifo: string; since: { since: number; until: number }; release: (waiting: Array<Promise<unknown>>) => Promise<void>; restore: () => Promise<void> }> {
  stageCatalogLedger(fixture);
  await attachTotals(fixture, await trimOnce(fixture));
  const legacy = async (ino: string, at: number): Promise<string> => {
    const path = writeSegment(fixture.archiveDir, ino, jsonl(archiveRows(10).map((row, index) => ({ ...row, timestamp: at + index * 60_000 }))), new Date(at).toISOString().replaceAll(":", "-"));
    await writeArchiveTotals(path);
    return path;
  };
  const early = await legacy("777", FIRST_AT - 30 * HOUR);
  const late = await legacy("778", FIRST_AT - 20 * HOUR);
  const since = { since: FIRST_AT - 48 * HOUR, until: WINDOW.until };
  let warm = await archiveGet("", since);
  for (let attempt = 0; attempt < 40 && !warm.body.complete; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    warm = await archiveGet("", since);
  }
  expect(warm.body.complete).toBe(true);
  const fifo = archiveTotalsPath(late);
  unlinkSync(fifo);
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  return {
    early, late, fifo, since,
    // Each open of the write end releases the readers waiting at that moment; one that arrives later needs another.
    release: async waiting => {
      let done = false;
      void Promise.allSettled(waiting).then(() => { done = true; });
      while (!done) {
        await (await openAsync(fifo, "w")).close();
        await settle(100);
      }
    },
    restore: async () => { unlinkSync(fifo); await writeArchiveTotals(late); },
  };
}
const settle = (ms = 600): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

trimDescribe("a mixed fold's legacy contributions are checked last", () => {
  test("a legacy sidecar rewritten in place while the request waits on a later one is the retryable 503, never a complete answer", async () => {
    const home = await mixedHomeWithSuspendableSidecar();
    const request = archiveGet("", home.since);
    await settle();
    const sidecar = archiveTotalsPath(home.early);
    writeFileSync(sidecar, " ".repeat(statSync(sidecar).size));
    await home.release([request]);
    const response = await request;
    expect(response.status).toBe(503);
    expect(response.retryAfter).not.toBeNull();
    await home.restore();
  }, 60_000);
});

trimDescribe("catalog folds are admitted two at a time", () => {
  test("a third request is the retryable 503 while two run, and the next one completes once they end", async () => {
    const home = await mixedHomeWithSuspendableSidecar();
    const running = [archiveGet("", home.since), archiveGet("", home.since)];
    await settle();
    const third = await archiveGet("", home.since);
    expect(third.status).toBe(503);
    expect(third.retryAfter).not.toBeNull();
    await home.release(running);
    await Promise.all(running);
    await home.restore();
    expect((await archiveGet("", home.since)).status).toBe(200);
  }, 60_000);

  test("an abandoned request ends at its next segment and leaves both slots free", async () => {
    const home = await mixedHomeWithSuspendableSidecar();
    const abandoned = new AbortController();
    const running = [archiveGet("", home.since, abandoned.signal), archiveGet("", home.since)];
    await settle();
    abandoned.abort();
    await home.release(running);
    await Promise.all(running.map(request => request.catch(() => undefined)));
    await home.restore();
    const both = await Promise.all([archiveGet("", home.since), archiveGet("", home.since)]);
    expect(both.map(response => response.status)).toEqual([200, 200]);
  }, 60_000);
});

trimDescribe("catalog reads keep nothing of a fold and finish in one request", () => {
  test("nine distinct queries asked one after another each complete in their first response", async () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const contents = Array.from({ length: 6 }, (_, index) => catalogRows(index * 40, 40));
    for (const content of contents) await attachTotals(fixture, publishSegment(fixture, owner, { content }).segmentId);
    for (let at = 0; at < 9; at++) {
      const window = { since: WINDOW.since + at * HOUR, until: WINDOW.until };
      const { body } = await archiveGet("", window);
      expect(body.complete).toBe(true);
      expectFigures(body.summary, oracle(contents, window.since, window.until).summary);
    }
  }, 90_000);

  test("a rows window over 69 short segments is complete in one request", async () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const contents = Array.from({ length: 69 }, (_, index) => catalogRows(index * 2, 2));
    for (const content of contents) await attachTotals(fixture, publishSegment(fixture, owner, { content }).segmentId);
    const rows = await rowsGet(FIRST_AT, FIRST_AT + 6 * HOUR);
    expect(rows.body).toMatchObject({ incomplete: false, coverage: { pending: false, failed: [] } });
    expect(rows.body.entries.map(entry => entry.requestId)).toEqual(idsOf(contents, FIRST_AT, FIRST_AT + 6 * HOUR));
    expect(rows.body.entries.length).toBeGreaterThan(40);
  }, 120_000);

  test("a segment whose totals are not attached answers pending, and the next request after they are attached is complete", async () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const content = catalogRows(0, 40);
    const raw = publishSegment(fixture, owner, { content });
    fixture.lease!.release();
    expect((await archiveGet()).body).toMatchObject({ complete: false, summary: null, coverage: { pending: true, pendingSegments: [segmentName(raw.segmentId)], failed: [] } });
    await attachTotals(fixture, raw.segmentId);
    const { body } = await archiveGet();
    expect(body.complete).toBe(true);
    expectFigures(body.summary, oracle([content], WINDOW.since, WINDOW.until).summary);
  });

  test("a segment holding a row whose live projection counts tokens no attempt sums declines a provider filter and answers unfiltered", async () => {
    const row = {
      requestId: "req-nonadditive", timestamp: FIRST_AT, status: 200, durationMs: 100, usageStatus: "reported", client: "codex_cli",
      provider: "combo", model: "team-combo", requestedModel: "team-combo", usage: { inputTokens: 5, outputTokens: 1 },
      attempts: [
        attempt(1, { provider: "openai", model: "gpt-5.5", usage: { inputTokens: 6, outputTokens: 4 } }),
        attempt(2, { provider: "openai", model: "gpt-5.5", status: 429, usageStatus: "unreported", totalTokens: 20 }),
        attempt(3, { provider: "anthropic", model: "claude-3-haiku-20240307", usage: { inputTokens: 5, outputTokens: 1 } }),
      ],
    };
    const content = `${JSON.stringify(row)}\n`;
    await attachTotals(fixture, publishSegment(fixture, fixture.ownerCatalog(fixture.bound()), { content }).segmentId);
    expect((await archiveGet("&provider=openai")).body).toMatchObject({ complete: false, summary: null, coverage: { inexact: [{ reason: "non-additive-rows" }] } });
    const everything = await archiveGet();
    expect(everything.body.complete).toBe(true);
    expectFigures(everything.body.summary, oracle([content], WINDOW.since, WINDOW.until).summary);
  });
});

trimDescribe("one request whose attempts span three providers and two models", () => {
  test("every provider, model and provider-with-model filter equals the live rules, and an account filter that selects part of it declines", async () => {
    const final = { provider: "openai", model: "gpt-5.5", usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 2 }, accountLogLabel: "p0a1b2c" };
    const row = {
      requestId: "req-three", timestamp: FIRST_AT, status: 200, durationMs: 100, usageStatus: "reported", client: "codex_cli",
      provider: "combo", model: "team-combo", requestedModel: "team-combo", usage: final.usage,
      attempts: [
        attempt(1, { provider: "deepseek", model: "gpt-5.5", status: 429, usageStatus: "unreported" }),
        attempt(2, { provider: "anthropic", model: "no-such-model-x", usage: { inputTokens: 50, outputTokens: 5 } }),
        attempt(3, final),
      ],
    };
    const content = `${JSON.stringify(row)}\n`;
    await attachTotals(fixture, publishSegment(fixture, fixture.ownerCatalog(fixture.bound()), { content }).segmentId);
    const shapes: Array<[string, { provider?: string; model?: string }]> = [
      ["", {}], ["&provider=deepseek", { provider: "deepseek" }], ["&provider=anthropic", { provider: "anthropic" }], ["&provider=openai", { provider: "openai" }],
      ["&model=gpt-5.5", { model: "gpt-5.5" }], ["&model=no-such-model-x", { model: "no-such-model-x" }],
      ["&provider=openai&model=gpt-5.5", { provider: "openai", model: "gpt-5.5" }], ["&provider=deepseek&model=gpt-5.5", { provider: "deepseek", model: "gpt-5.5" }],
    ];
    for (const [query, filter] of shapes) {
      const { body } = await archiveGet(query);
      const expected = oracle([content], WINDOW.since, WINDOW.until, filter);
      expect(body.complete).toBe(true);
      expectFigures(body.summary, expected.summary, expected.pricing);
      expectByHour(body.byHour, expected);
    }
    expect((await archiveGet("&account=p0a1b2c")).body).toMatchObject({ complete: false, summary: null });
  }, 60_000);
});

const catalogEntries = async () => (await readArchiveListing()).segments.filter(entry => entry.catalog);
const attachedIds = (binding: BoundArchiveBinding): string[] =>
  fixture.durable(binding, catalog => catalog.totalsRecords().filter(record => record.phase === "attached").map(record => record.segmentId));

trimDescribe("totals builds of a catalog segment", () => {
  test("a failed build is queued again only after its delay, which doubles, and a success attaches", async () => {
    let now = 1_000_000;
    setCatalogBuildClockForTests(() => now);
    try {
      const binding = fixture.bound();
      const raw = publishSegment(fixture, fixture.ownerCatalog(binding), { content: catalogRows(0, 40) });
      // A worker that cannot start fails the build the way a full disk would: the segment stays as it was.
      const broken = (): Worker => { throw new Error("no worker"); };
      expect(await queueCatalogTotals(await catalogEntries(), { spawn: broken })).toBeGreaterThan(0);
      expect((await archiveGet()).body).toMatchObject({ complete: false, coverage: { failed: [{ segment: segmentName(raw.segmentId) }] } });
      now += 59_000;
      await queueCatalogTotals(await catalogEntries(), { spawn: testWorker });
      expect(attachedIds(binding)).toEqual([]);
      expect((await archiveGet()).body.coverage.failed).toHaveLength(1);
      now += 2_000;
      await queueCatalogTotals(await catalogEntries(), { spawn: testWorker });
      expect(attachedIds(binding)).toEqual([raw.segmentId]);
      expect(entryBuildFailure((await catalogEntries())[0]!)).toBeUndefined();
      expect((await archiveGet()).body.complete).toBe(true);
    } finally {
      setCatalogBuildClockForTests(null);
    }
  });

  test("a batch that joins one already running for other segments still builds its own", async () => {
    const binding = fixture.bound();
    const owner = fixture.ownerCatalog(binding);
    for (let index = 0; index < 2; index++) publishSegment(fixture, owner, { content: catalogRows(index * 40, 40) });
    const [first, second] = await catalogEntries();
    const running = queueCatalogTotals([first!], { spawn: testWorker });
    const joined = queueCatalogTotals([first!, second!], { spawn: testWorker });
    expect(await joined).toBe(0);
    await running;
    expect(attachedIds(binding).sort()).toEqual([first!.catalog!.raw.segmentId, second!.catalog!.raw.segmentId].sort());
  });
});

trimDescribe("a published segment whose raw file is gone", () => {
  test("with no totals attached is a failed segment, not a pending one", async () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    const raw = publishSegment(fixture, owner, { content: catalogRows(0, 40) });
    fixture.lease!.release();
    unlinkSync(join(fixture.storeDir, segmentName(raw.segmentId)));
    expect((await archiveGet()).body).toMatchObject({ complete: false, ...failed(raw.segmentId, "segment-changed") });
  });
});

trimDescribe("a catalog that cannot be read", () => {
  test("answers 500 archive_catalog_unavailable without Retry-After or a path, in both routes", async () => {
    fixture.bound();
    const swap = join(fixture.home, "damaged.tmp");
    writeFileSync(swap, "not a database");
    renameSync(swap, fixture.catalogPath);
    for (const response of [await archiveGet(), await rowsGet(FIRST_AT, FIRST_AT + HOUR)]) {
      expect(response.status).toBe(500);
      expect(response.retryAfter).toBeNull();
      expect(response.body).toEqual({ error: { code: "archive_catalog_unavailable", message: "the usage archive catalog cannot be read" } });
      expect(response.text).not.toContain(fixture.home);
    }
  });
});
