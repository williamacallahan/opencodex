import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureMainQuotaWriter, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { quotaEvidenceReadyForAdmission, clearAccountQuota, flushQuotaObservationsForTests, flushQuotaPersistence, getAccountQuota, restartQuotaCacheForTests, runQuotaHandoffAction, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { HIGH_WATER_INTERVAL_MS } from "../../src/codex/quota-handoff";
import { quotaStoreWorkerStatsForTests, runQuotaStoreRequest } from "../../src/codex/quota-store-client";
import { inferenceHoldActive } from "../../src/lib/inference-hold";
import { snapshotRuntimeTelemetryCounters } from "../../src/lib/runtime-telemetry-store";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
const previousSwitch = process.env.OPENCODEX_QUOTA_SQLITE;
const previousAuthority = process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY;
const FILE = "codex-quota-cache.json";
const STORE = "codex-quota.sqlite";
const MARKER = "codex-quota-handoff.json";
let home: string;
let elapsed: number;
let restoreClock: () => void;

const advance = (ms: number): void => { elapsed += ms; jest.advanceTimersByTime(ms); };
async function flushNow(): Promise<void> { advance(2_000); await settleQuotaPersistenceForTests(); }
const authorityOn = (): void => { process.env.OPENCODEX_QUOTA_SQLITE = "1"; process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY = "1"; };
const switchesOff = (): void => { delete process.env.OPENCODEX_QUOTA_SQLITE; delete process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY; };
const readJson = (name: string): any => JSON.parse(readFileSync(join(home, name), "utf8"));
const marker = () => readJson(MARKER);
function storeRows<T>(sql: string): T[] {
  const db = new Database(join(home, STORE), { readonly: true });
  try { db.run("PRAGMA busy_timeout=2000"); return db.query<T, []>(sql).all(); } finally { db.close(); }
}
const meta = (name: string): string | undefined => storeRows<{ value: string }>(`SELECT value FROM meta WHERE name = '${name}'`)[0]?.value;
const writeLegacy = (quotas: Record<string, number>): void => writeFileSync(join(home, FILE), JSON.stringify({ version: 1,
  quotas: Object.fromEntries(Object.entries(quotas).map(([id, weeklyPercent]) => [id, { weeklyPercent, updatedAt: Date.now() }])) }));

/** A first enable: the JSON holds pool-a at 42, the import runs and its commit and marker are acknowledged. */
async function firstEnable(): Promise<void> {
  writeLegacy({ "pool-a": 42 });
  authorityOn();
  expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
  await flushNow();
}

/** A main-account hard lock the store has not committed yet. */
function pendHardLock(): void {
  observeMainQuotaIdentity("fixture-main-a");
  const writer = captureMainQuotaWriter("fixture-main-a")!;
  const reset = Date.now() / 1000 + 3_600;
  const lock = { shortPercent: 99, shortResetAt: reset, shortWindowSeconds: 18_000, weeklyPercent: 20, weeklyResetAt: reset };
  setAccountQuotaFromParsed("__main__", lock, undefined, writer, lock);
}

const logSpies: Array<{ mockRestore(): void }> = [];
function quietLogs() {
  const spy = (level: "warn" | "error" | "info") => { const s = spyOn(console, level).mockImplementation(() => {}); logSpies.push(s); return s; };
  return { warn: spy("warn"), error: spy("error"), info: spy("info") };
}
const heldLogs = (error: { mock: { calls: unknown[][] } }) => error.mock.calls.filter((call: unknown[]) => String(call[0]).includes("quota ownership is held"));

beforeEach(async () => {
  switchesOff();
  home = mkdtempSync(join(tmpdir(), "ocx-codex-quota-own-"));
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  restartQuotaCacheForTests();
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
  for (const spy of logSpies.splice(0)) spy.mockRestore();
  jest.clearAllTimers();
  jest.useRealTimers();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (previousSwitch === undefined) delete process.env.OPENCODEX_QUOTA_SQLITE; else process.env.OPENCODEX_QUOTA_SQLITE = previousSwitch;
  if (previousAuthority === undefined) delete process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY; else process.env.OPENCODEX_QUOTA_SQLITE_AUTHORITY = previousAuthority;
  restartQuotaCacheForTests();
  removeTreeWithRetry(home);
});

describe("Codex quota ownership: the one-way import", () => {
  test("the first enable imports the JSON once, stamps the store identity and the marker, and leaves the JSON untouched", async () => {
    writeLegacy({ "pool-a": 42 });
    const jsonBefore = readFileSync(join(home, FILE), "utf8");
    authorityOn();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    expect(inferenceHoldActive()).toBe(true);
    await flushNow();
    expect(inferenceHoldActive()).toBe(false);
    expect(meta("store_id")).toMatch(/^[0-9a-f]{32}$/);
    expect(meta("generation")).toBe("1");
    expect(marker()).toMatchObject({ owner: "sqlite", store_id: meta("store_id"), generation: 1 });
    expect(readFileSync(join(home, FILE), "utf8")).toBe(jsonBefore);
  });

  test("a restart loads the store and never imports the JSON again, whatever its content or age", async () => {
    await firstEnable();
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    await flushNow();
    const identity = meta("store_id");
    writeLegacy({ "pool-a": 99 });
    const future = new Date(Date.now() + 3_600_000);
    nodeFs.utimesSync(join(home, FILE), future, future);
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    expect(getAccountQuota("pool-b")?.weeklyPercent).toBe(8);
    await flushNow();
    expect(meta("store_id")).toBe(identity);
    expect(readJson(FILE).quotas["pool-a"].weeklyPercent).toBe(99);
  });

  test("a store that carries an identity but no marker (a crash between import and marker) is held, never adopted or re-imported", async () => {
    const logs = quietLogs();
    await firstEnable();
    unlinkSync(join(home, MARKER));
    const storeBefore = readFileSync(join(home, STORE));
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(inferenceHoldActive()).toBe(true);
    advance(10_000);
    await settleQuotaPersistenceForTests();
    expect(existsSync(join(home, MARKER))).toBe(false);
    expect(readFileSync(join(home, STORE)).equals(storeBefore)).toBe(true);
    expect(heldLogs(logs.error)[0]?.[0]).toContain("no marker names an owner");
  });

  test.skipIf(process.platform === "win32")("a marker whose directory entry cannot be synced aborts the start into the held state", async () => {
    const logs = quietLogs();
    writeLegacy({ "pool-a": 42 });
    const sync = spyOn(nodeFs, "fsyncSync").mockImplementation(((descriptor: number) => {
      if (nodeFs.fstatSync(descriptor).isDirectory()) throw Object.assign(new Error("EIO: directory sync"), { code: "EIO" });
    }) as typeof nodeFs.fsyncSync);
    try {
      authorityOn();
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
      await flushNow();
      expect(inferenceHoldActive()).toBe(true);
      expect(heldLogs(logs.error)[0]?.[0]).toContain("marker could not be written");
      // Held for good: later observations are never committed.
      setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
      await flushNow();
      expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = 'pool-b'")[0]?.n).toBe(0);
    } finally { sync.mockRestore(); }
  });
});

describe("Codex quota ownership: clear-all", () => {
  test("a clear-all empties the owned store under its identity and never touches or re-imports the JSON", async () => {
    quietLogs();
    await firstEnable();
    const jsonBefore = readFileSync(join(home, FILE), "utf8");
    const identity = meta("store_id");
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    await flushNow();
    expect(meta("store_id")).toBe(identity);
    expect(readFileSync(join(home, FILE), "utf8")).toBe(jsonBefore);
  });

  test("a clear-all before the first import adopts an empty store, so the JSON is never imported over it", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    authorityOn();
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(marker()).toMatchObject({ owner: "sqlite", store_id: meta("store_id") });
  });
});

describe("Codex quota ownership: ambiguity is held, never resolved", () => {
  const damage: Record<string, () => void> = {
    "the database is missing": () => { for (const suffix of ["", "-wal", "-shm"]) if (existsSync(join(home, STORE + suffix))) unlinkSync(join(home, STORE + suffix)); },
    "the database is empty": () => {
      damage["the database is missing"]!();
      const empty = new Database(join(home, STORE));
      empty.run("CREATE TABLE unrelated(a)");
      empty.close();
      chmodSync(join(home, STORE), 0o600);
    },
    "the database was replaced": () => {
      const db = new Database(join(home, STORE));
      db.run("UPDATE meta SET value = 'ffffffffffffffffffffffffffffffff' WHERE name = 'store_id'");
      db.close();
    },
    "the database generation is older than the marker's": () => {
      writeFileSync(join(home, MARKER), JSON.stringify({ version: 2, owner: "sqlite", store_id: meta("store_id"), generation: 3 }));
    },
    "the marker is unreadable": () => { writeFileSync(join(home, MARKER), "{\"owner\":"); },
  };

  for (const [name, apply] of Object.entries(damage)) {
    test(`${name}: inference stays held, neither store is written, and the reason is logged once a minute`, async () => {
      const logs = quietLogs();
      await firstEnable();
      restartQuotaCacheForTests();
      apply();
      const jsonBefore = readFileSync(join(home, FILE), "utf8");
      const markerBefore = readFileSync(join(home, MARKER));
      const storeBefore = existsSync(join(home, STORE)) ? readFileSync(join(home, STORE)) : undefined;
      const failuresBefore = snapshotRuntimeTelemetryCounters().storageWriteFailures.quota_store;
      expect(getAccountQuota("pool-a")).toBeNull();
      expect(inferenceHoldActive()).toBe(true);
      expect(quotaEvidenceReadyForAdmission()).toBe(false);
      setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
      for (let i = 0; i < 4; i += 1) { advance(10_000); await settleQuotaPersistenceForTests(); }
      expect(inferenceHoldActive()).toBe(true);
      // 40 s of retries logged one line; the next minute logs the next.
      expect(heldLogs(logs.error)).toHaveLength(1);
      advance(30_000);
      await settleQuotaPersistenceForTests();
      getAccountQuota("pool-a");
      expect(heldLogs(logs.error)).toHaveLength(2);
      expect(snapshotRuntimeTelemetryCounters().storageWriteFailures.quota_store).toBe(failuresBefore + 2);
      expect(readFileSync(join(home, FILE), "utf8")).toBe(jsonBefore);
      expect(readFileSync(join(home, MARKER)).equals(markerBefore) || name === "the database generation is older than the marker's").toBe(true);
      if (storeBefore) expect(readFileSync(join(home, STORE)).equals(storeBefore)).toBe(true);
      else expect(existsSync(join(home, STORE))).toBe(false);
    });
  }

  test("an operator repair that restores the matching database is picked up without a restart", async () => {
    quietLogs();
    await firstEnable();
    const identity = meta("store_id");
    restartQuotaCacheForTests();
    damage["the database was replaced"]!();
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(inferenceHoldActive()).toBe(true);
    const repair = new Database(join(home, STORE));
    repair.run("UPDATE meta SET value = ? WHERE name = 'store_id'", [identity!]);
    repair.close();
    advance(10_000);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(false);
  });

  test("a commit is refused when the database identity changes under a running process", async () => {
    const logs = quietLogs();
    await firstEnable();
    const tampered = new Database(join(home, STORE));
    tampered.run("UPDATE meta SET value = 'ffffffffffffffffffffffffffffffff' WHERE name = 'store_id'");
    tampered.close();
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    await flushNow();
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = 'pool-b'")[0]?.n).toBe(0);
    expect(logs.warn.mock.calls.some((call: unknown[]) => String(call[0]).includes("identity changed"))).toBe(true);
  });

  test("with the switches unset and a marker naming SQLite, inference is held and the stale JSON is neither read nor written", async () => {
    const logs = quietLogs();
    await firstEnable();
    restartQuotaCacheForTests();
    const jsonBefore = readFileSync(join(home, FILE), "utf8");
    for (const shadowOnly of [false, true]) {
      switchesOff();
      if (shadowOnly) process.env.OPENCODEX_QUOTA_SQLITE = "1";
      restartQuotaCacheForTests();
      expect(getAccountQuota("pool-a")).toBeNull();
      expect(inferenceHoldActive()).toBe(true);
      setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
      advance(12_000);
      await settleQuotaPersistenceForTests();
      expect(readFileSync(join(home, FILE), "utf8")).toBe(jsonBefore);
      expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = 'pool-b'")[0]?.n).toBe(0);
      clearAccountQuota();
      await settleQuotaPersistenceForTests();
      expect(readFileSync(join(home, FILE), "utf8")).toBe(jsonBefore);
    }
    expect(heldLogs(logs.error)[0]?.[0]).toContain("authority switch is unset");
  });

  test("with the switches unset and no marker the legacy JSON path runs with no store, no marker and no hold", async () => {
    writeLegacy({ "pool-a": 42 });
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    expect(inferenceHoldActive()).toBe(false);
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    await flushNow();
    expect(readJson(FILE).quotas["pool-b"].weeklyPercent).toBe(8);
    expect(existsSync(join(home, STORE))).toBe(false);
    expect(existsSync(join(home, MARKER))).toBe(false);
  });
});

describe("Codex quota ownership: the operator export is the only way back", () => {
  test("the export writes the in-memory state, a pending hard lock included, flips the marker, and leaves the process held", async () => {
    quietLogs();
    await firstEnable();
    pendHardLock();
    const result = await runQuotaHandoffAction("export");
    expect(result).toMatchObject({ action: "export", owner: "json", generation: 2, changed: true });
    const exported = readJson(FILE);
    expect(exported.quotas["pool-a"].weeklyPercent).toBe(42);
    expect(exported.mainPolicyQuota.quota.shortPercent).toBe(99);
    expect(marker()).toMatchObject({ owner: "json", store_id: meta("store_id"), generation: 2 });
    expect(inferenceHoldActive()).toBe(true);
    // Terminal: later observations reach neither store, and a repeated export is a no-op.
    const jsonBytes = readFileSync(join(home, FILE), "utf8");
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    for (let i = 0; i < 3; i += 1) { advance(10_000); await settleQuotaPersistenceForTests(); }
    expect(readFileSync(join(home, FILE), "utf8")).toBe(jsonBytes);
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId IN ('pool-b', '__main__')")[0]?.n).toBe(0);
    expect(await runQuotaHandoffAction("export")).toMatchObject({ owner: "json", changed: false });
  });

  test("restarting with the switches unset after an export uses the exported JSON as today, and turning authority back on is held", async () => {
    const logs = quietLogs();
    await firstEnable();
    pendHardLock();
    await runQuotaHandoffAction("export");
    restartQuotaCacheForTests();
    switchesOff();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    expect(inferenceHoldActive()).toBe(false);
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    await flushNow();
    expect(readJson(FILE).quotas["pool-b"].weeklyPercent).toBe(8);
    expect(readJson(FILE).mainPolicyQuota.quota.shortPercent).toBe(99);
    restartQuotaCacheForTests();
    authorityOn();
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(inferenceHoldActive()).toBe(true);
    expect(heldLogs(logs.error).at(-1)?.[0]).toContain("exported to the JSON");
  });

  test("an in-flight save that failed is not lost: its hard lock is in the exported JSON and the store never received it", async () => {
    quietLogs();
    await firstEnable();
    const tampered = new Database(join(home, STORE));
    tampered.run("UPDATE meta SET value = 'ffffffffffffffffffffffffffffffff' WHERE name = 'store_id'");
    tampered.close();
    pendHardLock();
    // The debounce fires and the commit is refused by the identity check: the save is in flight and fails.
    advance(2_000);
    const result = await runQuotaHandoffAction("export");
    expect(result.changed).toBe(true);
    expect(readJson(FILE).mainPolicyQuota.quota.shortPercent).toBe(99);
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = '__main__'")[0]?.n).toBe(0);
  });

  test.skipIf(process.platform === "win32")("an export whose directory sync fails reports it, leaves the marker on SQLite, keeps saves paused, and can be retried", async () => {
    quietLogs();
    await firstEnable();
    pendHardLock();
    const sync = spyOn(nodeFs, "fsyncSync").mockImplementation(((descriptor: number) => {
      if (nodeFs.fstatSync(descriptor).isDirectory()) throw Object.assign(new Error("EIO: directory sync"), { code: "EIO" });
    }) as typeof nodeFs.fsyncSync);
    try {
      expect(String(await runQuotaHandoffAction("export").catch((error: Error) => error.message))).toContain("EIO");
    } finally { sync.mockRestore(); }
    expect(marker()).toMatchObject({ owner: "sqlite", generation: 1 });
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    advance(12_000);
    await settleQuotaPersistenceForTests();
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = 'pool-b'")[0]?.n).toBe(0);
    expect(await runQuotaHandoffAction("export")).toMatchObject({ owner: "json", changed: true });
    expect(marker()).toMatchObject({ owner: "json" });
    expect(readJson(FILE).quotas["pool-b"].weeklyPercent).toBe(8);
  });

  test("an export is refused by a process that holds no state loaded from a store it owns", async () => {
    quietLogs();
    expect(String(await runQuotaHandoffAction("export").catch((error: Error) => error.message))).toContain("nothing to export");
    await firstEnable();
    restartQuotaCacheForTests();
    unlinkSync(join(home, MARKER));
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(String(await runQuotaHandoffAction("export").catch((error: Error) => error.message))).toContain("nothing to export");
    expect(existsSync(join(home, MARKER))).toBe(false);
  });
});

describe("Codex quota store worker: a real exit", () => {
  const empty = { quotaUpserts: [], quotaDeletes: [], sampleInserts: [], sampleDeletes: [] };

  test("a worker thread that ends itself rejects what it held, is forgotten, and the next request spawns a fresh one", async () => {
    jest.useRealTimers();
    try {
      await runQuotaStoreRequest({ op: "commit", dir: home, changes: empty });
      const live = quotaStoreWorkerStatsForTests().live;
      expect(String(await runQuotaStoreRequest({ op: "exit" }).catch((error: Error) => error.message))).toContain("exited");
      expect(quotaStoreWorkerStatsForTests().live).toBe(live - 1);
      await runQuotaStoreRequest({ op: "commit", dir: home, changes: empty });
      expect(quotaStoreWorkerStatsForTests()).toMatchObject({ live, maxLive: 1 });
    } finally { jest.useFakeTimers(); }
  });

  test("a worker that exits ahead of the startup commit delays readiness by one retry, never wedges it", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    // The exit is queued before the startup commit, so the commit is posted to a worker that is already gone.
    void runQuotaStoreRequest({ op: "exit" }).catch(() => undefined);
    authorityOn();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    expect(inferenceHoldActive()).toBe(true);
    for (let i = 0; i < 6 && inferenceHoldActive(); i += 1) { advance(5_000); await settleQuotaPersistenceForTests(); }
    expect(inferenceHoldActive()).toBe(false);
    expect(meta("store_id")).toMatch(/^[0-9a-f]{32}$/);
    expect(marker().owner).toBe("sqlite");
  });
});

const failDirectorySync = () => spyOn(nodeFs, "fsyncSync").mockImplementation(((descriptor: number) => {
  if (nodeFs.fstatSync(descriptor).isDirectory()) throw Object.assign(new Error("EIO: directory sync"), { code: "EIO" });
}) as typeof nodeFs.fsyncSync);

describe("Codex quota ownership: review hardening", () => {
  test.skipIf(process.platform === "win32")("a marker write that fails after the import commit is retried in place until it lands, without a restart", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    const sync = failDirectorySync();
    try {
      authorityOn();
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
      await flushNow();
      advance(5_000);
      await settleQuotaPersistenceForTests();
      expect(inferenceHoldActive()).toBe(true);
    } finally { sync.mockRestore(); }
    advance(5_000);
    await settleQuotaPersistenceForTests();
    expect(marker()).toMatchObject({ owner: "sqlite", store_id: meta("store_id") });
    expect(inferenceHoldActive()).toBe(false);
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    await flushNow();
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = 'pool-b'")[0]?.n).toBe(1);
  });

  test("a clear-all inside the import window still gets its marker, so the next start loads instead of holding", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    authorityOn();
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    expect(marker()).toMatchObject({ owner: "sqlite", store_id: meta("store_id") });
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(false);
  });

  test("a database restored from an older backup of the same store is behind its high-water mark and is held", async () => {
    const logs = quietLogs();
    await firstEnable();
    // A backup is the database with its log; a store restored without the log cannot be opened read-only at all.
    const backedUp = ["", "-wal"].filter(suffix => existsSync(join(home, STORE + suffix)));
    for (const suffix of backedUp) copyFileSync(join(home, STORE + suffix), join(home, `backup.sqlite${suffix}`));
    advance(HIGH_WATER_INTERVAL_MS + 10_000);
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    await flushNow();
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-b")?.weeklyPercent).toBe(8);
    restartQuotaCacheForTests();
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(join(home, STORE + suffix))) unlinkSync(join(home, STORE + suffix));
    for (const suffix of backedUp) { copyFileSync(join(home, `backup.sqlite${suffix}`), join(home, STORE + suffix)); chmodSync(join(home, STORE + suffix), 0o600); }
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(inferenceHoldActive()).toBe(true);
    expect(heldLogs(logs.error)[0]?.[0]).toContain("high-water");
  });

  test("the high-water mark follows the checkpointed commit sequence, never the acknowledged count", async () => {
    await firstEnable();
    const mark = (): number => readJson("codex-quota-highwater.json").commit_seq;
    expect(mark()).toBe(1);
    // A reader holding an old snapshot keeps the checkpoint short of the new commits.
    const reader = new Database(join(home, STORE), { readonly: true });
    reader.exec("BEGIN");
    reader.query("SELECT count(*) FROM quota").get();
    try {
      advance(HIGH_WATER_INTERVAL_MS + 10_000);
      setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
      await flushNow();
      expect(meta("commit_seq")).toBe("2");
      expect(mark()).toBe(1);
    } finally { reader.exec("ROLLBACK"); reader.close(); }
    advance(HIGH_WATER_INTERVAL_MS + 10_000);
    setAccountQuotaFromParsed("pool-c", { weeklyPercent: 9 });
    await flushNow();
    expect(meta("commit_seq")).toBe("3");
    expect(mark()).toBe(3);
  });

  test("a -wal file left without its database is held and never adopted by a new database", async () => {
    const logs = quietLogs();
    await firstEnable();
    restartQuotaCacheForTests();
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(join(home, STORE + suffix))) unlinkSync(join(home, STORE + suffix));
    writeFileSync(join(home, `${STORE}-wal`), "");
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(inferenceHoldActive()).toBe(true);
    advance(10_000);
    await settleQuotaPersistenceForTests();
    expect(existsSync(join(home, STORE))).toBe(false);
    expect(heldLogs(logs.error)[0]?.[0]).toContain("-wal or -shm");
  });

  test.skipIf(process.platform === "win32")("an export that fails leaves the process held and counted, and a repeat succeeds", async () => {
    quietLogs();
    await firstEnable();
    pendHardLock();
    const before = snapshotRuntimeTelemetryCounters().storageWriteFailures.quota_store;
    const sync = failDirectorySync();
    try { await runQuotaHandoffAction("export").catch(() => undefined); } finally { sync.mockRestore(); }
    expect(inferenceHoldActive()).toBe(true);
    expect(snapshotRuntimeTelemetryCounters().storageWriteFailures.quota_store).toBeGreaterThan(before);
    expect(marker().owner).toBe("sqlite");
    expect(await runQuotaHandoffAction("export")).toMatchObject({ owner: "json", changed: true });
  });

  test("concurrent exports share one run and bump the generation once", async () => {
    quietLogs();
    await firstEnable();
    const results = await Promise.all([runQuotaHandoffAction("export"), runQuotaHandoffAction("export")]);
    expect(results.map(result => result.generation)).toEqual([2, 2]);
    expect(marker().generation).toBe(2);
  });

  for (const [name, content] of [["malformed", "{\"owner\":"], ["version 1 json", JSON.stringify({ version: 1, owner: "json", epoch: 4 })]] as const) {
    test(`with the switches unset a ${name} marker is ignored: the legacy JSON runs, no hold, the marker untouched`, async () => {
      writeLegacy({ "pool-a": 42 });
      writeFileSync(join(home, MARKER), content);
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
      expect(inferenceHoldActive()).toBe(false);
      expect(quotaEvidenceReadyForAdmission()).toBe(true);
      setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
      await flushNow();
      expect(readJson(FILE).quotas["pool-b"].weeklyPercent).toBe(8);
      expect(readFileSync(join(home, MARKER), "utf8")).toBe(content);
      expect(existsSync(join(home, STORE))).toBe(false);
    });
  }
});

describe("Codex quota ownership: owed marker follow-ups", () => {
  test.skipIf(process.platform === "win32")("a clear-all on the first start owes its marker with the same hold and in-place retry as an import", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    const sync = failDirectorySync();
    try {
      authorityOn();
      clearAccountQuota();
      await settleQuotaPersistenceForTests();
      expect(inferenceHoldActive()).toBe(true);
    } finally { sync.mockRestore(); }
    advance(5_000);
    await settleQuotaPersistenceForTests();
    expect(marker()).toMatchObject({ owner: "sqlite", store_id: meta("store_id") });
    advance(10_000);
    await settleQuotaPersistenceForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    expect(inferenceHoldActive()).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a clear-all during the marker-retry hold empties the store once the marker lands, so cleared rows never return", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    const sync = failDirectorySync();
    try {
      authorityOn();
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
      await flushNow();
      expect(inferenceHoldActive()).toBe(true);
      clearAccountQuota();
      await settleQuotaPersistenceForTests();
    } finally { sync.mockRestore(); }
    advance(5_000);
    await settleQuotaPersistenceForTests();
    advance(10_000);
    await settleQuotaPersistenceForTests();
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota")[0]?.n).toBe(0);
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a shutdown flush with the marker still owed makes a last attempt", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    const sync = failDirectorySync();
    try {
      authorityOn();
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
      await flushNow();
      expect(inferenceHoldActive()).toBe(true);
      // The failed write may have left a file behind; the shutdown attempt has to produce it itself.
      unlinkSync(join(home, MARKER));
    } finally { sync.mockRestore(); }
    await flushQuotaPersistence(2_000, true).catch(() => undefined);
    expect(marker()).toMatchObject({ owner: "sqlite", store_id: meta("store_id") });
  });
});

describe("Codex quota ownership: shutdown with a clear-all owed to the store", () => {
  test.skipIf(process.platform === "win32")("a shutdown flush that lands the marker empties the store, then saves the lock learned after the clear", async () => {
    quietLogs();
    writeLegacy({ "pool-a": 42 });
    const sync = failDirectorySync();
    try {
      authorityOn();
      expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
      await flushNow();
      expect(inferenceHoldActive()).toBe(true);
      clearAccountQuota();
      pendHardLock();
      await settleQuotaPersistenceForTests();
    } finally { sync.mockRestore(); }
    await flushQuotaPersistence(2_000, true);
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-a")).toBeNull();
    await settleQuotaPersistenceForTests();
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = '__main__'")[0]?.n).toBe(1);
    expect(storeRows<{ n: number }>("SELECT count(*) AS n FROM quota WHERE accountId = 'pool-a'")[0]?.n).toBe(0);
    expect(inferenceHoldActive()).toBe(false);
  });
});

describe("Codex quota ownership: shutdown closes the write handle", () => {
  test("the shutdown flush closes the worker's handle after the last commit, and the next start reads the settled store", async () => {
    quietLogs();
    await firstEnable();
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 8 });
    expect((await runQuotaStoreRequest({ op: "stats" })).handle?.open).toBe(true);
    await flushQuotaPersistence(2_000, true);
    expect((await runQuotaStoreRequest({ op: "stats" })).handle?.open).toBe(false);
    restartQuotaCacheForTests();
    expect(getAccountQuota("pool-b")?.weeklyPercent).toBe(8);
    expect(getAccountQuota("pool-a")?.weeklyPercent).toBe(42);
    await settleQuotaPersistenceForTests();
    expect(inferenceHoldActive()).toBe(false);
  });
});
