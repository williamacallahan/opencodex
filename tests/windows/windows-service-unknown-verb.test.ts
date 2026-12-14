import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

/**
 * On Windows every service verb runs inside the per-user mutation lock. An unknown verb must be refused before it,
 * so a typo neither waits on a lock another process holds nor creates lock files. The command runs in a child
 * process (windows-service-verb-child.ts) so its module overrides never reach another file's lock tests; the child
 * fails at once if service-manager discovery is reached, so no real task can be touched.
 */
let root: string;
let lockDir: string;
let lockPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-service-verb-"));
  lockDir = join(root, "lock-dir");
  lockPath = join(lockDir, "windows-service-mutation.sqlite");
});
afterEach(() => { removeTreeWithRetry(root); });

interface ChildReport { entered: number; managerReached: boolean; failure?: string; exitCode: number; errors: string[]; lockDirCreated: boolean }

async function runVerb(verb: string): Promise<ChildReport> {
  const child = Bun.spawn([process.execPath, helperPath("windows-service-verb-child.ts"), verb, lockPath], {
    env: { ...process.env, OPENCODEX_HOME: join(root, "home") }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1)!) as ChildReport;
}

test("an unknown verb prints usage without entering the lock or creating lock files", async () => {
  const report = await runVerb("nope");
  expect(report.errors.join("\n")).toContain("Usage: ocx service [install|repair|restart|start|stop|status|uninstall|remove|claim]");
  expect(report.exitCode).toBe(1);
  expect(report.entered).toBe(0);
  expect(report.lockDirCreated).toBe(false);
}, SPAWN_BUDGET_MS);

test("an unknown verb still prints usage while another process holds the lock", async () => {
  mkdirSync(lockDir);
  const holder = new Database(lockPath, { create: true });
  holder.run("PRAGMA busy_timeout = 0");
  holder.run("BEGIN IMMEDIATE");
  try {
    const report = await runVerb("nope");
    expect(report.errors.join("\n")).toContain("Usage: ocx service");
    expect(report.entered).toBe(0);
    expect(report.failure).toBeUndefined();
    // Control: a real mutation verb does reach the held lock and is refused there, before any service manager.
    const stop = await runVerb("stop");
    expect(stop.failure).toBe("WindowsServiceMutationBusyError");
    expect(stop.entered).toBe(1);
    expect(stop.managerReached).toBe(false);
  } finally {
    holder.run("ROLLBACK");
    holder.close();
  }
}, SPAWN_BUDGET_MS);
