import { appendRows, getJson, trimOnce } from "../helpers/usage-catalog-http";
import { TrimHome, trimTest } from "../helpers/trim-home";
import { activateFencedLedgerAppends, appendFencedLedgerRow, deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { openRequestHistoryIndexSync, rebuildRequestHistoryIndex } from "../../src/routing/history/indexer";
import { computeRoutingAnalytics } from "../../src/routing/analytics";
/**
 * A trim replaces the ledger with a smaller file, so an index a worker built from the retired file must not be
 * installed, even though the worker's reply is complete and the index lifetime is unchanged.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
  setRequestHistoryIntegrityOptionsForTests,
  setRequestHistoryRebuildJobFactoryForTests,
  setRequestHistoryWorkerRebuildMinBytesForTests,
} from "../../src/routing/history/indexer";
import { RebuildWorkerJob } from "../../src/routing/history/rebuild-job";
import { historyIndexPath } from "../../src/routing/history/schema";
import { currentLedgerPublication, ledgerCutoverInFlight, markLedgerCutoverInFlight, publishLedgerCutover, resetLedgerPublicationsForTests, registerLedgerHomeSpelling, type LedgerCutover } from "../../src/usage/ledger-publication";
import * as publicationModule from "../../src/usage/ledger-publication";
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

interface Page { entries: Array<{ requestId: string; model: string; timestamp: number }>; nextCursor?: string; index: { rebuilding?: true } }
const page = (query = "") => getJson<Page>(`/api/request-history${query}`);
const detail = (id: string) => getJson<{ error?: { code: string } }>(`/api/request-history/${id}`);

function holdBuild() {
  const gate = Promise.withResolvers<void>();
  const installed = Promise.withResolvers<void>();
  let failure: Error | undefined;
  setRequestHistoryRebuildJobFactoryForTests(() => {
    const job = new RebuildWorkerJob();
    return {
      build: async (...args) => { const count = await job.build(...args); await gate.promise; if (failure) throw failure; return count; },
      dispose: () => job.dispose(),
      afterExit: cleanup => job.afterExit(() => { cleanup(); installed.resolve(); }),
    };
  });
  return { release: gate.resolve, fail: () => { failure = new Error("build failed"); gate.resolve(); }, installed: installed.promise };
}

for (const scenario of ["install", "second cut", "changed bytes", "restart", "a read during the cutover", "a failed rebuild"] as const) {
  trimTest(`a verified cut serves translated request history: ${scenario}`, async () => {
    const fixture = new TrimHome();
    fixture.setup();
    let build: ReturnType<typeof holdBuild> | undefined;
    let rebuildWarning: ReturnType<typeof spyOn<Console, "warn">> | undefined;
    try {
      // Only a few rows survive, but their large multibyte payloads put the trim over its threshold.
      const rows = Array.from({ length: 18 }, (_, i) => JSON.stringify({ requestId: `read-${i}`, timestamp: 1000 + i,
        provider: "p", model: `模型${i}`, status: 200, durationMs: 1, padding: "界".repeat(24_000) }));
      writeFileSync(fixture.ledger, rows.join("\n") + "\n");
      fixture.bound(); activateFencedLedgerAppends();
      const warm = await page("?limit=2");
      expect(warm.body.nextCursor).toBeString();
      // The successor is on disk before its token is installed; a read in that span must not cost the index.
      const withheld: LedgerCutover[] = [];
      let markedAtInstall = false;
      const publish = scenario === "a read during the cutover"
        ? spyOn(publicationModule, "publishLedgerCutover").mockImplementationOnce(change => { withheld.push(change); markedAtInstall = ledgerCutoverInFlight(fixture.home); }) : undefined;
      await trimOnce(fixture);
      if (publish) {
        // The trim itself marks the span up to the install and ends it when the cutover returns.
        expect([markedAtInstall, ledgerCutoverInFlight(fixture.home)]).toEqual([true, false]);
        markLedgerCutoverInFlight(fixture.home, fixture.home, true);
        expect(await page()).toMatchObject({ status: 503, retryAfter: "1" });
        publish.mockRestore();
        publishLedgerCutover(withheld[0]!);
        markLedgerCutoverInFlight(fixture.home, fixture.home, false);
      }
      const bytes = readFileSync(fixture.ledger, "utf8");
      const first = rows.indexOf(bytes.split("\n")[0]!);
      expect(first).toBeGreaterThan(0);
      const survivors = rows.slice(first).map((_, offset) => `read-${first + offset}`).reverse();
      build = holdBuild();
      const carried = await Promise.race([page(), Bun.sleep(10_000).then(() => { throw new Error("page waited for worker"); })]);
      expect(carried.status).toBe(200);
      expect(carried.body.index.rebuilding).toBe(true);
      expect(carried.body.entries.map(row => row.requestId)).toEqual(survivors);
      expect(carried.body.entries.map(row => row.model)).toEqual(survivors.map(id => `模型${id.slice(5)}`));
      expect((await page(`?cursor=${warm.body.nextCursor}`)).body.entries).toEqual(carried.body.entries.slice(2));
      appendFencedLedgerRow(rows[0]!.replace("read-0", "new-id") + "\n", () => {});
      for (const id of ["read-0", "new-id"]) expect(await detail(id)).toMatchObject({ status: 503, retryAfter: "1", body: { error: { code: "request_history_index_busy" } } });
      // Routing-time health scoring never reads the old index: its evidence would count archived rows.
      expect(() => openRequestHistoryIndexSync()).toThrow(RequestHistoryIndexBusyError);
      // Analytics totals cannot flag rows the old index lacks, so they wait for the rebuilt one.
      await expect(computeRoutingAnalytics({})).rejects.toBeInstanceOf(RequestHistoryIndexBusyError);
      if (scenario === "a failed rebuild") {
        // The injected build failure is the producer's only diagnostic line; capture it so the run prints nothing and the test proves it was emitted.
        rebuildWarning = spyOn(console, "warn").mockImplementation(() => {});
        build.fail(); await build.installed;
        expect(rebuildWarning.mock.calls.flat()).toEqual(["[request-history] background index rebuild failed (Error)"]);
        // No rebuild is running, so the old index stops serving and the failure path that existed before answers.
        expect((await page()).status).toBe(503);
        return;
      }
      if (scenario === "restart") {
        closeRequestHistoryIndex(); resetLedgerPublicationsForTests();
        build.release(); await build.installed;
        build = holdBuild();
        expect(() => openRequestHistoryIndexSync()).toThrow(RequestHistoryIndexBusyError);
      } else if (scenario === "second cut") {
        await appendRows(100, 1000); await trimOnce(fixture);
        expect((await page()).status).toBe(503);
      } else if (scenario === "changed bytes") {
        const current = readFileSync(fixture.ledger, "utf8");
        writeFileSync(fixture.ledger, current.replace(survivors.at(-1)!, "x" + survivors.at(-1)!.slice(1)));
        expect((await page()).status).toBe(503);
      }
      build.release(); await build.installed;
      const exact = await page();
      expect(exact.body.index.rebuilding).toBeUndefined();
      const exactDetail = await detail("new-id");
      await rebuildRequestHistoryIndex();
      expect(exact.body.entries).toEqual((await page()).body.entries);
      expect(exactDetail).toEqual(await detail("new-id"));
      if (scenario !== "second cut") expect(exactDetail.status).toBe(200);
    } finally {
      rebuildWarning?.mockRestore();
      build?.release(); closeRequestHistoryIndex(); deactivateFencedLedgerAppends(); fixture.teardown();
    }
  }, 30_000);
}

trimTest("a read served from the carried index starts no integrity check", async () => {
  const fixture = new TrimHome();
  // An interval of zero makes every inspection of a verified index eligible to start a check, so any check the carried read starts shows up in the count.
  let created = 0;
  setRequestHistoryIntegrityOptionsForTests({
    intervalMs: 0,
    createJob: () => { created++; return { check: async () => true, dispose: async () => {}, afterExit: async (cleanup: () => void) => { cleanup(); } }; },
  });
  fixture.setup();
  let build: ReturnType<typeof holdBuild> | undefined;
  try {
    const rows = Array.from({ length: 18 }, (_, i) => JSON.stringify({ requestId: `read-${i}`, timestamp: 1000 + i,
      provider: "p", model: `m${i}`, status: 200, durationMs: 1, padding: "x".repeat(72_000) }));
    writeFileSync(fixture.ledger, rows.join("\n") + "\n");
    fixture.bound(); activateFencedLedgerAppends();
    expect((await page("?limit=2")).status).toBe(200);
    await trimOnce(fixture);
    const checksBeforeCarriedRead = created;
    build = holdBuild();
    const carried = await Promise.race([page(), Bun.sleep(10_000).then(() => { throw new Error("page waited for worker"); })]);
    expect(carried.status).toBe(200);
    expect(carried.body.index.rebuilding).toBe(true);
    expect(created).toBe(checksBeforeCarriedRead);
  } finally {
    build?.release(); closeRequestHistoryIndex(); setRequestHistoryIntegrityOptionsForTests(undefined); deactivateFencedLedgerAppends(); fixture.teardown();
  }
}, 30_000);
