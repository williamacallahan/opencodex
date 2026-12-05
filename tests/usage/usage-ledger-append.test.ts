import { trimTest } from "../helpers/archive-host";
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import {
  closeSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmdirSync,
  statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { openLedgerSuccessor, setLedgerWriteStepForTests } from "../../src/usage/ledger-append-io";
import { HELD_BYTE_LIMIT, HELD_ROW_LIMIT } from "../../src/usage/ledger-append-journal-file";
import {
  appendUsageEntry,
  readRecentUsageEntries,
  readUsageEntries,
  resetUsageLedgerAppendFailuresForTests,
  setUsageLedgerAppendHook,
  usageLedgerAppendFailureStats,
  usageLogPath,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let releaseHome: (() => void) | undefined;
let errorSpy: Mock<typeof console.error>;
/** Descriptors the test owns: detached ones, and any a refused or thrown resume left with the caller. */
let callerFds: number[] = [];

function row(requestId: string): PersistedUsageEntry {
  return { requestId, timestamp: 1, provider: "mock", model: "m", status: 200, durationMs: 1, usageStatus: "unreported" };
}

function idsIn(bytes: Buffer): string[] {
  return bytes.toString("utf8").split("\n").filter(line => line.startsWith("{")).map(line => (JSON.parse(line) as { requestId: string }).requestId);
}

function idsOf(path = usageLogPath()): string[] {
  return idsIn(readFileSync(path));
}

/** A handle from the sanctioned opener; the test closes it unless a resume took it over. */
function successorOf(path: string, ownedByCaller = true) {
  const handle = openLedgerSuccessor(path);
  if (ownedByCaller) callerFds.push(handle.fd);
  return handle;
}

async function until(condition: () => boolean): Promise<void> {
  for (let tick = 0; tick < 200 && !condition(); tick++) await new Promise(resolve => setImmediate(resolve));
  expect(condition()).toBe(true);
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-append-"));
  process.env.OPENCODEX_HOME = home;
  releaseHome = acquireOwnedSpendHome();
  resetUsageLedgerAppendFailuresForTests();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  setLedgerWriteStepForTests(null);
  setUsageLedgerAppendHook(null);
  deactivateFencedLedgerAppends();
  for (const fd of callerFds) {
    try { closeSync(fd); } catch { /* the test already closed it */ }
  }
  callerFds = [];
  releaseHome?.();
  releaseHome = undefined;
  errorSpy.mockRestore();
  resetUsageLedgerAppendFailuresForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
  removeTreeWithRetry(`${home}.old`);
  removeTreeWithRetry(`${home}.other`);
});

describe("an inactive fenced appender", () => {
  // Compatibility check: passes on the code before this change as well.
  test("appends exactly as before: LF rows, mode 0600, the hook after each row", () => {
    let hooks = 0;
    setUsageLedgerAppendHook(() => { hooks += 1; });
    appendUsageEntry(row("a"));
    appendUsageEntry(row("b"));
    expect(fencedLedgerAppendsActive()).toBe(false);
    expect(hooks).toBe(2);
    expect(idsOf()).toEqual(["a", "b"]);
    expect(readFileSync(usageLogPath(), "utf8").endsWith("\n")).toBe(true);
    if (process.platform !== "win32") expect(statSync(usageLogPath()).mode & 0o777).toBe(0o600);
  });
});

describe("an active fenced appender", () => {
  test("rows land in order, once, each ending in LF, and the file at every hook is the LF-terminated prefix so far", () => {
    const atHook: Buffer[] = [];
    setUsageLedgerAppendHook(() => atHook.push(readFileSync(usageLogPath())));
    activateFencedLedgerAppends();
    const ids = Array.from({ length: 5 }, (_, index) => `row-${index}`);
    for (const id of ids) {
      const before = atHook.length;
      appendUsageEntry(row(id));
      expect(atHook.length).toBe(before + 1);
    }
    const finalBytes = readFileSync(usageLogPath());
    expect(atHook).toHaveLength(ids.length);
    atHook.forEach((seen, index) => {
      expect(seen.at(-1)).toBe(0x0a);
      expect(idsIn(seen)).toEqual(ids.slice(0, index + 1));
      expect(seen).toEqual(finalBytes.subarray(0, seen.length));
    });
    expect(atHook.at(-1)).toEqual(finalBytes);
    expect(usageLedgerAppendFailureStats().count).toBe(0);
    if (process.platform !== "win32") expect(statSync(usageLogPath()).mode & 0o777).toBe(0o600);
  });

  test("a hook that throws neither rewrites the row nor counts a failure", () => {
    setUsageLedgerAppendHook(() => { throw new Error("hook"); });
    activateFencedLedgerAppends();
    appendUsageEntry(row("once"));
    expect(idsOf()).toEqual(["once"]);
    expect(usageLedgerAppendFailureStats().count).toBe(0);
  });

  test("a complete JSON object without its LF gets the quarantine marker and is never a row", () => {
    const whole = `${JSON.stringify(row("kept"))}\n`;
    const unfinished = JSON.stringify(row("no-lf"));
    writeFileSync(usageLogPath(), whole + unfinished, { mode: 0o600 });
    activateFencedLedgerAppends();
    appendUsageEntry(row("after"));
    expect(readFileSync(usageLogPath()).toString("latin1")).toBe(`${whole}${unfinished}\u0000\n${JSON.stringify(row("after"))}\n`);
    expect(readUsageEntries().map(entry => entry.requestId)).toEqual(["kept", "after"]);
    expect(readRecentUsageEntries(10).map(entry => entry.requestId)).toEqual(["kept", "after"]);
  });

  test("a file ending in NUL needs only the LF", () => {
    const whole = `${JSON.stringify(row("kept"))}\n`;
    writeFileSync(usageLogPath(), `${whole}{"cut\u0000`, { mode: 0o600 });
    activateFencedLedgerAppends();
    appendUsageEntry(row("after"));
    expect(readFileSync(usageLogPath(), "latin1")).toBe(`${whole}{"cut\u0000\n${JSON.stringify(row("after"))}\n`);
  });

  test("a short write then an error counts one failure, never resends the row, and fences its fragment", () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("first"));
    let calls = 0;
    setLedgerWriteStepForTests((fd, buffer, offset, length) => {
      calls += 1;
      if (calls > 1) throw Object.assign(new Error("full"), { code: "EFBIG" });
      return writeSync(fd, buffer, offset, Math.min(length, 20));
    });
    expect(() => appendUsageEntry(row("torn-row"))).toThrow(expect.objectContaining({ code: "EFBIG" }));
    setLedgerWriteStepForTests(null);
    expect(usageLedgerAppendFailureStats()).toMatchObject({ count: 1, lastCode: "EFBIG" });
    appendUsageEntry(row("next"));
    const text = readFileSync(usageLogPath(), "latin1");
    expect(text).not.toContain('"torn-row"');
    expect(text.split("\u0000\n")).toHaveLength(2);
    expect(usageLedgerAppendFailureStats().count).toBe(1);
    expect(readUsageEntries().map(entry => entry.requestId)).toEqual(["first", "next"]);
    expect(readRecentUsageEntries(10).map(entry => entry.requestId)).toEqual(["first", "next"]);
  });

  test("a fragment left by a failed write is fenced when the appender closes, before a plain append", () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("first"));
    setLedgerWriteStepForTests((fd, buffer, offset, length) => {
      writeSync(fd, buffer, offset, Math.min(length, 20));
      throw Object.assign(new Error("full"), { code: "EFBIG" });
    });
    expect(() => appendUsageEntry(row("torn-row"))).toThrow();
    setLedgerWriteStepForTests(null);
    expect(deactivateFencedLedgerAppends()).toEqual({ failedRows: 0 });
    appendUsageEntry(row("plain"));
    expect(readFileSync(usageLogPath(), "latin1")).toContain("\u0000\n");
    expect(readUsageEntries().map(entry => entry.requestId)).toEqual(["first", "plain"]);
    expect(readRecentUsageEntries(10).map(entry => entry.requestId)).toEqual(["first", "plain"]);
    expect(usageLedgerAppendFailureStats().count).toBe(1);
  });

  trimTest("rows that finish during a cutover land in the successor once, in order, after what it held", async () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("old-1"));
    const oldBytes = readFileSync(usageLogPath());
    const { fence, detachedFd } = freezeLedgerAppends();
    callerFds.push(detachedFd!);
    appendUsageEntry(row("held-1"));
    appendUsageEntry(row("held-2"));
    expect(heldLedgerAppends().rows).toBe(2);
    expect(readFileSync(usageLogPath())).toEqual(oldBytes);

    const next = join(home, "usage.next");
    writeFileSync(next, `${JSON.stringify(row("kept-tail"))}\n`, { mode: 0o600 });
    const installed = successorOf(next, false);
    renameSync(next, usageLogPath());
    const atHook: Buffer[] = [];
    setUsageLedgerAppendHook(() => atHook.push(readFileSync(usageLogPath())));
    resumeLedgerAppends(fence, installed);
    appendUsageEntry(row("after-resume"));
    await heldLedgerAppendsDrained();
    const expected = ["kept-tail", "held-1", "held-2", "after-resume"];
    expect(idsOf()).toEqual(expected);
    expect(atHook.map(seen => idsIn(seen))).toEqual([expected.slice(0, 2), expected.slice(0, 3), expected]);
    const old = Buffer.alloc(oldBytes.length + 64);
    expect(readSync(detachedFd!, old, 0, old.length, 0)).toBe(oldBytes.length);
    expect(old.subarray(0, oldBytes.length)).toEqual(oldBytes);
    expect(usageLedgerAppendFailureStats().count).toBe(0);
  });

  test("a wrong descriptor refuses the resume: no byte, no failure, rows stay held, a new fence resumes them", async () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("old-1"));
    const { fence, detachedFd } = freezeLedgerAppends();
    callerFds.push(detachedFd!);
    for (const id of ["h1", "h2", "h3"]) appendUsageEntry(row(id));
    const literalBytes = readFileSync(usageLogPath());
    const stranger = join(home, "stranger.jsonl");
    writeFileSync(stranger, "", { mode: 0o600 });
    const wrong = successorOf(stranger, false);
    resumeLedgerAppends(fence, wrong);
    await until(() => heldLedgerAppends().refusedResumes === 1);
    const held = heldLedgerAppends();
    expect(held.rows).toBe(3);
    expect(held.fence).toBeDefined();
    expect(usageLedgerAppendFailureStats().count).toBe(0);
    expect(readFileSync(usageLogPath())).toEqual(literalBytes);
    expect(readFileSync(stranger).length).toBe(0);
    expect(() => fstatSync(wrong.fd)).toThrow();
    const late = successorOf(usageLogPath());
    expect(() => resumeLedgerAppends(fence, late)).toThrow();

    appendUsageEntry(row("meanwhile"));
    expect(heldLedgerAppends().rows).toBe(4);
    resumeLedgerAppends(held.fence!, successorOf(usageLogPath(), false));
    appendUsageEntry(row("afterwards"));
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["old-1", "h1", "h2", "h3", "meanwhile", "afterwards"]);
    expect(heldLedgerAppends().fence).toBeUndefined();
    expect(usageLedgerAppendFailureStats().count).toBe(0);
  });

  test("a wrong descriptor resumed with an empty FIFO holds the next row instead of losing it", () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("old-1"));
    const { fence, detachedFd } = freezeLedgerAppends();
    callerFds.push(detachedFd!);
    const stranger = join(home, "stranger.jsonl");
    writeFileSync(stranger, "", { mode: 0o600 });
    resumeLedgerAppends(fence, successorOf(stranger, false));
    appendUsageEntry(row("next"));
    expect(heldLedgerAppends()).toMatchObject({ rows: 1, refusedResumes: 1 });
    expect(usageLedgerAppendFailureStats().count).toBe(0);
    expect(idsOf()).toEqual(["old-1"]);
  });

  trimTest("a leased directory that is missing at the first check after a resume refuses it and fails no row", async () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("old-1"));
    const { fence, detachedFd } = freezeLedgerAppends();
    callerFds.push(detachedFd!);
    appendUsageEntry(row("h1"));
    appendUsageEntry(row("h2"));
    const installed = successorOf(usageLogPath(), false);
    renameSync(home, `${home}.old`);
    resumeLedgerAppends(fence, installed);
    await until(() => heldLedgerAppends().refusedResumes === 1);
    expect(heldLedgerAppends().rows).toBe(2);
    expect(usageLedgerAppendFailureStats().count).toBe(0);
    renameSync(`${home}.old`, home);
    resumeLedgerAppends(heldLedgerAppends().fence!, successorOf(usageLogPath(), false));
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["old-1", "h1", "h2"]);
  });

  test("a row resolved under another config home is refused and counted, never queued or written to the old home", async () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("here"));
    const other = `${home}.other`;
    mkdirSync(other, { mode: 0o700 });
    const before = readFileSync(usageLogPath());
    const underOther = (action: () => void): void => {
      process.env.OPENCODEX_HOME = other;
      try { action(); } finally { process.env.OPENCODEX_HOME = home; }
    };
    underOther(() => expect(() => appendUsageEntry(row("elsewhere"))).toThrow());
    expect(usageLedgerAppendFailureStats().count).toBe(1);
    expect(readFileSync(join(home, "usage.jsonl"))).toEqual(before);

    const { fence, detachedFd } = freezeLedgerAppends();
    callerFds.push(detachedFd!);
    underOther(() => expect(() => appendUsageEntry(row("frozen-elsewhere"))).toThrow());
    expect(usageLedgerAppendFailureStats().count).toBe(2);
    expect(heldLedgerAppends().rows).toBe(0);
    resumeLedgerAppends(fence, successorOf(usageLogPath(), false));
    appendUsageEntry(row("back"));
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["here", "back"]);
    expect(existsSync(join(other, "usage.jsonl"))).toBe(false);
  });

  test("a row accepted into the FIFO that fails later is counted and does not throw", async () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    activateFencedLedgerAppends();
    const { fence } = freezeLedgerAppends();
    appendUsageEntry(row("held"));
    setLedgerWriteStepForTests(() => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
    resumeLedgerAppends(fence, successorOf(usageLogPath(), false));
    await heldLedgerAppendsDrained();
    expect(usageLedgerAppendFailureStats()).toMatchObject({ count: 1, lastCode: "ENOSPC" });
    expect(statSync(usageLogPath()).size).toBe(0);
  });

  test("a throwing logger cannot strand held rows: both are accounted and the drain finishes", async () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    activateFencedLedgerAppends();
    const { fence } = freezeLedgerAppends();
    appendUsageEntry(row("h1"));
    appendUsageEntry(row("h2"));
    errorSpy.mockImplementation(() => { throw new Error("logger"); });
    setLedgerWriteStepForTests(() => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
    resumeLedgerAppends(fence, successorOf(usageLogPath(), false));
    await heldLedgerAppendsDrained();
    expect(usageLedgerAppendFailureStats().count).toBe(2);
    expect(heldLedgerAppends().rows).toBe(0);
  });

  test("only a handle the sanctioned opener issued can be installed, and only once", async () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    activateFencedLedgerAppends();
    const { fence } = freezeLedgerAppends();
    appendUsageEntry(row("held"));
    // Opened without O_APPEND, the descriptor would overwrite the successor's first bytes.
    const plainFd = openSync(usageLogPath(), "r+");
    callerFds.push(plainFd);
    const { dev, ino } = fstatSync(plainFd, { bigint: true });
    const lookAlike = { fd: plainFd, dev, ino } as Parameters<typeof resumeLedgerAppends>[1];
    expect(() => resumeLedgerAppends(fence, lookAlike)).toThrow();
    expect(heldLedgerAppends()).toMatchObject({ rows: 1, fence, refusedResumes: 0 });
    expect(statSync(usageLogPath()).size).toBe(0);
    const issued = successorOf(usageLogPath(), false);
    resumeLedgerAppends(fence, issued);
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["held"]);
    const spent = freezeLedgerAppends();
    callerFds.push(spent.detachedFd!);
    expect(() => resumeLedgerAppends(spent.fence, issued)).toThrow();
    expect(heldLedgerAppends().fence).toEqual(spent.fence);
  });

  test("the sanctioned opener refuses a missing file, a hard-linked file and a directory", () => {
    const missing = join(home, "missing.jsonl");
    expect(() => openLedgerSuccessor(missing)).toThrow();
    expect(existsSync(missing)).toBe(false);
    const original = join(home, "linked.jsonl");
    writeFileSync(original, "", { mode: 0o600 });
    linkSync(original, join(home, "linked-twin.jsonl"));
    expect(() => openLedgerSuccessor(original)).toThrow(expect.objectContaining({ code: "ELEDGER_IDENTITY" }));
    expect(() => openLedgerSuccessor(home)).toThrow();
  });

  test("a stale or foreign fence is refused and changes nothing", async () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    activateFencedLedgerAppends();
    const { fence, detachedFd } = freezeLedgerAppends();
    expect(detachedFd).toBeUndefined();
    appendUsageEntry(row("held"));
    const installed = successorOf(usageLogPath());
    expect(() => resumeLedgerAppends({ ...fence, epoch: fence.epoch + 1 }, installed)).toThrow();
    expect(() => resumeLedgerAppends({ ...fence, ownerGeneration: fence.ownerGeneration + 1 }, installed)).toThrow();
    expect(heldLedgerAppends().rows).toBe(1);
    expect(statSync(usageLogPath()).size).toBe(0);
    expect(() => freezeLedgerAppends()).toThrow();
    callerFds.pop();
    resumeLedgerAppends(fence, installed);
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["held"]);
    const again = successorOf(usageLogPath());
    expect(() => resumeLedgerAppends(fence, again)).toThrow();
  });

  test("a fence from an earlier activation is refused after deactivate, reactivate and a new freeze", () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    activateFencedLedgerAppends();
    const first = freezeLedgerAppends().fence;
    deactivateFencedLedgerAppends();
    activateFencedLedgerAppends();
    const second = freezeLedgerAppends().fence;
    appendUsageEntry(row("held"));
    const stale = successorOf(usageLogPath());
    expect(() => resumeLedgerAppends(first, stale)).toThrow();
    expect(heldLedgerAppends().rows).toBe(1);
    expect(heldLedgerAppends().fence).toEqual(second);
  });

  test("a hook that freezes during a drain stops the slice; the rest stay held and land after the next resume", async () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    activateFencedLedgerAppends();
    const { fence } = freezeLedgerAppends();
    for (const id of ["h1", "h2", "h3"]) appendUsageEntry(row(id));
    let froze = false;
    setUsageLedgerAppendHook(() => {
      if (froze) return;
      froze = true;
      callerFds.push(freezeLedgerAppends().detachedFd!);
    });
    resumeLedgerAppends(fence, successorOf(usageLogPath(), false));
    await until(() => heldLedgerAppends().fence !== undefined);
    expect(idsOf()).toEqual(["h1"]);
    expect(heldLedgerAppends().rows).toBe(2);
    await new Promise(resolve => setImmediate(resolve));
    expect(idsOf()).toEqual(["h1"]);
    resumeLedgerAppends(heldLedgerAppends().fence!, successorOf(usageLogPath(), false));
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["h1", "h2", "h3"]);
  });

  test("overflow while frozen refuses the newest row; the first HELD_ROW_LIMIT land in order after resume", async () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    activateFencedLedgerAppends();
    const { fence } = freezeLedgerAppends();
    const expected = Array.from({ length: HELD_ROW_LIMIT }, (_, index) => `r${index}`);
    for (const id of expected) appendUsageEntry(row(id));
    expect(() => appendUsageEntry(row("over"))).toThrow(expect.objectContaining({ code: "ENOBUFS" }));
    expect(usageLedgerAppendFailureStats()).toMatchObject({ count: 1, lastCode: "ENOBUFS" });
    expect(heldLedgerAppends().rows).toBe(HELD_ROW_LIMIT);
    resumeLedgerAppends(fence, successorOf(usageLogPath(), false));
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(expected);
  });

  test("a row over the byte bound is refused whether the FIFO is empty or the resume was just refused", async () => {
    activateFencedLedgerAppends();
    const { fence, detachedFd } = freezeLedgerAppends();
    expect(detachedFd).toBeUndefined();
    const huge = `${"x".repeat(HELD_BYTE_LIMIT + 1)}\n`;
    expect(() => appendFencedLedgerRow(huge, () => {})).toThrow(expect.objectContaining({ code: "ENOBUFS" }));
    const stranger = join(home, "stranger.jsonl");
    writeFileSync(stranger, "", { mode: 0o600 });
    resumeLedgerAppends(fence, successorOf(stranger, false));
    expect(() => appendFencedLedgerRow(huge, () => {})).toThrow(expect.objectContaining({ code: "ENOBUFS" }));
    expect(usageLedgerAppendFailureStats()).toMatchObject({ count: 2, lastCode: "ENOBUFS" });
    expect(heldLedgerAppends().rows).toBe(0);
  });

  test("a drain slice stays within 256 KiB unless its first row alone is larger, which then travels alone", async () => {
    writeFileSync(usageLogPath(), "", { mode: 0o600 });
    for (const [size, perSlice] of [[100 * 1024, 2], [300 * 1024, 1]] as const) {
      activateFencedLedgerAppends();
      const { fence } = freezeLedgerAppends();
      let landed = 0;
      for (let index = 0; index < 4; index++) appendFencedLedgerRow(`${"x".repeat(size - 1)}\n`, () => { landed += 1; });
      resumeLedgerAppends(fence, successorOf(usageLogPath(), false));
      await new Promise(resolve => setImmediate(resolve));
      expect(landed).toBe(perSlice);
      await heldLedgerAppendsDrained();
      expect(landed).toBe(4);
      deactivateFencedLedgerAppends();
    }
  });

  trimTest("a home directory replaced after activation fails the next row and stays empty", () => {
    activateFencedLedgerAppends();
    appendUsageEntry(row("before"));
    renameSync(home, `${home}.old`);
    mkdirSync(home, { mode: 0o700 });
    expect(() => appendUsageEntry(row("after"))).toThrow();
    expect(usageLedgerAppendFailureStats().count).toBe(1);
    expect(existsSync(join(home, "usage.jsonl"))).toBe(false);
    expect(idsOf(join(`${home}.old`, "usage.jsonl"))).toEqual(["before"]);
  });

  trimTest("a first open that really fails does not spend the right to create the file", () => {
    activateFencedLedgerAppends();
    mkdirSync(usageLogPath());
    expect(() => appendUsageEntry(row("first"))).toThrow();
    expect(usageLedgerAppendFailureStats().count).toBe(1);
    rmdirSync(usageLogPath());
    appendUsageEntry(row("second"));
    expect(idsOf()).toEqual(["second"]);
    expect(usageLedgerAppendFailureStats().count).toBe(1);
  });

  test("once a resumed successor has been used, a vanished ledger is not recreated", async () => {
    activateFencedLedgerAppends();
    const { fence } = freezeLedgerAppends();
    const next = join(home, "usage.next");
    writeFileSync(next, "", { mode: 0o600 });
    const installed = successorOf(next, false);
    renameSync(next, usageLogPath());
    resumeLedgerAppends(fence, installed);
    appendUsageEntry(row("landed"));
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["landed"]);
    unlinkSync(usageLogPath());
    expect(() => appendUsageEntry(row("lost-1"))).toThrow();
    expect(() => appendUsageEntry(row("lost-2"))).toThrow();
    expect(usageLedgerAppendFailureStats().count).toBe(2);
    expect(existsSync(usageLogPath())).toBe(false);
  });

  test("a released lease fails held rows and sends later appends down the plain path", async () => {
    activateFencedLedgerAppends();
    freezeLedgerAppends();
    appendUsageEntry(row("held-1"));
    appendUsageEntry(row("held-2"));
    releaseHome?.();
    releaseHome = undefined;
    await heldLedgerAppendsDrained();
    expect(usageLedgerAppendFailureStats()).toMatchObject({ count: 2, lastCode: "ESHUTDOWN" });
    expect(fencedLedgerAppendsActive()).toBe(false);
    appendUsageEntry(row("plain"));
    expect(idsOf()).toEqual(["plain"]);
  });

  test("deactivating while frozen returns the number of held rows", () => {
    activateFencedLedgerAppends();
    freezeLedgerAppends();
    for (const id of ["a", "b", "c"]) appendUsageEntry(row(id));
    expect(deactivateFencedLedgerAppends()).toEqual({ failedRows: 3 });
    expect(usageLedgerAppendFailureStats().count).toBe(3);
    expect(deactivateFencedLedgerAppends()).toEqual({ failedRows: 0 });
  });

  test("activation without the spend lease is refused", () => {
    releaseHome?.();
    releaseHome = undefined;
    expect(() => activateFencedLedgerAppends()).toThrow();
    expect(fencedLedgerAppendsActive()).toBe(false);
  });
});
