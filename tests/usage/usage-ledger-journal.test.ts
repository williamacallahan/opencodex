import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateFencedLedgerAppends,
  appendFencedLedgerRow,
  deactivateFencedLedgerAppends,
  freezeLedgerAppends,
  heldLedgerAppends,
  heldLedgerAppendsDrained,
  resumeLedgerAppends,
} from "../../src/usage/ledger-append";
import { resetUsageLedgerAppendFailuresForTests, usageLedgerAppendFailureStats } from "../../src/usage/ledger-append-accounting";
import { openLedgerSuccessor, setLedgerWriteStepForTests } from "../../src/usage/ledger-append-io";
import { JOURNAL_FILE_MAX_BYTES, journalNameState } from "../../src/usage/ledger-append-journal-file";
import { replayHeldLedgerAppends } from "../../src/usage/ledger-append-replay";
import { PRELUDE, runJournalChild } from "../helpers/journal-child";
import { TrimHome, idsIn, row } from "../helpers/trim-home";

const fixture = new TrimHome();
let errorSpy: Mock<typeof console.error>;

beforeEach(() => {
  fixture.setup();
  resetUsageLedgerAppendFailuresForTests();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  deactivateFencedLedgerAppends();
  errorSpy.mockRestore();
  resetUsageLedgerAppendFailuresForTests();
  fixture.teardown();
});

/** Rows of a few dozen bytes: the journal logic does not depend on size. */
const A = row("same", 5);
const SEED = A + A;
const distinct = (...ids: string[]): string[] => ids.map(id => row(id, 5));
const [B1, B2] = distinct("b1", "b2");
const HELD = distinct("h1", "h2", "h3");
/** A ledger that already ends with exactly the first rows of the batch, so any suffix-overlap shortcut shows. */
const SEED_ENDING_WITH_BATCH = B1! + B2! + HELD[0]! + HELD[1]!;

/** Holds rows in one of the ways a frozen appender holds them, then dies without any shutdown step. */
const WRITER_CHILD = `${PRELUDE}
replay.replayHeldLedgerAppends(bound, proved());
appender.activateFencedLedgerAppends(bound);
const frozen = appender.freezeLedgerAppends();
let fired = 0;
// A hook must find its own row already at the end of the ledger, and no later row's hook may have run before it.
const hookFor = index => () => {
  if (fired !== index) process.exit(8);
  if (!fs.readFileSync(ledger, "utf8").endsWith(c.rows[index])) process.exit(7);
  fired += 1;
  if (c.mode === "queue-between" && index === 0) appender.appendFencedLedgerRow(c.rows[0], () => {});
};
const hold = withHooks => c.rows.forEach((text, index) => appender.appendFencedLedgerRow(text, withHooks ? hookFor(index) : () => {}));
if (c.mode === "freeze") {
  hold(false);
  kill();
}
if (c.mode === "shutdown") {
  hold(false);
  if (appender.deactivateFencedLedgerAppends().failedRows !== 0) process.exit(3);
  kill();
}
if (c.mode === "refreeze") {
  // The successor is opened, then the path is given to another file: the first recheck refuses the resume and the row is held.
  const handle = io.openLedgerSuccessor(ledger);
  fs.writeFileSync(ledger + ".swap", fs.readFileSync(ledger));
  fs.renameSync(ledger + ".swap", ledger);
  appender.resumeLedgerAppends(frozen.fence, handle);
  hold(false);
  if (appender.heldLedgerAppends().fence === undefined) process.exit(5);
  kill();
}
if (c.killAt === "short-write") killAfterShortFirstRowWrite();
else if (c.killAt) killAtCheckpoint(c.killAt, c.killNth);
hold(true);
appender.resumeLedgerAppends(frozen.fence, io.openLedgerSuccessor(ledger));
await appender.heldLedgerAppendsDrained();
process.exit(4);
`;

/** A fresh process applies whatever journals the dead one left; twice, because the second run must change nothing. */
const REPLAY_CHILD = `${PRELUDE}
if (c.killAt) killAtCheckpoint(c.killAt, c.killNth);
replay.replayHeldLedgerAppends(bound, proved());
replay.replayHeldLedgerAppends(bound, proved());
process.exit(0);
`;

const journalFiles = (): string[] => readdirSync(fixture.home).filter(name => name.startsWith("usage-replay")).sort();
const ledgerBytes = (): Buffer => readFileSync(fixture.ledger);
const expectLedger = (text: string): void => expect(ledgerBytes().toString("utf8")).toBe(text);
const NOTHING_PENDING = { kind: "nothing-pending", epoch: 0, live: null, trimmedPrefixBytes: 0 } as const;

function replayInFreshProcess(extra: Record<string, unknown> = {}) {
  return runJournalChild(fixture, REPLAY_CHILD, extra);
}

describe("held rows survive a process kill", () => {
  test.each(["freeze", "refreeze", "shutdown"] as const)("a row held under the %s route is on the ledger once, in order, after the next start", mode => {
    writeFileSync(fixture.ledger, B1! + B2!);
    fixture.bound();

    expect(runJournalChild(fixture, WRITER_CHILD, { mode, rows: HELD }).signalCode).toBe("SIGKILL");
    // Nothing reached the ledger, and the rows are not only in the dead process's memory.
    expectLedger(B1! + B2!);
    expect(journalFiles()).toHaveLength(1);

    expect(replayInFreshProcess().exitCode).toBe(0);
    expectLedger(B1! + B2! + HELD.join(""));
    expect(journalFiles()).toEqual([]);
  });

  test("a resume applies the journal in order, runs each hook after its row, and clears the files before direct writes resume", async () => {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    replayHeldLedgerAppends(binding, NOTHING_PENDING);
    activateFencedLedgerAppends(binding);
    const { fence } = freezeLedgerAppends();
    const seen: string[] = [];
    const rows = distinct("a", "b", "c");
    rows.forEach((text, index) => appendFencedLedgerRow(text, () => seen.push(`${index}:${idsIn(ledgerBytes()).length}`)));
    expect(journalFiles()).toEqual([`usage-replay-${binding.storeId}.pending`]);

    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();

    expect(seen).toEqual(["0:3", "1:4", "2:5"]);
    expectLedger(SEED + rows.join(""));
    expect(journalFiles()).toEqual([]);
    appendFencedLedgerRow(row("direct", 5), () => {});
    expectLedger(SEED + rows.join("") + row("direct", 5));
  });
});

describe("replay never decides by comparing bytes with the ledger's suffix", () => {
  test.each([
    ["sealed", 1], ["anchored", 1], ["row-writing", 1], ["row-written", 1], ["row-written", 2], ["unlinked", 1],
  ] as const)("a ledger already ending with the batch's first rows gets each row once when the process dies at %s (%d)", (killAt, killNth) => {
    writeFileSync(fixture.ledger, SEED_ENDING_WITH_BATCH);
    fixture.bound();

    expect(runJournalChild(fixture, WRITER_CHILD, { mode: "apply", killAt, killNth, rows: HELD }).signalCode).toBe("SIGKILL");
    expect(replayInFreshProcess().exitCode).toBe(0);

    expectLedger(SEED_ENDING_WITH_BATCH + HELD.join(""));
    expect(journalFiles()).toEqual([]);
  });

  test("a row cut off by a real short write leaves the anchor durable first, and replay completes exactly that row", () => {
    writeFileSync(fixture.ledger, SEED_ENDING_WITH_BATCH);
    const { storeId } = fixture.bound();

    expect(runJournalChild(fixture, WRITER_CHILD, { mode: "apply", killAt: "short-write", rows: HELD }).signalCode).toBe("SIGKILL");

    // The ledger ends with the fragment of the first row, and the sealed batch already names the EOF from before that write.
    expectLedger(SEED_ENDING_WITH_BATCH + HELD[0]!.slice(0, 10));
    const stat = statSync(fixture.ledger, { bigint: true });
    const sealed = readFileSync(join(fixture.home, `usage-replay-${storeId}.applying`), "utf8");
    expect(sealed.endsWith(`T ${stat.ino} ${stat.birthtimeNs} ${Buffer.byteLength(SEED_ENDING_WITH_BATCH)}\n`)).toBe(true);

    expect(replayInFreshProcess().exitCode).toBe(0);
    expectLedger(SEED_ENDING_WITH_BATCH + HELD.join(""));
    expect(journalFiles()).toEqual([]);
  });

  test("identical rows are each applied exactly once", () => {
    writeFileSync(fixture.ledger, SEED);
    fixture.bound();

    expect(runJournalChild(fixture, WRITER_CHILD, { mode: "apply", killAt: "sealed", rows: [A, A, A] }).signalCode).toBe("SIGKILL");
    expect(replayInFreshProcess().exitCode).toBe(0);

    expectLedger(SEED + A + A + A);
    expect(journalFiles()).toEqual([]);
  });

  test("a replay killed after its first row, then another replay, applies the batch once: the anchor was durable first", () => {
    writeFileSync(fixture.ledger, SEED_ENDING_WITH_BATCH);
    fixture.bound();
    expect(runJournalChild(fixture, WRITER_CHILD, { mode: "apply", killAt: "sealed", rows: HELD }).signalCode).toBe("SIGKILL");

    expect(replayInFreshProcess({ killAt: "row-written", killNth: 1 }).signalCode).toBe("SIGKILL");
    expectLedger(SEED_ENDING_WITH_BATCH + HELD[0]!);
    expect(replayInFreshProcess().exitCode).toBe(0);

    expectLedger(SEED_ENDING_WITH_BATCH + HELD.join(""));
    expect(journalFiles()).toEqual([]);
  });

  test("a row queued while the first batch applied is replayed alone after the first batch was removed", () => {
    writeFileSync(fixture.ledger, SEED);
    fixture.bound();

    expect(runJournalChild(fixture, WRITER_CHILD, { mode: "queue-between", killAt: "unlinked", rows: [A, A] }).signalCode).toBe("SIGKILL");
    expectLedger(SEED + A + A);
    expect(journalFiles()).toHaveLength(1);

    expect(replayInFreshProcess().exitCode).toBe(0);
    expectLedger(SEED + A + A + A);
    expect(journalFiles()).toEqual([]);
  });

  describe("planted journals, written with ordinary writes", () => {
    let storeId = "";
    const frames = (rows: string[]): string => rows.map(text => `R ${text}`).join("");
    const plant = (suffix: "pending" | "applying", body: string | Buffer): string => {
      const path = join(fixture.home, `usage-replay-${storeId}.${suffix}`);
      writeFileSync(path, Buffer.concat([Buffer.from(`OCX-HOLD-1 ${storeId}\n`), Buffer.isBuffer(body) ? body : Buffer.from(body)]), { mode: 0o600 });
      return path;
    };
    const anchor = (eof: number): string => {
      const stat = statSync(fixture.ledger, { bigint: true });
      return `T ${stat.ino} ${stat.birthtimeNs} ${eof}\n`;
    };
    /** The replay must refuse with `code` and leave the ledger and every journal file exactly as they were. */
    const expectRefusedUnchanged = (code: string): void => {
      const before = journalFiles().map(name => [name, readFileSync(join(fixture.home, name))] as const);
      const ledgerBefore = ledgerBytes();
      const child = replayInFreshProcess();
      expect(child.exitCode).not.toBe(0);
      expect(child.stderr).toContain(code);
      expect(ledgerBytes().equals(ledgerBefore)).toBe(true);
      expect(journalFiles()).toEqual(before.map(([name]) => name));
      for (const [name, bytes] of before) expect(readFileSync(join(fixture.home, name)).equals(bytes)).toBe(true);
    };

    beforeEach(() => {
      storeId = fixture.bound().storeId;
      writeFileSync(fixture.ledger, SEED);
    });

    test("a batch without an anchor is applied even when the ledger already ends with the same bytes", () => {
      plant("applying", frames([A, A]));
      expect(replayInFreshProcess().exitCode).toBe(0);
      expectLedger(SEED + A + A);
      expect(journalFiles()).toEqual([]);
    });

    test("an anchored batch whose bytes are all present is removed without appending again", () => {
      appendFileSync(fixture.ledger, A + A);
      plant("applying", frames([A, A]) + anchor(SEED.length));
      expect(replayInFreshProcess().exitCode).toBe(0);
      expectLedger(SEED + A + A);
      expect(journalFiles()).toEqual([]);
    });

    test("an anchored batch with a partly written row gets only the missing bytes", () => {
      appendFileSync(fixture.ledger, A + A.slice(0, 10));
      plant("applying", frames([A, A, A]) + anchor(SEED.length));
      expect(replayInFreshProcess().exitCode).toBe(0);
      expectLedger(SEED + A + A + A);
      expect(journalFiles()).toEqual([]);
    });

    test("an unfinished final frame of the intake is dropped and the complete frames before it are applied", () => {
      plant("pending", `${frames([A, A])}R {"requestId":"torn`);
      expect(replayInFreshProcess().exitCode).toBe(0);
      expectLedger(SEED + A + A);
      expect(journalFiles()).toEqual([]);
    });

    test("an anchor naming another file is refused and both the ledger and the journal stay byte for byte as they were", () => {
      plant("applying", `${frames([A])}T 1 2 ${SEED.length}\n`);
      expectRefusedUnchanged("EJOURNAL_ANCHOR");
    });

    test("bytes at the anchored offset that are not a prefix of the batch are refused and nothing changes", () => {
      appendFileSync(fixture.ledger, B1!);
      plant("applying", frames([A]) + anchor(SEED.length));
      expectRefusedUnchanged("EJOURNAL_ANCHOR");
    });

    test("a row that is not a JSON object is refused, and an empty journal beside it is not deleted first", () => {
      plant("applying", "");
      plant("pending", "R this is not json\n");
      expectRefusedUnchanged("EJOURNAL_FORMAT");
    });

    test("a row that is not valid UTF-8 is refused instead of being copied into the ledger", () => {
      plant("pending", Buffer.concat([Buffer.from('R {"requestId":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]));
      expectRefusedUnchanged("EJOURNAL_FORMAT");
    });

    test("an intake over the row limit is refused although its bytes fit the file cap", () => {
      plant("pending", "R {}\n".repeat(257));
      expectRefusedUnchanged("EJOURNAL_LIMIT");
    });

    test("two journals each within the limit but together over it are refused, and neither is applied or deleted", () => {
      plant("applying", "R {}\n".repeat(200));
      plant("pending", "R {}\n".repeat(100));
      expectRefusedUnchanged("EJOURNAL_LIMIT");
    });

    test.skipIf(process.platform === "win32")("a FIFO at a journal name is refused at once instead of blocking the open", () => {
      const path = join(fixture.home, `usage-replay-${storeId}.pending`);
      expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
      // Not read back here: opening the FIFO is exactly what must not be done.
      // A blocking open is killed by the timeout and reports a signal, not an exit code.
      const child = runJournalChild(fixture, REPLAY_CHILD, {}, 30_000);
      expect(child.signalCode).toBeNull();
      expect(child.exitCode).not.toBe(0);
      expect(child.stderr).toContain("ELEDGER_IDENTITY");
      expect(journalFiles()).toEqual([`usage-replay-${storeId}.pending`]);
      expectLedger(SEED);
    });

    test("a journal file over the size bound is refused before it is read", () => {
      plant("pending", Buffer.alloc(JOURNAL_FILE_MAX_BYTES + 1, 0x78));
      expectRefusedUnchanged("EJOURNAL_SIZE");
    });
  });
});

describe("a journal name that is lost is told from one that cannot be verified", () => {
  const failures = (): number => usageLedgerAppendFailureStats().count;
  const until = async (condition: () => boolean): Promise<void> => {
    for (let waited = 0; waited < 5_000 && !condition(); waited += 2) await new Promise(resolve => setTimeout(resolve, 2));
    expect(condition()).toBe(true);
  };
  /** More rows than one drain slice holds (32), so the batch name is checked again between slices. */
  const MANY = Array.from({ length: 40 }, (_, index) => row(`m${index}`, 5));

  /** Holds `rows` behind a freeze, resumes, and runs `afterFirstRow` from the first row's hook, mid-batch. */
  async function applyWithHookOnFirstRow(rows: readonly string[], afterFirstRow: (applying: string) => void) {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    replayHeldLedgerAppends(binding, NOTHING_PENDING);
    activateFencedLedgerAppends(binding);
    const applying = join(fixture.home, `usage-replay-${binding.storeId}.applying`);
    const { fence } = freezeLedgerAppends();
    rows.forEach((text, index) => appendFencedLedgerRow(text, index === 0 ? () => afterFirstRow(applying) : () => {}));
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await until(() => heldLedgerAppends().fence !== undefined || heldLedgerAppends().rows === 0);
    return { binding, applying };
  }

  test("a sealed batch removed between slices is reported lost on the first check, refuses arrivals, and leaves a marker", async () => {
    const { binding, applying } = await applyWithHookOnFirstRow(MANY, name => unlinkSync(name));

    expect(heldLedgerAppends().journalLost).toBe(true);
    expect(existsSync(join(fixture.home, `usage-replay-${binding.storeId}.blocked`))).toBe(true);
    expect(existsSync(applying)).toBe(false);
    expect(() => appendFencedLedgerRow(row("late", 5), () => {})).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(failures()).toBe(1);
    // The 32 rows of the first slice landed; the 8 behind the lost name are the ones counted at shutdown.
    expect(deactivateFencedLedgerAppends()).toEqual({ failedRows: 8 });
    expect(failures()).toBe(9);
  });

  test("a second link that comes and goes is not a loss: nothing is counted, and the resume lands every row once", async () => {
    const { applying } = await applyWithHookOnFirstRow(MANY, name => linkSync(name, `${name}.alias`));

    expect(heldLedgerAppends().journalLost).toBe(false);
    expect(heldLedgerAppends().fence).toBeDefined();
    expect(failures()).toBe(0);
    expect(journalFiles().filter(name => name.endsWith(".blocked"))).toEqual([]);

    unlinkSync(`${applying}.alias`);
    resumeLedgerAppends(heldLedgerAppends().fence!, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();

    expectLedger(SEED + MANY.join(""));
    expect(journalFiles()).toEqual([]);
    expect(failures()).toBe(0);
  });

  test("a row already counted for its failed write is not counted again when the loss is confirmed and the appender shuts down", async () => {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    replayHeldLedgerAppends(binding, NOTHING_PENDING);
    activateFencedLedgerAppends(binding);
    const rows = distinct("w1", "w2", "w3");
    const { fence } = freezeLedgerAppends();
    rows.forEach(text => appendFencedLedgerRow(text, () => {}));
    // Only the write of a row's own bytes fails; the anchor and the journal frames have other lengths.
    setLedgerWriteStepForTests((fd, buffer, offset, length) => {
      if (length === Buffer.byteLength(rows[0]!)) throw Object.assign(new Error("disk"), { code: "EIO" });
      return writeSync(fd, buffer, offset, length);
    });
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await until(() => heldLedgerAppends().fence !== undefined);
    setLedgerWriteStepForTests(null);
    expect(failures()).toBe(1);

    unlinkSync(join(fixture.home, `usage-replay-${binding.storeId}.applying`));
    resumeLedgerAppends(heldLedgerAppends().fence!, openLedgerSuccessor(fixture.ledger));
    await until(() => heldLedgerAppends().journalLost);

    // Three rows were behind the lost name; the first was counted when its write failed, so shutdown counts the other two.
    expect(deactivateFencedLedgerAppends()).toEqual({ failedRows: 2 });
    expect(failures()).toBe(3);
  });

  test("a fresh startup refuses a recorded substitution instead of applying its bytes", async () => {
    const copy = (name: string): void => {
      const original = readFileSync(name);
      renameSync(name, `${name}.moved`);
      writeFileSync(name, original, { mode: 0o600 });
    };
    const { binding } = await applyWithHookOnFirstRow(MANY, copy);
    expect(heldLedgerAppends().journalLost).toBe(true);
    deactivateFencedLedgerAppends();
    const before = ledgerBytes();

    const child = replayInFreshProcess();

    expect(child.exitCode).not.toBe(0);
    expect(child.stderr).toContain("EJOURNAL_BLOCKED");
    expect(ledgerBytes().equals(before)).toBe(true);
    expect(existsSync(join(fixture.home, `usage-replay-${binding.storeId}.blocked`))).toBe(true);
  });
});

describe("a drain suspended in an awaited journal read", () => {
  test("writes nothing from the stale read once the appender is gone, and a later replay lands each held row exactly once, in order", async () => {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    replayHeldLedgerAppends(binding, NOTHING_PENDING);
    activateFencedLedgerAppends(binding);
    const rows = distinct("s1", "s2", "s3");
    const { fence } = freezeLedgerAppends();
    rows.forEach(text => appendFencedLedgerRow(text, () => {}));
    const sealed = `usage-replay-${binding.storeId}.applying`;

    // The drain scheduled by the resume starts its first read in one turn; the shutdown runs in the next, before that read returns.
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    setImmediate(() => { deactivateFencedLedgerAppends(); });
    await new Promise(resolve => setTimeout(resolve, 150));

    // The intake was sealed in the drain's first turn; the stale read then wrote no anchor and no row.
    expectLedger(SEED);
    expect(journalFiles()).toEqual([sealed]);
    expect(readFileSync(join(fixture.home, sealed), "utf8")).not.toContain("\nT ");

    const stat = statSync(fixture.ledger, { bigint: true });
    replayHeldLedgerAppends(binding, { ...NOTHING_PENDING, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: binding.identities.home.mount } });
    expectLedger(SEED + rows.join(""));
    expect(journalFiles()).toEqual([]);
  });
});

describe("the journal while a drain awaits its read", () => {
  const failures = (): number => usageLedgerAppendFailureStats().count;
  const until = async (condition: () => boolean): Promise<void> => {
    for (let waited = 0; waited < 5_000 && !condition(); waited += 2) await new Promise(resolve => setTimeout(resolve, 2));
    expect(condition()).toBe(true);
  };
  function startBound() {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    replayHeldLedgerAppends(binding, NOTHING_PENDING);
    activateFencedLedgerAppends(binding);
    return binding;
  }

  test("a row accepted during the first awaited read lands once, after the batch, and reports its own offset", async () => {
    startBound();
    const batch = distinct("a1", "a2");
    const late = row("late", 5);
    const { fence } = freezeLedgerAppends();
    batch.forEach(text => appendFencedLedgerRow(text, () => {}));
    let lateEnd = -1;

    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    setImmediate(() => appendFencedLedgerRow(late, landed => { lateEnd = landed.endOffset; }));
    await heldLedgerAppendsDrained();

    expectLedger(SEED + batch.join("") + late);
    expect(lateEnd).toBe(Buffer.byteLength(SEED + batch.join("") + late));
    expect(journalFiles()).toEqual([]);
    expect(failures()).toBe(0);
  });

  test("a second link on the intake fences the appender at once, and removing it does not let the drain go on", async () => {
    const binding = startBound();
    const rows = distinct("k1");
    const { fence } = freezeLedgerAppends();
    appendFencedLedgerRow(rows[0]!, () => {});
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    const pending = join(fixture.home, `usage-replay-${binding.storeId}.pending`);

    linkSync(pending, `${pending}.alias`);
    expect(() => appendFencedLedgerRow(row("k2", 5), () => {})).toThrow(expect.objectContaining({ code: "ELEDGER_IDENTITY" }));
    unlinkSync(`${pending}.alias`);
    expect(heldLedgerAppends().fence).toBeDefined();
    await new Promise(resolve => setTimeout(resolve, 100));

    expectLedger(SEED);
    expect(journalFiles()).toEqual([`usage-replay-${binding.storeId}.pending`]);
    resumeLedgerAppends(heldLedgerAppends().fence!, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();
    expectLedger(SEED + rows.join(""));
    expect(journalFiles()).toEqual([]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a lookup that fails for any reason but ENOENT is not an absent name", () => {
    const directory = mkdtempSync(join(tmpdir(), "ocx-journal-name-"));
    const named = join(directory, "usage-replay-x.applying");
    try {
      expect(journalNameState(named)).toBe("absent");
      writeFileSync(named, "x");
      expect(journalNameState(named)).toBe("present");
      chmodSync(directory, 0o600);
      expect(journalNameState(named)).toBe("unverified");
    } finally {
      chmodSync(directory, 0o700);
      rmSync(directory, { recursive: true });
    }
  });

  test("rows that landed before a failed write are not counted as lost when the batch name disappears during the retry", async () => {
    const binding = startBound();
    const rows = distinct("w1", "w2", "w3");
    const { fence } = freezeLedgerAppends();
    rows.forEach(text => appendFencedLedgerRow(text, () => {}));
    // The second row's own write fails: the first landed, the second is counted once.
    let writes = 0;
    setLedgerWriteStepForTests((fd, buffer, offset, length) => {
      if (length === Buffer.byteLength(rows[0]!) && ++writes === 2) throw Object.assign(new Error("disk"), { code: "EIO" });
      return writeSync(fd, buffer, offset, length);
    });
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await until(() => heldLedgerAppends().fence !== undefined);
    setLedgerWriteStepForTests(null);
    expect(failures()).toBe(1);
    expectLedger(SEED + rows[0]!);

    // The retry reloads the batch; the name goes while its prefix is being compared.
    resumeLedgerAppends(heldLedgerAppends().fence!, openLedgerSuccessor(fixture.ledger));
    setImmediate(() => unlinkSync(join(fixture.home, `usage-replay-${binding.storeId}.applying`)));
    await until(() => heldLedgerAppends().journalLost);

    // Only the third row is behind the lost name and not counted yet; the first is on disk.
    expect(deactivateFencedLedgerAppends()).toEqual({ failedRows: 1 });
    expect(failures()).toBe(2);
  });
});
