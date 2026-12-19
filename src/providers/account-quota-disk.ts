/**
 * Last-known per-account provider quota, kept across restarts.
 *
 * The in-memory cache is process-local, so a restart forgets every measurement and the
 * pool opens the next turn with no idea which account has room — exactly the state
 * pre-dispatch selection exists to avoid. Codex solved this for its own pool with a small
 * disk snapshot (`codex/quota.ts`), and this is the same shape for provider accounts.
 *
 * What is written is percentages and reset timestamps. No token, no email, no account
 * label — the account id is the store's own opaque id, which is already what keys the
 * in-memory cache.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir } from "../config";
import { withConfigDirHardeningSettled } from "../config/paths";
import { boundedSettle, registerOptionalAsyncFlushHook } from "../lib/optional-shutdown-hooks";
import { redactSecretString } from "../lib/redact";
import { atomicWriteFileAsync, windowsHardeningApplies } from "../config/atomic-write";
import type { ProviderQuota, ProviderQuotaWindow } from "./quota-types";
import type { KiroPersistedQuota, KiroPersistedVerdict } from "./kiro-account-state-disk";
import { ACCOUNT_QUOTA_TTL_MS, epochMillis, PASSIVE_OBSERVATION_MAX_AGE_MS } from "./quota-wire";
import { isProviderQuotaResetGrantCurrent, normalizeProviderQuotaResetGrant } from "./quota/anthropic-cedar-ember-parse";

const FILENAME = "provider-account-quota-cache.json";

/**
 * Older than this and the snapshot is discarded on load.
 *
 * Six hours matches the Codex cache. A stale bar is still better than none for ORDERING —
 * it decides which account to try first, and a wrong guess costs one 429 that rotation
 * already handles — but a day-old reading of a monthly window has drifted far enough that
 * it should not outrank a fresh probe.
 */
export const DISK_MAX_AGE_MS = 6 * 60 * 60_000;
/**
 * An agy observation (or setup-token header observation) is passive and idle seats get no newer
 * one. It is kept past a weekly window so restarts never blank valid active reset windows.
 */
const AGY_OBSERVATION_MAX_AGE_MS = PASSIVE_OBSERVATION_MAX_AGE_MS;
const PERSIST_DEBOUNCE_MS = 2_000;
const FLUSH_BOUND_MS = 500;
/** Match the Codex quota snapshot's maximum deferral under sustained quota observations. */
const MAX_PERSIST_DEFERRAL_MS = 10_000;
/**
 * Continuous fractional utilization drift (e.g., Antigravity remainingFraction recovery ticks)
 * below 5 percentage points inside (0, 100) coalesces within the 5-minute timestamp window,
 * while exact integer steps and 0%/100% boundary transitions write immediately.
 */
const FRACTIONAL_PERCENT_COALESCE_DELTA = 5;
/**
 * Coalesce snapshots whose bars, reset instants, grants, identities, and verdicts are identical
 * (apart from minor fractional utilization drift inside (0, 100)) and only observation timestamps
 * ticked forward. Any meaningful field change writes immediately after the normal 2 s debounce.
 */
export const QUOTA_TIMESTAMP_ONLY_COALESCE_MS = 5 * 60_000;
const KIRO_TIMESTAMP_ONLY_COALESCE_MS = 60_000;

/** Private Anthropic ownership metadata in the existing snapshot, never in quota DTOs. */
export type AnthropicPersistedQuota = ProviderQuota & {
  anthropicCredentialGeneration?: string;
  anthropicSharedRelayedAt?: number;
};

type DiskFile = {
  version: 1;
  /** provider\u0000accountId -> quota, the same key the in-memory cache uses. */
  rows: Record<string, ProviderQuota | KiroPersistedQuota | AnthropicPersistedQuota>;
  kiroVerdicts?: Record<string, KiroPersistedVerdict>;
};

let persistTimer: ReturnType<typeof setTimeout> | null = null;
/** The scheduled timer's body, kept so a shutdown flush can run it now instead of losing it. */
let pendingPersistFire: ((forceWrite?: boolean) => void) | null = null;
let persistStartedAt: number | null = null;
/** Bumped by cancellation so a fired callback still waiting for ACL admission writes nothing. */
let persistGeneration = 0;
let persistWrite: Promise<void> = Promise.resolve();
let queuedPersist: (() => Promise<void>) | undefined;
type QuotaRowsReader = () => Iterable<[string, ProviderQuota | KiroPersistedQuota | AnthropicPersistedQuota]>;
type KiroVerdictsReader = () => Iterable<[string, KiroPersistedVerdict]>;
let lastPersisted: {
  dir: string;
  content: string;
  semanticSignature: string;
  percents: readonly number[];
  timestamps: ReadonlyMap<string, number>;
} | null = null;
let coalescedPending: { dir: string; rows: QuotaRowsReader; verdicts: KiroVerdictsReader } | null = null;
/** Test seam: wait for a fired persistence callback's admitted write (as settleQuotaPersistenceForTests). */
export function settleAccountQuotaPersistForTests(): Promise<void> { return persistWrite; }

function capturePercent(percents: number[], value: number | undefined): "__percent__" | number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  percents.push(value);
  return "__percent__";
}

function normalizeWindowsForSignature(
  windows: readonly ProviderQuotaWindow[] | undefined,
  percents: number[],
): unknown {
  if (!windows) return null;
  return windows.map(({ observedAt, passiveObservedAt, percent, ...rest }) => ({
    ...rest,
    percent: capturePercent(percents, percent),
    hasObservedAt: observedAt !== undefined,
    hasPassiveObservedAt: passiveObservedAt !== undefined,
  }));
}

function normalizeQuotaForSignature(
  quota: ProviderQuota | KiroPersistedQuota | AnthropicPersistedQuota,
  percents: number[],
): unknown {
  const {
    updatedAt: _updatedAt,
    anthropicSharedRelayedAt,
    fiveHourPercent,
    weeklyPercent,
    monthlyPercent,
    customWindows,
    displayWindows,
    resetGrant,
    ...rest
  } = quota as AnthropicPersistedQuota;
  const normalizedGrant = resetGrant
    ? (() => {
      const { observedAt, ...grantRest } = resetGrant;
      return { ...grantRest, hasObservedAt: observedAt !== undefined };
    })()
    : null;
  return [
    rest,
    capturePercent(percents, fiveHourPercent),
    capturePercent(percents, weeklyPercent),
    capturePercent(percents, monthlyPercent),
    normalizeWindowsForSignature(customWindows, percents),
    normalizeWindowsForSignature(displayWindows, percents),
    normalizedGrant,
    anthropicSharedRelayedAt !== undefined,
  ];
}

function quotaSnapshotSemanticSignature(
  rows: Record<string, ProviderQuota | KiroPersistedQuota | AnthropicPersistedQuota>,
  kiroVerdicts: Record<string, KiroPersistedVerdict>,
): { signature: string; percents: readonly number[] } {
  const percents: number[] = [];
  const rowKeys = Object.keys(rows).sort();
  const normalizedRows = rowKeys.map(key => [key, normalizeQuotaForSignature(rows[key]!, percents)]);
  const verdictKeys = Object.keys(kiroVerdicts).sort();
  const normalizedVerdicts = verdictKeys.map(key => {
    const { observedAt: _observedAt, ...rest } = kiroVerdicts[key]!;
    return [key, rest];
  });
  return { signature: JSON.stringify([normalizedRows, normalizedVerdicts]), percents };
}

function percentsCoalesceable(
  previous: readonly number[],
  next: readonly number[],
): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < next.length; i += 1) {
    const prevVal = previous[i]!;
    const nextVal = next[i]!;
    if (prevVal === nextVal) continue;
    if (Number.isInteger(prevVal) && Number.isInteger(nextVal)) return false;
    if (prevVal <= 0 || prevVal >= 100 || nextVal <= 0 || nextVal >= 100) return false;
    if (Math.abs(nextVal - prevVal) >= FRACTIONAL_PERCENT_COALESCE_DELTA) return false;
  }
  return true;
}

function collectSnapshotTimestamps(
  rows: Record<string, ProviderQuota | KiroPersistedQuota | AnthropicPersistedQuota>,
  kiroVerdicts: Record<string, KiroPersistedVerdict>,
): Map<string, number> {
  const timestamps = new Map<string, number>();
  for (const [key, quota] of Object.entries(rows)) {
    timestamps.set(`r\0${key}\0u`, quota.updatedAt);
    quota.customWindows?.forEach((win, i) => {
      if (win.observedAt !== undefined) timestamps.set(`r\0${key}\0cw\0${i}\0o`, win.observedAt);
      if (win.passiveObservedAt !== undefined) timestamps.set(`r\0${key}\0cw\0${i}\0p`, win.passiveObservedAt);
    });
    quota.displayWindows?.forEach((win, i) => {
      if (win.observedAt !== undefined) timestamps.set(`r\0${key}\0dw\0${i}\0o`, win.observedAt);
      if (win.passiveObservedAt !== undefined) timestamps.set(`r\0${key}\0dw\0${i}\0p`, win.passiveObservedAt);
    });
    if (quota.resetGrant?.observedAt !== undefined) timestamps.set(`r\0${key}\0rg\0o`, quota.resetGrant.observedAt);
    const sharedRelayedAt = (quota as AnthropicPersistedQuota).anthropicSharedRelayedAt;
    if (sharedRelayedAt !== undefined) timestamps.set(`r\0${key}\0sr`, sharedRelayedAt);
  }
  for (const [key, verdict] of Object.entries(kiroVerdicts)) {
    timestamps.set(`v\0${key}\0o`, verdict.observedAt);
  }
  return timestamps;
}

function withinPerKeyCoalesceWindow(
  previous: ReadonlyMap<string, number>,
  next: ReadonlyMap<string, number>,
): boolean {
  if (previous.size !== next.size) return false;
  for (const [tsKey, nextTs] of next) {
    const prevTs = previous.get(tsKey);
    if (prevTs === undefined) return false;
    const budget = tsKey.startsWith("v\0") || tsKey.startsWith("r\0kiro\0")
      ? KIRO_TIMESTAMP_ONLY_COALESCE_MS
      : QUOTA_TIMESTAMP_ONLY_COALESCE_MS;
    if (nextTs < prevTs || nextTs - prevTs >= budget) return false;
  }
  return true;
}

function futureReset(resetAt: unknown, now: number): boolean {
  return typeof resetAt === "number" && (epochMillis(resetAt) ?? 0) > now;
}

/** Beyond the normal snapshot lifetime, only a live reset extends its own measurement. */
function retainedAnthropicSnapshot(quota: ProviderQuota, now: number, expired: boolean): ProviderQuota | null {
  const retained = { ...quota };
  let hasFutureWindow = false;
  for (const [percent, reset] of [
    ["fiveHourPercent", "fiveHourResetAt"], ["weeklyPercent", "weeklyResetAt"], ["monthlyPercent", "monthlyResetAt"],
  ] as const) {
    if (typeof quota[percent] === "number" && Number.isFinite(quota[percent]) && futureReset(quota[reset], now)) {
      hasFutureWindow = true;
    } else if (expired) {
      delete retained[percent];
      delete retained[reset];
    }
  }
  for (const field of ["customWindows", "displayWindows"] as const) {
    const windows = quota[field];
    const valid = Array.isArray(windows) ? windows.filter((window: ProviderQuotaWindow) =>
      window && typeof window.label === "string" && Number.isFinite(window.percent)
      && (!expired || futureReset(window.resetAt, now))) : [];
    if (valid.length) {
      retained[field] = valid;
      if (expired) hasFutureWindow = true;
    } else delete retained[field];
  }
  const normalizedGrant = normalizeProviderQuotaResetGrant(quota.resetGrant, now);
  if (normalizedGrant && isProviderQuotaResetGrantCurrent(normalizedGrant, now)) {
    retained.resetGrant = normalizedGrant;
    if (expired) hasFutureWindow = true;
  } else {
    delete retained.resetGrant;
  }
  return expired && !hasFutureWindow ? null : retained;
}

/** Read the snapshot. Returns an empty map for a missing, corrupt or stale file. */
export function readPersistedAccountQuotas(now = Date.now()): Map<string, ProviderQuota> {
  const rows = new Map<string, ProviderQuota>();
  try {
    const path = join(getConfigDir(), FILENAME);
    if (!existsSync(path)) return rows;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as DiskFile;
    if (!parsed || parsed.version !== 1 || !parsed.rows || typeof parsed.rows !== "object") return rows;
    for (const [key, quota] of Object.entries(parsed.rows)) {
      if (!quota || typeof quota !== "object" || typeof quota.updatedAt !== "number"
        || !Number.isFinite(quota.updatedAt)) continue;
      const agyObservation = key.startsWith("google-antigravity\0") && typeof (quota as KiroPersistedQuota).identity === "string";
      const anthropicKey = key.startsWith("anthropic\0") || key.startsWith("anthropic2\0");
      const rawAnthropicGen = (quota as AnthropicPersistedQuota).anthropicCredentialGeneration;
      const validAnthropicGen = anthropicKey && typeof rawAnthropicGen === "string" && /^[a-f0-9]{64}$/.test(rawAnthropicGen);
      const age = now - quota.updatedAt;
      const maxAgeMs = agyObservation || validAnthropicGen ? AGY_OBSERVATION_MAX_AGE_MS : DISK_MAX_AGE_MS;
      if (age > maxAgeMs) continue;
      if (key.startsWith("kiro\0") && (quota.updatedAt > now
        || typeof (quota as KiroPersistedQuota).identity !== "string"
        || !/^[a-f0-9]{64}$/.test((quota as KiroPersistedQuota).identity))) continue;
      if (anthropicKey) {
        const { anthropicCredentialGeneration, anthropicSharedRelayedAt, ...bars } = quota as AnthropicPersistedQuota;
        const retained: AnthropicPersistedQuota | null = retainedAnthropicSnapshot(bars, now, age > DISK_MAX_AGE_MS);
        if (!retained) continue;
        // Legacy or malformed ownership remains historical, never bound to today's login.
        if (validAnthropicGen) retained.anthropicCredentialGeneration = anthropicCredentialGeneration;
        if (validAnthropicGen && typeof anthropicSharedRelayedAt === "number"
          && Number.isFinite(anthropicSharedRelayedAt) && anthropicSharedRelayedAt > 0 && anthropicSharedRelayedAt <= now) {
          retained.anthropicSharedRelayedAt = anthropicSharedRelayedAt;
        }
        rows.set(key, retained);
      } else rows.set(key, quota);
    }
  } catch {
    // A corrupt cache must never block routing or the dashboard.
  }
  return rows;
}

export function readPersistedKiroVerdicts(now = Date.now()): Map<string, KiroPersistedVerdict> {
  const result = new Map<string, KiroPersistedVerdict>();
  try {
    const file: unknown = JSON.parse(readFileSync(join(getConfigDir(), FILENAME), "utf8"));
    if (!file || typeof file !== "object" || Array.isArray(file)) return result;
    const parsed = file as Partial<DiskFile>;
    if (parsed.version !== 1 || !parsed.kiroVerdicts || typeof parsed.kiroVerdicts !== "object"
      || Array.isArray(parsed.kiroVerdicts)) return result;
    for (const [key, value] of Object.entries(parsed.kiroVerdicts)) {
      if (!key.startsWith("kiro\0") || !value || typeof value !== "object") continue;
      const row = value as Partial<KiroPersistedVerdict>;
      if (typeof row.exhausted !== "boolean" || typeof row.identity !== "string"
        || !/^[a-f0-9]{64}$/.test(row.identity) || typeof row.observedAt !== "number"
        || !Number.isFinite(row.observedAt) || row.observedAt > now
        || now - row.observedAt >= ACCOUNT_QUOTA_TTL_MS
        || (row.resetAt !== undefined && (typeof row.resetAt !== "number"
          || !Number.isFinite(row.resetAt) || row.resetAt <= now
          || !Number.isFinite(new Date(row.resetAt).getTime())))) continue;
      result.set(key, row as KiroPersistedVerdict);
    }
  } catch { /* Missing or malformed evidence is unknown. */ }
  return result;
}

function enqueuePersistAccountQuotas(
  rows: QuotaRowsReader,
  verdicts: KiroVerdictsReader,
  forceWrite: boolean,
): void {
  const dir = getConfigDir();
  const generation = persistGeneration;
  const alreadyQueued = queuedPersist !== undefined;
  queuedPersist = () => withConfigDirHardeningSettled(dir, () => {
    if (generation !== persistGeneration) return;
    const out: Record<string, ProviderQuota | KiroPersistedQuota | AnthropicPersistedQuota> = {};
    for (const [key, quota] of rows()) out[key] = quota;
    const kiroVerdicts: Record<string, KiroPersistedVerdict> = {};
    for (const [key, verdict] of verdicts()) {
      if (key.startsWith("kiro\0") && /^[a-f0-9]{64}$/.test(verdict.identity)) {
        kiroVerdicts[key] = verdict;
      }
    }
    const body: DiskFile = { version: 1, rows: out, kiroVerdicts };
    const path = join(dir, FILENAME);
    const content = `${JSON.stringify(body)}\n`;
    const semantic = quotaSnapshotSemanticSignature(out, kiroVerdicts);
    const semanticSignature = semantic.signature;
    const timestamps = collectSnapshotTimestamps(out, kiroVerdicts);
    if (lastPersisted?.dir === dir && existsSync(path)) {
      if (lastPersisted.content === content) {
        coalescedPending = null;
        return;
      }
      if (!forceWrite && lastPersisted.semanticSignature === semanticSignature
        && percentsCoalesceable(lastPersisted.percents, semantic.percents)
        && withinPerKeyCoalesceWindow(lastPersisted.timestamps, timestamps)) {
        coalescedPending = { dir, rows, verdicts };
        return;
      }
    }
    // Windows needs a synchronous publication to exclude overlapping root ACL propagation.
    if (windowsHardeningApplies()) {
      atomicWriteFile(path, content);
      coalescedPending = null;
      lastPersisted = { dir, content, semanticSignature, percents: semantic.percents, timestamps };
      return;
    }
    let committed = false;
    return atomicWriteFileAsync(path, content, undefined, undefined, {
      atomicSyncRename: true,
      ownershipRoot: dir,
      shouldCommit: () => {
        committed = generation === persistGeneration;
        return committed;
      },
    }).then(() => {
      if (committed && generation === persistGeneration) {
        coalescedPending = null;
        lastPersisted = { dir, content, semanticSignature, percents: semantic.percents, timestamps };
      }
    });
  }).then(() => undefined);
  if (!alreadyQueued) persistWrite = persistWrite.then(() => {
    const write = queuedPersist;
    queuedPersist = undefined;
    return write?.();
  }).catch((error) => {
    const detail = redactSecretString(error instanceof Error ? error.message : String(error)).slice(0, 200);
    console.warn(`[quota-disk] provider quota snapshot persist failed: ${detail}`);
  });
}

/** Debounce snapshots without starving writes under load. Failures remain best-effort. */
export function schedulePersistAccountQuotas(
  rows: QuotaRowsReader,
  verdicts: KiroVerdictsReader = () => [],
): void {
  const now = performance.now();
  persistStartedAt ??= now;
  const delay = Math.max(0, Math.min(PERSIST_DEBOUNCE_MS,
    MAX_PERSIST_DEFERRAL_MS - (now - persistStartedAt)));
  if (persistTimer) clearTimeout(persistTimer);
  const fire = (forceWrite = false) => {
    persistTimer = null;
    pendingPersistFire = null;
    persistStartedAt = null;
    enqueuePersistAccountQuotas(rows, verdicts, forceWrite);
  };
  pendingPersistFire = fire;
  persistTimer = setTimeout(() => fire(false), delay);
}

/** Shutdown flush: fire a pending debounce now and wait for the write, bounded (see codex/quota.ts). */
export function flushAccountQuotaPersistence(boundMs = FLUSH_BOUND_MS, forceCoalesced = false): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    pendingPersistFire?.(forceCoalesced);
  } else if (forceCoalesced && coalescedPending && coalescedPending.dir === getConfigDir()) {
    const pending = coalescedPending;
    coalescedPending = null;
    enqueuePersistAccountQuotas(pending.rows, pending.verdicts, true);
  }
  return boundedSettle(persistWrite, boundMs);
}
registerOptionalAsyncFlushHook("provider-account-quota-cache", () => flushAccountQuotaPersistence(FLUSH_BOUND_MS, true));

/** Test seam: drop any pending write so a suite cannot leak one into the next file. */
export function cancelPendingAccountQuotaPersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  pendingPersistFire = null;
  persistStartedAt = null;
  persistGeneration += 1;
  lastPersisted = null;
  coalescedPending = null;
}
