import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readRecentUsageEntries,
  readUsageEntries,
  readUsageSnapshotForManagement,
  resetUsageReadCacheForTests,
  usageLogPath,
} from "../../src/usage/log";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-torn-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(testDir);
});

function rowBytes(requestId: string, model = "test-model"): Buffer {
  return Buffer.from(`${JSON.stringify({
    requestId, timestamp: 1, provider: "mock", model, status: 200, durationMs: 1, usageStatus: "unreported",
  })}\n`);
}

async function readEverywhere(): Promise<{ sync: string[]; recent: string[]; managed: string[] }> {
  resetUsageReadCacheForTests();
  const snapshot = await readUsageSnapshotForManagement();
  return {
    sync: readUsageEntries().map(entry => entry.requestId),
    recent: readRecentUsageEntries(10).map(entry => entry.requestId),
    managed: snapshot.entries.map(entry => entry.requestId),
  };
}

describe("usage ledger readers accept only LF-terminated rows", () => {
  test("a complete JSON final line without its LF is not a row", async () => {
    const unfinished = rowBytes("no-lf");
    writeFileSync(usageLogPath(), Buffer.concat([rowBytes("first"), rowBytes("second"), unfinished.subarray(0, unfinished.length - 1)]));
    const seen = await readEverywhere();
    expect(seen.sync).toEqual(["first", "second"]);
    expect(seen.recent).toEqual(["first", "second"]);
    expect(seen.managed).toEqual(["first", "second"]);
  });

  test("the quarantine marker mid-file hides the torn row and keeps its neighbors", async () => {
    const torn = rowBytes("torn");
    const fragment = torn.subarray(0, torn.length - 1);
    const prefix = Buffer.concat([rowBytes("before"), fragment, Buffer.from([0x00, 0x0a])]);
    // Without the marker the next row would fuse onto the fragment and be lost; with it the
    // fragment is one invalid line and the following row survives intact.
    writeFileSync(usageLogPath(), Buffer.concat([prefix, rowBytes("after")]));
    const seen = await readEverywhere();
    expect(seen.sync).toEqual(["before", "after"]);
    expect(seen.recent).toEqual(["before", "after"]);
    expect(seen.managed).toEqual(["before", "after"]);
  });
});
