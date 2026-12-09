import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, fstatSync, readFileSync, renameSync, statSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { spendLedgerOwnerSnapshot } from "../../src/lib/spend-ledger-owner";
import { servingThreadLease } from "../../src/usage/archive-lease";
import { activateFencedLedgerAppends, appendFencedLedgerRow, deactivateFencedLedgerAppends, fencedLedgerAppendsActive, freezeLedgerAppends, heldLedgerAppends, heldLedgerAppendsDrained } from "../../src/usage/ledger-append";
import { currentLedgerPublication } from "../../src/usage/ledger-publication";
import { prepareTrim } from "../../src/usage/ledger-retention-engine";
import { cancelLedgerTrim, runLedgerTrim, runLedgerTrimResolution, settleLedgerTrim, type LedgerTrimOutcome } from "../../src/usage/ledger-retention";
import type { RetentionReply, RetentionRequest } from "../../src/usage/ledger-retention-protocol";
import { MAX_BYTES, SUCCESSOR_LIMIT, TrimHome, idsIn, row, rowsFrom, testWorker, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();
const ownership = (): string => spendLedgerOwnerSnapshot().ownership;

beforeEach(() => fixture.setup());
afterEach(async () => {
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

/** A bound home with an oversize ledger and appends activated, as the enabling unit will leave it after resolving the home. */
const stage = () => {
  writeFileSync(fixture.ledger, rowsFrom(0, 1300));
  const binding = fixture.bound();
  activateFencedLedgerAppends();
  return binding;
};

/** The real worker, with hooks that see each reply before the serving thread does and may swallow a command. */
function realWorker(options: { onReply?: (reply: RetentionReply) => void; swallow?: (command: RetentionRequest) => boolean } = {}): () => Worker {
  return () => {
    const worker = testWorker();
    worker.addEventListener("message", (event: MessageEvent<RetentionReply>) => options.onReply?.(event.data));
    const post = worker.postMessage.bind(worker);
    worker.postMessage = ((command: RetentionRequest) => { if (!options.swallow?.(command)) post(command); }) as Worker["postMessage"];
    return worker;
  };
}
const scriptedWorker = (source: string): (() => Worker) => () => new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));

trimDescribe("runLedgerTrim", () => {
  test("a home that was never bound is left alone", async () => {
    writeFileSync(fixture.ledger, rowsFrom(0, 1300));
    const before = readFileSync(fixture.ledger);
    expect(await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).toEqual({ kind: "deferred", reason: "not-bound" });
    expect(readFileSync(fixture.ledger).equals(before)).toBe(true);
    expect(existsSync(fixture.storeDir)).toBe(false);
  });

  test("publishes through the worker while rows arrive; the bytes are exactly the original and the new rows, within the ceiling", async () => {
    const binding = stage();
    const original = readFileSync(fixture.ledger);
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker });
    expect(await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).toEqual({ kind: "deferred", reason: "trim-in-progress" });
    let outcome: LedgerTrimOutcome | undefined;
    void run.then(result => { outcome = result; });
    const live: string[] = [];
    while (!outcome) {
      if (live.length < 40) {
        const line = row(`live${live.length}`);
        appendFencedLedgerRow(line, () => undefined);
        live.push(line);
      }
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    if (outcome.kind !== "published") throw new Error(JSON.stringify(outcome));
    const after = row("after-resume");
    appendFencedLedgerRow(after, () => undefined);
    await heldLedgerAppendsDrained();

    const successor = readFileSync(fixture.ledger);
    const prefix = gunzipSync(readFileSync(join(binding.storeDir, `segment-${outcome.publication.segment.segmentId}.jsonl.gz`)));
    expect(Buffer.concat([prefix, successor]).equals(Buffer.concat([original, Buffer.from(live.join("") + after)]))).toBe(true);
    // Rows that arrived after the cut sit in the successor, and the live rows fit well inside the fenced allowance.
    expect(successor.length - after.length).toBeLessThanOrEqual(SUCCESSOR_LIMIT);
    expect(heldLedgerAppends().fence).toBeUndefined();
    expect(fixture.successorFiles()).toEqual([]);
    expect(fixture.durable(binding, catalog => [catalog.liveState().epoch, catalog.pendingTrim()])).toEqual([1, undefined]);
    await settleLedgerTrim();
  });

  test("the lease is not finally released while a trim is outstanding, and is once it has settled", async () => {
    stage();
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker });
    // One turn is enough for the run to have taken its own reference; the worker round trip takes longer.
    await new Promise(resolve => setImmediate(resolve));
    fixture.lease!.release();
    expect(ownership()).toBe("held");
    expect((await run).kind).toBe("published");
    await settleLedgerTrim();
    expect(ownership()).toBe("unheld");
  });

  test("growth past the fenced allowance defers through the whole path, resumes on the old file, and no row is lost", async () => {
    const binding = stage();
    const burst: string[] = [];
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, {
      spawn: realWorker({
        onReply: reply => {
          if (reply.type !== "prepared") return;
          for (let index = 0; index < 300; index++) { burst.push(`burst${index}`); appendFencedLedgerRow(row(`burst${index}`), () => undefined); }
        },
      }),
    });
    expect(await run).toEqual({ kind: "deferred", reason: "oversized-final-delta", cleanup: "confirmed" });
    appendFencedLedgerRow(row("after"), () => undefined);
    await heldLedgerAppendsDrained();
    expect(idsIn(readFileSync(fixture.ledger))).toEqual([...Array.from({ length: 1300 }, (_, index) => `r${index}`), ...burst, "after"]);
    expect(fixture.prefixFiles()).toEqual([]);
    expect(fixture.successorFiles()).toEqual([]);
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toMatchObject({ phase: "ABORTED", cleanupConfirmed: true });
  });

  test("an abort the catalog could not record keeps the appender frozen and the operation pending for resolution", async () => {
    const binding = stage();
    const original = readFileSync(fixture.ledger);
    const locker = new Database(fixture.catalogPath);
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, {
      spawn: realWorker({ onReply: reply => { if (reply.type === "prepared") locker.exec("BEGIN EXCLUSIVE"); } }),
    });
    const outcome = await run;
    locker.exec("ROLLBACK");
    locker.close();
    expect(outcome.kind).toBe("trim-unresolved");
    expect(heldLedgerAppends().fence).toBeDefined();
    appendFencedLedgerRow(row("queued"), () => undefined);
    expect(heldLedgerAppends().rows).toBe(1);
    expect(readFileSync(fixture.ledger).equals(original)).toBe(true);
    expect(fixture.durable(binding, catalog => catalog.pendingTrim()?.phase)).toBe("PREFIX_SEALED");

    expect(await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).toEqual({ kind: "deferred", reason: "appender-frozen" });

    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "aborted", cleanup: "confirmed" });
    expect(fixture.prefixFiles()).toEqual([]);
    // The resolution proved the old file live, so the held fence was resumed: the queued row landed once, and new rows land after it.
    await heldLedgerAppendsDrained();
    appendFencedLedgerRow(row("next"), () => undefined);
    await heldLedgerAppendsDrained();
    expect(heldLedgerAppends().fence).toBeUndefined();
    expect(idsIn(readFileSync(fixture.ledger)).slice(-2)).toEqual(["queued", "next"]);
    expect(idsIn(readFileSync(fixture.ledger)).filter(id => id === "queued")).toHaveLength(1);
  });

  test("an old ledger that is no longer the planned file after the abort is uncertain, not a plain deferral", async () => {
    stage();
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, {
      spawn: realWorker({
        onReply: reply => {
          if (reply.type === "prepared") for (let index = 0; index < 300; index++) appendFencedLedgerRow(row(`burst${index}`), () => undefined);
          if (reply.type === "finalized") {
            writeFileSync(join(fixture.home, "swap.tmp"), rowsFrom(0, 2));
            renameSync(join(fixture.home, "swap.tmp"), fixture.ledger);
          }
        },
      }),
    });
    expect((await run).kind).toBe("cutover-uncertain");
    expect(heldLedgerAppends().fence).toBeDefined();
  });
});

trimDescribe("a trim without appends", () => {
  test("is refused when the fenced appender is not active, and it does not start one", async () => {
    writeFileSync(fixture.ledger, rowsFrom(0, 1300));
    fixture.bound();
    expect(await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).toEqual({ kind: "deferred", reason: "appender-inactive" });
    expect(fencedLedgerAppendsActive()).toBe(false);
  });
});

trimDescribe("a resolution that cannot resume the fence it holds", () => {
  test("says the appender is still frozen, and a later resolution resumes it", async () => {
    stage();
    const locker = new Database(fixture.catalogPath);
    const frozenRun = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, {
      spawn: realWorker({ onReply: reply => { if (reply.type === "prepared") locker.exec("BEGIN EXCLUSIVE"); } }),
    });
    expect((await frozenRun).kind).toBe("trim-unresolved");
    locker.exec("ROLLBACK");
    locker.close();
    appendFencedLedgerRow(row("queued"), () => undefined);

    // The ledger cannot be reopened once the worker has proved it live.
    const outcome = await runLedgerTrimResolution({ home: fixture.home }, {
      spawn: realWorker({ onReply: reply => { if (reply.type === "resolved") chmodSync(fixture.ledger, 0); } }),
    });
    expect(outcome).toMatchObject({ kind: "appender-frozen", resolved: { kind: "aborted", cleanup: "confirmed" } });
    expect(heldLedgerAppends().fence).toBeDefined();

    chmodSync(fixture.ledger, 0o600);
    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "nothing-pending" });
    await heldLedgerAppendsDrained();
    expect(heldLedgerAppends().fence).toBeUndefined();
    expect(idsIn(readFileSync(fixture.ledger)).at(-1)).toBe("queued");
  });
});

trimDescribe("an appender that refreezes itself after a published trim", () => {
  test("a resolution that proves the live ledger resumes the fence the appender now holds, and the held row lands", async () => {
    stage();
    expect((await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).kind).toBe("published");
    expect(heldLedgerAppends().fence).toBeUndefined();

    // The first row after the cutover rechecks the ledger path, finds it gone, and the appender freezes under a fence the coordinator never held.
    const away = `${fixture.ledger}.away`;
    renameSync(fixture.ledger, away);
    appendFencedLedgerRow(row("after-cutover"), () => undefined);
    expect(heldLedgerAppends()).toMatchObject({ rows: 1 });
    expect(heldLedgerAppends().fence).toBeDefined();
    renameSync(away, fixture.ledger);

    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "nothing-pending" });
    await heldLedgerAppendsDrained();
    expect(heldLedgerAppends().fence).toBeUndefined();
    expect(idsIn(readFileSync(fixture.ledger)).at(-1)).toBe("after-cutover");
  });
});

trimDescribe("a shutdown that starts while the trim module is still loading", () => {
  test("cancels the invocation before it enters the coordinator, and settling waits for it", async () => {
    stage();
    let spawned = 0;
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: () => { spawned += 1; return testWorker(); } });
    cancelLedgerTrim();
    const settled = settleLedgerTrim();
    expect(await run).toEqual({ kind: "deferred", reason: "cancelled" });
    await settled;
    expect(spawned).toBe(0);
    // No lease reference was taken, so releasing the fixture's own reference is the final release.
    fixture.lease!.release();
    expect(ownership()).toBe("unheld");
  });
});

trimDescribe("cancelling a trim", () => {
  test("stops the worker at its next check, and settling waits for its exit and the lease reference", async () => {
    const binding = stage();
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker });
    // The run has its cell after one turn; the worker needs longer than that to start and reach its first check.
    await new Promise(resolve => setImmediate(resolve));
    cancelLedgerTrim();
    expect((await run).kind).toBe("deferred");
    expect(fixture.durable(binding, catalog => catalog.lastTrim())).toBeUndefined();
    await settleLedgerTrim();
    fixture.lease!.release();
    expect(ownership()).toBe("unheld");
  });
});

trimDescribe("a worker that fails", () => {
  /** After the run the appender must still take rows (unless it is meant to be frozen) and the lease reference must be gone. */
  async function expectCleanAfter(run: Promise<LedgerTrimOutcome>, appender: "working" | "frozen" | "never-started"): Promise<LedgerTrimOutcome> {
    const outcome = await run;
    if (appender === "frozen") expect(heldLedgerAppends().fence).toBeDefined();
    else if (appender === "working") {
      appendFencedLedgerRow(row("still-works"), () => undefined);
      expect(idsIn(readFileSync(fixture.ledger)).at(-1)).toBe("still-works");
    }
    fixture.lease!.release();
    expect(ownership()).toBe("unheld");
    return outcome;
  }

  test("that throws while preparing yields a typed outcome and gives the lease reference back", async () => {
    stage();
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: scriptedWorker("self.onmessage = () => { throw new Error('boom'); };") });
    expect(await expectCleanAfter(run, "working")).toEqual({ kind: "deferred", reason: "worker-failed" });
  });

  test("that never replies to prepare is cancelled at the deadline and the lease reference is given back", async () => {
    stage();
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { attemptMs: 50, spawn: scriptedWorker("self.onmessage = () => {};") });
    expect(await expectCleanAfter(run, "working")).toEqual({ kind: "deferred", reason: "attempt-timeout" });
  });

  test("that never replies to finalize leaves the cutover uncertain with the fence kept, then gives the lease reference back", async () => {
    stage();
    activateFencedLedgerAppends();
    // An open appender descriptor, so there is an old descriptor for the lost command to carry.
    appendFencedLedgerRow(row("warm"), () => undefined);
    const lost: Array<number | undefined> = [];
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, {
      finalizeMs: 50, spawn: realWorker({ swallow: command => { if (command.type === "finalize") lost.push(command.detachedFd); return command.type === "finalize"; } }),
    });
    expect((await expectCleanAfter(run, "frozen")).kind).toBe("cutover-uncertain");
    // The coordinator closes the descriptor the worker never got, once the worker was gone.
    expect(lost).toHaveLength(1);
    expect(() => fstatSync(lost[0]!)).toThrow();
  });

  test("that fails to construct yields a typed outcome and gives the lease reference back", async () => {
    stage();
    const run = runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: () => { throw new Error("no thread"); } });
    expect(await expectCleanAfter(run, "never-started")).toEqual({ kind: "deferred", reason: "worker-failed" });
  });
});

trimDescribe("a published cutover is installed for the readers of the home", () => {
  /** The token must name the file the ledger path holds now, whichever route the cutover took. */
  const expectInstalled = (): ReturnType<typeof currentLedgerPublication> => {
    const token = currentLedgerPublication(fixture.home);
    expect(token).toMatchObject({ epoch: 1, live: { ino: statSync(fixture.ledger, { bigint: true }).ino.toString() } });
    return token;
  };

  test("a normal trim installs it once, and a repeated resolution keeps the same token", async () => {
    stage();
    expect(currentLedgerPublication(fixture.home)).toBeUndefined();
    expect((await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker })).kind).toBe("published");
    const token = expectInstalled();
    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "nothing-pending", epoch: 1 });
    expect(currentLedgerPublication(fixture.home)).toBe(token);
  });

  test("a resolution that finishes a cutover interrupted after the rename installs it, and the held row lands once", async () => {
    const binding = stage();
    const catalog = fixture.ownerCatalog(binding);
    const prepared = await prepareTrim({ binding, catalog, lease: servingThreadLease(fixture.home), maxBytes: MAX_BYTES, bootNonce: "interrupted", checkpoint: name => { if (name === "renamed") throw new Error("interrupted after the rename"); } });
    if (prepared.kind !== "prepared") throw new Error(JSON.stringify(prepared));
    expect(prepared.trim.finalize(undefined).kind).toBe("cutover-uncertain");
    catalog.close();
    expect(currentLedgerPublication(fixture.home)).toBeUndefined();

    freezeLedgerAppends();
    let seenWhenLanded: ReturnType<typeof currentLedgerPublication> | "never landed" = "never landed";
    appendFencedLedgerRow(row("held"), () => { seenWhenLanded = currentLedgerPublication(fixture.home); });
    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "finished" });
    await heldLedgerAppendsDrained();
    // The resumed appender drains on a later turn than the resume: the token must already be visible to the row it lands.
    expect(seenWhenLanded).toBe(expectInstalled());
    expect(idsIn(readFileSync(fixture.ledger)).filter(id => id === "held")).toHaveLength(1);
  });

  test("a resolution that finds the commit whose acknowledgement was lost installs it", async () => {
    stage();
    const lostAck = (): Worker => {
      const worker = testWorker();
      const listen = worker.addEventListener.bind(worker);
      worker.addEventListener = ((type: string, handler: (event: MessageEvent<RetentionReply>) => void, options?: unknown) => {
        if (type !== "message") return listen(type, handler as never, options as never);
        // The worker commits and answers; the serving thread sees the worker fail instead.
        return listen(type, event => {
          if (event.data.type === "finalized") worker.dispatchEvent(new Event("error"));
          else handler(event);
        }, options as never);
      }) as Worker["addEventListener"];
      return worker;
    };
    expect((await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: lostAck })).kind).toBe("cutover-uncertain");
    expect(currentLedgerPublication(fixture.home)).toBeUndefined();
    let seenWhenLanded: ReturnType<typeof currentLedgerPublication> | "never landed" = "never landed";
    appendFencedLedgerRow(row("held"), () => { seenWhenLanded = currentLedgerPublication(fixture.home); });

    expect(await runLedgerTrimResolution({ home: fixture.home }, { spawn: testWorker })).toMatchObject({ kind: "nothing-pending", epoch: 1 });
    await heldLedgerAppendsDrained();
    expect(seenWhenLanded).toBe(expectInstalled());
    expect(idsIn(readFileSync(fixture.ledger)).filter(id => id === "held")).toHaveLength(1);
  });

  test("a trim run with the canonical path reaches readers that spell the home through a symlink", async () => {
    stage();
    const alias = `${fixture.home}-link`;
    symlinkSync(fixture.home, alias);
    const configured = process.env.OPENCODEX_HOME;
    try {
      // The process is configured through the symlinked spelling; the trim is given the canonical one.
      process.env.OPENCODEX_HOME = alias;
      expect((await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, {
        // The worker's storage probe is keyed on the real directory, so it starts under it.
        spawn: () => { process.env.OPENCODEX_HOME = fixture.home; try { return testWorker(); } finally { process.env.OPENCODEX_HOME = alias; } },
      })).kind).toBe("published");
      expect(currentLedgerPublication(alias)).toBe(expectInstalled());
    } finally {
      process.env.OPENCODEX_HOME = configured;
      rmSync(alias, { force: true });
    }
  });
});
