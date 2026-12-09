import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { BoundArchiveBinding } from "../../src/usage/archive-catalog";
import {
  activateFencedLedgerAppends,
  appendFencedLedgerRow,
  deactivateFencedLedgerAppends,
  fencedLedgerAppendsActive,
  freezeLedgerAppends,
  heldLedgerAppends,
  heldLedgerAppendsDrained,
  resumeLedgerAppends,
} from "../../src/usage/ledger-append";
import { resetUsageLedgerAppendFailuresForTests, usageLedgerAppendFailureStats } from "../../src/usage/ledger-append-accounting";
import { openLedgerSuccessor } from "../../src/usage/ledger-append-io";
import { HELD_ROW_LIMIT } from "../../src/usage/ledger-append-journal-file";
import { replayHeldLedgerAppends } from "../../src/usage/ledger-append-replay";
import { runLedgerTrim, settleLedgerTrim } from "../../src/usage/ledger-retention";
import type { RetentionReply, RetentionRequest } from "../../src/usage/ledger-retention-protocol";
import type { LedgerResolutionOutcome } from "../../src/usage/ledger-retention-run";
import { PRELUDE, runJournalChild } from "../helpers/journal-child";
import { MAX_BYTES, TrimHome, idsIn, row, rowsFrom, testWorker, trimDescribe } from "../helpers/trim-home";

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

const SEED = row("s1", 5) + row("s2", 5);
const NOTHING_PENDING = { kind: "nothing-pending", epoch: 0, live: null, trimmedPrefixBytes: 0 } as const;
const journalFiles = (): string[] => readdirSync(fixture.home).filter(name => name.startsWith("usage-replay")).sort();
const ledgerText = (): string => readFileSync(fixture.ledger, "utf8");
const failures = (): number => usageLedgerAppendFailureStats().count;

async function until(condition: () => boolean): Promise<void> {
  // The drain reads its journal with awaited file reads, so the wait is in time, not in event-loop turns.
  for (let waited = 0; waited < 5_000 && !condition(); waited += 2) await new Promise(resolve => setTimeout(resolve, 2));
  expect(condition()).toBe(true);
}

function startBound(): BoundArchiveBinding {
  writeFileSync(fixture.ledger, SEED);
  const binding = fixture.bound();
  replayHeldLedgerAppends(binding, NOTHING_PENDING);
  activateFencedLedgerAppends(binding);
  return binding;
}

const pendingName = (binding: BoundArchiveBinding): string => join(fixture.home, `usage-replay-${binding.storeId}.pending`);

trimDescribe("a replay grants an activation only for a resolution that proved the ledger", () => {
  const refused: LedgerResolutionOutcome[] = [
    { kind: "refused", refusal: "catalog-busy" },
    { kind: "cutover-uncertain", detail: "the ledger path does not name the file this operation expects" },
    { kind: "appender-frozen", resolved: { kind: "nothing-pending", epoch: 1, live: null, trimmedPrefixBytes: 0 } },
  ];

  test.each(refused)("$kind grants nothing, even with an empty journal, and touches no journal file", outcome => {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    const empty = pendingName(binding);
    writeFileSync(empty, `OCX-HOLD-1 ${binding.storeId}\n`, { mode: 0o600 });

    expect(() => replayHeldLedgerAppends(binding, outcome)).toThrow(expect.objectContaining({ code: "EJOURNAL_UNPROVEN" }));
    expect(() => activateFencedLedgerAppends(binding)).toThrow(expect.objectContaining({ code: "EJOURNAL_NOT_REPLAYED" }));
    expect(existsSync(empty)).toBe(true);
    expect(fencedLedgerAppendsActive()).toBe(false);
  });

  test("a refusal after a successful replay withdraws the earlier grant", () => {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    replayHeldLedgerAppends(binding, NOTHING_PENDING);

    expect(() => replayHeldLedgerAppends(binding, { kind: "cutover-uncertain", detail: "the ledger path was replaced" })).toThrow(expect.objectContaining({ code: "EJOURNAL_UNPROVEN" }));
    expect(() => activateFencedLedgerAppends(binding)).toThrow(expect.objectContaining({ code: "EJOURNAL_NOT_REPLAYED" }));
    expect(fencedLedgerAppendsActive()).toBe(false);
  });

  test("an unproven live file with rows to apply throws and keeps the journal", () => {
    writeFileSync(fixture.ledger, SEED);
    const binding = fixture.bound();
    const intake = pendingName(binding);
    writeFileSync(intake, `OCX-HOLD-1 ${binding.storeId}\nR ${row("kept", 5)}`, { mode: 0o600 });

    expect(() => replayHeldLedgerAppends(binding, NOTHING_PENDING)).toThrow(expect.objectContaining({ code: "EJOURNAL_UNPROVEN" }));
    expect(readFileSync(intake, "utf8")).toContain("kept");
    expect(ledgerText()).toBe(SEED);
  });
});

trimDescribe("a replay cannot run beside an appender of the same process", () => {
  test("it is refused, both names stay, and the held row still lands when the appender resumes", async () => {
    const binding = startBound();
    const { fence } = freezeLedgerAppends();
    const [first, second] = [row("first", 5), row("second", 5)];
    appendFencedLedgerRow(first, () => {});

    expect(() => replayHeldLedgerAppends(binding, NOTHING_PENDING)).toThrow(expect.objectContaining({ code: "EJOURNAL_ACTIVE" }));
    expect(journalFiles()).toEqual([`usage-replay-${binding.storeId}.pending`]);
    appendFencedLedgerRow(second, () => {});

    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();
    expect(ledgerText()).toBe(SEED + first + second);
    expect(journalFiles()).toEqual([]);
  });
});

trimDescribe("the journal names are checked at every use", () => {
  test("an intake removed between two arrivals refuses the second row, counted once and never queued; the first row never lands, the loss is flagged, and shutdown counts it", async () => {
    const binding = startBound();
    const { fence } = freezeLedgerAppends();
    appendFencedLedgerRow(row("one", 5), () => {});
    expect(heldLedgerAppends().journalLost).toBe(false);
    unlinkSync(pendingName(binding));

    expect(() => appendFencedLedgerRow(row("two", 5), () => {})).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(failures()).toBe(1);
    expect(heldLedgerAppends()).toMatchObject({ rows: 1, journalLost: true });

    // The first row's only copy was the removed file: it cannot land, the resume fails again, and nothing recreates the file.
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await until(() => heldLedgerAppends().fence !== undefined);
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes("could not be applied"))).toBe(true);
    expect(ledgerText()).toBe(SEED);
    expect(failures()).toBe(1);
    expect(existsSync(pendingName(binding))).toBe(false);

    expect(() => appendFencedLedgerRow(row("three", 5), () => {})).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(failures()).toBe(2);
    expect(deactivateFencedLedgerAppends()).toEqual({ failedRows: 1 });
    expect(failures()).toBe(3);
  });

  test("a second link added to the intake after it was opened refuses the next row", () => {
    const binding = startBound();
    freezeLedgerAppends();
    appendFencedLedgerRow(row("one", 5), () => {});
    linkSync(pendingName(binding), join(fixture.home, "alias.tmp"));

    expect(() => appendFencedLedgerRow(row("two", 5), () => {})).toThrow(expect.objectContaining({ code: "ELEDGER_IDENTITY" }));
    expect(failures()).toBe(1);
    expect(heldLedgerAppends().rows).toBe(1);
  });
});

trimDescribe("a batch that cannot be removed", () => {
  /**
   * Row A lands, and from its hook two more rows are queued and the batch gains a second link: the name still
   * refers to the same inode, so nothing is proved lost, but the batch cannot be removed until the link is gone.
   */
  async function failAfterFirstRow(binding: BoundArchiveBinding, order: string[]) {
    const applying = join(fixture.home, `usage-replay-${binding.storeId}.applying`);
    const [a, b, c] = [row("A", 5), row("B", 5), row("C", 5)];
    const hookFor = (name: string, text: string) => () => order.push(`${name}:${ledgerText().endsWith(text)}`);
    const { fence } = freezeLedgerAppends();
    appendFencedLedgerRow(a, () => {
      hookFor("A", a)();
      appendFencedLedgerRow(b, hookFor("B", b));
      appendFencedLedgerRow(c, hookFor("C", c));
      linkSync(applying, `${applying}.alias`);
    });
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await until(() => heldLedgerAppends().fence !== undefined);
    return { applying, rows: [a, b, c] as const };
  }

  test("nothing is counted and no hook is dropped, and each hook fires once, after its own row, once the batch can be removed", async () => {
    const binding = startBound();
    const order: string[] = [];
    const { applying, rows } = await failAfterFirstRow(binding, order);

    expect(order).toEqual(["A:true"]);
    expect(failures()).toBe(0);
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes("could not be applied"))).toBe(true);

    unlinkSync(`${applying}.alias`);
    resumeLedgerAppends(heldLedgerAppends().fence!, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();

    expect(order).toEqual(["A:true", "B:true", "C:true"]);
    expect(ledgerText()).toBe(SEED + rows.join(""));
    expect(failures()).toBe(0);
    expect(journalFiles()).toEqual([]);
  });

  test("a sealed batch moved away and replaced by a valid unanchored copy is refused on every retry, and its row lands once", async () => {
    const binding = startBound();
    const applying = join(fixture.home, `usage-replay-${binding.storeId}.applying`);
    const a = row("A", 5);
    const { fence } = freezeLedgerAppends();
    appendFencedLedgerRow(a, () => {
      renameSync(applying, `${applying}.moved`);
      writeFileSync(applying, `OCX-HOLD-1 ${binding.storeId}\nR ${a}`, { mode: 0o600 });
    });
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await until(() => heldLedgerAppends().fence !== undefined);
    const copy = readFileSync(applying);

    for (let retry = 0; retry < 2; retry++) {
      resumeLedgerAppends(heldLedgerAppends().fence!, openLedgerSuccessor(fixture.ledger));
      await until(() => heldLedgerAppends().fence !== undefined);
    }

    expect(ledgerText()).toBe(SEED + a);
    expect(readFileSync(applying).equals(copy)).toBe(true);
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes("could not be applied"))).toBe(true);
    expect(heldLedgerAppends().journalLost).toBe(true);
    expect(failures()).toBe(0);
  });

  test("rows still on disk stay reported and keep counting toward the limit", async () => {
    const binding = startBound();
    const { rows } = await failAfterFirstRow(binding, []);

    expect(heldLedgerAppends()).toMatchObject({ rows: 3, bytes: rows.reduce((total, text) => total + Buffer.byteLength(text), 0) });
    for (let index = 0; index < HELD_ROW_LIMIT - 3; index++) appendFencedLedgerRow(row(`fill${index}`, 5), () => {});
    expect(() => appendFencedLedgerRow(row("over", 5), () => {})).toThrow(expect.objectContaining({ code: "ENOBUFS" }));
    expect(heldLedgerAppends().rows).toBe(HELD_ROW_LIMIT);
    expect(failures()).toBe(1);
  });
});

trimDescribe("a second trim while the journal still drains", () => {
  test("is deferred before any worker starts", async () => {
    startBound();
    const { fence } = freezeLedgerAppends();
    let attempt: ReturnType<typeof runLedgerTrim> | undefined;
    const spawn = (): Worker => { throw new Error("no worker may start"); };
    // The trim entry point loads its coordinator lazily: load it now, so the attempt reaches its precondition in
    // the microtasks after the first drain slice, while later slices of the journal are still pending.
    await import("../../src/usage/ledger-retention-run");
    appendFencedLedgerRow(row("one", 5), () => {
      attempt = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn });
    });
    for (let index = 0; index < 40; index++) appendFencedLedgerRow(row(`later${index}`, 5), () => {});

    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();

    expect(await attempt).toEqual({ kind: "deferred", reason: "appender-frozen" });
  });
});

trimDescribe("a cutover that cannot freeze", () => {
  test("whose abandon command gets no reply is unresolved, not an ordinary deferral", async () => {
    writeFileSync(fixture.ledger, rowsFrom(0, 1300));
    fixture.bound();
    activateFencedLedgerAppends();
    const spawn = (): Worker => {
      const worker = testWorker();
      // The prepared trim freezes the appender itself, so the coordinator's own freeze fails; its abandon command is dropped.
      worker.addEventListener("message", (event: MessageEvent<RetentionReply>) => { if (event.data.type === "prepared") freezeLedgerAppends(); });
      const post = worker.postMessage.bind(worker);
      worker.postMessage = ((command: RetentionRequest) => { if (command.type !== "abandon") post(command); }) as Worker["postMessage"];
      return worker;
    };

    const outcome = await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn, finalizeMs: 100 });
    await settleLedgerTrim();

    expect(outcome.kind).toBe("trim-unresolved");
  });
});

const CUTOVER_CHILD = `${PRELUDE}
const retention = await import(repo + "/src/usage/ledger-retention.ts");
replay.replayHeldLedgerAppends(bound, proved());
appender.activateFencedLedgerAppends(bound);
killAfterShortFirstRowWrite();
let settled = false;
const trim = retention.runLedgerTrim({ home: c.home, maxBytes: c.maxBytes }, { spawn: () => new Worker(repo + "/tests/helpers/trim-test-worker.ts") });
trim.finally(() => { settled = true; });
// The row arrives while the appender is frozen for the real cutover.
while (!appender.heldLedgerAppends().fence && !settled) await new Promise(resolve => setImmediate(resolve));
if (!appender.heldLedgerAppends().fence) process.exit(5);
appender.appendFencedLedgerRow(c.rows[0], () => {});
if ((await trim).kind !== "published") process.exit(6);
await appender.heldLedgerAppendsDrained();
process.exit(4);
`;

/** The live proof comes from the real resolution through the real worker, not from the path. */
const RESOLVE_AND_REPLAY_CHILD = `${PRELUDE}
const retention = await import(repo + "/src/usage/ledger-retention.ts");
if (c.killAt) killAtCheckpoint(c.killAt);
const outcome = await retention.runLedgerTrimResolution({ home: c.home }, { spawn: () => new Worker(repo + "/tests/helpers/trim-test-worker.ts") });
if (outcome.kind !== "nothing-pending" && outcome.kind !== "finished") {
  process.stderr.write("resolution " + JSON.stringify(outcome));
  process.exit(6);
}
replay.replayHeldLedgerAppends(bound, outcome);
process.exit(0);
`;

trimDescribe("a real trim, a kill in the journal apply, and the real resolution before each replay", () => {
  test("the archived prefix plus the live ledger hold every row once, with a held row identical to the last surviving one", () => {
    writeFileSync(fixture.ledger, rowsFrom(0, 1300));
    const binding = fixture.bound();
    const held = row("r1299");
    const lastRows = (): number => idsIn(readFileSync(fixture.ledger)).filter(id => id === "r1299").length;
    const sealed = `usage-replay-${binding.storeId}.applying`;

    expect(runJournalChild(fixture, CUTOVER_CHILD, { rows: [held] }).signalCode).toBe("SIGKILL");
    expect(journalFiles()).toEqual([sealed]);
    expect(lastRows()).toBe(1);
    // A real short write cut the held row in the middle, and the sealed batch had already named the EOF from before it.
    const cut = readFileSync(fixture.ledger);
    expect(cut.subarray(cut.length - 10).toString("utf8")).toBe(held.slice(0, 10));
    const stat = statSync(fixture.ledger, { bigint: true });
    expect(readFileSync(join(fixture.home, sealed), "utf8").endsWith(`T ${stat.ino} ${stat.birthtimeNs} ${cut.length - 10}\n`)).toBe(true);

    // Killed again after the row was written and before the batch was removed.
    expect(runJournalChild(fixture, RESOLVE_AND_REPLAY_CHILD, { killAt: "row-written" }).signalCode).toBe("SIGKILL");
    expect(journalFiles()).toEqual([sealed]);
    expect(lastRows()).toBe(2);

    const final = runJournalChild(fixture, RESOLVE_AND_REPLAY_CHILD, {});
    expect(final.exitCode).toBe(0);

    const [segment] = fixture.durable(binding, catalog => catalog.publishedSegments());
    const prefix = gunzipSync(readFileSync(join(fixture.storeDir, `segment-${segment!.segmentId}.jsonl.gz`)));
    const expected = [...Array.from({ length: 1300 }, (_, index) => `r${index}`), "r1299"];
    expect([...idsIn(prefix), ...idsIn(readFileSync(fixture.ledger))]).toEqual(expected);
    expect(journalFiles()).toEqual([]);
  });
});

trimDescribe("the first startup anchors a batch before any of its bytes, so a short write and a kill replay one occurrence", () => {
  const STARTUP_CHILD = `${PRELUDE}
const retention = await import(repo + "/src/usage/ledger-retention.ts");
const outcome = await retention.runLedgerStartup({ home: c.home, allowBind: false }, { spawn: () => new Worker(repo + "/tests/helpers/journal-startup-worker.ts", { env: { ...process.env } }) });
if (outcome.kind !== "bound") { console.error(JSON.stringify(outcome)); process.exit(2); }
process.exit(0);
`;
  const same = row("same", 5);

  test("a prefix of the row written by the real descriptor survives the kill, and each later start leaves the same bytes", () => {
    // The ledger already ends with an occurrence identical to the batch's only row: a suffix comparison would call it applied.
    const base = row("base", 5) + same;
    writeFileSync(fixture.ledger, base);
    const { storeId } = fixture.bound();
    writeFileSync(join(fixture.home, `usage-replay-${storeId}.applying`), `OCX-HOLD-1 ${storeId}\nR ${same}`, { mode: 0o600 });

    const killed = runJournalChild(fixture, STARTUP_CHILD, { shortWriteBytes: 10 });
    expect(killed.signalCode).toBe("SIGKILL");
    expect(ledgerText()).toBe(base + same.slice(0, 10));

    for (let start = 0; start < 2; start++) {
      const child = runJournalChild(fixture, STARTUP_CHILD, {});
      expect(child.exitCode).toBe(0);
      expect(ledgerText()).toBe(base + same);
      expect(journalFiles()).toEqual([]);
    }
  });
});
