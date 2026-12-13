/**
 * Fixture teardown for quota producers. A debounced quota write resolves its destination
 * directory when its timer fires, so a case that restores `OPENCODEX_HOME` while one is pending
 * hands the write to the next case's home, and a settlement that gives up must not leave work
 * behind that mutates the next case's state. These cases run the real teardown over real homes.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicWrite from "../../src/config/atomic-write";
import { getAccountQuota, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { QUOTA_CACHE_FILENAME } from "../../src/codex/quota-handoff";
import { assertQuotaFixtureDrained, resetQuotaFixtureDrainForTests } from "../helpers/quota-fixture-drain";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { settleQuotaProducers, teardownQuotaFixture } from "../helpers/quota-settlement";

const DEBOUNCE_AND_MARGIN_MS = 2_600;
const previousHome = process.env.OPENCODEX_HOME;
let homeA: string;
let homeB: string;

beforeEach(async () => {
  homeA = mkdtempSync(join(tmpdir(), "ocx-quota-settle-a-"));
  homeB = mkdtempSync(join(tmpdir(), "ocx-quota-settle-b-"));
  process.env.OPENCODEX_HOME = homeA;
  expect((await settleQuotaProducers()).settled).toBe(true);
});

afterEach(async () => {
  resetQuotaFixtureDrainForTests();
  expect((await settleQuotaProducers()).settled).toBe(true);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  for (const dir of [homeA, homeB]) if (existsSync(dir)) removeTreeWithRetry(dir);
});

test("a pending quota write is settled in its own home before the next home is installed", async () => {
  setAccountQuotaFromParsed("fixture-account", { weeklyPercent: 10 });
  await teardownQuotaFixture({
    removeDirs: [],
    restore: () => { process.env.OPENCODEX_HOME = homeB; },
  });
  await Bun.sleep(DEBOUNCE_AND_MARGIN_MS);
  expect(existsSync(join(homeB, QUOTA_CACHE_FILENAME))).toBe(false);
});

test("a settlement that gives up cannot later clear the next case's quota, keeps its home, and blocks the next fixture", async () => {
  const realWrite = atomicWrite.atomicWriteFileAsync;
  let releaseWrite!: () => void;
  const held = new Promise<void>(resolve => { releaseWrite = resolve; });
  let writeStarted!: () => void;
  const writing = new Promise<void>(resolve => { writeStarted = resolve; });
  const spy = spyOn(atomicWrite, "atomicWriteFileAsync").mockImplementation(async (...args: Parameters<typeof realWrite>) => {
    writeStarted();
    await held;
    return realWrite(...args);
  });
  try {
    setAccountQuotaFromParsed("held-write", { weeklyPercent: 10 });
    const failed = teardownQuotaFixture({
      removeDirs: [homeA],
      restore: () => { process.env.OPENCODEX_HOME = homeB; },
      settle: () => settleQuotaProducers(300),
    });
    await writing;
    await expect(failed).rejects.toThrow(/did not settle within 300ms/);
    // The next case's globals are now in place, and the stalled writer is still running.
    expect(existsSync(homeA)).toBe(true);
    expect(() => installIsolatedCodexHome("ocx-quota-settle-next-")).toThrow(/previous case left quota producers running/);
    expect(() => assertQuotaFixtureDrained()).toThrow();
    setAccountQuotaFromParsed("next-case", { weeklyPercent: 5 });
    releaseWrite();
    await settleQuotaPersistenceForTests();
    await Bun.sleep(50);
    expect(getAccountQuota("next-case")?.weeklyPercent).toBe(5);
    // The write that was held completed into the home it started in.
    expect(existsSync(join(homeA, QUOTA_CACHE_FILENAME))).toBe(true);
    expect(existsSync(join(homeB, QUOTA_CACHE_FILENAME))).toBe(false);
  } finally {
    releaseWrite();
    spy.mockRestore();
  }
});

test("a settlement that throws still restores the globals, keeps the home, and blocks the next fixture", async () => {
  let restored = false;
  await expect(teardownQuotaFixture({
    removeDirs: [homeB],
    restore: () => { restored = true; },
    settle: async () => { throw new Error("final quota save not stored: the commit failed"); },
  })).rejects.toThrow(/final quota save not stored/);
  expect(restored).toBe(true);
  expect(existsSync(homeB)).toBe(true);
  expect(() => assertQuotaFixtureDrained()).toThrow(/final quota save not stored/);
});

test("a settled fixture restores the environment first, then removes both homes", async () => {
  const codexHome = installIsolatedCodexHome("ocx-quota-settle-codex-");
  const order: string[] = [];
  await teardownQuotaFixture({
    removeDirs: [homeB],
    codexHome,
    restore: () => { order.push(existsSync(homeB) && existsSync(codexHome.path) ? "restored-before-removal" : "removed-first"); },
  });
  expect(order).toEqual(["restored-before-removal"]);
  expect(existsSync(homeB)).toBe(false);
  expect(existsSync(codexHome.path)).toBe(false);
});

test("an unsettled fixture restores the Codex home environment but deletes neither directory", async () => {
  const previous = process.env.CODEX_HOME;
  const codexHome = installIsolatedCodexHome("ocx-quota-settle-codex-");
  await expect(teardownQuotaFixture({
    removeDirs: [homeB],
    codexHome,
    restore: () => {},
    settle: async () => ({ settled: false, failure: new Error("writer still running") }),
  })).rejects.toThrow(/writer still running/);
  expect(process.env.CODEX_HOME).toBe(previous);
  expect(existsSync(codexHome.path)).toBe(true);
  expect(existsSync(homeB)).toBe(true);
  removeTreeWithRetry(codexHome.path);
});
