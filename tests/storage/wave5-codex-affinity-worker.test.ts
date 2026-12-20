import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { lstatSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { codexConversationKeyFor } from "../../src/codex/lineage";
import {
  commitCodexAffinityViaWorker,
  shutdownCodexAffinityWorker,
} from "../../src/codex/routing/codex-affinity-worker-client";
import { registerThreadAffinityLiveState } from "../../src/codex/routing/thread-affinity";
import {
  adoptStoredThreadRows,
  awaitCodexAffinityWorkerFlushesForTests,
  codexAffinityIdentityFence,
  recordThreadBind,
  registerCodexAffinityLiveState,
  resetCodexAffinityStoreForTests,
} from "../../src/codex/routing/thread-affinity-store";
import { runOptionalAsyncFlushHooks } from "../../src/lib/optional-shutdown-hooks";
import {
  resetRuntimeTelemetryForTests,
  snapshotRuntimeTelemetryCounters,
} from "../../src/lib/runtime-telemetry-store";
import { acquireSpendLedgerOwner, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let priorHome: string | undefined;
let lease: SpendLedgerOwnerLease | undefined;
let live: { accountId: string; identityFence: string; createdAt: number; lastUsedAt: number } | undefined;

const dbPath = () => join(home, "codex-affinity.sqlite");
const convKey = () => codexConversationKeyFor("wave5-family", "wave5-thread");

function seedAccount(): string {
  saveCodexAccountCredential("account-a", {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 60_000,
    chatgptAccountId: "chat-account",
  });
  return codexAffinityIdentityFence("account-a")!;
}

beforeEach(() => {
  priorHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-wave5-affinity-"));
  process.env.OPENCODEX_HOME = home;
  live = undefined;
  resetRuntimeTelemetryForTests();
  registerCodexAffinityLiveState({
    thread: () => live,
    issuer: () => undefined,
    clearLive: () => { live = undefined; },
  });
});

afterEach(async () => {
  await shutdownCodexAffinityWorker();
  lease?.release();
  lease = undefined;
  resetCodexAffinityStoreForTests();
  registerThreadAffinityLiveState();
  if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = priorHome;
  removeTreeWithRetry(home);
});

test("runtime batch flush commits via worker, records affinity telemetry, and preserves clean shutdown restore", async () => {
  lease = acquireSpendLedgerOwner();
  const fence = seedAccount();
  const now = Date.now();
  // Enqueue >= BATCH_SIZE (256) ops to trigger scheduleFlush() timer at 0 ms via the worker.
  for (let i = 0; i < 256; i++) {
    const k = codexConversationKeyFor("wave5-family", `thread-${i}`);
    live = { accountId: "account-a", identityFence: fence, createdAt: now - 1000, lastUsedAt: now - 1000 };
    recordThreadBind(k, "legacy", {
      scope: "legacy",
      accountId: "account-a",
      fence,
      createdAt: live.createdAt,
      lastUsedAt: live.lastUsedAt,
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
  await awaitCodexAffinityWorkerFlushesForTests();

  const reader = new Database(dbPath(), { readonly: true });
  const rowCount = reader.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM threads").get()?.n ?? 0;
  reader.close();
  expect(rowCount).toBe(256);

  const telemetry = snapshotRuntimeTelemetryCounters();
  expect(telemetry.storageWriteDuration.affinity.count).toBeGreaterThanOrEqual(1);
  expect(telemetry.storageWriteFailures.affinity).toBe(0);

  // Bind one more row and shut down through the lifecycle async flush hook + lease release.
  const finalKey = convKey();
  live = { accountId: "account-a", identityFence: fence, createdAt: now, lastUsedAt: now };
  recordThreadBind(finalKey, "legacy", {
    scope: "legacy",
    accountId: "account-a",
    fence,
    createdAt: now,
    lastUsedAt: now,
  });
  await runOptionalAsyncFlushHooks(2_000);
  lease.release();
  lease = undefined;

  const metaReader = new Database(dbPath(), { readonly: true });
  const cleanVal = metaReader.query<{ value: number }, []>("SELECT value FROM meta WHERE name='clean'").get()?.value;
  metaReader.close();
  expect(cleanVal).toBe(1);

  lease = acquireSpendLedgerOwner();
  expect(adoptStoredThreadRows(finalKey, Date.now())).toHaveLength(1);
});

test("worker refuses writes when the database file identity was replaced", async () => {
  lease = acquireSpendLedgerOwner();
  const fence = seedAccount();
  const now = Date.now();
  recordThreadBind(convKey(), "legacy", {
    scope: "legacy",
    accountId: "account-a",
    fence,
    createdAt: now,
    lastUsedAt: now,
  });
  const stat = lstatSync(dbPath(), { bigint: true });
  const movedPath = `${dbPath()}.orig`;
  renameSync(dbPath(), movedPath);
  writeFileSync(dbPath(), "replacement", { mode: 0o600 });

  const reply = await commitCodexAffinityViaWorker({
    dbPath: dbPath(),
    fileIdentity: { dev: stat.dev, ino: stat.ino },
    ops: [{ sql: "DELETE FROM threads", args: [] }],
    threadTouches: [],
    issuerTouches: [],
    capRows: false,
  });
  // Restore the original DB inode so teardown's clean shutdown flush closes the original file cleanly.
  renameSync(movedPath, dbPath());
  expect(reply.ok).toBe(false);
  if (!reply.ok) expect(reply.error).toBe("replaced");
});
