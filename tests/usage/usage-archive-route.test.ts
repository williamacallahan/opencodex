import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { runPassiveRead } from "../../src/lib/passive-read";
import { handleManagementAPI } from "../../src/server/management-api";
import { archiveTotalsReads } from "../../src/usage/archive-query";
import { noteArchiveChanged } from "../../src/usage/archive-segments";
import { ARCHIVE_TOTALS_FORMAT_VERSION, MAX_HOURS_PER_SEGMENT, MAX_OVERLAPS_PER_SEGMENT, archiveTotalsPath } from "../../src/usage/archive-totals";
import { Database } from "bun:sqlite";
import {
  readUsageFilterCandidates, readUsageFilterCandidatesPassive, setUsageFilterIndexTestHooksForTests, usageFilterIndexPath,
} from "../../src/usage/filter-index";
import { closeUsageFilterIndexReader } from "../../src/usage/filter-index-reader";
import { usageLogPath } from "../../src/usage/log";
import { resetUsageRevisionObservationsForTests } from "../../src/usage/revision-observation";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath } from "../helpers/repo-root";
import {
  ARCHIVE_FIRST_ROW_AT, archiveRow, archiveRows, bruteForce, jsonl, writeArchiveTotals, writeSegment, type ArchiveFixtureRow,
} from "../helpers/usage-archive-rows";

const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };
const HOUR = 3_600_000;
const iso = (at: number): string => new Date(at).toISOString();

let home: string;
let previousHome: string | undefined;
const archiveDirectory = (): string => join(home, "usage-archive");

interface ArchiveSumsBody { requests: number; inputTokens: number; outputTokens: number; totalTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }
interface BreakdownBody { rows: Array<{ key: string } & ArchiveSumsBody>; truncated: number }
interface TotalsBody {
  since: string;
  until: string;
  attribution: string;
  coverage: {
    segments: number; pending: boolean; pendingSegments: string[]; failed: Array<{ segment: string; reason: string; code?: string }>;
    unparsableRows: number; earliestRowAt: string | null; latestRowAt: string | null; liveLedgerSince: string | null;
    inexact?: Array<{ segment: string; reason: string }>;
    ambiguousSegments?: string[];
    duplicateSegments?: number;
    missingSegments?: string[];
  };
  summary: ArchiveSumsBody;
  byHour: Array<{ key: string } & ArchiveSumsBody>;
  byProvider: BreakdownBody;
  byModel: BreakdownBody;
  byHarness: BreakdownBody;
  byClientHost: BreakdownBody;
  byAccount: BreakdownBody;
  complete?: boolean;
  error?: { code: string; message: string };
}

async function archiveGet(query: string): Promise<{ status: number; body: TotalsBody }> {
  const req = new ManagementRequest(`http://localhost/api/usage/archive?${query}`, { method: "GET" });
  const response = await handleManagementAPI(req, new URL(req.url), config, {});
  if (!response) throw new Error("no management route for /api/usage/archive");
  return { status: response.status, body: await response.json() as TotalsBody };
}

async function rowsGet(query: string): Promise<{ status: number; body: { incomplete: boolean; coverage: { missingSegments: string[] } } }> {
  const req = new ManagementRequest(`http://localhost/api/usage/archive/rows?${query}`, { method: "GET" });
  const response = await handleManagementAPI(req, new URL(req.url), config, {});
  if (!response) throw new Error("no management route for /api/usage/archive/rows");
  return { status: response.status, body: await response.json() as { incomplete: boolean; coverage: { missingSegments: string[] } } };
}

/**
 * A separate bun process reading this home's usage filter index (`usage-index-reader-worker.ts`),
 * which shares nothing with this one but the files: `ask` sends one command and waits for its answer.
 */
function indexReaderProcess(): { ask: <T>(command: string) => Promise<T>; close: () => Promise<void> } {
  const worker = Bun.spawn([process.execPath, helperPath("usage-index-reader-worker.ts")], {
    env: { ...process.env, OPENCODEX_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const lines = worker.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  const ask = async <T>(command: string): Promise<T> => {
    worker.stdin.write(`${command}\n`);
    await worker.stdin.flush();
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline >= 0) {
        const next = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (next.startsWith("@@")) return JSON.parse(next.slice(2)) as T;
        continue;
      }
      const chunk = await lines.read();
      if (chunk.done) throw new Error(`the worker exited before answering ${command}`);
      buffered += chunk.value;
    }
  };
  const close = async (): Promise<void> => {
    worker.stdin.write("exit\n");
    await worker.stdin.end();
    await worker.exited;
  };
  return { ask, close };
}

/** Hold the usage filter index exclusively, as another connection's write can, until `release`. */
function lockIndexExclusively(): { release: () => void } {
  // Exclusive access needs every other connection gone, the process's own shared reader included.
  closeUsageFilterIndexReader();
  const holder = new Database(usageFilterIndexPath(home));
  holder.exec("PRAGMA locking_mode = EXCLUSIVE");
  holder.exec("BEGIN EXCLUSIVE");
  holder.exec("CREATE TABLE IF NOT EXISTS lock_probe (held INTEGER)");
  holder.exec("COMMIT");
  return { release: () => holder.close() };
}

/** Ask until `coverage.liveLedgerSince` is `expected`, while the filter index catches up in the background. */
async function untilLiveLedgerSince(query: string, expected: string, timeoutMs = 10_000): Promise<TotalsBody> {
  let body = (await archiveGet(query)).body;
  for (const started = Date.now(); body.coverage.liveLedgerSince !== expected && Date.now() - started < timeoutMs; body = (await archiveGet(query)).body) {
    await Bun.sleep(25);
  }
  return body;
}

const window = (since: number, until: number, extra = ""): string =>
  `since=${encodeURIComponent(iso(since))}&until=${encodeURIComponent(iso(until))}${extra}`;

/** The plain-sum totals the route must report, without the per-bucket cost fields. */
function plainSummary(rows: readonly ArchiveFixtureRow[]): ArchiveSumsBody {
  return bruteForce(rows, () => "all").get("all") ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, totalTokens: 0 };
}

/** Back-date a file's mtime, as an older trim's segment would have. */
function olderThanNow(path: string, ageMs: number): void {
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
  noteArchiveChanged();
}

/** Write a segment and its totals; `ageMs` back-dates the segment first, as an older trim's would be. */
async function builtSegment(ino: string, rows: readonly unknown[], label?: string, ageMs?: number): Promise<string> {
  const path = writeSegment(archiveDirectory(), ino, jsonl(rows), label);
  if (ageMs !== undefined) olderThanNow(path, ageMs);
  await writeArchiveTotals(path);
  return path;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-archive-route-"));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(archiveDirectory(), { mode: 0o700 });
});

afterEach(() => {
  setUsageFilterIndexTestHooksForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("GET /api/usage/archive", () => {
  test("the window widens outward to whole UTC hours and the totals equal a plain sum of those hours' rows", async () => {
    const rows = archiveRows(60);
    await builtSegment("501", rows);
    const since = ARCHIVE_FIRST_ROW_AT + 75 * 60_000;
    const until = ARCHIVE_FIRST_ROW_AT + 3 * HOUR + 5 * 60_000;
    const { status, body } = await archiveGet(window(since, until));
    expect(status).toBe(200);
    const effectiveSince = Math.floor(since / HOUR) * HOUR;
    const effectiveUntil = Math.ceil(until / HOUR) * HOUR;
    expect(body).toMatchObject({ since: iso(effectiveSince), until: iso(effectiveUntil) });
    const inside = rows.filter(row => row.timestamp >= effectiveSince && row.timestamp < effectiveUntil);
    expect(body.summary).toMatchObject(plainSummary(inside));
    expect(body.coverage).toMatchObject({ segments: 1, pending: false, pendingSegments: [], ambiguousSegments: [], unparsableRows: 0, liveLedgerSince: null });
    expect(body.coverage.earliestRowAt).toBe(iso(rows[0]!.timestamp));
    expect(body.byHour.map(row => row.key)).toEqual([...new Set(inside.map(row => iso(Math.floor(row.timestamp / HOUR) * HOUR)))]);
  });

  test("filters match stored values exactly, and an empty value selects rows that lack the dimension", async () => {
    const rows = archiveRows(60);
    await builtSegment("502", rows);
    const all = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 12 * HOUR);
    const filtered = await archiveGet(`${all}&provider=alpha&harness=claude_code&account=main`);
    expect(filtered.body.summary).toMatchObject(plainSummary(rows.filter(row => row.provider === "alpha" && row.client === "claude_code" && row.accountLogLabel === "main")));
    expect(filtered.body.byProvider.rows.map(row => row.key)).toEqual(["alpha"]);
    const bare = await archiveGet(`${all}&harness=`);
    expect(bare.body.summary.requests).toBe(rows.filter(row => row.client === undefined).length);
    expect((await archiveGet(`${all}&workloadLauncher=batch-runner`)).body.summary.requests)
      .toBe(rows.filter(row => row.workload?.startsWith("batch-runner:")).length);
  });

  test.each([
    ["since=2026-11-01T00:00:00Z", "invalid_window"],
    ["since=2026-11-02T00:00:00Z&until=2026-11-01T00:00:00Z", "invalid_window"],
    ["since=2026-11-01T00:00:00Z&until=2026-11-01T00:00:00Z", "invalid_window"],
    ["since=2026-10-01T00:00:00Z&until=2026-11-02T00:00:01Z", "invalid_window"],
    ["since=yesterday&until=2026-11-01T00:00:00Z", "invalid_window"],
    ["since=2026-11-01T00:00:00Z&until=2026-11-02T00:00:00Z&harnes=pi", "invalid_parameter"],
    ["since=2026-11-01T00:00:00Z&until=2026-11-02T00:00:00Z&model=a&model=b", "invalid_parameter"],
  ])("%s answers 400 %s", async (query, code) => {
    const { status, body } = await archiveGet(query);
    expect(status).toBe(400);
    expect(body.error?.code).toBe(code);
  });

  test("a segment without current totals is reported pending, then failed with its refused build, and counted once totals exist", async () => {
    const rows = archiveRows(20);
    const path = writeSegment(archiveDirectory(), "503", jsonl(rows));
    const query = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR);
    const first = await archiveGet(query);
    expect(first.body.coverage).toMatchObject({ segments: 1, pending: true, pendingSegments: [basename(path)] });
    // Coverage comes from the segment's name and mtime until its totals exist, and says so.
    expect(first.body.coverage).toMatchObject({ earliestRowAt: iso(ARCHIVE_FIRST_ROW_AT), approximate: true });
    expect(Date.parse(first.body.coverage.latestRowAt!)).toBeGreaterThanOrEqual(rows.at(-1)!.timestamp);
    // Its rows are uncounted, so the answer carries no numbers rather than an exact-looking zero.
    expect(first.body).toMatchObject({ complete: false, summary: null, byHour: null, byProvider: null });
    // The read queued a build, which is refused while the archive trim is suspended and writes nothing.
    const refused = await archiveGet(query);
    expect(refused.body.coverage).toMatchObject({
      pending: false, pendingSegments: [], failed: [{ segment: basename(path), reason: "publishing-suspended" }],
    });
    expect(refused.body).toMatchObject({ complete: false, summary: null });
    expect(readdirSync(archiveDirectory())).toEqual([basename(path)]);
    await writeArchiveTotals(path);
    const second = await archiveGet(query);
    expect(second.body.coverage.pending).toBe(false);
    expect(second.body.coverage).toMatchObject({ latestRowAt: iso(rows.at(-1)!.timestamp) });
    expect(second.body.coverage).not.toHaveProperty("approximate");
    expect(second.body.complete).toBe(true);
    expect(second.body.summary).toMatchObject(plainSummary(rows));

    // A totals file from an older format is never served; its rebuild stays refused.
    writeFileSync(archiveTotalsPath(path), JSON.stringify({ version: ARCHIVE_TOTALS_FORMAT_VERSION - 1, bytes: statSync(path).size }));
    noteArchiveChanged();
    const stale = await archiveGet(query);
    expect(stale.body).toMatchObject({ complete: false, summary: null });
    expect(stale.body.coverage.failed).toEqual([{ segment: basename(path), reason: "publishing-suspended" }]);

    // The unusable file is read once per revision, not on every request; a replacement is read again.
    const readsAfterFirst = archiveTotalsReads.count;
    await archiveGet(query);
    await archiveGet(query);
    expect(archiveTotalsReads.count).toBe(readsAfterFirst);
    await writeArchiveTotals(path);
    noteArchiveChanged();
    const repaired = await archiveGet(query);
    expect(repaired.body.complete).toBe(true);
    expect(repaired.body.summary).toMatchObject(plainSummary(rows));
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a totals file that cannot be read is not remembered as invalid once access is restored", async () => {
    const rows = archiveRows(20);
    const path = await builtSegment("507", rows);
    const query = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR);
    chmodSync(archiveTotalsPath(path), 0o000);
    try {
      const denied = await archiveGet(query);
      expect(denied.body).toMatchObject({ complete: false, summary: null });
      const reads = archiveTotalsReads.count;
      await archiveGet(query);
      expect(archiveTotalsReads.count).toBeGreaterThan(reads);
    } finally {
      chmodSync(archiveTotalsPath(path), 0o644);
    }
    const restored = await archiveGet(query);
    expect(restored.body.complete).toBe(true);
    expect(restored.body.summary).toMatchObject(plainSummary(rows));
  });

  test("each breakdown keeps the 200 keys with the most requests and counts the rest", async () => {
    const rows = Array.from({ length: 250 }, (_, index) => ({ ...archiveRow(index, 1_000), clientHost: `host-${index}` }));
    rows.push(...Array.from({ length: 5 }, (_, index) => ({ ...archiveRow(300 + index, 1_000), clientHost: "host-0" })));
    await builtSegment("504", rows);
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR));
    expect(body.byClientHost.rows).toHaveLength(200);
    expect(body.byClientHost.truncated).toBe(50);
    expect(body.byClientHost.rows[0]).toMatchObject({ key: "host-0", requests: 6 });
  });

  test("byHour is every hour with rows, oldest first, however many there are", async () => {
    const rows = archiveRows(300, HOUR);
    await builtSegment("506", rows);
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 31 * 24 * HOUR));
    expect(body.byHour.map(row => row.key)).toEqual(rows.map(row => iso(Math.floor(row.timestamp / HOUR) * HOUR)));
    expect(body.byHour).not.toHaveProperty("truncated");
  });

  test("a second segment of the same ledger and a segment named after the live head are reported, not resolved by name or mtime", async () => {
    const rows = archiveRows(30);
    await builtSegment("505", rows);
    // An earlier trim of the same ledger file that never published: same inode, same first row, shorter, older.
    await builtSegment("505", rows.slice(0, 12), undefined, 10 * 60_000);
    // A trim of the live ledger stopped before its rename: those rows are still in usage.jsonl.
    const live = archiveRows(10, undefined, 100);
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(live));
    const liveIno = String(statSync(usageLogPath(), { bigint: true }).ino);
    const liveLabel = iso(live[0]!.timestamp).replaceAll(":", "-");
    await builtSegment(liveIno, live.slice(0, 4), liveLabel);

    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 24 * HOUR));
    // Both copies of ledger 505 and the live-head copy reach the window, so it is declined.
    expect(body).toMatchObject({ complete: false, summary: null });
    expect(body.coverage.ambiguousSegments!.filter(name => name.includes("_505-"))).toHaveLength(2);
    expect(body.coverage.ambiguousSegments!.filter(name => name.includes(`_${liveIno}-`))).toHaveLength(1);
    const liveWindow = await archiveGet(window(live[0]!.timestamp, live[0]!.timestamp + HOUR));
    expect(liveWindow.body).toMatchObject({ complete: false, summary: null });
    expect(liveWindow.body.coverage.ambiguousSegments).toEqual([expect.stringContaining(`_${liveIno}-`)]);
  });

  test("after a limit change, a newer shorter segment and an older longer one of the same file are both reported, neither counted", async () => {
    // A trim was killed before its rename (long, older); the limit was raised; the next trim of the same
    // file cut less and published (short, newer). The leftover's extra rows are in the live ledger now.
    const rows = archiveRows(30);
    await builtSegment("508", rows.slice(0, 20), undefined, 10 * 60_000);
    await builtSegment("508", rows.slice(0, 8));
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(rows.slice(8)));
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 24 * HOUR));
    expect(body).toMatchObject({ complete: false, summary: null, coverage: { segments: 0 } });
    expect(body.coverage.ambiguousSegments).toHaveLength(2);
  });

  test("a segment's mtime never drops it from a window: its totals are read once for its span, and a window it cannot reach skips it after that", async () => {
    // The early segment was trimmed on Nov 2, so its rows cannot reach a window that starts on Nov 11.
    const early = writeSegment(archiveDirectory(), "509", jsonl(archiveRows(5)), "2026-11-01T08-30-00.000Z");
    const trimmedAt = new Date(Date.UTC(2026, 10, 2));
    utimesSync(early, trimmedAt, trimmedAt);
    await writeArchiveTotals(early);
    const late = archiveRows(5, undefined, 0).map(row => ({ ...row, timestamp: row.timestamp + 10 * 24 * HOUR }));
    await builtSegment("510", late, iso(late[0]!.timestamp).replaceAll(":", "-"));
    const before = archiveTotalsReads.count;
    const query = window(late[0]!.timestamp, late[0]!.timestamp + 6 * HOUR);
    const { body } = await archiveGet(query);
    expect(archiveTotalsReads.count - before).toBe(2);
    expect(body).toMatchObject({ complete: true });
    expect(body.summary.requests).toBe(5);
    const again = archiveTotalsReads.count;
    expect((await archiveGet(query)).body.summary.requests).toBe(5);
    expect(archiveTotalsReads.count - again).toBe(0);
  });

  test("a row stamped beyond what a Date holds is unparsable and never turns the answer into a 500", async () => {
    const rows = archiveRows(5);
    await builtSegment("512", [...rows, { ...archiveRow(6), timestamp: 1e17 }]);
    const { status, body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR));
    expect(status).toBe(200);
    expect(body.summary).toMatchObject(plainSummary(rows));
    expect(body.coverage.unparsableRows).toBe(1);
  });

  test("harness and clientAddress filters normalize like the live filters, and the answer names its attribution", async () => {
    const rows = archiveRows(30);
    await builtSegment("513", rows);
    const all = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 12 * HOUR);
    const { body } = await archiveGet(`${all}&clientAddress=${encodeURIComponent("::ffff:192.0.2.10")}&harness=${encodeURIComponent(" claude_code ")}`);
    expect(body.summary.requests).toBe(rows.filter(row => row.clientAddress === "192.0.2.10" && row.client === "claude_code").length);
    expect(body.summary.requests).toBeGreaterThan(0);
    expect(body.attribution).toBe("per-attempt");
  });

  test("a segment named after its first row still counts an earlier-stamped row appended after it", async () => {
    // The request stamped 13:59 completed after the 14:00:07 row, so the segment is named 14:00:07.
    const at = Date.UTC(2026, 10, 3, 14, 0, 7);
    const rows = [{ ...archiveRow(0), timestamp: at }, { ...archiveRow(1), timestamp: at - 68_000 }];
    const path = writeSegment(archiveDirectory(), "514", jsonl(rows), iso(at).replaceAll(":", "-"));
    const query = window(at - 2 * HOUR, Date.UTC(2026, 10, 3, 14));
    // Not built yet: the name less the append slack still reaches back into the window.
    expect((await archiveGet(query)).body.coverage).toMatchObject({ segments: 1, pending: true });
    await writeArchiveTotals(path);
    expect((await archiveGet(query)).body.summary.requests).toBe(1);
  });

  test("a matching row in a segment's 745th distinct hour is counted or the total is declined, never dropped", async () => {
    const rows = archiveRows(MAX_HOURS_PER_SEGMENT + 1, HOUR);
    await builtSegment("516", rows);
    const last = rows.at(-1)!.timestamp;
    const { body } = await archiveGet(window(last, last + HOUR));
    // The raw-row oracle for this window is one request.
    if (body.complete) expect(body.summary.requests).toBe(1);
    else expect(body.coverage.inexact).toEqual([{ segment: expect.stringContaining("_516-"), reason: "uncounted-rows" }]);
    if (!body.complete) expect(body.summary).toBeNull();
    // A window over hours the segment counted stays exact.
    const early = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR));
    expect(early.body).toMatchObject({ complete: true });
    expect(early.body.summary.requests).toBe(2);
  });

  test("multi-attempt requests past the overlap cap are counted once each or the total is declined", async () => {
    const attempt = (ordinal: number, provider: string) => ({
      ordinal, provider, model: "m", adapter: "openai-responses", status: 200, durationMs: 1, sendCount: 1, recoveryKinds: [],
      usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 },
    });
    // 101 providers give 5,050 distinct pairs, fifty more than a segment records.
    const rows: unknown[] = [];
    for (let left = 0; left < 101; left++) {
      for (let right = left + 1; right < 101; right++) {
        rows.push({
          requestId: `pair-${left}-${right}`, timestamp: ARCHIVE_FIRST_ROW_AT, provider: "combo", model: "c", status: 200, durationMs: 2,
          usageStatus: "reported", usage: { inputTokens: 2, outputTokens: 2 },
          attempts: [attempt(1, `provider-${left}`), attempt(2, `provider-${right}`)],
        });
      }
    }
    expect(rows.length).toBeGreaterThan(MAX_OVERLAPS_PER_SEGMENT);
    await builtSegment("517", rows);
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR));
    // The raw-row oracle counts each request once.
    if (body.complete) expect(body.summary.requests).toBe(rows.length);
    else expect(body.coverage.inexact).toEqual([{ segment: expect.stringContaining("_517-"), reason: "overlap-dropped" }]);
    if (!body.complete) expect(body.summary).toBeNull();
  });

  test("two untimed archive files of the same ledger are reported, neither counted twice nor answered as empty", async () => {
    // A crashed copy and a published segment of the same ledger file can be byte-identical; nothing tells them apart.
    const rows = archiveRows(6);
    const first = await builtSegment("518", rows, "untimed-2026-11-02T00-00-00.000Z");
    const second = await builtSegment("518", rows, "untimed-2026-11-03T00-00-00.000Z");
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR));
    expect(body.complete).toBe(false);
    expect(body.summary).toBeNull();
    expect(body.coverage.ambiguousSegments?.sort()).toEqual([basename(first), basename(second)].sort());
    // The deprecated listing-wide count stays for existing callers; it decides nothing.
    expect(body.coverage.duplicateSegments).toBe(2);
    const elsewhere = await archiveGet(window(ARCHIVE_FIRST_ROW_AT + 20 * 24 * HOUR, ARCHIVE_FIRST_ROW_AT + 21 * 24 * HOUR));
    expect(elsewhere.body.coverage).toMatchObject({ ambiguousSegments: [], duplicateSegments: 2 });
    // Both stay where they are, unread by anything but this answer.
    expect(readdirSync(archiveDirectory()).sort()).toEqual([basename(first), basename(second), basename(archiveTotalsPath(first)), basename(archiveTotalsPath(second))].sort());
  });

  test("totals replaced under the same mtime are read again, and totals of a segment that changed length are not served", async () => {
    const rows = archiveRows(5);
    const path = await builtSegment("519", rows);
    const totalsPath = archiveTotalsPath(path);
    // A whole-second mtime, so the rewrite below can carry exactly the same one.
    const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    utimesSync(totalsPath, mtime, mtime);
    noteArchiveChanged();
    const all = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR);
    expect((await archiveGet(all)).body.summary.requests).toBe(5);
    const totals = JSON.parse(readFileSync(totalsPath, "utf8")) as { buckets: Array<{ requests: number }> };
    for (const bucket of totals.buckets) bucket.requests = 0;
    writeFileSync(totalsPath, JSON.stringify(totals));
    utimesSync(totalsPath, mtime, mtime);
    noteArchiveChanged();
    expect((await archiveGet(all)).body.summary.requests).toBe(0);
    // The segment's name still says its old length, but the file grew: its totals no longer describe it.
    appendFileSync(path, jsonl(archiveRows(1, undefined, 50)));
    noteArchiveChanged();
    const grown = await archiveGet(all);
    expect(grown.body).toMatchObject({ complete: false, summary: null });
  });

  test("rows the totals excluded without a known time make every window they could reach inexact", async () => {
    const [counted] = archiveRows(1);
    const later = counted!.timestamp + 10 * HOUR;
    // A request record without a provider fails the row schema, so its time is never read.
    const { provider: _provider, ...withoutProvider } = { ...archiveRow(1), timestamp: later };
    const path = await builtSegment("520", [counted, withoutProvider]);
    const outside = await archiveGet(window(later, later + HOUR));
    expect(outside.body).toMatchObject({ complete: false, summary: null });
    expect(outside.body.coverage.inexact).toEqual([{ segment: basename(path), reason: "uncounted-rows" }]);
    // A current-version totals file recording an excluded row with no time is read the same way.
    const totalsPath = archiveTotalsPath(path);
    const stored = JSON.parse(readFileSync(totalsPath, "utf8")) as Record<string, unknown>;
    writeFileSync(totalsPath, JSON.stringify({ ...stored, malformedRows: 0, uncounted: { rows: 1, untimedRows: 0, firstAt: null, lastAt: null } }));
    noteArchiveChanged();
    expect((await archiveGet(window(later, later + HOUR))).body).toMatchObject({ complete: false, summary: null });
  });

  test("a lone segment that may be a prefix of the live ledger is reported, whether or not its head is timed", async () => {
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    // Sixty-four blank rows leave the live head without a timed row, so it has no label to compare.
    const [row] = archiveRows(1);
    const untimedHead = `${"\n".repeat(64)}${jsonl([row])}`;
    writeFileSync(usageLogPath(), untimedHead);
    const liveIno = String(statSync(usageLogPath(), { bigint: true }).ino);
    const copy = writeSegment(archiveDirectory(), liveIno, untimedHead, "untimed-2026-11-02T00-00-00.000Z");
    await writeArchiveTotals(copy);
    const all = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR);
    const untimed = await archiveGet(all);
    expect(untimed.body).toMatchObject({ complete: false, summary: null });
    expect(untimed.body.coverage.ambiguousSegments).toEqual([basename(copy)]);
  });

  test("restoring the live ledger's bytes onto a new inode leaves a segment of the same head ambiguous", async () => {
    const rows = archiveRows(5);
    const label = iso(rows[0]!.timestamp).replaceAll(":", "-");
    const segment = await builtSegment("521", rows, label);
    // The live ledger now holds the same rows on another inode, as a restore from backup would.
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(rows));
    noteArchiveChanged();
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR));
    expect(body).toMatchObject({ complete: false, summary: null });
    expect(body.coverage.ambiguousSegments).toEqual([basename(segment)]);
  });

  test("a cached span is never proof once the segment changed: an earlier-hour row appended later is not answered as zero", async () => {
    const day = Date.UTC(2026, 10, 6);
    const late = [{ ...archiveRow(0), timestamp: day + 10 * HOUR }];
    const path = await builtSegment("523", late, iso(day + 10 * HOUR).replaceAll(":", "-"));
    expect((await archiveGet(window(day + 10 * HOUR, day + 11 * HOUR))).body.summary.requests).toBe(1);
    appendFileSync(path, jsonl([{ ...archiveRow(1), timestamp: day + 2 * HOUR }]));
    noteArchiveChanged();
    const early = await archiveGet(window(day + 2 * HOUR, day + 3 * HOUR));
    expect(early.body).toMatchObject({ complete: false, summary: null });
  });

  test("a segment that grew since it was listed is not served its old count, even before the listing is refreshed", async () => {
    const rows = archiveRows(4);
    const path = await builtSegment("524", rows);
    const all = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR);
    expect((await archiveGet(all)).body.summary.requests).toBe(4);
    // No in-process notice: the listing is still within its time to live.
    appendFileSync(path, jsonl([{ ...archiveRow(9), timestamp: rows[0]!.timestamp + 60_000 }]));
    expect((await archiveGet(all)).body).toMatchObject({ complete: false, summary: null });
  });

  test("totals copied from another segment of the same length are not served", async () => {
    const rows = archiveRows(3);
    const one = await builtSegment("525", rows);
    const other = writeSegment(archiveDirectory(), "526", jsonl(rows.map(row => ({ ...row, provider: row.provider === "alpha" ? "omega" : "zeta" }))));
    expect(statSync(other).size).toBe(statSync(one).size);
    writeFileSync(archiveTotalsPath(other), readFileSync(archiveTotalsPath(one)));
    noteArchiveChanged();
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR));
    expect(body).toMatchObject({ complete: false, summary: null });
  });

  test("a totals file whose segment is gone is a missing source, not an empty archive", async () => {
    const rows = archiveRows(3);
    const path = await builtSegment("527", rows);
    rmSync(path);
    noteArchiveChanged();
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 6 * HOUR));
    expect(body).toMatchObject({ complete: false, summary: null });
    expect(body.coverage.missingSegments).toEqual([basename(path)]);
  });

  test("after a restore puts archived rows back in the live ledger, a segment it may duplicate is withheld whatever its label", async () => {
    const day = Date.UTC(2026, 10, 8);
    const hourRows = (hour: number, from: number) => archiveRows(3, 60_000, from).map(row => ({ ...row, timestamp: day + hour * HOUR + (row.timestamp - ARCHIVE_FIRST_ROW_AT) }));
    const [a, b, c] = [hourRows(1, 0), hourRows(2, 10), hourRows(3, 20)];
    await builtSegment("528", a, iso(a[0]!.timestamp).replaceAll(":", "-"));
    const segmentB = await builtSegment("529", b, iso(b[0]!.timestamp).replaceAll(":", "-"));
    // The live ledger restored from a backup taken before either trim: A, then B, then newer rows.
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl([...a, ...b, ...c]));
    noteArchiveChanged();
    const { body } = await archiveGet(window(day + 2 * HOUR, day + 3 * HOUR));
    expect(body).toMatchObject({ complete: false, summary: null });
    expect(body.coverage.ambiguousSegments).toContain(basename(segmentB));
  });

  test("a live ledger restored out of time order is bounded by its earliest row, not its first, so a segment it repeats is withheld", async () => {
    const day = Date.UTC(2026, 10, 9);
    const hourRows = (hour: number, from: number) => archiveRows(3, 60_000, from).map(row => ({ ...row, timestamp: day + hour * HOUR + (row.timestamp - ARCHIVE_FIRST_ROW_AT) }));
    const [a, b, c] = [hourRows(8, 0), hourRows(1, 10), hourRows(12, 20)];
    const segmentB = await builtSegment("531", b, iso(b[0]!.timestamp).replaceAll(":", "-"));
    // Restored as A, B, C: its first row is A at 08:00, but B at 01:00 is in it too.
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl([...a, ...b, ...c]));
    noteArchiveChanged();
    const body = await untilLiveLedgerSince(window(day + HOUR, day + 2 * HOUR), iso(b[0]!.timestamp));
    expect(body).toMatchObject({ complete: false, summary: null });
    expect(body.coverage.ambiguousSegments).toEqual([basename(segmentB)]);
    expect(body.coverage.liveLedgerSince).toBe(iso(b[0]!.timestamp));
  });

  test("a truncation seen only by a passive read still makes the index rebuild when the ledger regrows past it", async () => {
    const day = Date.UTC(2026, 10, 10);
    const at = (hour: number, minute: number) => day + hour * HOUR + minute * 60_000;
    const b = archiveRows(3, 60_000).map((row, index) => ({ ...row, requestId: `b-${index}`, timestamp: at(1, index) }));
    const segmentB = await builtSegment("534", b, iso(b[0]!.timestamp).replaceAll(":", "-"));
    // The head line is rewritten from A (08:00) to B (01:01) at the same length, so every byte the
    // append's 64 KiB boundary digest covers is unchanged.
    const line = (row: object, length: number): string => {
      const bare = JSON.stringify({ ...row, padding: "" });
      return `${JSON.stringify({ ...row, padding: "x".repeat(length - bare.length) })}\n`;
    };
    const headA = line({ ...archiveRow(0), requestId: "a-0", timestamp: at(8, 0) }, 800);
    const headB = line(b[1]!, 800);
    const tail = archiveRows(400, 60_000, 50).map((row, index) => line({ ...row, timestamp: at(12, 0) + index * 1_000 }, 700)).join("");
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), headA + tail);
    const query = window(at(1, 0), at(2, 0));
    expect((await untilLiveLedgerSince(query, iso(at(8, 0)))).coverage.liveLedgerSince).toBe(iso(at(8, 0)));
    // A restarted process: nothing it has observed knows the ledger's earlier length.
    resetUsageRevisionObservationsForTests();
    truncateSync(usageLogPath(), 406);
    await runPassiveRead(() => archiveGet(query));
    writeFileSync(usageLogPath(), headB + tail + line({ ...archiveRow(0), requestId: "appended", timestamp: at(13, 0) }, 700));
    const body = await untilLiveLedgerSince(query, iso(b[1]!.timestamp));
    expect(body.coverage.liveLedgerSince).toBe(iso(b[1]!.timestamp));
    expect(body).toMatchObject({ complete: false, summary: null, coverage: { ambiguousSegments: [basename(segmentB)] } });
  }, 30_000);

  test.each(["candidate", "minimum"] as const)("a truncation a passive %s read sees while the index is locked still makes the index rebuild after it regrows", async (reader) => {
    const day = Date.UTC(2026, 10, 12);
    const at = (hour: number, minute: number) => day + hour * HOUR + minute * 60_000;
    const b = archiveRows(3, 60_000).map((row, index) => ({ ...row, requestId: `b-${index}`, timestamp: at(1, index) }));
    const segmentB = await builtSegment("538", b, iso(b[0]!.timestamp).replaceAll(":", "-"));
    const line = (row: object, length: number): string => {
      const bare = JSON.stringify({ ...row, padding: "" });
      return `${JSON.stringify({ ...row, padding: "x".repeat(length - bare.length) })}\n`;
    };
    const headA = line({ ...archiveRow(0), requestId: "a-0", timestamp: at(8, 0) }, 800);
    const headB = line(b[1]!, 800);
    const tail = archiveRows(400, 60_000, 50).map((row, index) => line({ ...row, timestamp: at(12, 0) + index * 1_000 }, 700)).join("");
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), headA + tail);
    const query = window(at(1, 0), at(2, 0));
    expect((await untilLiveLedgerSince(query, iso(at(8, 0)))).coverage.liveLedgerSince).toBe(iso(at(8, 0)));
    truncateSync(usageLogPath(), 421);
    // Another connection holds the index exclusively, so the passive read cannot read its metadata.
    closeUsageFilterIndexReader();
    const holder = new Database(usageFilterIndexPath(home));
    holder.exec("PRAGMA locking_mode = EXCLUSIVE");
    holder.exec("BEGIN EXCLUSIVE");
    holder.exec("CREATE TABLE IF NOT EXISTS lock_probe (held INTEGER)");
    holder.exec("COMMIT");
    try {
      if (reader === "candidate") {
        expect(await runPassiveRead(() => readUsageFilterCandidatesPassive({ provider: null, model: null, apiKeyId: null }))).toBeNull();
      } else {
        await runPassiveRead(() => archiveGet(query));
      }
    } finally {
      holder.close();
    }
    writeFileSync(usageLogPath(), headB + tail + line({ ...archiveRow(0), requestId: "appended", timestamp: at(13, 0) }, 700));
    const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: null, window: { since: at(1, 0), until: at(2, 0) } });
    let candidates = 0;
    try {
      for (let page = read!.nextPage(); page.length > 0; page = read!.nextPage()) candidates += page.length;
    } finally {
      read?.close();
    }
    expect(candidates).toBe(1);
    const body = await untilLiveLedgerSince(query, iso(b[1]!.timestamp));
    expect(body.coverage.liveLedgerSince).toBe(iso(b[1]!.timestamp));
    expect(body).toMatchObject({ complete: false, summary: null, coverage: { ambiguousSegments: [basename(segmentB)] } });
  }, 30_000);

  test.each([
    ["candidate", "after a successful read"], ["candidate", "as its first read"],
    ["minimum", "after a successful read"], ["minimum", "as its first read"],
  ] as const)("another process's passive %s read of a truncation under the index lock, %s, still makes it rebuild after the ledger regrows", async (reader, variant) => {
    const day = Date.UTC(2026, 10, 13);
    const at = (hour: number, minute: number) => day + hour * HOUR + minute * 60_000;
    const b = archiveRows(3, 60_000).map((row, index) => ({ ...row, requestId: `b-${index}`, timestamp: at(1, index) }));
    const segmentB = await builtSegment("539", b, iso(b[0]!.timestamp).replaceAll(":", "-"));
    const line = (row: object, length: number): string => {
      const bare = JSON.stringify({ ...row, padding: "" });
      return `${JSON.stringify({ ...row, padding: "x".repeat(length - bare.length) })}\n`;
    };
    const headA = line({ ...archiveRow(0), requestId: "a-0", timestamp: at(8, 0) }, 800);
    const headB = line(b[1]!, 800);
    const tail = archiveRows(400, 60_000, 50).map((row, index) => line({ ...row, timestamp: at(12, 0) + index * 1_000 }, 700)).join("");
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), headA + tail);
    const query = window(at(1, 0), at(2, 0));
    expect((await untilLiveLedgerSince(query, iso(at(8, 0)))).coverage.liveLedgerSince).toBe(iso(at(8, 0)));

    // A fresh process, sharing nothing with this one but the files.
    const { ask, close } = indexReaderProcess();
    const passive = reader === "candidate" ? "passive-candidate" : `passive-minimum ${query}`;
    try {
      if (variant === "after a successful read") {
        expect(await ask<Record<string, unknown>>(passive)).toEqual(reader === "candidate" ? { read: true } : { liveLedgerSince: iso(at(8, 0)) });
      }
      truncateSync(usageLogPath(), 421);
      await ask("release-reader");
      const lock = lockIndexExclusively();
      try {
        expect(await ask<Record<string, unknown>>(passive)).toEqual(reader === "candidate" ? { read: false } : { liveLedgerSince: null });
      } finally {
        lock.release();
      }
      writeFileSync(usageLogPath(), headB + tail + line({ ...archiveRow(0), requestId: "appended", timestamp: at(13, 0) }, 700));
      expect(await ask<{ candidates: number }>(`count ${at(1, 0)} ${at(2, 0)}`)).toEqual({ candidates: 1 });
      const body = await ask<TotalsBody>(`archive-until ${query} ${iso(b[1]!.timestamp)}`);
      expect(body.coverage.liveLedgerSince).toBe(iso(b[1]!.timestamp));
      expect(body).toMatchObject({ complete: false, summary: null, coverage: { ambiguousSegments: [basename(segmentB)] } });
    } finally {
      await close();
    }
  }, 60_000);

  test.each([
    ["candidate", "locked"], ["candidate", "readable"], ["minimum", "locked"], ["minimum", "readable"],
  ] as const)("another process that saw a shorter ledger still declines a generation extended past it when a %s read sees a truncation it thinks is growth, with the index %s", async (reader, indexState) => {
    const day = Date.UTC(2026, 10, 14);
    const at = (hour: number, minute: number) => day + hour * HOUR + minute * 60_000;
    const b = archiveRows(3, 60_000).map((row, index) => ({ ...row, requestId: `b-${index}`, timestamp: at(1, index) }));
    const segmentB = await builtSegment("540", b, iso(b[0]!.timestamp).replaceAll(":", "-"));
    const line = (row: object, length: number): string => {
      const bare = JSON.stringify({ ...row, padding: "" });
      return `${JSON.stringify({ ...row, padding: "x".repeat(length - bare.length) })}\n`;
    };
    const headA = line({ ...archiveRow(0), requestId: "a-0", timestamp: at(8, 0) }, 800);
    const headB = line(b[1]!, 800);
    const tail = archiveRows(400, 60_000, 50).map((row, index) => line({ ...row, timestamp: at(12, 0) + index * 1_000 }, 700)).join("");
    const query = window(at(1, 0), at(2, 0));
    // The index starts on a one-row ledger, which the other process reads.
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), headA);
    expect((await untilLiveLedgerSince(query, iso(at(8, 0)))).coverage.liveLedgerSince).toBe(iso(at(8, 0)));
    const { ask, close } = indexReaderProcess();
    const passive = reader === "candidate" ? "passive-candidate" : `passive-minimum ${query}`;
    try {
      expect(await ask<Record<string, unknown>>(passive)).toEqual(reader === "candidate" ? { read: true } : { liveLedgerSince: iso(at(8, 0)) });
      // This process appends, and the same generation is extended past what the other one saw.
      appendFileSync(usageLogPath(), tail);
      expect((await untilLiveLedgerSince(query, iso(at(8, 0)))).coverage.liveLedgerSince).toBe(iso(at(8, 0)));
      // Truncated to a length above the other process's last sight of the file but below the index.
      truncateSync(usageLogPath(), Buffer.byteLength(headA) + 42);
      if (indexState === "locked") await ask("release-reader");
      const lock = indexState === "locked" ? lockIndexExclusively() : null;
      try {
        await ask(passive);
      } finally {
        lock?.release();
      }
      writeFileSync(usageLogPath(), headB + tail + line({ ...archiveRow(0), requestId: "appended", timestamp: at(13, 0) }, 700));
      expect(await ask<{ candidates: number }>(`count ${at(1, 0)} ${at(2, 0)}`)).toEqual({ candidates: 1 });
      const body = await ask<TotalsBody>(`archive-until ${query} ${iso(b[1]!.timestamp)}`);
      expect(body.coverage.liveLedgerSince).toBe(iso(b[1]!.timestamp));
      expect(body).toMatchObject({ complete: false, summary: null, coverage: { ambiguousSegments: [basename(segmentB)] } });
    } finally {
      await close();
    }
  }, 60_000);

  test("passive reads of a stable truncated ledger do not keep its rebuild from publishing, and a second truncation during it still does", async () => {
    const rows = archiveRows(40, 60_000).map(row => ({ ...row, timestamp: row.timestamp + 10 * 24 * HOUR }));
    // A segment in the window, which each read withholds while the live minimum is unverified.
    await builtSegment("536", archiveRows(3, 60_000));
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(rows));
    const query = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR);
    expect((await untilLiveLedgerSince(query, iso(rows[0]!.timestamp))).coverage.liveLedgerSince).toBe(iso(rows[0]!.timestamp));
    const published: string[] = [];
    const staged: string[] = [];
    setUsageFilterIndexTestHooksForTests({
      // Every rebuild meets passive reads of the same shortened ledger before it publishes.
      beforePublish: async ({ stagedGeneration }) => {
        staged.push(stagedGeneration);
        for (let read = 0; read < 3; read += 1) await runPassiveRead(() => archiveGet(query));
      },
      afterPublish: ({ generation }) => { published.push(generation); },
    });
    writeFileSync(usageLogPath(), jsonl(rows.slice(30)));
    const settled = await untilLiveLedgerSince(query, iso(rows[30]!.timestamp));
    expect(settled.coverage.liveLedgerSince).toBe(iso(rows[30]!.timestamp));
    expect(published).toEqual(staged.slice(-1));

    // A real truncation while the next rebuild is staged retires that staging; the retry publishes.
    published.length = 0;
    staged.length = 0;
    let truncatedDuringBuild = false;
    setUsageFilterIndexTestHooksForTests({
      beforePublish: async ({ stagedGeneration }) => {
        staged.push(stagedGeneration);
        if (!truncatedDuringBuild) {
          truncatedDuringBuild = true;
          writeFileSync(usageLogPath(), jsonl(rows.slice(35)));
        }
        await runPassiveRead(() => archiveGet(query));
      },
      afterPublish: ({ generation }) => { published.push(generation); },
    });
    writeFileSync(usageLogPath(), jsonl(rows.slice(32)));
    const twice = await untilLiveLedgerSince(query, iso(rows[35]!.timestamp));
    expect(twice.coverage.liveLedgerSince).toBe(iso(rows[35]!.timestamp));
    expect(staged.length).toBeGreaterThan(1);
    expect(published).not.toContain(staged[0]);
    expect(published).toHaveLength(1);
  }, 40_000);

  test("appends seen by passive reads after a truncation do not keep the rebuild of the captured prefix from publishing", async () => {
    const rows = archiveRows(40, 60_000).map(row => ({ ...row, timestamp: row.timestamp + 10 * 24 * HOUR }));
    await builtSegment("537", archiveRows(3, 60_000));
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(rows));
    const query = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR);
    expect((await untilLiveLedgerSince(query, iso(rows[0]!.timestamp))).coverage.liveLedgerSince).toBe(iso(rows[0]!.timestamp));
    const published: string[] = [];
    const staged: string[] = [];
    let appended = 0;
    setUsageFilterIndexTestHooksForTests({
      // Traffic while each rebuild is staged: a row appended, then a passive read, three times. Every
      // revision stays shorter than the one the old generation indexed. An append's publish, which
      // keeps its generation, meets none, so the ledger can settle once the rebuild has published.
      beforePublish: async ({ stagedGeneration, publishedGeneration }) => {
        if (stagedGeneration === publishedGeneration) return;
        staged.push(stagedGeneration);
        for (let read = 0; read < 3; read += 1) {
          appendFileSync(usageLogPath(), jsonl([{ ...rows[30 + (appended++ % 10)]!, requestId: `traffic-${appended}` }]));
          await runPassiveRead(() => archiveGet(query));
        }
      },
      afterPublish: ({ generation }) => { published.push(generation); },
    });
    writeFileSync(usageLogPath(), jsonl(rows.slice(5, 15)));
    const settled = await untilLiveLedgerSince(query, iso(rows[5]!.timestamp));
    expect(settled.coverage.liveLedgerSince).toBe(iso(rows[5]!.timestamp));
    // The first staging, of the captured prefix, published.
    expect(published[0]).toBe(staged[0]);
    expect(staged).toHaveLength(1);
  }, 40_000);

  test("while the live ledger's earliest row is unverified the archive withholds, and once the index catches up the same window answers exactly", async () => {
    // The 2026-11-24 window from the archive, while usage.jsonl holds 2026-11-25 onward and the
    // filter index has not ingested it yet.
    const archived = archiveRows(4, 60_000).map(row => ({ ...row, timestamp: Date.UTC(2026, 10, 24, 10) + (row.timestamp - ARCHIVE_FIRST_ROW_AT) }));
    const segment = await builtSegment("532", archived, iso(archived[0]!.timestamp).replaceAll(":", "-"));
    const padding = "x".repeat(2_000);
    const live = archiveRows(4_500, 1_000, 100).map(row => ({ ...row, timestamp: Date.UTC(2026, 10, 25) + (row.timestamp - ARCHIVE_FIRST_ROW_AT), padding }));
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(live));
    expect(statSync(usageLogPath()).size).toBeGreaterThan(8 * 1024 * 1024);
    const day = window(Date.UTC(2026, 10, 24), Date.UTC(2026, 10, 25));
    const cold = (await archiveGet(day)).body;
    expect(cold).toMatchObject({ complete: false, summary: null, coverage: { liveLedgerSince: null } });
    expect(cold.coverage.ambiguousSegments).toEqual([basename(segment)]);
    let warm = cold;
    for (const started = Date.now(); !warm.complete && Date.now() - started < 60_000; warm = (await archiveGet(day)).body) await Bun.sleep(50);
    expect(warm).toMatchObject({ complete: true, coverage: { ambiguousSegments: [], liveLedgerSince: iso(live[0]!.timestamp) } });
    expect(warm.summary).toEqual(expect.objectContaining(plainSummary(archived)));
  }, 90_000);

  test.each([
    ["names another segment", (totals: Record<string, unknown>) => ({ ...totals, segment: "2026-01-01T00-00-00.000Z_1-1.jsonl" })],
    ["is an unsupported version", (totals: Record<string, unknown>) => ({ ...totals, version: 3 })],
    ["counts rows but has no first row time", (totals: Record<string, unknown>) => ({ ...totals, firstRowAt: null })],
    ["has its first row after its last", (totals: Record<string, unknown>) => ({ ...totals, firstRowAt: totals.lastRowAt, lastRowAt: totals.firstRowAt })],
    ["records an empty span beside counted buckets", (totals: Record<string, unknown>) => ({ ...totals, rows: 0, firstRowAt: null, lastRowAt: null })],
    ["places its span outside its bucket and offset hours", (totals: Record<string, unknown>) => ({
      ...totals, firstRowAt: (totals.firstRowAt as number) + 48 * HOUR, lastRowAt: (totals.lastRowAt as number) + 48 * HOUR,
    })],
    ...((): Array<[string, (totals: Record<string, unknown>) => Record<string, unknown>]> => {
      // Five days after the fixture's rows: the window every case below asks about.
      const later = ARCHIVE_FIRST_ROW_AT + 5 * 24 * HOUR;
      return [
        ["records an excluded row whose times are reversed", totals => ({
          ...totals, unparsableRows: 1, uncounted: { rows: 1, untimedRows: 0, firstAt: later + 2 * HOUR, lastAt: later - 2 * HOUR },
        })],
        ["records excluded-row times with no excluded row", totals => ({
          ...totals, uncounted: { rows: 0, untimedRows: 0, firstAt: later, lastAt: later },
        })],
        ["counts unparsable rows that no exclusion explains", totals => ({ ...totals, unparsableRows: 3 })],
        ["records one timed excluded row at two different times", totals => ({
          ...totals, unparsableRows: 1, uncounted: { rows: 1, untimedRows: 0, firstAt: later - 3 * HOUR, lastAt: later - 2 * HOUR },
        })],
        ["counts a fractional excluded row", totals => ({
          ...totals, unparsableRows: 0.5, uncounted: { rows: 0.5, untimedRows: 0, firstAt: later - 2 * HOUR, lastAt: later - 2 * HOUR },
        })],
      ];
    })(),
  ])("a totals file left without its segment that %s cannot rule a window out", async (_label, alter) => {
    const rows = archiveRows(3);
    const path = await builtSegment("530", rows);
    const totalsPath = archiveTotalsPath(path);
    writeFileSync(totalsPath, JSON.stringify(alter(JSON.parse(readFileSync(totalsPath, "utf8")) as Record<string, unknown>)));
    rmSync(path);
    noteArchiveChanged();
    // The span it records lies days before this window, but nothing vouches for that span.
    const later = ARCHIVE_FIRST_ROW_AT + 5 * 24 * HOUR;
    const { body } = await archiveGet(window(later, later + HOUR));
    expect(body).toMatchObject({ complete: false, summary: null });
    expect(body.coverage.missingSegments).toEqual([basename(path)]);
    const rowsRead = await rowsGet(window(later, later + HOUR));
    expect(rowsRead.body).toMatchObject({ incomplete: true, coverage: { missingSegments: [basename(path)] } });
  });

  test("a totals file left without its segment whose one excluded row lies outside the window still rules that window out", async () => {
    const path = await builtSegment("535", archiveRows(3));
    const totalsPath = archiveTotalsPath(path);
    const later = ARCHIVE_FIRST_ROW_AT + 5 * 24 * HOUR;
    const totals = JSON.parse(readFileSync(totalsPath, "utf8")) as Record<string, unknown>;
    writeFileSync(totalsPath, JSON.stringify({
      ...totals, unparsableRows: 1, uncounted: { rows: 1, untimedRows: 0, firstAt: later - 2 * HOUR, lastAt: later - 2 * HOUR },
    }));
    rmSync(path);
    noteArchiveChanged();
    expect((await archiveGet(window(later, later + HOUR))).body.coverage.missingSegments).toEqual([]);
    expect((await rowsGet(window(later, later + HOUR))).body.coverage.missingSegments).toEqual([]);
    // The window holding that row is the one it cannot rule out.
    expect((await archiveGet(window(later - 2 * HOUR, later - HOUR))).body.coverage.missingSegments).toEqual([basename(path)]);
  });

  test("a counted segment whose totals place its span outside its bucket hours is not answered from them", async () => {
    const rows = archiveRows(3);
    const path = await builtSegment("533", rows);
    const totalsPath = archiveTotalsPath(path);
    const totals = JSON.parse(readFileSync(totalsPath, "utf8")) as { firstRowAt: number; lastRowAt: number };
    // Two days later than every bucket: the span alone would skip the window that holds the rows.
    writeFileSync(totalsPath, JSON.stringify({ ...totals, firstRowAt: totals.firstRowAt + 48 * HOUR, lastRowAt: totals.lastRowAt + 48 * HOUR }));
    noteArchiveChanged();
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR));
    expect(body).toMatchObject({ complete: false, summary: null });
  });

  test("coverage reports the per-segment caps, so a caller knows a breakdown may fold keys", async () => {
    const rows = Array.from({ length: 1_010 }, (_, index) => ({ ...archiveRow(0, 0), requestId: `cap-${index}`, clientHost: `host-${index}` }));
    await builtSegment("515", rows);
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR));
    expect(body.coverage).toMatchObject({ capped: true, foldedRows: 0, overflowRows: { clientHost: 10 } });
    expect(body.summary.requests).toBe(1_010);
  });

  test("a breakdown with thousands of keys still returns its top 200 in order", async () => {
    const rows = Array.from({ length: 2_500 }, (_, index) => ({ ...archiveRow(0, 0), requestId: `many-${index}`, model: `model-${index % 900}` }));
    await builtSegment("517", rows);
    const { body } = await archiveGet(window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + HOUR));
    expect(body.byModel.rows).toHaveLength(200);
    expect(body.byModel.truncated).toBe(700);
    const counts = body.byModel.rows.map(row => row.requests);
    expect(counts).toEqual([...counts].sort((left, right) => right - left));
    expect(counts[0]).toBe(3);
  });

  test("the live head is read again after an archive write, so a segment stops looking like its prefix once the head moves on", async () => {
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    const old = archiveRows(5);
    writeFileSync(usageLogPath(), jsonl(old));
    const all = window(ARCHIVE_FIRST_ROW_AT, ARCHIVE_FIRST_ROW_AT + 24 * HOUR);
    await builtSegment("522", old, iso(old[0]!.timestamp).replaceAll(":", "-"));
    // While the ledger starts with those rows, the segment may be a copy of them: reported, not counted.
    const whileHead = (await archiveGet(all)).body;
    expect(whileHead).toMatchObject({ complete: false, summary: null });
    expect(whileHead.coverage.ambiguousSegments).toEqual([expect.stringContaining("_522-")]);
    // The ledger now starts later, on the same file: its head no longer names the segment, which counts.
    const later = archiveRows(2, undefined, 50);
    writeFileSync(usageLogPath(), jsonl(later));
    noteArchiveChanged();
    expect((await untilLiveLedgerSince(all, iso(later[0]!.timestamp))).summary.requests).toBe(5);
  });
});
