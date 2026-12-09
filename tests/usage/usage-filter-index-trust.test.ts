import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAppOwnedMemoryForTests } from "../../src/lib/app-owned-memory";
import { getFilteredUsageAggregate, getUsageAggregate, resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import { getUsageSourceFacets, resetUsageSourceFacetsForTests } from "../../src/server/management/usage-source-facets";
import { settleUsageColdRebuildForTests, UsageColdReadPendingError } from "../../src/usage/cold-rebuild-slot";
import { publishLedgerCutover } from "../../src/usage/ledger-publication";
import { UsageLedgerRebuildRequiredError } from "../../src/usage/ledger-scanner";
import {
  readUsageFilterCandidates,
  readUsageFilterCandidatesPassive,
  requestUsageFilterIndexRebuild,
  usageFilterIndexPath,
  setUsageFilterIndexTestHooksForTests,
  settleUsageFilterIndexReclaimForTests,
} from "../../src/usage/filter-index";
import { currentUsageLogRevision, resetUsageReadCacheForTests, usageLogRevisionKey } from "../../src/usage/log";
import { noteUsageRevision } from "../../src/usage/revision-observation";
import { Database } from "bun:sqlite";
import { repoPath } from "../helpers/repo-root";

// Whether a published index generation may be extended or served is decided from the index
// database, so a restarted process, a peer process and the first reader after a publish all reach
// the same verdict after another process observed a destructive change to usage.jsonl.
let testDir = "";
let previousHome: string | undefined;

function ledgerPath(): string {
  return join(testDir, "usage.jsonl");
}

// Rows far past 64 KiB, so the early rewrite leaves the index's boundary digest window intact.
function row(requestId: string, provider: string, apiKeyId: string): string {
  return `${JSON.stringify({ requestId, timestamp: Date.now() - 60_000, provider, model: "m", status: 200, durationMs: 1,
    usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, admissionKind: "configured", apiKeyId, pad: "x".repeat(400) })}\n`;
}
const filler = Array.from({ length: 400 }, (_, index) => row(`f-${index}`, "anthropic", "key-f")).join("");
const grown = ["a1", "a2", "a3", "a4"].map(id => row(id, "anthropic", "key-f")).join("");
/** Shorter than the grown file, regrown past the first index, with the first row moved from key-a to key-b. */
const rewritten = row("r-0", "google", "key-b") + filler + row("a1", "anthropic", "key-f");

/** A separate Bun process answering one usage read per line on stdin. */
function startProcess(preamble = "") {
  const script = join(testDir, `reader-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(script, `
import { getFilteredUsageAggregate, getUsageAggregate } from ${JSON.stringify(repoPath("src/server/management/usage-aggregate-cache.ts"))};
import { getUsageSourceFacets } from ${JSON.stringify(repoPath("src/server/management/usage-source-facets.ts"))};
import { settleUsageColdRebuildForTests, UsageColdReadPendingError } from ${JSON.stringify(repoPath("src/usage/cold-rebuild-slot.ts"))};
import { readUsageFilterCandidates, readUsageFilterCandidatesPassive, settleUsageFilterIndexReclaimForTests, UsageFilterIndexPageError } from ${JSON.stringify(repoPath("src/usage/filter-index.ts"))};
import { isBusyError } from ${JSON.stringify(repoPath("src/usage/filter-index-schema.ts"))};
${preamble}
async function settled(read) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await read(); } catch (error) {
      if (!(error instanceof UsageColdReadPendingError) || attempt > 4) throw error;
      await settleUsageColdRebuildForTests();
    }
  }
}
const ops = {
  reclaimed: async () => { await settleUsageFilterIndexReclaimForTests(); return {}; },
  observe: async () => { await settled(() => getUsageAggregate({ cold: "background" })); return {}; },
  keyB: async () => {
    const result = await settled(() => getFilteredUsageAggregate({ apiKeyId: "key-b" }, undefined, "background"));
    return { requests: result.accumulator.summarize("all", Date.now()).summary.requests };
  },
  picker: async () => {
    const facets = await settled(() => getUsageSourceFacets({ client: "all", device: { kind: "all" } }, ["key-a", "key-b", "key-f"]));
    return Object.fromEntries(facets.devices.filter(entry => entry.device.kind === "key").map(entry => [entry.device.id, entry.requests]));
  },
  indexB: async () => {
    // Production streams the ledger when a page meets another process's WAL recovery (SQLITE_BUSY_RECOVERY on
    // Windows); this direct page read has no such fallback, so it retries a busy page instead of failing the probe.
    for (let attempt = 0; ; attempt += 1) {
      const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" });
      if (!read) return { declined: true };
      try { return { generation: read.snapshot.generation, offsets: read.nextPage() }; }
      catch (error) {
        if (attempt >= 4 || !(error instanceof UsageFilterIndexPageError) || !isBusyError(error.pageError)) throw error;
      } finally { read.close(); }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  },
  passive: async () => {
    const read = await readUsageFilterCandidatesPassive({ provider: null, model: null, apiKeyId: "key-b" });
    if (!read) return { declined: true };
    try { let rows = 0; for (let page = read.nextPage(); page.length > 0; page = read.nextPage()) rows += page.length; return { rows }; }
    finally { read.close(); }
  },
  // On Windows a passive read's open or first page can meet the publishing process's WAL recovery: the open
  // declines, a later page throws a busy page error. Where a published row is expected, both are retried briefly.
  passivePublished: async () => {
    for (let attempt = 0; ; attempt += 1) {
      let result: { declined?: boolean; rows?: number };
      try { result = await ops.passive(); }
      catch (error) {
        if (attempt >= 4 || !(error instanceof UsageFilterIndexPageError) || !isBusyError(error.pageError)) throw error;
        result = { declined: true };
      }
      if (!result.declined || attempt >= 4) return result;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  },
};
for await (const line of console) {
  const op = line.trim();
  if (op) console.log(JSON.stringify(await ops[op]()));
}
`);
  const proc = Bun.spawn([process.execPath, script], {
    env: { ...process.env, OPENCODEX_HOME: testDir }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async send(op: string): Promise<Record<string, unknown>> {
      proc.stdin.write(`${op}\n`);
      await proc.stdin.flush();
      while (!buffered.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`reader exited: ${await new Response(proc.stderr).text()}`);
        buffered += decoder.decode(value);
      }
      const end = buffered.indexOf("\n");
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      return JSON.parse(line) as Record<string, unknown>;
    },
    async exit(): Promise<number> {
      await proc.stdin.end();
      return proc.exited;
    },
  };
}

/** Pause a real observer between opening SQLite and acquiring its invalidation write lock. */
function pausableObserver() {
  const armed = join(testDir, "record-armed");
  const entered = join(testDir, "record-entered");
  const go = join(testDir, "record-go");
  const reader = startProcess(`
import { existsSync, writeFileSync } from "node:fs";
import { setUsageFilterIndexTestHooksForTests } from ${JSON.stringify(repoPath("src/usage/filter-index.ts"))};
setUsageFilterIndexTestHooksForTests({ beforeInvalidationRecord: () => {
  if (!existsSync(${JSON.stringify(armed)}) || existsSync(${JSON.stringify(go)})) return;
  writeFileSync(${JSON.stringify(entered)}, "1");
  while (!existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
} });`);
  return {
    reader, arm: () => writeFileSync(armed, "1"), release: () => writeFileSync(go, "1"),
    async entered() {
      const deadline = Date.now() + 20_000;
      while (!existsSync(entered)) {
        if (Date.now() > deadline) throw new Error("the observer never reached the write lock");
        await Bun.sleep(10);
      }
    },
  };
}

// Count committed changes to the published pointer, not staging attempts or nullable cache lookups.
function trackReplacements() {
  using db = new Database(usageFilterIndexPath(testDir));
  db.exec(`PRAGMA busy_timeout = 1000;
    CREATE TABLE test_publications (generation TEXT NOT NULL);
    CREATE TRIGGER test_publication AFTER UPDATE OF value ON usage_filter_index_meta
    WHEN NEW.key = 'generation' AND NEW.value <> OLD.value BEGIN
      INSERT INTO test_publications VALUES (NEW.value);
    END;`);
  return () => {
    using reader = new Database(usageFilterIndexPath(testDir), { readonly: true });
    reader.exec("PRAGMA busy_timeout = 1000");
    return reader.query<{ generation: string }, []>("SELECT generation FROM test_publications ORDER BY rowid").all().map(row => row.generation);
  };
}

async function expectSharedReplacement(first: ReturnType<typeof startProcess>, second: ReturnType<typeof startProcess>, publications: () => string[]) {
  for (const reader of [first, second, first, second, first, second]) expect((await reader.send("keyB")).requests).toBe(1);
  const [replacement] = publications();
  expect(typeof replacement).toBe("string");
  for (const reader of [first, second]) expect(await reader.send("indexB")).toEqual({ generation: replacement, offsets: [0] });
  expect(publications()).toEqual([replacement]);
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-filter-trust-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  resetAppOwnedMemoryForTests();
});

afterEach(async () => {
  setUsageFilterIndexTestHooksForTests(null);
  await settleUsageFilterIndexReclaimForTests();
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  resetAppOwnedMemoryForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  rmSync(testDir, { recursive: true, force: true });
});

describe("filtered usage index generation trust", () => {
  test("the first index read adopts the live ledger without invalidating an empty index", async () => {
    const first = row("first", "openai", "key-a");
    writeFileSync(ledgerPath(), first + filler);
    noteUsageRevision(currentUsageLogRevision());
    writeFileSync(ledgerPath(), first);
    const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-a" });
    try { expect(read?.nextPage()).toEqual([0]); } finally { read?.close(); }
    const db = new Database(usageFilterIndexPath(testDir), { readonly: true });
    try {
      expect(db.query("SELECT value FROM usage_filter_index_meta WHERE key = 'source_invalidations'").get()).toBeNull();
    } finally { db.close(); }
  });

  test("an observation during the first ingest still fences its staged rows", async () => {
    writeFileSync(ledgerPath(), row("before", "openai", "key-a"));
    setUsageFilterIndexTestHooksForTests({ beforePublish: () => {
      setUsageFilterIndexTestHooksForTests(null);
      writeFileSync(ledgerPath(), row("after!", "openai", "key-b"));
      noteUsageRevision(currentUsageLogRevision());
    } });
    const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" });
    try { expect(read?.nextPage()).toEqual([0]); } finally { read?.close(); }
  });

  test.each(["index first", "aggregate first"])('one observed truncation increments the durable counter once (%s)', async order => {
    const first = row("r0", "openai", "key-a");
    writeFileSync(ledgerPath(), first + filler);
    const query = { provider: null, model: null, apiKeyId: "key-a" };
    (await readUsageFilterCandidates(query))?.close();
    await settleUsageFilterIndexReclaimForTests();
    noteUsageRevision(currentUsageLogRevision());
    writeFileSync(ledgerPath(), first);
    if (order === "aggregate first") noteUsageRevision(currentUsageLogRevision());
    const read = await readUsageFilterCandidates(query);
    try { expect(read?.nextPage()).toEqual([0]); } finally { read?.close(); }
    noteUsageRevision(currentUsageLogRevision());
    const db = new Database(usageFilterIndexPath(testDir), { readonly: true });
    try {
      expect(db.query("SELECT value FROM usage_filter_index_meta WHERE key = 'source_invalidations'").get()).toEqual({ value: "1" });
    } finally { db.close(); }
  });

  test("a process restarted after another observed a destructive change does not extend the stale generation", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const original = startProcess();
    expect(await original.send("keyB")).toMatchObject({ requests: 0 });
    expect(await original.send("picker")).toMatchObject({ "key-a": 1, "key-b": 0 });
    appendFileSync(ledgerPath(), grown);
    await original.send("observe");
    writeFileSync(ledgerPath(), rewritten);
    // The original process sees the shorter file, then exits before anything rebuilds the index.
    await original.send("observe");
    expect(await original.exit()).toBe(0);

    const restarted = startProcess();
    try {
      expect(await restarted.send("passive")).toEqual({ declined: true });
      expect(await restarted.send("keyB")).toMatchObject({ requests: 1 });
      expect(await restarted.send("picker")).toMatchObject({ "key-a": 0, "key-b": 1 });
      expect(await restarted.send("passivePublished")).toEqual({ rows: 1 });
    } finally {
      expect(await restarted.exit()).toBe(0);
    }
  }, 30_000);

  test("two processes that both observed a destructive change adopt one replacement instead of replacing each other", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const first = startProcess();
    const second = startProcess();
    try {
      expect(await first.send("keyB")).toMatchObject({ requests: 0 });
      expect(await second.send("keyB")).toMatchObject({ requests: 0 });
      const publications = trackReplacements();
      appendFileSync(ledgerPath(), grown);
      await first.send("observe");
      await second.send("observe");
      writeFileSync(ledgerPath(), rewritten);
      await first.send("observe");
      await second.send("observe");
      await expectSharedReplacement(first, second, publications);
    } finally {
      await first.exit();
      await second.exit();
    }
  }, 60_000);

  test("a peer that lost the index lock while observing the change adopts the replacement the other process published", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const first = startProcess();
    const second = startProcess();
    try {
      expect(await first.send("keyB")).toMatchObject({ requests: 0 });
      expect(await second.send("keyB")).toMatchObject({ requests: 0 });
      const publications = trackReplacements();
      appendFileSync(ledgerPath(), grown);
      await first.send("observe");
      await second.send("observe");
      writeFileSync(ledgerPath(), rewritten);
      // Both observers find the index write-locked, so neither can record the change when it sees it.
      const lock = new Database(usageFilterIndexPath(testDir));
      lock.exec("BEGIN IMMEDIATE");
      try {
        await first.send("observe");
        await second.send("observe");
      } finally {
        lock.exec("ROLLBACK");
        lock.close();
      }
      await expectSharedReplacement(first, second, publications);
    } finally {
      await first.exit();
      await second.exit();
    }
  }, 60_000);

  test.each(["unchanged timestamp", "late timestamp"])("a deferred record of an observation a peer's replacement already read does not void that replacement (%s)", async timestamp => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const first = startProcess();
    const pause = pausableObserver();
    const second = pause.reader;
    try {
      expect(await first.send("keyB")).toMatchObject({ requests: 0 });
      expect(await second.send("keyB")).toMatchObject({ requests: 0 });
      const publications = trackReplacements();
      appendFileSync(ledgerPath(), grown);
      await first.send("observe");
      await second.send("observe");
      writeFileSync(ledgerPath(), rewritten);
      // Neither observer can record the change while the index is write-locked; both retry on a timer.
      const lock = new Database(usageFilterIndexPath(testDir));
      lock.exec("BEGIN IMMEDIATE");
      try {
        await first.send("observe");
        await second.send("observe");
        pause.arm();
      } finally {
        lock.exec("ROLLBACK");
        lock.close();
      }
      await pause.entered();
      // Make the timestamp seen by the full scan differ from the observer's, without changing a byte.
      if (timestamp === "late timestamp") utimesSync(ledgerPath(), 1_700_000_000, 1_700_000_000);
      expect((await first.send("indexB")).offsets).toEqual([0]);
      expect(publications()).toHaveLength(1);
      // Leave the recorder the only writer; another lock loss would exercise a different interleaving.
      await first.send("reclaimed");
      pause.release();
      await second.send("reclaimed");
      await expectSharedReplacement(first, second, publications);
    } finally {
      pause.release();
      await first.exit();
      await second.exit();
    }
  }, 60_000);

  test("a full scan staged before the observed shrink cannot cover it by publishing afterwards", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const pause = pausableObserver();
    let observation: Promise<unknown> | undefined;
    try {
      expect((await pause.reader.send("keyB")).requests).toBe(0);
      const publications = trackReplacements();
      requestUsageFilterIndexRebuild();
      setUsageFilterIndexTestHooksForTests({ beforePublish: async () => {
        setUsageFilterIndexTestHooksForTests(null);
        appendFileSync(ledgerPath(), grown);
        await pause.reader.send("observe");
        writeFileSync(ledgerPath(), rewritten);
        pause.arm();
        observation = pause.reader.send("observe");
        await pause.entered();
      } });
      // The scanner saw only growth. Its staged rows do not include the subsequent rewrite of row zero.
      (await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" }))?.close();
      expect(publications()).toHaveLength(1);
      pause.release();
      await observation;
      expect((await pause.reader.send("indexB")).offsets).toEqual([0]);
      expect(publications()).toHaveLength(2);
    } finally {
      pause.release();
      await pause.reader.exit();
    }
  }, 60_000);

  test("a passive observation is covered by a full scan that starts after the file regrows", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const writer = startProcess();
    const observer = startProcess();
    try {
      expect((await writer.send("keyB")).requests).toBe(0);
      expect(await observer.send("passivePublished")).toEqual({ rows: 0 });
      const publications = trackReplacements();
      appendFileSync(ledgerPath(), grown);
      await writer.send("observe");
      expect(await observer.send("passive")).toEqual({ declined: true });
      writeFileSync(ledgerPath(), rewritten);
      expect(await observer.send("passive")).toEqual({ declined: true });
      appendFileSync(ledgerPath(), row("tail", "anthropic", "key-f"));
      expect((await writer.send("indexB")).offsets).toEqual([0]);
      expect(await observer.send("passivePublished")).toEqual({ rows: 1 });
      await expectSharedReplacement(writer, observer, publications);
    } finally {
      await writer.exit();
      await observer.exit();
    }
  });

  test.each(["append", "legacy carry metadata"])("a generation that copied the old prefix cannot cover the observer's destructive change (%s)", async kind => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const first = startProcess();
    try {
      expect(await first.send("keyB")).toMatchObject({ requests: 0 });
      appendFileSync(ledgerPath(), grown);
      await first.send("observe");
      // Shorter than the file the first process last saw, longer than the index, 64 KiB before the boundary intact.
      writeFileSync(ledgerPath(), rewritten);
      // This peer's first sight of the ledger is the rewritten file, so it extends the index from its boundary and
      // publishes a generation whose revision equals the one the first process will observe as a shrink.
      const second = startProcess();
      try {
        expect(await second.send("keyB")).toMatchObject({ requests: 0 });
        if (kind === "legacy carry metadata") {
          // Older carries wrote the successor's exact revision even though they copied the old prefix.
          using db = new Database(usageFilterIndexPath(testDir));
          db.query("DELETE FROM usage_filter_index_meta WHERE key = 'ingest_order'").run();
          db.query("UPDATE usage_filter_index_meta SET value = ? WHERE key = 'full_ingest_revision_key'").run(usageLogRevisionKey(currentUsageLogRevision()));
        }
        for (let turn = 0; turn < 4; turn += 1) expect((await first.send("keyB")).requests).toBe(1);
      } finally {
        await second.exit();
      }
    } finally {
      await first.exit();
    }
  }, 60_000);

  test("a generation whose source changed destructively before publication is never served to the first reader", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    const keyB = async () => (await getFilteredUsageAggregate({ apiKeyId: "key-b" })).accumulator.summarize("all", Date.now()).summary.requests;
    expect(await keyB()).toBe(0);
    appendFileSync(ledgerPath(), grown);
    await getUsageAggregate({});
    let rewrote = false;
    resetUsageAggregateCacheForTests();
    await getUsageAggregate({});
    setUsageFilterIndexTestHooksForTests({
      beforePublish: () => {
        if (rewrote) return;
        rewrote = true;
        // After the rebuild read the grown file, the file shrinks and its first row moves to key-b.
        writeFileSync(ledgerPath(), rewritten);
        noteUsageRevision(currentUsageLogRevision());
      },
    });
    requestUsageFilterIndexRebuild();
    // The first active reader after the publish attempt, not a cache that might retry above it.
    const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" });
    let candidates = 0;
    try {
      for (let page = read!.nextPage(); page.length > 0; page = read!.nextPage()) candidates += page.length;
    } finally {
      read!.close();
    }
    expect(candidates).toBe(1);
    expect(await keyB()).toBe(1);
  });

  test("a destructive change observed for another home's ledger is recorded in that home's index only", async () => {
    const homeB = mkdtempSync(join(tmpdir(), "ocx-usage-filter-trust-b-"));
    const recorded = (home: string) => {
      const db = new Database(usageFilterIndexPath(home), { readonly: true });
      try {
        const found = db.query("SELECT value FROM usage_filter_index_meta WHERE key = 'source_invalidations'").get() as { value: string } | null;
        return Number(found?.value ?? 0);
      } finally {
        db.close();
      }
    };
    try {
      writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
      await getFilteredUsageAggregate({ apiKeyId: "key-b" });
      process.env.OPENCODEX_HOME = homeB;
      resetUsageAggregateCacheForTests();
      const ledgerB = join(homeB, "usage.jsonl");
      writeFileSync(ledgerB, row("r-0", "openai", "key-a") + filler);
      await getFilteredUsageAggregate({ apiKeyId: "key-b" });
      appendFileSync(ledgerB, grown);
      noteUsageRevision(currentUsageLogRevision());
      writeFileSync(ledgerB, rewritten);
      const shrunkB = currentUsageLogRevision();
      // The observation arrives in a process whose default home is A.
      process.env.OPENCODEX_HOME = testDir;
      noteUsageRevision(shrunkB);
      expect(recorded(homeB)).toBe(1);
      expect(recorded(testDir)).toBe(0);
    } finally {
      process.env.OPENCODEX_HOME = testDir;
      rmSync(homeB, { recursive: true, force: true });
    }
  });

  test("a passive read that sees a destructive change declines without writing the index", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    await getFilteredUsageAggregate({ apiKeyId: "key-b" });
    appendFileSync(ledgerPath(), grown);
    noteUsageRevision(currentUsageLogRevision());
    writeFileSync(ledgerPath(), rewritten);
    const indexFiles = () => ["", "-wal"].map(suffix => Bun.file(`${usageFilterIndexPath(testDir)}${suffix}`))
      .map(file => `${file.size}:${file.lastModified}`).join(" ");
    const before = indexFiles();
    expect(await readUsageFilterCandidatesPassive({ provider: null, model: null, apiKeyId: "key-b" })).toBeNull();
    expect(indexFiles()).toBe(before);
    // The next writer-owned read records the change and serves the rewritten ledger.
    expect((await getFilteredUsageAggregate({ apiKeyId: "key-b" })).accumulator.summarize("all", Date.now()).summary.requests).toBe(1);
  });

  test("an invalidation another process committed ends a picker hit and an open pager", async () => {
    writeFileSync(ledgerPath(), row("r-0", "openai", "key-a") + filler);
    // Another process records a destructive change it observed; this one saw nothing itself.
    const peerInvalidates = () => {
      const db = new Database(usageFilterIndexPath(testDir));
      try {
        db.query("INSERT INTO usage_filter_index_meta (key, value) VALUES ('source_invalidations', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run();
      } finally {
        db.close();
      }
    };
    const source = { client: "all" as const, device: { kind: "all" as const } };
    resetUsageSourceFacetsForTests();
    expect(() => getUsageSourceFacets(source, ["key-a"])).toThrow(UsageColdReadPendingError);
    await settleUsageColdRebuildForTests();
    expect(getUsageSourceFacets(source, ["key-a"]).devices.length).toBeGreaterThan(0);
    peerInvalidates();
    expect(() => getUsageSourceFacets(source, ["key-a"])).toThrow(UsageColdReadPendingError);
    await settleUsageColdRebuildForTests();

    const candidates = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-a" });
    const rows = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: null });
    try {
      peerInvalidates();
      expect(() => candidates!.nextPage()).toThrow(UsageLedgerRebuildRequiredError);
      expect(() => rows!.nextIndexedRows()).toThrow(UsageLedgerRebuildRequiredError);
    } finally {
      candidates!.close();
      rows!.close();
    }
  });
});

describe("a ledger replaced by a trim", () => {
  test("old offsets cannot publish or answer on the successor", async () => {
    writeFileSync(ledgerPath(), filler);
    const query = { provider: null, model: null, apiKeyId: "key-f" };
    // Opened before the trim and not used until after it: both pagers are held across the cutover.
    const held = await readUsageFilterCandidates(query);
    if (!held) throw new Error("the index did not build");

    const publishedOffset = (): number => {
      const index = new Database(usageFilterIndexPath(testDir), { readonly: true });
      try { return Number((index.query("SELECT value FROM usage_filter_index_meta WHERE key = 'indexed_offset'").get() as { value: string }).value); } finally { index.close(); }
    };
    appendFileSync(ledgerPath(), grown);
    let reachPublish!: () => void;
    const atPublish = new Promise<void>(resolve => { reachPublish = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // What the index claims when the successor's rebuild is about to publish: nothing the retired file's append read may be in it.
    let watermarkBeforeSuccessor: number | undefined;
    setUsageFilterIndexTestHooksForTests({
      beforePublish: async ({ stagedGeneration, publishedGeneration }) => {
        if (stagedGeneration !== publishedGeneration) { watermarkBeforeSuccessor ??= publishedOffset(); return; }
        reachPublish();
        await gate;
      },
    });
    const appending = readUsageFilterCandidates(query);
    await atPublish;

    // The trim: a smaller file with the newest rows replaces the ledger, then its publication is installed.
    const retained = filler.split("\n").slice(300, 400).join("\n") + "\n" + grown;
    writeFileSync(join(testDir, "usage.jsonl.next"), retained);
    renameSync(join(testDir, "usage.jsonl.next"), ledgerPath());
    const stat = statSync(ledgerPath(), { bigint: true });
    publishLedgerCutover({
      home: testDir, configuredHome: testDir,
      publication: { epoch: 1, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: { root: "/", source: "test", fsType: "test" } } },
    });
    // Right after the install, while the index still publishes the generation the pagers were opened on.
    expect(() => held.nextPage()).toThrow(UsageLedgerRebuildRequiredError);
    expect(() => held.nextIndexedRows()).toThrow(UsageLedgerRebuildRequiredError);
    release();

    const successor = await appending;
    if (!successor) throw new Error("the successor was not indexed");
    expect(watermarkBeforeSuccessor).toBe(Buffer.byteLength(filler));
    expect(successor.snapshot.indexedOffset).toBe(Buffer.byteLength(retained));
    expect(successor.nextPage()).toHaveLength(104);
    successor.close();
    held.close();
  }, 30_000);

  test("a filtered read that starts after the cutover is told to retry, starts no scan beside the old ingest, and converges on the successor", async () => {
    writeFileSync(ledgerPath(), filler);
    const query = { provider: null, model: null, apiKeyId: "key-f" };
    let reachStaging!: () => void;
    const atStaging = new Promise<void>(resolve => { reachStaging = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    setUsageFilterIndexTestHooksForTests({ afterStagingRegistered: async () => { reachStaging(); await gate; } });
    const first = readUsageFilterCandidates(query);
    await atStaging;

    const retained = filler.split("\n").slice(300, 400).join("\n") + "\n" + grown;
    writeFileSync(join(testDir, "usage.jsonl.next"), retained);
    renameSync(join(testDir, "usage.jsonl.next"), ledgerPath());
    const stat = statSync(ledgerPath(), { bigint: true });
    publishLedgerCutover({
      home: testDir, configuredHome: testDir,
      publication: { epoch: 1, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: { root: "/", source: "test", fsType: "test" } } },
    });
    // The old ingest still holds the index. The reader gets the pending answer at once: no streamed answer, and it
    // does not wait out the old ingest either.
    const second = getFilteredUsageAggregate({ apiKeyId: "key-f" }).then(() => "answered", error => error);
    expect(await Promise.race([second, Bun.sleep(2_000).then(() => "waited on the old ingest")])).toBeInstanceOf(UsageColdReadPendingError);

    release();
    (await first.catch(() => null))?.close();
    const requests = async () => (await getFilteredUsageAggregate({ apiKeyId: "key-f" })).accumulator.summarize("all", Date.now()).summary.requests;
    let converged: number | undefined;
    for (let attempt = 0; attempt < 5 && converged === undefined; attempt += 1) {
      try { converged = await requests(); } catch (error) {
        if (!(error instanceof UsageColdReadPendingError)) throw error;
        await settleUsageColdRebuildForTests();
      }
    }
    expect(converged).toBe(104);
  }, 30_000);
});
