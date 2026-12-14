/**
 * Fixture teardown for quota producers. A debounced quota write resolves its destination
 * directory when its timer fires, so a case that restores `OPENCODEX_HOME` while one is pending
 * hands the write to the next case's home, and a settlement that gives up must not leave work
 * behind that mutates the next case's state. These cases run the real teardown over real homes.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicWrite from "../../src/config/atomic-write";
import { getAccountQuota, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { QUOTA_CACHE_FILENAME } from "../../src/codex/quota-handoff";
import { assertQuotaFixtureDrained, markQuotaFixtureUndrained, resetQuotaFixtureDrainForTests } from "../helpers/quota-fixture-drain";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { takeUnexpectedExternalFetches } from "../helpers/codex-usage-fetch-guard";
import { QUOTA_TEARDOWN_HOOK_MS, installFixtureHome, settleQuotaProducers, teardownQuotaFixture } from "../helpers/quota-settlement";

const DEBOUNCE_AND_MARGIN_MS = 2_600;
const previousHome = process.env.OPENCODEX_HOME;
let homeA: string;
let homeB: string;

beforeEach(async () => {
  homeA = mkdtempSync(join(tmpdir(), "ocx-quota-settle-a-"));
  homeB = mkdtempSync(join(tmpdir(), "ocx-quota-settle-b-"));
  process.env.OPENCODEX_HOME = homeA;
  expect((await settleQuotaProducers()).settled).toBe(true);
}, QUOTA_TEARDOWN_HOOK_MS);

afterEach(async () => {
  // This file provokes undrained fixtures on purpose; its own cleanup is the guarded teardown.
  resetQuotaFixtureDrainForTests();
  await teardownQuotaFixture({
    removeDirs: [homeA, homeB],
    restore: () => {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    },
  });
}, QUOTA_TEARDOWN_HOOK_MS);

// The snapshot is published by the synchronous writer where Windows hardening applies and by the async one elsewhere; both orders are driven here.
test.each([{ windows: false }, { windows: true }])("a pending quota write is settled in its own home before the next home is installed (windows hardening: $windows)", async ({ windows }) => {
  // The settlement clears quota (and its snapshot) once the write is done, so the landing is observed at the write itself, after it completes.
  const realAsync = atomicWrite.atomicWriteFileAsync;
  const realSync = atomicWrite.atomicWriteFile;
  const landed: Array<{ path: string; weeklyPercent: unknown; beforeRestore: boolean; publisher: "async" | "sync" }> = [];
  let restored = false;
  const record = (publisher: "async" | "sync", path: unknown, content: unknown) => {
    if (String(path).endsWith(QUOTA_CACHE_FILENAME)) {
      landed.push({ path: String(path), weeklyPercent: JSON.parse(String(content)).quotas?.["fixture-account"]?.weeklyPercent, beforeRestore: !restored, publisher });
    }
  };
  const asyncSpy = spyOn(atomicWrite, "atomicWriteFileAsync").mockImplementation(async (...args: Parameters<typeof realAsync>) => {
    const result = await realAsync(...args);
    record("async", args[0], args[1]);
    return result;
  });
  const syncSpy = spyOn(atomicWrite, "atomicWriteFile").mockImplementation((...args: Parameters<typeof realSync>) => {
    const result = realSync(...args);
    record("sync", args[0], args[1]);
    return result;
  });
  atomicWrite.setWindowsHardeningForTests(windows);
  try {
    setAccountQuotaFromParsed("fixture-account", { weeklyPercent: 10 });
    await teardownQuotaFixture({
      removeDirs: [],
      restore: () => { restored = true; process.env.OPENCODEX_HOME = homeB; },
    });
    expect(landed.filter(write => write.weeklyPercent === 10)).toEqual([
      // The publisher is the one the platform branch selects: the synchronous writer under Windows hardening, the async one otherwise.
      { path: join(homeA, QUOTA_CACHE_FILENAME), weeklyPercent: 10, beforeRestore: true, publisher: windows ? "sync" : "async" },
    ]);
    await Bun.sleep(DEBOUNCE_AND_MARGIN_MS);
    expect(landed.some(write => write.path.startsWith(homeB))).toBe(false);
    expect(existsSync(join(homeB, QUOTA_CACHE_FILENAME))).toBe(false);
  } finally {
    atomicWrite.setWindowsHardeningForTests(null);
    asyncSpy.mockRestore();
    syncSpy.mockRestore();
  }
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
  // A held write needs the async publisher; Windows hardening publishes synchronously and cannot be held.
  atomicWrite.setWindowsHardeningForTests(false);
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
    // The seam stays until the released write has finished, so it cannot complete on the other publisher.
    await settleQuotaPersistenceForTests();
    atomicWrite.setWindowsHardeningForTests(null);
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

test("the pool fixtures' real setup refuses before it removes a directory or replaces a global", () => {
  // The setup every pool fixture's beforeEach calls first: with an undrained writer from the previous
  // case it must leave that case's directory and the current environment exactly as they are.
  const sentinel = join(homeB, "writer-still-running");
  writeFileSync(sentinel, "held");
  process.env.OPENCODEX_API_AUTH_TOKEN = "kept";
  const codexHomeBefore = process.env.CODEX_HOME;
  markQuotaFixtureUndrained("a writer is still running");
  try {
    expect(() => installFixtureHome(homeB, "ocx-quota-settle-refused-")).toThrow(/previous case left quota producers running/);
    expect(readFileSync(sentinel, "utf8")).toBe("held");
    expect(process.env.OPENCODEX_HOME).toBe(homeA);
    expect(process.env.OPENCODEX_API_AUTH_TOKEN).toBe("kept");
    expect(process.env.CODEX_HOME).toBe(codexHomeBefore);
  } finally {
    delete process.env.OPENCODEX_API_AUTH_TOKEN;
  }
});

test.each(["server-live", "server-live-existing-call", "server-search", "server-images", "server-combo-failover-e2e"])("%s starts every case through that setup", name => {
  const source = readFileSync(join(import.meta.dir, "..", "server", `${name}.test.ts`), "utf8");
  const setup = source.search(/installFixtureHome\(/);
  expect(setup).toBeGreaterThan(-1);
  // Nothing before the setup in the file's beforeEach removes the directory, sets the home or replaces fetch.
  const hook = source.slice(source.lastIndexOf("beforeEach(", setup), setup);
  expect(hook).not.toMatch(/removeTreeWithRetry|mkdirSync|process\.env\.OPENCODEX_HOME =|globalThis\.fetch =/);
});

test("the teardown owns the fetch it leaves: the real one after a clean settlement, a fail-closed one after a producer timeout", async () => {
  const sentinel = Object.assign(async () => new Response("real"), { preconnect() {} }) as unknown as typeof fetch;
  const before = globalThis.fetch;
  try {
    await teardownQuotaFixture({ removeDirs: [], realFetch: sentinel, restore: () => {} });
    expect(globalThis.fetch).toBe(sentinel);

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
    atomicWrite.setWindowsHardeningForTests(false);
    try {
      setAccountQuotaFromParsed("held-write", { weeklyPercent: 10 });
      const failed = teardownQuotaFixture({ removeDirs: [homeA], realFetch: sentinel, restore: () => {}, settle: () => settleQuotaProducers(300) })
        .then(() => "settled", (error: Error) => error.message);
      await writing;
      expect(await failed).toMatch(/did not settle within 300ms/);
      expect(globalThis.fetch).not.toBe(sentinel);
      let refused = "";
      try { await globalThis.fetch("https://elsewhere.example.test/probe"); } catch (error) { refused = String(error); }
      expect(refused).toMatch(/unexpected external fetch/);
      takeUnexpectedExternalFetches();
    } finally {
      release();
      await settleQuotaPersistenceForTests();
      atomicWrite.setWindowsHardeningForTests(null);
      spy.mockRestore();
    }
  } finally { globalThis.fetch = before; }
});

test("every caller of the shared auth teardown gives its hook the settlement budget, and none settles without restoring", () => {
  const root = join(import.meta.dir, "..");
  const offenders: string[] = [];
  const callers: string[] = [];
  for (const entry of new Bun.Glob("**/*.test.ts").scanSync({ cwd: root })) {
    const source = readFileSync(join(root, entry), "utf8");
    // The settle-only helper threw before the caller restored its globals; it no longer exists.
    if (source.includes(`${"settle"}ServerAuthFixture`)) offenders.push(`${entry}: ${"settle"}ServerAuthFixture`);
    if (source.includes(`${"teardown"}ServerAuthFixture(`)) {
      callers.push(entry);
      if (!/QUOTA_TEARDOWN_HOOK_MS|HOOK_BUDGET_MS/.test(source)) offenders.push(`${entry}: no explicit hook budget`);
    }
    // Nothing in a guarded file, whichever method it sits in, puts the raw fetch back mid-case: only the teardown restores it.
    if (/teardown(?:Quota|ServerAuth)Fixture\(/.test(source) && /globalThis\.fetch\s*=\s*(?:realFetch|originalGlobalFetch)\b/.test(source)) offenders.push(`${entry}: reassigns the raw fetch`);
    // The teardown owns fetch restoration; a caller that assigns it inside its own restore callback bypasses the failure path.
    for (const call of source.matchAll(/teardown(?:Quota|ServerAuth)Fixture\(/g)) {
      const window = source.slice(call.index, call.index + 2_000).split("\n").slice(0, 45).join("\n");
      if (/globalThis\.fetch\s*=\s*(?:realFetch|originalGlobalFetch|originalFetch|fixtureFetchAfterTeardown)\b/.test(window)) offenders.push(`${entry}: restores fetch itself`);
    }
  }
  expect(offenders).toEqual([]);
  expect(callers).toEqual(expect.arrayContaining([
    "codex-integration/active-registry-admission.test.ts", "server/local-aside-sync-capability.test.ts",
    "server/server-auth-localhost-bind.test.ts", "service/connected-stop-capability-auth.test.ts",
  ]));
});

test("the native OAuth Messages fixture writes its provider quota snapshot before it removes its home", () => {
  const source = readFileSync(join(import.meta.dir, "..", "claude-integration", "messages-native-oauth.test.ts"), "utf8");
  const hook = source.slice(source.indexOf("afterEach(async () => {"));
  // A late debounced write into a removed home fails the next case with an unlisted operator log.
  expect(hook.indexOf("await flushAccountQuotaPersistence()")).toBeGreaterThan(-1);
  expect(hook.indexOf("await flushAccountQuotaPersistence()")).toBeLessThan(hook.indexOf("removeTreeWithRetry(home)"));
});

test("the scoped-quota fixture does not clear quota again after its home was restored", () => {
  const source = readFileSync(join(import.meta.dir, "..", "server", "server-auth-scoped-quota.test.ts"), "utf8");
  // The settlement clears while the fixture home owns the globals; a second clear would hit the restored home.
  expect(source.slice(source.indexOf("teardownQuotaFixture("))).not.toContain("clearAccountQuota()");
});
