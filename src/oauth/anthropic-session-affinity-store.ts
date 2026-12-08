/** Private, bounded Anthropic affinity snapshots. No session or credential bytes reach disk. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { atomicWriteFileNoFollowAsync } from "../config/atomic-write";
import { getConfigDir, withConfigDirHardeningSettled } from "../config/paths";
import { boundedSettle, registerOptionalAsyncFlushHook, registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { trackBackgroundWork } from "../lib/background-work";
import { getAccountSet } from "./store";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";

export const AFFINITY_IDLE_TTL_MS = 24 * 60 * 60_000;
export const MAX_AFFINITY_ENTRIES = 2_000;
export type AnthropicPoolMove = Readonly<{ fromAccountId: string; cause: "pool_usage_limit" | "pool_transient_detour" }>;
export const MAX_AFFINITY_FILE_BYTES = 1_048_576;
const WRITE_DELAY_MS = 1_000;
/** Pure timestamp touches on an unchanged binding coalesce over 5m; explicit flush/shutdown still writes immediately. */
const TOUCH_WRITE_DELAY_MS = 5 * 60_000;
type Entry = { accountId: string; lastUsedAt: number; loginFence?: string };
type FamilyEntry = { accountId: string; lastUsedAt: number };
type DetourOrigin = { homeAccountId: string; detourAccountId: string; cause: AnthropicPoolMove["cause"] };
type AccountSnapshot = ReturnType<typeof getAccountSet>;
type Fences = ReadonlyMap<string, string | undefined>;
type Scope = { home: string; rows: Map<string, Entry>; dirty: boolean; active: boolean; revision: number;
  timer?: ReturnType<typeof setTimeout>; timerTouchOnly?: boolean; pending?: Promise<void> };
const owners = new Set<AnthropicSessionAffinityStore>();
const digest = (domain: string, value: string) => createHash("sha256").update(`${domain}\0${value}`).digest("hex");
export function anthropicAffinityDigest(instance: AnthropicInstanceId, normalizedKey: string): string {
  return normalizedKey ? digest(`opencodex/anthropic-affinity/session/v1/${instance}`, normalizedKey) : "";
}
export function anthropicAffinityPath(home: string, instance: AnthropicInstanceId): string {
  return join(home, `anthropic-affinity-${digest("opencodex/anthropic-affinity/instance/v1", instance)}.json`);
}
function warn(): void { console.warn("[anthropic-affinity] snapshot persistence failed; using runtime affinity"); }

export class AnthropicSessionAffinityStore implements Iterable<[string, Entry]> {
  private scope?: Scope;
  private cachedFenceKey: string | null = null;
  private cachedFences: Fences = new Map();
  private familyRows = new Map<string, FamilyEntry>();
  private detourOrigins = new Map<string, DetourOrigin>();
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
  private current(fences?: Fences): Scope {
    const home = getConfigDir();
    if (this.scope?.home === home) return this.scope;
    this.resetMemory();
    const scope: Scope = { home, rows: new Map(), dirty: false, active: true, revision: 0 };
    this.scope = scope;
    // Starts synchronously; retained ACL children are joined by the tracked writer.
    registerOptionalShutdownHook(`anthropic-affinity:${this.instance}`, () => { void this.flush(); });
    registerOptionalAsyncFlushHook(`anthropic-affinity:${this.instance}`, () => boundedSettle(this.flush(), 2_000));
    try {
      const bytes = readBoundedRegularFileSync(anthropicAffinityPath(home, this.instance), MAX_AFFINITY_FILE_BYTES);
      const snapshot = JSON.parse(bytes.toString("utf8"));
      if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.entries)) return scope;
      fences ??= this.fences();
      const now = Date.now();
      for (const row of snapshot.entries) {
        if (!row || typeof row.sessionDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.sessionDigest)
          || typeof row.accountId !== "string" || row.accountId.length > 512
          || typeof row.loginFence !== "string" || !/^[a-f0-9]{64}$/.test(row.loginFence)
          || !Number.isFinite(row.lastUsedAt) || row.lastUsedAt > now
          || now - row.lastUsedAt > AFFINITY_IDLE_TTL_MS || !this.valid(row, fences)) continue;
        const previous = scope.rows.get(row.sessionDigest);
        if (!previous || previous.lastUsedAt < row.lastUsedAt) scope.rows.set(row.sessionDigest, {
          accountId: row.accountId, lastUsedAt: row.lastUsedAt, loginFence: row.loginFence,
        });
      }
      this.trim(scope);
      if (scope.rows.size !== snapshot.entries.length) this.changed(scope);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[anthropic-affinity] snapshot unavailable or invalid; using runtime affinity");
      }
    }
    return scope;
  }
  private trim(scope: Scope): void {
    if (scope.rows.size <= MAX_AFFINITY_ENTRIES) return;
    if (scope.rows.size > MAX_AFFINITY_ENTRIES + 1) {
      const ordered = [...scope.rows].sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt);
      for (const [key] of ordered.slice(MAX_AFFINITY_ENTRIES)) scope.rows.delete(key);
      return;
    }
    let oldest: [string, Entry] | undefined;
    for (const row of scope.rows) {
      if (!oldest || row[1].lastUsedAt <= oldest[1].lastUsedAt) oldest = row;
    }
    if (oldest) scope.rows.delete(oldest[0]);
  }
  private changed(scope: Scope, touchOnly = false): void {
    scope.dirty = true;
    scope.revision++;
    if (scope.timer && !touchOnly && scope.timerTouchOnly) {
      clearTimeout(scope.timer);
      scope.timer = undefined;
      scope.timerTouchOnly = undefined;
    }
    if (!scope.timer) {
      scope.timerTouchOnly = touchOnly;
      scope.timer = setTimeout(
        () => {
          scope.timer = undefined;
          scope.timerTouchOnly = undefined;
          void this.flushScope(scope);
        },
        touchOnly ? TOUCH_WRITE_DELAY_MS : WRITE_DELAY_MS,
      );
      scope.timer.unref();
    }
  }
  private async flushWrite(scope: Scope): Promise<void> {
    if (!scope.active || !scope.dirty || this.scope !== scope) return;
    if (getConfigDir() !== scope.home) { this.resetMemory(); return; }
    const snapshotRevision = scope.revision;
    try {
      const entries = [...scope.rows].filter(([, row]) => row.loginFence).map(([sessionDigest, row]) => ({ sessionDigest, ...row }));
      const path = anthropicAffinityPath(scope.home, this.instance);
      const payload = JSON.stringify({ version: 1, entries });
      await (this.write ? this.write(path, payload) : atomicWriteFileNoFollowAsync(path, payload, scope.home, { durable: false }));
      if (scope.revision === snapshotRevision) scope.dirty = false;
    } catch { warn(); }
  }
  async flush(): Promise<void> {
    const scope = this.scope;
    if (scope) await this.flushScope(scope);
  }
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
        .then(async () => {
          attemptedRevision = scope.revision;
          await this.flushWrite(scope);
        })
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
    }
    this.scope = undefined;
    this.familyRows.clear();
    this.detourOrigins.clear();
  }
  get size(): number { return this.current().rows.size; }
  get(key: string, snapshot: AccountSnapshot = getAccountSet(this.instance), now = Date.now()): Entry | undefined {
    const fences = this.fences(snapshot);
    const scope = this.current(fences);
    const row = scope.rows.get(key);
    if (row && (!this.valid(row, fences) || now - row.lastUsedAt > AFFINITY_IDLE_TTL_MS)) {
      scope.rows.delete(key); this.clearFamilyForKey(key); this.detourOrigins.delete(key); this.changed(scope); return undefined;
    }
    return row;
  }
  getFamily(key: string, family: string, snapshot: AccountSnapshot = getAccountSet(this.instance), now = Date.now(), readOnly = false): FamilyEntry | undefined {
    const famKey = `${key}\0${family}`;
    const entry = this.familyRows.get(famKey);
    if (!entry) return undefined;
    const account = snapshot?.accounts.find(row => row.id === entry.accountId);
    if (!account || account.paused || account.needsReauth || now - entry.lastUsedAt > AFFINITY_IDLE_TTL_MS) {
      if (!readOnly) this.familyRows.delete(famKey);
      return undefined;
    }
    return entry;
  }
  setFamily(key: string, family: string, accountId: string, now = Date.now()): void {
    const famKey = `${key}\0${family}`;
    this.familyRows.delete(famKey);
    this.familyRows.set(famKey, { accountId, lastUsedAt: now });
    if (this.familyRows.size > MAX_AFFINITY_ENTRIES) {
      const oldest = this.familyRows.keys().next().value;
      if (oldest !== undefined) this.familyRows.delete(oldest);
    }
  }
  deleteFamily(key: string, family: string): void { this.familyRows.delete(`${key}\0${family}`); }
  clearFamilyForKey(key: string): void {
    const prefix = `${key}\0`;
    for (const famKey of this.familyRows.keys()) if (famKey.startsWith(prefix)) this.familyRows.delete(famKey);
  }
  recordDetourOrigin(key: string, homeAccountId: string, detourAccountId: string, cause: AnthropicPoolMove["cause"]): void {
    if (homeAccountId === detourAccountId) return;
    this.detourOrigins.delete(key);
    this.detourOrigins.set(key, { homeAccountId, detourAccountId, cause });
    if (this.detourOrigins.size > MAX_AFFINITY_ENTRIES) {
      const oldest = this.detourOrigins.keys().next().value;
      if (oldest !== undefined) this.detourOrigins.delete(oldest);
    }
  }
  detourReturnMove(key: string, homeAccountId: string): AnthropicPoolMove | undefined {
    const pending = this.detourOrigins.get(key);
    return pending && pending.homeAccountId === homeAccountId
      ? { fromAccountId: pending.detourAccountId, cause: pending.cause } : undefined;
  }
  confirmDetourHome(key: string, accountId: string): void {
    if (this.detourOrigins.get(key)?.homeAccountId === accountId) this.detourOrigins.delete(key);
  }
  set(key: string, value: Entry, snapshot: AccountSnapshot = getAccountSet(this.instance)): void {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isFinite(value.lastUsedAt)) return;
    const fences = this.fences(snapshot);
    const scope = this.current(fences);
    if (!fences.has(value.accountId)) { this.delete(key); return; }
    const loginFence = fences.get(value.accountId);
    const previous = scope.rows.get(key);
    if (previous && previous.accountId === value.accountId && previous.loginFence === loginFence && previous.lastUsedAt === value.lastUsedAt) {
      return;
    }
    if (previous && previous.accountId !== value.accountId) {
      this.clearFamilyForKey(key);
      this.detourOrigins.delete(key);
    }
    const sizeBefore = scope.rows.size;
    scope.rows.set(key, { accountId: value.accountId, lastUsedAt: value.lastUsedAt, loginFence });
    this.trim(scope);
    const touchOnly = previous !== undefined
      && previous.accountId === value.accountId
      && previous.loginFence === loginFence
      && scope.rows.size === sizeBefore
      && scope.rows.has(key);
    this.changed(scope, touchOnly);
  }
  /** Roster mutations validate every binding once, against one captured auth generation. */
  invalidate(snapshot: AccountSnapshot = getAccountSet(this.instance), keep: (accountId: string) => boolean = () => true): number {
    const fences = this.fences(snapshot);
    const scope = this.current(fences);
    const now = Date.now();
    let removed = 0;
    for (const [key, row] of scope.rows) {
      if (this.valid(row, fences) && keep(row.accountId)
        && row.lastUsedAt <= now && now - row.lastUsedAt <= AFFINITY_IDLE_TTL_MS) continue;
      scope.rows.delete(key); this.clearFamilyForKey(key); this.detourOrigins.delete(key); removed++;
    }
    for (const [famKey, entry] of this.familyRows) {
      if (!fences.has(entry.accountId) || !keep(entry.accountId)
        || entry.lastUsedAt > now || now - entry.lastUsedAt > AFFINITY_IDLE_TTL_MS) {
        this.familyRows.delete(famKey);
      }
    }
    for (const [key, origin] of this.detourOrigins) {
      if (!fences.has(origin.homeAccountId) || !fences.has(origin.detourAccountId)
        || !keep(origin.homeAccountId) || !keep(origin.detourAccountId)) {
        this.detourOrigins.delete(key);
      }
    }
    if (removed) this.changed(scope);
    return removed;
  }
  delete(key: string): boolean {
    const scope = this.current();
    this.clearFamilyForKey(key);
    this.detourOrigins.delete(key);
    const deleted = scope.rows.delete(key);
    if (deleted) this.changed(scope);
    return deleted;
  }
  clear(): void { const scope = this.current(); scope.rows.clear(); this.familyRows.clear(); this.detourOrigins.clear(); this.changed(scope); }
  *entries(): IterableIterator<[string, Entry]> { yield* this.current().rows; }
  [Symbol.iterator](): IterableIterator<[string, Entry]> { return this.entries(); }
}
export async function flushAnthropicSessionAffinity(): Promise<void> {
  for (const owner of owners) await owner.flush();
}
