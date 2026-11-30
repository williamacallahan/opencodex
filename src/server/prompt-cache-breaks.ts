import type { CacheBreakCause } from "./prompt-cache-continuity";

// The Grafana rule opencodex-prompt-cache-break uses the same threshold.
export const PROMPT_CACHE_BREAK_MIN_LOST_TOKENS = 100_000;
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

export function recordPromptCacheBreak(entry: PromptCacheBreak): void {
  entries[next] = entry;
  next = (next + 1) % CAPACITY;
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
}
