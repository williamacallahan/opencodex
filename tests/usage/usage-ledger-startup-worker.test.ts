import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintSpendLedgerStorage } from "../../src/lib/spend-ledger-owner";
import { ARCHIVE_CREATION_STEPS, type ArchiveCreationStep } from "../../src/usage/archive-binding";
import { advanceArchiveCreation, inspectArchiveBinding } from "../../src/usage/archive-catalog";
import { archiveSegmentName } from "../../src/usage/archive-segments";
import { readArchiveListing } from "../../src/usage/archive-query";
import { activateFencedLedgerAppends, appendFencedLedgerRow, deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { replayHeldLedgerAppends } from "../../src/usage/ledger-append-replay";
import { ledgerOperationRunning } from "../../src/usage/ledger-replay-grant";
import { cancelLedgerTrim, runLedgerStartup } from "../../src/usage/ledger-retention";
import { readRecentUsageEntriesWithOffsets } from "../../src/usage/log";
import { setArchiveStorageProbeForTests } from "../../src/usage/archive-binding";
import { bindArchiveStore } from "../../src/usage/archive-catalog";
import { servingThreadLease } from "../../src/usage/archive-lease";
import { resolvePendingTrim } from "../../src/usage/ledger-retention-resolve";
import { ARCHIVE_MOUNT, HOME_MOUNT, TrimHome, row, testWorker, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();
const start = (allowBind: boolean) => runLedgerStartup({ home: fixture.home, allowBind }, { spawn: testWorker });

beforeEach(() => fixture.setup());
afterEach(() => {
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

const LEDGER = row("a1", 5) + row("a2", 5) + row("a3", 5);
const homeEntries = (): string[] => readdirSync(fixture.home).sort();
const ledgerBytes = (): Buffer => readFileSync(fixture.ledger);

trimDescribe("first bind of a home that has a ledger", () => {
  test("binds without changing a byte of the ledger and returns a tail whose offsets match a fresh read", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const before = statSync(fixture.ledger, { bigint: true });

    const outcome = await start(true);

    expect(outcome.kind).toBe("bound");
    if (outcome.kind !== "bound") return;
    expect(outcome.resolution).toMatchObject({ kind: "nothing-pending", epoch: 0, trimmedPrefixBytes: 0 });
    expect(outcome.resolution.kind === "nothing-pending" && outcome.resolution.live).toMatchObject({ ino: before.ino.toString(), birthNs: before.birthtimeNs.toString() });
    expect(ledgerBytes().toString()).toBe(LEDGER);
    const after = statSync(fixture.ledger, { bigint: true });
    expect([after.ino, after.mtimeNs, after.ctimeNs]).toEqual([before.ino, before.mtimeNs, before.ctimeNs]);
    expect(outcome.tail).toEqual(readRecentUsageEntriesWithOffsets(2000, fixture.home));
    expect(outcome.tail.at(-1)?.endOffset).toBe(Buffer.byteLength(LEDGER));
    expect(outcome.sample.currentBytes).toBe(Buffer.byteLength(LEDGER));
    expect(inspectArchiveBinding(fixture.home).state).toBe("bound");
    // The grant the outcome carries is for this binding object: activation takes it once.
    activateFencedLedgerAppends(outcome.binding);
  });

  test("allowBind false leaves an unbound home exactly as it was", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const entries = homeEntries();

    expect(await start(false)).toEqual({ kind: "unbound" });

    expect(homeEntries()).toEqual(entries);
    expect(readdirSync(fixture.archiveDir)).toEqual([]);
    expect(ledgerBytes().toString()).toBe(LEDGER);
  });

  test("legacy segments in the archive directory neither stop the bind nor stop being listed as legacy", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const segment = join(fixture.archiveDir, archiveSegmentName("2026-11-01T08-30-00.000Z", "12345", 10));
    writeFileSync(segment, "0123456789");
    writeFileSync(`${segment.replace(/\.jsonl$/, "")}.hourly.json`, "{}");
    const before = [segment, `${segment.replace(/\.jsonl$/, "")}.hourly.json`].map(path => readFileSync(path, "utf8"));

    expect((await start(true)).kind).toBe("bound");

    expect([segment, `${segment.replace(/\.jsonl$/, "")}.hourly.json`].map(path => readFileSync(path, "utf8"))).toEqual(before);
    const listing = await readArchiveListing(fixture.home);
    expect([...listing.segments, ...listing.ambiguous].map(entry => entry.name)).toContain(segment.split("/").pop()!);
  });
});

trimDescribe("a bind interrupted after each durable step", () => {
  const FINISHED: readonly ArchiveCreationStep[] = ["marker-creating", "store-recorded", "catalog-recorded", "catalog-initialized"];
  const PRESERVED: readonly ArchiveCreationStep[] = ["store-created", "catalog-created"];

  test.each(ARCHIVE_CREATION_STEPS.filter(step => step !== "bound"))("after %s the next startup either finishes the bind or refuses and preserves what is there", async step => {
    writeFileSync(fixture.ledger, LEDGER);
    advanceArchiveCreation(fixture.home, mintSpendLedgerStorage("usage-store.json"), step);
    const storeBefore = existsSync(fixture.storeDir) ? readdirSync(fixture.storeDir).sort() : null;

    const outcome = await start(true);

    if (FINISHED.includes(step)) expect(outcome.kind).toBe("bound");
    else {
      expect(PRESERVED).toContain(step);
      expect(outcome.kind).toBe("refused");
      expect(existsSync(fixture.storeDir) ? readdirSync(fixture.storeDir).sort() : null).toEqual(storeBefore);
    }
    expect(ledgerBytes().toString()).toBe(LEDGER);
  });
});

trimDescribe("a home that is not safe to use is refused and preserved", () => {
  test("an unrecorded store directory", async () => {
    mkdirSync(fixture.storeDir);
    writeFileSync(join(fixture.storeDir, "stranger.txt"), "mine");

    const outcome = await start(true);

    expect(outcome.kind).toBe("refused");
    expect(readFileSync(join(fixture.storeDir, "stranger.txt"), "utf8")).toBe("mine");
    expect(existsSync(join(fixture.home, "usage-store.json"))).toBe(false);
  });

  test("an invalid marker", async () => {
    writeFileSync(join(fixture.home, "usage-store.json"), "{not json");

    expect((await start(true)).kind).toBe("refused");

    expect(readFileSync(join(fixture.home, "usage-store.json"), "utf8")).toBe("{not json");
  });

  test("a store whose marker names another store", async () => {
    fixture.bound();
    fixture.closeCatalogs();
    const markerPath = join(fixture.home, "usage-store.json");
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { storeId: string };
    writeFileSync(markerPath, JSON.stringify({ ...marker, storeId: "00000000-0000-4000-8000-000000000000" }));
    const before = readFileSync(markerPath, "utf8");

    expect((await start(false)).kind).toBe("refused");

    expect(readFileSync(markerPath, "utf8")).toBe(before);
  });

  test("a bound home whose live ledger was replaced by another file", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    fixture.bound();
    renameSync(fixture.ledger, `${fixture.ledger}.moved`);
    writeFileSync(fixture.ledger, LEDGER);

    const outcome = await start(false);

    expect(outcome.kind).toBe("refused");
    expect(ledgerBytes().toString()).toBe(LEDGER);
    expect(readFileSync(`${fixture.ledger}.moved`, "utf8")).toBe(LEDGER);
  });

  test("a bound home whose recorded ledger is gone is not given a new one", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    fixture.bound();
    unlinkSync(fixture.ledger);

    expect((await start(false)).kind).toBe("refused");

    expect(existsSync(fixture.ledger)).toBe(false);
  });
});

trimDescribe("held rows of a previous process", () => {
  const framed = (storeId: string, text: string): string => `OCX-HOLD-1 ${storeId}\n${text.split("\n").filter(Boolean).map(line => `R ${line}\n`).join("")}`;

  test("rows in both journal names reach the ledger once, in order, with no journal left", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const { storeId } = fixture.bound();
    const applying = row("h1", 5) + row("h2", 5);
    const pending = row("h3", 5);
    writeFileSync(join(fixture.home, `usage-replay-${storeId}.applying`), framed(storeId, applying), { mode: 0o600 });
    writeFileSync(join(fixture.home, `usage-replay-${storeId}.pending`), framed(storeId, pending), { mode: 0o600 });

    const outcome = await start(false);

    expect(outcome.kind).toBe("bound");
    expect(ledgerBytes().toString()).toBe(LEDGER + applying + pending);
    expect(readdirSync(fixture.home).filter(name => name.startsWith("usage-replay"))).toEqual([]);
    if (outcome.kind === "bound") expect(outcome.tail.at(-1)?.endOffset).toBe(Buffer.byteLength(LEDGER + applying + pending));
  });

  test("a refusal marker from a confirmed loss stops the startup before any row is applied", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const { storeId } = fixture.bound();
    writeFileSync(join(fixture.home, `usage-replay-${storeId}.blocked`), `OCX-BLOCKED ${storeId}\n`);
    const planted = join(fixture.home, `usage-replay-${storeId}.pending`);
    writeFileSync(planted, framed(storeId, row("h1", 5)), { mode: 0o600 });

    const outcome = await start(false);

    expect(outcome).toEqual({ kind: "refused", reason: "journal-lost" });
    expect(ledgerBytes().toString()).toBe(LEDGER);
    expect(existsSync(planted)).toBe(true);
  });

  test("a second link on a journal name is refused with every byte kept", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const { storeId } = fixture.bound();
    const planted = join(fixture.home, `usage-replay-${storeId}.pending`);
    writeFileSync(planted, framed(storeId, row("h1", 5)), { mode: 0o600 });
    linkSync(planted, `${planted}.alias`);

    expect((await start(false)).kind).toBe("refused");

    expect(ledgerBytes().toString()).toBe(LEDGER);
  });
});

trimDescribe("the directory at the leased path", () => {
  test("a different directory now there is not bound or written", async () => {
    const moved = `${fixture.home}.moved`;
    renameSync(fixture.home, moved);
    mkdirSync(fixture.archiveDir, { recursive: true });
    try {
      expect(await start(true)).toEqual({ kind: "refused", reason: "lease-not-held" });
      expect(readdirSync(fixture.home)).toEqual(["usage-archive"]);
      expect(readdirSync(fixture.archiveDir)).toEqual([]);
    } finally {
      rmSync(fixture.home, { recursive: true });
      renameSync(moved, fixture.home);
    }
  });
});

trimDescribe("a bind whose home directory is swapped while storage is qualified", () => {
  test("publishes no marker into the directory now at the path", () => {
    const moved = `${fixture.home}.moved`;
    const stat = statSync(fixture.home, { bigint: true });
    const authority = { home: fixture.home, generation: 1, held: () => true, homeIdentity: { dev: stat.dev, ino: stat.ino } };
    let swapped = false;
    // Qualification asks which mount a directory is on: the swap happens inside it, after the first check and before the marker.
    setArchiveStorageProbeForTests({
      platform: "linux",
      mountOf: path => {
        if (!swapped) {
          swapped = true;
          renameSync(fixture.home, moved);
          mkdirSync(fixture.archiveDir, { recursive: true });
        }
        return path === fixture.archiveDir ? ARCHIVE_MOUNT : HOME_MOUNT;
      },
    });
    try {
      expect(bindArchiveStore(fixture.home, authority)).toMatchObject({ state: "refused", reason: "not-owner" });
      expect(readdirSync(fixture.home)).toEqual(["usage-archive"]);
    } finally {
      rmSync(fixture.home, { recursive: true });
      renameSync(moved, fixture.home);
    }
  });
});

trimDescribe("a ledger the worker proved absent", () => {
  test("a file placed at its path before activation is refused and left alone", async () => {
    const outcome = await start(true);
    if (outcome.kind !== "bound") throw new Error("the startup should bind");
    expect(outcome.resolution).toMatchObject({ kind: "nothing-pending", live: null });
    writeFileSync(fixture.ledger, "someone else\n");

    expect(() => activateFencedLedgerAppends(outcome.binding)).toThrow(expect.objectContaining({ code: "EJOURNAL_UNPROVEN" }));

    expect(ledgerBytes().toString()).toBe("someone else\n");
  });

  test("a file placed there after activation is not opened: the first row is refused and counted", async () => {
    const outcome = await start(true);
    if (outcome.kind !== "bound") throw new Error("the startup should bind");
    activateFencedLedgerAppends(outcome.binding);
    writeFileSync(fixture.ledger, "someone else\n");

    expect(() => appendFencedLedgerRow(row("first", 5), () => {})).toThrow(expect.objectContaining({ code: "EEXIST" }));

    expect(ledgerBytes().toString()).toBe("someone else\n");
  });

  test("the ledger is created by the first row when the path is still free", async () => {
    const outcome = await start(true);
    if (outcome.kind !== "bound") throw new Error("the startup should bind");
    activateFencedLedgerAppends(outcome.binding);

    appendFencedLedgerRow(row("first", 5), () => {});

    expect(ledgerBytes().toString()).toBe(row("first", 5));
  });
});

trimDescribe("the grant that lets a started home activate its appender", () => {
  const notReplayed = expect.objectContaining({ code: "EJOURNAL_NOT_REPLAYED" });
  const planted = (storeId: string, text: string): void => {
    writeFileSync(join(fixture.home, `usage-replay-${storeId}.pending`), `OCX-HOLD-1 ${storeId}\nR ${text}`, { mode: 0o600 });
  };

  test("a startup cancelled after its replay succeeded issues no grant", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const binding = fixture.bound();
    const held = row("h1", 5);
    planted(binding.storeId, held);
    const spawn = (): Worker => {
      const worker = testWorker();
      // Registered before the channel's own listener: the cancellation lands before the reply is handled.
      worker.addEventListener("message", () => cancelLedgerTrim());
      return worker;
    };

    expect(await runLedgerStartup({ home: fixture.home, allowBind: false }, { spawn })).toEqual({ kind: "refused", reason: "cancelled" });

    expect(ledgerBytes().toString()).toBe(LEDGER + held);
    expect(() => activateFencedLedgerAppends(binding)).toThrow(notReplayed);
  });

  test("only the later startup's grant works", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const first = await start(true);
    const second = await start(false);
    if (first.kind !== "bound" || second.kind !== "bound") throw new Error("both startups should bind");

    expect(() => activateFencedLedgerAppends(first.binding)).toThrow(notReplayed);
    activateFencedLedgerAppends(second.binding);
  });

  test("a second startup cancelled at once still withdraws the first one's unspent grant", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const first = await start(true);
    if (first.kind !== "bound") throw new Error("the first startup should bind");

    const second = start(false);
    cancelLedgerTrim();

    expect(await second).toEqual({ kind: "refused", reason: "cancelled" });
    expect(() => activateFencedLedgerAppends(first.binding)).toThrow(notReplayed);
  });

  test("a later startup that is refused leaves no grant from an earlier one", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const first = await start(true);
    if (first.kind !== "bound") throw new Error("the first startup should bind");
    renameSync(fixture.ledger, `${fixture.ledger}.moved`);
    writeFileSync(fixture.ledger, LEDGER);

    expect((await start(false)).kind).toBe("refused");

    expect(() => activateFencedLedgerAppends(first.binding)).toThrow(notReplayed);
  });

  test("a ledger swapped between the worker's proof and activation is refused and receives nothing", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const outcome = await start(true);
    if (outcome.kind !== "bound") throw new Error("the startup should bind");
    renameSync(fixture.ledger, `${fixture.ledger}.moved`);
    writeFileSync(fixture.ledger, LEDGER);
    activateFencedLedgerAppends(outcome.binding);

    expect(() => appendFencedLedgerRow(row("late", 5), () => {})).toThrow(expect.objectContaining({ code: "ELEDGER_IDENTITY" }));

    expect(ledgerBytes().toString()).toBe(LEDGER);
  });
});

trimDescribe("an in-process replay beside a startup worker", () => {
  test("is refused while the worker runs, and each held row lands once", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const binding = fixture.bound();
    const held = row("h1", 5) + row("h2", 5);
    writeFileSync(join(fixture.home, `usage-replay-${binding.storeId}.pending`), `OCX-HOLD-1 ${binding.storeId}\n${held.split("\n").filter(Boolean).map(line => `R ${line}\n`).join("")}`, { mode: 0o600 });
    const stat = statSync(fixture.ledger, { bigint: true });
    const proved = { kind: "nothing-pending", epoch: 0, trimmedPrefixBytes: 0, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: binding.identities.home.mount } } as const;

    const running = start(false);
    for (let waited = 0; waited < 5_000 && !ledgerOperationRunning(); waited += 2) await new Promise(resolve => setTimeout(resolve, 2));
    expect(() => replayHeldLedgerAppends(binding, proved)).toThrow(expect.objectContaining({ code: "EJOURNAL_BUSY" }));

    expect((await running).kind).toBe("bound");
    expect(ledgerBytes().toString()).toBe(LEDGER + held);
    expect(readdirSync(fixture.home).filter(name => name.startsWith("usage-replay"))).toEqual([]);
  });
});

trimDescribe("which ledger may be bound", () => {
  const markerless = (): string[] => [existsSync(join(fixture.home, "usage-store.json")), existsSync(fixture.storeDir)].map(String);

  test("a ledger with a second hard link leaves a markerless home untouched and unbound", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    linkSync(fixture.ledger, join(fixture.home, "usage.alias"));

    expect(await start(true)).toEqual({ kind: "unbound", reason: "unsafe-path" });

    expect(markerless()).toEqual(["false", "false"]);
    expect(ledgerBytes().toString()).toBe(LEDGER);
    expect(statSync(fixture.ledger).nlink).toBe(2);
  });

  test("a ledger that is itself a mount point is neither bound nor resolved on", () => {
    writeFileSync(fixture.ledger, LEDGER);
    const elsewhere = { root: "/file", source: "/dev/other", fsType: "ext4" };
    const probe = (ledgerMount?: typeof elsewhere) => setArchiveStorageProbeForTests({
      platform: "linux",
      mountOf: path => (path === fixture.ledger && ledgerMount ? ledgerMount : path === fixture.archiveDir ? ARCHIVE_MOUNT : HOME_MOUNT),
    });
    probe(elsewhere);
    expect(bindArchiveStore(fixture.home, mintSpendLedgerStorage("usage-store.json"))).toMatchObject({ state: "refused", reason: "unqualified-storage" });
    expect(markerless()).toEqual(["false", "false"]);

    // A home bound while the ledger was on the home's own mount refuses it once the ledger path is another mount.
    probe();
    const binding = fixture.bound();
    probe(elsewhere);
    return resolvePendingTrim(binding, servingThreadLease(fixture.home)).then(outcome => {
      expect(outcome.kind).toBe("cutover-uncertain");
      expect(ledgerBytes().toString()).toBe(LEDGER);
    });
  });
});

trimDescribe("a startup cancelled after the worker decided", () => {
  test("never returns unbound, so a caller cannot choose the plain appender after shutdown began", async () => {
    writeFileSync(fixture.ledger, LEDGER);
    const spawn = (): Worker => {
      const worker = testWorker();
      worker.addEventListener("message", () => cancelLedgerTrim());
      return worker;
    };

    expect(await runLedgerStartup({ home: fixture.home, allowBind: false }, { spawn })).toEqual({ kind: "refused", reason: "cancelled" });
  });
});
