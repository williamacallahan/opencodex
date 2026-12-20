import type { OcxSpendConfig } from "../../types/config";
import {
  acquireSpendLedgerOwner,
  type SpendLedgerOwnerLease,
} from "../../lib/spend-ledger-owner";
import {
  configureSharedSpendLedger,
  flushSharedSpendJournal,
  setSharedSpendJournalAsyncWorkerEnabled,
  spendPolicyFromConfig,
  waitForSharedSpendReporterDrain,
} from "../../lib/spend-reservation-ledger";
import { warnIfSyncedStateDirectory } from "../../lib/synced-state-location";
import { boundedSettle } from "../../lib/optional-shutdown-hooks";
import { flushUsageLedgerAppends } from "../../usage/log";
import { startUsageLedgerRetention, stopUsageLedgerRetention } from "../usage-ledger-retention";
import { createUsageFilterIndexIfMissing } from "../../usage/filter-index";

let activeAsyncWorkerServers = 0;

function retainAsyncWorkerMode(): () => void {
  let released = false;
  activeAsyncWorkerServers += 1;
  setSharedSpendJournalAsyncWorkerEnabled(true);
  return () => {
    if (released) return;
    released = true;
    activeAsyncWorkerServers = Math.max(0, activeAsyncWorkerServers - 1);
    if (activeAsyncWorkerServers === 0) setSharedSpendJournalAsyncWorkerEnabled(false);
  };
}

const failedStartRollbacks = new WeakMap<object, Promise<void>>();

export function recordFailedStartRollback(error: unknown, rollback: Promise<void>): void {
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    failedStartRollbacks.set(error, rollback);
  }
}

/** Keep an outer ownership lease until a synchronous start failure has closed every listener. */
export function waitForFailedStartRollback(error: unknown): Promise<void> {
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    return failedStartRollbacks.get(error) ?? Promise.resolve();
  }
  return Promise.resolve();
}

export interface SpendLedgerServerLifecycle {
  configure(spend: OcxSpendConfig | undefined, poolAliases?: unknown, providerIds?: readonly string[]): void;
  track<T extends { stop(closeActiveConnections?: boolean): void | Promise<void> }>(server: T): T;
  release(): void;
  releaseAfterFailedStart(): Promise<void>;
  /** This server's hold on the usage ledger's retention owner; released once, by `stopRetention` or a failed start. */
  startRetention(home: string, maxBytes: number | undefined): void;
  /** Resolves false when the worker had not exited within `deadlineMs`. */
  stopRetention(deadlineMs: number): Promise<boolean>;
}

/** Acquire before config loading so every later startup failure has one rollback owner. */
export function acquireSpendLedgerServerLifecycle(configDir: string): SpendLedgerServerLifecycle {
  const owner: SpendLedgerOwnerLease = acquireSpendLedgerOwner(configDir);
  // Advisory: a synced state directory makes the journal's hard-link guard refuse intermittently
  // (#6314), including Google Drive syncing the native Desktop or Documents folder. Said once
  // at startup instead of being discovered from a 502. The nlink guard itself is unchanged.
  warnIfSyncedStateDirectory(configDir);
  // Each entry returns whatever the listener's own stop returned. Typed as void-or-promise
  // because the rollback below has to WAIT on it: declaring it `() => void` let the call site
  // compile while statically erasing the promise it needs to await.
  const releaseAsyncWorkerMode = retainAsyncWorkerMode();
  const failedStartStops: Array<() => void | Promise<void>> = [];
  let released = false;
  let retentionStop: Promise<boolean> | undefined;
  let retentionHeld = false;
  const stopRetention = (deadlineMs: number): Promise<boolean> => {
    if (!retentionHeld) return retentionStop ?? Promise.resolve(true);
    retentionHeld = false;
    return retentionStop = stopUsageLedgerRetention(deadlineMs);
  };
  const release = (): void => {
    if (released) return;
    released = true;
    releaseAsyncWorkerMode();
    owner.release();
  };
  return {
    configure(spend, poolAliases, providerIds): void {
      configureSharedSpendLedger(spendPolicyFromConfig(spend, poolAliases, providerIds));
    },
    track<T extends { stop(closeActiveConnections?: boolean): void | Promise<void> }>(server: T): T {
      // Capture the raw stop before startServer replaces the public method with full teardown.
      const stop = server.stop.bind(server);
      const drainedStop = async (closeActiveConnections?: boolean): Promise<void> => {
        await stop(closeActiveConnections);
        await boundedSettle(waitForSharedSpendReporterDrain(), 5_000);
        await Promise.allSettled([flushSharedSpendJournal(5_000), flushUsageLedgerAppends(5_000)]);
      };
      Object.defineProperty(server, "stop", { configurable: true, value: drainedStop });
      failedStartStops.push(() => drainedStop(true));
      return server;
    },
    release,
    startRetention(home, maxBytes): void {
      startUsageLedgerRetention(home, maxBytes);
      retentionHeld = true;
      createUsageFilterIndexIfMissing(home);
    },
    stopRetention,
    releaseAfterFailedStart(): Promise<void> {
      // Every listener that came up is stopped, newest first, and the lease is held until those
      // stops have actually SETTLED. Bun's Server.stop(true) returns a promise that resolves
      // once connections are closed, so discarding it handed the state directory back while a
      // listener could still be serving, which is the one thing single-writer ownership exists
      // to prevent.
      //
      // Listener shutdown starts synchronously, while the returned promise lets a caller that
      // owns a broader mutation lease keep it until every close has settled. startServer itself
      // remains synchronous. Rollback failures are reported beside the startup error by the
      // outer ownership transaction, without claiming the listener is gone.
      const settling: Promise<unknown>[] = [];
      // The retention worker holds its own lease reference, so a start that failed after startup began must see it exit first.
      if (retentionHeld) settling.push(stopRetention(5_000));
      settling.push(flushSharedSpendJournal(5_000), flushUsageLedgerAppends(5_000));
      const failures: unknown[] = [];
      for (const stop of failedStartStops.splice(0).reverse()) {
        try {
          const pending = stop();
          if (pending !== undefined) settling.push(Promise.resolve(pending));
        } catch (failure) { failures.push(failure); }
      }
      const finish = (): void => {
        try { release(); } catch { /* same: the startup error is the one that matters */ }
      };
      if (settling.length === 0) {
        if (failures.length > 0) return Promise.reject(new AggregateError(failures, "failed-start listener rollback was uncertain"));
        finish();
        return Promise.resolve();
      }
      return Promise.allSettled(settling).then(results => {
        for (const result of results) if (result.status === "rejected") failures.push(result.reason);
        if (failures.length > 0) throw new AggregateError(failures, "failed-start listener rollback was uncertain");
        finish();
      });
    },
  };
}
