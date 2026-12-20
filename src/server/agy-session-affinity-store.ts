/**
 * Persisted Antigravity conversation affinity, fenced by account login identity.
 *
 * A live chat (`trajectory_id` / `sessionId` -> SHA-256 digest) stays pinned to its
 * serving pooled account across hourly local-bearer rotations, sibling sessions'
 * `loadCodeAssist` rebalances, and hub restarts while its Gemini prompt cache stays warm.
 *
 * Uses incremental SQLite WAL (`agy-session-affinity.sqlite`) with one-time idempotent
 * import from legacy `agy-session-affinity.json` on first load.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { getConfigDir, withConfigDirHardeningSettled } from "../config/paths";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { registerOptionalAsyncFlushHook } from "../lib/optional-shutdown-hooks";
import { trackBackgroundWork } from "../lib/background-work";
import {
  SessionAffinityDeltaBuffer,
  SessionAffinitySqliteHandle,
  removeAffinitySqliteFiles,
  type LegacyAffinityLoadResult,
  type PersistedSessionAffinityRow,
} from "../lib/session-affinity-sqlite";
import { getAccountSet } from "../oauth/store";
import { ANTIGRAVITY_OAUTH_STORE_KEY, antigravityLoginIdentity } from "../providers/antigravity-quota-identity";

export const AGY_AFFINITY_IDLE_TTL_MS = 24 * 60 * 60_000;
export const AGY_CACHE_LIFETIME_MS = 30 * 60_000;
export const MAX_AGY_AFFINITY_ENTRIES = 2_000;
export const MAX_AGY_AFFINITY_FILE_BYTES = 1_048_576;

const WRITE_DELAY_MS = 5_000;
const TOUCH_WRITE_DELAY_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 60_000;
const FILENAME = "agy-session-affinity.sqlite";
const LEGACY_JSON_FILENAME = "agy-session-affinity.json";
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

/** Location of the persisted Antigravity session affinity SQLite database inside the config directory. */
export function agyAffinityPath(home = getConfigDir()): string {
  return join(home, FILENAME);
}

/** Location of the legacy JSON snapshot migrated into SQLite WAL on first load. */
export function agyLegacyAffinityJsonPath(home = getConfigDir()): string {
  return join(home, LEGACY_JSON_FILENAME);
}

/** Test cleanup helper removing SQLite, WAL sidecars, and any legacy JSON file. */
export function removeAgyAffinityFiles(home = getConfigDir()): void {
  removeAffinitySqliteFiles(agyAffinityPath(home), agyLegacyAffinityJsonPath(home));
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

function filterValidRows(
  rawRows: readonly PersistedSessionAffinityRow[],
  activeFences: ReadonlyMap<string, string>,
  now: number,
  upperNow: number,
): { kept: PersistedSessionAffinityRow[]; droppedDigests: string[] } {
  const validRows: PersistedSessionAffinityRow[] = [];
  const droppedDigests: string[] = [];
  for (const row of rawRows) {
    const ok = DIGEST_RE.test(row.sessionDigest)
      && typeof row.accountId === "string"
      && typeof row.loginFence === "string"
      && Number.isFinite(row.lastUsedAt)
      && row.lastUsedAt > 0
      && row.lastUsedAt <= upperNow
      && now - row.lastUsedAt <= AGY_AFFINITY_IDLE_TTL_MS
      && activeFences.get(row.accountId) === row.loginFence;
    if (ok) validRows.push(row);
    else droppedDigests.push(row.sessionDigest);
  }
  validRows.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  if (validRows.length <= MAX_AGY_AFFINITY_ENTRIES) return { kept: validRows, droppedDigests };
  const dropCount = validRows.length - MAX_AGY_AFFINITY_ENTRIES;
  for (let i = 0; i < dropCount; i += 1) droppedDigests.push(validRows[i]!.sessionDigest);
  return { kept: validRows.slice(dropCount), droppedDigests };
}

function readLegacyJsonRows(
  path: string,
  activeFences: ReadonlyMap<string, string>,
  now: number,
  upperNow: number,
): LegacyAffinityLoadResult {
  let raw: Buffer;
  try {
    raw = readBoundedRegularFileSync(path, MAX_AGY_AFFINITY_FILE_BYTES);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "missing" } : { status: "invalid" };
  }
  let parsed: PersistedAgyAffinity;
  try { parsed = JSON.parse(raw.toString("utf8")) as PersistedAgyAffinity; } catch { return { status: "invalid" }; }
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
    return { status: "invalid" };
  }
  const candidates: PersistedSessionAffinityRow[] = [];
  for (const [digest, row] of Object.entries(parsed.entries)) {
    if (!DIGEST_RE.test(digest) || !row || typeof row !== "object") continue;
    if (typeof row.accountId !== "string" || typeof row.loginFence !== "string") continue;
    if (typeof row.lastUsedAt !== "number" || !Number.isFinite(row.lastUsedAt)) continue;
    candidates.push({ sessionDigest: digest, accountId: row.accountId, loginFence: row.loginFence, lastUsedAt: row.lastUsedAt });
  }
  return { status: "ok", rows: filterValidRows(candidates, activeFences, now, upperNow).kept };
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
  for (const store of stores) {
    await store.flush();
    await store.checkpointAsync();
  }
}

export class AgySessionAffinityStore {
  private loadedHome: string | null = null;
  private backend: SessionAffinitySqliteHandle | null = null;
  private entries = new Map<string, AgyAffinityEntry>();
  private readonly deltas = new SessionAffinityDeltaBuffer();
  private dirty = false;
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private scheduledDelay: number | null = null;
  private pendingFlush: Promise<void> | undefined;
  private cachedFenceKey: string | null = null;
  private cachedFences = new Map<string, string>();
  private lastPruneAt = -Infinity;
  private persistedTouchAt = new Map<string, number>();
  private monotonicOrder = true;
  private maxLastUsedAt = -Infinity;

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
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      this.backend?.close(false);
      this.scheduledDelay = null;
      this.dirty = false;
      this.revision = 0;
      this.deltas.reset();
      this.loadedHome = home;
      this.lastPruneAt = now;
      const handle = new SessionAffinitySqliteHandle(agyAffinityPath(home), home);
      this.backend = handle;
      this.entries = new Map();
      this.persistedTouchAt.clear();
      this.monotonicOrder = true;
      this.maxLastUsedAt = -Infinity;
      const legacyPath = agyLegacyAffinityJsonPath(home);
      const upperNow = Math.max(Date.now(), now);
      try {
        const loaded = handle.loadOrMigrate({
          legacyJsonPath: legacyPath,
          readLegacyJson: () => readLegacyJsonRows(legacyPath, fences, now, upperNow),
        });
        const { kept, droppedDigests } = filterValidRows(loaded.rows, fences, now, upperNow);
        for (const row of kept) {
          this.entries.set(row.sessionDigest, { accountId: row.accountId, lastUsedAt: row.lastUsedAt, loginFence: row.loginFence });
          if (!loaded.migrationPersistFailed) this.persistedTouchAt.set(row.sessionDigest, row.lastUsedAt);
          if (row.lastUsedAt > this.maxLastUsedAt) this.maxLastUsedAt = row.lastUsedAt;
        }
        if (loaded.migrationPersistFailed) {
          this.deltas.markClearAll();
          this.scheduleWrite(WRITE_DELAY_MS);
        } else if (droppedDigests.length > 0 && !loaded.migratedFromJson) {
          for (const digest of droppedDigests) this.deltas.queueDelete(digest);
          this.scheduleWrite(WRITE_DELAY_MS);
        }
        handle.close(false);
      } catch {
        handle.close(false);
      }
      return { home, fences, entries: this.entries };
    }
    if (allowFullPrune && (fencesChanged || now - this.lastPruneAt >= PRUNE_INTERVAL_MS || now < this.lastPruneAt)) {
      this.lastPruneAt = now;
      let pruned = false;
      for (const [digest, entry] of this.entries) {
        if (now - entry.lastUsedAt > AGY_AFFINITY_IDLE_TTL_MS || fences.get(entry.accountId) !== entry.loginFence) {
          this.entries.delete(digest);
          this.persistedTouchAt.delete(digest);
          this.deltas.queueDelete(digest);
          pruned = true;
        }
      }
      if (pruned) this.scheduleWrite(WRITE_DELAY_MS);
    }
    return { home, fences, entries: this.entries };
  }

  private scheduleWrite(delayMs: number, bumpRevision = true): void {
    this.dirty = true;
    if (bumpRevision) this.revision += 1;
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
      this.deltas.queueDelete(digest);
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
        this.deltas.queueDelete(digest);
        this.scheduleWrite(WRITE_DELAY_MS);
      }
      return;
    }
    const prior = entries.get(digest);
    const bindingChanged = !prior || prior.accountId !== accountId || prior.loginFence !== fence;
    if (now < this.maxLastUsedAt) this.monotonicOrder = false;
    else this.maxLastUsedAt = now;
    entries.delete(digest);
    const nextEntry: AgyAffinityEntry = { accountId, lastUsedAt: now, loginFence: fence };
    entries.set(digest, nextEntry);
    const { removed: evicted, reordered } = evictOldest(entries, this.monotonicOrder, removed => {
      this.persistedTouchAt.delete(removed);
      this.deltas.queueDelete(removed);
    });
    if (reordered) this.monotonicOrder = true;
    const lastPersistedAt = this.persistedTouchAt.get(digest);
    const touchPersistDue = lastPersistedAt === undefined || now < lastPersistedAt || now - lastPersistedAt >= TOUCH_WRITE_DELAY_MS;
    if (entries.has(digest) && (bindingChanged || evicted || touchPersistDue)) {
      this.deltas.queueUpsert({ sessionDigest: digest, accountId, loginFence: fence, lastUsedAt: now });
    }
    if (bindingChanged || evicted) this.scheduleWrite(WRITE_DELAY_MS);
    else if (touchPersistDue) this.scheduleWrite(TOUCH_WRITE_DELAY_MS);
  }

  /** Test seam: discard in-memory state while keeping any persisted affinity database on disk. */
  resetMemory(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.backend?.close(false);
    this.backend = null;
    this.scheduledDelay = null;
    this.dirty = false;
    this.revision = 0;
    this.deltas.reset();
    this.loadedHome = null;
    this.cachedFenceKey = null;
    this.cachedFences.clear();
    this.lastPruneAt = -Infinity;
    this.entries.clear();
    this.persistedTouchAt.clear();
    this.monotonicOrder = true;
    this.maxLastUsedAt = -Infinity;
  }

  checkpoint(): void { this.backend?.checkpoint(); }
  async checkpointAsync(): Promise<void> { await this.backend?.checkpointAsync(); }

  private async flushWrite(home: string, handle: SessionAffinitySqliteHandle): Promise<void> {
    if (this.loadedHome !== home || this.backend !== handle || !this.dirty) return;
    const snapshotRevision = this.revision;
    const delta = this.deltas.take(() =>
      [...this.entries].map(([sessionDigest, entry]) => ({
        sessionDigest, accountId: entry.accountId, loginFence: entry.loginFence, lastUsedAt: entry.lastUsedAt,
      })),
    );
    if (!delta.clearAll && delta.upserts.length === 0 && delta.deletes.length === 0) {
      if (this.revision === snapshotRevision) this.dirty = false;
      return;
    }
    try {
      const targetPath = agyAffinityPath(home);
      if (this.write) await this.write(targetPath, JSON.stringify({ version: 1, ...delta }));
      if (this.loadedHome !== home || this.backend !== handle) return;
      await handle.commitDeltaAsync(delta);
      if (this.loadedHome !== home || this.backend !== handle) return;
      for (const row of delta.upserts) {
        if (this.entries.has(row.sessionDigest)) {
          this.persistedTouchAt.set(row.sessionDigest, Math.max(this.persistedTouchAt.get(row.sessionDigest) ?? -Infinity, row.lastUsedAt));
        }
      }
      if (this.revision === snapshotRevision) this.dirty = false;
    } catch {
      if (this.loadedHome === home && this.backend === handle) {
        this.deltas.markClearAll();
        this.scheduleWrite(WRITE_DELAY_MS, false);
      }
    }
  }

  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.scheduledDelay = null;
    if (this.pendingFlush) return this.pendingFlush;
    if (!this.dirty || !this.loadedHome || !this.backend) return;
    const home = this.loadedHome;
    const handle = this.backend;
    let attemptedRevision = this.revision;
    const run = trackBackgroundWork(
      "agy-session-affinity-flush",
      withConfigDirHardeningSettled(home, () => undefined)
        .then(async () => {
          attemptedRevision = this.revision;
          await this.flushWrite(home, handle);
        })
        .catch(() => {
          if (this.loadedHome === home && this.backend === handle) {
            this.deltas.markClearAll();
            this.scheduleWrite(WRITE_DELAY_MS, false);
          }
        })
        .finally(() => {
          if (this.pendingFlush === run) this.pendingFlush = undefined;
          if (this.loadedHome === home && this.backend === handle && this.dirty && this.revision !== attemptedRevision) {
            return this.flush();
          }
        }),
    );
    this.pendingFlush = run;
    await run;
  }
}
