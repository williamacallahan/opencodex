import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { getAccountSet, removeAccount, saveCredential, saveAccountCredential, markAccountNeedsReauth } from "../../../src/oauth/store";
import {
  AnthropicSessionAffinityStore,
  anthropicAffinityDigest,
  anthropicAffinityPath,
  anthropicLegacyAffinityJsonPath,
  AFFINITY_IDLE_TTL_MS,
  MAX_AFFINITY_FILE_BYTES,
} from "../../../src/oauth/anthropic-session-affinity-store";
import { runOptionalShutdownHooks } from "../../../src/lib/optional-shutdown-hooks";
import { settleBackgroundWork } from "../../../src/lib/background-work";
import * as authStore from "../../../src/oauth/store";

type PersistedRow = { sessionDigest: string; accountId: string; loginFence: string; lastUsedAt: number };

const originalHome = process.env.OPENCODEX_HOME;
let home: string;
let id: string;
let stores: AnthropicSessionAffinityStore[];
const secret = "never-store-this-session-or-bearer";
const key = anthropicAffinityDigest("anthropic", secret);
const path = () => anthropicAffinityPath(home, "anthropic");
const legacyPath = () => anthropicLegacyAffinityJsonPath(home, "anthropic");
const credential = () => ({ access: "fixture-only-bearer", refresh: "fixture-only-refresh", expires: Date.now() + 3_600_000, accountId: "fixture-account" });

function owner(instance: "anthropic" | "anthropic2" = "anthropic", write?: (target: string, content: string) => void | Promise<void>) {
  const store = new AnthropicSessionAffinityStore(instance, write); stores.push(store); return store;
}

function readPersistedRows(dbPath = path()): PersistedRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .query<{ session_digest: string; account_id: string; login_fence: string; last_used_at: number }, []>(
        "SELECT session_digest, account_id, login_fence, last_used_at FROM entries ORDER BY last_used_at ASC, session_digest ASC",
      )
      .all()
      .map(row => ({
        sessionDigest: row.session_digest,
        accountId: row.account_id,
        loginFence: row.login_fence,
        lastUsedAt: row.last_used_at,
      }));
  } finally {
    db.close();
  }
}

function seedPersistedRows(rows: readonly PersistedRow[], dbPath = path()): void {
  const db = new Database(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("DELETE FROM entries");
    const stmt = db.query(
      "INSERT OR REPLACE INTO entries(session_digest, account_id, login_fence, last_used_at) VALUES (?, ?, ?, ?)",
    );
    for (const row of rows) stmt.run(row.sessionDigest, row.accountId, row.loginFence, row.lastUsedAt);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocx-affinity-store-")); process.env.OPENCODEX_HOME = home; stores = [];
  await saveCredential("anthropic", credential()); id = getAccountSet("anthropic")!.accounts[0]!.id;
});
afterEach(async () => {
  for (const store of stores) { await store.flush(); store.resetMemory(); }
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});
async function snapshot() {
  const store = owner(); store.set(key, { accountId: id, lastUsedAt: Date.now() }); await store.flush();
  return { store, entries: readPersistedRows() };
}
test("snapshot contains only digests, opaque account and timestamp", async () => {
  const { store, entries } = await snapshot();
  const rawBytes = readFileSync(path(), "latin1");
  for (const value of [secret, "fixture-only-bearer", "fixture-only-refresh", "fixture-account"]) {
    expect(rawBytes).not.toContain(value);
  }
  const row = entries[0]!;
  expect(Object.keys(row).sort()).toEqual(["accountId", "lastUsedAt", "loginFence", "sessionDigest"]);
  expect(row.sessionDigest).toBe(key); expect(row.loginFence).toMatch(/^[a-f0-9]{64}$/);
  store.resetMemory(); expect(store.get(key)?.accountId).toBe(id);
});
test("back-to-back structural mutations are both persisted and raw keys are refused", async () => {
  let writes = 0; const store = owner("anthropic", () => { writes++; });
  const other = anthropicAffinityDigest("anthropic", "second");
  store.set(key, { accountId: id, lastUsedAt: Date.now() });
  store.set(other, { accountId: id, lastUsedAt: Date.now() });
  store.set(secret, { accountId: id, lastUsedAt: Date.now() });
  expect(writes).toBe(0);
  await store.flush(); store.resetMemory();
  expect(writes).toBe(1); expect(store.size).toBe(2); expect(store.get(other)?.accountId).toBe(id);
  expect(readFileSync(path(), "latin1")).not.toContain(secret);
});
test("the publication timer writes the latest mutations without an explicit flush", async () => {
  let writes = 0;
  const store = owner("anthropic", () => { writes++; });
  const other = anthropicAffinityDigest("anthropic", "timer-second");
  store.set(key, { accountId: id, lastUsedAt: Date.now() });
  store.set(other, { accountId: id, lastUsedAt: Date.now() });
  store.delete(key);
  expect(writes).toBe(0);
  await new Promise(resolve => setTimeout(resolve, 5_200));
  expect((await settleBackgroundWork({ timeoutMs: 5_000 })).settled).toBe(true);
  expect(writes).toBe(1);
  expect(readPersistedRows().map(row => row.sessionDigest)).toEqual([other]);
}, 12_000);

test("capacity ties preserve stable ordering and evict the newest equal-timestamp binding", async () => {
  const { store, entries } = await snapshot();
  const now = Date.now();
  const seeded = Array.from({ length: 2_000 }, (_, i) => ({
    ...entries[0]!,
    sessionDigest: i.toString(16).padStart(64, "0"),
    lastUsedAt: now,
  }));
  store.resetMemory();
  seedPersistedRows(seeded);
  const newest = "f".repeat(64);
  store.set(newest, { accountId: id, lastUsedAt: now });
  expect(store.size).toBe(2_000);
  expect(store.get(newest)).toBeUndefined();
  expect(store.get("0".repeat(64))?.accountId).toBe(id);
});

test("load rejects expired and future rows and keeps the newest 2000", async () => {
  const { store, entries } = await snapshot(); const now = Date.now(); const base = entries[0]!;
  const seeded = Array.from({ length: 2002 }, (_, i) => ({
    ...base,
    sessionDigest: i.toString(16).padStart(64, "0"),
    lastUsedAt: now - i,
  }));
  seeded.push(
    { ...base, sessionDigest: "a".repeat(64), lastUsedAt: now - AFFINITY_IDLE_TTL_MS - 1 },
    { ...base, sessionDigest: "b".repeat(64), lastUsedAt: now + 60_000 },
  );
  store.resetMemory();
  seedPersistedRows(seeded);
  expect(store.size).toBe(2000); expect(store.get((2001).toString(16).padStart(64, "0"))).toBeUndefined();
  expect(store.get("a".repeat(64))).toBeUndefined(); expect(store.get("b".repeat(64))).toBeUndefined();
});
test.each(["{bad json", JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: [{}] }), " ".repeat(MAX_AFFINITY_FILE_BYTES + 1)])("invalid or oversized legacy snapshot is ignored (%#)", bytes => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(legacyPath(), bytes);
    expect(owner().size).toBe(0);
  } finally {
    warning.mockRestore();
  }
});
test("load restores only valid family rows and deletes the rest from the store", async () => {
  const { store, entries } = await snapshot(); const base = entries[0]!, now = Date.now();
  const families = (count: number, family: string, over: Partial<PersistedRow>) => Array.from({ length: count }, (_, i) => ({
    ...base, sessionDigest: `${i.toString(16).padStart(64, "0")}:${family}`, lastUsedAt: now - count + i, ...over,
  }));
  store.resetMemory();
  seedPersistedRows([base, ...families(2_001, "Fable", {}), ...families(1, "Opus", { loginFence: "0".repeat(64) }),
    ...families(1, "Sonnet", { lastUsedAt: now - AFFINITY_IDLE_TTL_MS - 1 }), ...families(1, "not-a-family", {})]);
  const oldest = "0".repeat(64), second = "1".padStart(64, "0");
  for (const family of ["Fable", "Opus", "Sonnet", "not-a-family"]) expect(store.getFamily(oldest, family)).toBeUndefined();
  expect(store.getFamily(second, "Fable")?.accountId).toBe(id);
  expect(store.get(key)?.accountId).toBe(id);
  await store.flush();
  const saved = readPersistedRows().map(row => row.sessionDigest);
  expect(saved).toHaveLength(2_001);
  expect(saved.filter(digest => !/^[a-f0-9]{64}(?::Fable)?$/.test(digest) || digest === `${oldest}:Fable`)).toEqual([]);
});

test("a family binding retired after a failed legacy import stays retired", async () => {
  const { store, entries } = await snapshot(); const row = entries[0]!;
  store.setFamily(key, "Fable", id); await store.flush(); store.resetMemory();
  writeFileSync(legacyPath(), JSON.stringify({ version: 1, entries: [row] }), { mode: 0o600 });
  const sql = (text: string) => { const db = new Database(path()); try { db.exec(text); } finally { db.close(); } };
  sql("DELETE FROM meta; CREATE TRIGGER fail_import BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(store.getFamily(key, "Fable")?.accountId).toBe(id);
    expect(warnings).toHaveBeenCalled();
  } finally { warnings.mockRestore(); }
  sql("DROP TRIGGER fail_import");
  await store.flush();
  expect(readPersistedRows().map(saved => saved.sessionDigest).sort()).toEqual([key, `${key}:Fable`]);
  store.deleteFamily(key, "Fable"); await store.flush();
  expect(readPersistedRows().map(saved => saved.sessionDigest)).toEqual([key]);
  store.resetMemory();
  expect(store.getFamily(key, "Fable")).toBeUndefined();
});

test("corrupt SQLite file is ignored without crashing", () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(path(), "{not sqlite");
    expect(owner().size).toBe(0);
    expect(warning).toHaveBeenCalled();
  } finally {
    warning.mockRestore();
  }
});
test("provider instance and config home are isolated", async () => {
  const { store } = await snapshot();
  expect(owner("anthropic2").get(key)).toBeUndefined();
  const other = mkdtempSync(join(tmpdir(), "ocx-affinity-other-"));
  try { process.env.OPENCODEX_HOME = other; expect(store.get(key)).toBeUndefined(); }
  finally { store.resetMemory(); process.env.OPENCODEX_HOME = home; removeTreeWithRetry(other); }
  expect(store.get(key)?.accountId).toBe(id);
});
test("token refresh keeps the fence while replacement login invalidates", async () => {
  const { store } = await snapshot();
  await saveAccountCredential("anthropic", id, { ...credential(), access: "fixture-refreshed-token" });
  store.resetMemory(); expect(store.get(key)?.accountId).toBe(id);
  await saveCredential("anthropic", credential());
  store.resetMemory(); expect(store.get(key)).toBeUndefined();
});
test("removal and re-add cannot resurrect the old snapshot", async () => {
  const { store, entries } = await snapshot();
  store.resetMemory();
  await removeAccount("anthropic", id); await saveCredential("anthropic", credential());
  seedPersistedRows(entries);
  expect(store.get(key)).toBeUndefined();
});
test("reauthentication invalidation is persisted before the flag clears", async () => {
  const { store } = await snapshot();
  await markAccountNeedsReauth("anthropic", id, true);
  store.resetMemory(); expect(store.get(key)).toBeUndefined(); await store.flush();
  await markAccountNeedsReauth("anthropic", id, false);
  store.resetMemory(); expect(store.get(key)).toBeUndefined();
  expect(readPersistedRows()).toEqual([]);
});
test("failed publication retains previous rows and reports no identifiers", async () => {
  await snapshot(); const before = readPersistedRows();
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const store = owner("anthropic", () => {
      throw new Error("fixture publication failure");
    });
    store.set(anthropicAffinityDigest("anthropic", "second"), { accountId: id, lastUsedAt: Date.now() });
    await store.flush(); expect(readPersistedRows()).toEqual(before);
    expect(warning).toHaveBeenCalled(); expect(JSON.stringify(warning.mock.calls)).not.toContain(secret);
    store.resetMemory();
  } finally { warning.mockRestore(); }
});
test("confirmed flush reports a failed reset and succeeds on an explicit retry", async () => {
  await snapshot();
  const before = readPersistedRows();
  let fail = true;
  const store = owner("anthropic", () => {
    if (fail) throw new Error("fixture publication failure");
  });
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    store.clear();
    expect(await store.flushConfirmed()).toBe(false);
    expect(readPersistedRows()).toEqual(before);
    fail = false;
    expect(await store.flushConfirmed()).toBe(true);
    expect(readPersistedRows()).toEqual([]);
    expect(JSON.stringify(warning.mock.calls)).not.toContain(secret);
  } finally { store.resetMemory(); warning.mockRestore(); }
});
test("timestamp touches coalesce and shutdown flushes the latest use", async () => {
  let writes = 0; const store = owner("anthropic", () => { writes++; });
  const now = Date.now(); store.set(key, { accountId: id, lastUsedAt: now - 100 }); await store.flush();
  store.set(key, { accountId: id, lastUsedAt: now - 50 }); store.set(key, { accountId: id, lastUsedAt: now });
  await new Promise(resolve => setTimeout(resolve, 1_100));
  expect(writes).toBe(1); runOptionalShutdownHooks();
  expect((await settleBackgroundWork({ timeoutMs: 5_000 })).settled).toBe(true);
  expect(writes).toBe(2);
  expect(readPersistedRows()[0]!.lastUsedAt).toBe(now);
}, 10_000);

test("2000 bindings use one auth snapshot per hydration, touch and invalidation", async () => {
  const { store, entries } = await snapshot();
  const seeded = Array.from({ length: 2000 }, (_, i) => ({
    ...entries[0]!,
    sessionDigest: i.toString(16).padStart(64, "0"),
  }));
  store.resetMemory();
  seedPersistedRows(seeded);
  const accounts = getAccountSet("anthropic");
  const reads = spyOn(authStore, "getAccountSet").mockImplementation(() => accounts);
  try {
    expect(store.size).toBe(2000); const hydrationReads = reads.mock.calls.length;
    reads.mockClear();
    const touched = "0".repeat(64);
    store.set(touched, { accountId: id, lastUsedAt: Date.now() });
    const setReads = reads.mock.calls.length;
    reads.mockClear(); expect(store.get(touched)?.accountId).toBe(id);
    const getReads = reads.mock.calls.length;
    reads.mockClear(); await store.flush();
    expect([hydrationReads, setReads, getReads, reads.mock.calls.length]).toEqual([1, 1, 1, 0]);
    accounts!.accounts[0]!.paused = true;
    reads.mockClear(); store.invalidate(accounts);
    expect(reads).not.toHaveBeenCalled(); expect(store.size).toBe(0);
    reads.mockClear(); store.invalidate(); expect(reads).toHaveBeenCalledTimes(1);
  } finally { reads.mockRestore(); }
});

const linkProbe = mkdtempSync(join(tmpdir(), "ocx-affinity-link-probe-"));
let linkUnavailable = false;
try { symlinkSync(join(linkProbe, "absent"), join(linkProbe, "link"), "file"); }
catch (error) {
  if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  linkUnavailable = true;
  console.warn("[affinity test] skipping file symlinks: Windows EPERM (symlink privilege unavailable)");
} finally { removeTreeWithRetry(linkProbe); }
for (const dangling of [false, true]) test.skipIf(linkUnavailable)(`final ${dangling ? "dangling" : "external-target"} symlink is neither loaded nor followed on publication`, async () => {
  const { store } = await snapshot(); store.resetMemory();
  const external = mkdtempSync(join(tmpdir(), "ocx-affinity-external-"));
  const target = join(external, "snapshot.sqlite");
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    // Replace the fixture's own database with a link to a target outside the config home.
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try { unlinkSync(path() + suffix); } catch {}
    }
    if (!dangling) writeFileSync(target, "external-sentinel");
    symlinkSync(target, path(), "file");
    expect(store.size).toBe(0); expect(warning).toHaveBeenCalled();
    expect(JSON.stringify(warning.mock.calls)).not.toContain(home);
    expect(JSON.stringify(warning.mock.calls)).not.toContain(id);
    store.set(key, { accountId: id, lastUsedAt: Date.now() });
    expect(await store.flushConfirmed()).toBe(false);
    expect(lstatSync(path()).isSymbolicLink()).toBe(true);
    if (dangling) expect(existsSync(target)).toBe(false);
    else expect(readFileSync(target, "utf8")).toBe("external-sentinel");
  } finally { warning.mockRestore(); store.resetMemory(); removeTreeWithRetry(external); }
});

test("pending writes and shutdown cannot publish a previous home's rows", async () => {
  const targets: string[] = [];
  const store = owner("anthropic", target => { targets.push(target); });
  const other = mkdtempSync(join(tmpdir(), "ocx-affinity-switched-"));
  try {
    store.set(key, { accountId: id, lastUsedAt: Date.now() });
    process.env.OPENCODEX_HOME = other;
    await store.flush();
    expect(existsSync(anthropicAffinityPath(other, "anthropic"))).toBe(false);
    runOptionalShutdownHooks(); await settleBackgroundWork({ timeoutMs: 5_000 });
    expect(existsSync(anthropicAffinityPath(other, "anthropic"))).toBe(false);
    expect(targets.every(target => target === path())).toBe(true);
    process.env.OPENCODEX_HOME = home;
    // Back in its own home the store never serves a row written for another one.
    const restored = store.get(key);
    expect(restored === undefined || restored.accountId === id).toBe(true);
    expect(existsSync(anthropicAffinityPath(other, "anthropic"))).toBe(false);
  } finally { store.resetMemory(); process.env.OPENCODEX_HOME = home; removeTreeWithRetry(other); }
});

test("a config-home directory alias preserves hydration and no-follow publication", async () => {
  const { store } = await snapshot(); store.resetMemory();
  const other = mkdtempSync(join(tmpdir(), "ocx-affinity-alias-"));
  const alias = join(other, "home");
  try {
    symlinkSync(home, alias, process.platform === "win32" ? "junction" : "dir");
    process.env.OPENCODEX_HOME = alias;
    expect(store.get(key)?.accountId).toBe(id);
    const otherKey = anthropicAffinityDigest("anthropic", "aliased-session");
    store.set(otherKey, { accountId: id, lastUsedAt: Date.now() }); await store.flush();
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    process.env.OPENCODEX_HOME = home;
    expect(store.get(otherKey)?.accountId).toBe(id);
  } finally { store.resetMemory(); process.env.OPENCODEX_HOME = home; removeTreeWithRetry(other); }
});
