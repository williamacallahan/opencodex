import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { writeSessionListCache } from "../session-list-cache";
import { logsClockAnchor, logsClockNow, type LogsClockAnchor } from "./logs-clock";
import { extractLogFilterOptions, type LogFilterState } from "./logs-filter";
import { mergeLogDelta, parseLogPollResponse } from "./log-poll";
import { sanitizeLogEntryRouteDecision } from "./log-route-decision";
import type { LogsFilterClockStore } from "./logs-filter-clock-store";
import type { LogEntry } from "./logs-entry";

export const LOGS_POLL_INTERVAL_MS = 2000;
const LOGS_POLL_BACKOFF_MAX_EXPONENT = 4;

export interface LogsFilterClock {
  key: string;
  anchor?: LogsClockAnchor;
  active: boolean;
  request: number;
}

export interface LogsPollState { key: string; cursor: string | null; rows: LogEntry[] }

export interface LogsRetryState { key: string; failures: number; nextAttemptAt: number; error: unknown }

export interface LogsLoaderContext {
  apiBase: string;
  resourceKey: string;
  signal: AbortSignal;
  filterClockRef: MutableRefObject<LogsFilterClock>;
  logPollRef: MutableRefObject<LogsPollState>;
  logRetryRef: MutableRefObject<LogsRetryState>;
  setFilters: Dispatch<SetStateAction<LogFilterState>>;
  filterClockStore: LogsFilterClockStore;
}

/**
 * One poll of `/api/logs`: applies the cursor delta, reconciles the filter selections against the
 * accepted snapshot, advances the filter clock and backs off after failures. Every side effect is
 * guarded by the request generation so a superseded response is dropped.
 */
export async function fetchLogsPage({
  apiBase, resourceKey, signal, filterClockRef, logPollRef, logRetryRef, setFilters, filterClockStore,
}: LogsLoaderContext): Promise<LogEntry[]> {
  const clock = filterClockRef.current;
  if (signal.aborted || !clock.active || clock.key !== resourceKey) {
    throw signal.reason ?? new DOMException("Obsolete log request", "AbortError");
  }
  const request = ++clock.request;
  const isCurrent = () => !signal.aborted && clock.active
    && filterClockRef.current === clock && clock.request === request;
  let retry = logRetryRef.current;
  if (retry.key !== resourceKey) {
    retry = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
    logRetryRef.current = retry;
  }
  if (retry.failures > 0 && Date.now() < retry.nextAttemptAt) throw retry.error;
  const poll = logPollRef.current;
  const cursor = poll.key === resourceKey ? poll.cursor : null;
  const url = `${apiBase}/api/logs?limit=2000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
    const body: unknown = await res.json();
    const receivedAt = performance.now();
    const parsed = parseLogPollResponse<LogEntry>(body);
    const incoming = parsed.rows.map(sanitizeLogEntryRouteDecision);
    const next = cursor && parsed.cursor && !parsed.reset
      ? mergeLogDelta(poll.rows, incoming) : incoming;
    // The resource-store generation guard runs only after this loader returns.
    // Guard these local side effects here as fetch/body readers may ignore abort.
    if (!isCurrent()) throw signal.reason ?? new DOMException("Obsolete log request", "AbortError");
    logPollRef.current = { key: resourceKey, cursor: parsed.cursor, rows: next };
    // Reconcile when the accepted snapshot changes, using the latest user state
    // rather than filters captured when the request started. Persist disappearance
    // as All so a later ring cannot resurrect a cleared selection.
    const options = extractLogFilterOptions(next);
    setFilters(previous => {
      const model = previous.model.trim().toLowerCase();
      const provider = previous.provider.trim().toLowerCase();
      const nextModel = model
        ? options.models.find(option => option.trim().toLowerCase() === model) ?? ""
        : "";
      const nextProvider = provider
        ? options.providers.find(option => option.trim().toLowerCase() === provider) ?? ""
        : "";
      if (previous.model === nextModel && previous.provider === nextProvider) return previous;
      return { ...previous, model: nextModel, provider: nextProvider };
    });
    const sample = logsClockAnchor(parsed.generatedAt, receivedAt);
    if (sample) clock.anchor = sample;
    filterClockStore.set(logsClockNow(clock.anchor, receivedAt, Date.now()));
    logRetryRef.current = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
    writeSessionListCache(resourceKey, next);
    return next;
  } catch (error) {
    if (!isCurrent()) throw error;
    const normalized = error ?? new Error("log request failed");
    const failures = retry.failures + 1;
    const backoffMs = LOGS_POLL_INTERVAL_MS * (2 ** Math.min(
      failures,
      LOGS_POLL_BACKOFF_MAX_EXPONENT,
    ));
    logRetryRef.current = { key: resourceKey, failures, nextAttemptAt: Date.now() + backoffMs, error: normalized };
    throw normalized;
  }

}
