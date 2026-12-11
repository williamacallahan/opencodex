/**
 * Disk-backed persistence for Codex per-account (`upstreamHealth`) and scoped
 * (`quotaScopedHealth`) cooldowns, avoidance deadlines, and Reserve probe timing.
 *
 * `<config dir>/codex-health-cooldowns.json` loads lazily per config dir. Steady-state
 * flushes run asynchronously off the event loop (with Windows staying inside config-root
 * ACL admission) and coalesce minor `reserveSuccess.at` advances within the 6-hour Reserve
 * evidence TTL so frequent Reserve completions do not rewrite disk on every turn.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile, atomicWriteFileAsync, windowsHardeningApplies } from "../../config/atomic-write";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir, withConfigDirHardeningSettled } from "../../config/paths";
import { trackBackgroundWork } from "../../lib/background-work";
import { boundedSettle, registerOptionalAsyncFlushHook, registerOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import { CODEX_DEFAULT_QUOTA_COOLDOWN_MS, CODEX_QUOTA_PROBE_INTERVAL_MS, CODEX_RESERVE_EVIDENCE_TTL_MS, codexReserveProbeHorizonMs } from "./cooldown-math";
import type { CodexQuotaScope, CodexUpstreamHealth } from "./health-store";

const FILE = "codex-health-cooldowns.json";
const FLUSH_DELAY_MS = 1_000;
const MAX_FLUSH_DELAY_MS = 4_000;
const MAX_LOAD_ATTEMPTS = 3;
const SHUTDOWN_ATTEMPTS = 5;
const SHUTDOWN_RETRY_MS = 200;
const ASYNC_SHUTDOWN_BOUND_MS = 2_000;
/** Coalesce pure `reserveSuccess.at` advances within 15 minutes (<5% of 6h TTL); clean shutdown flushes them. */
export const CODEX_RESERVE_SUCCESS_PERSIST_INTERVAL_MS = 15 * 60_000;
const ACCOUNT_KEY_PREFIX = "a\0";
const SCOPED_KEY_PREFIX = "s\0";
const NUMBER_FIELDS = [
  "consecutiveSuccesses", "lastFailureStatus", "lastFailureAt", "cooldownUntil", "quotaAvoidUntil",
  "softAvoidUntil", "cooldownSince", "cooldownGeneration", "lastProbeAt", "credentialFailureGeneration",
] as const;

type UpstreamMap = Map<string, CodexUpstreamHealth>;
type ScopedMap = Map<string, Map<CodexQuotaScope, CodexUpstreamHealth>>;

const accountStoreKey = (accountId: string) => `${ACCOUNT_KEY_PREFIX}${accountId}`;
const scopedStoreKey = (accountId: string, scope: CodexQuotaScope) => `${SCOPED_KEY_PREFIX}${accountId}\0${scope}`;

function parseStoreKey(key: string):
  | { kind: "account"; accountId: string }
  | { kind: "scoped"; accountId: string; scope: CodexQuotaScope }
  | null {
  if (key.startsWith(ACCOUNT_KEY_PREFIX)) {
    const accountId = key.slice(ACCOUNT_KEY_PREFIX.length);
    return accountId ? { kind: "account", accountId } : null;
  }
  if (!key.startsWith(SCOPED_KEY_PREFIX)) return null;
  const rest = key.slice(SCOPED_KEY_PREFIX.length);
  const sep = rest.indexOf("\0");
  if (sep <= 0) return null;
  const scope = rest.slice(sep + 1);
  return scope === "shared" || scope === "reserve" ? { kind: "scoped", accountId: rest.slice(0, sep), scope } : null;
}

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function sanitizeStoredRow(raw: unknown, scope?: CodexQuotaScope): CodexUpstreamHealth | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const row: CodexUpstreamHealth = { consecutiveFailures: finiteNumber(src.consecutiveFailures) ?? 0 };
  for (const field of NUMBER_FIELDS) {
    const val = finiteNumber(src[field]);
    if (val !== undefined) row[field] = val;
  }
  if (src.cooldownSource === "retry-after" || src.cooldownSource === "reset-derived" || src.cooldownSource === "default") {
    row.cooldownSource = src.cooldownSource;
  }
  if (src.capacityEvidence && typeof src.capacityEvidence === "object" && "confirmed" in src.capacityEvidence
    && typeof (src.capacityEvidence as { confirmed?: unknown }).confirmed === "boolean") {
    row.capacityEvidence = { confirmed: (src.capacityEvidence as { confirmed: boolean }).confirmed };
  }
  if (src.reserveSuccess && typeof src.reserveSuccess === "object") {
    const rs = src.reserveSuccess as { at?: unknown; credentialGeneration?: unknown };
    const at = finiteNumber(rs.at);
    const gen = finiteNumber(rs.credentialGeneration);
    if (at !== undefined && gen !== undefined) row.reserveSuccess = { at, credentialGeneration: gen };
  }
  // Older releases persisted an escalating local hold. Shorten only that Reserve hold, not upstream advice.
  const refusalAt = row.lastFailureAt ?? row.cooldownSince;
  if (scope === "reserve" && row.cooldownSource === "default"
    && (finiteNumber(src.reserveRefusalStreak) ?? 0) > 0 && refusalAt !== undefined) {
    row.lastProbeAt ??= refusalAt;
    const deadline = refusalAt + CODEX_DEFAULT_QUOTA_COOLDOWN_MS;
    if (row.cooldownUntil !== undefined) row.cooldownUntil = Math.min(row.cooldownUntil, deadline);
    if (row.quotaAvoidUntil !== undefined) row.quotaAvoidUntil = Math.min(row.quotaAvoidUntil, deadline);
  }
  return row;
}

function serializeForDisk(health: CodexUpstreamHealth): CodexUpstreamHealth {
  const { probeLeaseId: _id, probeLeaseGeneration: _gen, probeLeasePriorAt: _prior, ...persisted } = health;
  return persisted;
}

function sameFieldsExceptReserveSuccessAt(a: CodexUpstreamHealth, b: CodexUpstreamHealth): boolean {
  return a.consecutiveFailures === b.consecutiveFailures
    && a.consecutiveSuccesses === b.consecutiveSuccesses
    && a.lastFailureStatus === b.lastFailureStatus
    && a.lastFailureAt === b.lastFailureAt
    && a.cooldownUntil === b.cooldownUntil
    && a.quotaAvoidUntil === b.quotaAvoidUntil
    && a.softAvoidUntil === b.softAvoidUntil
    && a.cooldownSince === b.cooldownSince
    && a.cooldownGeneration === b.cooldownGeneration
    && a.lastProbeAt === b.lastProbeAt
    && a.credentialFailureGeneration === b.credentialFailureGeneration
    && a.cooldownSource === b.cooldownSource
    && a.capacityEvidence?.confirmed === b.capacityEvidence?.confirmed
    && a.reserveSuccess?.credentialGeneration === b.reserveSuccess?.credentialGeneration;
}

function isMinorReserveSuccessAdvance(
  persisted: CodexUpstreamHealth | undefined,
  current: CodexUpstreamHealth | undefined,
  scope: CodexQuotaScope | undefined,
  now: number,
): boolean {
  if (scope !== "reserve" || !persisted?.reserveSuccess || !current?.reserveSuccess) return false;
  if (!isCodexHealthRowAlive(persisted, now, "reserve")) return false;
  const serializedCurrent = serializeForDisk(current);
  if (!sameFieldsExceptReserveSuccessAt(persisted, serializedCurrent)) return false;
  const delta = serializedCurrent.reserveSuccess!.at - persisted.reserveSuccess.at;
  return delta >= 0 && delta < CODEX_RESERVE_SUCCESS_PERSIST_INTERVAL_MS;
}

export function codexHealthRowHorizon(row: CodexUpstreamHealth, scope?: CodexQuotaScope): number {
  return Math.max(
    finiteNumber(row.cooldownUntil) ?? 0,
    finiteNumber(row.quotaAvoidUntil) ?? 0,
    finiteNumber(row.softAvoidUntil) ?? 0,
    scope === "reserve" && row.lastProbeAt !== undefined ? row.lastProbeAt + CODEX_QUOTA_PROBE_INTERVAL_MS : 0,
    scope === "reserve" && row.lastFailureAt !== undefined ? row.lastFailureAt + codexReserveProbeHorizonMs(row) : 0,
    scope === "reserve" && row.reserveSuccess !== undefined ? row.reserveSuccess.at + CODEX_RESERVE_EVIDENCE_TTL_MS : 0,
  );
}

export function isCodexHealthRowAlive(row: CodexUpstreamHealth, now: number, scope?: CodexQuotaScope): boolean {
  return codexHealthRowHorizon(row, scope) > now;
}

function parseStoredRowsText(text: string): { rows: Record<string, CodexUpstreamHealth>; raw: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { rows: {}, raw: text }; }
  const rows: Record<string, CodexUpstreamHealth> = {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { rows, raw: text };
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const parsedKey = parseStoreKey(key);
    if (!parsedKey) continue;
    const row = sanitizeStoredRow(value, parsedKey.kind === "scoped" ? parsedKey.scope : undefined);
    if (row) rows[key] = row;
  }
  return { rows, raw: text };
}

function readStoredRows(path: string): { rows: Record<string, CodexUpstreamHealth>; raw: string | undefined } {
  try { return parseStoredRowsText(readFileSync(path, "utf8")); }
  catch (error) { if (errorCode(error) === "ENOENT") return { rows: {}, raw: undefined }; throw error; }
}

async function readStoredRowsAsync(path: string): Promise<{ rows: Record<string, CodexUpstreamHealth>; raw: string | undefined }> {
  try { return parseStoredRowsText(await readFile(path, "utf8")); }
  catch (error) { if (errorCode(error) === "ENOENT") return { rows: {}, raw: undefined }; throw error; }
}

function mergeCooldownRows(
  file: Record<string, CodexUpstreamHealth>,
  now: number,
  dirty: ReadonlySet<string>,
  deferredTouches: ReadonlySet<string>,
  tombstones: ReadonlySet<string>,
  clearedAccounts: ReadonlySet<string>,
  upstream: UpstreamMap,
  scoped: ScopedMap,
): Record<string, CodexUpstreamHealth> {
  const out: Record<string, CodexUpstreamHealth> = {};
  for (const [key, row] of Object.entries(file)) {
    const parsed = parseStoreKey(key);
    if (!parsed || !isCodexHealthRowAlive(row, now, parsed.kind === "scoped" ? parsed.scope : undefined)) continue;
    if (tombstones.has(key) || clearedAccounts.has(parsed.accountId)) continue;
    out[key] = row;
  }
  const writeKeys = deferredTouches.size > 0 ? new Set([...dirty, ...deferredTouches]) : dirty;
  for (const key of writeKeys) {
    const parsed = parseStoreKey(key);
    if (!parsed) continue;
    const own = parsed.kind === "account"
      ? upstream.get(parsed.accountId)
      : scoped.get(parsed.accountId)?.get(parsed.scope);
    const scope = parsed.kind === "scoped" ? parsed.scope : undefined;
    if (!own || !isCodexHealthRowAlive(own, now, scope)) continue;
    const persisted = serializeForDisk(own);
    const other = out[key];
    const winner = other && codexHealthRowHorizon(other, scope) > codexHealthRowHorizon(persisted, scope) ? other : persisted;
    const lastProbeAt = Math.max(other?.lastProbeAt ?? 0, persisted.lastProbeAt ?? 0);
    out[key] = scope === "reserve" && lastProbeAt > 0 ? { ...winner, lastProbeAt } : winner;
  }
  return out;
}

class CodexHealthCooldownStore {
  private loadedFor: string | undefined;
  private failedLoadDir: string | undefined;
  private failedLoads = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delayMs = FLUSH_DELAY_MS;
  private scheduledDir: string | undefined;
  private readonly dirty = new Set<string>();
  private readonly tombstones = new Set<string>();
  private readonly clearedAccounts = new Set<string>();
  private readonly deferredReserveTouches = new Set<string>();
  private persistedKeys = new Set<string>();
  private persistedRows = new Map<string, CodexUpstreamHealth>();
  private boundMaps: { upstream: UpstreamMap; scoped: ScopedMap } | undefined;
  private writeGeneration = 0;
  private revision = 0;
  private asyncWriteChain: Promise<void> = Promise.resolve();
  private asyncFlushQueued = false;
  /** Set by the shutdown flush, which must write every deferred advance. */
  private shuttingDown = false;

  hasAnyPersistedRows(): boolean {
    if (this.persistedKeys.size > 0) return true;
    const dir = getConfigDir();
    return this.loadedFor !== dir || existsSync(join(dir, FILE));
  }

  bindMaps(upstream: UpstreamMap, scoped: ScopedMap): void { this.boundMaps = { upstream, scoped }; }

  private recordPersistedSnapshot(out: Record<string, CodexUpstreamHealth>): void {
    this.persistedKeys = new Set(Object.keys(out));
    this.persistedRows = new Map(Object.entries(out));
  }

  ensureLoaded(upstream: UpstreamMap, scoped: ScopedMap): void {
    this.boundMaps = { upstream, scoped };
    const dir = getConfigDir();
    if (this.loadedFor === dir) return;
    if (this.failedLoadDir === dir && this.failedLoads >= MAX_LOAD_ATTEMPTS) return;
    let rows: Record<string, CodexUpstreamHealth>;
    try { ({ rows } = readStoredRows(join(dir, FILE))); }
    catch {
      if (this.failedLoadDir !== dir) { this.failedLoadDir = dir; this.failedLoads = 0; }
      this.failedLoads += 1;
      return;
    }
    this.loadedFor = dir;
    this.recordPersistedSnapshot(rows);
    const now = Date.now();
    for (const [key, row] of Object.entries(rows)) {
      const parsed = parseStoreKey(key);
      if (!parsed || !isCodexHealthRowAlive(row, now, parsed.kind === "scoped" ? parsed.scope : undefined)) continue;
      if (parsed.kind === "account") {
        if (!upstream.has(parsed.accountId)) upstream.set(parsed.accountId, row);
        continue;
      }
      let scopes = scoped.get(parsed.accountId);
      if (!scopes) { scopes = new Map(); scoped.set(parsed.accountId, scopes); }
      if (!scopes.has(parsed.scope)) scopes.set(parsed.scope, row);
    }
  }

  private schedule(): void {
    this.scheduledDir ??= getConfigDir();
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.boundMaps) void this.flushAsync();
    }, this.delayMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** True when the live row differs from the persisted one only by a minor `reserveSuccess.at` advance. */
  private isDeferrableReserveTouch(key: string, now: number): boolean {
    const parsed = parseStoreKey(key);
    if (parsed?.kind !== "scoped" || this.clearedAccounts.has(parsed.accountId)) return false;
    const liveRow = this.boundMaps?.scoped.get(parsed.accountId)?.get(parsed.scope);
    return isMinorReserveSuccessAdvance(this.persistedRows.get(key), liveRow, parsed.scope, now);
  }

  private maybeDeferReserveSuccessTouch(key: string): boolean {
    if (this.dirty.has(key) || this.tombstones.has(key) || !this.isDeferrableReserveTouch(key, Date.now())) return false;
    this.deferredReserveTouches.add(key);
    return true;
  }

  markAccountDirty(accountId: string): void {
    this.dirty.add(accountStoreKey(accountId));
    this.revision += 1;
    this.schedule();
  }

  markAccountReplaced(accountId: string): void {
    const key = accountStoreKey(accountId);
    this.tombstones.add(key);
    this.dirty.add(key);
    this.revision += 1;
    this.schedule();
  }

  markAccountDeleted(accountId: string): void {
    const key = accountStoreKey(accountId);
    this.dirty.delete(key);
    this.tombstones.add(key);
    this.revision += 1;
    this.schedule();
  }

  markScopedDirty(accountId: string, scope: CodexQuotaScope): void {
    const key = scopedStoreKey(accountId, scope);
    if (this.maybeDeferReserveSuccessTouch(key)) return;
    this.deferredReserveTouches.delete(key);
    this.dirty.add(key);
    this.revision += 1;
    this.schedule();
  }

  markScopedReplaced(accountId: string, scope: CodexQuotaScope): void {
    const key = scopedStoreKey(accountId, scope);
    if (this.maybeDeferReserveSuccessTouch(key)) return;
    this.deferredReserveTouches.delete(key);
    this.tombstones.add(key);
    this.dirty.add(key);
    this.revision += 1;
    this.schedule();
  }

  markScopedDeleted(accountId: string, scope: CodexQuotaScope): void {
    const key = scopedStoreKey(accountId, scope);
    this.deferredReserveTouches.delete(key);
    this.dirty.delete(key);
    this.tombstones.add(key);
    this.revision += 1;
    this.schedule();
  }

  markAllForAccountDeleted(accountId: string): void {
    const acctPrefix = accountStoreKey(accountId);
    const scopePrefix = `${SCOPED_KEY_PREFIX}${accountId}\0`;
    for (const key of this.dirty) if (key === acctPrefix || key.startsWith(scopePrefix)) this.dirty.delete(key);
    for (const key of this.deferredReserveTouches) if (key.startsWith(scopePrefix)) this.deferredReserveTouches.delete(key);
    this.clearedAccounts.add(accountId);
    this.revision += 1;
    this.schedule();
  }

  private clearInMemoryTracking(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.writeGeneration += 1;
    this.revision += 1;
    this.dirty.clear();
    this.tombstones.clear();
    this.clearedAccounts.clear();
    this.deferredReserveTouches.clear();
    this.persistedKeys.clear();
    this.persistedRows.clear();
    this.scheduledDir = undefined;
    this.delayMs = FLUSH_DELAY_MS;
    this.failedLoadDir = undefined;
    this.failedLoads = 0;
  }

  resetMemoryStateForClear(): void { this.clearInMemoryTracking(); this.loadedFor = getConfigDir(); }
  resetLoaderForTests(): void { this.clearInMemoryTracking(); this.loadedFor = undefined; }
  private pending(): boolean { return this.dirty.size > 0 || this.tombstones.size > 0 || this.clearedAccounts.size > 0; }

  private promoteDeferredReserveTouches(): void {
    if (this.deferredReserveTouches.size === 0) return;
    for (const key of this.deferredReserveTouches) {
      this.tombstones.add(key);
      this.dirty.add(key);
    }
    this.deferredReserveTouches.clear();
    this.revision += 1;
  }

  flushAsync(): Promise<void> {
    if (!this.boundMaps || !this.pending() || this.asyncFlushQueued) return this.asyncWriteChain;
    this.asyncFlushQueued = true;
    const run = this.asyncWriteChain.then(() => {
      this.asyncFlushQueued = false;
      if (!this.boundMaps || !this.pending()) return;
      const maps = this.boundMaps;
      const dir = this.scheduledDir ?? getConfigDir();
      const generation = this.writeGeneration;
      return trackBackgroundWork(
        "codex-health-cooldowns-flush",
        withConfigDirHardeningSettled(dir, () => undefined).then(async () => {
          if (generation !== this.writeGeneration || !this.pending()) return;
          if (windowsHardeningApplies()) { this.flush(maps.upstream, maps.scoped); return; }
          const path = join(dir, FILE);
          const snapshotRevision = this.revision;
          const dirtySnap = new Set(this.dirty);
          const deferredSnap = new Set(this.deferredReserveTouches);
          const tombstonesSnap = new Set(this.tombstones);
          const clearedSnap = new Set(this.clearedAccounts);
          const now = Date.now();
          // A probe lease marks its Reserve row dirty by moving lastProbeAt, and its release restores it.
          // A row left differing only by a minor success-time advance is deferred like an unmarked touch.
          for (const key of dirtySnap) {
            if (this.shuttingDown || !this.isDeferrableReserveTouch(key, now)) continue;
            dirtySnap.delete(key); tombstonesSnap.delete(key);
            deferredSnap.add(key); this.deferredReserveTouches.add(key);
          }
          const { rows: file, raw } = await readStoredRowsAsync(path);
          if (generation !== this.writeGeneration) return;
          const unchanged = (text: string) => raw === text || (raw === undefined && text === "{}");
          const merge = (deferred: ReadonlySet<string>) => mergeCooldownRows(
            file, now, dirtySnap, deferred, tombstonesSnap, clearedSnap, maps.upstream, maps.scoped,
          );
          // Deferred advances ride along with a real change but never cause a write on their own.
          const onlyDeferred = deferredSnap.size > 0 && unchanged(JSON.stringify(merge(new Set())));
          const out = merge(deferredSnap);
          const serialized = JSON.stringify(out);
          let committed = true;
          if (!onlyDeferred && !unchanged(serialized)) {
            await mkdir(dir, { recursive: true });
            committed = false;
            await atomicWriteFileAsync(path, serialized, undefined, undefined, {
              atomicSyncRename: true,
              ownershipRoot: dir,
              shouldCommit: () => { committed = generation === this.writeGeneration; return committed; },
            });
          }
          if (!committed || generation !== this.writeGeneration) return;
          if (!onlyDeferred) {
            this.recordPersistedSnapshot(out);
            for (const key of deferredSnap) {
              const parsed = parseStoreKey(key);
              const liveAt = parsed?.kind === "scoped"
                ? maps.scoped.get(parsed.accountId)?.get(parsed.scope)?.reserveSuccess?.at
                : undefined;
              if (liveAt === out[key]?.reserveSuccess?.at) this.deferredReserveTouches.delete(key);
            }
          }
          if (this.revision === snapshotRevision) {
            this.dirty.clear(); this.tombstones.clear(); this.clearedAccounts.clear();
            this.scheduledDir = undefined; this.delayMs = FLUSH_DELAY_MS;
          } else {
            this.delayMs = FLUSH_DELAY_MS;
            if (this.pending() && !this.timer) this.schedule();
          }
        }).catch(() => {
          if (generation !== this.writeGeneration) return;
          this.delayMs = Math.min(this.delayMs * 2, MAX_FLUSH_DELAY_MS);
          if (!this.timer) this.schedule();
        }),
      );
    });
    this.asyncWriteChain = run;
    return run;
  }

  flushAsyncForShutdown(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.promoteDeferredReserveTouches();
    this.shuttingDown = true;
    return this.flushAsync().finally(() => { this.shuttingDown = false; });
  }

  flush(upstream: UpstreamMap, scoped: ScopedMap): boolean {
    this.boundMaps = { upstream, scoped };
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (!this.pending()) return true;
    this.writeGeneration += 1;
    const dir = this.scheduledDir ?? getConfigDir();
    const path = join(dir, FILE);
    try {
      withConfigMutationLockSync(() => {
        const { rows: file, raw } = readStoredRows(path);
        const out = mergeCooldownRows(
          file, Date.now(), this.dirty, this.deferredReserveTouches, this.tombstones, this.clearedAccounts, upstream, scoped,
        );
        const serialized = JSON.stringify(out);
        if (raw !== serialized && !(raw === undefined && serialized === "{}")) {
          mkdirSync(dir, { recursive: true });
          atomicWriteFile(path, serialized);
        }
        this.recordPersistedSnapshot(out);
      }, dir);
    } catch {
      this.delayMs = Math.min(this.delayMs * 2, MAX_FLUSH_DELAY_MS);
      if (!this.timer) this.schedule();
      return false;
    }
    this.dirty.clear();
    this.tombstones.clear();
    this.clearedAccounts.clear();
    this.deferredReserveTouches.clear();
    this.scheduledDir = undefined;
    this.delayMs = FLUSH_DELAY_MS;
    this.revision += 1;
    return true;
  }

  flushForShutdown(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (!this.boundMaps) return;
    this.promoteDeferredReserveTouches();
    for (let attempt = 0; attempt < SHUTDOWN_ATTEMPTS; attempt += 1) {
      if (this.flush(this.boundMaps.upstream, this.boundMaps.scoped)) return;
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      if (attempt < SHUTDOWN_ATTEMPTS - 1) Bun.sleepSync(SHUTDOWN_RETRY_MS);
    }
    throw new Error("Could not save Codex cooldowns before shutdown");
  }
}

export const codexHealthCooldownStore = new CodexHealthCooldownStore();
registerOptionalAsyncFlushHook("codex-health-cooldowns", () => boundedSettle(codexHealthCooldownStore.flushAsyncForShutdown(), ASYNC_SHUTDOWN_BOUND_MS));
registerOptionalShutdownHook("codex-health-cooldowns", () => codexHealthCooldownStore.flushForShutdown());
