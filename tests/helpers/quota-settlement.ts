import { existsSync, mkdirSync } from "node:fs";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { clearAccountQuota, flushQuotaPersistence, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "./isolated-codex-home";
import { guardExternalFetch } from "./codex-usage-fetch-guard";
import { assertQuotaFixtureDrained, markQuotaFixtureUndrained, quotaFixtureUndrainedReason } from "./quota-fixture-drain";
import { removeTreeWithRetry } from "./remove-tree";

export interface QuotaSettlement {
  /** True only when nothing can still write quota state into the fixture's home. */
  readonly settled: boolean;
  readonly failure?: Error;
}

export const QUOTA_SETTLEMENT_DEADLINE_MS = 10_000;
/**
 * Explicit budget for an `afterEach` that settles: Bun's default hook budget (5 s) is shorter than
 * the settlement deadline, and a hook that times out lets the next case start while the body runs on.
 */
export const QUOTA_TEARDOWN_HOOK_MS = 2 * QUOTA_SETTLEMENT_DEADLINE_MS;

/**
 * Join the quota producers (startup and lazy primes) and then the persistence they scheduled,
 * under one deadline. The wait gives up at `deadlineMs`: a stalled write fails the case with a named
 * reason instead of hanging its teardown. Giving up also abandons the remaining steps: the work that
 * lost the race checks that before each mutation, so it can never clear quota in whichever home the
 * next case installs.
 */
export async function settleQuotaProducers(deadlineMs = QUOTA_SETTLEMENT_DEADLINE_MS): Promise<QuotaSettlement> {
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abandonedResult = (): QuotaSettlement => ({
    settled: false,
    failure: new Error(`quota persistence did not settle within ${deadlineMs}ms`),
  });
  const deadline = new Promise<QuotaSettlement>(resolve => {
    timer = setTimeout(() => { abandoned = true; resolve(abandonedResult()); }, deadlineMs);
  });
  const work = (async (): Promise<QuotaSettlement> => {
    // Half the budget, so a stuck producer is named instead of reported as a bare deadline.
    const background = await settleBackgroundWork({ timeoutMs: Math.floor(deadlineMs / 2) });
    if (!background.settled) {
      return { settled: false, failure: new Error(`background work still running: ${background.pending.join(", ")}`) };
    }
    if (abandoned) return abandonedResult();
    await flushQuotaPersistence();
    if (abandoned) return abandonedResult();
    await settleQuotaPersistenceForTests();
    // The only mutation after an await: never past the deadline.
    if (abandoned) return abandonedResult();
    clearAccountQuota();
    await settleQuotaPersistenceForTests();
    return abandoned ? abandonedResult() : { settled: true };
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
 * `finally` (whatever the settlement does) without deleting anything, remove the home directories
 * only after a successful settlement, then fail the case with the settlement's reason. A fixture
 * that did not settle keeps its directories and marks the process undrained, so the next case
 * refuses to install fresh globals under a writer that may still run.
 */
export async function teardownQuotaFixture(options: {
  readonly removeDirs: readonly string[];
  /** Its environment is restored in `finally`; the directory is removed only after a successful settlement. */
  readonly codexHome?: IsolatedCodexHome | null;
  /**
   * The real fetch to leave installed. The teardown owns the restoration so every guarded fixture takes the
   * same path: the real fetch after a clean settlement, the guarded one while a producer may still run.
   */
  readonly realFetch?: typeof fetch;
  readonly restore: () => void;
  /** Replaces the default producer settlement when the fixture settles more than quota. */
  readonly settle?: () => Promise<QuotaSettlement>;
}): Promise<void> {
  let settlement: QuotaSettlement | undefined;
  try {
    settlement = await (options.settle ?? settleQuotaProducers)();
    // Marked before the globals are restored, so `restore` can see that a writer may still be running.
    if (!settlement.settled) markQuotaFixtureUndrained(settlement.failure?.message ?? "settlement did not complete");
  } catch (error) {
    markQuotaFixtureUndrained(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    if (options.realFetch) globalThis.fetch = fixtureFetchAfterTeardown(options.realFetch);
    try {
      options.restore();
    } finally {
      options.codexHome?.restoreEnvironment();
    }
  }
  if (settlement.settled) {
    for (const dir of options.removeDirs) if (existsSync(dir)) removeTreeWithRetry(dir);
    options.codexHome?.removeAfterDrain();
  }
  if (settlement.failure) throw settlement.failure;
}

/**
 * The fetch a fixture leaves installed once its case is over: the real one after a clean settlement, and
 * the guarded one (usage answered locally, every external host refused) while a quota producer may still
 * be running, so a late probe can never reach the network for the rest of the file.
 */
export function fixtureFetchAfterTeardown(realFetch: typeof fetch): typeof fetch {
  return quotaFixtureUndrainedReason() === undefined ? realFetch : guardExternalFetch(realFetch);
}

/**
 * A pool fixture's `beforeEach` head. The undrained check comes first, before any directory is
 * removed or any global replaced: a previous case whose quota writer is still running keeps its
 * home and its environment until someone looks at the failure.
 */
export function installFixtureHome(dir: string, codexHomePrefix: string): IsolatedCodexHome {
  assertQuotaFixtureDrained();
  if (existsSync(dir)) removeTreeWithRetry(dir);
  mkdirSync(dir, { recursive: true });
  process.env.OPENCODEX_HOME = dir;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  return installIsolatedCodexHome(codexHomePrefix);
}
