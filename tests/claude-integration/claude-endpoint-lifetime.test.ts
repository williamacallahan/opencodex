import { afterEach, expect } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flushQuotaPersistence, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { registerOptionalAsyncFlushHook } from "../../src/lib/optional-shutdown-hooks";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { captureConsoleEachTest } from "../helpers/captured-console";
import { createEndpointCase, installEndpointHooks, ownCleanup, test, testDir } from "../helpers/claude-endpoint-lifetime";

const consoleWarnings = captureConsoleEachTest(["warn"]);
installEndpointHooks();
/** The rejection message, or "resolved"; bun types `.rejects.toThrow` as void, so awaiting it is flagged. */
async function rejectionMessage(settling: Promise<unknown>): Promise<string> {
  try { await settling; } catch (error) { return error instanceof Error ? error.message : String(error); }
  return "resolved";
}
let postTeardownAssert: (() => void | Promise<void>) | undefined;
afterEach(async () => {
  const check = postTeardownAssert;
  postTeardownAssert = undefined;
  await check?.();
});

test("endpoint teardown aborts and joins the expired body before restoring its home", async () => {
  let restored = false, finalized = false, stops = 0, releases = 0;
  let releaseStop!: () => void;
  const heldStop = new Promise<void>(resolve => { releaseStop = resolve; });
  const owner = createEndpointCase(async () => { restored = true; });
  const server = owner.ownServer({ stop: async (_force?: boolean) => { stops++; await heldStop; } });
  owner.ownCleanup(() => { expect(finalized).toBe(true); releases++; });
  const body = owner.run(async () => {
    try { await new Promise<void>((_, reject) => owner.signal.addEventListener("abort", () => reject(owner.signal.reason), { once: true })); }
    finally { await server.stop(true); finalized = true; }
  });
  await Promise.resolve();
  const closing = owner.close();
  expect(owner.close()).toBe(closing);
  expect(owner.signal.aborted).toBe(true);
  expect(restored).toBe(false);
  expect(releases).toBe(0);
  expect(() => owner.assertClosed()).toThrow("did not settle");
  releaseStop();
  await closing;
  await body.catch(() => {});
  expect(stops).toBe(1);
  expect(finalized).toBe(true);
  expect(restored).toBe(true);
  expect(releases).toBe(1);
  owner.assertClosed();
});

test("endpoint stop failure attempts every owner and keeps the next-case fence closed", async () => {
  let restored = false, secondStopped = false;
  const owner = createEndpointCase(async () => { restored = true; });
  owner.ownServer({ stop() { throw new Error("fixture stop failed"); } });
  owner.ownServer({ stop() { secondStopped = true; } });
  expect(await rejectionMessage(owner.close())).toContain("endpoint shutdown failed");
  expect(secondStopped).toBe(true);
  expect(restored).toBe(false);
  expect(() => owner.assertClosed()).toThrow("did not settle");
});

test("endpoint drain deadline never restores a home while the body remains live", async () => {
  let restored = false, releaseBody!: () => void;
  const held = new Promise<void>(resolve => { releaseBody = resolve; });
  const owner = createEndpointCase(async () => { restored = true; }, 5);
  const body = owner.run(() => held);
  try {
    expect(await rejectionMessage(owner.close())).toContain("endpoint case drain timed out");
    expect(restored).toBe(false);
    expect(() => owner.assertClosed()).toThrow("did not settle");
  } finally { releaseBody(); await body; }
});

test("endpoint shutdown releases the real ledger before a different home can acquire it", async () => {
  const firstHome = join(testDir, "ledger-a"), nextHome = join(testDir, "ledger-b");
  mkdirSync(firstHome); mkdirSync(nextHome);
  const lease = acquireSpendLedgerOwner(firstHome);
  const release = ownCleanup(() => lease.release());
  let releaseStop!: () => void;
  const held = new Promise<void>(resolve => { releaseStop = resolve; });
  const owner = createEndpointCase(async () => {});
  owner.ownServer({ stop: async () => { await held; release(); } });
  const closing = owner.close();
  try { expect(() => acquireSpendLedgerOwner(nextHome)).toThrow("different state directory"); }
  finally { releaseStop(); await closing; }
  const next = acquireSpendLedgerOwner(nextHome);
  try { expect(next).toBeDefined(); } finally { next.release(); }
});

test("endpoint teardown joins a handle constructed after the body was aborted", async () => {
  const construct = Promise.withResolvers<void>(), stop = Promise.withResolvers<void>();
  let restored = false, stops = 0;
  const owner = createEndpointCase(async () => { restored = true; });
  const body = owner.run(async () => {
    await construct.promise;
    owner.ownServer({ stop: async () => { stops++; await stop.promise; } });
  });
  const closing = owner.close();
  construct.resolve();
  expect(await rejectionMessage(body)).toContain("endpoint case is closing");
  expect(stops).toBe(1);
  expect(restored).toBe(false);
  stop.resolve(); await closing;
  expect(restored).toBe(true);
  owner.assertClosed();
});

test("endpoint teardown releases a lease acquired after the body was aborted", async () => {
  const acquire = Promise.withResolvers<void>();
  let released = 0, bodySettled = false;
  const owner = createEndpointCase(async () => {});
  const body = owner.run(async () => {
    try { await acquire.promise; owner.ownCleanup(() => { expect(bodySettled).toBe(true); released++; }); }
    finally { bodySettled = true; }
  });
  const closing = owner.close(); acquire.resolve();
  expect(await rejectionMessage(body)).toContain("endpoint case is closing");
  await closing;
  expect(released).toBe(1);
  owner.assertClosed();
});

test("endpoint teardown flushes optional async persistence hooks while OPENCODEX_HOME still exists", async () => {
  const homeDuringTest = testDir;
  let flushed = false;
  let homeExistedDuringFlush = false;
  let flushErr: unknown;
  const detach = registerOptionalAsyncFlushHook("claude-endpoint-lifetime-test-flush", async () => {
    flushed = true;
    try {
      homeExistedDuringFlush = process.env.OPENCODEX_HOME === homeDuringTest && existsSync(homeDuringTest);
      writeFileSync(join(homeDuringTest, "flushed-before-remove.tmp"), "ok\n");
    } catch (error) {
      flushErr = error;
    } finally {
      detach();
    }
  });
  ownCleanup(() => {
    expect(flushed).toBe(false);
  });
  postTeardownAssert = () => {
    detach();
    expect(flushed).toBe(true);
    expect(homeExistedDuringFlush).toBe(true);
    expect(flushErr).toBeUndefined();
    expect(existsSync(homeDuringTest)).toBe(false);
  };
});

test("endpoint teardown outwaits quota snapshot writes that the bounded shutdown flush gave up on", async () => {
  // Each round queues one more snapshot write behind the previous, so writes are still in
  // flight when teardown reaches home removal, as on a slow disk against the 500 ms flush bound.
  const detach = registerOptionalAsyncFlushHook("claude-endpoint-lifetime-test-abandoned-flush", async () => {
    for (let round = 0; round < 25; round += 1) {
      setAccountQuotaFromParsed("pool-teardown", { weeklyPercent: round });
      void flushQuotaPersistence();
    }
  });
  postTeardownAssert = async () => {
    detach();
    await settleQuotaPersistenceForTests();
    expect(consoleWarnings.lines("warn")).toEqual([]);
  };
});
