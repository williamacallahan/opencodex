/**
 * Shared exponential restart backoff and sliding-window circuit breaker for persistent worker clients.
 * Prevents crash-looping workers (for example under corrupt storage, full disk, or EACCES) from
 * respawning in a tight CPU/FD loop while letting healthy workers recover automatically.
 */

export interface WorkerRestartBackoffOptions {
  baseMs?: number;
  maxMs?: number;
  maxConsecutiveFailures?: number;
  windowMs?: number;
}

export interface WorkerRestartBackoff {
  /** Record one unexpected worker crash/timeout failure and advance the backoff window. */
  recordFailure(now?: number): { delayMs: number; circuitOpen: boolean };
  /** Clear consecutive failure count and backoff state after a healthy reply. */
  recordSuccess(): void;
  /** Remaining milliseconds before the next respawn attempt should run. */
  remainingDelayMs(now?: number): number;
  /** Whether the sliding-window failure threshold has tripped the circuit breaker. */
  isCircuitOpen(now?: number): boolean;
  /** Reset all recorded failures and timers (for tests and explicit reinitialization). */
  reset(): void;
}

const DEFAULT_BASE_MS = 1_000;
const DEFAULT_MAX_MS = 30_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
const DEFAULT_WINDOW_MS = 60_000;

export function createWorkerRestartBackoff(options?: WorkerRestartBackoffOptions): WorkerRestartBackoff {
  const baseMs = Math.max(1, options?.baseMs ?? DEFAULT_BASE_MS);
  const maxMs = Math.max(baseMs, options?.maxMs ?? DEFAULT_MAX_MS);
  const maxConsecutiveFailures = Math.max(1, options?.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES);
  const windowMs = Math.max(1, options?.windowMs ?? DEFAULT_WINDOW_MS);

  let consecutiveFailures = 0;
  let failureTimestamps: number[] = [];
  let nextAllowedAt = 0;
  let circuitOpenUntil = 0;

  const prune = (now: number): void => {
    const cutoff = now - windowMs;
    let firstValid = 0;
    while (firstValid < failureTimestamps.length && failureTimestamps[firstValid]! <= cutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) failureTimestamps = failureTimestamps.slice(firstValid);
  };

  return {
    recordFailure(now = Date.now()): { delayMs: number; circuitOpen: boolean } {
      prune(now);
      failureTimestamps.push(now);
      consecutiveFailures += 1;
      const delayMs = Math.min(maxMs, baseMs * Math.pow(2, Math.min(consecutiveFailures - 1, 16)));
      nextAllowedAt = Math.max(nextAllowedAt, now + delayMs);
      const circuitOpen = failureTimestamps.length >= maxConsecutiveFailures;
      if (circuitOpen) circuitOpenUntil = Math.max(circuitOpenUntil, now + delayMs);
      return { delayMs, circuitOpen };
    },

    recordSuccess(): void {
      consecutiveFailures = 0;
      failureTimestamps = [];
      nextAllowedAt = 0;
      circuitOpenUntil = 0;
    },

    remainingDelayMs(now = Date.now()): number {
      return Math.max(0, nextAllowedAt - now);
    },

    isCircuitOpen(now = Date.now()): boolean {
      prune(now);
      return failureTimestamps.length >= maxConsecutiveFailures && now < circuitOpenUntil;
    },

    reset(): void {
      consecutiveFailures = 0;
      failureTimestamps = [];
      nextAllowedAt = 0;
      circuitOpenUntil = 0;
    },
  };
}
