/**
 * The pool-retry harness keeps its quota probes off the network for its whole life: its own client
 * goes through the fetch guard, the guard stays installed while the listeners stop and the quota
 * producers settle, and a settlement that fails leaves outbound fetch closed for the rest of the file.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as atomicWrite from "../../src/config/atomic-write";
import { settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { CODEX_USAGE_URL, takeUnexpectedExternalFetches } from "../helpers/codex-usage-fetch-guard";
import { createPoolRetryHarness } from "../helpers/codex-pool-retry";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { POOL_RETRY_TEST_DIR, canonicalDirect, redirectCanonicalCodexTo } from "../helpers/pool-retry-harness";
import { resetQuotaFixtureDrainForTests, assertQuotaFixtureDrained } from "../helpers/quota-fixture-drain";
import { QUOTA_TEARDOWN_HOOK_MS, teardownQuotaFixture } from "../helpers/quota-settlement";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

const realFetch = globalThis.fetch;
const previousHome = process.env.OPENCODEX_HOME;
const proxiesSeen: unknown[] = [];
/** The fetch the harness was built on: it records how each request reached it. */
const recordingFetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
  proxiesSeen.push((init as { proxy?: unknown } | undefined)?.proxy);
  return realFetch(input, init);
}, { preconnect: realFetch.preconnect }) as typeof fetch;
const { startPoolRetryHarness, stopPoolRetryHarness } = createPoolRetryHarness({
  testDir: POOL_RETRY_TEST_DIR, originalFetch: recordingFetch, redirectCanonicalCodexTo, canonicalDirect,
});
let isolatedCodexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  proxiesSeen.length = 0;
  isolatedCodexHome = installIsolatedCodexHome("ocx-pool-retry-guard-codex-");
});

afterEach(async () => {
  // This file provokes an undrained fixture on purpose; its own cleanup is the guarded teardown.
  resetQuotaFixtureDrainForTests();
  takeUnexpectedExternalFetches();
  await teardownQuotaFixture({
    removeDirs: [POOL_RETRY_TEST_DIR],
    codexHome: isolatedCodexHome,
    realFetch,
    restore: () => {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      isolatedCodexHome = null;
    },
  });
}, QUOTA_TEARDOWN_HOOK_MS);

const ok = () => new Response(JSON.stringify({ id: "resp_guard", object: "response", status: "completed", output: [] }), {
  headers: { "content-type": "application/json" },
});

test("the harness's own client reaches the fixture through the guard, never through an inherited proxy", async () => {
  const harness = await startPoolRetryHarness(ok, { secondAccount: false });
  try {
    await (await harness.request()).text();
    expect(proxiesSeen).toContain(false);
  } finally { await stopPoolRetryHarness(harness); }
});

test("the guard is still installed while the listeners stop, so a late probe is answered locally", async () => {
  const harness = await startPoolRetryHarness(ok, { secondAccount: false });
  let duringStop: typeof fetch | undefined;
  const stop = harness.server.stop.bind(harness.server);
  Object.defineProperty(harness.server, "stop", { configurable: true, value: async (closeActiveConnections?: boolean) => { duringStop = globalThis.fetch; return stop(closeActiveConnections); } });
  await stopPoolRetryHarness(harness);
  expect(duringStop).toBeDefined();
  expect(duringStop).not.toBe(recordingFetch);
  expect(duringStop).not.toBe(realFetch);
  expect((await duringStop!(CODEX_USAGE_URL)).status).toBe(503);
  expect(takeUnexpectedExternalFetches()).toEqual([]);
}, SERVER_BUDGET_MS);

test("a settlement that fails leaves outbound fetch closed and the fixture undrained", async () => {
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
    const harness = await startPoolRetryHarness(ok, { secondAccount: false });
    const stopping = stopPoolRetryHarness(harness, { settleDeadlineMs: 300 }).then(() => "stopped", (error: Error) => error.message);
    await writing;
    expect(await stopping).toMatch(/did not settle within 300ms/);
    expect(globalThis.fetch).not.toBe(recordingFetch);
    let refused = "";
    try { await globalThis.fetch("https://elsewhere.example.test/probe"); } catch (error) { refused = String(error); }
    expect(refused).toMatch(/unexpected external fetch/);
    expect(takeUnexpectedExternalFetches()).toEqual(["https://elsewhere.example.test/probe"]);
    expect(() => assertQuotaFixtureDrained()).toThrow(/did not settle/);
  } finally {
    release();
    // The seam stays until the released write has finished, so it cannot complete on the other publisher.
    await settleQuotaPersistenceForTests();
    atomicWrite.setWindowsHardeningForTests(null);
    spy.mockRestore();
  }
}, SERVER_BUDGET_MS);

test.each(["server-auth.test.ts", "server-auth-scoped-quota.test.ts"])("%s asserts that no external fetch was refused", file => {
  const source = readFileSync(join(import.meta.dir, "..", "server", file), "utf8");
  expect(source).toContain("expect(takeUnexpectedExternalFetches()).toEqual([])");
});
