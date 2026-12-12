import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { hostDocumentHidden, onHostVisibilityChange } from "./host-visibility";

export type ResourceSnapshot<T> = {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  /**
   * A request is in flight. Unlike `loading`, this never means "replace the content":
   * a quiet poll over cached data raises only this, so a slow revalidation stays visible
   * without blanking the surface.
   */
  refreshing: boolean;
  /** A result or seed was published for display. Survives later failures. */
  hasSucceeded: boolean;
  /** False when the latest settled attempt failed, so stale-but-shown differs from healthy. */
  lastAttemptOk: boolean;
};

type ResourcePublication = {
  kind: "observation" | "fallback-seed";
  /** Epoch ms for revisit scheduling; for a fallback seed this is not its observation time. */
  at: number;
  revalidateOnSubscribe: boolean;
};

type Store<T> = {
  key: string;
  snapshot: ResourceSnapshot<T>;
  listeners: Set<() => void>;
  /** listener → requested poll interval (undefined = no poll from that subscriber) */
  pollByListener: Map<() => void, number | undefined>;
  /**
   * listener → whether that subscriber's poll may be skipped while the document is hidden.
   *
   * Per subscriber rather than per store: a fixed key can be shared by consumers with
   * different needs, and one opt-out must not be lost because a peer subscribed later.
   */
  pauseWhenHiddenByListener: Map<() => void, boolean>;
  /** listener → whether visibility focus may trigger a quiet make-up fetch (defaults true). */
  revalidateOnVisibilityByListener: Map<() => void, boolean>;
  /** listener → optional predicate that suspends that subscriber's timer once satisfied. */
  stopPollingWhenByListener: Map<() => void, ((data: unknown) => boolean) | undefined>;
  /** listener → fetcher owned by that subscriber */
  fetcherByListener: Map<() => void, (signal: AbortSignal) => Promise<T>>;
  /** listener → per-attempt deadline owned by that subscriber (undefined = default) */
  deadlineByListener: Map<() => void, number | undefined>;
  subscriberCount: number;
  /** Currently scheduled poll interval; avoids resetting the countdown on churn. */
  pollIntervalMs: number | undefined;
  inflight: AbortController | null;
  /** Subscriber that started the current in-flight request (if any). */
  inflightOwner: (() => void) | null;
  generation: number;
  publication: ResourcePublication | undefined;
};

/**
 * Module cache keyed by string. Call sites must not reuse the same key for
 * different resource types (no runtime check — keys are an API contract).
 */
const stores = new Map<string, Store<unknown>>();
// Explicit invalidations survive store eviction and fresh session-cache seeds.
const invalidatedKeys = new Set<string>();

/**
 * Per-attempt deadline for every store fetch. Endpoints documented as slow finish in
 * ~5s; 30s leaves generous headroom. Without this a hung request wedges the store
 * forever: poll ticks skip while inflight and no abort ever fires on its own.
 */
const DEFAULT_REQUEST_DEADLINE_MS = 30_000;
/** Abort-reason sentinel distinguishing the deadline from owner aborts (replace/unmount). */
const RESOURCE_TIMEOUT = "ocx-resource-deadline";

const EMPTY_SNAPSHOT: ResourceSnapshot<never> = {
  data: undefined,
  error: undefined,
  loading: false,
  refreshing: false,
  hasSucceeded: false,
  lastAttemptOk: false,
};

function getStore<T>(key: string): Store<T> {
  let store = stores.get(key) as Store<T> | undefined;
  if (!store) {
    store = {
      key,
      snapshot: {
        data: undefined,
        error: undefined,
        loading: false,
        refreshing: false,
        hasSucceeded: false,
        lastAttemptOk: false,
      },
      listeners: new Set(),
      pollByListener: new Map(),
      pauseWhenHiddenByListener: new Map(),
      revalidateOnVisibilityByListener: new Map(),
      stopPollingWhenByListener: new Map(),
      fetcherByListener: new Map(),
      deadlineByListener: new Map(),
      subscriberCount: 0,
      pollIntervalMs: undefined,
      inflight: null,
      inflightOwner: null,
      generation: 0,
      publication: undefined,
    };
    stores.set(key, store);
  }
  return store;
}

function emit<T>(store: Store<T>) {
  for (const listener of store.listeners) listener();
}

function recordPublication<T>(store: Store<T>, payload: T, publication: ResourcePublication) {
  store.publication = publication;
  store.snapshot = {
    data: payload,
    error: undefined,
    loading: false,
    refreshing: false,
    hasSucceeded: true,
    lastAttemptOk: true,
  };
}

/**
 * One timer per distinct interval, shared by every store polling at that cadence.
 *
 * Per-store intervals meant a dashboard with nine 5-second resources woke the event
 * loop nine times per cycle to do the same thing. A bucket is the same schedule with
 * one wakeup: membership changes are bookkeeping, and the per-store skip rules
 * (in-flight, hidden opt-out) still run inside the tick.
 */
type PollBucket = {
  timer: ReturnType<typeof setInterval> | null;
  stores: Set<Store<unknown>>;
};
const pollBuckets = new Map<number, PollBucket>();

/** True when any polling subscriber opted out of hidden pausing (e.g. restart watch). */
function anyOptOut<T>(store: Store<T>): boolean {
  for (const [listener, ms] of store.pollByListener) {
    if (typeof ms === "number" && ms > 0 && store.pauseWhenHiddenByListener.get(listener) === false) {
      return true;
    }
  }
  return false;
}

/** A bucket may hold a timer only while some member store is eligible to tick. */
function bucketShouldRun(bucket: PollBucket): boolean {
  if (bucket.stores.size === 0) return false;
  if (!documentIsHidden()) return true;
  for (const store of bucket.stores) {
    if (anyOptOut(store)) return true;
  }
  return false;
}

function runBucketTick(bucket: PollBucket) {
  for (const store of bucket.stores) {
    const entry = pickPollEntry(store);
    if (!entry) continue;
    // Skip ticks while a request is in flight so slow polls can finish.
    void runFetch(store, entry.fetcher, { replaceInflight: false, owner: entry.owner, deadlineMs: entry.deadlineMs });
  }
}

/** Arm or disarm a bucket's single timer to match its current eligibility. */
function syncBucketTimer(intervalMs: number, bucket: PollBucket) {
  const shouldRun = bucketShouldRun(bucket);
  if (shouldRun && bucket.timer === null) {
    bucket.timer = setInterval(() => runBucketTick(bucket), intervalMs);
    return;
  }
  if (!shouldRun && bucket.timer !== null) {
    clearInterval(bucket.timer);
    bucket.timer = null;
  }
  // An empty bucket is deleted outright, so the map cannot accumulate dead entries.
  if (bucket.stores.size === 0) pollBuckets.delete(intervalMs);
}

/** Re-evaluate every bucket. Called on visibility transitions (one listener, not N). */
function syncAllBuckets() {
  for (const [intervalMs, bucket] of [...pollBuckets]) syncBucketTimer(intervalMs, bucket);
}

function leavePollBucket<T>(store: Store<T>) {
  const current = store.pollIntervalMs;
  if (current === undefined) return;
  const bucket = pollBuckets.get(current);
  store.pollIntervalMs = undefined;
  if (!bucket) return;
  bucket.stores.delete(store as Store<unknown>);
  syncBucketTimer(current, bucket);
}

function joinPollBucket<T>(store: Store<T>, intervalMs: number) {
  let bucket = pollBuckets.get(intervalMs);
  if (!bucket) {
    bucket = { timer: null, stores: new Set() };
    pollBuckets.set(intervalMs, bucket);
  }
  bucket.stores.add(store as Store<unknown>);
  store.pollIntervalMs = intervalMs;
  syncBucketTimer(intervalMs, bucket);
}

/** True when the document is currently hidden. Safe on non-browser runtimes. */
function documentIsHidden(): boolean {
  return hostDocumentHidden();
}

/**
 * Pick a subscriber whose poll may run right now.
 *
 * While the document is hidden only subscribers that opted out of pausing are eligible:
 * a background tab has no one reading the paint, but a restart-reconnect poll still has
 * to notice the server coming back. When nothing opted out, the tick is skipped entirely.
 */
function pickPollEntry<T>(
  store: Store<T>,
): { owner: () => void; fetcher: (signal: AbortSignal) => Promise<T>; deadlineMs: number | undefined } | null {
  if (!documentIsHidden()) return pickFetcherEntry(store);
  for (const [listener, ms] of store.pollByListener) {
    if (typeof ms !== "number" || ms <= 0) continue;
    if (store.pauseWhenHiddenByListener.get(listener) === false) {
      const fetcher = store.fetcherByListener.get(listener);
      if (fetcher) return { owner: listener, fetcher, deadlineMs: store.deadlineByListener.get(listener) };
    }
  }
  return null;
}

/** Prefer a polling subscriber's fetcher; otherwise any remaining subscriber. */
function pickFetcherEntry<T>(
  store: Store<T>,
): { owner: () => void; fetcher: (signal: AbortSignal) => Promise<T>; deadlineMs: number | undefined } | null {
  for (const [listener, ms] of store.pollByListener) {
    if (typeof ms === "number" && ms > 0) {
      const fetcher = store.fetcherByListener.get(listener);
      if (fetcher) return { owner: listener, fetcher, deadlineMs: store.deadlineByListener.get(listener) };
    }
  }
  for (const [listener, fetcher] of store.fetcherByListener) {
    return { owner: listener, fetcher, deadlineMs: store.deadlineByListener.get(listener) };
  }
  return null;
}

/** Honor the most aggressive (smallest positive) poll interval among subscribers. */
function recomputePoll<T>(store: Store<T>) {
  let pollMs: number | undefined;
  for (const [listener, ms] of store.pollByListener) {
    if (typeof ms !== "number" || ms <= 0) continue;
    const stopWhen = store.stopPollingWhenByListener.get(listener);
    if (stopWhen?.(store.snapshot.data)) continue;
    pollMs = pollMs === undefined ? ms : Math.min(pollMs, ms);
  }
  if (pollMs === undefined) {
    // No subscriber polls any more: leave the bucket and drop the listener.
    leavePollBucket(store);
    removeVisibilityListener(store);
    return;
  }
  if (pollMs === store.pollIntervalMs) {
    // Membership unchanged; eligibility may not be (an opt-out subscriber joining or
    // leaving while hidden flips whether this bucket may hold a timer at all).
    const bucket = pollBuckets.get(pollMs);
    if (bucket) syncBucketTimer(pollMs, bucket);
    ensureVisibilityListener(store);
    return;
  }
  // Interval changed: move buckets. syncBucketTimer on both sides keeps the hidden
  // rule intact — a bucket with no eligible member holds no timer.
  leavePollBucket(store);
  joinPollBucket(store, pollMs);
  ensureVisibilityListener(store);
}

/**
 * ONE listener for the whole module, not one per store. Timers are shared by bucket,
 * so a visibility flip is a single global re-evaluation: hidden buckets with no
 * opt-out member drop their timers outright (zero wakeups), visible ones re-arm, and
 * every store that polls gets one quiet make-up fetch. A per-store listener would run
 * that same global sweep N times per flip.
 *
 * `replaceInflight: false` keeps this from cancelling work a visible-again mount just
 * started; if something is already loading, that request is the fresh answer.
 *
 * The subscription is host-visibility's deduped one, so a single hide (both the
 * document event and the desktop host event on macOS) sweeps once, not twice.
 */
let moduleVisibilityUnsubscribe: (() => void) | null = null;

function storeShouldRevalidateOnVisibility<T>(store: Store<T>): boolean {
  if (store.revalidateOnVisibilityByListener.size === 0) return true;
  for (const allow of store.revalidateOnVisibilityByListener.values()) {
    if (allow !== false) return true;
  }
  return false;
}

function ensureVisibilityListener<T>(_store: Store<T>) {
  if (typeof document === "undefined" || moduleVisibilityUnsubscribe) return;
  const onVisibility = () => {
    syncAllBuckets();
    if (documentIsHidden()) return;
    // Make up the ticks each polling store missed while hidden.
    for (const bucket of pollBuckets.values()) {
      for (const store of bucket.stores) {
        if (!storeShouldRevalidateOnVisibility(store)) continue;
        const entry = pickFetcherEntry(store);
        if (!entry) continue;
        void runFetch(store, entry.fetcher, { replaceInflight: false, owner: entry.owner, deadlineMs: entry.deadlineMs });
      }
    }
  };
  moduleVisibilityUnsubscribe = onHostVisibilityChange(onVisibility);
}

/** Drop the shared listener once nothing polls at all. */
function removeVisibilityListener<T>(_store: Store<T>) {
  if (!moduleVisibilityUnsubscribe) return;
  if (pollBuckets.size > 0) return;
  moduleVisibilityUnsubscribe();
  moduleVisibilityUnsubscribe = null;
}

async function runFetch<T>(
  store: Store<T>,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options?: { replaceInflight?: boolean; owner?: (() => void) | null; forceLoading?: boolean; deadlineMs?: number },
) {
  const replaceInflight = options?.replaceInflight !== false;
  if (store.inflight && !replaceInflight) return;

  if (replaceInflight) store.inflight?.abort();
  const controller = new AbortController();
  store.inflight = controller;
  store.inflightOwner = options?.owner ?? null;
  const gen = ++store.generation;

  /**
   * Every attempt has a deadline, enforced two ways at once:
   * - the abort tells well-behaved fetchers to stop (with RESOURCE_TIMEOUT as the
   *   reason, so the settle guard can tell the deadline apart from an owner abort);
   * - the race settles the store even when a fetcher drops the signal entirely.
   * Without the flag, a fallback that aborts the guarded controller would make a
   * timeout indistinguishable from an owner abort and the store would never settle.
   */
  const deadlineMs = options?.deadlineMs ?? DEFAULT_REQUEST_DEADLINE_MS;
  let timedOut = false;
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    controller.abort(RESOURCE_TIMEOUT);
  }, deadlineMs);

  // Falsy cached values stay visible during polls; forceLoading is for identity changes (deps).
  // `refreshing` always rises so a slow revalidation is observable without blanking content.
  const shouldShowLoading = store.snapshot.data === undefined || options?.forceLoading === true;
  store.snapshot = {
    ...store.snapshot,
    loading: shouldShowLoading ? true : store.snapshot.loading,
    refreshing: true,
  };
  emit(store);

  try {
    const payload = await Promise.race([
      fetcher(controller.signal),
      new Promise<never>((resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          if (timedOut) reject(new Error(`resource request timed out after ${deadlineMs}ms`));
          // An owner abort frees the race frame immediately; the success guard below
          // early-returns on signal.aborted, so this never settles data.
          else resolve(null as never);
        }, { once: true });
      }),
    ]);
    if (gen !== store.generation || controller.signal.aborted) return;
    invalidatedKeys.delete(store.key);
    recordPublication(store, payload, { kind: "observation", at: Date.now(), revalidateOnSubscribe: false });
  } catch (error) {
    if (gen !== store.generation) return;
    // Owner aborts (replace/unmount) never settle; only the deadline and real
    // fetcher rejections reach the failure path.
    if (controller.signal.aborted && !timedOut) return;
    // A settled failure clears the mount retry without validating the retained seed.
    if (store.publication) store.publication.revalidateOnSubscribe = false;
    store.snapshot = {
      ...store.snapshot,
      // Normalize so a loader that rejects with `undefined` still reads as a failure.
      error: error === undefined ? new Error("resource load failed") : error,
      loading: false,
      refreshing: false,
      lastAttemptOk: false,
    };
  } finally {
    clearTimeout(deadlineTimer);
    if (store.inflight === controller) {
      store.inflight = null;
      store.inflightOwner = null;
    }
    if (store.subscriberCount > 0) recomputePoll(store);
    emit(store);
  }
}

function abortInflightOwnedBy<T>(store: Store<T>, owner: () => void): boolean {
  if (store.inflightOwner !== owner) return false;
  store.inflight?.abort();
  store.inflight = null;
  store.inflightOwner = null;
  store.generation++;
  // The aborted request will never reach its own settle path, so clear its progress marker here.
  if (store.snapshot.refreshing) {
    store.snapshot = { ...store.snapshot, refreshing: false };
    emit(store);
  }
  return true;
}

/**
 * Drop the module cache only after a macrotask so React's subscribe teardown +
 * resubscribe (pollMs / enabled / key churn) can reattach in the same turn
 * without wiping cached data.
 */
function scheduleStoreEviction(key: string, store: Store<unknown>) {
  leavePollBucket(store);
  // The visibility listener exists to wake a poll; with no poll left there is nothing to
  // wake, and leaving it attached would leak one handler per evicted store.
  removeVisibilityListener(store);
  setTimeout(() => {
    if (store.subscriberCount !== 0 || store.listeners.size !== 0) return;
    if (stores.get(key) !== store) return;
    store.inflight?.abort();
    store.inflight = null;
    store.inflightOwner = null;
    stores.delete(key);
  }, 0);
}

/** Per-listener registration: one object instead of positional sprawl. */
type ListenerRegistration<T> = {
  fetcher: (signal: AbortSignal) => Promise<T>;
  pollMs?: number;
  pauseWhenHidden?: boolean;
  revalidateOnVisibility?: boolean;
  stopPollingWhen?: (data: unknown) => boolean;
  deadlineMs?: number;
  staleAfterMs?: number;
};

function subscribeResource<T>(
  key: string,
  onStoreChange: () => void,
  registration: ListenerRegistration<T>,
) {
  const {
    fetcher,
    pollMs,
    pauseWhenHidden = true,
    revalidateOnVisibility = true,
    stopPollingWhen,
    deadlineMs,
    staleAfterMs,
  } = registration;
  const store = getStore<T>(key);
  store.listeners.add(onStoreChange);
  store.pollByListener.set(onStoreChange, pollMs);
  store.pauseWhenHiddenByListener.set(onStoreChange, pauseWhenHidden);
  store.revalidateOnVisibilityByListener.set(onStoreChange, revalidateOnVisibility);
  store.stopPollingWhenByListener.set(onStoreChange, stopPollingWhen);
  store.fetcherByListener.set(onStoreChange, fetcher);
  store.deadlineByListener.set(onStoreChange, deadlineMs);
  store.subscriberCount++;

  // Cold start, or a pre-subscribe seed that still needs a network check. Keep
  // cached data across transient 0→1 resubscribe gaps when neither applies.
  if (store.subscriberCount === 1) {
    // A surviving store (in-page enabled-gate churn) revalidates quietly once its data
    // ages past the window; cached data stays on screen while it runs.
    const { publication } = store;
    const stale = typeof staleAfterMs === "number"
      && publication !== undefined
      && Date.now() - publication.at > staleAfterMs;
    if (store.snapshot.data === undefined || publication?.revalidateOnSubscribe || invalidatedKeys.has(key) || stale) {
      void runFetch(store, fetcher, { replaceInflight: true, owner: onStoreChange, deadlineMs });
    }
  }
  recomputePoll(store);

  return () => {
    store.listeners.delete(onStoreChange);
    store.pollByListener.delete(onStoreChange);
    store.pauseWhenHiddenByListener.delete(onStoreChange);
    store.revalidateOnVisibilityByListener.delete(onStoreChange);
    store.stopPollingWhenByListener.delete(onStoreChange);
    store.fetcherByListener.delete(onStoreChange);
    store.deadlineByListener.delete(onStoreChange);
    store.subscriberCount--;
    // Drop this subscriber's in-flight work so a late resolve cannot stomp shared data.
    const abortedOwned = abortInflightOwnedBy(store, onStoreChange);
    if (store.subscriberCount === 0) {
      scheduleStoreEviction(key, store);
      return;
    }
    // Replace aborted work immediately so the shared snapshot cannot stay stuck loading.
    if (abortedOwned) {
      const entry = pickFetcherEntry(store);
      if (entry) {
        void runFetch(store, entry.fetcher, { replaceInflight: true, owner: entry.owner, deadlineMs: entry.deadlineMs });
      }
    }
    recomputePoll(store);
  };
}

/** Module-level fetch cache with useSyncExternalStore subscriptions (no fetch in useEffect). */
export interface ClientResourceOptions<T = unknown> {
  pollMs?: number;
  enabled?: boolean;
  /**
   * Whether this subscriber's poll may be skipped while the document is hidden.
   * Defaults to true. Set false for polls whose whole purpose is to notice something
   * happening off-screen — a restarting server, for instance.
   */
  pauseWhenHidden?: boolean;
  /**
   * Whether returning to visibility triggers a quiet make-up fetch on polling stores.
   * Defaults to true. Opt out for low-churn status checks where timer/TTL bounds suffice.
   */
  revalidateOnVisibility?: boolean;
  /** Stops polling automatically once the settled/seeded snapshot matches the predicate. */
  stopPollingWhen?: (data: T | undefined) => boolean;
  /**
   * Optional seed applied once before the first subscribe (session-cache revisit).
   * Lives in the store — not a render-time ref — so React Compiler / react-hooks/refs
   * stay quiet while the store can still revalidate the seed on mount.
   */
  initialData?: T;
  /**
   * Per-attempt deadline override. Default DEFAULT_REQUEST_DEADLINE_MS (30s). Raise it
   * for endpoints documented as slow; a timed-out attempt settles failed instead of
   * wedging the store.
   */
  deadlineMs?: number;
  /**
   * Revalidate on (re)subscribe when the data is older than this. Opt-in: without it a
   * seeded store keeps today's behavior. Quiet by construction — cached data stays
   * visible while the refetch runs, so a revisit never flashes a skeleton.
   */
  staleAfterMs?: number;
  /**
   * Age evidence for `initialData`, from readSessionListCacheEntry. A seed with no
   * known age counts as stale, so legacy caches self-heal on first use.
   */
  initialDataCachedAt?: number | null;
}

/** Seed an empty, unsubscribed store. No-ops when data already exists or someone is listening. */
function seedClientResourceIfEmpty<T>(key: string, payload: T, cachedAt?: number | null, staleAfterMs?: number): void {
  const store = getStore<T>(key);
  if (store.subscriberCount !== 0 || store.snapshot.data !== undefined) return;
  const now = Date.now();
  const fresh = !invalidatedKeys.has(key) && typeof staleAfterMs === "number"
    && typeof cachedAt === "number" && now - cachedAt < staleAfterMs;
  replaceClientResourceData(store, payload, fresh
    ? { kind: "observation", at: cachedAt, revalidateOnSubscribe: false }
    : { kind: "fallback-seed", at: now, revalidateOnSubscribe: true });
}

export function useClientResource<T>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options?: ClientResourceOptions<T>,
): ResourceSnapshot<T> & { refresh: (opts?: { forceLoading?: boolean }) => void } {
  const enabled = options?.enabled !== false;
  const pollMs = options?.pollMs;
  // Default true: a background tab has nobody reading the paint. Opt out for polls that
  // must keep running while hidden, such as waiting for a restarted server to answer.
  const pauseWhenHidden = options?.pauseWhenHidden !== false;
  const revalidateOnVisibility = options?.revalidateOnVisibility !== false;
  const stopPollingWhen = options?.stopPollingWhen;
  const deadlineMs = options?.deadlineMs;
  const staleAfterMs = options?.staleAfterMs;
  if (enabled && options?.initialData !== undefined) {
    seedClientResourceIfEmpty(key, options.initialData, options.initialDataCachedAt, staleAfterMs);
  }
  const fetcherRef = useRef(fetcher);
  const stopPollingWhenRef = useRef(stopPollingWhen);
  // Sync latest callbacks every commit without forcing re-subscription on inline functions.
  useLayoutEffect(() => {
    fetcherRef.current = fetcher;
    stopPollingWhenRef.current = stopPollingWhen;
  });

  const stableFetcher = useCallback(
    (signal: AbortSignal) => fetcherRef.current(signal),
    [],
  );
  const stableStopPollingWhen = useCallback(
    (data: unknown) => stopPollingWhenRef.current?.(data as T | undefined) ?? false,
    [],
  );

  const listenerRef = useRef<(() => void) | null>(null);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => {};
      listenerRef.current = onStoreChange;
      return subscribeResource(key, onStoreChange, {
        fetcher: stableFetcher,
        pollMs,
        pauseWhenHidden,
        revalidateOnVisibility,
        stopPollingWhen: stableStopPollingWhen,
        deadlineMs,
        staleAfterMs,
      });
    },
    [key, stableFetcher, stableStopPollingWhen, pollMs, enabled, pauseWhenHidden, revalidateOnVisibility, deadlineMs, staleAfterMs],
  );

  const getSnapshot = useCallback((): ResourceSnapshot<T> => {
    if (!enabled) return EMPTY_SNAPSHOT;
    return getStore<T>(key).snapshot;
  }, [key, enabled]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const refresh = useCallback((opts?: { forceLoading?: boolean }) => {
    if (!enabled) return;
    const store = getStore<T>(key);
    void runFetch(store, stableFetcher, {
      replaceInflight: true,
      owner: listenerRef.current,
      forceLoading: opts?.forceLoading,
      // The refreshing listener's own deadline — not a frozen option — so a shared
      // key keeps each owner's contract.
      deadlineMs: listenerRef.current ? store.deadlineByListener.get(listenerRef.current) : deadlineMs,
    });
  }, [key, stableFetcher, enabled, deadlineMs]);

  return { ...snapshot, refresh };
}

function depsChanged(prev: readonly unknown[] | null, next: readonly unknown[]): boolean {
  if (prev === null) return false;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

/**
 * Like `useClientResource`, but refetches when `deps` change (element-wise
 * `Object.is`), even if the cache `key` stays the same. Callers may allocate a
 * fresh deps array each render — identity of the array is ignored.
 * Deps changes force `loading: true` while retaining previous data until the
 * new response arrives (unlike quiet poll refreshes).
 */
export function useKeyedClientResource<T>(
  key: string,
  deps: readonly unknown[],
  load: (signal: AbortSignal) => Promise<T>,
  options?: ClientResourceOptions<T>,
): ResourceSnapshot<T> & { refresh: (opts?: { forceLoading?: boolean }) => void } {
  const resource = useClientResource(key, load, options);
  const prevDepsRef = useRef<readonly unknown[] | null>(null);
  const prevKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const prev = prevDepsRef.current;
    const prevKey = prevKeyRef.current;
    prevDepsRef.current = deps;
    prevKeyRef.current = key;
    if (!depsChanged(prev, deps)) return;
    // When the key moved with the deps, subscribing to the new key already started a cold fetch.
    // Revalidating here as well would double every request on a keyed identity change.
    if (prevKey !== null && prevKey !== key) return;
    resource.refresh({ forceLoading: true });
  });

  return resource;
}

/** Mark a resource stale without publishing a snapshot. Active subscribers refresh
 * through runFetch; an inactive/evicted key revalidates on its next subscription. */
export function invalidateClientResource(key: string): void {
  invalidatedKeys.add(key);
  const store = stores.get(key);
  if (!store) return;
  const entry = pickFetcherEntry(store);
  if (entry) {
    void runFetch(store, entry.fetcher, { replaceInflight: true, owner: entry.owner, deadlineMs: entry.deadlineMs });
  }
}

function replaceClientResourceData<T>(store: Store<T>, payload: T, publication: ResourcePublication) {
  store.inflight?.abort();
  store.inflight = null;
  store.inflightOwner = null;
  store.generation++;
  recordPublication(store, payload, publication);
  if (store.subscriberCount > 0) recomputePoll(store);
  emit(store);
}

/** Publish data for a key and invalidate any in-flight fetch so it cannot stomp this write. */
export function setClientResourceData<T>(key: string, payload: T) {
  const store = getStore<T>(key);
  replaceClientResourceData(store, payload, {
    kind: "observation",
    at: Date.now(),
    revalidateOnSubscribe: store.subscriberCount === 0,
  });
}

/**
 * Coalesces with an active/in-flight subscriber store so companion components (such as
 * onboarding prompts) reuse the store's settled or in-progress read instead of firing a
 * duplicate HTTP request. A retained fallback seed is a hit without an observation time.
 */
export async function awaitActiveClientResourceData<T>(
  key: string,
  signal?: AbortSignal,
): Promise<{ hit: true; data: T | undefined; observedAt: number | undefined } | { hit: false }> {
  const store = stores.get(key) as Store<T> | undefined;
  if (!store || store.subscriberCount === 0) return { hit: false };
  if (store.inflight) {
    await new Promise<void>((resolve) => {
      const cleanup = () => {
        store.listeners.delete(onChange);
        signal?.removeEventListener("abort", onAbort);
      };
      const onChange = () => {
        if (!store.inflight) {
          cleanup();
          resolve();
        }
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      store.listeners.add(onChange);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!store.inflight || signal?.aborted) {
        cleanup();
        resolve();
      }
    });
  }
  if (!signal?.aborted && store.snapshot.hasSucceeded) {
    const { publication, snapshot } = store;
    return {
      hit: true,
      data: snapshot.data,
      observedAt: publication?.kind === "observation" ? publication.at : undefined,
    };
  }
  return { hit: false };
}

/** Receive successful snapshots without owning a fetch or joining the polling schedule. */
export function observeClientResourceData<T>(key: string, onData: (payload: T) => void): () => void {
  const store = getStore<T>(key);
  let lastPayload: T | undefined;
  const onChange = () => {
    const { data } = store.snapshot;
    if (data === undefined || data === lastPayload) return;
    lastPayload = data;
    onData(data);
  };
  store.listeners.add(onChange);
  onChange();
  return () => {
    store.listeners.delete(onChange);
    if (store.subscriberCount === 0) scheduleStoreEviction(key, store as Store<unknown>);
  };
}

/** Test-only: drop every module cache entry so suite order cannot skip cold-start fetches. */
export function clearClientResourceStoresForTests(): void {
  for (const store of stores.values()) {
    leavePollBucket(store);
    removeVisibilityListener(store);
    store.inflight?.abort();
    store.inflight = null;
    store.inflightOwner = null;
  }
  stores.clear();
  invalidatedKeys.clear();
  for (const [intervalMs, bucket] of [...pollBuckets]) {
    if (bucket.timer !== null) clearInterval(bucket.timer);
    pollBuckets.delete(intervalMs);
  }
  // The shared listener outlives individual stores, so the reset must drop it too or
  // a later suite's document would keep a handler bound to the previous one.
  moduleVisibilityUnsubscribe?.();
  moduleVisibilityUnsubscribe = null;
}

/**
 * Test-only: whether a live poll timer exists for the key. Suspension (hidden with no
 * opt-out subscriber) means NO timer — that absence is the whole hidden-tab guarantee,
 * and fetch counts alone cannot see it (skipped ticks look identical).
 */
export function hasPollTimerForTests(key: string): boolean {
  const store = stores.get(key);
  if (!store || store.pollIntervalMs === undefined) return false;
  const bucket = pollBuckets.get(store.pollIntervalMs);
  return bucket ? bucket.stores.has(store as Store<unknown>) && bucket.timer !== null : false;
}

/** Test-only: how many distinct interval buckets exist (empty ones must be deleted). */
export function pollBucketCountForTests(): number {
  return pollBuckets.size;
}
