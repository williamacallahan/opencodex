import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_UNINSTALL_MANIFEST,
  ConfigUninstallInProgressError,
  recordOwnedConfigPath,
} from "../../src/lib/config-ownership";
import {
  resetRuntimeTelemetryForTests,
  snapshotRuntimeTelemetryCounters,
} from "../../src/lib/runtime-telemetry-store";
import { SessionAffinitySqliteHandle } from "../../src/lib/session-affinity-sqlite";
import { shutdownSessionAffinityWorker } from "../../src/lib/session-affinity-worker-client";
import {
  RESPONSE_TTL_MS,
  clearResponseStateMemoryForTests,
  flushResponseState,
  responseStateMetrics,
  sweepExpiredResponseStates,
} from "../../src/responses/state";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  openRequestHistoryIndexSync,
  requestHistoryRowById,
} from "../../src/routing/history/indexer";
import { closeUsageFilterIndexReader } from "../../src/usage/filter-index-reader";
import {
  resetUsageFilterIndexForTests,
  readUsageFilterCandidates,
} from "../../src/usage/filter-index";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-wave2b-hotpaths-"));
  process.env.OPENCODEX_HOME = home;
  resetRuntimeTelemetryForTests();
  clearResponseStateMemoryForTests();
  closeRequestHistoryIndex();
  resetUsageFilterIndexForTests();
});

afterEach(async () => {
  closeRequestHistoryIndex();
  closeUsageFilterIndexReader();
  clearResponseStateMemoryForTests();
  await shutdownSessionAffinityWorker();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

describe("SessionAffinitySqliteHandle worker offload", () => {
  test("commits deltas via worker, records affinity telemetry on main thread, latches migrated_json, and propagates uninstall errors", async () => {
    const now = Date.now();
    const dbPath = join(home, "affinity-worker-test.sqlite");
    recordOwnedConfigPath(home, join(home, "seed.json"));
    const handle = new SessionAffinitySqliteHandle(dbPath, home);
    try {
      handle.loadOrMigrate({});
      await handle.commitDeltaAsync({
        clearAll: false,
        upserts: [{
          sessionDigest: "a".repeat(64),
          accountId: "acct-1",
          loginFence: "b".repeat(64),
          lastUsedAt: now,
        }],
        deletes: [],
      });
      await handle.checkpointAsync();
      expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.affinity.count).toBe(1);

      const reader = new Database(dbPath, { readonly: true });
      try {
        const rows = reader.query<{ session_digest: string; account_id: string }, []>(
          "SELECT session_digest, account_id FROM entries",
        ).all();
        expect(rows).toEqual([{ session_digest: "a".repeat(64), account_id: "acct-1" }]);
        const meta = reader.query<{ value: string }, []>("SELECT value FROM meta WHERE name = 'migrated_json'").get();
        expect(meta?.value).toBe("1");
      } finally {
        reader.close();
      }

      // Second commit succeeds with migrated latch intact and increments main-thread telemetry.
      await handle.commitDeltaAsync({
        clearAll: false,
        upserts: [{
          sessionDigest: "c".repeat(64),
          accountId: "acct-2",
          loginFence: "d".repeat(64),
          lastUsedAt: now + 1_000,
        }],
        deletes: [],
      });
      expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.affinity.count).toBe(2);

      // Uninstall tombstone must propagate as ConfigUninstallInProgressError from the worker without sync fallback.
      const manifestPath = join(home, CONFIG_UNINSTALL_MANIFEST);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, uninstallStartedAt: now }));
      let thrown: unknown;
      try {
        await handle.commitDeltaAsync({
          clearAll: false,
          upserts: [{
            sessionDigest: "e".repeat(64),
            accountId: "acct-3",
            loginFence: "f".repeat(64),
            lastUsedAt: now + 2_000,
          }],
          deletes: [],
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ConfigUninstallInProgressError);
    } finally {
      handle.close(false);
    }
  });
});

describe("routing-history main-thread busy_timeout", () => {
  test("fails fast with request_history_index_busy instead of stalling 5s under a competing writer", async () => {
    const ledgerPath = join(home, "usage.jsonl");
    const row = (id: string, ts: number) => `${JSON.stringify({
      requestId: id,
      timestamp: ts,
      provider: "openai",
      model: "gpt-test",
      status: 200,
      durationMs: 10,
      usageStatus: "reported",
      usage: { inputTokens: 1, outputTokens: 1 },
    })}\n`;
    writeFileSync(ledgerPath, row("first", 1_000));
    const { dbPath } = await openRequestHistoryIndex();
    appendFileSync(ledgerPath, row("second", 2_000));

    const writer = new Database(dbPath);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const startedSync = performance.now();
      expect(() => openRequestHistoryIndexSync()).toThrow(/competing writer|rebuilding/i);
      expect(performance.now() - startedSync).toBeLessThan(1_000);

      const startedAsync = performance.now();
      await expect(requestHistoryRowById("second")).rejects.toMatchObject({ code: "request_history_index_busy" });
      expect(performance.now() - startedAsync).toBeLessThan(1_000);
    } finally {
      try { writer.exec("ROLLBACK"); } catch { /* ignore */ }
      writer.close();
    }
  });
});

describe("usage-filter-index covering window bounds", () => {
  test("returns exact offsets with out-of-order timestamps and empty on gap windows", async () => {
    const ledgerPath = join(home, "usage.jsonl");
    const make = (id: string, ts: number) => `${JSON.stringify({
      requestId: id,
      timestamp: ts,
      provider: "openai",
      model: "gpt-test",
      status: 200,
      durationMs: 5,
      usageStatus: "reported",
      usage: { inputTokens: 1, outputTokens: 1 },
    })}\n`;
    const lines = [
      make("r0", 1_000),
      make("r1", 5_000),
      make("r2", 2_000),
      make("r3", 4_000),
      make("r4", 10_000),
      make("r5", 3_000),
    ];
    writeFileSync(ledgerPath, lines.join(""));
    const offsets: number[] = [];
    let cursor = 0;
    for (const line of lines) {
      offsets.push(cursor);
      cursor += Buffer.byteLength(line, "utf8");
    }

    const collect = async (since: number, until: number): Promise<number[]> => {
      const read = await readUsageFilterCandidates({
        provider: null,
        model: null,
        apiKeyId: null,
        window: { since, until },
      });
      if (!read) return [];
      const out: number[] = [];
      try {
        while (true) {
          const page = read.nextPage();
          if (page.length === 0) break;
          out.push(...page);
        }
      } finally {
        read.close();
      }
      return out;
    };

    // Out-of-order timestamps inside [2000, 4500]: r2 (2000), r3 (4000), r5 (3000)
    expect(await collect(2_000, 4_500)).toEqual([offsets[2]!, offsets[3]!, offsets[5]!]);
    // Gap window strictly between min (1000) and max (10000)
    expect(await collect(6_000, 9_000)).toEqual([]);
    // Single-point boundary
    expect(await collect(10_000, 10_000)).toEqual([offsets[4]!]);
  });
});

describe("responses-state stale snapshot compaction", () => {
  test("sweepExpiredResponseStates loads and compacts a stale >24h snapshot file even when never loaded", async () => {
    const snapshotPath = join(home, "responses-state.json");
    const staleAt = Date.now() - RESPONSE_TTL_MS - 120_000;
    writeFileSync(snapshotPath, JSON.stringify({
      version: 2,
      states: [
        ["resp_stale_1", { kind: "resident", createdAt: staleAt, items: [{ role: "user", content: "old" }], sizeBytes: 40 }],
        ["resp_stale_2", { kind: "resident", createdAt: staleAt, items: [{ role: "user", content: "older" }], sizeBytes: 40 }],
      ],
    }));
    const oldDate = new Date(staleAt);
    utimesSync(snapshotPath, oldDate, oldDate);

    sweepExpiredResponseStates();
    await flushResponseState();
    const after = JSON.parse(readFileSync(snapshotPath, "utf8")) as { states: unknown[] };
    expect(after.states).toEqual([]);
    expect(responseStateMetrics().count).toBe(0);
  });
});
