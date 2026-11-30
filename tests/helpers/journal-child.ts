import { join } from "node:path";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { ARCHIVE_MOUNT, HOME_MOUNT, MAX_BYTES, type TrimHome } from "./trim-home";

export const REPO = join(import.meta.dir, "..", "..");

/**
 * What every journal child starts with: the storage probe the trim-crash children use, the spend
 * lease for the fixture's home, and the bound home. `proved()` stands for a resolution that found
 * the ledger path unchanged; the handoff test uses the real resolution instead.
 */
export const PRELUDE = `
const repo = process.env.REPO;
const c = JSON.parse(process.env.CASE);
const binding = await import(repo + "/src/usage/archive-binding.ts");
binding.setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === c.archiveDir ? c.archiveMount : c.homeMount) });
const owner = await import(repo + "/src/lib/spend-ledger-owner.ts");
owner.acquireSpendLedgerOwner(c.home);
const catalogs = await import(repo + "/src/usage/archive-catalog.ts");
const appender = await import(repo + "/src/usage/ledger-append.ts");
const replay = await import(repo + "/src/usage/ledger-append-replay.ts");
const journal = await import(repo + "/src/usage/ledger-append-journal.ts");
const io = await import(repo + "/src/usage/ledger-append-io.ts");
const fs = await import("node:fs");
const ledger = c.home + "/usage.jsonl";
const bound = catalogs.inspectArchiveBinding(c.home);
const proved = () => {
  const stat = fs.statSync(ledger, { bigint: true });
  return { kind: "nothing-pending", epoch: 0, live: { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString(), mount: c.homeMount }, trimmedPrefixBytes: 0 };
};
const kill = () => process.kill(process.pid, "SIGKILL");
/** Kills the process at the nth time the journal reaches a named step. */
const killAtCheckpoint = (name, nth = 1) => {
  let seen = 0;
  journal.setHeldLedgerJournalCheckpointForTests(point => { if (point === name && ++seen >= nth) kill(); });
};
/**
 * A REAL short write: the first journaled row is written to the live ledger descriptor in part (the
 * write step the appender's own tests use), and the process dies on the spot. Left behind: a row cut in
 * the middle, and whatever the journal had made durable before that write.
 */
const killAfterShortFirstRowWrite = (bytes = 10) => {
  let armed = false;
  journal.setHeldLedgerJournalCheckpointForTests(point => { armed = point === "row-writing"; });
  io.setLedgerWriteStepForTests((fd, buffer, offset, length) => {
    if (!armed) return fs.writeSync(fd, buffer, offset, length);
    const wrote = fs.writeSync(fd, buffer, offset, Math.min(length, bytes));
    kill();
    return wrote;
  });
};
`;

export interface ChildResult { signalCode: string | null; exitCode: number | null; stdout: string; stderr: string }

/** Runs `script` in a child bound to the fixture's home; this process lets go of the spend lease for the child's lifetime. */
export function runJournalChild(fixture: TrimHome, script: string, extra: Record<string, unknown>, timeoutMs?: number): ChildResult {
  fixture.closeCatalogs();
  fixture.lease?.release();
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    env: {
      ...process.env, OPENCODEX_HOME: fixture.home, REPO,
      CASE: JSON.stringify({ home: fixture.home, archiveDir: fixture.archiveDir, homeMount: HOME_MOUNT, archiveMount: ARCHIVE_MOUNT, maxBytes: MAX_BYTES, ...extra }),
    },
  });
  fixture.lease = acquireSpendLedgerOwner(fixture.home);
  return { signalCode: child.signalCode ?? null, exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}
