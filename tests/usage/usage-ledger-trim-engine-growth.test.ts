import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeSync, openSync, readFileSync, readSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { usageLedgerTrimPreparationHeadroom } from "../../src/usage/retention-contract";
import { servingThreadLease } from "../../src/usage/archive-lease";
import {
  activateFencedLedgerAppends, appendFencedLedgerRow, deactivateFencedLedgerAppends, freezeLedgerAppends, heldLedgerAppendsDrained,
  resumeLedgerAppends,
} from "../../src/usage/ledger-append";
import { openLedgerSuccessor, setLedgerWriteStepForTests } from "../../src/usage/ledger-append-io";
import { prepareTrim, type TrimCheckpoint, type TrimInput } from "../../src/usage/ledger-retention-engine";
import { FENCED_DELTA_LIMIT_BYTES } from "../../src/usage/retention-contract";
import { MAX_BYTES, SUCCESSOR_LIMIT, TrimHome, row, rowsFrom, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();

beforeEach(() => fixture.setup());
afterEach(() => {
  setLedgerWriteStepForTests(null);
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

function stage(checkpoint: (name: TrimCheckpoint) => void) {
  writeFileSync(fixture.ledger, rowsFrom(0, 1300));
  const binding = fixture.bound();
  const catalog = fixture.ownerCatalog(binding);
  const input: TrimInput = { binding, catalog, lease: servingThreadLease(fixture.home), maxBytes: MAX_BYTES, bootNonce: "boot-test", checkpoint };
  activateFencedLedgerAppends();
  return { binding, input };
}

/** Land rows once, at the first prefix chunk, until `bytes` more are in the ledger. */
const growDuringPrefix = (bytes: number): ((name: TrimCheckpoint) => void) => {
  let done = false;
  return name => {
    if (name !== "prefix-chunk" || done) return;
    done = true;
    for (let grown = 0, index = 0; grown + row(`g${index}`).length <= bytes; index++) {
      appendFencedLedgerRow(row(`g${index}`), () => undefined);
      grown += row(`g${index}`).length;
    }
  };
};

trimDescribe("growth while a trim is prepared", () => {
  const allowance = FENCED_DELTA_LIMIT_BYTES + usageLedgerTrimPreparationHeadroom(MAX_BYTES);

  test("growth beyond the preparation headroom and the fenced delta still defers and leaves the ledger as it was", async () => {
    const { binding, input } = stage(growDuringPrefix(allowance + 20_000));
    const prepared = await prepareTrim(input);
    expect(prepared).toEqual({ kind: "deferred", reason: "successor-too-large", cleanup: "confirmed" });
    expect(fixture.successorFiles()).toEqual([]);
    expect(fixture.durable(binding, catalog => catalog.publishedSegments().length)).toBe(0);
  });

  test("the most growth the allowance permits still publishes a successor at or under the ceiling", async () => {
    // One row of slack: the cut moves to the next row boundary.
    const { input } = stage(growDuringPrefix(allowance - row("g0").length));
    const prepared = await prepareTrim(input);
    if (prepared.kind !== "prepared") throw new Error(JSON.stringify(prepared));
    const { fence, detachedFd } = freezeLedgerAppends();
    const outcome = prepared.trim.finalize(detachedFd);
    if (detachedFd !== undefined) closeSync(detachedFd);
    expect(outcome.kind).toBe("published");
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();
    const size = readFileSync(fixture.ledger).length;
    expect(size).toBeLessThanOrEqual(MAX_BYTES);
    expect(size).toBeLessThanOrEqual(SUCCESSOR_LIMIT);
    // The growth was real: the successor sits near its limit, not far below it.
    expect(size).toBeGreaterThan(SUCCESSOR_LIMIT - 4_000);
  });
});

trimDescribe("the staged prefix between its hash check and the rename", () => {
  test("a same-length rewrite in place is not published", async () => {
    let rewritten = false;
    const { binding, input } = stage(name => {
      if (name !== "catch-up" || rewritten) return;
      rewritten = true;
      const path = join(fixture.storeDir, fixture.prefixFiles()[0]!);
      const fd = openSync(path, "r+");
      try {
        const bytes = Buffer.alloc(16);
        readSync(fd, bytes, 0, 16, 100);
        for (let index = 0; index < bytes.length; index++) bytes[index] = bytes[index] === 0x78 ? 0x79 : 0x78;
        writeSync(fd, bytes, 0, 16, 100);
      } finally {
        closeSync(fd);
      }
    });
    const before = readFileSync(fixture.ledger);
    const prepared = await prepareTrim(input);
    if (prepared.kind !== "prepared") throw new Error(JSON.stringify(prepared));
    const { fence, detachedFd } = freezeLedgerAppends();
    const outcome = prepared.trim.finalize(detachedFd);
    if (detachedFd !== undefined) closeSync(detachedFd);
    expect(outcome).toMatchObject({ kind: "deferred", reason: "verification-failed", cleanup: "confirmed" });
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(fixture.durable(binding, catalog => catalog.publishedSegments().length)).toBe(0);
    expect(fixture.prefixFiles()).toEqual([]);
  });
});
