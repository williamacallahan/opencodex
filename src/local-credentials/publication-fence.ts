import { AsyncLocalStorage } from "node:async_hooks";
import { Database } from "bun:sqlite";
import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";

/**
 * The credential-publication fence: the OS lock of one small SQLite file, separate from the config
 * mutation lock. Instrumented credential writers hold it EXCLUSIVE across their ticket, the
 * credential write and the ticket's close; `ocx status` holds it SHARED across its generation
 * reads and source scan, so a snapshot can never interleave with a publication. Nothing is written
 * inside the transaction, so process death releases the lock without a hot journal. Holding is
 * reentrant per process and per home, which also covers an async publication that awaits inside it.
 */
export const CREDENTIAL_FENCE_FILENAME = "local-credential-publication.sqlite";
/** How long a writer waits for readers and other writers; a reader never waits inside SQLite. */
export const CREDENTIAL_FENCE_WRITER_WAIT_MS = 10_000;

const held = new Map<string, { db: Database; holders: number }>();
const initializedFencePaths = new Map<string, { dev: number; ino: number }>();
const MAX_INITIALIZED_FENCE_PATHS = 64;
const activeHomes = new AsyncLocalStorage<Set<string>>();

function rememberInitializedFencePath(path: string): void {
  let dev = 0;
  let ino = 0;
  try {
    const st = statSync(path);
    dev = st.dev;
    ino = st.ino;
  } catch {
    return;
  }
  initializedFencePaths.delete(path);
  if (initializedFencePaths.size >= MAX_INITIALIZED_FENCE_PATHS) {
    const oldest = initializedFencePaths.keys().next().value;
    if (oldest !== undefined) initializedFencePaths.delete(oldest);
  }
  initializedFencePaths.set(path, { dev, ino });
}

function runWithFenceHome<T>(home: string, fn: () => T): T {
  const next = new Set(activeHomes.getStore());
  next.add(home);
  return activeHomes.run(next, fn);
}

export function isCredentialPublicationFenceHeld(home: string): boolean {
  return held.has(home);
}

function acquire(home: string, waitMs: number, allowUnownedSync: boolean): () => void {
  const current = held.get(home);
  if (current) {
    if (!activeHomes.getStore()?.has(home) && !allowUnownedSync) {
      throw Object.assign(new Error("Credential publication fence busy in current process"), { code: "SQLITE_BUSY" });
    }
    current.holders += 1;
  } else {
    assertNotRealHomeUnderTest(home);
    const path = join(home, CREDENTIAL_FENCE_FILENAME);
    recordOwnedConfigPath(home, path);
    const cached = initializedFencePaths.get(path);
    let needsInit = cached === undefined;
    if (!needsInit) {
      try {
        const before = statSync(path);
        if (before.size === 0 || before.dev !== cached!.dev || before.ino !== cached!.ino) {
          needsInit = true;
        } else if (process.platform !== "win32" && (before.mode & 0o777) !== 0o600) {
          chmodSync(path, 0o600);
        }
      } catch {
        needsInit = true;
      }
    }
    const db = new Database(path, { create: true });
    const busyTimeout = Math.max(0, Math.floor(waitMs));
    try {
      if (needsInit) {
        if (process.platform !== "win32") chmodSync(path, 0o600);
        db.exec(`PRAGMA busy_timeout=${busyTimeout}; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS fence (id INTEGER PRIMARY KEY)`);
        db.exec("BEGIN EXCLUSIVE");
        rememberInitializedFencePath(path);
      } else {
        try {
          db.exec(`PRAGMA busy_timeout=${busyTimeout}; BEGIN EXCLUSIVE`);
        } catch (fastError) {
          if (String((fastError as { code?: unknown })?.code ?? "").startsWith("SQLITE_BUSY")) throw fastError;
          initializedFencePaths.delete(path);
          if (process.platform !== "win32") chmodSync(path, 0o600);
          db.exec(`PRAGMA busy_timeout=${busyTimeout}; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS fence (id INTEGER PRIMARY KEY)`);
          db.exec("BEGIN EXCLUSIVE");
          rememberInitializedFencePath(path);
        }
      }
    } catch (error) { db.close(); throw error; }
    held.set(home, { db, holders: 1 });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = held.get(home);
    if (!entry || --entry.holders > 0) return;
    held.delete(home);
    try { entry.db.exec("ROLLBACK"); } catch { /* close below releases the lock */ }
    entry.db.close();
  };
}

export function withCredentialPublicationFence<T>(home: string, fn: () => T, waitMs = CREDENTIAL_FENCE_WRITER_WAIT_MS): T {
  const release = acquire(home, waitMs, true);
  try { return runWithFenceHome(home, fn); } finally { release(); }
}

/**
 * Await a peer without using SQLite's blocking busy handler on the serving thread. Unlike that
 * handler, a failed attempt does not keep SQLite's PENDING lock, so a continuous stream of shared
 * readers can hold a writer off until its deadline; the writer then fails closed with SQLITE_BUSY.
 */
export async function withCredentialPublicationFenceAsync<T>(home: string, fn: () => Promise<T>, waitMs = CREDENTIAL_FENCE_WRITER_WAIT_MS): Promise<T> {
  const deadline = performance.now() + waitMs;
  let retryDelayMs = 25;
  let release: () => void;
  for (;;) {
    try { release = acquire(home, 0, false); break; }
    catch (error) {
      const remaining = deadline - performance.now();
      if (!String((error as { code?: unknown })?.code ?? "").startsWith("SQLITE_BUSY") || remaining <= 0) throw error;
      // A native SQLite busy wait blocks every HTTP request in this process.
      // Keep the same total budget while letting the serving event loop run.
      // The loop tries once more after the last sleep, as SQLite's own busy handler would.
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(retryDelayMs, remaining)));
      retryDelayMs = Math.min(retryDelayMs * 2, 100);
    }
  }
  try { return await runWithFenceHome(home, fn); } finally { release(); }
}

export type FencedRead<T> = { kind: "read"; value: T } | { kind: "busy" } | { kind: "unavailable" };

/** One consistent read with no publication in flight; never creates the fence or waits. */
export function readUnderCredentialPublicationFence<T>(home: string, fn: () => T): FencedRead<T> {
  if (held.has(home)) return { kind: "busy" };
  let db: Database;
  try { db = new Database(join(home, CREDENTIAL_FENCE_FILENAME), { readonly: true }); }
  catch { return { kind: "unavailable" }; }
  let open = false;
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN");
    open = true;
    try { db.query("SELECT count(*) FROM sqlite_master").get(); }
    catch (error) {
      return String((error as { code?: unknown })?.code ?? "").startsWith("SQLITE_BUSY") ? { kind: "busy" } : { kind: "unavailable" };
    }
    return { kind: "read", value: fn() };
  } catch { return { kind: "unavailable" }; }
  finally {
    if (open) { try { db.exec("COMMIT"); } catch { /* close below releases the shared lock */ } }
    db.close();
  }
}
