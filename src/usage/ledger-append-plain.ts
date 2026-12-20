import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { registerOptionalAsyncFlushHook } from "../lib/optional-shutdown-hooks";
import { recordStorageWrite } from "../lib/runtime-telemetry-store";
import { flushFencedLedgerAppends } from "./ledger-append";
import { recordUsageLedgerAppendFailure } from "./ledger-append-accounting";
import { HELD_BYTE_LIMIT, HELD_ROW_LIMIT } from "./ledger-append-journal-file";
import { closeUsageAppendWorker, runUsageAppendWorkerRequest } from "./ledger-append-worker-client";

let plainAppendWorkerEnabled = false;
let plainOwnershipRecordedDir: string | null = null;
let plainInFlightRows = 0;
let plainInFlightBytes = 0;
const plainInFlightWaiters: Array<() => void> = [];

function notifyPlainDrained(): void {
  if (plainInFlightRows > 0) return;
  const waiters = plainInFlightWaiters.splice(0);
  for (const wake of waiters) wake();
}

/** Enable or disable the off-serving-thread worker for plain (unbound) `usage.jsonl` appends. */
export function setPlainUsageAppendWorkerEnabled(enabled: boolean): void {
  plainAppendWorkerEnabled = enabled;
  if (!enabled) plainOwnershipRecordedDir = null;
}

/** Flush queued plain usage-ledger worker appends and close the worker descriptor. */
export async function flushPlainUsageAppends(timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  if (plainInFlightRows > 0) {
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        const index = plainInFlightWaiters.indexOf(wake);
        if (index >= 0) plainInFlightWaiters.splice(index, 1);
        resolve();
      }, Math.max(0, timeoutMs));
      const wake = () => { clearTimeout(timer); resolve(); };
      plainInFlightWaiters.push(wake);
    });
  }
  const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
  if (remainingMs > 0) await closeUsageAppendWorker(remainingMs);
}

/** Flush whichever usage-ledger append path is active (fenced or plain). */
export async function flushUsageLedgerAppends(timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  await flushFencedLedgerAppends(timeoutMs);
  const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
  if (remainingMs > 0) await flushPlainUsageAppends(remainingMs);
}
registerOptionalAsyncFlushHook("usage-ledger-append", () => flushUsageLedgerAppends(5_000));

/** Enqueue one unbound `usage.jsonl` append on the background worker if enabled; returns false for sync fallback. */
export function tryEnqueuePlainUsageAppend(path: string, line: string, now: number, onLanded: () => void): boolean {
  if (!plainAppendWorkerEnabled) return false;
  const dir = getConfigDir();
  const bytes = Buffer.byteLength(line, "utf-8");
  if (plainInFlightRows >= HELD_ROW_LIMIT || plainInFlightBytes + bytes > HELD_BYTE_LIMIT) {
    const error = Object.assign(new Error("usage ledger ENOBUFS"), { code: "ENOBUFS" });
    recordUsageLedgerAppendFailure(error, now);
    throw error;
  }
  if (plainOwnershipRecordedDir !== dir) {
    recordOwnedConfigPath(dir, path);
    plainOwnershipRecordedDir = dir;
  }
  const postedAt = performance.now();
  plainInFlightRows += 1;
  plainInFlightBytes += bytes;
  void runUsageAppendWorkerRequest({ op: "plainAppend", dir, path, line }).then(
    reply => {
      plainInFlightRows = Math.max(0, plainInFlightRows - 1);
      plainInFlightBytes = Math.max(0, plainInFlightBytes - bytes);
      recordStorageWrite("usage_ledger", performance.now() - postedAt, !reply.ok);
      if (!reply.ok) {
        recordUsageLedgerAppendFailure(Object.assign(new Error(reply.error), { code: reply.code }), Date.now());
      } else {
        onLanded();
      }
      notifyPlainDrained();
    },
    error => {
      plainInFlightRows = Math.max(0, plainInFlightRows - 1);
      plainInFlightBytes = Math.max(0, plainInFlightBytes - bytes);
      recordStorageWrite("usage_ledger", performance.now() - postedAt, true);
      recordUsageLedgerAppendFailure(error, Date.now());
      notifyPlainDrained();
    },
  );
  return true;
}
