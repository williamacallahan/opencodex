import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import {
  clearUpstreamHealthState,
  flushCodexHealthCooldowns,
  noteScopedCodexSuccess,
  reloadCodexHealthCooldownsForTests,
  scopedHealthFor,
  setScopedHealth,
} from "../../src/codex/routing/health-store";
import {
  cancelPendingAccountQuotaPersist,
  flushAccountQuotaPersistence,
  QUOTA_TIMESTAMP_ONLY_COALESCE_MS,
  readPersistedAccountQuotas,
  readPersistedKiroVerdicts,
  schedulePersistAccountQuotas,
} from "../../src/providers/account-quota-disk";
import { CONFIG_UNINSTALL_MANIFEST, ConfigUninstallInProgressError, recordOwnedConfigPath } from "../../src/lib/config-ownership";
import { SessionAffinitySqliteHandle } from "../../src/lib/session-affinity-sqlite";
import {
  AGY_AFFINITY_IDLE_TTL_MS,
  AgySessionAffinityStore,
  agyAffinityPath,
  agySessionDigest,
} from "../../src/server/agy-session-affinity-store";
import {
  AFFINITY_IDLE_TTL_MS,
  AnthropicSessionAffinityStore,
  anthropicAffinityDigest,
  anthropicAffinityPath,
} from "../../src/oauth/anthropic-session-affinity-store";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { antigravityLoginIdentity } from "../../src/providers/antigravity-quota-identity";
import { runOptionalAsyncFlushHooks } from "../../src/lib/optional-shutdown-hooks";
import { settleBackgroundWork } from "../../src/lib/background-work";
import {
  resetRuntimeTelemetryForTests,
  snapshotRuntimeTelemetryCounters,
} from "../../src/lib/runtime-telemetry-store";
import type { ProviderQuota } from "../../src/providers/quota-types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let home = "";
const agyStores: AgySessionAffinityStore[] = [];
const anthropicStores: AnthropicSessionAffinityStore[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-storage-wal-coalesce-"));
  process.env.OPENCODEX_HOME = home;
  clearUpstreamHealthState();
  reloadCodexHealthCooldownsForTests();
  cancelPendingAccountQuotaPersist();
  resetRuntimeTelemetryForTests();
});

afterEach(async () => {
  for (const store of agyStores.splice(0)) {
    await store.flush();
    store.resetMemory();
  }
  for (const store of anthropicStores.splice(0)) {
    await store.flush();
    store.resetMemory();
  }
  clearUpstreamHealthState();
  cancelPendingAccountQuotaPersist();
  await settleBackgroundWork({ timeoutMs: 5_000 });
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

describe("Codex health cooldown async persistence and reserveSuccess coalescing", () => {
  test("skips rewrites on minor reserveSuccess.at advances within TTL, flushes on shutdown, and writes asynchronously past window", async () => {
    const now = Date.now();
    const t0 = now - 20 * 60_000;
    const accountId = "seat-reserve-coalesce";
    const credGen = saveCodexAccountCredential(accountId, {
      accessToken: "fixture-codex-access",
      refreshToken: "fixture-codex-refresh",
      expiresAt: now + 3_600_000,
      chatgptAccountId: accountId,
    });

    noteScopedCodexSuccess(accountId, "reserve", t0, credGen);
    expect(flushCodexHealthCooldowns()).toBe(true);

    const cooldownPath = join(home, "codex-health-cooldowns.json");
    expect(existsSync(cooldownPath)).toBe(true);
    const initialIno = statSync(cooldownPath).ino;
    const key = `s\0${accountId}\0reserve`;
    expect(JSON.parse(readFileSync(cooldownPath, "utf8"))[key].reserveSuccess.at).toBe(t0);

    // Minor advance (10s inside the 6h Reserve evidence TTL) must not rewrite disk.
    resetRuntimeTelemetryForTests();
    noteScopedCodexSuccess(accountId, "reserve", t0 + 10_000, credGen);
    expect(flushCodexHealthCooldowns()).toBe(true);
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(0);
    expect(statSync(cooldownPath).ino).toBe(initialIno);
    expect(JSON.parse(readFileSync(cooldownPath, "utf8"))[key].reserveSuccess.at).toBe(t0);

    // Clean async shutdown flush persists the deferred minor advance.
    await runOptionalAsyncFlushHooks();
    expect(JSON.parse(readFileSync(cooldownPath, "utf8"))[key].reserveSuccess.at).toBe(t0 + 10_000);

    // Advance past the 15-minute coalesce interval triggers an async background write without explicit flush.
    const tLater = t0 + 16 * 60_000;
    resetRuntimeTelemetryForTests();
    noteScopedCodexSuccess(accountId, "reserve", tLater, credGen);
    await new Promise(resolve => setTimeout(resolve, 1_150));
    expect((await settleBackgroundWork({ timeoutMs: 5_000 })).settled).toBe(true);
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(readFileSync(cooldownPath, "utf8"))[key].reserveSuccess.at).toBe(tLater);
  }, 10_000);

  test("does not rewrite when a probe lease moved lastProbeAt and restored it before the flush", async () => {
    const now = Date.now();
    const t0 = now - 20 * 60_000;
    const accountId = "seat-reserve-lease-revert";
    const credGen = saveCodexAccountCredential(accountId, {
      accessToken: "fixture-codex-access",
      refreshToken: "fixture-codex-refresh",
      expiresAt: now + 3_600_000,
      chatgptAccountId: accountId,
    });
    noteScopedCodexSuccess(accountId, "reserve", t0, credGen);
    expect(flushCodexHealthCooldowns()).toBe(true);
    const cooldownPath = join(home, "codex-health-cooldowns.json");
    const initialIno = statSync(cooldownPath).ino;
    const key = `s\0${accountId}\0reserve`;

    // A probe lease sets lastProbeAt (a real change that marks the row dirty) and its release
    // restores the prior value, leaving only the Reserve success time advanced at flush time.
    const persisted = scopedHealthFor(accountId, "reserve")!;
    resetRuntimeTelemetryForTests();
    setScopedHealth(accountId, "reserve", { ...persisted, lastProbeAt: now });
    setScopedHealth(accountId, "reserve", persisted);
    noteScopedCodexSuccess(accountId, "reserve", t0 + 10_000, credGen);
    await new Promise(resolve => setTimeout(resolve, 1_150));
    expect((await settleBackgroundWork({ timeoutMs: 5_000 })).settled).toBe(true);
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(0);
    expect(statSync(cooldownPath).ino).toBe(initialIno);

    // The deferred advance is still saved by the clean shutdown flush.
    await runOptionalAsyncFlushHooks();
    expect(JSON.parse(readFileSync(cooldownPath, "utf8"))[key].reserveSuccess.at).toBe(t0 + 10_000);
  }, 10_000);
});

describe("provider account quota disk semantic coalescing", () => {
  test("skips timestamp-only and key-order-only rewrites while persisting meaningful quota or verdict changes", async () => {
    const now = Date.now();
    const future = now + 3_600_000;
    const anthKey = "anthropic\0acct-a";
    const cursorKey = "cursor\0acct-b";
    const makeAnth = (percent: number, at: number): ProviderQuota => ({
      fiveHourPercent: percent,
      fiveHourResetAt: future,
      customWindows: [{ label: "Opus", scope: "model", percent: 18, resetAt: future, observedAt: at }],
      resetGrant: { eligible: true, remainingCount: 1, observedAt: at, validUntil: future, source: "intercept" },
      updatedAt: at,
    });

    schedulePersistAccountQuotas(() => [
      [anthKey, makeAnth(25, now)],
      [cursorKey, { monthlyPercent: 40, updatedAt: now }],
    ]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(1);

    // Identical semantic bars with newer timestamps and swapped map order must not rewrite disk.
    schedulePersistAccountQuotas(() => [
      [cursorKey, { monthlyPercent: 40, updatedAt: now + 5_000 }],
      [anthKey, makeAnth(25, now + 5_000)],
    ]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(1);

    // A meaningful bar change persists immediately on flush.
    schedulePersistAccountQuotas(() => [
      [anthKey, makeAnth(26, now + 10_000)],
      [cursorKey, { monthlyPercent: 40, updatedAt: now + 10_000 }],
    ]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(2);
    expect(readPersistedAccountQuotas(now + 10_000).get(anthKey)?.fiveHourPercent).toBe(26);

    // Kiro verdict timestamp-only refresh coalesces, while exhausted flip persists immediately.
    const kiroKey = "kiro\0acct-k";
    const identity = "a".repeat(64);
    schedulePersistAccountQuotas(
      () => [[kiroKey, { monthlyPercent: 50, updatedAt: now + 12_000, identity }]],
      () => [[kiroKey, { exhausted: false, identity, observedAt: now + 12_000 }]],
    );
    await flushAccountQuotaPersistence();
    const afterKiroFirst = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
    expect(afterKiroFirst).toBe(3);

    schedulePersistAccountQuotas(
      () => [[kiroKey, { monthlyPercent: 50, updatedAt: now + 15_000, identity }]],
      () => [[kiroKey, { exhausted: false, identity, observedAt: now + 15_000 }]],
    );
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(afterKiroFirst);

    schedulePersistAccountQuotas(
      () => [[kiroKey, { monthlyPercent: 50, updatedAt: now + 16_000, identity }]],
      () => [[kiroKey, { exhausted: true, identity, observedAt: now + 16_000 }]],
    );
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(afterKiroFirst + 1);
    expect(readPersistedKiroVerdicts(now + 16_000).get(kiroKey)?.exhausted).toBe(true);

    // Adding observedAt/passiveObservedAt presence flips semantic signature and writes immediately.
    const countBeforePresence = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
    schedulePersistAccountQuotas(() => [
      [anthKey, { fiveHourPercent: 26, fiveHourResetAt: future, customWindows: [{ label: "Opus", scope: "model", percent: 18, resetAt: future }], updatedAt: now + 20_000 }],
      [cursorKey, { monthlyPercent: 40, updatedAt: now + 20_000 }],
    ]);
    await flushAccountQuotaPersistence();
    const afterAbsent = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
    expect(afterAbsent).toBe(countBeforePresence + 1);

    schedulePersistAccountQuotas(() => [
      [anthKey, { fiveHourPercent: 26, fiveHourResetAt: future, customWindows: [{ label: "Opus", scope: "model", percent: 18, resetAt: future, observedAt: now + 21_000 }], updatedAt: now + 21_000 }],
      [cursorKey, { monthlyPercent: 40, updatedAt: now + 21_000 }],
    ]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(afterAbsent + 1);

    // Per-row watermark: advancing row A past QUOTA_TIMESTAMP_ONLY_COALESCE_MS writes even if row B barely moved.
    const countBeforePerRow = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
    schedulePersistAccountQuotas(() => [
      [anthKey, { fiveHourPercent: 26, fiveHourResetAt: future, customWindows: [{ label: "Opus", scope: "model", percent: 18, resetAt: future, observedAt: now + 21_000 + QUOTA_TIMESTAMP_ONLY_COALESCE_MS + 1_000 }], updatedAt: now + 21_000 + QUOTA_TIMESTAMP_ONLY_COALESCE_MS + 1_000 }],
      [cursorKey, { monthlyPercent: 40, updatedAt: now + 22_000 }],
    ]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforePerRow + 1);

    // A coalesced timestamp refresh is still flushed on shutdown when forceCoalesced=true.
    const countBeforeShutdown = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
    const shutdownTs = now + 21_000 + QUOTA_TIMESTAMP_ONLY_COALESCE_MS + 6_000;
    schedulePersistAccountQuotas(() => [
      [anthKey, { fiveHourPercent: 26, fiveHourResetAt: future, customWindows: [{ label: "Opus", scope: "model", percent: 18, resetAt: future, observedAt: shutdownTs }], updatedAt: shutdownTs }],
      [cursorKey, { monthlyPercent: 40, updatedAt: now + 23_000 }],
    ]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeShutdown);
    await flushAccountQuotaPersistence(500, true);
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeShutdown + 1);
    expect(readPersistedAccountQuotas(shutdownTs + 1_000).get(anthKey)?.updatedAt).toBe(shutdownTs);

    // Continuous fractional Antigravity drift < 5 percentage points inside (0, 100) coalesces;
    // >= 5% shifts, 0%/100% boundaries, and shutdown flushes persist immediately.
    const agyKey = "google-antigravity\0acct-g";
    const countBeforeAgy = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
    const makeAgy = (percent: number, ts: number) => ({
      customWindows: [{ label: "Gem", percent, resetAt: future }],
      updatedAt: ts,
    });
    schedulePersistAccountQuotas(() => [[agyKey, makeAgy(15.994304, shutdownTs + 2_000)]]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeAgy + 1);

    schedulePersistAccountQuotas(() => [[agyKey, makeAgy(15.556246, shutdownTs + 32_000)]]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeAgy + 1);

    // Crossing >= 5 percentage points from last persisted snapshot writes immediately.
    schedulePersistAccountQuotas(() => [[agyKey, makeAgy(21.1, shutdownTs + 62_000)]]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeAgy + 2);

    // Hitting 100% or 0% boundary writes immediately even when delta is < 5 percentage points.
    schedulePersistAccountQuotas(() => [[agyKey, makeAgy(99.87, shutdownTs + 92_000)]]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeAgy + 3);
    schedulePersistAccountQuotas(() => [[agyKey, makeAgy(100, shutdownTs + 100_000)]]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeAgy + 4);
    schedulePersistAccountQuotas(() => [[agyKey, makeAgy(0.45, shutdownTs + 110_000)]]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeAgy + 5);
    schedulePersistAccountQuotas(() => [[agyKey, makeAgy(0, shutdownTs + 120_000)]]);
    await flushAccountQuotaPersistence();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(countBeforeAgy + 6);
  });
});

describe("SQLite WAL affinity storage and idempotent JSON migration", () => {
  test("AgySessionAffinityStore migrates legacy agy-session-affinity.json once into SQLite WAL without dropping active pins", async () => {
    const now = Date.now();
    const acctA = {
      id: "agy-a",
      credential: { access: "fixture-agy-a", refresh: "fixture-ref-a", expires: now + 3_600_000, accountId: "login-agy-a" },
    };
    const acctB = {
      id: "agy-b",
      credential: { access: "fixture-agy-b", refresh: "fixture-ref-b", expires: now + 3_600_000, accountId: "login-agy-b" },
    };
    const snapshot = { activeAccountId: acctA.id, accounts: [acctA, acctB] };
    const fenceOf = (acct: typeof acctA) => createHash("sha256")
      .update("opencodex/agy-affinity/login/v1\0")
      .update(antigravityLoginIdentity(acct.id, acct.credential))
      .digest("hex");

    const d1 = agySessionDigest("agy-session-1");
    const d2 = agySessionDigest("agy-session-2");
    const dExpired = agySessionDigest("agy-session-expired");
    const dWrongFence = agySessionDigest("agy-session-wrong-fence");
    const legacyPath = join(home, "agy-session-affinity.json");
    const legacyBody = JSON.stringify({
      version: 1,
      entries: {
        [d1]: { accountId: acctA.id, lastUsedAt: now - 5_000, loginFence: fenceOf(acctA) },
        [d2]: { accountId: acctB.id, lastUsedAt: now - 2_000, loginFence: fenceOf(acctB) },
        [dExpired]: { accountId: acctA.id, lastUsedAt: now - AGY_AFFINITY_IDLE_TTL_MS - 1_000, loginFence: fenceOf(acctA) },
        [dWrongFence]: { accountId: acctA.id, lastUsedAt: now - 1_000, loginFence: "0".repeat(64) },
      },
    });
    writeFileSync(legacyPath, legacyBody);

    const dbPath = agyAffinityPath(home);
    expect(dbPath.endsWith(".sqlite")).toBe(true);

    const store = new AgySessionAffinityStore();
    agyStores.push(store);
    expect(store.get(d1, snapshot as never, now)?.accountId).toBe(acctA.id);
    expect(store.get(d2, snapshot as never, now)?.accountId).toBe(acctB.id);
    expect(store.get(dExpired, snapshot as never, now)).toBeUndefined();
    expect(store.get(dWrongFence, snapshot as never, now)).toBeUndefined();

    // Verify SQLite WAL database was created with migrated active rows and migration marker.
    expect(existsSync(dbPath)).toBe(true);
    const db = new Database(dbPath, { readonly: true });
    try {
      const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
      expect(mode?.toLowerCase()).toBe("wal");
      const meta = db.query<{ value: string }, []>("SELECT value FROM meta WHERE name = 'migrated_json'").get();
      expect(meta?.value).toBe("1");
      const rows = db.query<{ session_digest: string; account_id: string }, []>(
        "SELECT session_digest, account_id FROM entries ORDER BY last_used_at ASC",
      ).all();
      expect(rows).toEqual([
        { session_digest: d1, account_id: acctA.id },
        { session_digest: d2, account_id: acctB.id },
      ]);
    } finally {
      db.close();
    }

    // Incremental update writes to SQLite WAL and records affinity telemetry without rewriting legacy JSON.
    const d3 = agySessionDigest("agy-session-3");
    resetRuntimeTelemetryForTests();
    store.set(d3, acctB.id, snapshot as never, now + 1_000);
    await store.flush();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.affinity.count).toBeGreaterThanOrEqual(1);
    expect(readFileSync(legacyPath, "utf8")).toBe(legacyBody);

    // Deleting d1 (via account pause) persists to SQLite and stays deleted across restart despite legacy JSON existing.
    const snapshotPausedA = { activeAccountId: acctB.id, accounts: [{ ...acctA, paused: true }, acctB] };
    expect(store.get(d1, snapshotPausedA as never, now + 2_000)).toBeUndefined();
    await store.flush();
    store.resetMemory();
    expect(store.get(d1, snapshot as never, now + 3_000)).toBeUndefined();
    expect(store.get(d2, snapshot as never, now + 3_000)?.accountId).toBe(acctB.id);
    expect(store.get(d3, snapshot as never, now + 3_000)?.accountId).toBe(acctB.id);
  });

  test("AnthropicSessionAffinityStore migrates legacy anthropic-affinity-*.json once into SQLite WAL idempotently", async () => {
    const now = Date.now();
    await saveCredential("anthropic", {
      access: "fixture-anth-access-a", refresh: "fixture-anth-ref-a", expires: now + 3_600_000, accountId: "anth-acct-a",
    });
    await saveCredential("anthropic", {
      access: "fixture-anth-access-b", refresh: "fixture-anth-ref-b", expires: now + 3_600_000, accountId: "anth-acct-b",
    });
    const [acctA, acctB] = getAccountSet("anthropic")!.accounts;
    const fenceOf = (loginId: string) => createHash("sha256")
      .update(`opencodex/anthropic-affinity/login/v1\0${loginId}`)
      .digest("hex");

    const instanceDigest = createHash("sha256")
      .update("opencodex/anthropic-affinity/instance/v1\0anthropic")
      .digest("hex");
    const legacyPath = join(home, `anthropic-affinity-${instanceDigest}.json`);
    const dA = anthropicAffinityDigest("anthropic", "anth-session-a");
    const dB = anthropicAffinityDigest("anthropic", "anth-session-b");
    const dExpired = anthropicAffinityDigest("anthropic", "anth-session-expired");
    const dWrongFence = anthropicAffinityDigest("anthropic", "anth-session-wrong-fence");
    writeFileSync(legacyPath, JSON.stringify({
      version: 1,
      entries: [
        { sessionDigest: dA, accountId: acctA!.id, lastUsedAt: now - 4_000, loginFence: fenceOf(acctA!.loginId!) },
        { sessionDigest: dB, accountId: acctB!.id, lastUsedAt: now - 2_000, loginFence: fenceOf(acctB!.loginId!) },
        { sessionDigest: dExpired, accountId: acctA!.id, lastUsedAt: now - AFFINITY_IDLE_TTL_MS - 1_000, loginFence: fenceOf(acctA!.loginId!) },
        { sessionDigest: dWrongFence, accountId: acctA!.id, lastUsedAt: now - 1_000, loginFence: "f".repeat(64) },
      ],
    }));

    const dbPath = anthropicAffinityPath(home, "anthropic");
    expect(dbPath.endsWith(".sqlite")).toBe(true);

    const store = new AnthropicSessionAffinityStore("anthropic");
    anthropicStores.push(store);
    expect(store.get(dA)?.accountId).toBe(acctA!.id);
    expect(store.get(dB)?.accountId).toBe(acctB!.id);
    expect(store.get(dExpired)).toBeUndefined();
    expect(store.get(dWrongFence)).toBeUndefined();

    expect(existsSync(dbPath)).toBe(true);
    const db = new Database(dbPath, { readonly: true });
    try {
      const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
      expect(mode?.toLowerCase()).toBe("wal");
      const meta = db.query<{ value: string }, []>("SELECT value FROM meta WHERE name = 'migrated_json'").get();
      expect(meta?.value).toBe("1");
      const rows = db.query<{ session_digest: string; account_id: string }, []>(
        "SELECT session_digest, account_id FROM entries ORDER BY last_used_at ASC",
      ).all();
      expect(rows).toEqual([
        { session_digest: dA, account_id: acctA!.id },
        { session_digest: dB, account_id: acctB!.id },
      ]);
    } finally {
      db.close();
    }

    // Incremental single-row delete persists without losing sibling seat.
    expect(store.delete(dA)).toBe(true);
    expect(await store.flushConfirmed()).toBe(true);
    store.resetMemory();
    expect(store.get(dA)).toBeUndefined();
    expect(store.get(dB)?.accountId).toBe(acctB!.id);

    // Full clear persists and never re-imports legacy JSON on restart.
    store.clear();
    expect(await store.flushConfirmed()).toBe(true);
    store.resetMemory();
    expect(store.size).toBe(0);
    expect(store.get(dA)).toBeUndefined();
    expect(store.get(dB)).toBeUndefined();
  });

  test("recovers from a 0-byte interrupted SQLite file via legacy JSON migration and honors uninstall tombstones on open handles", async () => {
    const now = Date.now();
    recordOwnedConfigPath(home, join(home, "seed.json"));
    const acctA = {
      id: "agy-zero",
      credential: { access: "fixture-agy-zero", refresh: "fixture-ref-zero", expires: now + 3_600_000, accountId: "login-agy-zero" },
    };
    const snapshot = { activeAccountId: acctA.id, accounts: [acctA] };
    const fenceA = createHash("sha256")
      .update("opencodex/agy-affinity/login/v1\0")
      .update(antigravityLoginIdentity(acctA.id, acctA.credential))
      .digest("hex");
    const d1 = agySessionDigest("zero-byte-recovery-session");
    const legacyPath = join(home, "agy-session-affinity.json");
    const dbPath = agyAffinityPath(home);
    writeFileSync(legacyPath, JSON.stringify({
      version: 1,
      entries: { [d1]: { accountId: acctA.id, lastUsedAt: now - 2_000, loginFence: fenceA } },
    }));
    // Simulate a crash right after creating the empty .sqlite file before schema init.
    writeFileSync(dbPath, "");

    const store = new AgySessionAffinityStore();
    agyStores.push(store);
    expect(store.get(d1, snapshot as never, now)?.accountId).toBe(acctA.id);
    store.resetMemory();
    expect(store.get(d1, snapshot as never, now + 1_000)?.accountId).toBe(acctA.id);

    // An open handle (already preparedForWrite) stops writing immediately once an uninstall tombstone appears.
    const handle = new SessionAffinitySqliteHandle(dbPath, home);
    try {
      handle.loadOrMigrate({});
      handle.commitDelta({
        clearAll: false,
        upserts: [{ sessionDigest: agySessionDigest("pre-tombstone"), accountId: acctA.id, loginFence: fenceA, lastUsedAt: now + 1_500 }],
        deletes: [],
      });
      const manifestPath = join(home, CONFIG_UNINSTALL_MANIFEST);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, uninstallStartedAt: now }));
      expect(() => handle.commitDelta({
        clearAll: false,
        upserts: [{ sessionDigest: agySessionDigest("post-tombstone"), accountId: acctA.id, loginFence: fenceA, lastUsedAt: now + 2_000 }],
        deletes: [],
      })).toThrow(ConfigUninstallInProgressError);
    } finally {
      handle.close(false);
    }
  });

  test("AnthropicSessionAffinityStore skips disk writes for loginId-less memory-only touches", async () => {
    const now = Date.now();
    const snapshot = {
      activeAccountId: "legacy-no-login",
      accounts: [{ id: "legacy-no-login", credential: { access: "tok", refresh: "ref", expires: now + 3_600_000 } }],
    };
    const store = new AnthropicSessionAffinityStore("anthropic");
    anthropicStores.push(store);
    const digestKey = anthropicAffinityDigest("anthropic", "memory-only-session");
    resetRuntimeTelemetryForTests();
    store.set(digestKey, { accountId: "legacy-no-login", lastUsedAt: now }, snapshot as never);
    store.set(digestKey, { accountId: "legacy-no-login", lastUsedAt: now + 1_000 }, snapshot as never);
    await store.flush();
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.affinity.count).toBe(0);
    expect(existsSync(anthropicAffinityPath(home, "anthropic"))).toBe(false);
  });
});
