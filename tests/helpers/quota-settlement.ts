import { existsSync } from "node:fs";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { clearAccountQuota, flushQuotaPersistence, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { removeTreeWithRetry } from "./remove-tree";

export interface QuotaSettlement {
  /** True only when nothing can still write quota state into the fixture's home. */
  readonly settled: boolean;
  readonly failure?: Error;
}

export const QUOTA_SETTLEMENT_DEADLINE_MS = 15_000;

/**
 * Join the quota producers (startup and lazy primes) and then the persistence they scheduled,
 * under one deadline. The persistence chain is awaited only after the bounded shutdown flush, and
 * the whole wait gives up at `deadlineMs`: a stalled write must fail the case with a named reason,
 * not hang its teardown. A caller restores its globals either way and removes its home only when
 * `settled` is true, because a writer that is still running would otherwise land in the next case's home.
 */
export async function settleQuotaProducers(deadlineMs = QUOTA_SETTLEMENT_DEADLINE_MS): Promise<QuotaSettlement> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<QuotaSettlement>(resolve => {
    timer = setTimeout(() => resolve({
      settled: false,
      failure: new Error(`quota persistence did not settle within ${deadlineMs}ms`),
    }), deadlineMs);
  });
  const work = (async (): Promise<QuotaSettlement> => {
    // Half the budget, so a stuck producer is named instead of reported as a bare deadline.
    const background = await settleBackgroundWork({ timeoutMs: Math.floor(deadlineMs / 2) });
    if (!background.settled) {
      return { settled: false, failure: new Error(`background work still running: ${background.pending.join(", ")}`) };
    }
    await flushQuotaPersistence();
    await settleQuotaPersistenceForTests();
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    return { settled: true };
  })().catch((error: unknown): QuotaSettlement => ({
    settled: false,
    failure: error instanceof Error ? error : new Error(String(error)),
  }));
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A fixture's `afterEach` tail: settle the quota producers, restore the caller's globals in
 * `finally` (whatever the settlement does), remove the home directories only when `settled`, then
 * fail the case with the settlement's reason. A stalled writer keeps its directory, so it cannot
 * land in the next case's home.
 */
export async function teardownQuotaFixture(options: {
  readonly removeDirs: readonly string[];
  readonly restore: () => void;
  /** Replaces the default producer settlement when the fixture settles more than quota. */
  readonly settle?: () => Promise<QuotaSettlement>;
}): Promise<void> {
  let settlement: QuotaSettlement | undefined;
  try {
    settlement = await (options.settle ?? settleQuotaProducers)();
  } finally {
    options.restore();
    if (settlement?.settled) for (const dir of options.removeDirs) if (existsSync(dir)) removeTreeWithRetry(dir);
  }
  if (settlement?.failure) throw settlement.failure;
}
