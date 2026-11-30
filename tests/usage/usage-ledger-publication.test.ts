/**
 * A trim replaces the ledger with a smaller file, so an index a worker built from the retired file must not be
 * installed, even though the worker's reply is complete and the index lifetime is unchanged.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getConfigDir } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  RequestHistoryIndexBusyError,
  requestHistoryDb,
  setRequestHistoryRebuildJobFactoryForTests,
  setRequestHistoryWorkerRebuildMinBytesForTests,
} from "../../src/routing/history/indexer";
import { RebuildWorkerJob } from "../../src/routing/history/rebuild-job";
import { historyIndexPath } from "../../src/routing/history/schema";
import { currentLedgerPublication, publishLedgerCutover, registerLedgerHomeSpelling } from "../../src/usage/ledger-publication";
import { resetUsageReadCacheForTests, usageLogPath } from "../../src/usage/log";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

const ledgerLines = (count: number, prefix: string): string =>
  Array.from({ length: count }, (_, index) => `${JSON.stringify({ requestId: `${prefix}-${index}`, timestamp: 1000 + index, provider: "a", model: "m", status: 200, durationMs: 10, usageStatus: "reported" })}\n`).join("");

/** Replaces the file, as a trim does, so the ledger is a new identity. */
function replaceLedger(text: string): void {
  const path = usageLogPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.next`, text);
  renameSync(`${path}.next`, path);
}

const buildFilesLeft = (): string[] => {
  const dir = dirname(historyIndexPath(getConfigDir()));
  return existsSync(dir) ? readdirSync(dir).filter(name => name.includes(".rebuild-")) : [];
};

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-publication-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
  setRequestHistoryWorkerRebuildMinBytesForTests(0);
});

afterEach(async () => {
  closeRequestHistoryIndex();
  setRequestHistoryWorkerRebuildMinBytesForTests(undefined);
  setRequestHistoryRebuildJobFactoryForTests(undefined);
  const deadline = Date.now() + 8_000;
  while (buildFilesLeft().length > 0 && Date.now() < deadline) await Bun.sleep(25);
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(testDir);
});

describe("a request-history build that started on a retired ledger", () => {
  test("a completed pre-cut worker cannot install", async () => {
    replaceLedger(ledgerLines(1_200, "old"));

    // A real worker builds the whole index; its reply is held until the trim has happened.
    let builtOnRetiredLedger!: () => void;
    const built = new Promise<void>(resolve => { builtOnRetiredLedger = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let installedRows: number | undefined;
    let first = true;
    setRequestHistoryRebuildJobFactoryForTests(() => {
      const job = new RebuildWorkerJob();
      const holdThisOne = first;
      first = false;
      return {
        build: async (...args) => {
          const rows = await job.build(...args);
          if (holdThisOne) { builtOnRetiredLedger(); await gate; }
          return rows;
        },
        dispose: () => job.dispose(),
        // The indexer reaches this right after it installed, or refused to install, the finished build: nothing has repaired the index yet.
        afterExit: cleanup => {
          if (holdThisOne) {
            const indexed = new Database(historyIndexPath(getConfigDir()), { readwrite: true });
            try { installedRows = Number((indexed.query("SELECT value FROM schema_meta WHERE key = 'indexed_rows'").get() as { value: string } | null)?.value ?? 0); } finally { indexed.close(); }
          }
          return job.afterExit(cleanup);
        },
      };
    });

    const opening = openRequestHistoryIndex();
    await built;
    replaceLedger(ledgerLines(50, "new"));
    const stat = statSync(usageLogPath(), { bigint: true });
    publishLedgerCutover({
      home: testDir, configuredHome: testDir,
      publication: { epoch: 1, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: { root: "/", source: "test", fsType: "test" } } },
    });
    release();
    const meta = await opening;

    expect(installedRows).toBe(0);
    // The reader that waited converges on the successor, whose rows are the only ones indexed.
    expect(meta.indexedRows).toBe(50);
    const ids = (requestHistoryDb().query("SELECT request_id FROM requests ORDER BY request_id").all() as Array<{ request_id: string }>).map(row => row.request_id);
    expect(ids).toHaveLength(50);
    expect(ids.every(id => id.startsWith("new-"))).toBe(true);
  }, 30_000);
});

describe("a request-history refresh that is running when the cutover is installed", () => {
  test("a read that starts after the cutover neither joins it nor starts a second build", async () => {
    replaceLedger(ledgerLines(1_200, "old"));
    let builtOnRetiredLedger!: () => void;
    const built = new Promise<void>(resolve => { builtOnRetiredLedger = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    setRequestHistoryRebuildJobFactoryForTests(() => {
      const job = new RebuildWorkerJob();
      const holdThisOne = first;
      first = false;
      return {
        build: async (...args) => {
          const rows = await job.build(...args);
          if (holdThisOne) { builtOnRetiredLedger(); await gate; }
          return rows;
        },
        dispose: () => job.dispose(),
        afterExit: cleanup => job.afterExit(cleanup),
      };
    });
    const opening = openRequestHistoryIndex();
    await built;
    const stat = statSync(usageLogPath(), { bigint: true });
    publishLedgerCutover({
      home: testDir, configuredHome: testDir,
      publication: { epoch: 1, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: { root: "/", source: "test", fsType: "test" } } },
    });

    const joining = openRequestHistoryIndex().then(() => "joined the obsolete refresh", error => error);
    expect(await Promise.race([joining, Bun.sleep(1_000).then(() => "still waiting on the obsolete refresh")])).toBeInstanceOf(RequestHistoryIndexBusyError);
    release();
    await opening.catch(() => undefined);
  }, 30_000);
});

describe("one directory under two spellings", () => {
  test("a spelling registered before any trim reaches a trim given only the canonical home", () => {
    const canonical = realpathSync(mkdtempSync(join(tmpdir(), "ocx-publication-early-")));
    const alias = `${canonical}-link`;
    symlinkSync(canonical, alias);
    try {
      registerLedgerHomeSpelling(alias, canonical);
      publishLedgerCutover({ home: canonical, configuredHome: canonical, publication: { epoch: 1, live: { ino: "1", birthNs: "2", mount: { root: "/", source: "test", fsType: "test" } } } });
      expect(currentLedgerPublication(alias)).toBe(currentLedgerPublication(canonical));
      expect(currentLedgerPublication(alias)).toBeDefined();
    } finally {
      rmSync(alias, { force: true });
      rmSync(canonical, { recursive: true, force: true });
    }
  });

  test("a repeated epoch published with the second spelling gives both the same token", () => {
    const canonical = realpathSync(mkdtempSync(join(tmpdir(), "ocx-publication-alias-")));
    const alias = `${canonical}-link`;
    symlinkSync(canonical, alias);
    try {
      const live = { ino: "1", birthNs: "2", mount: { root: "/", source: "test", fsType: "test" } };
      publishLedgerCutover({ home: canonical, configuredHome: canonical, publication: { epoch: 5, live } });
      const token = currentLedgerPublication(canonical);
      expect(token).toMatchObject({ epoch: 5 });
      expect(currentLedgerPublication(alias)).toBeUndefined();

      publishLedgerCutover({ home: canonical, configuredHome: alias, publication: { epoch: 5, live } });
      expect(currentLedgerPublication(alias)).toBe(token);
      expect(currentLedgerPublication(canonical)).toBe(token);

      // A later epoch that names only the canonical home still reaches the registered spelling.
      publishLedgerCutover({ home: canonical, configuredHome: canonical, publication: { epoch: 6, live: { ...live, ino: "3" } } });
      expect(currentLedgerPublication(canonical)).toMatchObject({ epoch: 6 });
      expect(currentLedgerPublication(alias)).toBe(currentLedgerPublication(canonical));
    } finally {
      rmSync(alias, { force: true });
      rmSync(canonical, { recursive: true, force: true });
    }
  });
});
