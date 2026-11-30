/**
 * After a ledger trim, `/api/usage` totals cover the live ledger only. Every answer the route gives for a trimmed
 * home says so through `retainedHistory`, whichever way it was produced; a home that was never trimmed answers
 * exactly as before. The cut is installed through the same publication call a trim makes.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { clearApiKeyUsageCacheForTests } from "../../src/server/management/api-key-usage";
import { handleManagementAPI } from "../../src/server/management-api";
import { clearRequestLogsForTests } from "../../src/server/request-log";
import * as aggregateCacheModule from "../../src/server/management/usage-aggregate-cache";
import { resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import { getUsageSummaryCacheEntry, resetUsageSummaryCacheForTests, setUsageSummaryCacheEntry } from "../../src/server/management/usage-summary-cache";
import { resetUsageSourceFacetsForTests } from "../../src/server/management/usage-source-facets";
import type { OcxConfig } from "../../src/types";
import { resetUsageColdRebuildForTests, settleUsageColdRebuildForTests, UsageColdReadPendingError } from "../../src/usage/cold-rebuild-slot";
import { resetFailureProjectionCacheForTests } from "../../src/usage/failure-projection-cache";
import { publishLedgerCutover } from "../../src/usage/ledger-publication";
import { resetUsageReadCacheForTests, type PersistedUsageEntry } from "../../src/usage/log";
import { USAGE_ARCHIVE_RETENTION_DAYS } from "../../src/usage/retention-contract";
import { refreshUserCostOverlays } from "../../src/usage/user-cost-overlays";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const NOW = Date.parse("2026-09-01T10:00:00.000Z");
const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };

let home = "";
let previousHome: string | undefined;
const ledger = (): string => join(home, "usage.jsonl");

function row(requestId: string): PersistedUsageEntry {
  return {
    requestId, timestamp: NOW - 1_000, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 1,
    usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, totalTokens: 2,
  };
}

function writeLedger(count: number): void {
  writeFileSync(ledger(), Array.from({ length: count }, (_, index) => `${JSON.stringify(row(`row-${index}`))}\n`).join(""));
}

function publishCut(trimmedPrefixBytes: number | undefined): void {
  const stat = statSync(ledger(), { bigint: true });
  publishLedgerCutover({
    home, configuredHome: home,
    publication: { epoch: 1, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: { root: "/", source: "test", fsType: "test" } }, trimmedPrefixBytes },
  });
}

async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
  const response = await handleManagementAPI(req, new URL(req.url), config, {});
  if (!response) throw new Error(`no management route for ${path}`);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** The first read of a cold ledger answers 503 while the background build runs; the next one is the answer. */
async function getWarm(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const first = await get(path);
  if (first.status !== 503) return first;
  await settleUsageColdRebuildForTests();
  return get(path);
}

/** Makes the cached summary of the unfiltered all-range report stale but still valid, so the next read goes past the cache hit. */
function makeCachedSummaryStale(): void {
  const cached = getUsageSummaryCacheEntry("all:all");
  if (!cached) throw new Error("no cached summary to age");
  setUsageSummaryCacheEntry("all:all", { ...cached, freshUntil: 0 });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-retained-history-"));
  process.env.OPENCODEX_HOME = home;
  resetUsageAggregateCacheForTests();
  resetUsageSourceFacetsForTests();
  resetUsageSummaryCacheForTests();
  resetUsageReadCacheForTests();
  resetUsageColdRebuildForTests();
  resetFailureProjectionCacheForTests();
  clearApiKeyUsageCacheForTests();
  clearRequestLogsForTests();
  closeRequestHistoryIndex();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
});

afterEach(async () => {
  spyOn(aggregateCacheModule, "getUsageAggregate").mockRestore();
  await settleUsageColdRebuildForTests();
  resetUsageColdRebuildForTests();
  closeRequestHistoryIndex();
  clearRequestLogsForTests();
  resetUsageAggregateCacheForTests();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("retainedHistory on /api/usage", () => {
  test("a home that was never trimmed never carries the field", async () => {
    writeLedger(3);
    expect((await getWarm("/api/usage?range=all")).body).not.toHaveProperty("retainedHistory");
    expect((await getWarm("/api/usage?range=all&provider=openai")).body).not.toHaveProperty("retainedHistory");
    for (const mode of ["jev=1", "failures=1"]) {
      const answer = await getWarm(`/api/usage?${mode}`);
      expect(answer.status).toBe(200);
      expect(answer.body).not.toHaveProperty("retainedHistory");
    }
  });

  test("a publication that cut nothing never carries the field", async () => {
    writeLedger(3);
    publishCut(0);
    expect((await getWarm("/api/usage?range=all")).body).not.toHaveProperty("retainedHistory");
    expect((await getWarm("/api/usage?range=all&provider=openai")).body).not.toHaveProperty("retainedHistory");
  });

  test("fresh, cached, dated and filtered answers all carry it once a cut is published", async () => {
    writeLedger(3);
    publishCut(4096);
    const expected = { archiveRetentionDays: USAGE_ARCHIVE_RETENTION_DAYS };

    const cached = await getWarm("/api/usage?range=all");
    expect(cached.status).toBe(200);
    expect(cached.body.retainedHistory).toEqual(expected);

    makeCachedSummaryStale();
    const fresh = await get("/api/usage?range=all");
    expect(fresh.status).toBe(200);
    expect(fresh.body).not.toHaveProperty("snapshotAt");
    expect(fresh.body.retainedHistory).toEqual(expected);

    makeCachedSummaryStale();
    spyOn(aggregateCacheModule, "getUsageAggregate").mockImplementationOnce(async () => { throw new UsageColdReadPendingError("running"); });
    const dated = await get("/api/usage?range=all");
    expect(dated.status).toBe(200);
    expect(typeof dated.body.snapshotAt).toBe("string");
    expect(dated.body.retainedHistory).toEqual(expected);

    const filtered = await getWarm("/api/usage?range=all&provider=openai");
    expect(filtered.status).toBe(200);
    expect(filtered.body.retainedHistory).toEqual(expected);

    for (const mode of ["jev=1", "failures=1"]) {
      const answer = await getWarm(`/api/usage?${mode}`);
      expect(answer.status).toBe(200);
      expect(answer.body.retainedHistory).toEqual(expected);
    }
  });

  test("the legacy truncation flags keep their values beside it", async () => {
    writeLedger(3);
    publishCut(4096);
    const answer = (await getWarm("/api/usage?range=all")).body;
    expect(answer).toMatchObject({ historyTruncated: false, truncatedPrefixBytes: 0, entriesTruncated: false, entriesDropped: 0 });
    expect(answer).not.toHaveProperty("usageIncomplete");
  });
});
