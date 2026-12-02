import type { CacheBreakCause } from "./prompt-cache-continuity";

// The Grafana rule opencodex-prompt-cache-break uses the same threshold.
export const PROMPT_CACHE_BREAK_MIN_LOST_TOKENS = 100_000;
// Consecutive breaks in one conversation before the dashboard notice lists it; the rule pages at the same streak.
export const PROMPT_CACHE_BREAK_MIN_STREAK = 3;
const WINDOW_MS = 15 * 60_000;
const CAPACITY = 200;

export interface PromptCacheBreak {
  at: number;
  provider: string;
  providerId: string;
  model: string;
  conversation: string;
  expectedTokens: number;
  lostTokens: number;
  cause?: CacheBreakCause;
}

const entries: PromptCacheBreak[] = [];
let next = 0;
const MAX_BREAK_STREAKS = 16_384;
const breakStreaks = new Map<string, number>();

export function recordPromptCacheBreak(entry: PromptCacheBreak): void {
  entries[next] = entry;
  next = (next + 1) % CAPACITY;
}

/**
 * Track consecutive prompt-cache breaks (`>= 100k` lost cached tokens) per conversation thread.
 * Unknown verdicts preserve the prior streak count across transient gaps; any non-break known
 * verdict resets the streak to 0.
 */
export function observePromptCacheBreakStreak(
  key: string,
  outcome: "break" | "reset" | "unknown",
): number | undefined {
  const previous = breakStreaks.get(key);
  if (outcome === "unknown") return previous;
  breakStreaks.delete(key);
  if (outcome === "reset") return 0;
  const nextStreak = (previous ?? 0) + 1;
  breakStreaks.set(key, nextStreak);
  if (breakStreaks.size > MAX_BREAK_STREAKS) {
    const oldest = breakStreaks.keys().next();
    if (!oldest.done) breakStreaks.delete(oldest.value);
  }
  return nextStreak;
}

export function promptCacheBreakSnapshot(now: number) {
  const recent = [...entries.slice(next), ...entries.slice(0, next)].reverse()
    .filter(entry => entry.at >= now - WINDOW_MS).sort((a, b) => b.at - a.at);
  const grouped = new Map<string, { provider: string; turns: number; lostTokens: number; causes: Partial<Record<CacheBreakCause | "ledger", number>> }>();
  for (const entry of recent) {
    const group = grouped.get(entry.provider) ?? { provider: entry.provider, turns: 0, lostTokens: 0, causes: {} };
    group.turns++;
    group.lostTokens += entry.lostTokens;
    const cause = entry.cause ?? "ledger";
    group.causes[cause] = (group.causes[cause] ?? 0) + 1;
    grouped.set(entry.provider, group);
  }
  return { windowMs: WINDOW_MS, minLostTokens: PROMPT_CACHE_BREAK_MIN_LOST_TOKENS,
    providers: [...grouped.values()].sort((a, b) => b.lostTokens - a.lostTokens), breaks: recent.slice(0, 50) };
}

export function resetPromptCacheBreaks(): void {
  entries.length = 0;
  next = 0;
  breakStreaks.clear();
}
