import { createHash } from "node:crypto";

/**
 * Keeps an account on HTTP for a while after its ChatGPT WebSockets keep dying mid-turn.
 *
 * ChatGPT sometimes drops one account's sockets for minutes at a time while other accounts, and
 * the same account over HTTP, keep working. Such a drop after output started cannot be replayed,
 * so the only way to spare the next turn is not to dial a socket for it.
 */
export const CODEX_WS_COOLDOWN_DEATHS = 2;
export const CODEX_WS_COOLDOWN_WINDOW_MS = 60_000;
export const CODEX_WS_COOLDOWN_MS = 10 * 60_000;
const MAX_TRACKED_ACCOUNTS = 256;

interface AccountDeaths { recent: number[]; httpUntil: number }

export class CodexWsCooldown {
  private readonly accounts = new Map<string, AccountDeaths>();
  constructor(private readonly now: () => number = Date.now) {}

  /** The outgoing credential, digested so no token is retained. Null when the request names none. */
  key(headers: Record<string, string>): string | null {
    const { authorization, "chatgpt-account-id": account } = headers;
    if (!authorization && !account) return null;
    return createHash("sha256").update(JSON.stringify([account ?? null, authorization ?? null])).digest("hex");
  }

  active(key: string | null): boolean {
    return key !== null && (this.accounts.get(key)?.httpUntil ?? 0) > this.now();
  }

  /** Records a socket that died under a sent turn. True when this death starts a cooldown. */
  recordDeath(key: string | null): boolean {
    if (key === null) return false;
    const now = this.now();
    const entry = this.accounts.get(key) ?? { recent: [], httpUntil: 0 };
    const wasActive = entry.httpUntil > now;
    entry.recent = [...entry.recent.filter(at => at > now - CODEX_WS_COOLDOWN_WINDOW_MS), now]
      .slice(-CODEX_WS_COOLDOWN_DEATHS);
    // A turn that was already running when the cooldown began can still die late: the burst is not over.
    if (wasActive || entry.recent.length >= CODEX_WS_COOLDOWN_DEATHS) entry.httpUntil = now + CODEX_WS_COOLDOWN_MS;
    // Reinsert so the oldest key in the map is always the account that died longest ago.
    this.accounts.delete(key);
    this.accounts.set(key, entry);
    if (this.accounts.size > MAX_TRACKED_ACCOUNTS) this.accounts.delete(this.accounts.keys().next().value!);
    return !wasActive && entry.httpUntil > now;
  }

  clear(): void { this.accounts.clear(); }
}

export const codexWsCooldown = new CodexWsCooldown();
