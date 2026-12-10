import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAccountQuota, flushQuotaObservationsForTests, flushQuotaPersistence, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { CONFIG_UNINSTALL_MANIFEST, recordOwnedConfigPath } from "../../src/lib/config-ownership";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
const FILE = "codex-quota-cache.json";
let homes: string[];
let home: string;
let elapsed: number;
let restoreClock: () => void;

function advance(ms: number): void {
  elapsed += ms;
  jest.advanceTimersByTime(ms);
}

function snapshot(): Record<string, { weeklyPercent: number; updatedAt?: number; shortPercent?: number; shortObservedAt?: number }> {
  return JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas;
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocx-codex-quota-persist-"));
  homes = [home];
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  await flushQuotaObservationsForTests();
  jest.useFakeTimers();
  elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
  restoreClock = () => clock.mockRestore();
});

afterEach(async () => {
  clearAccountQuota();
  await flushQuotaObservationsForTests();
  restoreClock();
  jest.clearAllTimers();
  jest.useRealTimers();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  for (const path of homes) removeTreeWithRetry(path);
});

describe("Codex quota snapshot persistence", () => {
  test("a later snapshot follows an in-flight write", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await Promise.resolve();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });

  test("a clear during an in-flight write never leaves a partial file", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await Promise.resolve();
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    expect(existsSync(join(home, FILE))).toBe(false);
  });

  test("a short burst keeps the 2000 ms idle debounce and writes the latest quota", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(100);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(1_999);
    expect(existsSync(join(home, FILE))).toBe(false);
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
    expect(existsSync(join(oldHome, FILE))).toBe(false);
    advance(1);
    await settleQuotaPersistenceForTests();
    expect(snapshot()).toEqual({ "new-account": expect.objectContaining({ weeklyPercent: 15 }) });
  });

  test("a failed write remains best-effort and the next update gets a fresh debounce", async () => {
    mkdirSync(join(home, FILE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    expect(() => advance(2_000)).not.toThrow();
    await settleQuotaPersistenceForTests();
    rmdirSync(join(home, FILE));
    advance(10_000);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(1_999);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });

  test("a snapshot write registers its file with the home's uninstall manifest", async () => {
    recordOwnedConfigPath(home, join(home, "seed.json"));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    const manifest = JSON.parse(readFileSync(join(home, CONFIG_UNINSTALL_MANIFEST), "utf8")) as { paths: string[] };
    expect(manifest.paths.map(entry => entry.split(/[\\/]/).pop())).toContain(FILE);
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
    expect(existsSync(join(home, FILE))).toBe(false);
  });

  test("skips redundant disk writes for unchanged quota touches inside the 5-minute touch interval", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    const inoBefore = statSync(join(home, FILE)).ino;

    advance(60_000);
    const touchAt = Date.now();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    advance(15_000);
    await settleQuotaPersistenceForTests();
    expect(statSync(join(home, FILE)).ino).toBe(inoBefore);

    // Shutdown flush persists the coalesced touch without waiting for the 5-minute interval.
    await flushQuotaPersistence(500, true);
    expect(statSync(join(home, FILE)).ino).not.toBe(inoBefore);
    expect(snapshot()["pool-a"]?.updatedAt).toBe(touchAt);
    const inoAfterFlush = statSync(join(home, FILE)).ino;

    advance(5 * 60_000);
    const nextIntervalAt = Date.now();
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 25 });
    advance(2_000);
    await settleQuotaPersistenceForTests();
    expect(statSync(join(home, FILE)).ino).not.toBe(inoAfterFlush);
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

    advance(60_000);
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
