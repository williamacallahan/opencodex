import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOriginRepoSlug, resolveChangedBaseRef } from "../../scripts/lib/changed-base";
import {
  createIsolatedTestEnvironment,
  extractWrapperAlsoTargets,
  resolveBunTestPlan,
  resolveSharedTranspilerCacheDir,
} from "../../scripts/test";
import {
  acquireTestRunLock,
  darwinSysctlProcessStart,
  readTestRunProcessStartBatch,
  resolveDefaultTestRunSlotCount,
  TEST_RUN_JOINED_MEMBER_ENV,
  TEST_RUN_MAX_CONCURRENCY_ENV,
  tryReuseJoinedTestRunLock,
  withExclusiveTestResourceLock,
} from "../../scripts/test-run-lock";
import { recoverStaleTestTempArtifacts, TEST_TEMP_OWNER_FILE, TEST_TEMP_RECOVERY_AGE_MS } from "../../scripts/test-temp";
import { repoPath } from "../helpers/repo-root";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("changed-base trunk resolution", () => {
  test("prefers trunk.<owner>/<name>.branch, then origin/HEAD, then origin/main", () => {
    expect(parseOriginRepoSlug("git@github.com:williamacallahan/opencodex.git")).toBe("williamacallahan/opencodex");
    expect(parseOriginRepoSlug("https://github.com/williamacallahan/opencodex.git")).toBe("williamacallahan/opencodex");

    const refs = new Set(["origin/release-line", "origin/main", "upstream/dev"]);
    expect(resolveChangedBaseRef({
      cwd: "/tmp",
      hasRef: ref => refs.has(ref),
      gitValue: args => {
        if (args[0] === "remote") return "git@github.com:williamacallahan/opencodex.git";
        if (args[0] === "config" && args[2] === "trunk.williamacallahan/opencodex.branch") return "release-line";
        if (args[0] === "symbolic-ref") return "origin/main";
        return null;
      },
    })).toBe("origin/release-line");

    expect(resolveChangedBaseRef({
      cwd: "/tmp",
      hasRef: ref => new Set(["origin/custom-head", "origin/main"]).has(ref),
      gitValue: args => (args[0] === "symbolic-ref" ? "origin/custom-head" : null),
    })).toBe("origin/custom-head");

    expect(resolveChangedBaseRef({
      cwd: "/tmp",
      hasRef: ref => ref === "origin/main" || ref === "upstream/dev",
      gitValue: () => null,
    })).toBe("origin/main");

    expect(resolveChangedBaseRef({
      cwd: "/tmp",
      includeUpstreamTracking: true,
      hasRef: ref => ref === "@{u}" || ref === "origin/main",
      gitValue: () => null,
    })).toBe("@{u}");
  });
});

describe("bounded test-run semaphore & waiter wakeup", () => {
  test("computes bounded slot width and honors OCX_TEST_MAX_CONCURRENCY", () => {
    const def = resolveDefaultTestRunSlotCount({});
    expect(def).toBeGreaterThanOrEqual(4);
    expect(def).toBeLessThanOrEqual(8);
    expect(resolveDefaultTestRunSlotCount({ [TEST_RUN_MAX_CONCURRENCY_ENV]: "3" })).toBe(3);
    expect(resolveDefaultTestRunSlotCount({ [TEST_RUN_MAX_CONCURRENCY_ENV]: "99" })).toBe(32);
  });

  test("permits W concurrent slots and wakes queued waiter promptly via fs.watch", async () => {
    const root = makeScratchDir("ocx-semaphore-");
    const baseLock = join(root, "suite.lock");
    const reader = (pids: readonly number[]) => new Map(pids.map(pid => [pid, "win32:1600000000000"]));
    const slot0 = await acquireTestRunLock({ runId: "r0", lockPath: baseLock, env: {}, maxSlots: 2, processStartBatch: reader });
    const slot1 = await acquireTestRunLock({ runId: "r1", lockPath: baseLock, env: {}, maxSlots: 2, processStartBatch: reader });
    expect(slot0.acquired).toBe(true);
    expect(slot1.acquired).toBe(true);
    expect(slot0.lockPath).not.toBe(slot1.lockPath);

    let waits = 0;
    const waitStart = Date.now();
    const pending = acquireTestRunLock({
      runId: "r2",
      lockPath: baseLock,
      env: {},
      maxSlots: 2,
      pollMs: 5_000,
      maxWaitMs: 10_000,
      processStartBatch: reader,
      onWait: () => { waits += 1; },
    });
    await Bun.sleep(40);
    slot0.release();
    const slot2 = await pending;
    const elapsedMs = Date.now() - waitStart;
    expect(waits).toBe(1);
    expect(slot2.acquired).toBe(true);
    expect(elapsedMs).toBeLessThan(2_000);
    slot1.release();
    slot2.release();
  });

  test("serializes contested exclusive resource locks cleanly", async () => {
    let active = 0;
    let maxActive = 0;
    const runTask = () => withExclusiveTestResourceLock("dsa-test-resource", async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(25);
      active -= 1;
      return "ok";
    });
    expect(await Promise.all([runTask(), runTask(), runTask()])).toEqual(["ok", "ok", "ok"]);
    expect(maxActive).toBe(1);
  });

  test("a fresh contender queues behind a live earlier waiter instead of taking the freed slot", async () => {
    const lockPath = join(makeScratchDir("ocx-fifo-"), "suite.lock");
    const holder = await acquireTestRunLock({ runId: "holder", lockPath, env: {}, pollMs: 10, maxWaitMs: 2_000 });
    const waitersDir = `${lockPath}.waiters`;
    mkdirSync(waitersDir, { recursive: true });
    const earlierTicket = join(waitersDir, `${String(Date.now() - 1_000).padStart(15, "0")}-${String(process.pid).padStart(7, "0")}-earlier`);
    writeFileSync(earlierTicket, "{}");
    holder.release();

    let settled = false;
    const contender = acquireTestRunLock({ runId: "fresh", lockPath, env: {}, pollMs: 20, maxWaitMs: 5_000 })
      .finally(() => { settled = true; });
    await Bun.sleep(200);
    expect(settled).toBe(false);

    unlinkSync(earlierTicket);
    const acquired = await contender;
    expect(acquired.acquired).toBe(true);
    acquired.release();
  });

  test("sandboxed workers in separate processes share one exclusive resource lock", async () => {
    const shared = makeScratchDir("ocx-resource-shared-");
    const script = join(shared, "hold.ts");
    writeFileSync(script, [
      'import { appendFileSync, mkdirSync, rmdirSync } from "node:fs";',
      'import { join } from "node:path";',
      `import { withExclusiveTestResourceLock } from ${JSON.stringify(repoPath("scripts", "test-run-lock.ts"))};`,
      "const [dir, resource] = process.argv.slice(2);",
      "await withExclusiveTestResourceLock(resource!, async () => {",
      '  try { mkdirSync(join(dir!, "holder")); } catch { appendFileSync(join(dir!, "overlap"), "x"); return; }',
      "  await Bun.sleep(300);",
      '  rmdirSync(join(dir!, "holder"));',
      "});",
    ].join("\n"));
    const resource = `cross-sandbox-${process.pid}-${Date.now()}`;
    const sandboxes = [0, 1].map(() => createIsolatedTestEnvironment({
      ...process.env,
      XDG_RUNTIME_DIR: undefined,
      OCX_TEST_RUN_ID: undefined,
      OCX_TEST_RUN_LOCK_PATH: undefined,
      OCX_TEST_RUN_LOCK_TOKEN: undefined,
      OCX_REAL_TMPDIR: shared,
      OCX_TEST_SKIP_STALE_RECOVERY: "1",
    }));
    try {
      expect(sandboxes[0]!.env.TMPDIR).not.toBe(sandboxes[1]!.env.TMPDIR);
      const children = sandboxes.map(sandbox => Bun.spawn([process.execPath, script, shared, resource], {
        env: sandbox.env, stdout: "ignore", stderr: "pipe",
      }));
      const exits = await Promise.all(children.map(child => child.exited));
      expect(exits).toEqual([0, 0]);
      expect(existsSync(join(shared, "overlap"))).toBe(false);
    } finally {
      for (const sandbox of sandboxes) sandbox.cleanup();
    }
  });
});

if (process.platform === "darwin") {
  test("macOS sysctl FFI resolves own start and dead PID null without spawning ps", () => {
    const self = darwinSysctlProcessStart(process.pid);
    expect(self.ok).toBe(true);
    if (self.ok) expect(self.start).toMatch(/^darwin:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const dead = darwinSysctlProcessStart(999_999);
    expect(dead).toEqual({ ok: true, start: null });
    expect(readTestRunProcessStartBatch([process.pid, 999_999]).get(999_999)).toBeNull();
  });
}

test("POSIX stale-temp recovery reclaims dead owned roots past the age threshold", () => {
  const root = makeScratchDir("ocx-posix-recover-");
  const candidate = join(root, "opencodex-test-Aa11Bb");
  mkdirSync(candidate);
  const nowMs = Date.now();
  const staleAt = nowMs - TEST_TEMP_RECOVERY_AGE_MS - 5_000;
  writeFileSync(join(candidate, TEST_TEMP_OWNER_FILE), JSON.stringify({
    schemaVersion: 1,
    kind: "opencodex-test-root",
    root: realpathSync(candidate),
    createdAtMs: staleAt,
    pid: 999_999,
  }));
  utimesSync(candidate, new Date(staleAt), new Date(staleAt));
  utimesSync(join(candidate, TEST_TEMP_OWNER_FILE), new Date(staleAt), new Date(staleAt));
  const res = recoverStaleTestTempArtifacts({
    tempRoot: root,
    platform: "linux",
    nowMs,
    processIsAlive: () => false,
  });
  expect(res).toMatchObject({ scanned: 1, removed: 1, errors: 0 });
  expect(existsSync(candidate)).toBe(false);
});

test("--also planning, skip-recovery sandbox, and shared .noindex cache helpers work together", () => {
  expect(extractWrapperAlsoTargets(["--changed=dev", "--also=./tests/a.test.ts", "--also", "./tests/b.test.ts"])).toEqual({
    forwarded: ["--changed=dev"],
    alsoTargets: ["./tests/a.test.ts", "./tests/b.test.ts"],
  });
  const plan = resolveBunTestPlan(["--changed=dev", "--also=./tests/ci-workflows/file-size-ratchet.test.ts"], "deadbeef");
  expect(plan).toHaveLength(2);
  expect(plan[1]!.isAlso).toBe(true);
  expect(plan[1]!.label).toBe("file-size-ratchet.test.ts");

  const shared = resolveSharedTranspilerCacheDir({});
  expect(shared).toBeDefined();
  if (shared) {
    expect(shared).toContain("bun-transpiler-cache.noindex");
    if (process.platform !== "win32") expect(statSync(shared).mode & 0o777).toBe(0o700);
  }
  expect(resolveSharedTranspilerCacheDir({ BUN_RUNTIME_TRANSPILER_CACHE_PATH: "" })).toBeUndefined();

  const isolated = createIsolatedTestEnvironment({ ...process.env, OCX_TEST_SKIP_STALE_RECOVERY: "1" });
  try {
    expect(existsSync(isolated.root)).toBe(true);
  } finally {
    isolated.cleanup();
  }
});

test("tryReuseJoinedTestRunLock reuses same-PID joined lock and rejects mismatched PID, token, or owner", async () => {
  const dir = makeScratchDir("ocx-reuse-join-");
  const lockPath = join(dir, "opencodex-bun-test-reuse.lock");
  const owner = await acquireTestRunLock({ runId: "reuse-run", lockPath, pollMs: 10, maxWaitMs: 2_000, env: {} });
  try {
    const token = owner.owner!.token;
    const key = `${process.pid}:reuse-run:${lockPath}:${token}`;
    const reused = tryReuseJoinedTestRunLock({
      runId: "reuse-run",
      lockPath,
      ownerToken: token,
      env: { [TEST_RUN_JOINED_MEMBER_ENV]: key },
    });
    expect(reused).not.toBeNull();
    expect(reused?.acquired).toBe(false);
    expect(reused?.owner?.token).toBe(token);
    expect(tryReuseJoinedTestRunLock({
      runId: "reuse-run",
      lockPath,
      ownerToken: token,
      pid: process.pid + 1,
      env: { [TEST_RUN_JOINED_MEMBER_ENV]: key },
    })).toBeNull();
    expect(tryReuseJoinedTestRunLock({
      runId: "reuse-run",
      lockPath,
      ownerToken: "00000000-0000-4000-8000-000000000000",
      env: { [TEST_RUN_JOINED_MEMBER_ENV]: key },
    })).toBeNull();
  } finally {
    owner.release();
  }
  expect(tryReuseJoinedTestRunLock({
    runId: "reuse-run",
    lockPath,
    ownerToken: owner.owner!.token,
    env: { [TEST_RUN_JOINED_MEMBER_ENV]: `${process.pid}:reuse-run:${lockPath}:${owner.owner!.token}` },
  })).toBeNull();
});
