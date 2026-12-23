/**
 * Why a model cannot be served right now, as facts a client can act on.
 *
 * A usage limit (a spent allowance that returns on a date) and a rate limit (too many requests, a
 * short wait) are both HTTP 429 upstream. Folding them together told users to "retry later" in five
 * minutes for an allowance that was gone for three days, so the distinction is recorded where the
 * refusal is read and every client surface words its answer from it. Nothing here decides routing.
 */
import { formatClientRetryAfter, MAX_CLIENT_RETRY_AFTER_SECONDS } from "./client-retry-after";
import { errorDestinationText, providerErrorDestinationLabel } from "./error-destination";
import { wordedQuotaResetAt } from "./quota-reset-text";

/** `refused` is a 4xx other than a throttle: a credential, plan or request the provider rejects, which no wait repairs. */
export type ModelHoldKind = "usage_limit" | "rate_limit" | "failing" | "refused" | "reserve_unavailable";

export interface ModelHold {
  readonly provider: string;
  readonly model: string;
  readonly kind: ModelHoldKind;
  /** When the hold ends, in epoch milliseconds; null when nobody said. */
  readonly until: number | null;
  /** Set when this proxy rechecks sooner than `until`, so an early retry can still be served. */
  readonly recheckAt?: number;
}

/** A spent allowance read from one upstream failure. */
export interface UsageLimitEvidence {
  readonly resetsAt: number | null;
  /** The refusal, or this proxy, looks again this soon, so a retry then can still be served. */
  readonly recheckAt?: number;
}

const USAGE_LIMIT_CODES: ReadonlySet<string> = new Set(["usage_limit_exceeded", "usage_limit_reached", "1308"]);
// Token-plan windows (Alibaba's DeepSeek/Qwen plans) report "Your token-plan 1-week quota has been
// exhausted" (#5494). The match is anchored to that phrasing: a looser "quota ... exhausted" would
// also catch per-minute limits.
const USAGE_LIMIT_TEXT = /usage limit (?:has been )?reached|token-plan\s+\S+\s+quota has been exhausted|(?:account|weekly|monthly|daily)\s*(?:usage\s+)?quota (?:(?:has been |is )?exhausted|exceeded)/i;
const MAX_TEXT_SCAN = 4096;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}(?:\[1m\])?$/i;
/** A usage limit this close to its reset is worth an automatic retry; past it, every retry repeats the refusal. */
export const USAGE_LIMIT_RETRY_HORIZON_MS = 300_000;
/** No request-rate window asks for a wait this long, so a 429 that does is a spent allowance. */
export const RATE_LIMIT_MAX_WAIT_MS = 3_600_000;
/** Latest instant a four-digit-year date can name. */
const MAX_RESET_MS = 253_402_300_799_999;

/** A structured code or type that by itself means a usage window is spent. */
export function isUsageLimitCode(value: unknown): boolean {
  return typeof value === "string" && USAGE_LIMIT_CODES.has(value.trim().toLowerCase().replaceAll("-", "_"));
}

/** Upstream prose that says a usage window is spent. Callers gate it on status: a 400 can echo a prompt. */
export function isUsageLimitText(message: string): boolean {
  return USAGE_LIMIT_TEXT.test(message.slice(0, MAX_TEXT_SCAN));
}

const asInstant = (value: number): number | undefined => Number.isFinite(value) && value > 0 && value <= MAX_RESET_MS ? value : undefined;

/** The reset the refusal states, past or future. */
function statedReset(record: Record<string, unknown>, now: number): number | undefined {
  if (typeof record.resets_at === "number") return asInstant(record.resets_at * 1000);
  return typeof record.resets_in_seconds === "number" ? asInstant(now + record.resets_in_seconds * 1000) : undefined;
}

/** "259200s", "71h59m59.5s" */
function durationMs(value: string): number | undefined {
  const parts = /^\s*(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?\s*$/i.exec(value);
  if (!parts || (!parts[1] && !parts[2] && !parts[3])) return undefined;
  return ((Number(parts[1] ?? 0) * 60 + Number(parts[2] ?? 0)) * 60 + Number(parts[3] ?? 0)) * 1000;
}

/**
 * A reset stated outside the common fields: Google's `ErrorInfo.metadata` and Meta Muse's sentence. Google
 * uses the same words for waits of seconds, so the caller accepts it only past a rate window's length.
 */
function detailedReset(record: Record<string, unknown>, now: number): number | undefined {
  for (const detail of Array.isArray(record.details) ? record.details.slice(0, 16) : []) {
    const metadata = isRecord(detail) && isRecord(detail.metadata) ? detail.metadata : undefined;
    if (typeof metadata?.quotaResetTimeStamp === "string") return asInstant(Date.parse(metadata.quotaResetTimeStamp));
    const delay = typeof metadata?.quotaResetDelay === "string" ? durationMs(metadata.quotaResetDelay) : undefined;
    if (delay !== undefined) return asInstant(now + delay);
  }
  const muse = typeof record.message === "string"
    ? /\busage window resets at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i.exec(record.message.slice(0, MAX_TEXT_SCAN)) : null;
  return muse ? asInstant(Date.parse(muse[1]!)) : undefined;
}

/** `Retry-After` in milliseconds without the client header's eight-day clamp, which would shorten a stated return date. */
function statedWaitMs(retryAfter: string | null | undefined, now: number): number {
  const seconds = Number(formatClientRetryAfter(retryAfter, now) ?? 0);
  if (seconds < MAX_CLIENT_RETRY_AFTER_SECONDS) return seconds * 1000;
  const text = retryAfter!.trim();
  const ms = /^\d+(?:\.\d+)?$/.test(text)
    ? Math.ceil(Number(text)) * 1000
    : Date.parse(text.endsWith("GMT") ? text : `${text} GMT`) - now;
  return Number.isNaN(ms) ? seconds * 1000 : Math.min(ms, MAX_RESET_MS - now);
}

/**
 * The usage limit one upstream error record states, or undefined when it states none. A `Retry-After`
 * longer than the recheck cadence dates a limit whose body names no reset.
 */
export function usageLimitEvidence(
  status: number, record: Record<string, unknown>, retryAfter?: string | null, now = Date.now(),
): UsageLimitEvidence | undefined {
  // An administrator's spending cap is raised by hand; it is neither a rate limit nor an allowance with a return date.
  if (typeof record.code === "string" && record.code.endsWith("_spend_limit_exceeded")) return undefined;
  const waitMs = statedWaitMs(retryAfter, now);
  const structured = isUsageLimitCode(record.code) || isUsageLimitCode(record.type);
  // The ChatGPT backend also reports a spent window as a 502 whose prose alone names it.
  const worded = (status === 402 || status === 429 || status >= 500)
    && typeof record.message === "string" && isUsageLimitText(record.message);
  // A dated window some providers state only in prose; it is spent however soon it returns.
  const proseReset = status === 429 && typeof record.message === "string"
    ? wordedQuotaResetAt(record.message.slice(0, MAX_TEXT_SCAN), now) : undefined;
  if (structured || worded) {
    const reset = statedReset(record, now) ?? proseReset ?? (waitMs > USAGE_LIMIT_RETRY_HORIZON_MS ? now + waitMs : undefined);
    if (reset !== undefined) return reset > now ? { resetsAt: reset } : { resetsAt: null, recheckAt: now + 1000 };
    // A clock without a zone is no date to repeat, but it can be minutes away, so the client may look again.
    const unzoned = typeof record.message === "string" && /\breset(?:s)? at \d{4}-\d{2}-\d{2}/i.test(record.message.slice(0, MAX_TEXT_SCAN));
    const recheckMs = waitMs || (unzoned ? 60_000 : 0);
    return recheckMs > 0 ? { resetsAt: null, recheckAt: now + recheckMs } : { resetsAt: null };
  }
  if (status !== 429) return undefined;
  if (proseReset !== undefined) return { resetsAt: proseReset };
  const reset = detailedReset(record, now) ?? now + waitMs;
  return reset - now > RATE_LIMIT_MAX_WAIT_MS ? { resetsAt: reset } : undefined;
}

/** {@link usageLimitEvidence} for a complete upstream error body: `{error}`, `{response: {error}}`, or a bare record. */
export function usageLimitEvidenceFromBody(status: number, text: string, retryAfter?: string | null, now = Date.now()): UsageLimitEvidence | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return usageLimitEvidence(status, { message: text }, retryAfter, now); }
  if (!isRecord(parsed)) return undefined;
  const nested = isRecord(parsed.response) ? parsed.response.error : undefined;
  const record = [parsed.error, nested, parsed].find(isRecord)!;
  return usageLimitEvidence(status, record, retryAfter, now);
}

/**
 * What one pooled credential's hold says about its allowance; undefined when it can serve now or shortly.
 * A hold of more than an hour is a stated reset even without the refusal that set it.
 */
export function heldAllowance(heldUntil: number | null, spent: UsageLimitEvidence | undefined, now: number): UsageLimitEvidence | undefined {
  if (heldUntil === null || heldUntil <= now) return undefined;
  const long = heldUntil - now > RATE_LIMIT_MAX_WAIT_MS;
  if (!spent) return long ? { resetsAt: heldUntil } : undefined;
  return spent.resetsAt === null && long ? { ...spent, resetsAt: heldUntil } : spent;
}

/** A pool's usage limit after one refusal: none while any credential can serve, else the earliest return. */
export function pooledUsageLimit(
  refused: UsageLimitEvidence, credentials: readonly (UsageLimitEvidence | undefined)[], now: number,
): UsageLimitEvidence | undefined {
  if (credentials.includes(undefined)) return undefined;
  const all = [refused, ...credentials as readonly UsageLimitEvidence[]];
  const resets = all.flatMap(one => one.resetsAt !== null && one.resetsAt > now ? [one.resetsAt] : []);
  const rechecks = all.flatMap(one => one.recheckAt === undefined ? [] : [one.recheckAt]);
  return {
    resetsAt: resets.length > 0 ? Math.min(...resets) : null,
    ...(rechecks.length > 0 ? { recheckAt: Math.min(...rechecks) } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const holdsByResponse = new WeakMap<Response, readonly ModelHold[]>();
/**
 * Record on a refusal why each model that could have served it cannot. Process-local; never serialized.
 * An empty list is a verdict too: one account is spent, but the provider can still serve the model.
 */
export function attachModelHolds(response: Response, holds: readonly ModelHold[] | undefined): Response {
  if (holds) holdsByResponse.set(response, holds);
  return response;
}
export function modelHoldsOf(response: Response): readonly ModelHold[] | undefined { return holdsByResponse.get(response); }
export function carryModelHolds(source: object, target: object): void {
  if (!(source instanceof Response) || !(target instanceof Response) || holdsByResponse.has(target)) return;
  const holds = holdsByResponse.get(source);
  if (holds) holdsByResponse.set(target, holds);
}

/** A usage limit whose producer does not know which route it answered for; {@link nameModelHolds} fills it in. */
export function unnamedUsageHold(until: number | null, recheckAt?: number): ModelHold {
  return { provider: "", model: "", kind: "usage_limit", until, ...(recheckAt !== undefined ? { recheckAt } : {}) };
}
export function nameModelHolds(holds: readonly ModelHold[], provider: string, model: string): readonly ModelHold[] {
  return holds.map(hold => ({ ...hold, provider: hold.provider || provider, model: hold.model || model }));
}

/** True when a spent allowance is the only thing in the way, so waiting seconds or minutes cannot help. */
export function isUsageLimited(holds: readonly ModelHold[] | undefined): holds is readonly [ModelHold, ...ModelHold[]] {
  return holds !== undefined && holds.length > 0 && holds.every(hold => hold.kind === "usage_limit");
}

/** True when an automatic retry can only repeat this usage limit. */
export function isFinalUsageLimit(holds: readonly ModelHold[], now = Date.now()): boolean {
  if (!isUsageLimited(holds)) return false;
  const next = nextAvailableAt(holds);
  return (next === null || next - now > USAGE_LIMIT_RETRY_HORIZON_MS)
    && !holds.some(hold => hold.recheckAt !== undefined && hold.recheckAt - now <= USAGE_LIMIT_RETRY_HORIZON_MS);
}

/** The first date any of these models returns, or null when no hold named one. */
export function nextAvailableAt(holds: readonly ModelHold[]): number | null {
  const known = holds.flatMap(hold => hold.until === null ? [] : [hold.until]);
  return known.length > 0 ? Math.min(...known) : null;
}

function relativeWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** "2026-12-26 21:58 UTC (in 3d 0h)". Rounded up to the minute, so it never names a time before the reset. */
export function formatReturnDate(at: number, now = Date.now()): string {
  const minute = new Date(Math.ceil(at / 60_000) * 60_000).toISOString();
  return `${minute.slice(0, 10)} ${minute.slice(11, 16)} UTC (in ${relativeWait(at - now)})`;
}

const providerText = (hold: ModelHold) => errorDestinationText(providerErrorDestinationLabel(hold.provider));
const modelText = (model: string) => MODEL_ID.test(model) ? model : "the requested model";

/**
 * One hold inside a refusal that names several. It says "out of usage", not "usage limit reached": the
 * refusal as a whole can recover sooner, and readers of the text take that phrase as final.
 */
export function modelHoldText(hold: ModelHold, now = Date.now()): string {
  const wait = hold.until !== null && hold.until > now ? ` for ${relativeWait(hold.until - now)}` : "";
  switch (hold.kind) {
    case "usage_limit": return `out of usage${hold.until !== null ? ` until ${formatReturnDate(hold.until, now)}` : ", no return date given"}`;
    case "rate_limit": return `rate limited (too many requests)${wait}`;
    case "failing": return `paused after recent errors${wait}`;
    case "refused": return "refusing the configured credentials, plan or request";
    case "reserve_unavailable": return "without Reserve capacity right now";
  }
}

/** The client sentence for a refusal: which model, which provider, and when each one returns. */
export function modelHoldMessage(holds: readonly ModelHold[], now = Date.now()): string {
  const models = [...new Set(holds.map(hold => modelText(hold.model)))];
  const subject = models.length === 1 ? models[0]! : "the requested model";
  const label = (hold: ModelHold) => models.length === 1 ? providerText(hold) : `${providerText(hold)}/${modelText(hold.model)}`;
  const ordered = [...holds].sort((a, b) => (a.until ?? Infinity) - (b.until ?? Infinity));
  if (!isUsageLimited(ordered)) {
    return `No available targets for combo: ${ordered.map(hold => `${label(hold)} is ${modelHoldText(hold, now)}`).join("; ")}.`;
  }
  const recheck = ordered.some(hold => hold.recheckAt !== undefined) ? " The account is rechecked sooner, so a retry may work before then." : "";
  if (ordered.length === 1) {
    const { until } = ordered[0]!;
    return `Usage limit reached for ${subject} on ${providerText(ordered[0]!)}. `
      + (until !== null ? `Next available ${formatReturnDate(until, now)}.` : "The provider did not give a return date.") + recheck;
  }
  return `Usage limit reached for ${subject} on every available provider. Next available: `
    + `${ordered.map(hold => `${label(hold)} ${hold.until !== null ? formatReturnDate(hold.until, now) : "gave no return date"}`).join("; ")}.${recheck}`;
}
