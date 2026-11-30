/**
 * An index file that cannot be removed must not stall every refresh, and the busy answer a management
 * client sees must not carry the filesystem path or errno text.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  requestHistoryDb,
  setRequestHistoryRemovalCooldownForTests,
} from "../../src/routing/history/indexer";
import { HISTORY_DB_FILENAME, legacyHistoryIndexPath } from "../../src/routing/history/schema";
import { handleManagementAPI } from "../../src/server/management-api";
import { resetUsageReadCacheForTests, usageLogPath, type PersistedUsageEntry } from "../../src/usage/log";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;
let indexDir = "";
let warnings: string[] = [];
const realWarn = console.warn;

function ledger(rows: number): string {
  let text = "";
  for (let index = 0; index < rows; index++) {
    const row: PersistedUsageEntry = {
      requestId: `req-${index}`, timestamp: 1_000 + index, provider: "a", model: "m1", status: 200, durationMs: 10, usageStatus: "reported",
    };
    text += `${JSON.stringify(row)}\n`;
  }
  return text;
}

function writeLedger(text: string): void {
  const path = usageLogPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.next`, text);
  renameSync(`${path}.next`, path);
}

function rowsInIndex(): number {
  return (requestHistoryDb().query("SELECT count(*) AS count FROM requests").get() as { count: number }).count;
}

// A directory the owner cannot write to refuses the unlink; root and Windows ignore the mode.
const canBlockUnlink = process.platform !== "win32" && process.getuid?.() !== 0;

/** Indexes five rows, then shrinks the ledger so the next refresh must replace the index file. */
async function indexThenForceReset(): Promise<void> {
  writeLedger(ledger(5));
  const { dbPath } = await openRequestHistoryIndex();
  indexDir = dirname(dbPath);
  chmodSync(indexDir, 0o500);
  writeFileSync(usageLogPath(), ledger(3));
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-removal-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
  warnings = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
});

afterEach(async () => {
  console.warn = realWarn;
  if (indexDir) chmodSync(indexDir, 0o700);
  indexDir = "";
  if (testDir) chmodSync(testDir, 0o700);
  closeRequestHistoryIndex();
  setRequestHistoryRemovalCooldownForTests(undefined);
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

describe.skipIf(!canBlockUnlink)("an index file that cannot be removed", () => {
  test("the management API answers busy without the index path or errno text", async () => {
    await indexThenForceReset();
    const request = new ManagementRequest("http://localhost/api/request-history", { method: "GET" });
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "a",
      providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"] } },
    };
    const response = await handleManagementAPI(request, new URL(request.url), config, { refreshCodexCatalog: async () => {} });
    const text = await response!.text();
    expect(response!.status).toBe(503);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("request_history_index_busy");
    expect(text).not.toContain(testDir);
    expect(text).not.toMatch(/EACCES|EPERM|unlink/);
  });

  test("a removal that failed is not retried inside the window, and is retried once the window has passed", async () => {
    await indexThenForceReset();
    await expect(openRequestHistoryIndex()).rejects.toMatchObject({ name: "RequestHistoryIndexBusyError" });
    expect(warnings.join("\n")).toMatch(/EACCES|EPERM/);
    expect(warnings.join("\n")).not.toContain(testDir);

    // The obstacle is gone, yet the refresh still reports busy: it did not try the removal again.
    chmodSync(indexDir, 0o700);
    await expect(openRequestHistoryIndex()).rejects.toMatchObject({ name: "RequestHistoryIndexBusyError" });

    setRequestHistoryRemovalCooldownForTests(0);
    const meta = await openRequestHistoryIndex();
    expect(meta.indexedRows).toBe(3);
    expect(rowsInIndex()).toBe(3);
  });

  test("refreshes inside the window advertise the remaining window, not one second", async () => {
    setRequestHistoryRemovalCooldownForTests(30_000);
    await indexThenForceReset();
    const first = await openRequestHistoryIndex().catch((error: unknown) => error);
    expect(first).toMatchObject({ name: "RequestHistoryIndexBusyError", retryAfterSeconds: 30 });
    const second = await openRequestHistoryIndex().catch((error: unknown) => error) as { name: string; retryAfterSeconds: number };
    expect(second.name).toBe("RequestHistoryIndexBusyError");
    expect(second.retryAfterSeconds).toBeGreaterThan(1);
    expect(second.retryAfterSeconds).toBeLessThanOrEqual(30);
  });

  test("an index file deleted or replaced after the failure does not inherit its cooldown", async () => {
    setRequestHistoryRemovalCooldownForTests(30_000);
    await indexThenForceReset();
    await expect(openRequestHistoryIndex()).rejects.toMatchObject({ name: "RequestHistoryIndexBusyError" });
    chmodSync(indexDir, 0o700);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(indexDir, `${HISTORY_DB_FILENAME}${suffix}`), { force: true });
    const meta = await openRequestHistoryIndex();
    expect(meta.indexedRows).toBe(3);
    expect(rowsInIndex()).toBe(3);
  });

  test("a different file created at the index path inside the window is opened normally", async () => {
    setRequestHistoryRemovalCooldownForTests(30_000);
    await indexThenForceReset();
    await expect(openRequestHistoryIndex()).rejects.toMatchObject({ name: "RequestHistoryIndexBusyError" });
    chmodSync(indexDir, 0o700);
    const indexPath = join(indexDir, HISTORY_DB_FILENAME);
    const before = statSync(indexPath, { bigint: true }).ino;
    // Renamed over the old file while it still exists, so the replacement cannot reuse its inode number.
    writeFileSync(`${indexPath}.replacement`, "not a database");
    for (const suffix of ["-wal", "-shm"]) rmSync(`${indexPath}${suffix}`, { force: true });
    renameSync(`${indexPath}.replacement`, indexPath);
    expect(statSync(indexPath, { bigint: true }).ino).not.toBe(before);
    const meta = await openRequestHistoryIndex();
    expect(meta.indexedRows).toBe(3);
    expect(rowsInIndex()).toBe(3);
  });

  test("a legacy index file that cannot be removed does not stop the index from being served", async () => {
    writeLedger(ledger(5));
    await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    const legacyPath = legacyHistoryIndexPath(testDir);
    writeFileSync(legacyPath, "legacy");
    chmodSync(testDir, 0o500);
    // Without a timing assertion this cannot tell "skipped" from "retried"; the one warning per
    // window is what separates them.
    for (let refresh = 0; refresh < 2; refresh++) {
      const meta = await openRequestHistoryIndex();
      expect(meta.indexedRows).toBe(5);
      expect(rowsInIndex()).toBe(5);
      closeRequestHistoryIndex();
    }
    expect(existsSync(legacyPath)).toBe(true);
    expect(warnings.filter(line => line.includes("could not be removed"))).toHaveLength(1);
    expect(warnings.join("\n")).not.toContain(testDir);
  });
});
