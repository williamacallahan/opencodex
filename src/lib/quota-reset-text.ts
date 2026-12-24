/**
 * Reset dates some upstreams state only in a 429's body. Key cooldowns and the usage-limit answer both
 * read them here, so a wording that parks a key for days is never reported as a rate limit.
 * Instants are uncapped: a cooldown applies its own ceiling, and a client is told the stated date.
 */

/**
 * How much of a 429 body is read and scanned for the reset instant.
 *
 * Bounds the READ, not just the parse: this runs on the rotation path, once per
 * rotated key under a rate-limit storm, and the body is upstream-controlled.
 * OpenRouter's rate_limit_error JSON is a few hundred bytes.
 */
export const QUOTA_RESET_SCAN_BYTES = 4_096;

const CLINEPASS_LIMIT_RESET_RE = /reached your (?:5-hour|weekly|monthly) clinepass limit\b[\s\S]{0,120}?limit resets in\s+((?:\d{1,4}\s*[dhms]\s*)+)/i;
const DURATION_PART_RE = /(\d{1,4})\s*([dhms])/gi;
const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};
const EXHAUSTED_WINDOW_RE = /\b(?:Weekly|Monthly) Limit Exhausted\b/i;

function clinepassResetAt(text: string, now: number): number | undefined {
  const match = CLINEPASS_LIMIT_RESET_RE.exec(text);
  if (!match?.[1]) return undefined;
  let totalMs = 0;
  for (const part of match[1].matchAll(DURATION_PART_RE)) {
    const amount = Number(part[1]);
    const unit = part[2]?.toLowerCase() ?? "";
    const unitMs = DURATION_UNIT_MS[unit];
    if (!Number.isFinite(amount) || !unitMs) continue;
    totalMs += amount * unitMs;
  }
  if (!(totalMs > 0) || !Number.isFinite(totalMs)) return undefined;
  return now + totalMs;
}

/**
 * Whether `YYYY-MM-DD…` names a day that exists.
 *
 * `Date.parse` does NOT reject an out-of-range day: measured on Bun,
 * `2026-02-30T00:00:00Z` yields March 2 and `2026-04-31T00:00:00Z` yields
 * May 1, so a malformed upstream body would park a key past the instant it
 * actually named. Only the month is rejected outright (`2026-13-01` is NaN).
 *
 * Checked on the date text alone rather than by round-tripping the parsed
 * instant, because a value carrying an explicit offset (`…T23:00+05:30`)
 * legitimately lands on a different UTC day than the one written.
 */
function isRealCalendarDate(value: string): boolean {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= lengths[month - 1]!;
}

/** The future instant in `will reset at 2026-09-09 03:30:06` / `... at 2026-09-09T03:30:06Z` / `resets at <date>`. */
function resetDate(message: string, now: number): number | undefined {
  const match = /reset[s]?\s+at\s+([0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?)?)/i.exec(message);
  if (!match) return undefined;
  // Pin a bare `YYYY-MM-DD hh:mm:ss` to UTC explicitly.
  //
  // ECMA-262 says a date-TIME form with no offset is LOCAL time, and Node follows
  // that: `Date.parse("2026-09-09 03:30:06")` differs from the UTC reading by the
  // host offset (7h on a PDT box, measured). Bun currently returns the UTC value
  // for the same string, so on this runtime the normalisation is a no-op today —
  // which is exactly why it is written out rather than relied upon. If Bun ever
  // conforms, an un-normalised parse would silently shift every park-until by the
  // operator's offset, and the early direction resumes the 429 loop.
  //
  // A consequence worth knowing: no Bun test can observe this branch being
  // removed. The explicit-zone case is the part the suite can pin.
  const raw = match[1]!.includes("T") || /(?:Z|[+-][0-9]{2}:?[0-9]{2})$/.test(match[1]!)
    ? match[1]!
    : `${match[1]!.replace(" ", "T")}Z`;
  if (!isRealCalendarDate(match[1]!)) return undefined;
  const at = Date.parse(raw);
  return Number.isFinite(at) && at > now ? at : undefined;
}

/**
 * The reset one of these wordings states anywhere in a message. Unanchored: a combo sees the refusal
 * wrapped as `Provider error 429: {...}`. Callers gate it on a 429.
 */
export function wordedQuotaResetAt(message: string, now: number): number | undefined {
  const clinepass = clinepassResetAt(message, now);
  if (clinepass !== undefined) return clinepass;
  const window = EXHAUSTED_WINDOW_RE.exec(message);
  return window ? resetDate(message.slice(window.index), now) : undefined;
}

/**
 * Reset instant an upstream declared in a 429 *body*, in epoch ms.
 *
 * Only the body carries this: OpenRouter sends no `Retry-After` for a quota
 * exhaustion, so the header path sees nothing and falls back to a default
 * cooldown. Returns undefined for anything it cannot read as a date, so an
 * unparsable body keeps that behaviour exactly.
 */
export function quotaResetFromBody(body: string | null | undefined, now: number): number | undefined {
  const text = body?.slice(0, QUOTA_RESET_SCAN_BYTES);
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return clinepassResetAt(text, now);
  }
  if (!parsed || typeof parsed !== "object") return clinepassResetAt(text, now);
  const error = (parsed as { error?: unknown }).error;
  if (!error || typeof error !== "object") return clinepassResetAt(text, now);
  const code = (error as { code?: unknown }).code;
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") {
    const clineReset = clinepassResetAt(message, now);
    if (clineReset !== undefined) return clineReset;
  }
  if ((code !== "rate_limit_error" && code !== 429) || typeof message !== "string") return undefined;
  if (!/^(?:Weekly|Monthly) Limit Exhausted\b/i.test(message.trim())) return undefined;
  return resetDate(message, now);
}
