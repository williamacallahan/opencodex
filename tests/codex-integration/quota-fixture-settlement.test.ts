/**
 * Fixture teardown for quota producers. A debounced quota write resolves its destination
 * directory when its timer fires, so a case that restores `OPENCODEX_HOME` while one is pending
 * hands the write to the next case's home. These cases pin the order the shared teardown owes:
 * settle first, then restore, and remove a home only when nothing can still write into it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { QUOTA_CACHE_FILENAME } from "../../src/codex/quota-handoff";
import { settleBackgroundWork, trackBackgroundWork } from "../../src/lib/background-work";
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
  expect((await settleQuotaProducers()).settled).toBe(true);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  clearAccountQuota();
  for (const dir of [homeA, homeB]) removeTreeWithRetry(dir);
});

test("a pending quota write follows the home that is current when its timer fires", async () => {
  setAccountQuotaFromParsed("fixture-account", { weeklyPercent: 10 });
  process.env.OPENCODEX_HOME = homeB;
  await Bun.sleep(DEBOUNCE_AND_MARGIN_MS);
  expect(existsSync(join(homeB, QUOTA_CACHE_FILENAME))).toBe(true);
});

test("settling before the restore keeps a pending quota write out of the next home", async () => {
  setAccountQuotaFromParsed("fixture-account", { weeklyPercent: 10 });
  expect((await settleQuotaProducers()).settled).toBe(true);
  process.env.OPENCODEX_HOME = homeB;
  await Bun.sleep(DEBOUNCE_AND_MARGIN_MS);
  expect(existsSync(join(homeB, QUOTA_CACHE_FILENAME))).toBe(false);
});

test("a producer that does not settle fails the case, restores the globals and keeps the home", async () => {
  let finishPrime!: () => void;
  void trackBackgroundWork("stalled-quota-prime", new Promise<void>(resolve => { finishPrime = resolve; }));
  let restored = false;
  try {
    await expect(teardownQuotaFixture({
      removeDirs: [homeB],
      restore: () => { restored = true; },
      settle: () => settleQuotaProducers(50),
    })).rejects.toThrow(/stalled-quota-prime/);
    expect(restored).toBe(true);
    expect(existsSync(homeB)).toBe(true);
  } finally {
    finishPrime();
    await settleBackgroundWork();
  }
});

test("a settlement that throws still restores the globals and keeps the home", async () => {
  let restored = false;
  await expect(teardownQuotaFixture({
    removeDirs: [homeB],
    restore: () => { restored = true; },
    settle: async () => { throw new Error("final quota save not stored: the commit failed"); },
  })).rejects.toThrow(/final quota save not stored/);
  expect(restored).toBe(true);
  expect(existsSync(homeB)).toBe(true);
});

test("a settled fixture removes its home after restoring", async () => {
  const order: string[] = [];
  await teardownQuotaFixture({
    removeDirs: [homeB],
    restore: () => { order.push(existsSync(homeB) ? "restore-while-home-exists" : "restore-after-removal"); },
  });
  expect(order).toEqual(["restore-while-home-exists"]);
  expect(existsSync(homeB)).toBe(false);
});
