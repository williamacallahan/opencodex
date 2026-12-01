import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { closeSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ACTIVE_TURNS } from "../../src/lib/admission";
import { usageLedgerUnderPressure } from "../../src/usage/ledger-admission";
import {
  activateFencedLedgerAppends, deactivateFencedLedgerAppends, freezeLedgerAppends, heldLedgerAppendsDrained, resumeLedgerAppends,
} from "../../src/usage/ledger-append";
import { openLedgerSuccessor } from "../../src/usage/ledger-append-io";
import { appendUsageEntry, resetUsageLedgerAppendFailuresForTests, usageLedgerAppendFailureStats, usageLogPath, type PersistedUsageEntry } from "../../src/usage/log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let releaseHome: (() => void) | undefined;
let errorSpy: Mock<typeof console.error>;

const row = (requestId: string): PersistedUsageEntry =>
  ({ requestId, timestamp: 1, provider: "mock", model: "m", status: 200, durationMs: 1, usageStatus: "unreported" });

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-admitted-"));
  process.env.OPENCODEX_HOME = home;
  releaseHome = acquireOwnedSpendHome();
  resetUsageLedgerAppendFailuresForTests();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  deactivateFencedLedgerAppends();
  releaseHome?.();
  errorSpy.mockRestore();
  resetUsageLedgerAppendFailuresForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

test("once new turns are refused, the row of every turn already admitted still lands", async () => {
  writeFileSync(usageLogPath(), "", { mode: 0o600 });
  activateFencedLedgerAppends();
  const { fence } = freezeLedgerAppends();
  const expected: string[] = [];
  for (let index = 0; !usageLedgerUnderPressure(); index += 1) {
    expect(index).toBeLessThan(10_000);
    expected.push(`held${index}`);
    appendUsageEntry(row(`held${index}`));
  }
  // The turns that were in flight when the refusal began each finish and write their one row.
  for (let turn = 0; turn < MAX_ACTIVE_TURNS; turn += 1) {
    expected.push(`turn${turn}`);
    appendUsageEntry(row(`turn${turn}`));
  }
  expect(usageLedgerAppendFailureStats().count).toBe(0);

  const successor = openLedgerSuccessor(usageLogPath());
  try {
    resumeLedgerAppends(fence, successor);
  } catch (error) {
    closeSync(successor.fd);
    throw error;
  }
  await heldLedgerAppendsDrained();
  const landed = readFileSync(usageLogPath(), "utf8").split("\n").filter(line => line.startsWith("{")).map(line => (JSON.parse(line) as { requestId: string }).requestId);
  expect(landed).toEqual(expected);
});
