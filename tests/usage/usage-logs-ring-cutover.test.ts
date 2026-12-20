/**
 * The Logs ring after real trims. A trim moves the oldest bytes of the live ledger to the archive; /api/logs must
 * stop showing exactly the rows that moved and keep every occurrence that is still in the live file, including
 * rows that share an id, timestamp and content with an archived one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  addFinalRequestLog, addRequestLog, clearRequestLogsForTests, getRequestLogEntries, hydrateLocatedRequestLogs, observeRequestLogsForTests,
  requestLogRetainedStoreSnapshot, type RequestLogEntry,
} from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { activateFencedLedgerAppends, appendFencedLedgerRow, deactivateFencedLedgerAppends, freezeLedgerAppends, heldLedgerAppendsDrained, resumeLedgerAppends } from "../../src/usage/ledger-append";
import { openLedgerSuccessor } from "../../src/usage/ledger-append-io";
import { resetLedgerPublicationsForTests } from "../../src/usage/ledger-publication";
import { runLedgerTrim, runLedgerTrimResolution, settleLedgerTrim } from "../../src/usage/ledger-retention";
import { readRecentUsageEntriesWithOffsets } from "../../src/usage/log";
import { ManagementRequest } from "../helpers/management-auth";
import { currentSpendLedgerOwnerGeneration } from "../../src/lib/spend-ledger-owner";
import { statSync } from "node:fs";
import { log } from "../helpers/request-log-entry";
import { MAX_BYTES, HOME_MOUNT, TrimHome, idsIn, row, testWorker, trimDescribe } from "../helpers/trim-home";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";

// The prompt-cache outcome line each logged request prints; nothing else may be written.
const logs = captureConsoleEachTest(["info", "warn", "error"]);
const ALLOWED_LOGS = [
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
];
afterEach(() => {
  expect(unexpectedLines([...logs.lines("info"), ...logs.lines("warn"), ...logs.lines("error")], ALLOWED_LOGS)).toEqual([]);
});

const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };
const fixture = new TrimHome();
let stopObserving = (): void => undefined;
const newEntries: RequestLogEntry[] = [];

beforeEach(() => {
  fixture.setup();
  clearRequestLogsForTests();
  newEntries.length = 0;
  stopObserving = observeRequestLogsForTests(entry => { newEntries.push(entry); });
});
afterEach(async () => {
  stopObserving();
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  clearRequestLogsForTests();
  fixture.teardown();
});

/** The ids the ring manages: startup rows, duplicates of one id, and events logged by this process. Filler rows never enter the ring. */
const managed = (id: string): boolean => /^(boot|dup|ev)/.test(id);

const logEvent = (id: string): void => addFinalRequestLog(id, Date.now() - 5, { provider: "mock", model: "m" }, 200, { closeReason: "non_stream" });
const filler = (from: number, count: number): void => {
  for (let index = from; index < from + count; index++) appendFencedLedgerRow(row(`fill${index}`), () => undefined);
};

async function readLogIds(): Promise<string[]> {
  const url = new URL("http://localhost/api/logs");
  const response = await handleManagementAPI(new ManagementRequest(url, { method: "GET" }), url, config, {});
  expect(response?.status).toBe(200);
  return ((await response!.json()) as { logs: { requestId: string }[] }).logs.map(log => log.requestId);
}

/** A trim that runs while events are logged: some are held across the freeze and land in the successor. */
async function trimWhileLogging(label: string): Promise<void> {
  const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker });
  let published = false;
  void run.then(outcome => { published = outcome.kind === "published"; });
  let logged = 0;
  let settled = false;
  void run.then(() => { settled = true; });
  while (!settled) {
    if (logged < 6) logEvent(logged % 2 === 0 ? "dup" : `ev-${label}-${logged}`);
    logged += 1;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  expect(published).toBe(true);
  logEvent("dup");
  await heldLedgerAppendsDrained();
}

/** What the ring must hold after a cut: the managed rows still in the live file, in file order. */
const survivorsInLedger = (): string[] => idsIn(readFileSync(fixture.ledger)).filter(managed);

trimDescribe("the Logs ring across cuts", () => {
describe.each([
  ["after one cut", true],
  ["after two cuts with no read between them", false],
] as const)("the Logs ring %s", (_name, readBetween) => {
  test("keeps exactly the occurrences the live ledger still holds, with their in-memory rows and byte accounting", async () => {
    // Startup rows, two of them byte-identical, then the ring is seeded from the tail read as the startup owner will.
    writeFileSync(fixture.ledger, [row("boot-0"), row("dup"), row("boot-1"), row("dup"), row("boot-2")].join(""));
    fixture.bound();
    activateFencedLedgerAppends();
    expect(hydrateLocatedRequestLogs(readRecentUsageEntriesWithOffsets(2_000))).toBe(5);
    const hydrated = new Set(getRequestLogEntries());
    logEvent("dup");
    logEvent("ev-early");
    filler(0, 700);
    logEvent("dup");
    logEvent("ev-mid");
    filler(700, 650);
    logEvent("dup");
    await heldLedgerAppendsDrained();
    const before = [...getRequestLogEntries()].map(entry => entry.requestId);
    expect(before.filter(id => id === "dup")).toHaveLength(5);

    await trimWhileLogging("one");
    const afterFirstCut = survivorsInLedger();
    expect(afterFirstCut.length).toBeGreaterThan(0);
    expect(afterFirstCut.length).toBeLessThan(before.length + 7);
    if (readBetween) {
      expect(await readLogIds()).toEqual(afterFirstCut);
      expect(afterFirstCut).not.toContain("boot-0");
    }

    filler(1350, 1000);
    logEvent("dup");
    logEvent("ev-late");
    await heldLedgerAppendsDrained();
    await trimWhileLogging("two");

    const expected = survivorsInLedger();
    const ringIds = await readLogIds();
    expect(ringIds).toEqual(expected);
    expect(ringIds.filter(id => id === "dup").length).toBe(expected.filter(id => id === "dup").length);
    expect(ringIds).not.toContain("boot-0");
    expect(ringIds).toContain("ev-late");
    const ring = getRequestLogEntries();
    // Survivors are the objects already in the ring, never rows read back from the ledger.
    const known = new Set([...hydrated, ...newEntries]);
    expect(ring.every(entry => known.has(entry))).toBe(true);
    const snapshot = requestLogRetainedStoreSnapshot();
    expect(snapshot.count).toBe(ring.length);
    expect(snapshot.bytes).toBe(ring.reduce((total, entry) => total + Buffer.byteLength(JSON.stringify(entry), "utf8"), 0));
    expect(logs.lines("info").some(line => /event=prompt_cache\.outcome provider_name=mock .*requested_model=m /.test(line))).toBe(true);
  });
});
});

trimDescribe("a restart that rolls back an interrupted trim", () => {
  test("keeps the cut the earlier publication proved, so a later cut drops only archived rows", async () => {
    writeFileSync(fixture.ledger, [row("boot-0"), row("dup"), row("boot-1")].join(""));
    const binding = fixture.bound();
    activateFencedLedgerAppends();
    filler(0, 1350);
    logEvent("ev-before");
    await heldLedgerAppendsDrained();
    await trimWhileLogging("one");

    // A new process: no tokens, no ring, and a second trim that stopped before its rename.
    deactivateFencedLedgerAppends();
    clearRequestLogsForTests();
    resetLedgerPublicationsForTests();
    const owner = fixture.ownerCatalog(binding);
    const { identity } = owner.liveState();
    owner.beginTrim({
      source: identity!, capturedBytes: statSync(fixture.ledger).size, capturedRevision: "r", cutOffset: 1_000, maxBytes: MAX_BYTES,
      leaseGeneration: currentSpendLedgerOwnerGeneration(), bootNonce: "restart",
    });
    fixture.closeCatalogs();
    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "aborted", cleanup: "confirmed", epoch: 1 });
    activateFencedLedgerAppends();
    hydrateLocatedRequestLogs(readRecentUsageEntriesWithOffsets(2_000));
    logEvent("dup");
    filler(2000, 1150);
    logEvent("ev-after");
    filler(3150, 120);
    await heldLedgerAppendsDrained();
    await trimWhileLogging("two");

    expect(await readLogIds()).toEqual(survivorsInLedger());
    expect(survivorsInLedger()).toContain("ev-after");
  });
});

trimDescribe("one frozen log object inserted twice", () => {
  const sharedRow = () => Object.freeze(log({ requestId: "ev-shared", client: "unknown", timestamp: Date.now() }));
  const runTrim = async (): Promise<void> => {
    expect((await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).kind).toBe("published");
  };

  test("each insertion has its own place: a cut between the two ledger occurrences keeps only the later one", async () => {
    writeFileSync(fixture.ledger, row("boot-0"));
    fixture.bound();
    activateFencedLedgerAppends();
    const shared = sharedRow();
    addRequestLog(shared);
    filler(0, 1350);
    addRequestLog(shared);
    await heldLedgerAppendsDrained();
    expect(survivorsInLedger().filter(id => id === "ev-shared")).toHaveLength(2);

    await runTrim();

    expect(survivorsInLedger().filter(id => id === "ev-shared")).toHaveLength(1);
    expect((await readLogIds()).filter(id => id === "ev-shared")).toHaveLength(1);
  });

  test("a later occurrence still held when Logs first reads after the cut is kept", async () => {
    writeFileSync(fixture.ledger, row("boot-0"));
    fixture.bound();
    activateFencedLedgerAppends();
    const shared = sharedRow();
    addRequestLog(shared);
    filler(0, 1350);
    await heldLedgerAppendsDrained();
    await runTrim();
    const { fence } = freezeLedgerAppends();
    addRequestLog(shared);

    expect((await readLogIds()).filter(id => id === "ev-shared")).toHaveLength(1);

    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    await heldLedgerAppendsDrained();
    expect(survivorsInLedger().filter(id => id === "ev-shared")).toHaveLength(1);
    expect((await readLogIds()).filter(id => id === "ev-shared")).toHaveLength(1);
  });
});
