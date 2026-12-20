/**
 * A trim replaces `usage.jsonl` with a smaller file and installs a cutover for the home. A cache build that
 * started on the retired file may finish after that, and a warm cache may be asked again: neither may hand a
 * reader counts of rows the ledger no longer holds. Every case here replaces the ledger on disk and installs the
 * cutover in the middle of the read it is about, then reads what a consumer sees.
 */
import { appendRows, catalogRows, getJson, refillCatalogLedger, stageCatalogLedger, trimOnce } from "../helpers/usage-catalog-http";
import { TrimHome, trimDescribe, trimTest } from "../helpers/trim-home";
import { deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { clearHealthHistoryCacheForTests, healthEvidenceForCandidate } from "../../src/routing/health";
import * as apiKeyUsageModule from "../../src/server/management/api-key-usage";
import { clearApiKeyUsageCacheForTests, readApiKeyUsageRollup } from "../../src/server/management/api-key-usage";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  addFinalRequestLog,
  clearRequestLogsForTests,
  getRequestLogEntries,
  hydrateLocatedRequestLogs,
  hydrateRequestLogsFromDisk,
  requestLogRetainedStoreSnapshot,
} from "../../src/server/request-log";
import { getUsageAggregate, resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import * as aggregateCacheModule from "../../src/server/management/usage-aggregate-cache";
import { getUsageSummaryCacheEntry, resetUsageSummaryCacheForTests, setUsageSummaryCacheEntry } from "../../src/server/management/usage-summary-cache";
import { getUsageSourceFacets, resetUsageSourceFacetsForTests } from "../../src/server/management/usage-source-facets";
import type { OcxConfig } from "../../src/types";
import * as archiveQueryModule from "../../src/usage/archive-query";
import { resetUsageColdRebuildForTests, settleUsageColdRebuildForTests, UsageColdReadPendingError } from "../../src/usage/cold-rebuild-slot";
import { resetFailureProjectionCacheForTests, getFailureProjection } from "../../src/usage/failure-projection-cache";
import * as filterIndexModule from "../../src/usage/filter-index";
import { markLedgerCutoverInFlight, publishLedgerCutover, type LedgerCutover } from "../../src/usage/ledger-publication";
import * as publicationModule from "../../src/usage/ledger-publication";
import * as scannerModule from "../../src/usage/ledger-scanner";
import * as logModule from "../../src/usage/log";
import { resetUsageReadCacheForTests, type PersistedUsageEntry } from "../../src/usage/log";
import { refreshUserCostOverlays } from "../../src/usage/user-cost-overlays";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const NOW = Date.parse("2026-09-01T10:00:00.000Z");
const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };

let home = "";
let previousHome: string | undefined;
let installedEpoch = 0;
const ledger = (): string => join(home, "usage.jsonl");

function row(requestId: string, over: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return {
    requestId, timestamp: NOW - 1_000, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 1,
    usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, totalTokens: 2, ...over,
  };
}
const lines = (prefix: string, count: number, over: Partial<PersistedUsageEntry> = {}): string =>
  Array.from({ length: count }, (_, index) => `${JSON.stringify(row(`${prefix}-${index}`, over))}\n`).join("");

/** Installs a cutover for the ledger that is on disk now, as a resolution does for a file already replaced. */
function installCutover(trimmedPrefixBytes?: number): void {
  const stat = statSync(ledger(), { bigint: true });
  installedEpoch += 1;
  publishLedgerCutover({
    home, configuredHome: home,
    publication: { epoch: installedEpoch, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: { root: "/", source: "test", fsType: "test" } }, trimmedPrefixBytes },
  });
}

/** What a trim does to every reader: a new file holding fewer rows replaces the ledger, then the cutover is installed. */
function cutOver(successor: string, trimmedPrefixBytes?: number): void {
  writeFileSync(`${ledger()}.next`, successor);
  renameSync(`${ledger()}.next`, ledger());
  installCutover(trimmedPrefixBytes);
}

/** Runs the real scan, then cuts over before the caller learns the scan finished: its rows are the retired file's. */
function cutOverAfterScan(successor: string): void {
  const realScan = scannerModule.scanUsageLedgerCooperatively;
  spyOn(scannerModule, "scanUsageLedgerCooperatively").mockImplementationOnce(async options => {
    const scanned = await realScan(options);
    cutOver(successor);
    return scanned;
  });
}

const requests = (result: Awaited<ReturnType<typeof getUsageAggregate>>): number => result.accumulator.summarize("all", NOW).summary.requests;

async function managementGet(path: string): Promise<{ status: number; retryAfter: string | null; body: { error?: string | { code: string }; summary?: { requests: number } } }> {
  const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
  const response = await handleManagementAPI(req, new URL(req.url), config, {});
  if (!response) throw new Error(`no management route for ${path}`);
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.json() };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-publication-caches-"));
  process.env.OPENCODEX_HOME = home;
  installedEpoch = 0;
  resetUsageAggregateCacheForTests();
  resetUsageSourceFacetsForTests();
  resetUsageSummaryCacheForTests();
  resetUsageReadCacheForTests();
  resetUsageColdRebuildForTests();
  resetFailureProjectionCacheForTests();
  clearApiKeyUsageCacheForTests();
  clearHealthHistoryCacheForTests();
  clearRequestLogsForTests();
  closeRequestHistoryIndex();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
});

afterEach(async () => {
  spyOn(scannerModule, "scanUsageLedgerCooperatively").mockRestore();
  spyOn(filterIndexModule, "readUsageFilterCandidates").mockRestore();
  await settleUsageColdRebuildForTests();
  resetUsageColdRebuildForTests();
  closeRequestHistoryIndex();
  clearRequestLogsForTests();
  // A filtered build leaves the index's reclaim and restage refresh running behind it; they hold the index open, so they end before the reader is closed and the home removed.
  await settleBackgroundWork();
  resetUsageAggregateCacheForTests();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("held summaries and completed scans cannot cross cutover", () => {
  test("a base scan that finished on the retired file is redone on the successor before anything is published", async () => {
    writeFileSync(ledger(), lines("old", 40));
    cutOverAfterScan(lines("new", 5));

    expect(requests(await getUsageAggregate({ now: NOW }))).toBe(5);
    // What was retained is the successor's answer, not the retired scan's.
    expect(requests(await getUsageAggregate({ now: NOW }))).toBe(5);
  });

  test("a retired background result cannot publish a held summary", async () => {
    writeFileSync(ledger(), lines("rows", 40));
    const realCache = apiKeyUsageModule.cacheApiKeyUsageFromRollup;
    // The build has already proved the file and published its aggregate; the publication advances before the
    // build's owner is told, and the file's revision never moves, so only the publication can refuse the result.
    const held = spyOn(apiKeyUsageModule, "cacheApiKeyUsageFromRollup").mockImplementationOnce((...args) => {
      realCache(...args);
      installCutover();
    });
    try {
      expect((await managementGet("/api/usage?range=all")).status).toBe(503);
      await settleUsageColdRebuildForTests();
    } finally {
      held.mockRestore();
    }

    // Nothing the retired build produced answers the retry: it starts the successor's own build.
    const retry = await managementGet("/api/usage?range=all");
    expect(retry.status).toBe(503);
    expect(retry.body.error).toBe("usage_rebuilding");
    await settleUsageColdRebuildForTests();
    const report = await managementGet("/api/usage?range=all");
    expect(report.status).toBe(200);
    expect(report.body.summary?.requests).toBe(40);
  });

  test("a dated summary is not served for a read that was held across a cutover", async () => {
    writeFileSync(ledger(), lines("old", 40));
    expect((await managementGet("/api/usage?range=all")).status).toBe(503);
    await settleUsageColdRebuildForTests();
    const warm = await managementGet("/api/usage?range=all");
    expect(warm.body.summary?.requests).toBe(40);
    // The cached summary is still valid for the file but no longer fresh, so a rebuild's pending answer would serve it dated.
    const cached = getUsageSummaryCacheEntry("all:all");
    if (!cached) throw new Error("the warm read cached no summary");
    setUsageSummaryCacheEntry("all:all", { ...cached, freshUntil: 0 });

    const held = spyOn(aggregateCacheModule, "getUsageAggregate").mockImplementationOnce(async () => {
      cutOver(lines("new", 5));
      throw new UsageColdReadPendingError("running");
    });
    try {
      const crossed = await managementGet("/api/usage?range=all");
      expect(crossed.status).toBe(503);
      expect(crossed.body.error).toBe("usage_rebuilding");
    } finally {
      held.mockRestore();
    }

    let retry = await managementGet("/api/usage?range=all");
    if (retry.status === 503) {
      await settleUsageColdRebuildForTests();
      retry = await managementGet("/api/usage?range=all");
    }
    expect(retry.status).toBe(200);
    expect(retry.body.summary?.requests).toBe(5);
  });
});

describe("a remembered failure belongs only to its starting publication", () => {
  // Each route's cold build fails where it first reads the ledger: the base build in the scanner, the filtered one in the index.
  const routes = [
    ["base", "/api/usage?range=all", (failure: () => Promise<never>) => spyOn(scannerModule, "scanUsageLedgerCooperatively").mockImplementationOnce(failure)],
    ["filtered", "/api/usage?range=all&provider=openai", (failure: () => Promise<never>) => spyOn(filterIndexModule, "readUsageFilterCandidates").mockImplementationOnce(failure)],
  ] as const;

  for (const [name, path, failNextBuild] of routes) {
    test(`the ${name} aggregate keeps a real failure as read_failed on its own publication and rebuilds after a cutover`, async () => {
      writeFileSync(ledger(), lines("old", 40));
      installCutover();
      failNextBuild(async () => { throw new Error("disk read failed"); });

      expect((await managementGet(path)).status).toBe(503);
      await settleUsageColdRebuildForTests();
      const failed = await managementGet(path);
      expect(failed.status).toBe(500);
      expect(failed.body.error).toBe("read_failed");

      cutOver(lines("new", 5));
      const crossed = await managementGet(path);
      expect(crossed.status).not.toBe(500);
      await settleUsageColdRebuildForTests();
      const converged = await managementGet(path);
      expect(converged.status).toBe(200);
      expect(converged.body.summary?.requests).toBe(5);
    });

    test(`a ${name} build that failed after a cutover began is not the successor's failure`, async () => {
      writeFileSync(ledger(), lines("old", 40));
      const fail = async (): Promise<never> => {
        cutOver(lines("new", 5));
        throw new Error("disk read failed");
      };
      failNextBuild(fail);

      expect((await managementGet(path)).status).toBe(503);
      await settleUsageColdRebuildForTests();
      const retry = await managementGet(path);
      expect(retry.status).not.toBe(500);
      await settleUsageColdRebuildForTests();
      const converged = await managementGet(path);
      expect(converged.status).toBe(200);
      expect(converged.body.summary?.requests).toBe(5);
    });
  }
});

describe("warm readers stop serving retired rows", () => {
  test("routing health does not serve evidence read from the retired ledger within its cache lifetime", () => {
    const at = Date.now() - 60_000;
    writeFileSync(ledger(), lines("old", 23, { provider: "a", model: "m1", timestamp: at }));
    const input = { provider: "a", model: "m1", now: Date.now() };
    expect(healthEvidenceForCandidate(input).sampleCount).toBe(23);

    cutOver(lines("new", 3, { provider: "b", model: "m2", timestamp: at }));

    expect(healthEvidenceForCandidate(input).sampleCount).toBeUndefined();
  });

  test("the Logs ring drops the rows the cumulative cut moved to the archive and keeps the rest, landed or not", () => {
    const imported = Array.from({ length: 3 }, (_, index) => ({ entry: row(`old-${index}`), endOffset: (index + 1) * 100 }));
    expect(hydrateLocatedRequestLogs(imported)).toBe(3);
    addFinalRequestLog("live-1", Date.now(), { provider: "openai", model: "gpt-5.5" }, 200, { closeReason: "non_stream" });
    expect(getRequestLogEntries().map(entry => entry.requestId)).toEqual(["old-0", "old-1", "old-2", "live-1"]);

    cutOver(lines("new", 1), 200);

    expect(getRequestLogEntries().map(entry => entry.requestId)).toEqual(["old-2", "live-1"]);
    expect(requestLogRetainedStoreSnapshot().count).toBe(2);
  });

  test("rows hydrated without ledger offsets are never judged by a cutover", () => {
    expect(hydrateRequestLogsFromDisk(() => [row("old-0"), row("old-1")])).toBe(2);

    cutOver(lines("new", 1), 1_000_000);

    expect(getRequestLogEntries().map(entry => entry.requestId)).toEqual(["old-0", "old-1"]);
  });

  trimTest("a key rollup scan the scanner rejects after a cutover is redone, never recorded as a failure", async () => {
    const keyed = { admissionKind: "configured", apiKeyId: "key-a" } as const;
    writeFileSync(ledger(), lines("old", 40, keyed));
    const realScan = scannerModule.scanUsageLedgerCooperatively;
    let after: ReturnType<typeof readApiKeyUsageRollup> | undefined;
    // The real scan reads the last retired row, then the ledger is replaced before the scan's final identity check.
    spyOn(scannerModule, "scanUsageLedgerCooperatively").mockImplementationOnce(options => realScan({
      ...options,
      onEntry: (entry, rowStart) => {
        options.onEntry(entry, rowStart);
        if (entry.requestId !== "old-39") return;
        cutOver(lines("new", 5, keyed));
        after = readApiKeyUsageRollup(["key-a"], undefined, "background");
      },
    }));

    expect(await readApiKeyUsageRollup(["key-a"], undefined, "background")).toEqual({ status: "pending" });
    await settleUsageColdRebuildForTests();
    expect(await after).toEqual({ status: "pending" });

    const retry = await readApiKeyUsageRollup(["key-a"], undefined, "background");
    if (retry.status !== "completed") throw new Error(`expected a completed rollup, got ${retry.status}`);
    expect(retry.snapshot.rollup.get("key-a")).toMatchObject({ totalRequests: 5 });
  });

  test("a failure projection scan that finished on the retired file is redone on the successor", async () => {
    const failing = { status: 502, usageStatus: "unreported", usage: undefined, totalTokens: undefined, failureCause: "upstream-fault" } as const;
    writeFileSync(ledger(), lines("old", 7, failing));
    cutOverAfterScan(lines("new", 2, failing));

    const projection = await getFailureProjection();

    expect(projection.groups.reduce((sum, group) => sum + group.count, 0)).toBe(2);
  });

  test("picker facets folded while a cutover was installed are not retained", async () => {
    const at = Date.now() - 60_000;
    const source = { client: "all" as const, device: { kind: "all" as const } };
    const total = (facets: ReturnType<typeof getUsageSourceFacets>): number | undefined =>
      facets.devices.find(device => device.device.kind === "all")?.requests;
    // The ledger on disk is already the successor, so only the installed cutover separates the fold from a valid answer.
    writeFileSync(ledger(), lines("rows", 3, { timestamp: at, client: "codex_cli" }));
    const realRead = filterIndexModule.readUsageFilterCandidates;
    const read = spyOn(filterIndexModule, "readUsageFilterCandidates").mockImplementationOnce(async query => {
      const candidates = await realRead(query);
      if (!candidates) return candidates;
      const nextRows = candidates.nextIndexedRows;
      // The cutover is installed right after the last page, so the fold completes under a newer publication than it began.
      candidates.nextIndexedRows = () => {
        const page = nextRows();
        if (page.done) installCutover();
        return page;
      };
      return candidates;
    });
    try {
      expect(() => getUsageSourceFacets(source, [])).toThrow(UsageColdReadPendingError);
      await settleUsageColdRebuildForTests();
      // Nothing the retired fold produced answers: the file did not change, so only the commit check can refuse it.
      expect(() => getUsageSourceFacets(source, [])).toThrow(UsageColdReadPendingError);
      await settleUsageColdRebuildForTests();
      expect(total(getUsageSourceFacets(source, []))).toBe(3);
    } finally {
      read.mockRestore();
    }
  });

  test("the timeline answers a retryable 503 for a fold that crossed a cutover, then the successor's models", async () => {
    const at = Date.now() - 60_000;
    const get = async (): Promise<{ status: number; body: { error?: string; availableModels?: string[] } }> => {
      const req = new ManagementRequest("http://localhost/api/usage/timeline?hours=6", { method: "GET" });
      const response = await handleManagementAPI(req, new URL(req.url), config, {});
      if (!response) throw new Error("no timeline route");
      return { status: response.status, body: await response.json() };
    };
    writeFileSync(ledger(), lines("old", 3, { timestamp: at, model: "retired-model", totalTokens: 7 }));
    const warm = await get();
    expect(warm.body.availableModels?.some(id => id.includes("retired-model"))).toBe(true);

    cutOver(lines("new", 1, { timestamp: at, model: "kept-model", totalTokens: 7 }));
    // A read begun before the cutover finishes after it: the cached fold of the retired file must not be served.
    const retry = await get();
    expect(retry.body.availableModels?.some(id => id.includes("retired-model")) ?? false).toBe(false);
    expect(retry.body.availableModels?.some(id => id.includes("kept-model"))).toBe(true);
  });

  trimTest("the text reader itself rejects a crossed publication", async () => {
    writeFileSync(ledger(), lines("old", 1_500));
    // The parser yields after its first thousand rows; the call returns there with the rest of the file unparsed.
    const retired = logModule.readUsageSnapshotForManagement();
    const retiredOutcome = retired.then(snapshot => ({ snapshot }), (error: unknown) => ({ error }));
    cutOver(lines("new", 5));

    const outcome = await retiredOutcome;
    if (!("error" in outcome)) throw new Error("the retired read resolved");
    expect((outcome.error as Error).message).toBe("usage log changed while it was being read");
    const fresh = await logModule.readUsageSnapshotForManagement();
    expect(fresh.entries.map(entry => entry.requestId)).toEqual(Array.from({ length: 5 }, (_, index) => `new-${index}`));
  });

  test("a timeline read that crosses a cutover while its snapshot is read is a retryable 503", async () => {
    const at = Date.now() - 60_000;
    writeFileSync(ledger(), lines("old", 3, { timestamp: at, model: "retired-model", totalTokens: 7 }));
    const realRead = logModule.readUsageSnapshotForManagement;
    const held = spyOn(logModule, "readUsageSnapshotForManagement").mockImplementationOnce(async (...args) => {
      const snapshot = await realRead(...args);
      cutOver(lines("new", 1, { timestamp: at, model: "kept-model", totalTokens: 7 }));
      return snapshot;
    });
    const req = new ManagementRequest("http://localhost/api/usage/timeline?hours=6", { method: "GET" });
    const crossed = await handleManagementAPI(req, new URL(req.url), config, {});
    held.mockRestore();
    expect(crossed?.status).toBe(503);
    expect(((await crossed?.json()) as { error: string }).error).toBe("usage_rebuilding");

    const req2 = new ManagementRequest("http://localhost/api/usage/timeline?hours=6", { method: "GET" });
    const response = await handleManagementAPI(req2, new URL(req2.url), config, {});
    const models = ((await response?.json()) as { availableModels: string[] }).availableModels;
    expect(models.some(id => id.includes("kept-model"))).toBe(true);
    expect(models.some(id => id.includes("retired-model"))).toBe(false);
  });

  test("a key rollup scan that failed before the token was installed is not remembered once it is", async () => {
    const keyed = { admissionKind: "configured", apiKeyId: "key-a" } as const;
    writeFileSync(ledger(), lines("old", 40, keyed));
    const realScan = scannerModule.scanUsageLedgerCooperatively;
    // The file is replaced and the scanner rejects, and only afterwards does the coordinator install the token.
    spyOn(scannerModule, "scanUsageLedgerCooperatively").mockImplementationOnce(async options => {
      const scanned = await realScan(options);
      writeFileSync(`${ledger()}.next`, lines("new", 5, keyed));
      renameSync(`${ledger()}.next`, ledger());
      throw new scannerModule.UsageLedgerRebuildRequiredError("identity_mismatch");
    });

    expect(await readApiKeyUsageRollup(["key-a"], undefined, "background")).toEqual({ status: "pending" });
    await settleUsageColdRebuildForTests();
    installCutover();

    expect(await readApiKeyUsageRollup(["key-a"], undefined, "background")).toEqual({ status: "pending" });
    await settleUsageColdRebuildForTests();
    const done = await readApiKeyUsageRollup(["key-a"], undefined, "background");
    if (done.status !== "completed") throw new Error(`expected a completed rollup, got ${done.status}`);
    expect(done.snapshot.rollup.get("key-a")).toMatchObject({ totalRequests: 5 });
  });

  test("the listing itself rejects a crossed publication", async () => {
    writeFileSync(ledger(), lines("old", 3));
    mkdirSync(join(home, "usage-archive"), { recursive: true });
    // The listing has begun its directory stat and returned to the caller; the cutover lands inside it.
    const retired = archiveQueryModule.readArchiveListing();
    const retiredOutcome = retired.then(listing => ({ listing }), (error: unknown) => ({ error }));
    cutOver(lines("new", 1));

    const outcome = await retiredOutcome;
    if (!("error" in outcome)) throw new Error("the retired listing resolved");
    expect(outcome.error).toBeInstanceOf(scannerModule.UsageLedgerRebuildRequiredError);
    expect((await archiveQueryModule.readArchiveListing()).liveLedgerPresent).toBe(true);
  });

  trimTest("an archive answer that crossed a cutover is a retryable 503, never a retired head with a successor minimum", async () => {
    writeFileSync(ledger(), lines("old", 3));
    const window = "since=2026-08-01T00:00:00.000Z&until=2026-08-01T06:00:00.000Z";
    const realListing = archiveQueryModule.readArchiveListing;
    const crossing = async (...args: Parameters<typeof realListing>) => {
      const listing = await realListing(...args);
      cutOver(lines(`next-${installedEpoch}`, 1));
      return listing;
    };
    const listing = spyOn(archiveQueryModule, "readArchiveListing").mockImplementationOnce(crossing).mockImplementationOnce(crossing);
    try {
      const totals = await managementGet(`/api/usage/archive?${window}`);
      expect(totals.status).toBe(503);
      expect(totals.retryAfter).not.toBeNull();
      const rows = await managementGet(`/api/usage/archive/rows?${window}`);
      expect(rows.status).toBe(503);
      expect(rows.retryAfter).not.toBeNull();

      expect((await managementGet(`/api/usage/archive?${window}`)).status).toBe(200);
      expect((await managementGet(`/api/usage/archive/rows?${window}`)).status).toBe(200);
    } finally {
      listing.mockRestore();
    }
  });
});

for (const scenario of ["rebuild publication", "another cut", "rebuild publication after a read during the cutover"] as const) trimTest(`a dated bare summary ends at ${scenario}`, async () => {
  const cutAgain = scenario === "another cut";
  const fixture = new TrimHome();
  fixture.setup();
  const usage = () => getJson<{ summary: { requests: number }; generatedAt: number; snapshotAt?: string; retainedHistory?: { archiveRetentionDays: number } }>("/api/usage");
  let release = () => {};
  try {
    stageCatalogLedger(fixture);
    // Use recent rows even when this test runs outside the default report window.
    writeFileSync(fixture.ledger, lines("usage", 1400, { timestamp: Date.now(), model: "m".repeat(900) }));
    expect((await usage()).status).toBe(503);
    await settleUsageColdRebuildForTests();
    const warm = await usage();
    expect(warm.body.summary.requests).toBe(1400);
    // The successor is on disk before its token is installed; a read in that span must not cost the summary.
    const withheld: LedgerCutover[] = [];
    const publish = scenario.endsWith("cutover")
      ? spyOn(publicationModule, "publishLedgerCutover").mockImplementationOnce(change => { withheld.push(change); }) : undefined;
    await trimOnce(fixture);
    if (publish) {
      markLedgerCutoverInFlight(fixture.home, fixture.home, true);
      expect(await usage()).toMatchObject({ status: 503, body: { error: "usage_rebuilding" } });
      publish.mockRestore();
      publishLedgerCutover(withheld[0]!);
      markLedgerCutoverInFlight(fixture.home, fixture.home, false);
    }
    const realScan = scannerModule.scanUsageLedgerCooperatively;
    const gate = new Promise<void>(resolve => { release = resolve; });
    spyOn(scannerModule, "scanUsageLedgerCooperatively").mockImplementationOnce(async options => { await gate; return realScan(options); });
    const dated = await usage();
    expect(dated.status).toBe(200);
    expect(dated.body.snapshotAt).toBeString();
    expect(dated.body).toEqual({ ...warm.body, generatedAt: dated.body.generatedAt, snapshotAt: dated.body.snapshotAt, retainedHistory: dated.body.retainedHistory });
    expect((await getJson("/api/usage?provider=openai")).status).toBe(503);
    if (cutAgain) {
      await appendRows(2000, 800); await trimOnce(fixture);
      expect(await usage()).toMatchObject({ status: 503, body: { error: "usage_rebuilding" } });
    }
    release();
    await settleUsageColdRebuildForTests();
    if (cutAgain) { await usage(); await settleUsageColdRebuildForTests(); }
    const exact = await usage();
    expect(exact.status).toBe(200);
    expect(exact.body.snapshotAt).toBeUndefined();
    resetUsageAggregateCacheForTests(); resetUsageSummaryCacheForTests();
    expect((await usage()).status).toBe(503);
    await settleUsageColdRebuildForTests();
    const rebuilt = await usage();
    expect(rebuilt.body).toEqual({ ...exact.body, generatedAt: rebuilt.body.generatedAt });
  } finally {
    release(); await settleUsageColdRebuildForTests(); deactivateFencedLedgerAppends(); fixture.teardown();
  }
}, 30_000);

trimDescribe("the filter index carried across a real trim", () => {
  type Filtered = Awaited<ReturnType<typeof aggregateCacheModule.getFilteredUsageAggregate>>;
  const FILTERED = "/api/usage?range=all&provider=openai";
  /** One filtered aggregate, built in this call if it has to be: a pending answer only means another build held the slot. */
  async function filtered(): Promise<Filtered> {
    for (let attempt = 0; ; attempt += 1) {
      try { return await aggregateCacheModule.getFilteredUsageAggregate({ provider: "openai" }); } catch (error) {
        if (!(error instanceof UsageColdReadPendingError) || attempt > 4) throw error;
        await settleUsageColdRebuildForTests();
      }
    }
  }
  async function answered(path = FILTERED): Promise<{ status: number; body: { generatedAt: number } }> {
    for (let attempt = 0; ; attempt += 1) {
      const answer = await getJson<{ generatedAt: number }>(path);
      if (answer.status !== 503 || attempt > 4) return answer;
      await settleUsageColdRebuildForTests();
    }
  }
  /** What a process that never saw the old file answers: the index and every cache rebuilt from the successor alone. */
  async function fresh(fixture: TrimHome): Promise<{ aggregate: Filtered; body: { generatedAt: number } }> {
    await settleUsageColdRebuildForTests();
    await filterIndexModule.settleUsageFilterIndexReclaimForTests();
    resetUsageAggregateCacheForTests();
    resetUsageColdRebuildForTests();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${filterIndexModule.usageFilterIndexPath(fixture.home)}${suffix}`, { force: true });
    return { aggregate: await filtered(), body: (await answered()).body };
  }
  /** Runs `statement` on the home's index, bound to the published generation's numeric id. */
  function onPublished<T>(fixture: TrimHome, statement: (index: Database, generationId: number) => T): T {
    const index = new Database(filterIndexModule.usageFilterIndexPath(fixture.home));
    try {
      const published = index.query<{ id: number }, []>(
        "SELECT generation_id AS id FROM usage_filter_index_generations WHERE generation = (SELECT value FROM usage_filter_index_meta WHERE key = 'generation')",
      ).get();
      if (!published) throw new Error("the index publishes no registered generation");
      return statement(index, published.id);
    } finally { index.close(); }
  }
  const count = (index: Database, table: "usage_rows" | "usage_attributions", generationId: number): number =>
    index.query<{ rows: number }, [number]>(`SELECT COUNT(*) AS rows FROM ${table} WHERE generation_id = ?`).get(generationId)?.rows ?? -1;
  /** The parts of an aggregate, and of the index it read, that a fresh rebuild of the successor must reproduce exactly. */
  const exact = (result: Filtered, fixture: TrimHome) => ({
    summary: result.accumulator.summarize("all", NOW),
    usageIncomplete: result.usageIncomplete,
    usageInvalidRows: result.usageInvalidRows,
    indexedRows: result.filterIndex?.totalRows,
    tables: onPublished(fixture, (index, generationId) => [count(index, "usage_rows", generationId), count(index, "usage_attributions", generationId)]),
  });
  async function withTrimHome(run: (fixture: TrimHome) => Promise<void>, ledgerText?: string): Promise<void> {
    const fixture = new TrimHome();
    fixture.setup();
    try {
      stageCatalogLedger(fixture);
      if (ledgerText !== undefined) writeFileSync(fixture.ledger, ledgerText);
      await run(fixture);
    } finally {
      await settleUsageColdRebuildForTests();
      await filterIndexModule.settleUsageFilterIndexReclaimForTests();
      deactivateFencedLedgerAppends();
      fixture.teardown();
    }
  }

  test("a filtered answer after a trim reads only the rows the cut kept unindexed, and equals a fresh rebuild", () => withTrimHome(async fixture => {
    expect((await filtered()).filterIndex?.ingestPasses).toBe(1);
    // Rows the index has not seen yet when appends freeze, then rows written to the successor.
    await appendRows(1300, 40);
    await trimOnce(fixture);
    await appendRows(1340, 20);
    const carried = await filtered();
    expect(carried.filterIndex).toMatchObject({ ingestPasses: 1, ingestedRows: 60 });
    const carriedBody = (await answered()).body;
    // Index the refill before appending a short unread tail so the second trim keeps both kinds of row.
    const refillStart = 2000;
    const refillRows = await refillCatalogLedger(fixture, refillStart);
    expect((await filtered()).filterIndex).toMatchObject({ ingestPasses: 1, ingestedRows: refillRows });
    const unindexedRows = 20;
    await appendRows(refillStart + refillRows, unindexedRows);
    await trimOnce(fixture);
    const again = await filtered();
    expect(again.filterIndex).toMatchObject({ ingestPasses: 1, ingestedRows: unindexedRows });
    expect(again.filterIndex?.totalRows).toBeGreaterThan(unindexedRows);
    const againBody = (await answered()).body;
    const carriedExact = exact(again, fixture);
    const rebuilt = await fresh(fixture);
    expect(carriedExact).toEqual(exact(rebuilt.aggregate, fixture));
    expect(againBody).toEqual({ ...rebuilt.body, generatedAt: againBody.generatedAt });
    expect(carriedBody).not.toEqual(againBody);
  }), 60_000);

  for (const [where, at] of [["archived", 50], ["kept", 1280]] as const) {
    test(`a malformed row that the cut ${where} leaves the successor's diagnostics exactly as a fresh rebuild reports them`, () => withTrimHome(async fixture => {
      expect((await filtered()).usageInvalidRows).toBe(true);
      await trimOnce(fixture);
      const after = await filtered();
      // Only a row the cut archived lets the index be carried; one it kept must be counted by a rebuild.
      expect(after.filterIndex?.ingestPasses).toBe(where === "archived" ? 1 : 2);
      const carriedExact = exact(after, fixture);
      expect(carriedExact).toEqual(exact((await fresh(fixture)).aggregate, fixture));
    }, `${catalogRows(0, at)}{malformed\n${catalogRows(at, 1300 - at)}`), 60_000);
  }

  test("a filtered read made while the successor waits for its cutover answers usage_rebuilding and indexes nothing from it", () => withTrimHome(async fixture => {
    await filtered();
    const withheld: LedgerCutover[] = [];
    const publish = spyOn(publicationModule, "publishLedgerCutover").mockImplementationOnce(change => { withheld.push(change); });
    await trimOnce(fixture);
    markLedgerCutoverInFlight(fixture.home, fixture.home, true);
    expect(await getJson(FILTERED)).toMatchObject({ status: 503, body: { error: "usage_rebuilding" } });
    await settleUsageColdRebuildForTests();
    publish.mockRestore();
    publishLedgerCutover(withheld[0]!);
    markLedgerCutoverInFlight(fixture.home, fixture.home, false);
    const after = await filtered();
    expect(after.filterIndex?.ingestPasses).toBe(1);
    const carriedExact = exact(after, fixture);
    expect(carriedExact).toEqual(exact((await fresh(fixture)).aggregate, fixture));
  }), 60_000);

  test("a filtered read after one adjacent cut answers dated from the retained answer, then exactly as a fresh rebuild", () => withTrimHome(async fixture => {
    await filtered();
    const warm = await getJson<{ summary: unknown }>(FILTERED);
    expect(warm.status).toBe(200);
    const beforeCut = Date.now();
    await trimOnce(fixture);
    const dated = await getJson<{ summary: unknown; snapshotAt?: string }>(FILTERED);
    expect(dated.status).toBe(200);
    expect(Date.parse(dated.body.snapshotAt ?? "")).toBeLessThanOrEqual(beforeCut);
    expect(dated.body.summary).toEqual(warm.body.summary);
    await settleUsageColdRebuildForTests();
    const settled = await getJson<{ summary: unknown; snapshotAt?: string; generatedAt: number }>(FILTERED);
    expect(settled.status).toBe(200);
    expect(settled.body.snapshotAt).toBeUndefined();
    expect(settled.body.summary).not.toEqual(warm.body.summary);
    const settledExact = exact(await filtered(), fixture);
    const rebuilt = await fresh(fixture);
    expect(settledExact).toEqual(exact(rebuilt.aggregate, fixture));
    expect(settled.body).toEqual({ ...rebuilt.body, generatedAt: settled.body.generatedAt });
  }), 60_000);

  test("a filtered read after two cuts is not carried: it still answers usage_rebuilding until the rebuild publishes", () => withTrimHome(async fixture => {
    await filtered();
    await trimOnce(fixture);
    await refillCatalogLedger(fixture, 1300);
    await trimOnce(fixture);
    expect(await getJson(FILTERED)).toMatchObject({ status: 503, body: { error: "usage_rebuilding" } });
    await settleUsageColdRebuildForTests();
    const rebuilt = await getJson<{ snapshotAt?: string }>(FILTERED);
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.body.snapshotAt).toBeUndefined();
  }), 60_000);

  test("a filtered read answered dated while the base rebuild holds the slot carries the index outside the slot", () => withTrimHome(async fixture => {
    await filtered();
    await trimOnce(fixture);
    await appendRows(1300, 20);
    const before = filterIndexModule.publishedUsageFilterIndexGeneration();
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realScan = scannerModule.scanUsageLedgerCooperatively;
    // Only whole-file scans wait: the base rebuild holds the slot, while the carry's tail scan still runs.
    spyOn(scannerModule, "scanUsageLedgerCooperatively").mockImplementation(async options => {
      if (!options.startAtBytes) await gate;
      return realScan(options);
    });
    try {
      expect((await getJson("/api/usage")).status).toBe(503);
      await Bun.sleep(20);
      const dated = await getJson<{ snapshotAt?: string }>(FILTERED);
      expect(dated.status).toBe(200);
      expect(dated.body.snapshotAt).toBeString();
      let carried = before;
      for (let waited = 0; waited < 5_000 && carried === before; waited += 20) {
        await Bun.sleep(20);
        carried = filterIndexModule.publishedUsageFilterIndexGeneration();
      }
      expect(carried).not.toBe(before);
      expect(typeof carried).toBe("string");
    } finally {
      release();
      spyOn(scannerModule, "scanUsageLedgerCooperatively").mockRestore();
    }
    await settleUsageColdRebuildForTests();
    // The dated answer's own rebuild never ran behind the base's slot: build it here, then read it exactly.
    await filtered();
    const body = (await answered()).body;
    const rebuilt = await fresh(fixture);
    expect(body).toEqual({ ...rebuilt.body, generatedAt: body.generatedAt });
  }), 60_000);

  test("a rebuild ordered before a cut that interrupts it is still a full rebuild, never a carry", () => withTrimHome(async fixture => {
    await filtered();
    let cut = false;
    filterIndexModule.setUsageFilterIndexTestHooksForTests({
      afterStagingRegistered: async () => {
        if (cut) return;
        cut = true;
        await trimOnce(fixture);
      },
    });
    filterIndexModule.requestUsageFilterIndexRebuild();
    try {
      const after = await filtered();
      expect(cut).toBe(true);
      expect(after.filterIndex?.ingestPasses).toBe(2);
      const orderedExact = exact(after, fixture);
      expect(orderedExact).toEqual(exact((await fresh(fixture)).aggregate, fixture));
    } finally {
      filterIndexModule.setUsageFilterIndexTestHooksForTests(null);
    }
  }), 60_000);

  test("a published generation that lost its rows is rebuilt from the successor, never carried", () => withTrimHome(async fixture => {
    await filtered();
    onPublished(fixture, (index, generationId) => index.query("DELETE FROM usage_rows WHERE generation_id = ?").run(generationId));
    await trimOnce(fixture);
    await appendRows(1300, 20);
    const after = await filtered();
    expect(after.filterIndex?.ingestPasses).toBe(2);
    const rebuiltExact = exact(after, fixture);
    expect(rebuiltExact).toEqual(exact((await fresh(fixture)).aggregate, fixture));
  }), 60_000);

  for (const [ledger, malformedAt, passes] of [["no malformed row", null, 1], ["a malformed row the cut archives", 50, 2], ["a malformed row the cut keeps", 1280, 2]] as const) {
    test(`an index published without its anomaly position, over ${ledger}, carries only when its counters prove there is none`, () => withTrimHome(async fixture => {
      await filtered();
      onPublished(fixture, index => index.query("DELETE FROM usage_filter_index_meta WHERE key = 'anomaly_through'").run());
      await trimOnce(fixture);
      const after = await filtered();
      expect(after.filterIndex?.ingestPasses).toBe(passes);
      const afterExact = exact(after, fixture);
      expect(afterExact).toEqual(exact((await fresh(fixture)).aggregate, fixture));
    }, malformedAt === null ? undefined : `${catalogRows(0, malformedAt)}{malformed\n${catalogRows(malformedAt, 1300 - malformedAt)}`), 60_000);
  }

  test("an unconsumed background delivery slot is re-armed by a carried rebuild across an adjacent cut", () => withTrimHome(async fixture => {
    expect((await getJson(FILTERED)).status).toBe(503);
    await settleUsageColdRebuildForTests();
    // Slot now holds an unconsumed published deadline; an adjacent cut must still protect the replacement build.
    await trimOnce(fixture);
    const dated = await getJson<{ snapshotAt?: string }>(FILTERED);
    expect(dated.status).toBe(200);
    expect(dated.body.snapshotAt).toBeString();
    await settleUsageColdRebuildForTests();
    const settled = await getJson<{ snapshotAt?: string }>(FILTERED);
    expect(settled.status).toBe(200);
    expect(settled.body.snapshotAt).toBeUndefined();
  }), 60_000);

  test("a filtered HTTP read during an in-flight cutover preserves the retained aggregate so post-cutover polls serve dated", () => withTrimHome(async fixture => {
    expect((await getJson(FILTERED)).status).toBe(503);
    await settleUsageColdRebuildForTests();
    expect((await getJson(FILTERED)).status).toBe(200);
    const withheld: LedgerCutover[] = [];
    const publish = spyOn(publicationModule, "publishLedgerCutover").mockImplementationOnce(change => { withheld.push(change); });
    await trimOnce(fixture);
    markLedgerCutoverInFlight(fixture.home, fixture.home, true);
    expect(await getJson(FILTERED)).toMatchObject({ status: 503, body: { error: "usage_rebuilding" } });
    await settleUsageColdRebuildForTests();
    publish.mockRestore();
    publishLedgerCutover(withheld[0]!);
    markLedgerCutoverInFlight(fixture.home, fixture.home, false);
    const dated = await getJson<{ snapshotAt?: string }>(FILTERED);
    expect(dated.status).toBe(200);
    expect(dated.body.snapshotAt).toBeString();
    await settleUsageColdRebuildForTests();
  }), 60_000);
});
