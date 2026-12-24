/** Private, bounded Anthropic affinity store (SQLite WAL with one-time legacy JSON import). */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getConfigDir, withConfigDirHardeningSettled } from "../config/paths";
import { boundedSettle, registerOptionalAsyncFlushHook, registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { trackBackgroundWork } from "../lib/background-work";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import {
  SessionAffinityDeltaBuffer, SessionAffinitySqliteHandle, type LegacyAffinityLoadResult, type PersistedSessionAffinityRow,
} from "../lib/session-affinity-sqlite";
import { getAccountSet } from "./store";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";

export const AFFINITY_IDLE_TTL_MS = 24 * 60 * 60_000;
export const MAX_AFFINITY_ENTRIES = 2_000;
export type AnthropicPoolMove = Readonly<{ fromAccountId: string; cause: "pool_usage_limit" | "pool_transient_detour" }>;
export const MAX_AFFINITY_FILE_BYTES = 1_048_576;
const WRITE_DELAY_MS = 5_000;
/** Pure timestamp touches on an unchanged binding coalesce over 5m; explicit flush/shutdown still writes immediately. */
const TOUCH_WRITE_DELAY_MS = 5 * 60_000;
const DIGEST_RE = /^[a-f0-9]{64}$/;
/** A model-family binding shares the entries table under `<session digest>:<family>`; a build without it drops the row as malformed. */
const FAMILY_KEY_RE = /^[a-f0-9]{64}:[A-Za-z]+$/;
const familyKey = (key: string, family: string) => `${key}:${family}`;
type Entry = { accountId: string; lastUsedAt: number; loginFence?: string };
type FamilyEntry = { accountId: string; lastUsedAt: number; loginFence?: string };
type DetourOrigin = { homeAccountId: string; detourAccountId: string; cause: AnthropicPoolMove["cause"]; homeLoginFence?: string; detourLoginFence?: string; agentId?: string };
type AccountSnapshot = ReturnType<typeof getAccountSet>;
type Fences = ReadonlyMap<string, string | undefined>;
type Scope = {
  home: string; backend: SessionAffinitySqliteHandle; deltas: SessionAffinityDeltaBuffer;
  rows: Map<string, Entry>; persistedKeys: Set<string>;
  dirty: boolean; active: boolean; revision: number; monotonicOrder: boolean; maxLastUsedAt: number;
  timer?: ReturnType<typeof setTimeout>; timerTouchOnly?: boolean; pending?: Promise<void>;
};
const owners = new Set<AnthropicSessionAffinityStore>();
const digest = (domain: string, value: string) => createHash("sha256").update(`${domain}\0${value}`).digest("hex");
export function anthropicAffinityDigest(instance: AnthropicInstanceId, normalizedKey: string): string {
  return normalizedKey ? digest(`opencodex/anthropic-affinity/session/v1/${instance}`, normalizedKey) : "";
}
function instanceDigest(instance: AnthropicInstanceId): string {
  return digest("opencodex/anthropic-affinity/instance/v1", instance);
}
export function anthropicAffinityPath(home: string, instance: AnthropicInstanceId): string {
  return join(home, `anthropic-affinity-${instanceDigest(instance)}.sqlite`);
}
export function anthropicLegacyAffinityJsonPath(home: string, instance: AnthropicInstanceId): string {
  return join(home, `anthropic-affinity-${instanceDigest(instance)}.json`);
}
function warn(): void { console.warn("[anthropic-affinity] snapshot persistence failed; using runtime affinity"); }

export class AnthropicSessionAffinityStore implements Iterable<[string, Entry]> {
  private scope?: Scope;
  private cachedFenceKey: string | null = null;
  private cachedFences: Fences = new Map();
  private familyRows = new Map<string, FamilyEntry>();
  private detourOrigins = new Map<string, DetourOrigin>();
  /** Every session digest that ever held a binding, so a read-only request can tell "never bound" from "binding dropped". */
  private knownKeys = new Set<string>();
  /** Sessions whose binding the pool released for a usage limit; their next placement is the pool's, not a credential event. */
  private releasedKeys = new Set<string>();
  constructor(private readonly instance: AnthropicInstanceId, private readonly write?: (path: string, content: string) => void | Promise<void>) { owners.add(this); }
  private fences(snapshot: AccountSnapshot = getAccountSet(this.instance)): Fences {
    const accounts = snapshot?.accounts;
    let key = "";
    if (accounts) {
      for (const account of accounts) {
        if (account.paused || account.needsReauth) continue;
        key += `${account.id}\0${account.loginId ?? ""}\n`;
      }
    }
    if (this.cachedFenceKey === key) return this.cachedFences;
    const fences = new Map<string, string | undefined>();
    for (const account of accounts ?? []) {
      if (account.paused || account.needsReauth) continue;
      // Legacy accounts without a persistent login identity remain memory-only until next login.
      fences.set(account.id, account.loginId ? digest("opencodex/anthropic-affinity/login/v1", account.loginId) : undefined);
    }
    this.cachedFenceKey = key;
    this.cachedFences = fences;
    return fences;
  }
  private valid(entry: Entry, fences: Fences): boolean {
    return fences.has(entry.accountId) && fences.get(entry.accountId) === entry.loginFence;
  }
  matchesLoginFence(accountId: string, loginFence: string | undefined, snapshot: AccountSnapshot = getAccountSet(this.instance)): boolean {
    const fences = this.fences(snapshot);
    return fences.has(accountId) && fences.get(accountId) === loginFence;
  }
  private queueEntry(scope: Scope, key: string, entry: Entry, previous?: Entry): boolean {
    if (entry.loginFence) {
      scope.persistedKeys.add(key);
      scope.deltas.queueUpsert({ sessionDigest: key, accountId: entry.accountId, loginFence: entry.loginFence, lastUsedAt: entry.lastUsedAt });
      return true;
    }
    if (previous?.loginFence || scope.persistedKeys.has(key)) {
      scope.persistedKeys.delete(key);
      scope.deltas.queueDelete(key);
      return true;
    }
    return false;
  }
  private filterHydratedRows(
    rawRows: readonly PersistedSessionAffinityRow[],
    fences: Fences,
    now: number,
  ): { kept: Array<[string, Entry]>; families: Array<[string, FamilyEntry]>; droppedDigests: string[] } {
    const deduped = new Map<string, Entry>();
    const familyRows = new Map<string, FamilyEntry>();
    const dropped = new Set<string>();
    for (const row of rawRows) {
      const isFamily = typeof row.sessionDigest === "string" && FAMILY_KEY_RE.test(row.sessionDigest);
      if (typeof row.sessionDigest !== "string" || (!isFamily && !DIGEST_RE.test(row.sessionDigest))
        || typeof row.accountId !== "string" || row.accountId.length > 512
        || typeof row.loginFence !== "string" || !DIGEST_RE.test(row.loginFence)
        || !Number.isFinite(row.lastUsedAt) || row.lastUsedAt > now) {
        if (typeof row.sessionDigest === "string") dropped.add(row.sessionDigest);
        continue;
      }
      // A well-formed row proves this session once held a binding, even when a fence or TTL now rejects it.
      if (!isFamily) this.knownKeys.add(row.sessionDigest);
      if (now - row.lastUsedAt > AFFINITY_IDLE_TTL_MS || !this.valid(row, fences)) {
        dropped.add(row.sessionDigest);
        continue;
      }
      const target = isFamily ? familyRows : deduped;
      const previous = target.get(row.sessionDigest);
      if (!previous || previous.lastUsedAt < row.lastUsedAt) {
        target.set(row.sessionDigest, { accountId: row.accountId, lastUsedAt: row.lastUsedAt, loginFence: row.loginFence });
      }
    }
    const newest = (rows: Map<string, Entry>) => {
      const ordered = [...rows.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      const dropCount = Math.max(0, ordered.length - MAX_AFFINITY_ENTRIES);
      for (let i = 0; i < dropCount; i += 1) dropped.add(ordered[i]![0]);
      const kept = ordered.slice(dropCount);
      for (const [rowKey] of kept) dropped.delete(rowKey);
      return kept;
    };
    return { kept: newest(deduped), families: newest(familyRows), droppedDigests: [...dropped] };
  }
  private readLegacyJson(legacyPath: string, getFences: () => Fences, now: number): LegacyAffinityLoadResult {
    let bytes: Buffer;
    try { bytes = readBoundedRegularFileSync(legacyPath, MAX_AFFINITY_FILE_BYTES); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "missing" } : { status: "invalid" }; }
    let snapshot: unknown;
    try { snapshot = JSON.parse(bytes.toString("utf8")); } catch { return { status: "invalid" }; }
    if (!snapshot || typeof snapshot !== "object" || (snapshot as { version?: unknown }).version !== 1
      || !Array.isArray((snapshot as { entries?: unknown }).entries)) return { status: "invalid" };
    const candidates: PersistedSessionAffinityRow[] = [];
    for (const row of (snapshot as { entries: unknown[] }).entries) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (typeof r.sessionDigest !== "string" || !DIGEST_RE.test(r.sessionDigest)
        || typeof r.accountId !== "string" || r.accountId.length > 512
        || typeof r.loginFence !== "string" || !DIGEST_RE.test(r.loginFence)
        || typeof r.lastUsedAt !== "number" || !Number.isFinite(r.lastUsedAt) || r.lastUsedAt > now) continue;
      candidates.push({ sessionDigest: r.sessionDigest, accountId: r.accountId, loginFence: r.loginFence, lastUsedAt: r.lastUsedAt });
    }
    const { kept } = this.filterHydratedRows(candidates, getFences(), now);
    return {
      status: "ok",
      rows: kept.map(([sessionDigest, entry]) => ({
        sessionDigest, accountId: entry.accountId, loginFence: entry.loginFence!, lastUsedAt: entry.lastUsedAt,
      })),
    };
  }
  private current(fences?: Fences): Scope {
    const home = getConfigDir();
    if (this.scope?.home === home) return this.scope;
    this.resetMemory();
    const backend = new SessionAffinitySqliteHandle(anthropicAffinityPath(home, this.instance), home);
    const scope: Scope = {
      home, backend, deltas: new SessionAffinityDeltaBuffer(), rows: new Map(), persistedKeys: new Set(),
      dirty: false, active: true, revision: 0, monotonicOrder: true, maxLastUsedAt: -Infinity,
    };
    this.scope = scope;
    // Starts synchronously; retained ACL children are joined by the tracked writer.
    registerOptionalShutdownHook(`anthropic-affinity:${this.instance}`, () => { void this.flush(); });
    registerOptionalAsyncFlushHook(`anthropic-affinity:${this.instance}`, () => boundedSettle(this.flush().then(() => this.checkpointAsync()), 2_000));
    const resolveFences = () => (fences ??= this.fences());
    const legacyPath = anthropicLegacyAffinityJsonPath(home, this.instance);
    const now = Date.now();
    try {
      const loaded = backend.loadOrMigrate({
        legacyJsonPath: legacyPath,
        readLegacyJson: () => this.readLegacyJson(legacyPath, resolveFences, now),
      });
      if (loaded.legacyInvalid) console.warn("[anthropic-affinity] snapshot unavailable or invalid; using runtime affinity");
      if (loaded.rows.length > 0) {
        const { kept, families, droppedDigests } = this.filterHydratedRows(loaded.rows, resolveFences(), now);
        for (const [sessionDigest, entry] of kept) {
          scope.rows.set(sessionDigest, entry);
          if (!loaded.migrationPersistFailed) scope.persistedKeys.add(sessionDigest);
          if (entry.lastUsedAt > scope.maxLastUsedAt) scope.maxLastUsedAt = entry.lastUsedAt;
        }
        for (const [rowKey, entry] of families) {
          this.familyRows.set(rowKey, entry);
          if (!loaded.migrationPersistFailed) scope.persistedKeys.add(rowKey);
        }
        if (droppedDigests.length > 0 && !loaded.migratedFromJson && !loaded.migrationPersistFailed) {
          for (const key of droppedDigests) scope.deltas.queueDelete(key);
          this.changed(scope);
        }
      }
      if (loaded.migrationPersistFailed) { warn(); scope.deltas.markClearAll(); this.changed(scope); }
      backend.close(false);
    } catch {
      backend.close(false);
      console.warn("[anthropic-affinity] snapshot unavailable or invalid; using runtime affinity");
    }
    return scope;
  }
  private trim(scope: Scope): void {
    if (scope.rows.size <= MAX_AFFINITY_ENTRIES) return;
    if (scope.monotonicOrder && scope.rows.size === MAX_AFFINITY_ENTRIES + 1) {
      const iter = scope.rows.entries();
      const first = iter.next().value;
      const second = iter.next().value;
      if (first && (!second || first[1].lastUsedAt < second[1].lastUsedAt)) {
        scope.rows.delete(first[0]); scope.persistedKeys.delete(first[0]); scope.deltas.queueDelete(first[0]);
        this.clearFamilyForKey(first[0]); this.clearDetourForKey(first[0]);
        return;
      }
    }
    if (scope.rows.size === MAX_AFFINITY_ENTRIES + 1) {
      let oldest: [string, Entry] | undefined;
      for (const row of scope.rows) if (!oldest || row[1].lastUsedAt <= oldest[1].lastUsedAt) oldest = row;
      if (oldest) {
        scope.rows.delete(oldest[0]); scope.persistedKeys.delete(oldest[0]); scope.deltas.queueDelete(oldest[0]);
        this.clearFamilyForKey(oldest[0]); this.clearDetourForKey(oldest[0]);
      }
      return;
    }
    const ordered = [...scope.rows].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const dropCount = scope.rows.size - MAX_AFFINITY_ENTRIES;
    scope.rows.clear();
    for (let i = 0; i < ordered.length; i += 1) {
      const [key, entry] = ordered[i]!;
      if (i < dropCount) {
        scope.persistedKeys.delete(key); scope.deltas.queueDelete(key); this.clearFamilyForKey(key); this.clearDetourForKey(key);
      } else {
        scope.rows.set(key, entry);
      }
    }
    scope.monotonicOrder = true;
  }
  private changed(scope: Scope, touchOnly = false): void {
    scope.dirty = true;
    scope.revision++;
    if (scope.timer && !touchOnly && scope.timerTouchOnly) {
      clearTimeout(scope.timer); scope.timer = undefined; scope.timerTouchOnly = undefined;
    }
    if (!scope.timer) {
      scope.timerTouchOnly = touchOnly;
      scope.timer = setTimeout(() => {
        scope.timer = undefined; scope.timerTouchOnly = undefined;
        void this.flushScope(scope);
      }, touchOnly ? TOUCH_WRITE_DELAY_MS : WRITE_DELAY_MS);
      scope.timer.unref();
    }
  }
  private async flushWrite(scope: Scope): Promise<void> {
    if (!scope.active || !scope.dirty || this.scope !== scope) return;
    if (getConfigDir() !== scope.home) { this.resetMemory(); return; }
    const snapshotRevision = scope.revision;
    const delta = scope.deltas.take(() =>
      [...scope.rows, ...this.familyRows].filter(([, row]) => Boolean(row.loginFence)).map(([sessionDigest, row]) => ({
        sessionDigest, accountId: row.accountId, loginFence: row.loginFence!, lastUsedAt: row.lastUsedAt,
      })),
    );
    if (!delta.clearAll && delta.upserts.length === 0 && delta.deletes.length === 0) {
      if (scope.revision === snapshotRevision) scope.dirty = false;
      return;
    }
    try {
      const path = anthropicAffinityPath(scope.home, this.instance);
      if (this.write) await this.write(path, JSON.stringify({ version: 1, ...delta }));
      if (!scope.active || this.scope !== scope || getConfigDir() !== scope.home) return;
      await scope.backend.commitDeltaAsync(delta);
      if (!scope.active || this.scope !== scope || getConfigDir() !== scope.home) return;
      if (scope.revision === snapshotRevision) scope.dirty = false;
    } catch {
      scope.deltas.markClearAll();
      warn();
    }
  }
  async flush(): Promise<void> { const scope = this.scope; if (scope) await this.flushScope(scope); }
  checkpoint(): void { this.scope?.backend.checkpoint(); }
  async checkpointAsync(): Promise<void> { await this.scope?.backend.checkpointAsync(); }
  /** Operator acknowledgements require publication, not only completion of an attempt. */
  async flushConfirmed(): Promise<boolean> {
    const scope = this.scope;
    if (!scope) return true;
    await this.flushScope(scope);
    if (scope.pending) await scope.pending;
    return this.scope === scope && scope.active && !scope.dirty && getConfigDir() === scope.home;
  }
  private async flushScope(scope: Scope): Promise<void> {
    if (!scope?.active) return;
    if (getConfigDir() !== scope.home) { if (this.scope === scope) this.resetMemory(); return; }
    if (scope.timer) { clearTimeout(scope.timer); scope.timer = undefined; scope.timerTouchOnly = undefined; }
    if (scope.pending) return scope.pending;
    if (!scope.dirty) return;
    let attemptedRevision = scope.revision;
    scope.pending = trackBackgroundWork(
      "anthropic-affinity-write",
      withConfigDirHardeningSettled(scope.home, () => undefined)
        .then(async () => { attemptedRevision = scope.revision; await this.flushWrite(scope); })
        .catch(() => { warn(); })
        .finally(() => {
          scope.pending = undefined;
          // A mutation after publication but before settlement still needs its own write.
          if (scope.active && scope.dirty && scope.revision !== attemptedRevision) return this.flushScope(scope);
        }),
    );
    return scope.pending;
  }
  resetMemory(): void {
    if (this.scope) {
      this.scope.active = false;
      if (this.scope.timer) clearTimeout(this.scope.timer);
      this.scope.backend.close(false);
    }
    this.scope = undefined;
    this.familyRows.clear();
    this.detourOrigins.clear();
  }
  get size(): number { return this.current().rows.size; }
  get(key: string, snapshot: AccountSnapshot = getAccountSet(this.instance), now = Date.now(), readOnly = false): Entry | undefined {
    const fences = this.fences(snapshot);
    const scope = this.current(fences);
    const row = scope.rows.get(key);
    if (row && (!this.valid(row, fences) || now - row.lastUsedAt > AFFINITY_IDLE_TTL_MS)) {
      if (!readOnly) {
        scope.rows.delete(key); scope.persistedKeys.delete(key); scope.deltas.queueDelete(key);
        this.clearFamilyForKey(key); this.clearDetourForKey(key); this.changed(scope);
      }
      return undefined;
    }
    return row;
  }
  getFamily(key: string, family: string, snapshot: AccountSnapshot = getAccountSet(this.instance), now = Date.now(), readOnly = false): FamilyEntry | undefined {
    const famKey = familyKey(key, family);
    const fences = this.fences(snapshot);
    this.current(fences);
    const entry = this.familyRows.get(famKey);
    if (!entry) return undefined;
    const account = snapshot?.accounts.find(row => row.id === entry.accountId);
    if (!account || account.paused || account.needsReauth || !fences.has(entry.accountId)
      || fences.get(entry.accountId) !== entry.loginFence || now - entry.lastUsedAt > AFFINITY_IDLE_TTL_MS) {
      if (!readOnly) this.dropFamily(famKey);
      return undefined;
    }
    return entry;
  }
  setFamily(key: string, family: string, accountId: string, now = Date.now(), snapshot: AccountSnapshot = getAccountSet(this.instance)): void {
    const famKey = familyKey(key, family);
    const fences = this.fences(snapshot);
    const scope = this.current(fences);
    const entry: FamilyEntry = { accountId, lastUsedAt: now, loginFence: fences.get(accountId) };
    const previous = this.familyRows.get(famKey);
    this.familyRows.delete(famKey);
    this.familyRows.set(famKey, entry);
    if (this.familyRows.size > MAX_AFFINITY_ENTRIES) {
      const oldest = this.familyRows.keys().next().value;
      if (oldest !== undefined) this.dropFamily(oldest);
    }
    if (this.queueEntry(scope, famKey, entry, previous)) {
      this.changed(scope, previous?.accountId === accountId && previous.loginFence === entry.loginFence);
    }
  }
  /** The one removal path for a family binding, so a retired one cannot return from disk after a restart. */
  private dropFamily(famKey: string): void {
    const scope = this.current();
    const held = this.familyRows.delete(famKey);
    if (scope.persistedKeys.delete(famKey) || held) { scope.deltas.queueDelete(famKey); this.changed(scope); }
  }
  deleteFamily(key: string, family: string): void { this.dropFamily(familyKey(key, family)); }
  clearFamilyForKey(key: string, accountId?: string): void {
    this.current();
    const prefix = familyKey(key, "");
    for (const [famKey, entry] of this.familyRows) {
      if (famKey.startsWith(prefix) && (accountId === undefined || entry.accountId === accountId)) this.dropFamily(famKey);
    }
  }
  clearDetourForKey(key: string): void {
    const prefix = `${key}\0`;
    for (const dKey of this.detourOrigins.keys()) if (dKey.startsWith(prefix)) this.detourOrigins.delete(dKey);
  }
  private detourKey(key: string, model?: string, agentId?: string): string { return `${key}\0${model ?? ""}\0${agentId || ""}`; }
  recordDetourOrigin(key: string, homeAccountId: string, detourAccountId: string, cause: AnthropicPoolMove["cause"], model?: string, snapshot: AccountSnapshot = getAccountSet(this.instance), agentId?: string): void {
    const normalizedAgentId = agentId || undefined;
    const dKey = this.detourKey(key, model, normalizedAgentId);
    const fences = this.fences(snapshot);
    const existing = this.detourOrigins.get(dKey);
    const existingHomeValid = existing !== undefined && existing.detourAccountId === homeAccountId
      && fences.has(existing.homeAccountId) && fences.get(existing.homeAccountId) === existing.homeLoginFence;
    const effectiveHome = existingHomeValid ? existing.homeAccountId : homeAccountId;
    if (effectiveHome === detourAccountId) { this.detourOrigins.delete(dKey); return; }
    this.detourOrigins.delete(dKey);
    this.detourOrigins.set(dKey, {
      homeAccountId: effectiveHome, detourAccountId, cause,
      homeLoginFence: fences.get(effectiveHome), detourLoginFence: fences.get(detourAccountId),
      ...(normalizedAgentId !== undefined ? { agentId: normalizedAgentId } : {}),
    });
    if (this.detourOrigins.size > MAX_AFFINITY_ENTRIES) {
      const oldest = this.detourOrigins.keys().next().value;
      if (oldest !== undefined) this.detourOrigins.delete(oldest);
    }
  }
  detourReturnMove(key: string, homeAccountId: string, model?: string, snapshot: AccountSnapshot = getAccountSet(this.instance), agentId?: string): AnthropicPoolMove | undefined {
    const pending = this.detourOrigins.get(this.detourKey(key, model, agentId));
    if (!pending || pending.homeAccountId !== homeAccountId) return undefined;
    const fences = this.fences(snapshot);
    if (!fences.has(pending.homeAccountId) || !fences.has(pending.detourAccountId)
      || fences.get(pending.homeAccountId) !== pending.homeLoginFence
      || fences.get(pending.detourAccountId) !== pending.detourLoginFence) return undefined;
    return { fromAccountId: pending.detourAccountId, cause: pending.cause };
  }
  confirmDetourHome(key: string, accountId: string, model?: string, agentId?: string): void {
    const normalizedAgentId = agentId || undefined;
    if (model !== undefined) {
      const dKey = this.detourKey(key, model, normalizedAgentId);
      if (this.detourOrigins.get(dKey)?.homeAccountId === accountId) this.detourOrigins.delete(dKey);
      return;
    }
    const prefix = `${key}\0`;
    for (const [dKey, origin] of this.detourOrigins) {
      if (dKey.startsWith(prefix) && origin.agentId === normalizedAgentId && origin.homeAccountId === accountId) this.detourOrigins.delete(dKey);
    }
  }
  set(key: string, value: Entry, snapshot: AccountSnapshot = getAccountSet(this.instance), deferAuxClear = false): void {
    if (!DIGEST_RE.test(key) || !Number.isFinite(value.lastUsedAt)) return;
    const fences = this.fences(snapshot);
    const scope = this.current(fences);
    if (!fences.has(value.accountId)) { this.delete(key); return; }
    const loginFence = fences.get(value.accountId);
    const previous = scope.rows.get(key);
    if (previous && previous.accountId === value.accountId && previous.loginFence === loginFence && previous.lastUsedAt === value.lastUsedAt) return;
    if (!deferAuxClear) {
      if (previous && (previous.accountId !== value.accountId || previous.loginFence !== loginFence)) {
        this.clearFamilyForKey(key); this.clearDetourForKey(key);
      } else { this.clearFamilyForKey(key, value.accountId); }
    }
    const sizeBefore = scope.rows.size;
    this.knownKeys.add(key);
    this.releasedKeys.delete(key);
    this.trimBindingMemory();
    if (value.lastUsedAt < scope.maxLastUsedAt) scope.monotonicOrder = false;
    else scope.maxLastUsedAt = value.lastUsedAt;
    scope.rows.delete(key);
    const nextEntry: Entry = { accountId: value.accountId, lastUsedAt: value.lastUsedAt, loginFence };
    scope.rows.set(key, nextEntry);
    this.trim(scope);
    const queued = scope.rows.has(key) ? this.queueEntry(scope, key, nextEntry, previous) : false;
    const trimmed = scope.rows.size < sizeBefore + (previous ? 0 : 1);
    const touchOnly = previous !== undefined && previous.accountId === value.accountId
      && previous.loginFence === loginFence && scope.rows.size === sizeBefore && scope.rows.has(key);
    if (queued || trimmed) this.changed(scope, touchOnly);
  }
  /** A seat ran out: its bound sessions will be placed anew, and that placement is the pool's, not a credential event. */
  markReleasedForAccount(accountId: string): void {
    const scope = this.current();
    for (const [key, row] of scope.rows) if (row.accountId === accountId) this.releasedKeys.add(key);
    for (const [famKey, entry] of this.familyRows) if (entry.accountId === accountId) this.releasedKeys.add(famKey.split(":", 1)[0]!);
    this.trimBindingMemory();
  }
  hasKnownBaseKey(key: string): boolean { return this.knownKeys.has(key); }
  /** Whether this session ever held a binding the pool has not just released for a usage limit. */
  hasCredentialBinding(key: string, family?: string): boolean {
    this.current();
    if (this.releasedKeys.has(key)) return false;
    return this.knownKeys.has(key) || (family !== undefined && this.familyRows.has(familyKey(key, family)));
  }
  private trimBindingMemory(): void {
    for (const key of this.knownKeys) { if (this.knownKeys.size <= MAX_AFFINITY_ENTRIES * 4) break; this.knownKeys.delete(key); }
    for (const key of this.releasedKeys) { if (this.releasedKeys.size <= MAX_AFFINITY_ENTRIES) break; this.releasedKeys.delete(key); }
  }
  /** Roster mutations validate every binding once, against one captured auth generation. */
  invalidate(snapshot: AccountSnapshot = getAccountSet(this.instance), keep: (accountId: string) => boolean = () => true): number {
    const fences = this.fences(snapshot);
    const scope = this.current(fences);
    const now = Date.now();
    let removed = 0;
    for (const [key, row] of scope.rows) {
      if (this.valid(row, fences) && keep(row.accountId) && row.lastUsedAt <= now && now - row.lastUsedAt <= AFFINITY_IDLE_TTL_MS) continue;
      scope.rows.delete(key); scope.persistedKeys.delete(key); scope.deltas.queueDelete(key); this.clearFamilyForKey(key); this.clearDetourForKey(key); removed++;
    }
    for (const [famKey, entry] of this.familyRows) {
      if (!fences.has(entry.accountId) || fences.get(entry.accountId) !== entry.loginFence || !keep(entry.accountId)
        || entry.lastUsedAt > now || now - entry.lastUsedAt > AFFINITY_IDLE_TTL_MS) this.dropFamily(famKey);
    }
    for (const [key, origin] of this.detourOrigins) {
      if (!fences.has(origin.homeAccountId) || !fences.has(origin.detourAccountId)
        || fences.get(origin.homeAccountId) !== origin.homeLoginFence
        || fences.get(origin.detourAccountId) !== origin.detourLoginFence
        || !keep(origin.homeAccountId) || !keep(origin.detourAccountId)) this.detourOrigins.delete(key);
    }
    if (removed) this.changed(scope);
    return removed;
  }
  deleteBase(key: string, dropUnconfirmedKnown = false): boolean {
    const scope = this.current();
    if (dropUnconfirmedKnown) this.knownKeys.delete(key);
    const deleted = scope.rows.delete(key);
    if (deleted) { scope.persistedKeys.delete(key); scope.deltas.queueDelete(key); this.changed(scope); }
    return deleted;
  }
  delete(key: string): boolean {
    const scope = this.current();
    this.clearFamilyForKey(key); this.clearDetourForKey(key);
    const deleted = scope.rows.delete(key);
    if (deleted) { scope.persistedKeys.delete(key); scope.deltas.queueDelete(key); this.changed(scope); }
    return deleted;
  }
  clear(): void {
    const scope = this.current();
    scope.rows.clear(); scope.persistedKeys.clear(); scope.deltas.markClearAll();
    this.familyRows.clear(); this.detourOrigins.clear();
    this.changed(scope);
  }
  *entries(): IterableIterator<[string, Entry]> { yield* this.current().rows; }
  [Symbol.iterator](): IterableIterator<[string, Entry]> { return this.entries(); }
}
export async function flushAnthropicSessionAffinity(): Promise<void> {
  for (const owner of owners) { await owner.flush(); await owner.checkpointAsync(); }
}
