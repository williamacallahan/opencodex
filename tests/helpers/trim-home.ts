import { describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSpendLedgerOwner, mintSpendLedgerStorage, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import { setArchiveStorageProbeForTests } from "../../src/usage/archive-binding";
import { bindArchiveStore, openArchiveCatalog, type ArchiveCatalog, type BoundArchiveBinding } from "../../src/usage/archive-catalog";
import { removeTreeWithRetry } from "./remove-tree";

import { ARCHIVE_MOUNT, HOME_MOUNT } from "./trim-mounts";

export { ARCHIVE_MOUNT, HOME_MOUNT };
/** The real trim worker behind the test storage probe. */
/** The test sets the home variable after the process started, so the worker is given the environment as it is now. */
export const testWorker = (): Worker => new Worker(new URL("./trim-test-worker.ts", import.meta.url).href, { env: { ...process.env } });
/**
 * A trim never runs on Windows: the archive store refuses it as `unsupported-platform`, and the cutover a trim installs
 * renames the ledger over a file a reader holds open, which Windows refuses with EPERM. Cases that need either have no
 * Windows counterpart, whatever storage probe the test installs.
 */
export const trimDescribe = describe.skipIf(process.platform === "win32");
export const trimTest = test.skipIf(process.platform === "win32");
export const MAX_BYTES = 1024 * 1024;
export const SUCCESSOR_LIMIT = Math.floor(MAX_BYTES * 0.9);

/** One ~1 KiB row; the padding makes a few hundred rows exceed the one-MiB ceiling. */
export function row(id: string, pad = 900, timestamp?: number): string {
  const time = timestamp ?? 1_700_000_000_000 + Number(id.replace(/\D/g, "") || 0);
  return `${JSON.stringify({ requestId: id, timestamp: time, provider: "mock", model: "m".repeat(pad) })}\n`;
}
export const rowsFrom = (start: number, count: number, pad?: number): string => Array.from({ length: count }, (_, index) => row(`r${start + index}`, pad)).join("");
/** Request ids of the rows that parse; a fragment fenced by NUL and LF is not a row. */
export const idsIn = (bytes: Buffer): string[] => bytes.toString("utf8").split("\n").flatMap(line => {
  try { return [(JSON.parse(line) as { requestId: string }).requestId]; } catch { return []; }
});
export const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A fresh config home on a temp directory with the spend lease held and the storage probe replaced; never the real home. */
export class TrimHome {
  home = "";
  lease: SpendLedgerOwnerLease | undefined;
  private previous: string | undefined;
  private catalogs: ArchiveCatalog[] = [];

  setup(): void {
    this.previous = process.env.OPENCODEX_HOME;
    this.home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-trim-")));
    process.env.OPENCODEX_HOME = this.home;
    mkdirSync(join(this.home, "usage-archive"));
    this.lease = acquireSpendLedgerOwner(this.home);
    setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === this.archiveDir ? ARCHIVE_MOUNT : HOME_MOUNT) });
  }

  teardown(): void {
    for (const catalog of this.catalogs) catalog.close();
    this.catalogs = [];
    setArchiveStorageProbeForTests(null);
    this.lease?.release();
    this.lease = undefined;
    if (this.previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = this.previous;
    removeTreeWithRetry(this.home);
  }

  get archiveDir(): string { return join(this.home, "usage-archive"); }
  get storeDir(): string { return join(this.archiveDir, ".opencodex-usage-store"); }
  get catalogPath(): string { return join(this.storeDir, "catalog.sqlite"); }
  get ledger(): string { return join(this.home, "usage.jsonl"); }

  bound(): BoundArchiveBinding {
    const state = bindArchiveStore(this.home, mintSpendLedgerStorage("usage-store.json"));
    if (state.state !== "bound") throw new Error(`expected a bound binding, got ${JSON.stringify(state)}`);
    return state;
  }

  ownerCatalog(binding: BoundArchiveBinding): ArchiveCatalog {
    const catalog = openArchiveCatalog(binding, "owner");
    this.catalogs.push(catalog);
    return catalog;
  }

  /** What is durable now, read through a connection of its own. */
  durable<T>(binding: BoundArchiveBinding, read: (catalog: ArchiveCatalog) => T): T {
    const catalog = openArchiveCatalog(binding, "read-only");
    try { return read(catalog); } finally { catalog.close(); }
  }

  closeCatalogs(): void {
    for (const catalog of this.catalogs) catalog.close();
    this.catalogs = [];
  }

  prefixFiles(): string[] { return readdirSync(this.storeDir).filter(name => name.startsWith("segment-")); }
  successorFiles(): string[] { return readdirSync(this.home).filter(name => name.startsWith("usage.jsonl.")); }
}
