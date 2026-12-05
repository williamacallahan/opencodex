import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as statusModule from "../../src/server/request-log-terminal-status";
import { statSync, writeFileSync } from "node:fs";
import { activateFencedLedgerAppends, deactivateFencedLedgerAppends, freezeLedgerAppends, heldLedgerAppendsDrained, resumeLedgerAppends } from "../../src/usage/ledger-append";
import { openLedgerSuccessor } from "../../src/usage/ledger-append-io";
import { replayHeldLedgerAppends } from "../../src/usage/ledger-append-replay";
import { appendUsageEntry, readRecentUsageEntries, readRecentUsageEntriesWithOffsets, type PersistedUsageEntry } from "../../src/usage/log";
import { TrimHome, row, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();
const NOTHING_PENDING = { kind: "nothing-pending", epoch: 0, live: null, trimmedPrefixBytes: 0 } as const;

beforeEach(() => fixture.setup());
afterEach(() => {
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

const entry = (requestId: string): PersistedUsageEntry => ({
  requestId, timestamp: 1_700_000_000_000, provider: "mock", model: "m", status: 200, durationMs: 1, usageStatus: "reported",
});

/** Appends each id and returns the end offset the appender reported for it. */
function appendAll(ids: readonly string[]): Record<string, number> {
  const reported: Record<string, number> = {};
  for (const id of ids) appendUsageEntry(entry(id), landed => { reported[id] = landed.endOffset; });
  return reported;
}

const tailOffsets = (): Record<string, number> => Object.fromEntries(readRecentUsageEntriesWithOffsets(50).map(located => [located.entry.requestId, located.endOffset]));

trimDescribe("a landed row reports where it ends in the live file", () => {
  test("a direct append reports the offset a fresh tail read gives, after a torn tail was repaired and on later rows", () => {
    writeFileSync(fixture.ledger, `${row("seed", 5)}{"requestId":"torn"`);
    activateFencedLedgerAppends();

    const reported = appendAll(["first", "second", "third"]);

    expect(Object.keys(reported)).toEqual(["first", "second", "third"]);
    expect(tailOffsets()).toEqual({ seed: row("seed", 5).length, ...reported });
    expect(reported.third).toBe(statSync(fixture.ledger).size);
  });

  test("a journal-replayed append reports the offset a fresh tail read gives, and so does the direct append after it", async () => {
    writeFileSync(fixture.ledger, row("seed", 5) + row("seed", 5));
    const binding = fixture.bound();
    replayHeldLedgerAppends(binding, NOTHING_PENDING);
    activateFencedLedgerAppends(binding);
    const { fence } = freezeLedgerAppends();

    const held = appendAll(["held-1", "held-2", "held-3"]);
    expect(held).toEqual({});
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    const late = appendAll(["held-4"]);
    await heldLedgerAppendsDrained();
    const direct = appendAll(["direct"]);

    expect(Object.keys(held)).toEqual(["held-1", "held-2", "held-3"]);
    expect(tailOffsets()).toEqual({ seed: row("seed", 5).length * 2, ...held, ...late, ...direct });
    expect(direct.direct).toBe(statSync(fixture.ledger).size);
  });
});

trimDescribe("the offsets reader", () => {
  test("returns the valid complete rows with the offsets just past their LF, and the plain reader the same rows", () => {
    writeFileSync(fixture.ledger, `${row("a", 5)}not json\n${row("b", 5)}{"requestId":"unfinished"`);
    const first = row("a", 5).length;

    expect(readRecentUsageEntriesWithOffsets(10)).toEqual([
      { entry: expect.objectContaining({ requestId: "a" }), endOffset: first },
      { entry: expect.objectContaining({ requestId: "b" }), endOffset: first + "not json\n".length + row("b", 5).length },
    ]);
    expect(readRecentUsageEntries(10).map(found => found.requestId)).toEqual(["a", "b"]);
  });

  test("a widened window parses with a fresh diagnostic projection, so a credential that appeared since the first pass suppresses the diagnostic", () => {
    const diagnostic = { ...JSON.parse(row("diagnosed", 5)), upstreamRequestId: "req_abc123" };
    // The last row alone fills the first window with too few valid rows; the unparseable bulk before it forces a second, wider pass.
    writeFileSync(fixture.ledger, `${row("early", 5)}${"x".repeat(100_000)}\n${JSON.stringify(diagnostic)}\n`);
    const realProjection = statusModule.upstreamDiagnosticLogProjection;
    let projections = 0;
    const spy = spyOn(statusModule, "upstreamDiagnosticLogProjection").mockImplementation(() => (++projections === 1 ? realProjection() : () => ({})));
    try {
      const found = readRecentUsageEntriesWithOffsets(2);
      expect(found.map(located => located.entry.requestId)).toEqual(["early", "diagnosed"]);
      expect(found[1]!.entry.upstreamRequestId).toBeUndefined();
    } finally { spy.mockRestore(); }
  });
});
