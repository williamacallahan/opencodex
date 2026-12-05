import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { usageLedgerLimitApplies } from "../../src/usage/ledger-retention";
import { MIN_USAGE_LEDGER_MAX_BYTES } from "../../src/usage/retention-contract";
import { appendUsageEntry, resetUsageLedgerAppendFailuresForTests, usageLogPath } from "../../src/usage/log";
import { resetUsageLedgerDiskSampleForTests, setUsageLedgerRetention, usageLedgerRetentionStatus } from "../../src/server/usage-ledger-retention";

let home: string;
let previousHome: string | undefined;

/** Rows start at this instant and advance one second each, like a ledger appended in order. */
const FIRST_ROW_AT = Date.UTC(2026, 10, 1, 8, 30, 15, 250);

function archiveDirectory(): string {
  return join(home, "usage-archive");
}

/** Rows of a known size, each carrying a field no normalizer in this build knows about. */
function writeRows(count: number, padding: number): void {
  const path = usageLogPath();
  mkdirSync(dirname(path), { recursive: true });
  const lines = Array.from({ length: count }, (_, index) => JSON.stringify({
    requestId: `req-${index}`,
    timestamp: FIRST_ROW_AT + index * 1000,
    aFieldThisBuildDoesNotKnow: "x".repeat(padding),
  }));
  writeFileSync(path, lines.map(line => `${line}\n`).join(""), { encoding: "utf-8", mode: 0o600 });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-retention-"));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(archiveDirectory(), { mode: 0o700 });
});

afterEach(() => {
  setUsageLedgerRetention(undefined);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("usage ledger retention status on a home that is not bound", () => {
  test("no limit, a limit below the floor and a limit at the floor report no enforcement until the next start binds it", () => {
    writeRows(20, 64);
    const before = readFileSync(usageLogPath(), "utf-8");
    expect(usageLedgerLimitApplies(undefined)).toBe(false);
    expect(usageLedgerLimitApplies(MIN_USAGE_LEDGER_MAX_BYTES - 1)).toBe(false);
    expect(usageLedgerRetentionStatus(undefined)).not.toHaveProperty("enforcement");
    expect(usageLedgerRetentionStatus(MIN_USAGE_LEDGER_MAX_BYTES - 1)).not.toHaveProperty("enforcement");
    setUsageLedgerRetention(MIN_USAGE_LEDGER_MAX_BYTES);
    expect(usageLedgerRetentionStatus()).toMatchObject({ maxBytes: MIN_USAGE_LEDGER_MAX_BYTES, enforcement: "deferred", reason: "restart-required" });
    expect(readFileSync(usageLogPath(), "utf-8")).toBe(before);
    expect(readdirSync(archiveDirectory())).toEqual([]);
  });

  test("status samples free space where the live ledger lives and says unknown when it cannot", () => {
    resetUsageLedgerDiskSampleForTests();
    writeRows(2, 64);
    const known = usageLedgerRetentionStatus(undefined).disk;
    expect(typeof known.availableBytes).toBe("number");
    expect(known.availableBytes).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(known.sampledAt))).toBe(false);

    resetUsageLedgerDiskSampleForTests();
    process.env.OPENCODEX_HOME = join(home, "missing", "home");
    try {
      expect(usageLedgerRetentionStatus(undefined).disk).toMatchObject({ availableBytes: null, unknownReason: "ENOENT" });
    } finally {
      process.env.OPENCODEX_HOME = home;
      resetUsageLedgerDiskSampleForTests();
    }
  });

  test("a failed append is counted and logged once per interval, without the row", () => {
    resetUsageLedgerAppendFailuresForTests();
    mkdirSync(usageLogPath(), { recursive: true });
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const row = { requestId: "secret-request-id", timestamp: FIRST_ROW_AT, provider: "openai", model: "m", status: 200 };
      expect(() => appendUsageEntry(row as Parameters<typeof appendUsageEntry>[0])).toThrow();
      expect(() => appendUsageEntry(row as Parameters<typeof appendUsageEntry>[0])).toThrow();
      expect(usageLedgerRetentionStatus(undefined).appendFailures).toMatchObject({ count: 2, lastCode: "EISDIR" });
      expect(error.mock.calls).toHaveLength(1);
      expect(String(error.mock.calls[0]![0])).toContain("EISDIR");
      expect(String(error.mock.calls[0]![0])).not.toContain("secret-request-id");
    } finally {
      error.mockRestore();
      resetUsageLedgerAppendFailuresForTests();
    }
  });
});
