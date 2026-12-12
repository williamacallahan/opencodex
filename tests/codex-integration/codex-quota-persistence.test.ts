import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, utimesSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, rmdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureMainQuotaWriter, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { snapshotRuntimeTelemetryCounters } from "../../src/lib/runtime-telemetry-store";
import { inferenceHoldActive } from "../../src/lib/inference-hold";
import { inferenceGateStatus, inferenceRefused } from "../../src/server/lifecycle";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { killQuotaStoreWorkerForTests, quotaStoreWorkerStatsForTests, runQuotaStoreRequest, setQuotaStoreRequestTimeoutForTests } from "../../src/codex/quota-store-client";
import { capturePoolQuotaWriter, saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, flushQuotaObservationsForTests, flushQuotaPersistence, getAccountQuota, getAccountQuotaHistory, getMainPolicyQuota, latestCodexQuotaObservationSource, quotaEvidenceReadyForAdmission, restartQuotaCacheForTests, runQuotaHandoffAction, setAccountQuotaFromParsed, settleQuotaPersistenceForTests, updateAccountQuota } from "../../src/codex/quota";
import { CONFIG_UNINSTALL_MANIFEST, recordOwnedConfigPath } from "../../src/lib/config-ownership";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
const previousSwitch = process.env.OPENCODEX_QUOTA_SQLITE;
const FILE = "codex-quota-cache.json";
const STORE = "codex-quota.sqlite";
let homes: string[];
let home: string;
let elapsed: number;
let restoreClock: () => void;

function advance(ms: number): void {
  elapsed += ms;
  jest.advanceTimersByTime(ms);
}

function storeRows<T>(sql: string): T[] {
  const db = new Database(join(home, STORE), { readonly: true });
  try { db.exec("PRAGMA busy_timeout=2000"); return db.query<T, []>(sql).all(); } finally { db.close(); }
}

function snapshot(): Record<string, { weeklyPercent: number; updatedAt?: number; shortPercent?: number; shortObservedAt?: number }> {
  const quotas: ReturnType<typeof snapshot> = {};
  for (const row of storeRows<{ accountId: string; quotaJson: string }>("SELECT accountId, quotaJson FROM quota WHERE quotaJson IS NOT NULL"))
    quotas[row.accountId] = JSON.parse(row.quotaJson);
  return quotas;
}

beforeEach(async () => {
  // These tests cover the SQLite store, which only runs behind its switch; the last test covers the switch unset.
  process.env.OPENCODEX_QUOTA_SQLITE = "1";
  home = mkdtempSync(join(tmpdir(), "ocx-codex-quota-persist-"));
  homes = [home];
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  await settleQuotaPersistenceForTests();
  await flushQuotaObservationsForTests();
  jest.useFakeTimers();
  elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
  restoreClock = () => clock.mockRestore();
});

afterEach(async () => {
  clearAccountQuota();
  await settleQuotaPersistenceForTests();
  await flushQuotaObservationsForTests();
  restoreClock();
  jest.clearAllTimers();
  jest.useRealTimers();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  delete process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY;
  if (previousSwitch === undefined) delete process.env.OPENCODEX_QUOTA_SQLITE;
  else process.env.OPENCODEX_QUOTA_SQLITE = previousSwitch;
  for (const path of homes) removeTreeWithRetry(path);
});

describe("Codex quota snapshot persistence", () => {
  test("imports a legacy quota into SQLite and leaves the legacy JSON in place for a rollback", async () => {
    const legacy = JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } });
    writeFileSync(join(home, FILE), legacy);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(42);
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(42);
  });

  test("every flush writes SQLite and keeps the legacy snapshot warm for the previous image", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(10);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 11 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(11);
  });

  test("a later snapshot follows an in-flight write", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await Promise.resolve();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });

  test("a short burst keeps the 2000 ms idle debounce and writes the latest quota", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(100);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(1_999);
    expect(existsSync(join(home, STORE))).toBe(false);
    advance(1);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });

  test("sustained updates persist the latest quota at each ten-second deadline", async () => {
    for (let batch = 0; batch < 2; batch++) {
      for (let update = 1; update <= 10; update++) {
        setAccountQuotaFromParsed("pool-a", { weeklyPercent: batch * 10 + update });
        advance(1_000);
      }
      await settleQuotaPersistenceForTests();
      expect(snapshot()["pool-a"]?.weeklyPercent).toBe((batch + 1) * 10);
    }
  });

  test("clearing one account keeps the pending deadline and excludes its row", async () => {
    setAccountQuotaFromParsed("removed", { weeklyPercent: 75 });
    for (let update = 1; update <= 9; update++) {
      setAccountQuotaFromParsed("kept", { weeklyPercent: update });
      advance(1_000);
    }
    clearAccountQuota("removed");
    advance(1_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()).toEqual({ kept: expect.objectContaining({ weeklyPercent: 9 }) });
  });

  test("clearing all accounts cancels the old write and resets the deadline for a new home", async () => {
    const oldHome = home;
    for (let update = 0; update < 9; update++) {
      setAccountQuotaFromParsed("old-account", { weeklyPercent: update });
      advance(1_000);
    }
    clearAccountQuota();
    home = mkdtempSync(join(tmpdir(), "ocx-codex-quota-next-"));
    homes.push(home);
    process.env.OPENCODEX_HOME = home;
    setAccountQuotaFromParsed("new-account", { weeklyPercent: 15 });
    advance(1_999);
    expect(existsSync(join(home, FILE))).toBe(false);
    expect(existsSync(join(oldHome, STORE))).toBe(false);
    advance(1);
    await settleQuotaPersistenceForTests();
    expect(snapshot()).toEqual({ "new-account": expect.objectContaining({ weeklyPercent: 15 }) });
  });

  test("a failed write stays best-effort, retries idle with backoff, and a newer update gets the latest value", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(home, STORE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    expect(() => advance(2_000)).not.toThrow();
    await settleQuotaPersistenceForTests();
    expect(warning).toHaveBeenCalled();
    rmdirSync(join(home, STORE));
    // The first retry waits 4 s after the first failure, with no new update to trigger it.
    advance(3_999);
    expect(existsSync(join(home, STORE))).toBe(false);
    advance(1);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
    warning.mockRestore();
  });

  test("the shutdown flush retries dirty state a failed flush left behind", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(home, STORE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    rmdirSync(join(home, STORE));
    await flushQuotaPersistence(2_000, true);
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
    warning.mockRestore();
  });

  test("a snapshot write registers its file with the home's uninstall manifest", async () => {
    recordOwnedConfigPath(home, join(home, "seed.json"));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    const manifest = JSON.parse(readFileSync(join(home, CONFIG_UNINSTALL_MANIFEST), "utf8")) as { paths: string[] };
    expect(manifest.paths.map(entry => entry.split(/[\\/]/).pop())).toContain(STORE);
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
  });

  test("a snapshot write publishes nothing once the uninstall tombstone exists", async () => {
    recordOwnedConfigPath(home, join(home, "seed.json"));
    const manifestPath = join(home, CONFIG_UNINSTALL_MANIFEST);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as object;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, uninstallStartedAt: Date.now() }, null, 2) + "\n");
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(existsSync(join(home, STORE))).toBe(false);
  });

  test("skips redundant disk writes for unchanged quota touches inside the 5-minute touch interval", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    const initialUpdatedAt = snapshot()["pool-a"]?.updatedAt;

    advance(60_000);
    const touchAt = Date.now();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    advance(15_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.updatedAt).toBe(initialUpdatedAt);

    // Shutdown flush persists the coalesced touch without waiting for the 5-minute interval.
    await flushQuotaPersistence(500, true);
    expect(snapshot()["pool-a"]?.updatedAt).toBe(touchAt);

    advance(5 * 60_000);
    const nextIntervalAt = Date.now();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.updatedAt).toBe(nextIntervalAt);

    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 26 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(26);
  });

  test("preserves a coalesced touch recorded while an earlier snapshot write is in flight", async () => {
    const initialAt = Date.now();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    advance(2_000);
    await Promise.resolve();

    // Less than the 30 s request timeout, so the in-flight database request is not faked into expiry.
    advance(10_000);
    const coalescedAt = Date.now();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.updatedAt).toBe(initialAt);

    await flushQuotaPersistence(500, true);
    expect(snapshot()["pool-a"]?.updatedAt).toBe(coalescedAt);
  });

  test("refreshes reset-less 100% short-window shortObservedAt on disk within its 5-minute TTL", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25, shortPercent: 100 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    const initialObservedAt = snapshot()["pool-a"]?.shortObservedAt;
    expect(typeof initialObservedAt).toBe("number");

    advance(60_000);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25, shortPercent: 100 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.shortObservedAt).toBeGreaterThan(initialObservedAt!);
  });
});

function poolWriter(accountId: string, label: string) {
  const credential = { accessToken: `${label}-token`, refreshToken: `${label}-refresh`, chatgptAccountId: `${label}-account`, expiresAt: Date.now() + 3600_000 };
  const generation = saveCodexAccountCredential(accountId, credential);
  return capturePoolQuotaWriter(accountId, { ...credential, generation })!;
}

function observe(writer: ReturnType<typeof poolWriter>, weeklyPercent: number, observedAt: number, weeklyResetAt = observedAt / 1000 + 1000): void {
  const raw = { weeklyPercent, weeklyResetAt };
  setAccountQuotaFromParsed(writer.accountId, raw, undefined, undefined, raw, { writer, observedAt, source: "wham", raw });
}

async function flushNow(): Promise<void> {
  advance(2_000);
  await settleQuotaPersistenceForTests();
}

const percents = (accountId: string) => getAccountQuotaHistory(accountId).observations.map(row => row.windows[0]?.usedPercent);

describe("Codex quota SQLite store", () => {
  test("a restart reproduces routing inputs and history, with tied timestamps in arrival order", async () => {
    const writer = poolWriter("pool-h", "h");
    const at = Date.now() - 5_000;
    observe(writer, 10, at);
    observe(writer, 20, at);
    observe(writer, 30, at - 500);
    await flushNow();
    const history = getAccountQuotaHistory("pool-h");
    const quota = getAccountQuota("pool-h");
    expect(percents("pool-h")).toEqual([30, 10, 20]);
    restartQuotaCacheForTests();
    expect(getAccountQuotaHistory("pool-h")).toEqual(history);
    expect(getAccountQuota("pool-h")).toEqual(quota);
    expect(latestCodexQuotaObservationSource("pool-h")).toBe("wham");
  });

  test("the JSON is the read authority: an import yields the same history after a restart and a newer JSON beats a stale shadow", async () => {
    const writer = poolWriter("pool-h", "h");
    const at = Date.now() - 5_000;
    const sample = (usedPercent: number, observedAt: number) => ({ observedAt, source: "wham", credentialGeneration: writer.credentialGeneration,
      windows: [{ family: "account", window: "weekly", usedPercent }] });
    writeFileSync(join(home, FILE), JSON.stringify({
      version: 1,
      quotas: { "pool-h": { weeklyPercent: 20, updatedAt: Date.now() }, stale: { weeklyPercent: 5, updatedAt: Date.now() - 7 * 3600_000 } },
      mainPolicyQuota: { identityKey: "a".repeat(64), quota: { weeklyPercent: 12, updatedAt: Date.now() } },
      history: { version: 1, accounts: { "pool-h": { identity: writer.historyIdentity, samples: [sample(30, at - 500), sample(10, at), sample(20, at)] } } },
    }));
    expect(getAccountQuota("pool-h")?.weeklyPercent).toBe(20);
    expect(getAccountQuota("stale")).toBeNull();
    expect(percents("pool-h")).toEqual([30, 10, 20]);
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(storeRows<{ mainPolicyJson: string }>("SELECT mainPolicyJson FROM quota WHERE mainPolicyJson IS NOT NULL")).toHaveLength(1);
    const history = getAccountQuotaHistory("pool-h");
    restartQuotaCacheForTests();
    expect(getAccountQuotaHistory("pool-h")).toEqual(history);
    // A rollback-era or newer JSON wins over what the shadow holds; the shadow is then replaced from it.
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-h": { weeklyPercent: 77, updatedAt: Date.now() } } }));
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-h")?.weeklyPercent).toBe(77);
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-h"]?.weeklyPercent).toBe(77);
    expect(storeRows("SELECT 1 FROM sample")).toEqual([]);
  });

  test("a failed shadow commit never touches the JSON authority and the next commit replaces the shadow wholesale", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(home, STORE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(10);
    rmdirSync(join(home, STORE));
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 20 });
    advance(10_000);
    await settleQuotaPersistenceForTests();
    expect(Object.keys(snapshot()).sort()).toEqual(["pool-a", "pool-b"]);
    warning.mockRestore();
  });

  describe.skipIf(process.getuid?.() === 0 || process.platform === "win32")("a disk read that failed and is retried", () => {
    const writeLocked = (body: object) => {
      writeFileSync(join(home, FILE), JSON.stringify(body));
      chmodSync(join(home, FILE), 0o000);
    };
    const unlock = () => chmodSync(join(home, FILE), 0o644);

    test("merges beneath live updates, so a newer observation beats stale disk quota and policy, and nothing is written meanwhile", async () => {
      const warning = spyOn(console, "warn").mockImplementation(() => {});
      writeLocked({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() }, "pool-z": { weeklyPercent: 5, updatedAt: Date.now() } },
        mainPolicyQuota: { identityKey: "a".repeat(64), quota: { weeklyPercent: 12, updatedAt: Date.now() } } });
      setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
      updateAccountQuota("__main__", 3);
      advance(2_000);
      await settleQuotaPersistenceForTests();
      unlock();
      // Still unread: nothing may have replaced the file the disk holds.
      expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(42);
      advance(1_000);
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
      expect(getAccountQuota("pool-z")?.weeklyPercent).toBe(5);
      await flushQuotaPersistence(2_000, true);
      const written = JSON.parse(readFileSync(join(home, FILE), "utf8"));
      expect(written.quotas["pool-a"].weeklyPercent).toBe(10);
      expect(written.mainPolicyQuota).toBeUndefined();
      warning.mockRestore();
    });

    test("an explicit clear while the read is pending is not undone by it", async () => {
      const warning = spyOn(console, "warn").mockImplementation(() => {});
      writeLocked({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() }, "pool-z": { weeklyPercent: 5, updatedAt: Date.now() } } });
      clearAccountQuota("pool-a");
      unlock();
      advance(1_000);
      expect(getAccountQuota("pool-a")).toBeNull();
      expect(getAccountQuota("pool-z")?.weeklyPercent).toBe(5);
      warning.mockRestore();
    });

    test("history already observed for an account is kept over the disk copy", async () => {
      const warning = spyOn(console, "warn").mockImplementation(() => {});
      const writer = poolWriter("pool-h", "h");
      const at = Date.now() - 5_000;
      writeLocked({ version: 1, quotas: {}, history: { version: 1, accounts: { "pool-h": { identity: writer.historyIdentity, samples: [
        { observedAt: at - 1_000, source: "wham", credentialGeneration: writer.credentialGeneration, windows: [{ family: "account", window: "weekly", usedPercent: 99 }] },
      ] } } } });
      observe(writer, 10, at);
      unlock();
      advance(1_000);
      expect(percents("pool-h")).toEqual([10]);
      warning.mockRestore();
    });
  });

  test("an unreadable legacy snapshot is not treated as empty and never lets the store be stamped", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(home, FILE));
    expect(getAccountQuota("pool-a")).toBeNull();
    // A directory is invalid data, not an I/O failure: hydration completes and the flush proceeds.
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 7 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(7);
    warning.mockRestore();
  });

  test("clear-all empties the store in one transaction and cleared rows never return to memory", async () => {
    const writer = poolWriter("pool-h", "h");
    observe(writer, 10, Date.now() - 4_000);
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 20 });
    await flushNow();
    expect(storeRows("SELECT 1 FROM quota")).toHaveLength(2);
    clearAccountQuota();
    // The wipe has not run yet, but nothing is read back from the old rows.
    expect(getAccountQuota("pool-b")).toBeNull();
    expect(percents("pool-h")).toEqual([]);
    await settleQuotaPersistenceForTests();
    expect(storeRows("SELECT 1 FROM quota UNION ALL SELECT 1 FROM sample")).toEqual([]);
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-b")).toBeNull();
  });

  test("replacing the credential identity deletes the old samples and keeps only the new ones", async () => {
    const first = poolWriter("pool-h", "first");
    observe(first, 10, Date.now() - 4_000);
    await flushNow();
    expect(storeRows("SELECT 1 FROM sample")).toHaveLength(1);
    const second = poolWriter("pool-h", "second");
    expect(second.historyIdentity).not.toBe(first.historyIdentity);
    observe(second, 40, Date.now() - 3_000);
    await flushNow();
    expect(storeRows<{ historyIdentity: string }>("SELECT historyIdentity FROM sample")).toEqual([{ historyIdentity: second.historyIdentity }]);
    restartQuotaCacheForTests();
    expect(percents("pool-h")).toEqual([40]);
  });

  test("a clear while a flush is admitted leaves no quota or history rows", async () => {
    const writer = poolWriter("pool-h", "h");
    observe(writer, 10, Date.now() - 4_000);
    advance(2_000);
    await Promise.resolve();
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    if (existsSync(join(home, STORE))) expect(storeRows("SELECT 1 FROM quota UNION ALL SELECT 1 FROM sample")).toEqual([]);
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-h")).toBeNull();
    expect(percents("pool-h")).toEqual([]);
  });

  test("a flush queued behind an in-flight one cannot run across a clear-all and have its new rows wiped", async () => {
    setAccountQuotaFromParsed("pool-0", { weeklyPercent: 9 });
    await flushNow();
    expect(Object.keys(snapshot())).toEqual(["pool-0"]);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 1 });
    advance(2_000);
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 2 });
    advance(2_000);
    clearAccountQuota();
    setAccountQuotaFromParsed("pool-c", { weeklyPercent: 3 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(Object.keys(snapshot())).toEqual(["pool-c"]);
    expect(Object.keys(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas)).toEqual(["pool-c"]);
  });

  test("eviction past 200 samples deletes the oldest rows", async () => {
    const writer = poolWriter("pool-h", "h");
    const base = Date.now() - 10_000;
    for (let index = 0; index < 201; index++) observe(writer, index % 100, base + index, index);
    await flushNow();
    expect(storeRows("SELECT 1 FROM sample")).toHaveLength(200);
    expect(storeRows<{ first: number }>("SELECT MIN(observedAt) AS first FROM sample")[0]!.first).toBe(base + 1);
    observe(writer, 50, base + 300, 300);
    await flushNow();
    expect(storeRows<{ first: number; total: number }>("SELECT MIN(observedAt) AS first, COUNT(*) AS total FROM sample")[0]).toEqual({ first: base + 2, total: 200 });
  });

  test("a flush writes only the changed rows", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 20 });
    await flushNow();
    const db = new Database(join(home, STORE));
    try { db.run("UPDATE quota SET quotaJson = ? WHERE accountId = 'pool-a'", [JSON.stringify({ weeklyPercent: 99, updatedAt: Date.now() })]); } finally { db.close(); }
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 21 });
    await flushNow();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(99);
    expect(snapshot()["pool-b"]?.weeklyPercent).toBe(21);
  });

  test("a failed transaction keeps every dirty row for the next flush", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(home, STORE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    expect(warning).toHaveBeenCalled();
    rmdirSync(join(home, STORE));
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 20 });
    await flushNow();
    expect(Object.keys(snapshot()).sort()).toEqual(["pool-a", "pool-b"]);
    warning.mockRestore();
  });
});

describe("Codex quota store switch", () => {
  test("with OPENCODEX_QUOTA_SQLITE unset there is no database, the legacy JSON is the only store, and history is unchanged", async () => {
    delete process.env.OPENCODEX_QUOTA_SQLITE;
    const writer = poolWriter("pool-h", "h");
    observe(writer, 10, Date.now() - 4_000);
    observe(writer, 20, Date.now() - 3_000);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    expect(existsSync(join(home, STORE))).toBe(false);
    const legacy = JSON.parse(readFileSync(join(home, FILE), "utf8"));
    expect(legacy.quotas["pool-a"].weeklyPercent).toBe(10);
    expect(legacy.history.accounts["pool-h"].samples.map((row: { windows: { usedPercent: number }[] }) => row.windows[0]!.usedPercent)).toEqual([10, 20]);
    const history = getAccountQuotaHistory("pool-h");
    restartQuotaCacheForTests();
    expect(getAccountQuotaHistory("pool-h")).toEqual(history);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-z": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-z")?.weeklyPercent).toBe(42);
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(existsSync(join(home, FILE))).toBe(true);
    expect(existsSync(join(home, `${FILE}.migrated`))).toBe(false);
    expect(existsSync(join(home, STORE))).toBe(false);
  });
});

describe("Codex quota store worker", () => {
  const empty = { quotaUpserts: [], quotaDeletes: [], sampleInserts: [], sampleDeletes: [] };
  // Enough rows that the commit outlasts a zero-millisecond timeout.
  const slowBatch = Array.from({ length: 3_000 }, (_, seq) => ({ accountId: "pool-a", historyIdentity: "x", observedAt: seq, seq, source: "wham", credentialGeneration: 1, windowsJson: "[]" }));

  test("a timed-out request is rejected, memory keeps serving, and no replacement runs until the old worker has exited", async () => {
    jest.useRealTimers();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await runQuotaStoreRequest({ op: "commit", dir: home, changes: empty });
    setQuotaStoreRequestTimeoutForTests(0);
    try {
      await expect(runQuotaStoreRequest({ op: "commit", dir: home, changes: { ...empty, replaceAll: true, sampleInserts: slowBatch } })).rejects.toThrow("timed out");
    } finally { setQuotaStoreRequestTimeoutForTests(undefined); jest.useFakeTimers(); }
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
    await runQuotaStoreRequest({ op: "commit", dir: home, changes: empty });
    expect(quotaStoreWorkerStatsForTests().maxLive).toBe(1);
  });
});

describe("Codex quota store worker exit", () => {
  const empty = { quotaUpserts: [], quotaDeletes: [], sampleInserts: [], sampleDeletes: [] };
  const slowBatch = Array.from({ length: 3_000 }, (_, seq) => ({ accountId: "pool-a", historyIdentity: "x", observedAt: seq, seq, source: "wham", credentialGeneration: 1, windowsJson: "[]" }));

  test("a worker that exits rejects every pending request, is forgotten, and the next request respawns one", async () => {
    jest.useRealTimers();
    try {
      await runQuotaStoreRequest({ op: "commit", dir: home, changes: empty });
      const inFlight = runQuotaStoreRequest({ op: "commit", dir: home, changes: { ...empty, replaceAll: true, sampleInserts: slowBatch } });
      const settled = inFlight.then(() => "resolved", (error: Error) => error.message);
      killQuotaStoreWorkerForTests();
      expect(await settled).toContain("exited");
      await runQuotaStoreRequest({ op: "commit", dir: home, changes: empty });
      expect(quotaStoreWorkerStatsForTests().live).toBe(1);
    } finally { jest.useFakeTimers(); }
  });

  test("a timed-out worker that never reports close does not wedge the next request", async () => {
    jest.useRealTimers();
    setQuotaStoreRequestTimeoutForTests(0);
    try {
      await expect(runQuotaStoreRequest({ op: "commit", dir: home, changes: { ...empty, replaceAll: true, sampleInserts: slowBatch } })).rejects.toThrow("timed out");
    } finally { setQuotaStoreRequestTimeoutForTests(undefined); }
    try {
      await Promise.race([
        runQuotaStoreRequest({ op: "commit", dir: home, changes: empty }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("next request wedged behind the retiring worker")), 8_000)),
      ]);
    } finally { jest.useFakeTimers(); }
  }, 15_000);
});

describe("Codex quota SQLite authority", () => {
  const authority = () => { process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY = "1"; };
  const legacyBytes = () => readFileSync(join(home, FILE), "utf8");

  async function seedShadow(): Promise<void> {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 20 });
    await flushNow();
    restartQuotaCacheForTests();
  }

  test("the first authority start takes the complete JSON as authoritative, deleting rows it lacks and stamping the marker", async () => {
    await seedShadow();
    const writer = poolWriter("pool-h", "h");
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 77, updatedAt: Date.now() - 10_000 } } }));
    authority();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(77);
    expect(getAccountQuota("pool-b")).toBeNull();
    observe(writer, 10, Date.now() - 4_000);
    await flushNow();
    expect(Object.keys(snapshot()).sort()).toEqual(["pool-a", "pool-h"]);
    expect(storeRows<{ value: string }>("SELECT value FROM meta WHERE name = 'handoff'")[0]?.value).toMatch(/^sqlite:/);
  });

  test("once marked, a changed JSON is ignored unless a re-import is explicitly requested", async () => {
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    await flushNow();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 99, updatedAt: Date.now() + 5_000 } } }));
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    expect(getAccountQuota("pool-b")?.weeklyPercent).toBe(8);
    await runQuotaHandoffAction("reimport");
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(99);
    expect(getAccountQuota("pool-b")).toBeNull();
    await flushNow();
    expect(Object.keys(snapshot())).toEqual(["pool-a"]);
  });

  test("after startup the legacy JSON is never written again and stays byte for byte as the rollback copy", async () => {
    await seedShadow();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 77, updatedAt: Date.now() } } }));
    const before = legacyBytes();
    const mtime = statSync(join(home, FILE)).mtimeMs;
    authority();
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 21 });
    await flushNow();
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 22 });
    await flushNow();
    expect(snapshot()["pool-b"]?.weeklyPercent).toBe(22);
    expect(legacyBytes()).toBe(before);
    expect(statSync(join(home, FILE)).mtimeMs).toBe(mtime);
  });

  test("a restart reproduces quota and history identically with no legacy JSON ever written", async () => {
    authority();
    const writer = poolWriter("pool-h", "h");
    const at = Date.now() - 5_000;
    observe(writer, 10, at);
    observe(writer, 20, at);
    observe(writer, 30, at - 500);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 40 });
    await flushNow();
    const history = getAccountQuotaHistory("pool-h");
    const quota = getAccountQuota("pool-a");
    expect(percents("pool-h")).toEqual([30, 10, 20]);
    restartQuotaCacheForTests();
    expect(getAccountQuotaHistory("pool-h")).toEqual(history);
    expect(getAccountQuota("pool-a")).toEqual(quota);
    expect(existsSync(join(home, FILE))).toBe(false);
  });

  test("a JSON the last reconciliation already saw cannot bring cleared rows back, and a clear never deletes it", async () => {
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() }, "pool-b": { weeklyPercent: 5, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await flushNow();
    clearAccountQuota("pool-a");
    await flushNow();
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(getAccountQuota("pool-b")?.weeklyPercent).toBe(5);
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-b")).toBeNull();
    expect(existsSync(join(home, FILE))).toBe(true);
  });

  test("the authority switch alone, without the store switch, changes nothing", async () => {
    delete process.env.OPENCODEX_QUOTA_SQLITE;
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    expect(existsSync(join(home, STORE))).toBe(false);
    expect(JSON.parse(legacyBytes()).quotas["pool-a"].weeklyPercent).toBe(10);
  });

  test("admission the hard lock governs is held until the store is read and the first commit is acknowledged", async () => {
    const cfg = { codexMainAccountHardLock: true };
    authority();
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    expect(quotaEvidenceReadyForAdmission()).toBe(false);
    await settleQuotaPersistenceForTests();
    expect(quotaEvidenceReadyForAdmission()).toBe(true);
    expect(getMainAccountHardLockStatus(cfg).state).toBe("unknown");
  });

  test("an unreadable store keeps the hard-lock routes held until a read and commit succeed", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const cfg = { codexMainAccountHardLock: true };
    authority();
    mkdirSync(join(home, STORE));
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    advance(3_000);
    await settleQuotaPersistenceForTests();
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    rmdirSync(join(home, STORE));
    advance(5_000);
    await settleQuotaPersistenceForTests();
    expect(getMainAccountHardLockStatus(cfg).state).toBe("unknown");
    warning.mockRestore();
  });

  test("without authority the hard lock never waits on the store", () => {
    delete process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY;
    expect(getMainAccountHardLockStatus({ codexMainAccountHardLock: true }).state).toBe("unknown");
  });

  async function authorityRunThatMovedPast(jsonValue: number, storeValue: number): Promise<void> {
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: jsonValue, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(jsonValue);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: storeValue });
    await flushNow();
    expect(JSON.parse(legacyBytes()).quotas["pool-a"].weeklyPercent).toBe(jsonValue);
    // A clock step or a restored file must not matter: the handoff, not any timestamp, decides.
    const future = new Date(Date.now() + 3_600_000);
    utimesSync(join(home, FILE), future, future);
    restartQuotaCacheForTests();
    delete process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY;
  }

  test("rolling back by unsetting authority exports the committed store to the JSON before it is read", async () => {
    await authorityRunThatMovedPast(42, 10);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
    expect(JSON.parse(legacyBytes()).quotas["pool-a"].weeklyPercent).toBe(10);
  });

  test("the export runs exactly once; a later JSON edit by a rolled-back image is imported exactly once on re-enable", async () => {
    await authorityRunThatMovedPast(42, 10);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("json");
    expect(storeRows<{ value: string }>("SELECT value FROM meta WHERE name = 'handoff'")[0]?.value).toMatch(/^json:/);
    restartQuotaCacheForTests();
    // The rolled-back image writes its own newer state to the JSON; a second start with authority off keeps it.
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 55, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(55);
    restartQuotaCacheForTests();
    authority();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(55);
    await flushNow();
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("sqlite");
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(55);
    // Owned by SQLite now: a JSON edit is ignored, whatever its timestamp.
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 99, updatedAt: Date.now() } } }));
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(55);
  });

  test("a crash before the import commit is acknowledged imports again; after it, never", async () => {
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    // Restart without letting the commit settle: no sidecar yet, so the JSON is still the owner.
    expect(existsSync(join(home, "codex-quota-handoff.json"))).toBe(false);
    restartQuotaCacheForTests();
    await settleQuotaPersistenceForTests();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await flushNow();
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("sqlite");
  });

  test("an explicit re-import goes through the handoff and imports the JSON once", async () => {
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await flushNow();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 7, updatedAt: Date.now() } } }));
    await runQuotaHandoffAction("reimport");
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(7);
    await flushNow();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 8, updatedAt: Date.now() } } }));
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(7);
  });

  test("a re-import of a malformed JSON edit fails and leaves ownership and the store alone", async () => {
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    writeFileSync(join(home, FILE), "{\"version\":1,\"quotas\":");
    await expect(runQuotaHandoffAction("reimport")).rejects.toThrow("ownership is unchanged");
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("sqlite");
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
  });

  test("a pending JSON save cannot replace a valid edit before it is re-imported", async () => {
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    await runQuotaHandoffAction("export");
    // The JSON writer is live again and holds an unsaved observation when the operator edits the file.
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 11 });
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 7, updatedAt: Date.now() } } }));
    await runQuotaHandoffAction("reimport");
    advance(10_000);
    await settleQuotaPersistenceForTests();
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(7);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(7);
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("json");
  });

  test("a handoff sidecar lost or malformed after a power cut never lets stale JSON overwrite committed SQLite", async () => {
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await flushNow();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    for (const damage of ["missing", "malformed"] as const) {
      if (damage === "missing") unlinkSync(join(home, "codex-quota-handoff.json"));
      else writeFileSync(join(home, "codex-quota-handoff.json"), "{\"owner\":");
      restartQuotaCacheForTests();
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
      await flushNow();
      expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
    }
  });

  test("the handoff sidecar and an exported JSON are written with fsync of the file and of its directory", async () => {
    const sync = spyOn(nodeFs, "fsyncSync");
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    sync.mockClear();
    await flushNow();
    // the temp file and its directory entry
    expect(sync.mock.calls.length).toBeGreaterThanOrEqual(2);
    sync.mockClear();
    restartQuotaCacheForTests();
    delete process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY;
    getAccountQuota("pool-a");
    // the exported JSON and the flipped sidecar: two durable writes, each syncing file and directory
    expect(sync.mock.calls.length).toBeGreaterThanOrEqual(4);
    sync.mockRestore();
  });

  test("a missing database that owns the data keeps the routes held and is never replaced until it is readable", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    restartQuotaCacheForTests();
    renameSync(join(home, STORE), join(home, `${STORE}.aside`));
    expect(inferenceHoldActive()).toBe(true);
    advance(5_000);
    await settleQuotaPersistenceForTests();
    advance(5_000);
    expect(inferenceHoldActive()).toBe(true);
    expect(existsSync(join(home, STORE))).toBe(false);
    renameSync(join(home, `${STORE}.aside`), join(home, STORE));
    advance(10_000);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(false);
    warning.mockRestore();
  });

  test("a replacement database under a SQLite ownership marker holds inference and is never read or re-stamped", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const failure = spyOn(console, "error").mockImplementation(() => {});
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    restartQuotaCacheForTests();
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(join(home, STORE + suffix))) renameSync(join(home, STORE + suffix), join(home, `${STORE}.original${suffix}`));
    // Readable, with the quota tables, but not the database whose commit the marker names.
    const replacement = new Database(join(home, STORE));
    replacement.exec("CREATE TABLE quota(accountId TEXT PRIMARY KEY, quotaJson TEXT, mainPolicyJson TEXT); INSERT INTO quota VALUES('pool-a', '{\"weeklyPercent\":99,\"updatedAt\":" + Date.now() + "}', NULL)");
    replacement.close();
    chmodSync(join(home, STORE), 0o600);
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(inferenceHoldActive()).toBe(true);
    advance(10_000);
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(true);
    expect(failure).toHaveBeenCalled();
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE name = 'meta'")[0]?.n).toBe(0);
    warning.mockRestore();
    failure.mockRestore();
  });

  test("an export refuses a database whose committed epoch differs from the marker, and ownership stays SQLite", async () => {
    const failure = spyOn(console, "error").mockImplementation(() => {});
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    const stamped = new Database(join(home, STORE));
    stamped.exec("UPDATE meta SET value = 'sqlite:99' WHERE name = 'handoff'");
    stamped.close();
    await expect(runQuotaHandoffAction("export")).rejects.toThrow("ownership epoch does not match");
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("sqlite");
    expect(storeRows<{ value: string }>("SELECT value FROM meta WHERE name = 'handoff'")[0]?.value).toBe("sqlite:99");
    failure.mockRestore();
  });

  test.skipIf(process.platform === "win32")("an export fails when the directory entry cannot be synced, leaving ownership with SQLite", async () => {
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    const sync = spyOn(nodeFs, "fsyncSync").mockImplementation(((descriptor: number) => {
      if (nodeFs.fstatSync(descriptor).isDirectory()) throw Object.assign(new Error("EIO: directory sync"), { code: "EIO" });
    }) as typeof nodeFs.fsyncSync);
    try {
      await expect(runQuotaHandoffAction("export")).rejects.toThrow("EIO");
    } finally { sync.mockRestore(); }
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("sqlite");
  });

  test("every JSON save after an export fsyncs the file and its directory while the JSON owns the data", async () => {
    authority();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    await runQuotaHandoffAction("export");
    const handle = await nodeFs.promises.open(join(home, FILE), "r");
    const syncs = spyOn(Object.getPrototypeOf(handle), "sync");
    await handle.close();
    try {
      setAccountQuotaFromParsed("pool-a", { weeklyPercent: 11 });
      await flushNow();
      expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(11);
      // the temp file's content and the directory entry that publishes it
      expect(syncs.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally { syncs.mockRestore(); }
    restartQuotaCacheForTests();
  });

  test("a failed export retries with backoff and neither the store nor the JSON is written until it succeeds", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    await authorityRunThatMovedPast(42, 10);
    unlinkSync(join(home, FILE));
    mkdirSync(join(home, FILE));
    const cfg = { codexMainAccountHardLock: true };
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 77 });
    advance(5_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
    expect(snapshot()["pool-b"]).toBeUndefined();
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("sqlite");
    rmdirSync(join(home, FILE));
    advance(10_000);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(10);
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(10);
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("json");
    expect(getMainAccountHardLockStatus(cfg).state).not.toBe("blocked");
    warning.mockRestore();
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("a fresh short reading beside stale weekly evidence does not lift the hold; a weekly reading with the short window's explicit absence does", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    await authorityRunThatMovedPast(42, 10);
    chmodSync(join(home, STORE), 0o000);
    const cfg = { codexMainAccountHardLock: true };
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    observeMainQuotaIdentity("fixture-main-a");
    const writer = captureMainQuotaWriter("fixture-main-a")!;
    const reset = Date.now() / 1000 + 3_600;
    const weekly = { weeklyPercent: 20, weeklyResetAt: reset };
    setAccountQuotaFromParsed("__main__", weekly, undefined, writer, weekly);
    const short = { shortPercent: 5, shortResetAt: reset, shortWindowSeconds: 18_000 };
    setAccountQuotaFromParsed("__main__", short, undefined, writer, short);
    // The merged policy now holds both windows, but the fresh reading carried only the short one.
    expect(getMainPolicyQuota()?.weeklyPercent).toBe(20);
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    const noShort = { weeklyPercent: 21, weeklyResetAt: reset, shortWindowAbsent: true as const };
    setAccountQuotaFromParsed("__main__", noShort, undefined, writer, noShort);
    expect(getMainAccountHardLockStatus(cfg).state).not.toBe("blocked");
    chmodSync(join(home, STORE), 0o600);
    warning.mockRestore();
  });

  test("an operator export hands the committed store to the JSON before a downgrade and the running process stops being the authority", async () => {
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await flushNow();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    const result = await runQuotaHandoffAction("export");
    expect(result).toMatchObject({ action: "export", owner: "json", changed: true });
    // The pending observation was committed first, then exported: an image that ignores the sidecar reads this.
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(10);
    expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("json");
    // No longer the authority: later observations keep the JSON current.
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 11 });
    await flushNow();
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas["pool-a"].weeklyPercent).toBe(11);
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(11);
    // A repeated export has nothing left to hand over.
    expect(await runQuotaHandoffAction("export")).toMatchObject({ owner: "json", changed: false });
    // A restart is the next authority start; it leaves the export behind.
    restartQuotaCacheForTests();
  });

  test("an export refuses while a pending hard-lock update cannot be committed, and ownership stays SQLite", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    authority();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: { "pool-a": { weeklyPercent: 42, updatedAt: Date.now() } } }));
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await flushNow();
    const jsonBefore = legacyBytes();
    jest.useRealTimers();
    try {
      // A request that times out is the commit failure the queue swallows; the export must not read it as success.
      setQuotaStoreRequestTimeoutForTests(0);
      setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
      await expect(runQuotaHandoffAction("export")).rejects.toThrow("not committed");
      expect(legacyBytes()).toBe(jsonBefore);
      expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("sqlite");
      // Once the store acknowledges the write, the same export succeeds and carries the newer value.
      setQuotaStoreRequestTimeoutForTests(undefined);
      expect(await runQuotaHandoffAction("export")).toMatchObject({ owner: "json", changed: true });
      expect(JSON.parse(legacyBytes()).quotas["pool-a"].weeklyPercent).toBe(10);
      expect(JSON.parse(readFileSync(join(home, "codex-quota-handoff.json"), "utf8")).owner).toBe("json");
    } finally { setQuotaStoreRequestTimeoutForTests(undefined); jest.useFakeTimers(); warning.mockRestore(); restartQuotaCacheForTests(); }
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("an unreadable committed store holds the hard-lock routes until fresh main evidence arrives", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    await authorityRunThatMovedPast(42, 10);
    chmodSync(join(home, STORE), 0o000);
    const cfg = { codexMainAccountHardLock: true };
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    expect(warning).toHaveBeenCalled();
    observeMainQuotaIdentity("fixture-main-a");
    const writer = captureMainQuotaWriter("fixture-main-a")!;
    const reset = Date.now() / 1000 + 3_600;
    // Partial evidence (one window) cannot lift the hold; the complete set can.
    const partial = { weeklyPercent: 20, weeklyResetAt: reset };
    setAccountQuotaFromParsed("__main__", partial, undefined, writer, partial);
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    const complete = { shortPercent: 5, shortResetAt: reset, shortWindowSeconds: 18_000, weeklyPercent: 20, weeklyResetAt: reset };
    setAccountQuotaFromParsed("__main__", complete, undefined, writer, complete);
    expect(getMainAccountHardLockStatus(cfg).state).not.toBe("blocked");
    chmodSync(join(home, STORE), 0o600);
    warning.mockRestore();
  });
});

describe("Codex quota store shutdown flush", () => {
  test("a final save that cannot be committed rejects and is logged, never reported as success", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const failure = spyOn(console, "error").mockImplementation(() => {});
    mkdirSync(join(home, STORE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await expect(flushQuotaPersistence(2_000, true)).rejects.toThrow("final quota save not stored");
    expect(failure).toHaveBeenCalled();
    rmdirSync(join(home, STORE));
    warning.mockRestore();
    failure.mockRestore();
  });

  test("a committed final save resolves with its row stored", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushQuotaPersistence(2_000, true);
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(10);
  });
});

describe("Codex quota store readiness", () => {
  beforeEach(() => { restartQuotaCacheForTests(); });
  test("with authority on, inference is held and readiness pending until the first commit is acknowledged", async () => {
    process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY = "1";
    expect(inferenceHoldActive()).toBe(true);
    expect(inferenceRefused()).toBe(true);
    expect(inferenceGateStatus()).toBe("pending");
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(false);
  });

  test("an unreadable store keeps the hold until a read and commit succeed", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY = "1";
    mkdirSync(join(home, STORE));
    expect(inferenceHoldActive()).toBe(true);
    advance(3_000);
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(true);
    rmdirSync(join(home, STORE));
    advance(5_000);
    // The poll that finds the store readable starts its first commit; the hold lifts once that is acknowledged.
    expect(inferenceHoldActive()).toBe(true);
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(false);
    warning.mockRestore();
  });

  test("with the authority switch unset nothing holds inference", () => {
    delete process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY;
    expect(inferenceHoldActive()).toBe(false);
  });
});

describe("Codex main policy under partial evidence", () => {
  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("a partial reading made while hydration is pending is replayed over the hydrated policy, not instead of it", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    observeMainQuotaIdentity("fixture-main-a");
    const writer = captureMainQuotaWriter("fixture-main-a")!;
    const reset = Date.now() / 1000 + 3_600;
    const now = Date.now();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: {}, mainPolicyQuota: { identityKey: writer.identityKey, quota: {
      weeklyPercent: 99, weeklyResetAt: reset, shortPercent: 10, shortResetAt: reset, shortWindowSeconds: 18_000, updatedAt: now } } }));
    chmodSync(join(home, FILE), 0o000);
    const partial = { shortPercent: 6, shortResetAt: reset, shortWindowSeconds: 18_000 };
    setAccountQuotaFromParsed("__main__", partial, undefined, writer, partial);
    chmodSync(join(home, FILE), 0o644);
    advance(1_000);
    const policy = getMainPolicyQuota();
    expect(policy?.weeklyPercent).toBe(99);
    expect(policy?.shortPercent).toBe(6);
    expect(getMainAccountHardLockStatus({ codexMainAccountHardLock: true }).state).toBe("blocked");
    warning.mockRestore();
  });
});

describe("Codex main policy evidence that clears a hold", () => {
  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("a short window retired while the disk read was pending stays retired when the read replays", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    observeMainQuotaIdentity("fixture-main-a");
    const writer = captureMainQuotaWriter("fixture-main-a")!;
    const reset = Date.now() / 1000 + 3_600;
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: {}, mainPolicyQuota: { identityKey: writer.identityKey, quota: {
      weeklyPercent: 30, weeklyResetAt: reset, shortPercent: 99, shortResetAt: reset, shortWindowSeconds: 18_000, updatedAt: Date.now() } } }));
    chmodSync(join(home, FILE), 0o000);
    const noShort = { weeklyPercent: 31, weeklyResetAt: reset, shortWindowAbsent: true as const };
    setAccountQuotaFromParsed("__main__", noShort, undefined, writer, noShort);
    chmodSync(join(home, FILE), 0o644);
    advance(1_000);
    const policy = getMainPolicyQuota();
    expect(policy?.weeklyPercent).toBe(31);
    expect(policy?.shortPercent).toBeUndefined();
    warning.mockRestore();
  });
});

describe("Codex quota store metrics", () => {
  test("a store commit is timed from post to acknowledgment on the quota save histogram, and startup readiness is logged once", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY = "1";
    restartQuotaCacheForTests();
    const before = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
    expect(inferenceHoldActive()).toBe(true);
    await settleQuotaPersistenceForTests();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBeGreaterThan(before);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    await flushNow();
    expect(info.mock.calls.filter(call => String(call[0]).includes("store ready"))).toHaveLength(1);
    info.mockRestore();
  });
});
