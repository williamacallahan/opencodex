/**
 * Routing analytics reads denominators and group keys from SQL columns and hydrates only the rows
 * whose pricing or cooldown classification needs the ledger payload, in bounded batches. These
 * cases hold the result to what the same rows produce when priced and classified directly.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUsageReadCacheForTests, usageLogPath, type AttemptRecoveryKind, type PersistedUsageEntry } from "../../src/usage/log";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { HISTORY_HYDRATION_BATCH_ROWS } from "../../src/routing/history/hydrate";
import { computeRoutingAnalytics } from "../../src/routing/analytics";
import { computeEntryCost } from "../../src/usage/summary";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-analytics-hydration-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(() => {
  closeRequestHistoryIndex();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

const send = { adapter: "openai-responses", durationMs: 10, sendCount: 1, recoveryKinds: [] as AttemptRecoveryKind[] };

function priced(index: number, timestamp: number): PersistedUsageEntry {
  return {
    requestId: `priced-${index}`, timestamp, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 20,
    usageStatus: "reported", usage: { inputTokens: 100 + index, outputTokens: 10 },
    attempts: [
      { ...send, ordinal: 1, provider: "openai", model: "gpt-5.5", status: 429, usageStatus: "unreported" },
      { ...send, ordinal: 2, provider: "openai", model: "gpt-5.5", status: 200, usageStatus: "reported", usage: { inputTokens: 100 + index, outputTokens: 10 } },
    ],
  };
}

describe("routing analytics hydration", () => {
  test("pricing, cooldown classification and group counts survive batched hydration", async () => {
    const rows: PersistedUsageEntry[] = [];
    const total = HISTORY_HYDRATION_BATCH_ROWS * 2 + 150;
    for (let index = 0; index < total; index++) rows.push(priced(index, 10_000 + index));
    // Unpriced success (unknown provider), 429 and non-429 cooldown failures, a plain failure, a cancellation.
    let timestamp = 1_000;
    const extra: PersistedUsageEntry[] = [
      { requestId: "unpriced", timestamp: timestamp++, provider: "nowhere", model: "m", status: 200, durationMs: 5, usageStatus: "unreported" },
      { requestId: "limited", timestamp: timestamp++, provider: "nowhere", model: "m", status: 429, durationMs: 5, usageStatus: "unreported" },
      {
        requestId: "cooldown", timestamp: timestamp++, provider: "nowhere", model: "m", status: 503, durationMs: 5, usageStatus: "unreported",
        attempts: [{ ...send, ordinal: 1, provider: "nowhere", model: "m", status: 503, usageStatus: "unreported", recoveryKinds: ["key-401"] }],
      },
      { requestId: "plain-failure", timestamp: timestamp++, provider: "nowhere", model: "m", status: 500, durationMs: 5, usageStatus: "unreported" },
      { requestId: "cancelled", timestamp: timestamp++, provider: "nowhere", model: "m", status: 499, durationMs: 5, usageStatus: "unreported", closeReason: "client_cancel" },
    ];
    appendFileSync(usageLogPath(), [...extra, ...rows].map(row => `${JSON.stringify(row)}\n`).join(""));

    const expectedCosts = rows.map(row => computeEntryCost(row)).filter(cost => cost.isPriced).map(cost => cost.costTotal);
    const result = await computeRoutingAnalytics({});

    expect(result.totalRequests).toBe(total + extra.length);
    expect(result.cooldownTriggeringFailures).toBe(2);
    expect(result.successRate).toBeCloseTo((total + 1) / (total + extra.length), 10);
    expect(result.cancelledRate).toBeCloseTo(1 / (total + extra.length), 10);
    expect(expectedCosts).toHaveLength(total);
    expect(result.priceCoverage).toBeCloseTo(total / (total + 1), 10);
    expect(result.estimatedCostUsdTotalSuccessful).toBeCloseTo(expectedCosts.reduce((sum, cost) => sum + cost, 0), 9);
    expect(result.estimatedCostUsdPerSuccessfulRequest).toBeCloseTo(expectedCosts.reduce((sum, cost) => sum + cost, 0) / total, 9);
    expect(result.breakdown.find(row => row.provider === "nowhere")).toMatchObject({
      requests: extra.length, successes: 1, failures: 3, cancelled: 1, estimatedCostUsdPerSuccessfulRequest: null,
    });
  });

  test("the serving thread is released between hydration batches", async () => {
    const total = HISTORY_HYDRATION_BATCH_ROWS * 2 + 100;
    const rows: PersistedUsageEntry[] = [];
    for (let index = 0; index < total; index++) rows.push(priced(index, 10_000 + index));
    appendFileSync(usageLogPath(), rows.map(row => `${JSON.stringify(row)}\n`).join(""));
    // Index the ledger first so the read under test spends its time hydrating, not ingesting.
    await computeRoutingAnalytics({}, { maxRows: 1 });

    // A sentinel queued before the read only runs if the serving thread is released between batches.
    let sentinelRan = false;
    setTimeout(() => { sentinelRan = true; }, 0);
    const result = await computeRoutingAnalytics({});
    expect(sentinelRan).toBe(true);
    expect(result.scannedRows).toBe(total);
  });

  test("group filters and truncation keep the newest matching rows", async () => {
    const rows: PersistedUsageEntry[] = [];
    for (let index = 0; index < 30; index++) rows.push(priced(index, 1_000 + index));
    for (let index = 0; index < 10; index++) {
      rows.push({ requestId: `b-${index}`, timestamp: 5_000 + index, provider: "b", model: "m2", status: 200, durationMs: 5, usageStatus: "unreported" });
    }
    appendFileSync(usageLogPath(), rows.map(row => `${JSON.stringify(row)}\n`).join(""));

    const filtered = await computeRoutingAnalytics({ provider: "openai", from: 1_010 }, { maxRows: 12 });
    expect(filtered.scannedRows).toBe(12);
    expect(filtered.historyTruncated).toBe(true);
    const newestTwelve = rows.slice(18, 30);
    const expectedTotal = newestTwelve.reduce((sum, row) => sum + computeEntryCost(row).costTotal, 0);
    expect(filtered.estimatedCostUsdTotalSuccessful).toBeCloseTo(expectedTotal, 9);
    expect(filtered.breakdown.map(row => [row.provider, row.requests])).toEqual([["openai", 12]]);
  });
});
