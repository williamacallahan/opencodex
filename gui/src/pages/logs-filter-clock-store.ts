import { useSyncExternalStore } from "react";

/**
 * The wall clock the relative time filters (15m, 1h, 24h) compare rows against. It is time, an
 * external system, so it lives in a store that the poll loader, the interval and the resource
 * key change write to, and the page subscribes to.
 */
export interface LogsFilterClockStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
  set: (now: number) => void;
}

export function createLogsFilterClockStore(): LogsFilterClockStore {
  let current = Date.now();
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => current,
    set(now) {
      if (now === current) return;
      current = now;
      for (const listener of listeners) listener();
    },
  };
}

export function useLogsFilterClockNow(store: LogsFilterClockStore): number {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
