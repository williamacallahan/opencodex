/** Response-header policy for managed Anthropic sends; no account or request payload data. */
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { credentialGeneration, getAccountCredential } from "./store";
export type AnthropicRateLimitKind = "shared-quota" | "family-quota" | "transient-rate" | "request-scoped-unknown";
export type AnthropicQuotaWindow = "five-hour" | "weekly";
export type AnthropicCooldownSource = "retry-after" | "reset-derived" | "default";
export type RateLimitHeaders = Pick<Headers, "get">;

export interface AnthropicQuotaHoldSnapshot {
  readonly until: number;
  readonly recordedAt: number;
  readonly quotaResetAt?: number;
  readonly windows: readonly AnthropicQuotaWindow[];
  readonly windowResets?: Readonly<Partial<Record<AnthropicQuotaWindow, number>>>;
}

export interface AnthropicAccountHealthEntry {
  cooldownUntil: number;
  cooldownSource: AnthropicCooldownSource;
  /** Windows whose rejected status established a reset-derived cooldown. */
  rejectedQuotaWindows?: AnthropicQuotaWindow[];
  /** Monotonic fence so an older quota probe cannot overwrite changed window evidence. */
  cooldownGeneration: number;
  /** Identifies the refusal that earned probe backoff, even after a window reopens. */
  readonly refusalGeneration: number;
  /** When the refusal was recorded; a usage reading taken earlier must not lift it. */
  recordedAt: number;
  /** 429 (shared quota) or 403 (entitlement); only a quota refusal can be lifted by a fresh reading. */
  refusalStatus: 429 | 403;
  /** Windows a 429 reported as rejected, whatever set the deadline; empty when it named none. */
  refusedQuotaWindows: AnthropicQuotaWindow[];
  /**
   * When the rejected windows reopen according to upstream's reset headers, kept even when
   * Retry-After set the deadline. A usage-limit answer reports this, never an admission deadline.
   */
  quotaResetAt?: number;
  /** Per-window upstream reset timestamps so an elapsed 5h hold never inherits a multi-day weekly reset. */
  windowResets?: Partial<Record<AnthropicQuotaWindow, number>>;
  /** Store credential generation when recorded; a replacement login without a refresh rotation invalidates the hold. */
  credentialGeneration?: string;
}
export const ANTHROPIC_SHORT_RETRY_MS = 100;
export const ANTHROPIC_MAX_INLINE_THROTTLE_MS = 1_000;
/** Slack beyond an advertised client retry delay that a refused account's exclusion and an alternate's token must outlast. */
export const ANTHROPIC_RETRY_HINT_MARGIN_MS = 10_000;
/** How long a refusal counts toward the same account's repeat escalation and a session's twice-refused move (anthropic-session-moves.ts). */
export const ANTHROPIC_DETOUR_GRACE_MS = 5 * 60_000;

export function delayUntil(timestamp: number, now: number): number | undefined {
  const delay = timestamp - now;
  return Number.isFinite(new Date(timestamp).getTime()) && Number.isFinite(delay) && delay > 0
    ? delay : undefined;
}

export function anthropicRetryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text || text.length > 128) return undefined;
  const at = /^\d+(?:\.\d+)?$/.test(text) ? now + Number(text) * 1000 : Date.parse(text);
  return Number.isFinite(new Date(at).getTime()) && at > now ? Math.ceil(at - now) : undefined;
}

export function classifyAnthropic429(headers: RateLimitHeaders, now = Date.now()): AnthropicRateLimitKind {
  const rejected = (window: string) => headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() === "rejected";
  if (rejected("5h") || rejected("7d")) return "shared-quota";
  if (rejected("7d_oi")) return "family-quota";
  if (headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected") return "shared-quota";
  // Retry-After is an account-local admission pause, not proof of spent subscription quota.
  if (anthropicRetryAfterMs(headers.get("retry-after"), now) !== undefined
    || headers.get("anthropic-ratelimit-unified-status")?.trim() === "allowed") return "transient-rate";
  return "request-scoped-unknown";
}

/** Windows whose unified status a refusal reported as rejected, independent of any reset header. */
export function rejectedQuotaWindowsIn(headers: RateLimitHeaders | null | undefined): AnthropicQuotaWindow[] {
  if (!headers) return [];
  return ([["5h", "five-hour"], ["7d", "weekly"]] as const)
    .filter(([window]) => headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() === "rejected")
    .map(([, quotaWindow]) => quotaWindow);
}

export function parseRateLimitReset(
  headers: RateLimitHeaders | null | undefined,
  now: number,
): { delayMs: number; rejectedQuotaWindows: AnthropicQuotaWindow[] } | undefined {
  if (!headers) return undefined;
  let latest: number | undefined;
  const rejectedQuotaWindows: AnthropicQuotaWindow[] = [];
  for (const [window, quotaWindow] of [["5h", "five-hour"], ["7d", "weekly"]] as const) {
    if (headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() !== "rejected") continue;
    rejectedQuotaWindows.push(quotaWindow);
    const resetSeconds = Number(headers.get(`anthropic-ratelimit-unified-${window}-reset`)?.trim());
    if (!Number.isFinite(resetSeconds) || resetSeconds <= 0) continue;
    const resetAt = resetSeconds * 1000;
    if (delayUntil(resetAt, now) === undefined) continue;
    if (latest === undefined || resetAt > latest) latest = resetAt;
  }
  if (latest === undefined && !rejectedQuotaWindows.length
    && headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected") {
    const resetAt = Number(headers.get("anthropic-ratelimit-unified-reset")?.trim()) * 1000;
    if (delayUntil(resetAt, now) !== undefined) latest = resetAt;
  }
  if (latest === undefined) return undefined;
  return { delayMs: latest - now, rejectedQuotaWindows };
}

/**
 * When every window a refusal reported as rejected reopens, per upstream's reset headers; undefined
 * unless each rejected window carries a usable reset. Unlike `parseRateLimitReset`, which picks the
 * best available admission deadline, this is reported to the client as the usage-limit reset, so a
 * weekly window with no reset cannot hide behind a five-hour one that has one.
 */
export function rejectedWindowsResetAt(headers: RateLimitHeaders | null | undefined, now: number): number | undefined {
  if (!headers) return undefined;
  const usableReset = (header: string): number | undefined => {
    const resetAt = Number(headers.get(header)?.trim()) * 1000;
    return Number.isFinite(resetAt) && delayUntil(resetAt, now) !== undefined ? resetAt : undefined;
  };
  const rejected = rejectedQuotaWindowsIn(headers);
  if (!rejected.length) {
    return headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected"
      ? usableReset("anthropic-ratelimit-unified-reset") : undefined;
  }
  let latest = 0;
  for (const window of rejected) {
    const resetAt = usableReset(`anthropic-ratelimit-unified-${window === "five-hour" ? "5h" : "7d"}-reset`);
    if (resetAt === undefined) return undefined;
    latest = Math.max(latest, resetAt);
  }
  return latest;
}

export function rejectedWindowResetsIn(
  headers: RateLimitHeaders | null | undefined,
  now: number,
): Partial<Record<AnthropicQuotaWindow, number>> {
  const resets: Partial<Record<AnthropicQuotaWindow, number>> = {};
  if (!headers) return resets;
  for (const [window, quotaWindow] of [["5h", "five-hour"], ["7d", "weekly"]] as const) {
    if (headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() !== "rejected") continue;
    const resetAt = Number(headers.get(`anthropic-ratelimit-unified-${window}-reset`)?.trim()) * 1000;
    if (Number.isFinite(resetAt) && delayUntil(resetAt, now) !== undefined) resets[quotaWindow] = resetAt;
  }
  return resets;
}

export function parseRetryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return delayUntil(now + Math.max(Math.ceil(seconds * 1000), 1), now);
  }
  return delayUntil(Date.parse(text), now);
}

export function recoverableQuotaWindows(entry: AnthropicAccountHealthEntry): readonly AnthropicQuotaWindow[] | null {
  if (entry.refusalStatus !== 429) return null;
  if (entry.rejectedQuotaWindows?.length) return entry.rejectedQuotaWindows;
  if (entry.refusedQuotaWindows.length) return entry.refusedQuotaWindows;
  return entry.cooldownSource === "reset-derived" ? [] : null;
}

export function anthropicHealthMatchesCredential(
  instance: AnthropicInstanceId,
  accountId: string,
  entry: AnthropicAccountHealthEntry,
): boolean {
  if (entry.credentialGeneration === undefined) return true;
  const current = getAccountCredential(instance, accountId);
  return current !== null && credentialGeneration(current) === entry.credentialGeneration;
}

export function projectAnthropicQuotaHold(
  instance: AnthropicInstanceId,
  accountId: string,
  entry: AnthropicAccountHealthEntry | undefined,
  now: number,
): AnthropicQuotaHoldSnapshot | null {
  if (!entry || entry.refusalStatus !== 429 || entry.cooldownUntil <= now) return null;
  if (!anthropicHealthMatchesCredential(instance, accountId, entry)) return null;
  const rawWindows = entry.rejectedQuotaWindows?.length ? entry.rejectedQuotaWindows : entry.refusedQuotaWindows;
  const windows = rawWindows.filter(window => {
    const resetAt = entry.windowResets?.[window];
    return resetAt === undefined || resetAt > now;
  });
  if (rawWindows.length > 0 && windows.length === 0) return null;
  const windowResets: Partial<Record<AnthropicQuotaWindow, number>> = {};
  for (const window of windows) {
    const resetAt = entry.windowResets?.[window];
    if (resetAt !== undefined && resetAt > now) windowResets[window] = resetAt;
  }
  const quotaResetAt = windows.length > 0
    ? (windows.every(window => windowResets[window] !== undefined)
      ? Math.max(...windows.map(window => windowResets[window]!))
      : undefined)
    : (entry.quotaResetAt !== undefined && entry.quotaResetAt > now ? entry.quotaResetAt : undefined);
  return {
    until: entry.cooldownUntil,
    recordedAt: entry.recordedAt,
    ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
    windows,
    ...(Object.keys(windowResets).length > 0 ? { windowResets } : {}),
  };
}

export function pruneAnthropicOpenQuotaWindows(
  entry: AnthropicAccountHealthEntry,
  openWindows: ReadonlySet<AnthropicQuotaWindow>,
  nextGeneration: () => number,
  now: number,
): "cleared" | "pruned" | "unchanged" {
  const windows = recoverableQuotaWindows(entry);
  if (!windows?.length) return "unchanged";
  const remaining = windows.filter(window => !openWindows.has(window));
  if (remaining.length === windows.length) return "unchanged";
  if (remaining.length === 0) return "cleared";
  const nextResets: Partial<Record<AnthropicQuotaWindow, number>> = {};
  for (const window of remaining) {
    const resetAt = entry.windowResets?.[window];
    if (resetAt !== undefined) nextResets[window] = resetAt;
  }
  const allDated = remaining.every(window => nextResets[window] !== undefined && nextResets[window]! > now);
  const remainingMaxReset = allDated ? Math.max(...remaining.map(window => nextResets[window]!)) : undefined;
  if (entry.cooldownSource === "reset-derived") {
    if (remainingMaxReset === undefined || remainingMaxReset <= now) return "cleared";
    entry.cooldownUntil = remainingMaxReset;
  }
  if (entry.rejectedQuotaWindows) entry.rejectedQuotaWindows = [...remaining];
  entry.refusedQuotaWindows = [...remaining];
  entry.windowResets = Object.keys(nextResets).length > 0 ? nextResets : undefined;
  entry.quotaResetAt = remainingMaxReset;
  entry.cooldownGeneration = nextGeneration();
  return "pruned";
}

export function mergeAnthropicRelayedQuotaHold(
  liveExisting: AnthropicAccountHealthEntry | undefined,
  observedAt: number,
  spentWindows: ReadonlyMap<AnthropicQuotaWindow, number>,
  credentialGen: string | undefined,
  nextGeneration: () => number,
  now: number,
): AnthropicAccountHealthEntry | null {
  const activeWindows: AnthropicQuotaWindow[] = [];
  const incomingResets: Partial<Record<AnthropicQuotaWindow, number>> = {};
  let maxResetAt = 0;
  for (const [window, resetAt] of spentWindows) {
    if (typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > now) {
      activeWindows.push(window);
      incomingResets[window] = resetAt;
      if (resetAt > maxResetAt) maxResetAt = resetAt;
    }
  }
  if (activeWindows.length === 0 || maxResetAt <= now) return null;
  if (liveExisting) {
    if (liveExisting.refusalStatus === 403 || liveExisting.recordedAt > observedAt) return null;
    const rawExisting = liveExisting.rejectedQuotaWindows?.length
      ? liveExisting.rejectedQuotaWindows
      : liveExisting.refusedQuotaWindows;
    if (rawExisting.length === 0 && liveExisting.cooldownUntil >= maxResetAt) return null;
    const survivingExisting = rawExisting.filter(window => {
      const resetAt = liveExisting.windowResets?.[window];
      return resetAt === undefined || resetAt > now;
    });
    const mergedWindows = [...new Set([...survivingExisting, ...activeWindows])];
    const mergedResets: Partial<Record<AnthropicQuotaWindow, number>> = {};
    for (const window of mergedWindows) {
      const resetAt = incomingResets[window] ?? liveExisting.windowResets?.[window];
      if (resetAt !== undefined && resetAt > now) mergedResets[window] = resetAt;
    }
    const allDated = mergedWindows.every(window => mergedResets[window] !== undefined);
    const quotaResetAt = allDated
      ? Math.max(...mergedWindows.map(window => mergedResets[window]!))
      : undefined;
    const until = liveExisting.cooldownSource === "reset-derived" && quotaResetAt !== undefined
      ? quotaResetAt
      : Math.max(liveExisting.cooldownUntil, maxResetAt);
    if (
      liveExisting.cooldownUntil === until
      && liveExisting.quotaResetAt === quotaResetAt
      && mergedWindows.length === rawExisting.length
      && mergedWindows.every(window => rawExisting.includes(window) && liveExisting.windowResets?.[window] === mergedResets[window])
    ) {
      return null;
    }
    const cooldownGeneration = nextGeneration();
    return {
      cooldownUntil: until,
      cooldownSource: liveExisting.cooldownSource,
      rejectedQuotaWindows: mergedWindows,
      cooldownGeneration,
      refusalGeneration: cooldownGeneration,
      recordedAt: Math.max(observedAt, liveExisting.recordedAt),
      refusalStatus: 429,
      refusedQuotaWindows: mergedWindows,
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      ...(Object.keys(mergedResets).length > 0 ? { windowResets: mergedResets } : {}),
      ...(credentialGen !== undefined ? { credentialGeneration: credentialGen } : {}),
    };
  }
  const cooldownGeneration = nextGeneration();
  return {
    cooldownUntil: maxResetAt,
    cooldownSource: "reset-derived",
    rejectedQuotaWindows: activeWindows,
    cooldownGeneration,
    refusalGeneration: cooldownGeneration,
    recordedAt: observedAt,
    refusalStatus: 429,
    refusedQuotaWindows: activeWindows,
    quotaResetAt: maxResetAt,
    windowResets: incomingResets,
    ...(credentialGen !== undefined ? { credentialGeneration: credentialGen } : {}),
  };
}

type Deadline = { until: number; generation: string };

function createAnthropicRatePolicy(instance: AnthropicInstanceId) {
  // A pause excludes the account for everyone. A steer only keeps new placements off it (anthropic-admission.ts).
  let pauses: Map<string, Deadline> | undefined;
  let steers: Map<string, Deadline> | undefined;
  let strikes: Map<string, { count: number; lastAt: number; generation: string }> | undefined;
  function setDeadline(table: Map<string, Deadline>, accountId: string, until: number): void {
    const credential = getAccountCredential(instance, accountId);
    if (!credential) return;
    const now = Date.now();
    const generation = credentialGeneration(credential);
    for (const [id, row] of table) if (row.until <= now) table.delete(id);
    const previous = table.get(accountId);
    table.set(accountId, { until: Math.max(previous?.generation === generation ? previous.until : 0, until), generation });
  }
  function liveDeadline(table: Map<string, Deadline> | undefined, accountId: string, now: number): number | undefined {
    const row = table?.get(accountId);
    if (!row) return undefined;
    const credential = getAccountCredential(instance, accountId);
    if (row.until <= now || !credential || credentialGeneration(credential) !== row.generation) {
      table!.delete(accountId); return undefined;
    }
    return row.until;
  }
  function pauseAnthropicRateAdmission(accountId: string, until: number): void {
    setDeadline(pauses ??= new Map(), accountId, until);
  }
  /**
   * Record consecutive 429 refusal strikes (reset on 2xx) and escalate backoff across repeats. The caller
   * classifies the refusal: a repeat of a headerless one (`request-scoped-unknown`) only steers new
   * placements away, because that refusal is evidence about its request and the account still serves the
   * sessions bound to it. A transient or stated delay pauses admission for everyone.
   */
  function recordAnthropicRateRefusal(
    accountId: string,
    now: number,
    options: { kind: AnthropicRateLimitKind; minPauseMs?: number },
  ): { strikes: number; pauseUntil: number | undefined; steerUntil: number | undefined } | undefined {
    const credential = getAccountCredential(instance, accountId);
    if (!credential) return undefined;
    const generation = credentialGeneration(credential);
    const table = strikes ??= new Map();
    for (const [id, row] of table) if (now - row.lastAt > ANTHROPIC_DETOUR_GRACE_MS) table.delete(id);
    const prev = table.get(accountId);
    const count = prev && prev.generation === generation && now - prev.lastAt <= ANTHROPIC_DETOUR_GRACE_MS ? prev.count + 1 : 1;
    table.set(accountId, { count, lastAt: now, generation });
    const baseMs = options.minPauseMs ?? 0;
    // A repeat whose stated delay is already 15 s or more starts one doubling higher.
    const statedDelayEscalatedMs = baseMs >= 15_000 && count >= 2 ? Math.min(120_000, 15_000 * 2 ** (count - 1)) : 0;
    const repeatEscalatedMs = count >= 2 ? Math.min(120_000, 15_000 * 2 ** (count - 2)) : 0;
    const pauseMs = Math.max(baseMs, statedDelayEscalatedMs, repeatEscalatedMs);
    if (pauseMs === 0) return { strikes: count, pauseUntil: undefined, steerUntil: undefined };
    const until = now + pauseMs;
    if (options.kind === "request-scoped-unknown" && baseMs === 0) {
      setDeadline(steers ??= new Map(), accountId, until);
      return { strikes: count, pauseUntil: undefined, steerUntil: until };
    }
    pauseAnthropicRateAdmission(accountId, until);
    return { strikes: count, pauseUntil: until, steerUntil: undefined };
  }
  function noteAnthropicRateSuccess(accountId: string): void {
    strikes?.delete(accountId);
  }
  function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
    return liveDeadline(pauses, accountId, now);
  }
  function anthropicSteerUntil(accountId: string, now = Date.now()): number | undefined {
    return liveDeadline(steers, accountId, now);
  }
  function clearAnthropicRatePauses(): void { pauses = undefined; steers = undefined; strikes = undefined; }
  function reconcileAnthropicRatePauses(context: GenerationContext): number {
    let removed = 0;
    for (const table of [pauses, steers]) {
      for (const id of table?.keys() ?? []) {
        if (context.oauthAccountKeys.has(`${instance}\0${id}`)) continue;
        table!.delete(id); removed++;
      }
    }
    for (const id of strikes?.keys() ?? []) if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) strikes!.delete(id);
    return removed;
  }
  function sweepExpiredAnthropicRatePauses(now = Date.now()): number {
    let removed = 0;
    for (const table of [pauses, steers]) {
      for (const [id, row] of table ?? []) if (row.until <= now) { table!.delete(id); removed++; }
    }
    for (const [id, row] of strikes ?? []) if (now - row.lastAt > ANTHROPIC_DETOUR_GRACE_MS) strikes!.delete(id);
    return removed;
  }
  return Object.freeze({ instance, pauseAnthropicRateAdmission, recordAnthropicRateRefusal, noteAnthropicRateSuccess,
    anthropicRatePauseUntil, anthropicSteerUntil,
    clearAnthropicRatePauses, reconcileAnthropicRatePauses, sweepExpiredAnthropicRatePauses });
}
export type AnthropicRatePolicy = ReturnType<typeof createAnthropicRatePolicy>;
const instances = new Map<AnthropicInstanceId, AnthropicRatePolicy>();
export function anthropicRatePolicyFor(instance: AnthropicInstanceId): AnthropicRatePolicy {
  let facade = instances.get(instance);
  if (!facade) { facade = createAnthropicRatePolicy(instance); instances.set(instance, facade); }
  return facade;
}
export function reconcileAllAnthropicRatePauses(context: GenerationContext): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.reconcileAnthropicRatePauses(context);
  return removed;
}
export function sweepExpiredAllAnthropicRatePauses(now = Date.now()): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.sweepExpiredAnthropicRatePauses(now);
  return removed;
}
export function clearAllAnthropicRatePauses(): void {
  for (const facade of instances.values()) facade.clearAnthropicRatePauses();
}
export function pauseAnthropicRateAdmission(accountId: string, until: number): void {
  anthropicRatePolicyFor("anthropic").pauseAnthropicRateAdmission(accountId, until);
}
export function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
  return anthropicRatePolicyFor("anthropic").anthropicRatePauseUntil(accountId, now);
}
export function anthropicSteerUntil(accountId: string, now = Date.now()): number | undefined {
  return anthropicRatePolicyFor("anthropic").anthropicSteerUntil(accountId, now);
}
export function clearAnthropicRatePauses(): void { anthropicRatePolicyFor("anthropic").clearAnthropicRatePauses(); }
