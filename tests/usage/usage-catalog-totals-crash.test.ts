import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireSpendLedgerOwner, currentSpendLedgerOwnerGeneration } from "../../src/lib/spend-ledger-owner";
import type { BoundArchiveBinding } from "../../src/usage/archive-catalog";
import type { PublishedSegment } from "../../src/usage/archive-catalog-trim";
import { CATALOG_TOTALS_MAX_BYTES } from "../../src/usage/archive-catalog-totals";
import { readArchiveTotals, type ArchiveTotalsFile } from "../../src/usage/archive-totals";
import { installUserCostSnapshot, refreshUserCostOverlays, userCostSnapshot } from "../../src/usage/user-cost-overlays";
import type { OcxConfig } from "../../src/types";
import { assertArchiveCatalogViewCurrent, closeArchiveCatalogViews, readArchiveCatalogView } from "../../src/usage/archive-catalog-read";
import { createLivenessCell } from "../../src/usage/archive-lease";
import { buildCatalogTotals } from "../../src/usage/ledger-retention-catalog-totals";
import { runCatalogTotals, settleLedgerTrim } from "../../src/usage/ledger-retention";
import { revisionOf } from "../../src/usage/ledger-retention-files";
import { publishSegment } from "../helpers/published-segment";
import { ARCHIVE_MOUNT, HOME_MOUNT, TrimHome, testWorker, trimDescribe } from "../helpers/trim-home";
import { archiveRows, jsonl } from "../helpers/usage-archive-rows";

const REPO = join(import.meta.dir, "..", "..");
const fixture = new TrimHome();
const AT = Date.UTC(2026, 10, 20, 10, 5);
const attempt = (ordinal: number, fields: Record<string, unknown>): Record<string, unknown> =>
  ({ ordinal, adapter: "openai-responses", status: 200, durationMs: 100, sendCount: 1, recoveryKinds: [], usageStatus: "reported", ...fields });
/** Thirty plain rows and one failover that touches two buckets, so the totals carry an overlap. */
const SEGMENT_ROWS = 31;
const SEGMENT_TEXT = jsonl([
  ...archiveRows(30),
  {
    requestId: "failover", timestamp: AT, provider: "combo", model: "team-combo", status: 200, durationMs: 300, usageStatus: "reported",
    usage: { inputTokens: 200, outputTokens: 20 },
    attempts: [
      attempt(1, { provider: "deepseek", model: "deepseek-chat", status: 429, usageStatus: "unreported" }),
      attempt(2, { provider: "openai", model: "gpt-5.5", usage: { inputTokens: 200, outputTokens: 20 } }),
    ],
  },
]);

let binding: BoundArchiveBinding;
let segment: PublishedSegment;

beforeEach(() => {
  fixture.setup();
  binding = fixture.bound();
  segment = publishSegment(fixture, fixture.ownerCatalog(binding), { content: SEGMENT_TEXT });
  fixture.closeCatalogs();
  writeFileSync(join(fixture.archiveDir, "operator.jsonl"), "operator");
});
afterEach(async () => {
  closeArchiveCatalogViews();
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
  await settleLedgerTrim();
  fixture.teardown();
});

const totalsPath = (): string => join(fixture.storeDir, `totals-${segment.segmentId}.json`);
const prefixPath = (): string => join(fixture.storeDir, `segment-${segment.segmentId}.jsonl`);
const records = () => fixture.durable(binding, reader => reader.totalsRecords());
const legacyListing = (): string[] => readdirSync(fixture.archiveDir).sort();
const build = () => runCatalogTotals({ home: fixture.home, segmentId: segment.segmentId }, { spawn: testWorker });

/** A child takes the lease, builds the totals itself and kills itself at the named checkpoint. */
const BUILD_CHILD = `
const repo = process.env.REPO;
const c = JSON.parse(process.env.CASE);
const binding = await import(repo + "/src/usage/archive-binding.ts");
binding.setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === c.archiveDir ? c.archiveMount : c.homeMount) });
const owner = await import(repo + "/src/lib/spend-ledger-owner.ts");
owner.acquireSpendLedgerOwner(c.home);
const { inspectArchiveBinding } = await import(repo + "/src/usage/archive-catalog.ts");
const { createLivenessCell } = await import(repo + "/src/usage/archive-lease.ts");
const { userCostSnapshot } = await import(repo + "/src/usage/user-cost-overlays.ts");
const { buildCatalogTotals } = await import(repo + "/src/usage/ledger-retention-catalog-totals.ts");
const ticket = { home: c.home, storeId: inspectArchiveBinding(c.home).storeId, generation: owner.currentSpendLedgerOwnerGeneration(), bootNonce: "child", liveness: createLivenessCell().buffer };
const outcome = await buildCatalogTotals({ type: "build-totals", ticket, segmentId: c.segmentId, pricing: userCostSnapshot() }, name => { if (name === c.crashAt) process.kill(process.pid, "SIGKILL"); });
process.stdout.write(JSON.stringify(outcome));
process.exit(0);
`;

type Checkpoint = "reserved" | "created" | "synced" | "attached";

function killedAt(crashAt: Checkpoint): void {
  // The child takes the spend lease itself, so this process lets go of it for the child's lifetime.
  fixture.closeCatalogs();
  fixture.lease?.release();
  const child = Bun.spawnSync([process.execPath, "-e", BUILD_CHILD], {
    env: {
      ...process.env, OPENCODEX_HOME: fixture.home, REPO,
      CASE: JSON.stringify({ home: fixture.home, archiveDir: fixture.archiveDir, homeMount: HOME_MOUNT, archiveMount: ARCHIVE_MOUNT, segmentId: segment.segmentId, crashAt }),
    },
  });
  fixture.lease = acquireSpendLedgerOwner(fixture.home);
  expect(child.signalCode).toBe("SIGKILL");
}

const identityOfFile = (path: string) => { const stat = statSync(path, { bigint: true }); return { ino: String(stat.ino), birthNs: String(stat.birthtimeNs) }; };

trimDescribe("a totals build killed at each durable boundary", () => {
  test.each([
    ["reserved", "reserved", "no file"],
    ["created", "created", "empty file"],
    ["synced", "created", "complete file"],
    ["attached", "attached", "complete file"],
  ] as const)("after %s the record is %s with %s, and the next worker build ends with one attachment and no legacy write", async (point, phase, file) => {
    const legacyBefore = legacyListing();
    killedAt(point);
    expect(records()).toMatchObject([{ segmentId: segment.segmentId, phase }]);
    expect(existsSync(totalsPath())).toBe(file !== "no file");
    if (file === "empty file") expect(statSync(totalsPath()).size).toBe(0);
    const dead = existsSync(totalsPath()) ? { ...identityOfFile(totalsPath()), bytes: readFileSync(totalsPath()), mtimeNs: statSync(totalsPath(), { bigint: true }).mtimeNs } : undefined;

    expect(await build()).toEqual({ kind: "attached" });
    expect(await build()).toEqual({ kind: "attached" });

    const stat = statSync(totalsPath(), { bigint: true });
    expect(records()).toEqual([{ segmentId: segment.segmentId, phase: "attached", identity: identityOfFile(totalsPath()), bytes: Number(stat.size), revision: revisionOf(stat) }]);
    if (point === "attached") {
      // The attachment is the answer even though no reply reached anyone: the object is not rewritten.
      expect(readFileSync(totalsPath()).equals(dead!.bytes)).toBe(true);
      expect({ ino: String(stat.ino), birthNs: String(stat.birthtimeNs), mtimeNs: stat.mtimeNs }).toEqual({ ino: dead!.ino, birthNs: dead!.birthNs, mtimeNs: dead!.mtimeNs });
    } else if (dead) {
      expect(String(stat.birthtimeNs)).not.toBe(dead.birthNs);
    }
    const decoded = await readArchiveTotals(prefixPath(), segment.bytes, undefined, readFileSync(totalsPath(), "utf8"));
    expect(decoded).toMatchObject({ version: 5, bytes: segment.bytes, rows: SEGMENT_ROWS, segment: `segment-${segment.segmentId}.jsonl` });
    expect(decoded!.overlaps).toHaveLength(1);
    expect(decoded!.overlaps[0]).toMatchObject({ count: 1, final: expect.any(Number) });
    expect(decoded!.nonAdditiveRows).toBe(0);
    expect(readdirSync(fixture.storeDir).filter(name => name.startsWith("totals-"))).toEqual([`totals-${segment.segmentId}.json`]);
    expect(legacyListing()).toEqual(legacyBefore);
    expect(readFileSync(prefixPath(), "utf8")).toBe(SEGMENT_TEXT);
  });

  test("a file at the reserved name that no record explains is refused and kept; once its owner removes it the build proceeds", async () => {
    killedAt("reserved");
    writeFileSync(totalsPath(), "operator bytes");

    expect(await build()).toEqual({ kind: "failed", failure: { reason: "io-error", code: "EEXIST" } });
    expect(readFileSync(totalsPath(), "utf8")).toBe("operator bytes");
    expect(records()).toMatchObject([{ phase: "reserved" }]);

    unlinkSync(totalsPath());
    expect(await build()).toEqual({ kind: "attached" });
  });

  test("an empty file under a reserved record is adopted, never unlinked, and the build attaches; a non-empty file or a link there is refused and untouched", async () => {
    killedAt("reserved");
    writeFileSync(totalsPath(), "");
    const emptyIno = String(statSync(totalsPath(), { bigint: true }).ino);
    expect(await build()).toEqual({ kind: "attached" });
    expect(records()).toMatchObject([{ phase: "attached", identity: { ino: emptyIno } }]);

    // A second segment, for the refused occupants.
    const other = publishSegment(fixture, fixture.ownerCatalog(binding), { content: SEGMENT_TEXT });
    fixture.closeCatalogs();
    const otherPath = join(fixture.storeDir, `totals-${other.segmentId}.json`);
    const run = () => runCatalogTotals({ home: fixture.home, segmentId: other.segmentId }, { spawn: testWorker });
    // Reserved, so the store inventory accounts for the name and the occupant itself decides.
    fixture.ownerCatalog(binding).reserveTotals(other);
    fixture.closeCatalogs();
    writeFileSync(otherPath, "operator bytes");
    expect(await run()).toEqual({ kind: "failed", failure: { reason: "io-error", code: "EEXIST" } });
    expect(readFileSync(otherPath, "utf8")).toBe("operator bytes");
    unlinkSync(otherPath);
    symlinkSync(join(fixture.home, "elsewhere"), otherPath);
    // A link at a totals name is a foreign entry to the store inventory, which refuses the build before it reads or writes.
    expect((await run()).kind).toBe("failed");
    expect(readlinkSync(otherPath)).toBe(join(fixture.home, "elsewhere"));
  });

  test("a recorded object that another file has replaced is not removed, and the record stays", async () => {
    killedAt("synced");
    const recorded = records()[0]!;
    writeFileSync(`${totalsPath()}.other`, "someone else's bytes");
    renameSync(`${totalsPath()}.other`, totalsPath());

    expect(await build()).toEqual({ kind: "failed", failure: { reason: "io-error", code: "EEXIST" } });
    expect(readFileSync(totalsPath(), "utf8")).toBe("someone else's bytes");
    expect(records()).toEqual([recorded]);
  });
});

trimDescribe("a retained catalog view and the worker", () => {
  test("a view cached before the worker commits neither blocks it nor hides its attachment, and is replaced after it", async () => {
    const first = readArchiveCatalogView(fixture.home)!;
    expect(first.totals).toEqual([]);
    expect(readArchiveCatalogView(fixture.home)).toBe(first);

    expect(await build()).toEqual({ kind: "attached" });

    expect(() => assertArchiveCatalogViewCurrent(first)).toThrow(expect.objectContaining({ kind: "changed" }));
    const second = readArchiveCatalogView(fixture.home)!;
    expect(second.totals).toMatchObject([{ segmentId: segment.segmentId, phase: "attached" }]);
    expect(readArchiveCatalogView(fixture.home)).toBe(second);
    expect(() => assertArchiveCatalogViewCurrent(second)).not.toThrow();
  });
});

trimDescribe("a build that must not write", () => {
  test("a segment replaced after publication is failed before any totals object exists", async () => {
    writeFileSync(`${prefixPath()}.copy`, SEGMENT_TEXT, { mode: 0o600 });
    renameSync(`${prefixPath()}.copy`, prefixPath());

    expect(await build()).toEqual({ kind: "failed", failure: { reason: "segment-changed" } });
    expect(existsSync(totalsPath())).toBe(false);
    expect(records()).toMatchObject([{ phase: "reserved" }]);
  });

  test("totals larger than the reader's cap are refused before any object is created, and nothing is left at the name", async () => {
    const wide = jsonl(Array.from({ length: 5_000 }, (_, index) => ({
      requestId: `wide-${index}`, timestamp: AT + index, provider: `provider-${index % 1000}-${"x".repeat(600)}`, clientHost: `host-${index % 97}`, model: "m", status: 200, durationMs: 1,
      usageStatus: "reported", usage: { inputTokens: 10, outputTokens: 1 },
    })));
    const published = publishSegment(fixture, fixture.ownerCatalog(binding), { content: wide, rows: { known: true, firstMs: AT, lastMs: AT + 4_999 } });
    fixture.closeCatalogs();

    expect(await runCatalogTotals({ home: fixture.home, segmentId: published.segmentId }, { spawn: testWorker })).toEqual({ kind: "failed", failure: { reason: "build-error" } });
    expect(readdirSync(fixture.storeDir).filter(name => name === `totals-${published.segmentId}.json`)).toEqual([]);
    expect(records().find(record => record.segmentId === published.segmentId)).toBeUndefined();
    expect(fixture.durable(binding, catalog => catalog.archiveExpiryCandidate(published.segmentId))).toMatchObject({ raw: { segmentId: published.segmentId }, totals: null });
    expect(CATALOG_TOTALS_MAX_BYTES).toBe(4 * 1024 * 1024);

    // A build killed between create and record leaves its file under the reservation; the next build is oversized.
    const oversizedOver = async (occupant: string) => {
      const next = publishSegment(fixture, fixture.ownerCatalog(binding), { content: wide, rows: { known: true, firstMs: AT, lastMs: AT + 4_999 } });
      fixture.closeCatalogs();
      fixture.ownerCatalog(binding).reserveTotals(next);
      fixture.closeCatalogs();
      const name = join(fixture.storeDir, `totals-${next.segmentId}.json`);
      writeFileSync(name, occupant);
      const outcome = await runCatalogTotals({ home: fixture.home, segmentId: next.segmentId }, { spawn: testWorker });
      return { outcome, name, record: records().find(record => record.segmentId === next.segmentId), segmentId: next.segmentId };
    };
    // Its own empty file goes with the reservation, so the segment can expire.
    const emptied = await oversizedOver("");
    expect(emptied.outcome).toEqual({ kind: "failed", failure: { reason: "build-error" } });
    expect(existsSync(emptied.name)).toBe(false);
    expect(emptied.record).toBeUndefined();
    expect(fixture.durable(binding, catalog => catalog.archiveExpiryCandidate(emptied.segmentId))).toMatchObject({ raw: { segmentId: emptied.segmentId }, totals: null });
    // Any other occupant is refused and kept, and its reservation stays for the operator to resolve.
    const foreign = await oversizedOver("operator bytes");
    expect(foreign.outcome).toEqual({ kind: "failed", failure: { reason: "io-error", code: "EEXIST" } });
    expect(readFileSync(foreign.name, "utf8")).toBe("operator bytes");
    expect(foreign.record).toMatchObject({ phase: "reserved" });
  });

  test("a cancellation that lands after the scan leaves no file at the reserved name, and the next build attaches", async () => {
    const cell = createLivenessCell();
    const ticket = { home: fixture.home, storeId: binding.storeId, generation: currentSpendLedgerOwnerGeneration(), bootNonce: "t", liveness: cell.buffer };
    const command = { type: "build-totals", ticket, segmentId: segment.segmentId, pricing: userCostSnapshot() } as const;

    // The small segment is scanned long before the cancellation watcher's first look, so this lands between the scan and the create.
    expect(await buildCatalogTotals(command, phase => { if (phase === "reserved") cell.release(); })).toEqual({ kind: "pending" });
    expect(existsSync(totalsPath())).toBe(false);
    expect(await build()).toEqual({ kind: "attached" });
  });

  test("a cancellation after the object is created and recorded removes it, and the next build clears the leftover record and attaches", async () => {
    const cell = createLivenessCell();
    const ticket = { home: fixture.home, storeId: binding.storeId, generation: currentSpendLedgerOwnerGeneration(), bootNonce: "t", liveness: cell.buffer };
    const command = { type: "build-totals", ticket, segmentId: segment.segmentId, pricing: userCostSnapshot() } as const;

    expect(await buildCatalogTotals(command, phase => { if (phase === "created") cell.release(); })).toEqual({ kind: "pending" });
    expect(existsSync(totalsPath())).toBe(false);
    expect(records()).toMatchObject([{ phase: "created" }]);
    expect(await build()).toEqual({ kind: "attached" });
    expect(records()).toMatchObject([{ phase: "attached" }]);
  });

  test("a pending trim leaves the build pending with nothing reserved", async () => {
    const owner = fixture.ownerCatalog(binding);
    owner.beginTrim({
      source: owner.liveState().identity!, capturedBytes: 100, capturedRevision: "r", cutOffset: 10, maxBytes: 80,
      leaseGeneration: currentSpendLedgerOwnerGeneration(), bootNonce: "t",
    });
    fixture.closeCatalogs();

    expect(await build()).toEqual({ kind: "pending" });
    expect(existsSync(totalsPath())).toBe(false);
    expect(records()).toEqual([]);
  });

  test("a process that does not hold the home's lease answers pending and starts no worker", async () => {
    fixture.lease?.release();
    fixture.lease = undefined;
    const outcome = await runCatalogTotals({ home: fixture.home, segmentId: segment.segmentId }, { spawn: () => { throw new Error("a worker was started"); } });

    expect(outcome).toEqual({ kind: "pending" });
    expect(existsSync(totalsPath())).toBe(false);
  });
});

trimDescribe("the rates a build prices rows with", () => {
  const PRICED_ROW = jsonl([{
    requestId: "priced", timestamp: AT, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 100, usageStatus: "reported",
    usage: { inputTokens: 100_000, outputTokens: 10_000 },
  }]);
  const costOf = async (text: string): Promise<number> => {
    const published = publishSegment(fixture, fixture.ownerCatalog(binding), { content: text });
    fixture.closeCatalogs();
    expect(await runCatalogTotals({ home: fixture.home, segmentId: published.segmentId }, { spawn: testWorker })).toEqual({ kind: "attached" });
    const totals = JSON.parse(readFileSync(join(fixture.storeDir, `totals-${published.segmentId}.json`), "utf8")) as ArchiveTotalsFile;
    return totals.buckets.reduce((sum, bucket) => sum + bucket.rowEstimatedCostUsd, 0);
  };

  test("travel as one snapshot that holds each entry once and installs to the registry it was taken from", () => {
    refreshUserCostOverlays({ providers: { openai: { modelCosts: { "gpt-5.5": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } } } as unknown as OcxConfig);
    const snapshot = userCostSnapshot();
    const text = JSON.stringify(snapshot);
    expect(text.split('"modelId":"gpt-5.5"')).toHaveLength(2);

    refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
    expect(userCostSnapshot()).not.toEqual(snapshot);
    installUserCostSnapshot(JSON.parse(text));
    expect(userCostSnapshot()).toEqual(snapshot);
  });

  test("are the calling process's configured model costs, as the live summary prices them", async () => {
    const listed = await costOf(PRICED_ROW);
    expect(listed).toBeGreaterThan(0);

    refreshUserCostOverlays({ providers: { openai: { modelCosts: { "gpt-5.5": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } } } as unknown as OcxConfig);
    expect(await costOf(PRICED_ROW)).toBe(0);
  });
});
