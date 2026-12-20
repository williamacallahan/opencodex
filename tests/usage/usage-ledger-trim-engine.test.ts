import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { acquireSpendLedgerOwner, currentSpendLedgerOwnerGeneration, mintSpendLedgerStorage } from "../../src/lib/spend-ledger-owner";
import { advanceArchiveCreation, bindArchiveStore, inspectArchiveBinding, openArchiveCatalog, recoverArchiveBinding, type ArchiveCatalog, type BoundArchiveBinding } from "../../src/usage/archive-catalog";
import { rollBackHotJournal } from "../../src/usage/archive-catalog-schema";
import { createLivenessCell, servingThreadLease } from "../../src/usage/archive-lease";
import { workerLease } from "../../src/usage/archive-worker-lease";
import {
  activateFencedLedgerAppends, appendFencedLedgerRow, deactivateFencedLedgerAppends, freezeLedgerAppends, heldLedgerAppendsDrained,
  resumeLedgerAppends,
} from "../../src/usage/ledger-append";
import { openLedgerSuccessor, setLedgerWriteStepForTests } from "../../src/usage/ledger-append-io";
import {
  prepareTrim, type FinalizeOutcome, type PrepareOutcome, type TrimCheckpoint, type TrimInput,
} from "../../src/usage/ledger-retention-engine";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { prefixPathOf } from "../../src/usage/ledger-retention-objects";
import { resolvePendingTrim } from "../../src/usage/ledger-retention-resolve";
import { MAX_BYTES, SUCCESSOR_LIMIT, TrimHome, idsIn, row, rowsFrom, sha, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();

beforeEach(() => fixture.setup());
afterEach(() => {
  setLedgerWriteStepForTests(null);
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

interface Staged { binding: BoundArchiveBinding; catalog: ArchiveCatalog; input: TrimInput }

function stage(options: { rows?: number; maxBytes?: number; checkpoint?: (name: TrimCheckpoint) => void; freeBytes?: (path: string) => number; attemptMs?: number } = {}): Staged {
  writeFileSync(fixture.ledger, rowsFrom(0, options.rows ?? 1300));
  const binding = fixture.bound();
  const catalog = fixture.ownerCatalog(binding);
  const input: TrimInput = {
    binding, catalog, lease: servingThreadLease(fixture.home), maxBytes: options.maxBytes ?? MAX_BYTES, bootNonce: "boot-test",
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    ...(options.freeBytes ? { freeBytes: options.freeBytes } : {}),
    ...(options.attemptMs !== undefined ? { attemptMs: options.attemptMs } : {}),
  };
  return { binding, catalog, input };
}

const landRow = (id: string, pad?: number): void => appendFencedLedgerRow(row(id, pad), () => undefined);

interface Fenced { outcome: FinalizeOutcome; atFence: Buffer }

/** Freeze, take the source's bytes under the fence, finalize, and resume on whichever file the ledger path names. */
async function runFence(prepared: PrepareOutcome, duringFence?: () => void): Promise<Fenced> {
  if (prepared.kind !== "prepared") throw new Error(`expected a prepared trim, got ${JSON.stringify(prepared)}`);
  const { fence, detachedFd } = freezeLedgerAppends();
  duringFence?.();
  const atFence = readFileSync(fixture.ledger);
  const outcome = prepared.trim.finalize(detachedFd);
  // The old descriptor is borrowed by the engine; the coordinator, here the test, closes it.
  if (detachedFd !== undefined) closeSync(detachedFd);
  // Like the coordinator, resume only when the outcome says the ledger path is settled: published, or an abort that committed.
  const settled = outcome.kind === "published" || (outcome.kind === "deferred" && (outcome.cleanup === "confirmed" || outcome.cleanup === "outstanding"));
  if (settled) {
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();
  }
  return { outcome, atFence };
}

const published = (outcome: FinalizeOutcome) => {
  if (outcome.kind !== "published") throw new Error(JSON.stringify(outcome));
  return outcome;
};
const segmentBytes = (binding: BoundArchiveBinding, segmentId: string): Buffer =>
  gunzipSync(readFileSync(join(binding.storeDir, `segment-${segmentId}.jsonl.gz`)));

trimDescribe("trim planning", () => {
  test("a ledger exactly at the ceiling is left alone and no operation begins", async () => {
    const { binding, input } = stage({ rows: 0 });
    const body = rowsFrom(0, 1000);
    writeFileSync(fixture.ledger, body + row("fill", MAX_BYTES - body.length - row("fill", 0).length));
    const before = readFileSync(fixture.ledger);
    expect(before.length).toBe(MAX_BYTES);
    expect(await prepareTrim(input)).toEqual({ kind: "unchanged", bytes: before.length });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toBeUndefined();
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(fixture.prefixFiles()).toEqual([]);
  });

  test("a volume without room defers before any file or operation exists", async () => {
    const { binding, input } = stage({ freeBytes: () => 1024 });
    expect(await prepareTrim(input)).toEqual({ kind: "deferred", reason: "low-space", cleanup: "none" });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toBeUndefined();
    expect(fixture.prefixFiles()).toEqual([]);
    expect(fixture.successorFiles()).toEqual([]);
  });

  test("a successor needs the volume to hold its ceiling, not only today's suffix", async () => {
    const { input } = stage();
    const size = readFileSync(fixture.ledger).length;
    // Enough for P, today's suffix, the fenced delta and the append reserve; short by what the successor may still grow into.
    expect(await prepareTrim({ ...input, freeBytes: () => size + 262_144 + 64 * 1024 * 1024 })).toEqual({ kind: "deferred", reason: "low-space", cleanup: "none" });
  });

  test("an attempt already past its deadline begins nothing", async () => {
    const { binding, input } = stage({ attemptMs: -1 });
    expect(await prepareTrim(input)).toEqual({ kind: "deferred", reason: "attempt-timeout", cleanup: "none" });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toBeUndefined();
  });

  test("an attempt past its deadline aborts and removes what it created", async () => {
    const { binding, input } = stage({
      attemptMs: 200,
      checkpoint: name => { if (name === "preparing") for (const end = Date.now() + 260; Date.now() < end;); },
    });
    expect(await prepareTrim(input)).toEqual({ kind: "deferred", reason: "attempt-timeout", cleanup: "confirmed" });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toMatchObject({ phase: "ABORTED", cleanupConfirmed: true });
    expect(fixture.prefixFiles()).toEqual([]);
  });

  test("a cut with no LF inside the search window defers and touches nothing", async () => {
    const maxBytes = 4 * 1024 * 1024;
    const { binding, input } = stage({ maxBytes });
    // A 2.0 MiB row with no LF in it spans the byte where the kept suffix would start and ends past the 1 MiB search window.
    const giant = `{"requestId":"giant","model":"${"g".repeat(2_000_000)}"}\n`;
    writeFileSync(fixture.ledger, rowsFrom(0, 2500) + giant + rowsFrom(2500, 100));
    const before = readFileSync(fixture.ledger);
    expect(before.length).toBeGreaterThan(maxBytes);
    expect(await prepareTrim(input)).toEqual({ kind: "deferred", reason: "no-boundary", cleanup: "none" });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toBeUndefined();
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
  });
});

trimDescribe("a trim that publishes", () => {
  test("keeps a row-aligned successor within the ceiling and P followed by S is the source at the fence", async () => {
    const { binding, input } = stage();
    activateFencedLedgerAppends();
    const { outcome, atFence } = await runFence(await prepareTrim(input));
    const done = published(outcome);
    const prefix = segmentBytes(binding, done.publication.segment.segmentId);
    const successor = readFileSync(fixture.ledger);
    expect(successor.length).toBeLessThanOrEqual(SUCCESSOR_LIMIT);
    expect(prefix.length + successor.length).toBe(atFence.length);
    expect(atFence[prefix.length - 1]).toBe(0x0a);
    expect(sha(Buffer.concat([prefix, successor]))).toBe(sha(atFence));
    expect(done.publication.segment).toMatchObject({ bytes: prefix.length, sha256: sha(prefix), rows: { known: true } });
    expect(fixture.durable(binding, catalog => [catalog.liveState().epoch, catalog.publishedSegments().length])).toEqual([1, 1]);
    expect(fixture.successorFiles()).toEqual([]);
    expect(idsIn(prefix)[0]).toBe("r0");
  });

  test("rows appended while P copies, between catch-up passes, under the fence and after resume each appear once, in order", async () => {
    let catchUpPasses = 0;
    let landed = 0;
    const checkpoint = (name: TrimCheckpoint): void => {
      if (name === "prefix-chunk" && landed === 0) { landed = 1; landRow("during-prefix"); }
      if (name === "successor-staged") landRow("before-catch-up");
      if (name === "catch-up" && ++catchUpPasses === 2) landRow("between-passes");
    };
    const { binding, input } = stage({ checkpoint });
    activateFencedLedgerAppends();
    landRow("warm");
    const { outcome } = await runFence(await prepareTrim(input), () => landRow("under-fence"));
    const done = published(outcome);
    landRow("after-resume");
    await heldLedgerAppendsDrained();
    const ids = [...idsIn(segmentBytes(binding, done.publication.segment.segmentId)), ...idsIn(readFileSync(fixture.ledger))];
    expect(ids).toEqual([
      ...Array.from({ length: 1300 }, (_, index) => `r${index}`),
      "warm", "during-prefix", "before-catch-up", "between-passes", "under-fence", "after-resume",
    ]);
  });

  test("a fragment the appender itself fenced with NUL and LF survives byte for byte in whichever part holds it", async () => {
    writeFileSync(fixture.ledger, rowsFrom(0, 200));
    const binding = fixture.bound();
    const input: TrimInput = { binding, catalog: fixture.ownerCatalog(binding), lease: servingThreadLease(fixture.home), maxBytes: MAX_BYTES, bootNonce: "b" };
    activateFencedLedgerAppends();
    let failing = false;
    setLedgerWriteStepForTests((fd, buffer, offset, length) => {
      if (!failing) return writeSync(fd, buffer, offset, length);
      if (offset === 0) return writeSync(fd, buffer, 0, 40);
      throw Object.assign(new Error("disk"), { code: "EIO" });
    });
    const tear = (id: string): Buffer => {
      failing = true;
      expect(() => landRow(id)).toThrow();
      failing = false;
      return Buffer.concat([Buffer.from(row(id).slice(0, 40)), Buffer.from([0x00, 0x0a])]);
    };
    const early = tear("torn-early");
    for (let index = 0; index < 1100; index++) landRow(`m${index}`);
    const late = tear("torn-late");
    for (let index = 0; index < 100; index++) landRow(`n${index}`);
    expect(readFileSync(fixture.ledger).includes(early)).toBe(true);
    const { outcome, atFence } = await runFence(await prepareTrim(input));
    const done = published(outcome);
    const prefix = segmentBytes(binding, done.publication.segment.segmentId);
    const successor = readFileSync(fixture.ledger);
    expect(prefix.includes(early)).toBe(true);
    expect(successor.includes(late)).toBe(true);
    expect(Buffer.concat([prefix, successor]).equals(atFence)).toBe(true);
    expect(done.publication.segment.rows).toEqual({ known: false });
  });

  test("a future-dated row in the middle of the prefix sets the maximum and the bytes are unchanged", async () => {
    const { binding, input } = stage();
    const future = 2_000_000_000_000;
    writeFileSync(fixture.ledger, rowsFrom(0, 100) + row("future", 900, future) + rowsFrom(100, 1200));
    activateFencedLedgerAppends();
    const { outcome, atFence } = await runFence(await prepareTrim(input));
    const done = published(outcome);
    const prefix = segmentBytes(binding, done.publication.segment.segmentId);
    expect(done.publication.segment.rows).toEqual({ known: true, firstMs: 1_700_000_000_000, lastMs: future });
    expect(Buffer.concat([prefix, readFileSync(fixture.ledger)]).equals(atFence)).toBe(true);
  });

  test("one unreadable row in the prefix makes its times unknown and the bytes are unchanged", async () => {
    const { binding, input } = stage();
    writeFileSync(fixture.ledger, rowsFrom(0, 100) + '{"requestId":"no-time","provider":"mock"}\n' + rowsFrom(100, 1200));
    activateFencedLedgerAppends();
    const { outcome, atFence } = await runFence(await prepareTrim(input));
    const done = published(outcome);
    expect(done.publication.segment.rows).toEqual({ known: false });
    expect(Buffer.concat([segmentBytes(binding, done.publication.segment.segmentId), readFileSync(fixture.ledger)]).equals(atFence)).toBe(true);
  });

  test("a row split across two copy chunks is still read for its time", async () => {
    const { input } = stage({ rows: 0 });
    // Rows of 400 KB put a chunk boundary of the 1 MiB copy inside the third row.
    const big = (id: string, timestamp: number): string => row(id, 400_000, timestamp);
    writeFileSync(fixture.ledger, big("a", 1_700_000_000_000) + big("b", 1_700_000_000_500) + big("c", 1_900_000_000_000) + rowsFrom(0, 900));
    activateFencedLedgerAppends();
    const { outcome } = await runFence(await prepareTrim(input));
    const done = published(outcome);
    expect(done.publication.segment.rows).toMatchObject({ known: true, lastMs: 1_900_000_000_000 });
  });

  test("300,000 bytes arriving during the prefix copy fit the preparation headroom and are published within the ceiling", async () => {
    let appended = false;
    const { binding, input } = stage({
      checkpoint: name => {
        if (name === "prefix-chunk" && !appended) {
          appended = true;
          for (let index = 0; index < 300; index++) landRow(`grow${index}`);
        }
      },
    });
    activateFencedLedgerAppends();
    const { outcome, atFence } = await runFence(await prepareTrim(input));
    const done = published(outcome);
    expect(idsIn(readFileSync(fixture.ledger)).slice(-1)).toEqual(["grow299"]);
    expect(readFileSync(fixture.ledger).length).toBeLessThanOrEqual(MAX_BYTES);
    expect(Buffer.concat([segmentBytes(binding, done.publication.segment.segmentId), readFileSync(fixture.ledger)]).equals(atFence)).toBe(true);
  });
});

trimDescribe("a trim that stops before the rename", () => {
  const hookAt = (target: TrimCheckpoint, act: (binding: BoundArchiveBinding, catalog: ArchiveCatalog) => void) => {
    const state: { binding?: BoundArchiveBinding; catalog?: ArchiveCatalog } = {};
    return { state, checkpoint: (name: TrimCheckpoint): void => { if (name === target) act(state.binding!, state.catalog!); } };
  };

  test("a file already at the prefix's fixed path defers the trim and is left byte for byte", async () => {
    const hook = hookAt("preparing", (binding, catalog) => {
      writeFileSync(prefixPathOf(binding, catalog.pendingTrim()!.prefixObjectId), "foreign prefix");
    });
    const staged = stage({ checkpoint: hook.checkpoint });
    Object.assign(hook.state, staged);
    const before = readFileSync(fixture.ledger);
    expect(await prepareTrim(staged.input)).toMatchObject({ kind: "deferred", reason: "object-exists", cleanup: "outstanding" });
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(fixture.prefixFiles().map(name => readFileSync(join(fixture.storeDir, name), "utf8"))).toEqual(["foreign prefix"]);
    expect(await prepareTrim(staged.input)).toMatchObject({ kind: "deferred", reason: "operation-unresolved" });
  });

  test("a file already at the successor's fixed path defers the trim and is left byte for byte", async () => {
    const hook = hookAt("prefix-sealed", (binding, catalog) => {
      writeFileSync(join(binding.home, `usage.jsonl.${catalog.pendingTrim()!.successorObjectId}`), "foreign successor");
    });
    const staged = stage({ checkpoint: hook.checkpoint });
    Object.assign(hook.state, staged);
    const before = readFileSync(fixture.ledger);
    expect(await prepareTrim(staged.input)).toMatchObject({ kind: "deferred", reason: "object-exists", cleanup: "outstanding" });
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(fixture.successorFiles().map(name => readFileSync(join(fixture.home, name), "utf8"))).toEqual(["foreign successor"]);
    expect(fixture.prefixFiles()).toEqual([]);
  });

  test("a corrupted prefix fails verification, removes only this trim's objects, and the next trim publishes", async () => {
    let corrupt = true;
    const hook = hookAt("prefix-sealed", (binding, catalog) => {
      if (!corrupt) return;
      const fd = openSync(prefixPathOf(binding, catalog.pendingTrim()!.prefixObjectId), "r+");
      try { writeSync(fd, "X", 100); } finally { closeSync(fd); }
    });
    const staged = stage({ checkpoint: hook.checkpoint });
    Object.assign(hook.state, staged);
    writeFileSync(join(fixture.home, "usage.jsonl.operator-note"), "keep me");
    activateFencedLedgerAppends();
    const before = readFileSync(fixture.ledger);
    expect(await prepareTrim(staged.input)).toEqual({ kind: "deferred", reason: "verification-failed", cleanup: "confirmed" });
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(fixture.prefixFiles()).toEqual([]);
    expect(fixture.successorFiles()).toEqual(["usage.jsonl.operator-note"]);
    corrupt = false;
    expect((await runFence(await prepareTrim(staged.input))).outcome.kind).toBe("published");
  });

  test("a tail that is not LF at the fence defers, resumes on the old file, and no row is lost", async () => {
    const { binding, input } = stage();
    activateFencedLedgerAppends();
    const prepared = await prepareTrim(input);
    landRow("before-fragment");
    const { outcome } = await runFence(prepared, () => appendFileSync(fixture.ledger, '{"requestId":"unfinished'));
    expect(outcome).toEqual({ kind: "deferred", reason: "unfenced-tail", cleanup: "confirmed" });
    landRow("after");
    await heldLedgerAppendsDrained();
    expect(idsIn(readFileSync(fixture.ledger))).toEqual([...Array.from({ length: 1300 }, (_, index) => `r${index}`), "before-fragment", "after"]);
    expect(fixture.prefixFiles()).toEqual([]);
    expect(fixture.successorFiles()).toEqual([]);
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toMatchObject({ phase: "ABORTED", cleanupConfirmed: true });
  });
});

trimDescribe("a lease whose cell reads zero", () => {
  /** A catalog and an engine input both under a worker-style authority, so zeroing the cell cancels them as a release would. */
  function workerStaged(zeroAt: TrimCheckpoint) {
    writeFileSync(fixture.ledger, rowsFrom(0, 1300));
    const binding = fixture.bound();
    const cell = createLivenessCell();
    const ticket = { home: fixture.home, storeId: binding.storeId, generation: currentSpendLedgerOwnerGeneration(), bootNonce: "b", liveness: cell.buffer };
    const catalog = openArchiveCatalog(binding, "owner", workerLease(ticket));
    const input: TrimInput = {
      binding, catalog, lease: workerLease(ticket), maxBytes: MAX_BYTES, bootNonce: "b", checkpoint: name => { if (name === zeroAt) cell.release(); },
    };
    return { binding, catalog, input };
  }

  test("before the fence stops the trim without a rename and leaves the operation pending", async () => {
    const { binding, catalog, input } = workerStaged("prefix-sealed");
    const before = readFileSync(fixture.ledger);
    expect(await prepareTrim(input)).toEqual({ kind: "deferred", reason: "lease-lost", cleanup: "pending" });
    expect(() => catalog.confirmTrimCleanup("any")).toThrow(expect.objectContaining({ kind: "stale-lease" }));
    catalog.close();
    expect(fixture.durable(binding, reader => reader.pendingTrim()?.phase)).toBe("PREFIX_SEALED");
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(fixture.prefixFiles()).toHaveLength(1);
  });

  test("after the cutover is recorded still stops the rename and unlinks nothing", async () => {
    const { binding, catalog, input } = workerStaged("cutover-ready");
    activateFencedLedgerAppends();
    const before = readFileSync(fixture.ledger);
    const { outcome } = await runFence(await prepareTrim(input));
    catalog.close();
    expect(outcome).toEqual({ kind: "deferred", reason: "lease-lost", cleanup: "pending" });
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(fixture.durable(binding, reader => reader.pendingTrim()?.phase)).toBe("CUTOVER_READY");
    expect(fixture.prefixFiles()).toHaveLength(1);
    expect(fixture.successorFiles()).toHaveLength(1);
  });
});

trimDescribe("row times follow the scanner's rules", () => {
  async function publishedRows(ledger: Buffer) {
    const { binding, input } = stage();
    writeFileSync(fixture.ledger, ledger);
    activateFencedLedgerAppends();
    const { outcome, atFence } = await runFence(await prepareTrim(input));
    const done = published(outcome);
    expect(Buffer.concat([segmentBytes(binding, done.publication.segment.segmentId), readFileSync(fixture.ledger)]).equals(atFence)).toBe(true);
    return done.publication.segment.rows;
  }

  test("a row with a numeric timestamp but without the fields the scanner requires makes the times unknown", async () => {
    expect(await publishedRows(Buffer.from(rowsFrom(0, 100) + '{"requestId":"r","timestamp":1700000000000}\n' + rowsFrom(100, 1200)))).toEqual({ known: false });
  });

  test("a row that is not valid UTF-8 makes the times unknown", async () => {
    const broken = Buffer.concat([Buffer.from('{"requestId":"r","provider":"p","timestamp":1700000000000,"model":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]);
    expect(await publishedRows(Buffer.concat([Buffer.from(rowsFrom(0, 100)), broken, Buffer.from(rowsFrom(100, 1200))]))).toEqual({ known: false });
  });
});

trimDescribe("a ledger path that is not a regular file", () => {
  test("a FIFO there defers the trim instead of blocking the worker", async () => {
    const { input } = stage();
    unlinkSync(fixture.ledger);
    expect(Bun.spawnSync(["mkfifo", fixture.ledger]).exitCode).toBe(0);
    expect(await prepareTrim(input)).toEqual({ kind: "deferred", reason: "source-unsuitable", cleanup: "none" });
  });
});

trimDescribe("an abort that committed", () => {
  test("is not undone by a cleanup that then fails: the outcome is a deferral, cleanup is outstanding, and the old ledger resumes", async () => {
    const { binding, input } = stage({
      checkpoint: name => { if (name === "object-unlinked") throw Object.assign(new Error("the directory sync failed"), { code: "EIO" }); },
    });
    activateFencedLedgerAppends();
    const prepared = await prepareTrim(input);
    landRow("before-fragment");
    const { outcome } = await runFence(prepared, () => appendFileSync(fixture.ledger, '{"requestId":"unfinished'));
    expect(outcome).toEqual({ kind: "deferred", reason: "unfenced-tail", cleanup: "outstanding" });
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toMatchObject({ phase: "ABORTED", cleanupConfirmed: false });
    landRow("after");
    await heldLedgerAppendsDrained();
    expect(idsIn(readFileSync(fixture.ledger)).slice(-2)).toEqual(["before-fragment", "after"]);
  });
});

trimDescribe("an unexpected failure while cleaning up after a committed abort", () => {
  test("is carried as a defect beside an outstanding cleanup, so the caller can resume first and raise it after", async () => {
    const { input } = stage({ checkpoint: name => { if (name === "object-unlinked") throw new TypeError("a programming error"); } });
    activateFencedLedgerAppends();
    const prepared = await prepareTrim(input);
    const { outcome } = await runFence(prepared, () => appendFileSync(fixture.ledger, '{"requestId":"unfinished'));
    expect(outcome).toMatchObject({ kind: "deferred", reason: "unfenced-tail", cleanup: "outstanding", defect: { name: "TypeError", message: "a programming error" } });
    landRow("after");
    await heldLedgerAppendsDrained();
    expect(idsIn(readFileSync(fixture.ledger)).at(-1)).toBe("after");
  });
});

trimDescribe("a prefix that gains a second link after staging", () => {
  test("fails verification and is not removed", async () => {
    const hook = { binding: undefined as BoundArchiveBinding | undefined, catalog: undefined as ArchiveCatalog | undefined };
    const staged = stage({
      checkpoint: name => {
        if (name === "prefix-sealed") linkSync(prefixPathOf(hook.binding!, hook.catalog!.pendingTrim()!.prefixObjectId), join(fixture.home, "alias.jsonl"));
      },
    });
    Object.assign(hook, staged);
    expect(await prepareTrim(staged.input)).toEqual({ kind: "deferred", reason: "verification-failed", cleanup: "outstanding" });
    expect(fixture.prefixFiles()).toHaveLength(1);
    expect(existsSync(join(fixture.home, "alias.jsonl"))).toBe(true);
  });
});

trimDescribe("the marker scope of the binding inspection", () => {
  test("never opens the catalog, whatever state the marker is in", () => {
    const binding = fixture.bound();
    expect(inspectArchiveBinding(fixture.home, "marker")).toMatchObject({ state: "bound", storeId: binding.storeId });
    const home2 = realpathSync(mkdtempSync(join(tmpdir(), "ocx-trim-creating-")));
    try {
      fixture.lease?.release();
      mkdirSync(join(home2, "usage-archive"), { mode: 0o700 });
      process.env.OPENCODEX_HOME = home2;
      const lease2 = acquireSpendLedgerOwner(home2);
      const creating = advanceArchiveCreation(home2, mintSpendLedgerStorage("usage-store.json"), "catalog-initialized");
      lease2.release();
      process.env.OPENCODEX_HOME = fixture.home;
      fixture.lease = acquireSpendLedgerOwner(fixture.home);
      expect(creating.state).toBe("creating");
      const catalog = join(home2, "usage-archive", ".opencodex-usage-store", "catalog.sqlite");
      chmodSync(catalog, 0);
      try {
        expect(inspectArchiveBinding(home2, "marker")).toMatchObject({ state: "creating" });
      } finally { chmodSync(catalog, 0o600); }
    } finally {
      removeTreeWithRetry(home2);
    }
  });
});

trimDescribe("a lease authority for another home", () => {
  test("is refused by the catalog, the rollback and the binding recovery, and nothing in this home changes", () => {
    const { binding } = stage();
    const other = realpathSync(mkdtempSync(join(tmpdir(), "ocx-trim-other-")));
    try {
      const stranger = { home: other, generation: currentSpendLedgerOwnerGeneration(), held: () => true };
      expect(() => openArchiveCatalog(binding, "owner", stranger)).toThrow(expect.objectContaining({ reason: "not-owner" }));
      expect(() => rollBackHotJournal(binding, stranger)).toThrow(expect.objectContaining({ reason: "not-owner" }));
      expect(recoverArchiveBinding(binding.home, stranger)).toEqual({ state: "refused", reason: "not-owner" });
      expect(fixture.durable(binding, catalog => catalog.lastTrim())).toBeUndefined();
    } finally {
      removeTreeWithRetry(other);
    }
  });
});

trimDescribe("inputs that do not belong together", () => {
  const trimTables = (path: string): string => {
    const db = new Database(path, { readonly: true });
    try {
      return JSON.stringify(["live", "segments", "trim_operation", "trim_object", "trim_receipt"].map(table => db.query(`SELECT * FROM ${table}`).all()));
    } finally { db.close(); }
  };

  test("home A's lease and catalog with home B's binding are refused, and nothing in either home changes", async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "ocx-trim-b-")));
    try {
      // Home B is bound first, under its own lease, then the fixture's lease for home A is taken again.
      fixture.lease?.release();
      mkdirSync(join(other, "usage-archive"), { mode: 0o700 });
      writeFileSync(join(other, "usage.jsonl"), rowsFrom(0, 1300));
      process.env.OPENCODEX_HOME = other;
      const leaseB = acquireSpendLedgerOwner(other);
      const stateB = bindArchiveStore(other, mintSpendLedgerStorage("usage-store.json"));
      leaseB.release();
      process.env.OPENCODEX_HOME = fixture.home;
      fixture.lease = acquireSpendLedgerOwner(fixture.home);
      if (stateB.state !== "bound") throw new Error(JSON.stringify(stateB));
      const { catalog, input } = stage();
      const ledgerA = readFileSync(fixture.ledger);
      const ledgerB = readFileSync(join(other, "usage.jsonl"));
      const tablesA = trimTables(fixture.catalogPath);
      const tablesB = trimTables(stateB.catalogPath);

      expect(await prepareTrim({ ...input, binding: stateB })).toEqual({ kind: "deferred", reason: "binding-mismatch", cleanup: "none" });
      expect(await resolvePendingTrim(stateB, servingThreadLease(fixture.home))).toEqual({ kind: "refused", refusal: "not-owner" });

      expect(catalog.lastTrim()).toBeUndefined();
      expect(readFileSync(fixture.ledger).equals(ledgerA)).toBe(true);
      expect(readFileSync(join(other, "usage.jsonl")).equals(ledgerB)).toBe(true);
      expect(trimTables(fixture.catalogPath)).toBe(tablesA);
      expect(trimTables(stateB.catalogPath)).toBe(tablesB);
      expect(readdirSync(stateB.storeDir)).toEqual(["catalog.sqlite"]);
    } finally {
      removeTreeWithRetry(other);
    }
  });
});
