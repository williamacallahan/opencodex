/**
 * Final sandbox cleanup waits for the quota persistence chain. A fixture home can sit inside the
 * sandbox root, and a quota write still held (or a fixture left undrained) must keep that root
 * instead of letting the write recreate files in a deleted tree.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicWrite from "../../src/config/atomic-write";
import { setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { markQuotaFixtureUndrained, resetQuotaFixtureDrainForTests } from "../helpers/quota-fixture-drain";
import { QUOTA_TEARDOWN_HOOK_MS, teardownQuotaFixture } from "../helpers/quota-settlement";
import { quotaPersistenceSettledForSandbox } from "../helpers/sandbox-quota-barrier";
import {
  SANDBOX_CLEANUP_HOOK_MS, SANDBOX_PRODUCER_DRAIN_MS, SANDBOX_QUOTA_JOIN_MS, SANDBOX_REAP_WAIT_MS, createTestSandboxCleanup,
} from "../helpers/test-sandbox-cleanup";

const previousHome = process.env.OPENCODEX_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-sandbox-barrier-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(async () => {
  resetQuotaFixtureDrainForTests();
  await teardownQuotaFixture({
    removeDirs: [home],
    restore: () => {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    },
  });
}, QUOTA_TEARDOWN_HOOK_MS);

function cleanupOver(barrierMs: number) {
  let removals = 0;
  const cleanup = createTestSandboxCleanup({
    drainProducers: async () => {},
    quotaPersistenceSettled: () => quotaPersistenceSettledForSandbox(barrierMs),
    waitForReaps: async () => {},
    hasPendingReaps: () => false,
    remove: () => { removals += 1; },
  });
  return { cleanup, removals: () => removals };
}

test("final sandbox cleanup keeps the root while a quota write is still held, and removes it once the write lands", async () => {
  const realWrite = atomicWrite.atomicWriteFileAsync;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  const spy = spyOn(atomicWrite, "atomicWriteFileAsync").mockImplementation(async (...args: Parameters<typeof realWrite>) => {
    started();
    await held;
    return realWrite(...args);
  });
  // A held write needs the async publisher; Windows hardening publishes synchronously and cannot be held.
  atomicWrite.setWindowsHardeningForTests(false);
  try {
    setAccountQuotaFromParsed("held-write", { weeklyPercent: 10 });
    const blocked = cleanupOver(300);
    const failed = blocked.cleanup.afterAll().then(() => "finished", (error: Error) => error.message);
    await writing;
    expect(await failed).toMatch(/quota persistence had not settled/);
    expect(blocked.removals()).toBe(0);
    // The exit hook never removes a root whose barrier did not finish.
    blocked.cleanup.onExit();
    expect(blocked.removals()).toBe(0);

    release();
    const settled = cleanupOver(5_000);
    await settled.cleanup.afterAll();
    expect(settled.removals()).toBe(1);
  } finally {
    release();
    await settleQuotaPersistenceForTests();
    atomicWrite.setWindowsHardeningForTests(null);
    spy.mockRestore();
  }
});

test("final sandbox cleanup keeps the root of a fixture that was left undrained", async () => {
  markQuotaFixtureUndrained("a previous case's quota writer did not settle");
  const undrained = cleanupOver(300);
  const outcome = await undrained.cleanup.afterAll().then(() => "finished", (error: Error) => error.message);
  expect(outcome).toMatch(/quota persistence had not settled/);
  expect(undrained.removals()).toBe(0);
});

test("the preload's sandbox cleanup is wired to the barrier", () => {
  const source = readFileSync(join(import.meta.dir, "..", "preload.ts"), "utf8");
  expect(source).toContain("quotaPersistenceSettled");
  expect(source).toContain("quotaPersistenceSettledForSandbox");
});

test("the preload's final afterAll names a budget that covers its sequential waits", () => {
  expect(SANDBOX_CLEANUP_HOOK_MS).toBeGreaterThanOrEqual(SANDBOX_PRODUCER_DRAIN_MS + SANDBOX_QUOTA_JOIN_MS + SANDBOX_REAP_WAIT_MS);
  expect(SANDBOX_QUOTA_JOIN_MS).toBeGreaterThan(0);
  const source = readFileSync(join(import.meta.dir, "..", "preload.ts"), "utf8");
  expect(source).toMatch(/afterAll\(async \(\) => \{\s*await cleanup\.afterAll\(\);[\s\S]*?\}, SANDBOX_CLEANUP_HOOK_MS\);/);
  expect(source).toContain("timeoutMs: SANDBOX_PRODUCER_DRAIN_MS");
});
