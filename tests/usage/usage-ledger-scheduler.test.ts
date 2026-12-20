import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as archiveQuery from "../../src/usage/archive-query";
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { readArchiveListing } from "../../src/usage/archive-query";
import { appendFencedLedgerRow, deactivateFencedLedgerAppends, freezeLedgerAppends, heldLedgerAppends, heldLedgerAppendsDrained, resumeLedgerAppends } from "../../src/usage/ledger-append";
import { openLedgerSuccessor, setLedgerWriteStepForTests } from "../../src/usage/ledger-append-io";
import { inferenceRefused } from "../../src/server/lifecycle";
import { catalogReadRetryable, queueCatalogTotals } from "../../src/usage/archive-catalog-entries";
import type { LedgerTrimTestOptions } from "../../src/usage/ledger-retention";
import type { RetentionReply, RetentionRequest } from "../../src/usage/ledger-retention-protocol";
import { setCatalogTotalsAdmitted, setUsageLedgerAdmissionStatus, usageLedgerAdmissionStatus, usageLedgerUnderPressure } from "../../src/usage/ledger-admission";
import { settleLedgerTrim } from "../../src/usage/ledger-retention";
import { MIN_USAGE_LEDGER_MAX_BYTES } from "../../src/usage/retention-contract";
import { appendUsageEntry } from "../../src/usage/log";
import {
  setUsageLedgerRetention, setUsageLedgerStartupTestOptions, startUsageLedgerRetention, stopUsageLedgerRetention, usageLedgerRetentionStatus,
} from "../../src/server/usage-ledger-retention";
import { stopArchiveTotalsStartupBuild } from "../../src/server/usage-archive-totals-schedule";
import { TrimHome, row, testWorker, trimDescribe } from "../helpers/trim-home";

const LIMIT = MIN_USAGE_LEDGER_MAX_BYTES;
const OWNER_CHILD = join(import.meta.dir, "..", "helpers", "spend-ledger-owner-child.ts");
const fixture = new TrimHome();
/** Short delays: the scheduler's real ones are seconds and minutes. */
const FAST = { tickMs: 20, retryDelaysMs: [150], jitterRatio: 0, expiryFirstMs: 3_600_000 };

beforeEach(() => fixture.setup());
afterEach(async () => {
  setLedgerWriteStepForTests(null);
  await stopUsageLedgerRetention();
  stopArchiveTotalsStartupBuild();
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  setUsageLedgerAdmissionStatus("ready");
  setUsageLedgerStartupTestOptions(undefined);
  for (const suffix of [".startup-gate", ".startup-spawned", ".command-gate", ".command-seen", ".expiry-hold", ".expiry-held", ".expiry-go", ".expiry-fail"]) rmSync(`${fixture.home}${suffix}`, { force: true });
  fixture.teardown();
});

/** A ledger of exactly `total` bytes of 1 KiB rows, the last one padded to land on it. */
function ledgerOf(total: number): Buffer {
  const rows: string[] = [];
  let length = 0;
  for (let index = 0; total - length > 2_200; index += 1) { const line = row(`r${index}`); rows.push(line); length += line.length; }
  const base = row("last", 0).length;
  const remaining = total - length;
  expect(remaining).toBeGreaterThanOrEqual(base);
  rows.push(row("last", remaining - base));
  const bytes = Buffer.from(rows.join(""));
  expect(bytes.length).toBe(total);
  return bytes;
}

async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(usageLedgerRetentionStatus())} sent=${sent.join(",")}`);
    await Bun.sleep(10);
  }
}

function startOwner(limit: number | undefined, spawn: () => Worker = testWorker, timing: Record<string, unknown> = FAST, more: Partial<LedgerTrimTestOptions> = {}): void {
  setUsageLedgerStartupTestOptions({ spawn, ...more }, timing);
  startUsageLedgerRetention(fixture.home, limit);
}

/** Every command the scheduler sends to a worker, in order, from the real workers it spawns. */
const sent: string[] = [];
beforeEach(() => { sent.length = 0; });
function recording(make: (index: number) => Worker = () => testWorker(), swallow: (command: RetentionRequest) => boolean = () => false): () => Worker {
  let spawned = 0;
  return () => {
    const worker = make(++spawned);
    const post = worker.postMessage.bind(worker);
    worker.postMessage = ((command: RetentionRequest) => { sent.push(command.type); if (!swallow(command)) post(command); }) as Worker["postMessage"];
    return worker;
  };
}
/** Lose only a proved publication's acknowledgement, then hold its real resolution reply until released. */
function lostPublication() {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let lost = false;
  const spawn = recording(() => {
    const worker = testWorker();
    const listen = worker.addEventListener.bind(worker);
    worker.addEventListener = ((kind: string, handler: (event: MessageEvent<RetentionReply>) => void, options?: unknown) => {
      if (kind !== "message") return listen(kind, handler as never, options as never);
      return listen(kind, event => {
        const reply: RetentionReply = event.data;
        if (reply.type === "finalized" && reply.outcome.kind === "published" && !lost) {
          lost = true;
          worker.dispatchEvent(new Event("error"));
        } else if (reply.type === "resolved" && lost) {
          held.resolve();
          void release.promise.then(() => handler(event));
        } else handler(event);
      }, options as never);
    }) as Worker["addEventListener"];
    return worker;
  });
  return { spawn, held: held.promise, release: release.resolve };
}
const heldTrimWorker = (): Worker => new Worker(new URL("../helpers/gated-command-worker.ts", import.meta.url).href, { env: { ...process.env } });
const expiryWorker = (): Worker => new Worker(new URL("../helpers/expiry-gated-worker.ts", import.meta.url).href, { env: { ...process.env } });
const touch = (suffix: string): void => writeFileSync(`${fixture.home}${suffix}`, "");
const idle = (): boolean => usageLedgerRetentionStatus().phase === "idle";
const append = (id: string): void => appendUsageEntry({ requestId: id, timestamp: Date.now(), provider: "mock", model: "m", status: 200, durationMs: 1 });
/** Segment bytes in the order the cuts were published. */
/** The archive listing, asked again while a cut or a deletion makes the catalog busy: that refusal is the reader's retry. */
async function listed(): Promise<Awaited<ReturnType<typeof readArchiveListing>>> {
  for (;;) {
    try {
      return await readArchiveListing(fixture.home);
    } catch (error) {
      if (!catalogReadRetryable(error)) throw error;
      await Bun.sleep(10);
    }
  }
}

async function segmentBytes(): Promise<Buffer[]> {
  const { segments } = await listed();
  return segments
    .filter(entry => entry.catalog)
    .sort((a, b) => a.catalog!.raw.epoch - b.catalog!.raw.epoch)
    .map(entry => entry.compressed ? gunzipSync(readFileSync(entry.path)) : readFileSync(entry.path));
}
/** A second process takes the lease only once every reference in this one is gone. */
async function secondProcessAcquires(): Promise<string> {
  const child = Bun.spawn([process.execPath, OWNER_CHILD], {
    env: { ...process.env, OPENCODEX_HOME: fixture.home, OCX_SPEND_OWNER_CHILD: "{}" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return (JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { status: string }).status;
}

trimDescribe("usage ledger trim scheduler", () => {
  test("a ledger at its limit is left whole; one row over it is replaced by a suffix of at most the target ratio and the archive holds the rest", async () => {
    const original = ledgerOf(LIMIT);
    writeFileSync(fixture.ledger, original);
    startOwner(LIMIT);
    await until(idle, "startup");
    await Bun.sleep(200);

    expect(readFileSync(fixture.ledger).equals(original)).toBe(true);
    expect(fixture.prefixFiles()).toEqual([]);
    expect(usageLedgerRetentionStatus()).toMatchObject({ enforcement: "active", phase: "idle", publicationEpoch: 0 });

    append("over");
    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && idle(), "the first cut");

    const live = readFileSync(fixture.ledger);
    expect(live.length).toBeLessThanOrEqual(Math.floor(LIMIT * 0.5));
    const segments = await segmentBytes();
    expect(segments).toHaveLength(1);
    const whole = Buffer.concat([...segments, live]);
    expect(whole.subarray(0, original.length).equals(original)).toBe(true);
    expect(whole.subarray(original.length).toString()).toContain('"requestId":"over"');
    const status = usageLedgerRetentionStatus();
    expect(status).toMatchObject({ enforcement: "active", phase: "idle", publicationEpoch: 1 });
    expect(status.lastTrim).toBeDefined();
    expect(status.lastTrim!.sourceBytes).toBe(status.lastTrim!.archivedBytes + status.lastTrim!.liveBytes);
    expect(status.lastTrim!.archivedBytes).toBe(segments[0]!.length);
    expect(status.journal).toEqual({ rows: 0, bytes: 0, lost: false });
    expect(status.archiveDisk).toBeDefined();
  });

  test("a ledger several caps over its limit is cut in more than one segment, none larger than the cap, and ends under the limit", async () => {
    // A tenth of this ledger exceeds the cap; even the first cut must be sized by the cap itself.
    const cap = 128 * 1024;
    const original = ledgerOf(LIMIT + 11 * cap);
    writeFileSync(fixture.ledger, original);
    const finalCut = Promise.withResolvers<void>();
    startOwner(LIMIT, () => {
      const worker = testWorker();
      worker.addEventListener("message", ({ data }: MessageEvent<RetentionReply>) => {
        if (data.type === "finalized" && data.outcome.kind === "published" && data.outcome.successorBytes <= LIMIT) finalCut.resolve();
      });
      return worker;
    }, { ...FAST, prefixCapBytes: cap });
    await finalCut.promise;
    await until(() => (usageLedgerRetentionStatus().publicationEpoch ?? 0) >= 2 && idle() && statSync(fixture.ledger).size <= LIMIT, "the final cut to settle");

    const segments = await segmentBytes();
    expect(segments.length).toBeGreaterThan(10);
    for (const segment of segments) expect(segment.length).toBeLessThanOrEqual(cap + 2_200); // a cut ends at the next row boundary: one row past the cap
    expect(Buffer.concat([...segments, readFileSync(fixture.ledger)]).equals(original)).toBe(true);
  }, 60_000);

  test("a deferral leaves the bytes intact, reports its reason, and the trim is retried at the scheduled opportunity", async () => {
    const original = ledgerOf(LIMIT + 4_000);
    writeFileSync(fixture.ledger, original);
    let spawns = 0;
    // The first trim's worker is gone before it answers, so the attempt defers; later workers are real.
    const spawn = (): Worker => (++spawns === 2
      ? new Worker(URL.createObjectURL(new Blob(["self.close();"], { type: "text/javascript" })))
      : testWorker());
    startOwner(LIMIT, spawn);
    await until(() => usageLedgerRetentionStatus().enforcement === "deferred", "the deferral", 10_000);

    expect(usageLedgerRetentionStatus().reason).toBe("worker-failed");
    expect(readFileSync(fixture.ledger).equals(original)).toBe(true);
    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && idle(), "the retry");
    expect(Buffer.concat([...(await segmentBytes()), readFileSync(fixture.ledger)]).equals(original)).toBe(true);
  });

  test("clearing the limit on a bound home pauses trims and keeps the binding and the archive readable; setting one on an unbound home defers to the next start", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT + 4_000));
    startOwner(LIMIT);
    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && idle(), "the first cut");
    const archived = await segmentBytes();

    expect(usageLedgerRetentionStatus().expiry?.nextAtMs).toBeGreaterThan(Date.now());

    setUsageLedgerRetention(undefined);
    expect(usageLedgerRetentionStatus()).toMatchObject({ enforcement: "paused", phase: "idle" });
    expect(usageLedgerRetentionStatus()).not.toHaveProperty("expiry");
    appendFileSync(fixture.ledger, ledgerOf(LIMIT * 2));
    append("after-clear");
    await Bun.sleep(300);

    expect(await segmentBytes()).toEqual(archived);
    expect(usageLedgerRetentionStatus().publicationEpoch).toBe(1);
    expect(existsSync(join(fixture.home, "usage-store.json"))).toBe(true);
    expect((await listed()).segments).toHaveLength(1);
  });

  test("expiry runs once after startup proof and, with nothing due, is next scheduled a day later", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 4_000));
    startOwner(LIMIT, testWorker, { ...FAST, expiryFirstMs: 50 });
    await until(() => (usageLedgerRetentionStatus().expiry?.nextAtMs ?? 0) > Date.now() + 23 * 3_600_000, "the day-later schedule");
    expect(usageLedgerRetentionStatus().expiry?.deferredReason).toBeUndefined();
  });

  test("a limit set on a home that was never bound is saved, reported deferred, and creates no binding", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT + 4_000));
    startOwner(undefined);
    expect(usageLedgerAdmissionStatus()).toBe("ready");
    setUsageLedgerRetention(LIMIT);

    expect(usageLedgerRetentionStatus()).toMatchObject({ maxBytes: LIMIT, enforcement: "deferred", reason: "restart-required" });
    await Bun.sleep(200);
    expect(existsSync(join(fixture.home, "usage-store.json"))).toBe(false);
    expect(readdirSync(fixture.archiveDir)).toEqual([]);
  });

  test("a stop while a trim is running exits the worker, frees the lease, and leaves the old ledger or its successor, never a mix", async () => {
    const original = ledgerOf(LIMIT);
    writeFileSync(fixture.ledger, original);
    let spawns = 0;
    // Startup runs on a real worker; the trim's worker is held at its first command until the stop releases it.
    const held = (): Worker => new Worker(new URL("../helpers/gated-startup-worker.ts", import.meta.url).href, { env: { ...process.env } });
    startOwner(LIMIT, () => (++spawns === 1 ? testWorker() : held()));
    await until(idle, "startup");
    append("crossing");
    await until(() => existsSync(`${fixture.home}.startup-spawned`), "the trim's worker");
    const beforeStop = readFileSync(fixture.ledger);

    expect(await stopUsageLedgerRetention()).toBe(true);
    fixture.lease?.release();
    fixture.lease = undefined;

    expect(await secondProcessAcquires()).toBe("acquired");
    expect(readFileSync(fixture.ledger).equals(beforeStop)).toBe(true);
    expect(fixture.prefixFiles()).toEqual([]);
  });

  test("clearing the limit while a trim is running lets that trim finish: the ledger is the successor and appends resume", async () => {
    const original = ledgerOf(LIMIT);
    writeFileSync(fixture.ledger, original);
    startOwner(LIMIT, recording(index => (index === 1 ? testWorker() : heldTrimWorker())));
    await until(idle, "startup");
    append("crossing");
    await until(() => existsSync(`${fixture.home}.command-seen`), "the trim's worker");

    setUsageLedgerRetention(undefined);
    touch(".command-gate");
    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && idle(), "the trim to finish");

    const whole = Buffer.concat([...(await segmentBytes()), readFileSync(fixture.ledger)]);
    expect(whole.subarray(0, original.length).equals(original)).toBe(true);
    expect(whole.subarray(original.length).toString()).toContain('"requestId":"crossing"');
    append("after");
    await until(() => readFileSync(fixture.ledger).toString().includes('"requestId":"after"'), "post-trim row");
    expect(usageLedgerRetentionStatus().enforcement).toBe("paused");
  });

  /** Publish the requested number of segments and give the expiry worker a clock after their retention window. */
  async function dueSegments(more: Record<string, unknown> = {}, count = 2): Promise<string[]> {
    const DAY = 86_400_000;
    const clock = { wallMs: () => Date.now() + 40 * DAY, monotonicMs: () => performance.now() };
    const prefixCapBytes = 600 * 1024;
    writeFileSync(fixture.ledger, ledgerOf(2_000_000 + (count - 2) * prefixCapBytes));
    // No pass may run while the cuts are made; the test starts the first one itself. A segment whose direct totals build found the
    // worker busy with the second cut is built by the ordinary pass, so that pass runs at a short interval here.
    passTiming = { ...FAST, prefixCapBytes, totalsStartupDelayMs: 100, totalsIntervalMs: 100, ...more };
    const spawn = recording(() => expiryWorker());
    passOptions = { spawn, clock };
    startOwner(LIMIT, spawn, passTiming, { clock });
    await until(() => (usageLedgerRetentionStatus().publicationEpoch ?? 0) >= count && idle(), "all cuts");
    await until(async () => (await listed()).segments.every(entry => entry.catalog?.totals !== undefined), "totals", 60_000);
    const both = (await listed()).segments.map(entry => entry.path);
    expect(both).toHaveLength(count);
    return both;
  }
  let passTiming: Record<string, unknown> = FAST;
  let passOptions: LedgerTrimTestOptions = {};

  test("expiry continues a capped backlog at the first retry interval, then checks the empty archive the next day", async () => {
    const paths = await dueSegments({}, 5);
    const liveBefore = readFileSync(fixture.ledger);
    expect(await stopUsageLedgerRetention()).toBe(true);
    deactivateFencedLedgerAppends();

    const day = 86_400_000;
    const firstMs = 50;
    const followupMs = 60_000;
    let now = Date.now();
    startOwner(LIMIT, testWorker, {
      ...FAST, expiryFirstMs: firstMs, expiryRetryMs: [followupMs], maxSleepMs: FAST.tickMs, nowMs: () => now,
    }, { clock: passOptions.clock });
    const next = (): number | undefined => usageLedgerRetentionStatus().expiry?.nextAtMs;
    await until(() => next() === now + firstMs, "the initial expiry timer");
    now += firstMs;
    await until(async () => (await listed()).segments.length === 1 && (next() ?? 0) > now, "the first bounded pass");
    expect(paths.filter(path => existsSync(path))).toHaveLength(1);
    expect(next()).toBe(now + followupMs);

    now += followupMs;
    await until(async () => (await listed()).segments.length === 0 && (next() ?? 0) > now, "the follow-up expiry pass");
    expect(next()).toBe(now + day);
    expect(paths.some(path => existsSync(path))).toBe(false);
    expect(readFileSync(fixture.ledger)).toEqual(liveBefore);
  }, 120_000);

  /** The first pass after the limit is set again, held at `step`. A pass that finds the worker busy with a totals build is retried at once, not a minute later. */
  async function holdNextPass(step: string): Promise<void> {
    setUsageLedgerStartupTestOptions(passOptions, { expiryRetryMs: [50], ...passTiming, expiryFirstMs: 50 });
    setUsageLedgerRetention(undefined);
    writeFileSync(`${fixture.home}.expiry-hold`, step);
    setUsageLedgerRetention(LIMIT);
    await until(() => existsSync(`${fixture.home}.expiry-held`), `the pass held at ${step}`, 60_000);
  }

  test("clearing the limit between two due retirements leaves the second segment in the catalog and on disk", async () => {
    const both = await dueSegments();
    await holdNextPass("slot-cleared");
    setUsageLedgerRetention(undefined);
    touch(".expiry-go");
    await settleLedgerTrim();

    const remaining = (await listed()).segments.map(entry => entry.path);
    expect(remaining).toHaveLength(1);
    expect(existsSync(remaining[0]!)).toBe(true);
    expect(both.filter(path => !remaining.includes(path)).every(path => !existsSync(path))).toBe(true);
  }, 120_000);

  test("clearing the limit after a candidate was verified and before its retirement is written retires nothing", async () => {
    const both = await dueSegments();
    await holdNextPass("verified");
    setUsageLedgerRetention(undefined);
    touch(".expiry-go");
    await settleLedgerTrim();

    expect((await listed()).segments.map(entry => entry.path).sort()).toEqual([...both].sort());
    expect(both.every(path => existsSync(path))).toBe(true);
  }, 120_000);

  test("a retirement recorded before a stop is finished at the next start although the limit is cleared, and a second due segment is untouched", async () => {
    const both = await dueSegments();
    await holdNextPass("retired");
    const stopping = stopUsageLedgerRetention();
    touch(".expiry-go");
    await stopping;
    deactivateFencedLedgerAppends();
    for (const suffix of [".expiry-hold", ".expiry-held", ".expiry-go"]) rmSync(`${fixture.home}${suffix}`, { force: true });
    expect(both.every(path => existsSync(path))).toBe(true);

    startOwner(undefined, expiryWorker, FAST, { clock: { wallMs: () => Date.now() + 40 * 86_400_000, monotonicMs: () => performance.now() } });
    await until(async () => both.filter(path => !existsSync(path)).length === 1, "the recorded deletion to finish");
    const remaining = (await listed()).segments.map(entry => entry.path);
    expect(existsSync(remaining[0]!)).toBe(true);
    expect(both.filter(path => !remaining.includes(path)).every(path => !existsSync(path))).toBe(true);
    expect(usageLedgerRetentionStatus().enforcement).toBe("paused");
  }, 120_000);

  test("a trim whose reply is lost after publication is resolved before expiry may run", async () => {
    const original = ledgerOf(LIMIT);
    writeFileSync(fixture.ledger, original);
    const fault = lostPublication();
    let now = Date.now();
    startOwner(LIMIT, fault.spawn, { ...FAST, tickMs: 0, nowMs: () => now, maxSleepMs: FAST.tickMs });
    await until(idle, "startup");
    append("crossing");
    await fault.held;
    try {
      const due = usageLedgerRetentionStatus().expiry?.nextAtMs;
      expect(due).toBeGreaterThan(now);
      now = due!;
      await until(() => usageLedgerRetentionStatus().expiry?.nextAtMs === undefined, "the expiry to come due");
      expect(usageLedgerRetentionStatus()).toMatchObject({ phase: "resolving" });
      expect(usageLedgerRetentionStatus().expiry?.deferredReason).toBeUndefined();
      expect(sent).not.toContain("expire-archive");
    } finally { fault.release(); }

    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && sent.includes("expire-archive"), "resolution, then expiry");
    expect(sent.indexOf("expire-archive")).toBeGreaterThan(sent.indexOf("resolve"));
    expect(usageLedgerRetentionStatus().lastTrim).toBeUndefined();
    const whole = Buffer.concat([...(await segmentBytes()), readFileSync(fixture.ledger)]);
    expect(whole.subarray(0, original.length).equals(original)).toBe(true);
  }, 60_000);

  test("an operation-unresolved refusal leads to a resolution, and only then to a successful trim", async () => {
    const original = ledgerOf(LIMIT + 4_000);
    writeFileSync(fixture.ledger, original);
    const refusing = (): Worker => new Worker(URL.createObjectURL(new Blob([
      'self.onmessage = () => self.postMessage({ type: "deferred", deferral: { kind: "deferred", reason: "operation-unresolved", cleanup: "none" } });',
    ], { type: "text/javascript" })));
    startOwner(LIMIT, recording(index => (index === 2 ? refusing() : testWorker())));
    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && idle(), "the trim after the resolution");

    expect(sent.slice(0, 5)).toEqual(["startup", "prepare", "resolve", "prepare", "finalize"]);
    expect(Buffer.concat([...(await segmentBytes()), readFileSync(fixture.ledger)]).equals(original)).toBe(true);
  });

  test("an expiry delay of 31 days starts no worker early: the sleep is taken in slices that recheck the due time", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 4_000));
    startOwner(LIMIT, recording(), { ...FAST, expiryFirstMs: 31 * 86_400_000, maxSleepMs: 30 });
    await until(idle, "startup");
    // Many slices elapse: each one is a timer firing, observed through the state it leaves.
    const armedFor = usageLedgerRetentionStatus().expiry?.nextAtMs;
    await Bun.sleep(300);

    expect(sent).not.toContain("expire-archive");
    expect(usageLedgerRetentionStatus().expiry?.nextAtMs).toBe(armedFor);
  });

  test("stopping during a totals pass with several segments submits no build after the stop", async () => {
    writeFileSync(fixture.ledger, ledgerOf(2_000_000));
    startOwner(LIMIT, recording(), { ...FAST, prefixCapBytes: 600 * 1024 });
    // Segments are published with their totals unbuilt: the queue is closed while the cuts are made.
    setCatalogTotalsAdmitted(false);
    await until(() => (usageLedgerRetentionStatus().publicationEpoch ?? 0) >= 2 && idle(), "two cuts");
    setCatalogTotalsAdmitted(true);
    const entries = (await listed()).segments;
    expect(entries).toHaveLength(2);
    sent.length = 0;

    // The first build is held at the worker; the second waits behind it in the same pass.
    const pass = queueCatalogTotals(entries, { spawn: recording(() => heldTrimWorker()) });
    await until(() => existsSync(`${fixture.home}.command-seen`), "the first build");
    await stopUsageLedgerRetention();
    await pass;

    expect(sent.filter(type => type === "build-totals")).toHaveLength(1);
  }, 60_000);

  test("an expiry pass that times out is retried on the backoff rather than ending the schedule", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 4_000));
    // The worker never answers an expiry command, so each pass ends at the attempt deadline.
    startOwner(LIMIT, recording(undefined, command => command.type === "expire-archive"), { ...FAST, expiryFirstMs: 20, expiryRetryMs: [50] }, { attemptMs: 1_500 });
    await until(() => sent.filter(type => type === "expire-archive").length >= 2, "a second pass after the timeout");

    await until(() => usageLedgerRetentionStatus().expiry?.nextAtMs !== undefined, "the pass to be scheduled again");
    expect(usageLedgerRetentionStatus().expiry?.deferredReason).toBe("attempt-timeout");
  }, 60_000);

  test("a cut queues its own segment's totals without listing the archive", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT + 4_000));
    const listing = spyOn(archiveQuery, "buildMissingArchiveTotals");
    try {
      // The listing pass is held off for the whole test, so only the direct submission can build the totals.
      startOwner(LIMIT, recording(), { ...FAST, totalsStartupDelayMs: 3_600_000, totalsIntervalMs: 3_600_000 });
      await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && idle(), "the cut");
      await until(() => sent.includes("build-totals"), "the direct build");
      // Polled slowly: a reader holding the catalog makes the build answer pending.
      await until(async () => { await Bun.sleep(250); return (await listed()).segments.every(entry => entry.catalog?.totals !== undefined); }, "the segment's totals", 60_000);
      expect(listing).not.toHaveBeenCalled();
    } finally {
      listing.mockRestore();
    }
  }, 90_000);

  test("a journal loss while idle and under the limit fences the ledger at once", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 400_000));
    startOwner(LIMIT);
    await until(idle, "startup");
    const { fence } = freezeLedgerAppends();
    appendFencedLedgerRow(row("held-1"), () => {});
    // The journal name vanishes before the held row is applied: the loss is confirmed when the drain looks for it.
    for (const name of readdirSync(fixture.home).filter(file => file.startsWith("usage-replay-"))) unlinkSync(join(fixture.home, name));
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));

    await until(() => usageLedgerRetentionStatus().phase === "fenced", "the fence");
    expect(usageLedgerRetentionStatus()).toMatchObject({ phase: "fenced", reason: "journal-lost" });
    expect(usageLedgerAdmissionStatus()).toBe("failed");
    expect(usageLedgerRetentionStatus()).not.toHaveProperty("expiry");
  });

  /** Rows held by a frozen appender whose drain write fails: the appender freezes again with no trim running. */
  function refreezeAppender(): void {
    const held = row("held-x");
    const { fence } = freezeLedgerAppends();
    appendFencedLedgerRow(held, () => {});
    setLedgerWriteStepForTests((fd, buffer, offset, length) => {
      if (length === Buffer.byteLength(held)) throw Object.assign(new Error("disk"), { code: "EIO" });
      return writeSync(fd, buffer, offset, length);
    });
    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
  }

  test("a drain write failure during a resolution leaves the obligation in place, and proof returns only after a drain succeeds", async () => {
    const offset = { ms: 0 };
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 400_000));
    startOwner(LIMIT, recording(), { ...FAST, owedRetryMs: 5_000, maxSleepMs: 15, nowMs: () => Date.now() + offset.ms });
    await until(idle, "startup");
    setUsageLedgerRetention(undefined);
    refreezeAppender();
    await until(() => sent.filter(type => type === "resolve").length === 1, "the first resolution");
    // Its drain fails again as soon as it has settled: the obligation stays, and the next resolution waits out the retry interval.
    await Bun.sleep(300);
    expect(sent.filter(type => type === "resolve")).toHaveLength(1);
    expect(usageLedgerRetentionStatus()).toMatchObject({ phase: "resolving", reason: "appender-frozen" });
    offset.ms += 5_000;
    await until(() => sent.filter(type => type === "resolve").length >= 2, "a second resolution after the retry interval");
    expect(readFileSync(fixture.ledger).toString()).not.toContain('"requestId":"held-x"');

    setLedgerWriteStepForTests(null);
    offset.ms += 5_000;
    await until(() => idle() && readFileSync(fixture.ledger).toString().includes('"requestId":"held-x"'), "a drain that succeeds");
    expect(usageLedgerRetentionStatus().reason).toBeUndefined();
  }, 60_000);

  test("outstanding cleanup after a proved abort keeps trims and expiry waiting without touching appends or admission", async () => {
    const original = ledgerOf(LIMIT + 4_000);
    writeFileSync(fixture.ledger, original);
    const scripted = (reply: unknown): Worker => new Worker(URL.createObjectURL(new Blob([
      `self.onmessage = () => self.postMessage(${JSON.stringify(reply)});`,
    ], { type: "text/javascript" })));
    const spawn = (index: number): Worker => index === 2
      ? scripted({ type: "deferred", deferral: { kind: "deferred", reason: "io-error", cleanup: "outstanding" } })
      : index === 3 ? scripted({ type: "resolved", outcome: { kind: "aborted", cleanup: "outstanding", live: {}, epoch: 0, trimmedPrefixBytes: 0 } })
        : testWorker();
    startOwner(LIMIT, recording(spawn), { ...FAST, retryDelaysMs: [150], expiryFirstMs: 20, expiryRetryMs: [50] });
    await until(() => sent.filter(type => type === "resolve").length >= 1, "the resolution with its cleanup outstanding");

    expect(inferenceRefused()).toBe(false);
    append("while-cleanup");
    await until(() => readFileSync(fixture.ledger).toString().includes('"requestId":"while-cleanup"'), "row written while cleanup outstanding");
    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1 && idle(), "the trim once cleanup succeeded");

    // Neither a trim nor an expiry pass ran between the outstanding cleanup and the resolution that proved it gone.
    expect(sent.slice(0, 6)).toEqual(["startup", "prepare", "resolve", "resolve", "prepare", "finalize"]);
  }, 60_000);

  test("an expiry pass running when the ledger's proof is lost retires nothing further", async () => {
    const both = await dueSegments();
    await holdNextPass("slot-cleared");
    refreezeAppender();
    // The drain write fails on a later turn; the pass is released only once the appender has frozen again and told the scheduler.
    await until(() => heldLedgerAppends().fence !== undefined, "the appender to freeze again");
    touch(".expiry-go");
    await settleLedgerTrim();

    expect((await listed()).segments).toHaveLength(1);
    expect(both.filter(path => existsSync(path))).toHaveLength(1);
    setLedgerWriteStepForTests(null);
  }, 120_000);

  test("setting the limit again while an expiry pass runs arms no second timer; the ordinary first pass follows the one that runs", async () => {
    const both = await dueSegments({ expiryRetryMs: [50] });
    await holdNextPass("verified");
    setUsageLedgerRetention(undefined);
    setUsageLedgerRetention(LIMIT);
    await Bun.sleep(300);

    // A second timer would have fired by now, been refused as busy, and left its mark.
    expect(usageLedgerRetentionStatus().expiry?.nextAtMs).toBeUndefined();
    expect(usageLedgerRetentionStatus().expiry?.deferredReason).toBeUndefined();
    const during = sent.filter(type => type === "expire-archive").length;
    touch(".expiry-go");
    await until(() => usageLedgerRetentionStatus().expiry?.nextAtMs !== undefined, "the next check to be scheduled");
    // The pass was withdrawn by the clear and retired nothing; the ordinary first pass then follows.
    expect(both.every(path => existsSync(path))).toBe(true);
    await until(() => sent.filter(type => type === "expire-archive").length === during + 1, "the first pass after the one that ran");
  }, 120_000);

  test("a reconcile pass that times out once at a paused start is retried and then clears the recorded deletion", async () => {
    const both = await dueSegments();
    await holdNextPass("retired");
    const stopping = stopUsageLedgerRetention();
    touch(".expiry-go");
    await stopping;
    deactivateFencedLedgerAppends();
    for (const suffix of [".expiry-hold", ".expiry-held", ".expiry-go"]) rmSync(`${fixture.home}${suffix}`, { force: true });
    sent.length = 0;

    let swallowed = false;
    startOwner(undefined, recording(() => expiryWorker(), command => {
      if (command.type !== "expire-archive" || swallowed) return false;
      swallowed = true;
      return true;
    }), { ...FAST, expiryRetryMs: [50] }, { attemptMs: 1_500, clock: { wallMs: () => Date.now() + 40 * 86_400_000, monotonicMs: () => performance.now() } });
    await until(async () => both.filter(path => !existsSync(path)).length === 1, "the recorded deletion to finish after the retry");

    expect(sent.filter(type => type === "expire-archive").length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  test("a recorded deletion whose pass failed is finished after the limit is cleared, without a restart", async () => {
    const both = await dueSegments();
    passTiming = { ...passTiming, expiryRetryMs: [50] };
    await holdNextPass("retired");
    rmSync(`${fixture.home}.expiry-hold`, { force: true });
    setUsageLedgerRetention(undefined);
    // The held pass has recorded its retirement; it now fails before removing the files, with the limit already cleared.
    touch(".expiry-fail");
    touch(".expiry-go");

    await until(async () => both.filter(path => !existsSync(path)).length === 1, "the recorded deletion to finish while paused", 60_000);
    await settleLedgerTrim();
    expect(both.filter(path => !existsSync(path))).toHaveLength(1);
    expect(fixture.durable(fixture.bound(), catalog => catalog.pendingArchiveDeletion())).toBeUndefined();
    expect(usageLedgerRetentionStatus().enforcement).toBe("paused");
  }, 120_000);

  test("failed attempts, each followed by a resolution that proves the old ledger, are spaced by the 1, 5, 15 minute steps", async () => {
    const offset = { ms: 0 };
    writeFileSync(fixture.ledger, ledgerOf(LIMIT + 4_000));
    const refusing = (): Worker => new Worker(URL.createObjectURL(new Blob([
      'self.onmessage = () => self.postMessage({ type: "deferred", deferral: { kind: "deferred", reason: "attempt-timeout", cleanup: "none" } });',
    ], { type: "text/javascript" })));
    // Spawns alternate: startup, a refused trim, a resolution, a refused trim, a resolution, ...
    startOwner(LIMIT, recording(index => (index > 1 && index % 2 === 0 ? refusing() : testWorker())), {
      ...FAST, retryDelaysMs: [2_000, 6_000, 14_000], maxSleepMs: 15, nowMs: () => Date.now() + offset.ms,
    });
    const prepares = (): number => sent.filter(type => type === "prepare").length;
    await until(() => prepares() === 1, "the first attempt");
    for (const [index, delay] of [2_000, 6_000, 14_000].entries()) {
      // The worker receives prepare before the scheduler records the refusal and arms its retry.
      await until(() => usageLedgerRetentionStatus().reason === "attempt-timeout", `deferral ${index + 1}`);
      // Real time passes too, so stop a second short of the due time and let half of it go by.
      offset.ms += delay - 1_000;
      // Long enough for an attempt that was due to have spawned its resolution and its trim.
      await Bun.sleep(500);
      expect(prepares()).toBe(index + 1);
      expect(sent.filter(type => type === "resolve")).toHaveLength(index);
      offset.ms += 1_000;
      await until(() => prepares() === index + 2, `attempt ${index + 2}`);
    }
    expect(sent.filter(type => type === "resolve")).toHaveLength(3);
    expect(readFileSync(fixture.ledger).length).toBe(LIMIT + 4_000);
  }, 60_000);

  test("settings changes never create a second expiry timer", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 4_000));
    startOwner(LIMIT, recording(), { ...FAST, expiryFirstMs: 150, expiryRetryMs: [50] });
    await until(idle, "startup");
    setUsageLedgerRetention(LIMIT + 1);
    setUsageLedgerRetention(LIMIT + 2);
    setUsageLedgerRetention(LIMIT + 3);
    await until(() => sent.includes("expire-archive"), "the first pass");
    await Bun.sleep(300);

    expect(sent.filter(type => type === "expire-archive")).toHaveLength(1);
    // A second timer would have found the first pass running, been refused as busy, and come back on the short backoff.
    expect(usageLedgerRetentionStatus().expiry?.deferredReason).toBeUndefined();
  }, 60_000);

  test("a result that arrives after the ledger is fenced queues no totals and changes only the epoch", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT));
    const fault = lostPublication();
    startOwner(LIMIT, fault.spawn);
    await until(idle, "startup");
    append("crossing");
    await fault.held;
    try {
      // The appender is frozen under the unknown cut: rows are journaled, and losing the journal fences at once.
      appendFencedLedgerRow(row("journaled"), () => {});
      for (const name of readdirSync(fixture.home).filter(file => file.startsWith("usage-replay-"))) unlinkSync(join(fixture.home, name));
      try { appendFencedLedgerRow(row("after-loss"), () => {}); } catch { /* refused: the journal is gone */ }
      await until(() => usageLedgerRetentionStatus().phase === "fenced", "the fence");
    } finally { fault.release(); }
    await settleLedgerTrim();
    await until(() => usageLedgerRetentionStatus().publicationEpoch === 1, "the fenced ledger to record the proved epoch");

    expect(sent).not.toContain("build-totals");
    expect(usageLedgerRetentionStatus()).toMatchObject({ phase: "fenced", reason: "journal-lost", publicationEpoch: 1 });
    expect(usageLedgerRetentionStatus().lastTrim).toBeUndefined();
  }, 60_000);

  test("with a full journal the appender keeps turns waiting through the drain after it resumes, until the journal is below half", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 400_000));
    startOwner(LIMIT, recording());
    await until(idle, "startup");
    const { fence } = freezeLedgerAppends();
    const seen: boolean[] = [];
    for (let index = 0; index < 256; index += 1) appendFencedLedgerRow(row(`f${index}`, 5), () => { seen.push(usageLedgerUnderPressure()); });
    expect(usageLedgerUnderPressure()).toBe(true);

    resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
    // Open again, but the journal frees its capacity only when the whole applied batch is unlinked.
    expect(usageLedgerUnderPressure()).toBe(true);
    await heldLedgerAppendsDrained();

    expect(seen).toHaveLength(256);
    expect(seen.every(Boolean)).toBe(true);
    expect(usageLedgerUnderPressure()).toBe(false);
  }, 60_000);

  test("a latch set during one freeze does not carry into a later freeze that never reached the refusal mark", async () => {
    writeFileSync(fixture.ledger, ledgerOf(LIMIT - 400_000));
    startOwner(LIMIT, recording());
    await until(idle, "startup");
    const first = freezeLedgerAppends();
    for (let index = 0; index < 192; index += 1) appendFencedLedgerRow(row(`a${index}`, 5), () => {});
    expect(usageLedgerUnderPressure()).toBe(true);
    resumeLedgerAppends(first.fence, openLedgerSuccessor(fixture.ledger));
    // Nothing reads the probe between the end of the first episode and the start of the second.
    await heldLedgerAppendsDrained();
    freezeLedgerAppends();
    for (let index = 0; index < 154; index += 1) appendFencedLedgerRow(row(`b${index}`, 5), () => {});

    expect(usageLedgerUnderPressure()).toBe(false);
  }, 60_000);

  test("a trim that aborted and deferred does not delay the resolution a drain failure owes, and the next trim still waits its own time", async () => {
    const offset = { ms: 0 };
    writeFileSync(fixture.ledger, ledgerOf(LIMIT + 4_000));
    const refusing = (): Worker => new Worker(URL.createObjectURL(new Blob([
      'self.onmessage = () => self.postMessage({ type: "deferred", deferral: { kind: "deferred", reason: "io-error", cleanup: "none" } });',
    ], { type: "text/javascript" })));
    startOwner(LIMIT, recording(index => (index === 2 ? refusing() : testWorker())), { ...FAST, retryDelaysMs: [60_000, 60_000], owedRetryMs: 5_000, maxSleepMs: 15, nowMs: () => Date.now() + offset.ms });
    await until(() => sent.includes("prepare") && usageLedgerRetentionStatus().reason === "io-error", "the deferred trim");
    refreezeAppender();
    // The next trim is a minute away on the seam clock; the resolution is due now.
    await until(() => sent.includes("resolve"), "the resolution, though the trim is a minute away");
    setLedgerWriteStepForTests(null);
    offset.ms += 5_000;
    await until(() => !sent.slice(-1).includes("prepare") && usageLedgerRetentionStatus().reason !== "appender-frozen" && readFileSync(fixture.ledger).toString().includes('"requestId":"held-x"'), "proof");
    expect(sent.filter(type => type === "prepare")).toHaveLength(1);

    offset.ms += 60_000;
    await until(() => sent.filter(type => type === "prepare").length === 2, "the trim at its original time");
  }, 60_000);

});
