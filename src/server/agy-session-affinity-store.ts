/**
 * Persisted Antigravity conversation affinity, fenced by account login identity.
 *
 * A live chat (`trajectory_id` / `sessionId` -> SHA-256 digest) stays pinned to its
 * serving pooled account across hourly local-bearer rotations, sibling sessions'
 * `loadCodeAssist` rebalances, and hub restarts while its Gemini prompt cache stays warm.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollowAsync } from "../config/atomic-write";
import { getConfigDir, withConfigDirHardeningSettled } from "../config/paths";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { registerOptionalAsyncFlushHook } from "../lib/optional-shutdown-hooks";
import { trackBackgroundWork } from "../lib/background-work";
import { getAccountSet } from "../oauth/store";
import { ANTIGRAVITY_OAUTH_STORE_KEY, antigravityLoginIdentity } from "../providers/antigravity-quota-identity";

export const AGY_AFFINITY_IDLE_TTL_MS = 24 * 60 * 60_000;
export const AGY_CACHE_LIFETIME_MS = 30 * 60_000;
export const MAX_AGY_AFFINITY_ENTRIES = 2_000;
export const MAX_AGY_AFFINITY_FILE_BYTES = 1_048_576;

const WRITE_DELAY_MS = 1_000;
const TOUCH_WRITE_DELAY_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 60_000;
const FILENAME = "agy-session-affinity.json";
const LOGIN_FENCE_DOMAIN = "opencodex/agy-affinity/login/v1\0";
const SESSION_KEY_DOMAIN = "opencodex/agy-affinity/session/v1\0";
const DIGEST_RE = /^[a-f0-9]{64}$/;

export type AgyAccountSnapshot = NonNullable<ReturnType<typeof getAccountSet>>;

export interface AgyAffinityEntry {
  readonly accountId: string;
  readonly lastUsedAt: number;
  readonly loginFence: string;
}

interface PersistedAgyAffinity {
  version: number;
  entries: Record<string, { accountId?: unknown; lastUsedAt?: unknown; loginFence?: unknown }>;
}

const stores = new Set<AgySessionAffinityStore>();
let shutdownHookRegistered = false;
/** One-shot manual selection from `PUT /api/oauth/accounts/active`, consumed by the next unbound placement. */
let manualPreference: { accountId: string; revision: string | undefined } | null = null;

export function noteAgyManualSelection(accountId: string, revision: string | undefined): void {
  manualPreference = { accountId, revision };
}

export function clearAgyManualSelection(): void {
  manualPreference = null;
}

/** Consume `manualPreference` only when unselected conversations may route to it and it is healthy and unspent. */
export function takeAgyManualSelection(
  set: AgyAccountSnapshot | null,
  candidates: readonly string[],
  eligibleSet: ReadonlySet<string>,
  isSpent: (accountId: string) => boolean,
): string | undefined {
  const pref = manualPreference;
  if (!pref) return undefined;
  const revisionMismatch = pref.revision !== undefined
    && set?.selectionRevision !== undefined
    && pref.revision !== set.selectionRevision;
  const activeMismatch = set?.activeAccountId !== undefined && pref.accountId !== set.activeAccountId;
  if (revisionMismatch || activeMismatch) {
    manualPreference = null;
    return undefined;
  }
  const row = set?.accounts.find(account => account.id === pref.accountId);
  if (!row || row.paused === true || row.needsReauth === true || !eligibleSet.has(pref.accountId) || isSpent(pref.accountId)) {
    manualPreference = null;
    return undefined;
  }
  if (!candidates.includes(pref.accountId)) return undefined;
  manualPreference = null;
  return pref.accountId;
}

function registerShutdownFlush(): void {
  if (shutdownHookRegistered) return;
  shutdownHookRegistered = true;
  registerOptionalAsyncFlushHook("agy-session-affinity", () => flushAgySessionAffinity());
}

/** Digest an Antigravity trajectory or session identifier before storing it on disk or in memory. */
export function agySessionDigest(session: string): string {
  return createHash("sha256").update(SESSION_KEY_DOMAIN).update(session).digest("hex");
}

/** Location of the persisted Antigravity session affinity map inside the config directory. */
export function agyAffinityPath(home = getConfigDir()): string {
  return join(home, FILENAME);
}

function loginFenceSignature(snapshot: AgyAccountSnapshot | null): string {
  const accounts = snapshot?.accounts;
  if (!accounts || accounts.length === 0) return "";
  let sig = "";
  for (const account of accounts) {
    if (account.paused === true || account.needsReauth === true || !account.credential) continue;
    sig += `${account.id}\0${antigravityLoginIdentity(account.id, account.credential)}\n`;
  }
  return sig;
}

function loginFencesForSnapshot(snapshot: AgyAccountSnapshot | null): Map<string, string> {
  const fences = new Map<string, string>();
  for (const account of snapshot?.accounts ?? []) {
    if (account.paused === true || account.needsReauth === true || !account.credential) continue;
    const digest = createHash("sha256")
      .update(LOGIN_FENCE_DOMAIN)
      .update(antigravityLoginIdentity(account.id, account.credential))
      .digest("hex");
    fences.set(account.id, digest);
  }
  return fences;
}

function loadPersistedEntries(
  path: string,
  activeFences: ReadonlyMap<string, string>,
  now: number,
  upperNow: number,
): { entries: Map<string, AgyAffinityEntry>; maxLastUsedAt: number; rawPayload: string | null } {
  const entries = new Map<string, AgyAffinityEntry>();
  let raw: Buffer;
  try {
    raw = readBoundedRegularFileSync(path, MAX_AGY_AFFINITY_FILE_BYTES);
  } catch {
    return { entries, maxLastUsedAt: -Infinity, rawPayload: null };
  }
  const rawPayload = raw.toString("utf8");
  let parsed: PersistedAgyAffinity;
  try {
    parsed = JSON.parse(rawPayload) as PersistedAgyAffinity;
  } catch {
    return { entries, maxLastUsedAt: -Infinity, rawPayload: null };
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
    return { entries, maxLastUsedAt: -Infinity, rawPayload: null };
  }
  const validRows: Array<[string, AgyAffinityEntry]> = [];
  for (const [digest, row] of Object.entries(parsed.entries)) {
    if (!DIGEST_RE.test(digest) || !row || typeof row !== "object") continue;
    if (typeof row.accountId !== "string" || typeof row.loginFence !== "string") continue;
    if (typeof row.lastUsedAt !== "number" || !Number.isFinite(row.lastUsedAt)) continue;
    if (row.lastUsedAt <= 0 || row.lastUsedAt > upperNow) continue;
    if (now - row.lastUsedAt > AGY_AFFINITY_IDLE_TTL_MS) continue;
    if (activeFences.get(row.accountId) !== row.loginFence) continue;
    validRows.push([digest, { accountId: row.accountId, lastUsedAt: row.lastUsedAt, loginFence: row.loginFence }]);
  }
  // Keep Map insertion order ascending by lastUsedAt so steady-state eviction is O(1).
  validRows.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
  const kept = validRows.length > MAX_AGY_AFFINITY_ENTRIES
    ? validRows.slice(validRows.length - MAX_AGY_AFFINITY_ENTRIES)
    : validRows;
  let maxLastUsedAt = -Infinity;
  for (const [digest, entry] of kept) {
    entries.set(digest, entry);
    if (entry.lastUsedAt > maxLastUsedAt) maxLastUsedAt = entry.lastUsedAt;
  }
  return { entries, maxLastUsedAt, rawPayload };
}

function evictOldest(
  entries: Map<string, AgyAffinityEntry>,
  monotonicOrder: boolean,
  onDelete?: (digest: string) => void,
): { removed: boolean; reordered: boolean } {
  if (entries.size <= MAX_AGY_AFFINITY_ENTRIES) return { removed: false, reordered: false };
  if (monotonicOrder) {
    let removed = false;
    while (entries.size > MAX_AGY_AFFINITY_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
      onDelete?.(oldest);
      removed = true;
    }
    return { removed, reordered: false };
  }
  const oldestFirst = [...entries.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
  const dropCount = entries.size - MAX_AGY_AFFINITY_ENTRIES;
  entries.clear();
  for (let i = 0; i < oldestFirst.length; i += 1) {
    const [digest, entry] = oldestFirst[i]!;
    if (i < dropCount) onDelete?.(digest);
    else entries.set(digest, entry);
  }
  return { removed: dropCount > 0, reordered: true };
}

/** Flush all pending Antigravity session affinity writes to disk (used on shutdown and restart tests). */
export async function flushAgySessionAffinity(): Promise<void> {
  for (const store of stores) await store.flush();
}

export class AgySessionAffinityStore {
  private loadedHome: string | null = null;
  private entries = new Map<string, AgyAffinityEntry>();
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private scheduledDelay: number | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private cachedFenceKey: string | null = null;
  private cachedFences = new Map<string, string>();
  private lastPruneAt = -Infinity;
  private persistedTouchAt = new Map<string, number>();
  private monotonicOrder = true;
  private maxLastUsedAt = -Infinity;
  private lastWrittenPayload: string | null = null;

  constructor(private readonly write?: (path: string, content: string) => void | Promise<void>) {
    stores.add(this);
    registerShutdownFlush();
  }

  private resolveFences(snapshot: AgyAccountSnapshot | null): { fences: Map<string, string>; changed: boolean } {
    const key = loginFenceSignature(snapshot);
    if (this.cachedFenceKey === key) return { fences: this.cachedFences, changed: false };
    this.cachedFenceKey = key;
    this.cachedFences = loginFencesForSnapshot(snapshot);
    return { fences: this.cachedFences, changed: true };
  }

  private ensureLoaded(
    snapshot: AgyAccountSnapshot | null,
    now: number,
    allowFullPrune: boolean,
  ): { home: string; fences: Map<string, string>; entries: Map<string, AgyAffinityEntry> } {
    const home = getConfigDir();
    const { fences, changed: fencesChanged } = this.resolveFences(snapshot);
    if (this.loadedHome !== home) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.scheduledDelay = null;
      this.dirty = false;
      this.loadedHome = home;
      this.lastPruneAt = now;
      const loaded = loadPersistedEntries(agyAffinityPath(home), fences, now, Math.max(Date.now(), now));
      this.entries = loaded.entries;
      this.monotonicOrder = true;
      this.maxLastUsedAt = loaded.maxLastUsedAt;
      this.lastWrittenPayload = loaded.rawPayload;
      this.persistedTouchAt.clear();
      for (const [digest, entry] of this.entries) this.persistedTouchAt.set(digest, entry.lastUsedAt);
      return { home, fences, entries: this.entries };
    }
    if (allowFullPrune && (fencesChanged || now - this.lastPruneAt >= PRUNE_INTERVAL_MS || now < this.lastPruneAt)) {
      this.lastPruneAt = now;
      let pruned = false;
      for (const [digest, entry] of this.entries) {
        if (now - entry.lastUsedAt > AGY_AFFINITY_IDLE_TTL_MS || fences.get(entry.accountId) !== entry.loginFence) {
          this.entries.delete(digest);
          this.persistedTouchAt.delete(digest);
          pruned = true;
        }
      }
      if (pruned) this.scheduleWrite(WRITE_DELAY_MS);
    }
    return { home, fences, entries: this.entries };
  }

  private scheduleWrite(delayMs: number): void {
    this.dirty = true;
    if (this.timer && this.scheduledDelay !== null && this.scheduledDelay <= delayMs) return;
    if (this.timer) clearTimeout(this.timer);
    this.scheduledDelay = delayMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.scheduledDelay = null;
      void this.flush();
    }, delayMs);
    this.timer.unref?.();
  }

  /** Look up a valid, unfenced, non-expired session pin without refreshing its timestamp. */
  get(
    digest: string,
    snapshot: AgyAccountSnapshot | null = getAccountSet(ANTIGRAVITY_OAUTH_STORE_KEY),
    now = Date.now(),
  ): AgyAffinityEntry | undefined {
    const { fences, entries } = this.ensureLoaded(snapshot, now, false);
    const entry = entries.get(digest);
    if (!entry) return undefined;
    if (now - entry.lastUsedAt > AGY_AFFINITY_IDLE_TTL_MS || fences.get(entry.accountId) !== entry.loginFence) {
      entries.delete(digest);
      this.persistedTouchAt.delete(digest);
      this.scheduleWrite(WRITE_DELAY_MS);
      return undefined;
    }
    return entry;
  }

  /** Record or refresh a session's serving account affinity when that account holds an active login fence. */
  set(
    digest: string,
    accountId: string,
    snapshot: AgyAccountSnapshot | null = getAccountSet(ANTIGRAVITY_OAUTH_STORE_KEY),
    now = Date.now(),
  ): void {
    const { fences, entries } = this.ensureLoaded(snapshot, now, true);
    const fence = fences.get(accountId);
    if (!fence) {
      if (entries.delete(digest)) {
        this.persistedTouchAt.delete(digest);
        this.scheduleWrite(WRITE_DELAY_MS);
      }
      return;
    }
    const prior = entries.get(digest);
    const bindingChanged = !prior || prior.accountId !== accountId || prior.loginFence !== fence;
    if (now < this.maxLastUsedAt) this.monotonicOrder = false;
    else this.maxLastUsedAt = now;
    entries.delete(digest);
    entries.set(digest, { accountId, lastUsedAt: now, loginFence: fence });
    const { removed: evicted, reordered } = evictOldest(entries, this.monotonicOrder, removed => this.persistedTouchAt.delete(removed));
    if (reordered) this.monotonicOrder = true;
    const lastPersistedAt = this.persistedTouchAt.get(digest);
    const touchPersistDue = lastPersistedAt === undefined || now < lastPersistedAt || now - lastPersistedAt >= TOUCH_WRITE_DELAY_MS;
    if (bindingChanged || evicted) this.scheduleWrite(WRITE_DELAY_MS);
    else if (touchPersistDue) this.scheduleWrite(TOUCH_WRITE_DELAY_MS);
  }

  /** Test seam: discard in-memory state while keeping any persisted affinity file on disk. */
  resetMemory(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.scheduledDelay = null;
    this.dirty = false;
    this.loadedHome = null;
    this.cachedFenceKey = null;
    this.cachedFences.clear();
    this.lastPruneAt = -Infinity;
    this.entries.clear();
    this.persistedTouchAt.clear();
    this.monotonicOrder = true;
    this.maxLastUsedAt = -Infinity;
    this.lastWrittenPayload = null;
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.scheduledDelay = null;
    if (!this.dirty || !this.loadedHome) {
      await this.writeChain;
      return;
    }
    const home = this.loadedHome;
    const snapshotEntries: Record<string, AgyAffinityEntry> = {};
    this.persistedTouchAt.clear();
    for (const [digest, entry] of this.entries) {
      snapshotEntries[digest] = { ...entry };
      this.persistedTouchAt.set(digest, entry.lastUsedAt);
    }
    const payload = `${JSON.stringify({ version: 1, entries: snapshotEntries })}\n`;
    const targetPath = agyAffinityPath(home);
    if (!this.write && this.lastWrittenPayload === payload && existsSync(targetPath)) {
      this.dirty = false;
      await this.writeChain;
      return;
    }
    this.dirty = false;
    const write = this.writeChain.then(async () => {
      await trackBackgroundWork(
        "agy-session-affinity-flush",
        withConfigDirHardeningSettled(home, () =>
          this.write ? this.write(targetPath, payload) : atomicWriteFileNoFollowAsync(targetPath, payload, home, { durable: false }),
        ),
      );
      if (this.loadedHome === home) this.lastWrittenPayload = payload;
    }).catch(() => {
      if (this.loadedHome === home) {
        this.dirty = true;
        this.lastWrittenPayload = null;
      }
    });
    this.writeChain = write;
    await write;
  }
}
