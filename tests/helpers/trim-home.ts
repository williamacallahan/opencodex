import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSpendLedgerOwner, mintSpendLedgerStorage, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import { setArchiveStorageProbeForTests } from "../../src/usage/archive-binding";
import { setCatalogTotalsAdmitted, setUsageLedgerAdmissionStatus } from "../../src/usage/ledger-admission";
import { bindArchiveStore, openArchiveCatalog, type ArchiveCatalog, type BoundArchiveBinding } from "../../src/usage/archive-catalog";
import { removeTreeWithRetry } from "./remove-tree";

import { archiveHostCapable, ArchiveHostUnsupportedError, trimDescribe, trimTest } from "./archive-host";
import { ARCHIVE_MOUNT, HOME_MOUNT } from "./trim-mounts";

export { ARCHIVE_MOUNT, HOME_MOUNT };
/** The real trim worker behind the test storage probe. */
/** The test sets the home variable after the process started, so the worker is given the environment as it is now. */
export const testWorker = (): Worker => new Worker(new URL("./trim-test-worker.ts", import.meta.url).href, { env: { ...process.env } });
export { archiveHostCapable, ArchiveHostUnsupportedError, trimDescribe, trimTest };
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
  /**
   * `memoryBacked` puts the home on `/dev/shm` where it exists (the temp directory otherwise). The catalog commits with
   * journal DELETE and `synchronous = EXTRA`, several fsyncs per commit, so a case that publishes many segments spends its
   * whole budget on storage latency under load. A case that asserts ordering or expiry logic, not durability, may opt in;
   * the durability of the real-disk commit is asserted by its own case.
   */
  constructor(private readonly options: { memoryBacked?: boolean } = {}) {}
  home = "";
  lease: SpendLedgerOwnerLease | undefined;
  private previous: string | undefined;
  private catalogs: ArchiveCatalog[] = [];

  setup(): void {
    if (!archiveHostCapable) throw new ArchiveHostUnsupportedError();
    this.previous = process.env.OPENCODEX_HOME;
    const root = this.options.memoryBacked && process.platform === "linux" && existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
    this.home = realpathSync(mkdtempSync(join(root, "ocx-trim-")));
    process.env.OPENCODEX_HOME = this.home;
    mkdirSync(join(this.home, "usage-archive"), { mode: 0o700 });
    this.lease = acquireSpendLedgerOwner(this.home);
    setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === this.archiveDir ? ARCHIVE_MOUNT : HOME_MOUNT) });
  }

  teardown(): void {
    for (const catalog of this.catalogs) catalog.close();
    this.catalogs = [];
    setArchiveStorageProbeForTests(null);
    this.lease?.release();
    this.lease = undefined;
    // Releasing the lease makes the retention owner mark the ledger `failed` (usage-ledger-retention.ts:101). A suite that already reset the
    // status before this teardown would hand that to the next suite in the same process, whose readers would answer 503 usage_ledger_unavailable.
    setUsageLedgerAdmissionStatus("ready");
    // The retention owner's last stop closes catalog-totals admission for the process (usage-ledger-retention.ts:202); a fresh process starts open.
    setCatalogTotalsAdmitted(true);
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
