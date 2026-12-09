import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { inspectArchiveBinding } from "../../src/usage/archive-catalog";
import { servingThreadLease } from "../../src/usage/archive-lease";
import { activateFencedLedgerAppends, deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { runLedgerTrim, runLedgerTrimResolution } from "../../src/usage/ledger-retention";
import { prepareTrim } from "../../src/usage/ledger-retention-engine";
import type { TrimCheckpoint } from "../../src/usage/ledger-retention-engine";
import type { ResolveOutcome } from "../../src/usage/ledger-retention-resolve";
import { ARCHIVE_MOUNT, HOME_MOUNT, MAX_BYTES, TrimHome, rowsFrom, testWorker, trimDescribe } from "../helpers/trim-home";

const REPO = join(import.meta.dir, "..", "..");
const fixture = new TrimHome();

beforeEach(() => fixture.setup());
afterEach(() => {
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

/** Every child starts from the same storage probe, takes the lease itself and gets its case as JSON. */
const PRELUDE = `
const repo = process.env.REPO;
const c = JSON.parse(process.env.CASE);
const binding = await import(repo + "/src/usage/archive-binding.ts");
binding.setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === c.archiveDir ? c.archiveMount : c.homeMount) });
const owner = await import(repo + "/src/lib/spend-ledger-owner.ts");
owner.acquireSpendLedgerOwner(c.home);
`;

/** Runs a trim and kills itself at a named checkpoint; `corrupt` flips a byte of P first, `killAt` may be a later checkpoint. */
const TRIM_CHILD = `${PRELUDE}
const catalogs = await import(repo + "/src/usage/archive-catalog.ts");
const lease = await import(repo + "/src/usage/archive-lease.ts");
const engine = await import(repo + "/src/usage/ledger-retention-engine.ts");
const fs = await import("node:fs");
const bound = catalogs.inspectArchiveBinding(c.home);
const catalog = catalogs.openArchiveCatalog(bound, "owner");
const outcome = await engine.prepareTrim({
  binding: bound, catalog, lease: lease.servingThreadLease(c.home), maxBytes: c.maxBytes, bootNonce: "child",
  checkpoint: name => {
    if (c.corrupt && name === "prefix-sealed") {
      const fd = fs.openSync(bound.storeDir + "/segment-" + catalog.pendingTrim().prefixObjectId + ".jsonl.gz", "r+");
      fs.writeSync(fd, "X", 100);
      fs.closeSync(fd);
    }
    if (name === c.crashAt) process.kill(process.pid, "SIGKILL");
  },
});
if (outcome.kind === "prepared") outcome.trim.finalize(undefined);
`;

/** The serving-thread entry that delegates to the worker; prints the outcome. */
const RESOLVE_CHILD = `${PRELUDE}
const retention = await import(repo + "/src/usage/ledger-retention.ts");
const outcome = await retention.runLedgerTrimResolution({ home: c.home }, { spawn: () => new Worker(repo + "/tests/helpers/trim-test-worker.ts") });
process.stdout.write(JSON.stringify(outcome));
process.exit(0);
`;

/** Starts a catalog transaction large enough to spill pages to the database file, then dies inside it. */
const HOT_JOURNAL_CHILD = `
const { Database } = require("bun:sqlite");
const c = JSON.parse(process.env.CASE);
const db = new Database(c.catalogPath, { readwrite: true });
db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA cache_size = 8; PRAGMA cache_spill = 1");
db.exec("BEGIN");
const insert = db.query("INSERT INTO trim_object (object_id, op_id, role) VALUES (?, ?, 'prefix')");
for (let index = 0; index < 5000; index += 1) insert.run("uncommitted-" + index, "x".repeat(2000));
process.kill(process.pid, "SIGKILL");
`;

function runChild(script: string, extra: Record<string, unknown> = {}): { stdout: string; signalCode: string | null; exitCode: number | null } {
  // The child takes the spend lease itself, so this process lets go of it for the child's lifetime.
  fixture.closeCatalogs();
  fixture.lease?.release();
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    env: {
      ...process.env, OPENCODEX_HOME: fixture.home, REPO,
      CASE: JSON.stringify({
        home: fixture.home, archiveDir: fixture.archiveDir, homeMount: HOME_MOUNT, archiveMount: ARCHIVE_MOUNT, maxBytes: MAX_BYTES,
        catalogPath: fixture.catalogPath, ...extra,
      }),
    },
  });
  fixture.lease = acquireSpendLedgerOwner(fixture.home);
  return { stdout: child.stdout.toString(), signalCode: child.signalCode, exitCode: child.exitCode };
}

function killedAt(crashAt: TrimCheckpoint, extra: Record<string, unknown> = {}): void {
  const child = runChild(TRIM_CHILD, { crashAt, ...extra });
  expect(child.signalCode).toBe("SIGKILL");
}

function resolveInFreshProcess(): ResolveOutcome {
  const child = runChild(RESOLVE_CHILD);
  expect(child.exitCode).toBe(0);
  return JSON.parse(child.stdout) as ResolveOutcome;
}

const stage = () => {
  writeFileSync(fixture.ledger, rowsFrom(0, 1300));
  return fixture.bound();
};

trimDescribe("a process killed at each durable boundary", () => {
  test.each([
    ["the operation begins", "preparing", "aborted"],
    ["the prefix object is recorded", "prefix-recorded", "aborted"],
    ["the prefix is sealed", "prefix-sealed", "aborted"],
    ["the successor object is recorded", "successor-recorded", "aborted"],
    ["the successor is synced, before the cutover is recorded", "successor-staged", "aborted"],
    ["the cutover is recorded", "cutover-ready", "aborted"],
    ["just before the rename", "before-rename", "aborted"],
    ["the rename is issued", "renamed", "finished"],
    ["the directory sync is acknowledged", "directory-synced", "finished"],
    ["the publication is committed", "published", "nothing-pending"],
  ] as const)("when %s a fresh process resolves it and loses no row", (_name, point, expected) => {
    const binding = stage();
    mkdirSync(join(fixture.archiveDir, "operator-dir"));
    writeFileSync(join(fixture.archiveDir, "operator-dir", "keep"), "operator");
    writeFileSync(join(fixture.home, "usage.jsonl.operator-note"), "operator");
    const original = readFileSync(fixture.ledger);

    killedAt(point);
    const outcome = resolveInFreshProcess();

    expect(outcome.kind).toBe(expected);
    const { segments, last, pending, epoch } = fixture.durable(binding, catalog => ({
      segments: catalog.publishedSegments(), last: catalog.lastTrim(), pending: catalog.pendingTrim(), epoch: catalog.liveState().epoch,
    }));
    if (expected === "aborted") {
      expect(outcome).toMatchObject({ kind: "aborted", cleanup: "confirmed" });
      expect(readFileSync(fixture.ledger).equals(original)).toBe(true);
      expect(segments).toEqual([]);
      expect(fixture.prefixFiles()).toEqual([]);
      expect(fixture.successorFiles()).toEqual(["usage.jsonl.operator-note"]);
      expect(last).toMatchObject({ phase: "ABORTED", cleanupConfirmed: true });
    } else {
      expect(segments).toHaveLength(1);
      const prefix = gunzipSync(readFileSync(join(fixture.storeDir, `segment-${segments[0]!.segmentId}.jsonl.gz`)));
      expect(Buffer.concat([prefix, readFileSync(fixture.ledger)]).equals(original)).toBe(true);
      expect(epoch).toBe(1);
      expect(pending).toBeUndefined();
      expect(fixture.successorFiles()).toEqual(["usage.jsonl.operator-note"]);
    }
    expect(readFileSync(join(fixture.archiveDir, "operator-dir", "keep"), "utf8")).toBe("operator");
    expect(readFileSync(join(fixture.home, "usage.jsonl.operator-note"), "utf8")).toBe("operator");
  });

  test("a third file at the ledger path during a pending cutover is uncertain and nothing changes", () => {
    const binding = stage();
    killedAt("before-rename");
    const intruder = join(fixture.home, "intruder.tmp");
    writeFileSync(intruder, rowsFrom(0, 3));
    renameSync(intruder, fixture.ledger);
    const filesBefore = [...fixture.prefixFiles(), ...fixture.successorFiles()];
    expect(filesBefore).toHaveLength(2);

    expect(resolveInFreshProcess().kind).toBe("cutover-uncertain");
    expect(readFileSync(fixture.ledger, "utf8")).toBe(rowsFrom(0, 3));
    expect([...fixture.prefixFiles(), ...fixture.successorFiles()]).toEqual(filesBefore);
    expect(fixture.durable(binding, catalog => catalog.pendingTrim()?.phase)).toBe("CUTOVER_READY");
  });

  test("a successor's staging name that still exists means the rename is not proven", () => {
    const binding = stage();
    killedAt("renamed");
    const successorId = fixture.durable(binding, catalog => catalog.pendingTrim()!.successorObjectId);
    writeFileSync(join(fixture.home, `usage.jsonl.${successorId}`), "squatter");

    expect(resolveInFreshProcess().kind).toBe("cutover-uncertain");
    expect(readFileSync(join(fixture.home, `usage.jsonl.${successorId}`), "utf8")).toBe("squatter");
    expect(fixture.durable(binding, catalog => catalog.pendingTrim()?.phase)).toBe("CUTOVER_READY");
  });

  test("a ledger with a second link is not taken for the successor", () => {
    const binding = stage();
    killedAt("renamed");
    linkSync(fixture.ledger, join(fixture.home, "alias.jsonl"));

    expect(resolveInFreshProcess().kind).toBe("cutover-uncertain");
    expect(fixture.durable(binding, catalog => catalog.pendingTrim()?.phase)).toBe("CUTOVER_READY");
  });
});

trimDescribe("a trim invoked over a cutover that already happened", () => {
  test("defers without appending, whatever the ledger's size, and the resolution then finishes the operation", async () => {
    const binding = stage();
    killedAt("renamed");
    const successor = readFileSync(fixture.ledger);
    expect(successor.length).toBeLessThanOrEqual(MAX_BYTES);
    activateFencedLedgerAppends();

    expect(await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).toEqual({ kind: "deferred", reason: "operation-unresolved" });
    const catalog = fixture.ownerCatalog(binding);
    expect(await prepareTrim({ binding, catalog, lease: servingThreadLease(fixture.home), maxBytes: MAX_BYTES, bootNonce: "b" }))
      .toEqual({ kind: "deferred", reason: "operation-unresolved", cleanup: "none" });
    catalog.close();
    expect(readFileSync(fixture.ledger).equals(successor)).toBe(true);
    expect(fixture.durable(binding, reader => reader.pendingTrim()?.phase)).toBe("CUTOVER_READY");

    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "finished" });
    expect(readFileSync(fixture.ledger).equals(successor)).toBe(true);
  });
});

trimDescribe("resolution proves which ledger is live", () => {
  const replaceLedger = (): void => {
    writeFileSync(join(fixture.home, "replacement.tmp"), rowsFrom(0, 3));
    renameSync(join(fixture.home, "replacement.tmp"), fixture.ledger);
  };

  test("a ledger replaced after the publication is uncertain and nothing changes", () => {
    const binding = stage();
    killedAt("published");
    replaceLedger();
    const segmentsBefore = fixture.durable(binding, catalog => catalog.publishedSegments());
    const filesBefore = fixture.prefixFiles();

    expect(resolveInFreshProcess().kind).toBe("cutover-uncertain");
    expect(readFileSync(fixture.ledger, "utf8")).toBe(rowsFrom(0, 3));
    expect(fixture.durable(binding, catalog => catalog.publishedSegments())).toEqual(segmentsBefore);
    expect(fixture.prefixFiles()).toEqual(filesBefore);
  });

  test("a ledger replaced while the operation was sealed is uncertain, and its objects stay", () => {
    const binding = stage();
    killedAt("prefix-sealed");
    replaceLedger();

    expect(resolveInFreshProcess().kind).toBe("cutover-uncertain");
    expect(fixture.durable(binding, catalog => catalog.pendingTrim()?.phase)).toBe("PREFIX_SEALED");
    expect(fixture.prefixFiles()).toHaveLength(1);
    expect(readFileSync(fixture.ledger, "utf8")).toBe(rowsFrom(0, 3));
  });
});

trimDescribe("cleanup of an aborted operation", () => {
  test("a kill between the unlink and the directory sync is finished and confirmed by the next start", () => {
    const binding = stage();
    const original = readFileSync(fixture.ledger);
    killedAt("object-unlinked", { corrupt: true });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toMatchObject({ phase: "ABORTED", cleanupConfirmed: false });

    expect(resolveInFreshProcess()).toMatchObject({ kind: "aborted", cleanup: "confirmed" });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toMatchObject({ phase: "ABORTED", cleanupConfirmed: true });
    expect(readFileSync(fixture.ledger).equals(original)).toBe(true);
    expect(fixture.prefixFiles()).toEqual([]);
  });
});

trimDescribe("object ids read from the catalog", () => {
  test("an id that is a path makes resolution refuse and a file outside the store survives", () => {
    stage();
    killedAt("preparing");
    const canary = join(fixture.archiveDir, "canary.jsonl");
    writeFileSync(canary, "canary");
    const planted = new Database(fixture.catalogPath, { readwrite: true });
    planted.query("UPDATE trim_object SET object_id = ? WHERE role = 'prefix'").run("x/../../canary");
    planted.close();

    expect(resolveInFreshProcess()).toEqual({ kind: "refused", refusal: "corrupt-record" });
    expect(readFileSync(canary, "utf8")).toBe("canary");
  });

  test("a cutover record naming another valid id is corrupt, and nothing on disk is read or changed", () => {
    const binding = stage();
    killedAt("cutover-ready");
    const planted = new Database(fixture.catalogPath, { readwrite: true });
    const stored = planted.query<{ ready: string }, []>("SELECT ready FROM trim_operation").get()!.ready;
    const ready = JSON.parse(stored) as { successor: { objectId: string } };
    ready.successor.objectId = randomUUID();
    planted.query("UPDATE trim_operation SET ready = ?").run(JSON.stringify(ready));
    planted.close();
    const filesBefore = [...fixture.prefixFiles(), ...fixture.successorFiles()];
    const ledgerBefore = readFileSync(fixture.ledger);

    expect(resolveInFreshProcess()).toEqual({ kind: "refused", refusal: "corrupt-record" });
    expect([...fixture.prefixFiles(), ...fixture.successorFiles()]).toEqual(filesBefore);
    expect(readFileSync(fixture.ledger).equals(ledgerBefore)).toBe(true);
    expect(binding.storeId).toBeDefined();
  });
});

trimDescribe("entries in a bound store directory", () => {
  test("a segment-shaped file the catalog does not account for is refused by its bare name", () => {
    stage();
    const name = `segment-${randomUUID()}.jsonl`;
    writeFileSync(join(fixture.storeDir, name), "not ours");
    expect(inspectArchiveBinding(fixture.home)).toEqual({ state: "refused", reason: "foreign-store", detail: name });
    expect(readFileSync(join(fixture.storeDir, name), "utf8")).toBe("not ours");
  });

  test("a file restored under the id of an old, cleaned-up operation is refused", () => {
    const binding = stage();
    killedAt("prefix-sealed");
    expect(resolveInFreshProcess()).toMatchObject({ kind: "aborted", cleanup: "confirmed" });
    const oldId = fixture.durable(binding, catalog => catalog.lastTrim()!.prefixObjectId);
    const name = `segment-${oldId}.jsonl`;
    writeFileSync(join(fixture.storeDir, name), "restored from a backup");
    expect(inspectArchiveBinding(fixture.home)).toEqual({ state: "refused", reason: "foreign-store", detail: name });
  });

  test("a published segment is accounted for, and a second link to it is not tolerated", () => {
    stage();
    killedAt("published");
    expect(resolveInFreshProcess().kind).toBe("nothing-pending");
    const [name] = fixture.prefixFiles();
    expect(inspectArchiveBinding(fixture.home).state).toBe("bound");
    linkSync(join(fixture.storeDir, name!), join(fixture.home, "alias.jsonl"));
    expect(inspectArchiveBinding(fixture.home)).toEqual({ state: "refused", reason: "foreign-store", detail: name });
  });
});

trimDescribe("a catalog transaction cut off in the middle", () => {
  test("is rolled back by an owner open inside the worker", () => {
    const binding = stage();
    const child = runChild(HOT_JOURNAL_CHILD);
    expect(child.signalCode).toBe("SIGKILL");
    expect(inspectArchiveBinding(fixture.home)).toMatchObject({ state: "refused", reason: "rollback-required" });

    expect(resolveInFreshProcess()).toMatchObject({ kind: "nothing-pending" });
    expect(inspectArchiveBinding(fixture.home).state).toBe("bound");
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toBeUndefined();
  });
});
