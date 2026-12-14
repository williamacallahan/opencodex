/** The waits of the final cleanup, in the order it takes them: producers, quota persistence, then the ACL reaps. */
export const SANDBOX_PRODUCER_DRAIN_MS = 15_000;
export const SANDBOX_QUOTA_JOIN_MS = 5_000;
export const SANDBOX_REAP_WAIT_MS = 10_000;
/** The final `afterAll` budget: every sequential wait above, plus a margin for removal itself. Bun's default hook budget is shorter. */
export const SANDBOX_CLEANUP_MARGIN_MS = 5_000;
export const SANDBOX_CLEANUP_HOOK_MS = SANDBOX_PRODUCER_DRAIN_MS + SANDBOX_QUOTA_JOIN_MS + SANDBOX_REAP_WAIT_MS + SANDBOX_CLEANUP_MARGIN_MS;

/** Keep removal behind producer settlement and actual handle release, not a caller timeout. */
export function createTestSandboxCleanup(options: {
  drainProducers(): Promise<void>;
  /** False while a quota write can still land in the root: removal is then skipped, like an unsettled producer. */
  quotaPersistenceSettled?(): Promise<boolean>;
  waitForReaps(): Promise<void>;
  hasPendingReaps(): boolean;
  /** Removes the root, retrying for at most `budgetMs` (what is left of the cleanup deadline). */
  remove(budgetMs: number): void;
  /** One deadline for every wait and the removal itself; the default is the sum the hook budget was built from. */
  deadlineMs?: number;
  /** The clock the deadline is spent on, in milliseconds (a test drives it; the default is monotonic). */
  now?: () => number;
}) {
  const now = options.now ?? (() => performance.now());
  let complete = false;
  let drained = false;
  let running = false;
  /** Set once the deadline has passed anywhere in the cleanup: an expired cleanup is never retried, not even at exit. */
  let expired = false;
  let cleanup: Promise<void> | undefined;
  /** The absolute deadline, fixed when the cleanup starts and never extended. */
  let endsAt = Number.POSITIVE_INFINITY;
  const left = () => Math.max(0, endsAt - now());
  const remove = (budgetMs: number) => {
    if (complete) return;
    try {
      options.remove(budgetMs);
      complete = true;
    } catch {
      // A later run can reclaim the marked root; failure never grants stronger removal.
      // A removal that ran past the deadline expires the cleanup: exit makes no second attempt.
      if (left() <= 0) expired = true;
    }
  };
  /** Wait for `work`, but not past the deadline: a step that outlives it keeps the root and is never awaited again. */
  const within = async <T>(work: Promise<T>, left: () => number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`[test] ${label} did not finish before the cleanup deadline; keeping the sandbox root`)), left());
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return {
    afterAll(): Promise<void> {
      return cleanup ??= (async () => {
        running = true;
        endsAt = now() + (options.deadlineMs ?? SANDBOX_CLEANUP_HOOK_MS - SANDBOX_CLEANUP_MARGIN_MS);
        try {
          await within(options.drainProducers(), left, "producer drain");
          if (options.quotaPersistenceSettled && !await within(options.quotaPersistenceSettled(), left, "quota persistence join")) {
            throw new Error("[test] quota persistence had not settled before final cleanup; keeping the sandbox root");
          }
          await within(options.waitForReaps(), left, "ACL reap wait");
          // The pending-reap check can itself spend time, so it comes first; time is judged immediately before deletion is authorized.
          const reapsPending = options.hasPendingReaps();
          const budgetMs = left();
          if (budgetMs <= 0) {
            expired = true;
            throw new Error("[test] the cleanup deadline passed before removal; keeping the sandbox root");
          }
          drained = true;
          if (!reapsPending) remove(budgetMs);
        } catch (error) {
          expired = true;
          throw error;
        } finally {
          running = false;
        }
      })();
    },
    onExit(): void {
      // Exit cannot await. Before the async barrier finishes, even a not-yet-registered
      // reaper may still be produced. Leave that root for ownership-checked stale recovery.
      if (!drained || running || expired || options.hasPendingReaps()) return;
      // The pending-reap check can spend time too: the deadline is judged again right before deletion.
      if (left() <= 0) { expired = true; return; }
      remove(0);
    },
  };
}

/** Own asynchronous case work independently of Bun's timeout on the returned promise. */
export function createTestCaseLifecycle() {
  const abort = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const stops: Array<() => Promise<void>> = [];
  let closing: Promise<void> | undefined;
  return {
    abort,
    ownStop(stop: () => void | Promise<void>): () => Promise<void> {
      let stopped: Promise<void> | undefined;
      const once = () => stopped ??= Promise.resolve().then(stop);
      stops.push(once);
      return once;
    },
    run<T>(work: () => Promise<T>): Promise<T | undefined> {
      abort.signal.throwIfAborted();
      const operation = Promise.resolve().then(work).catch(error => {
        // Teardown cancellation is already owned by close(); a timed-out test must not
        // throw its expected abort later as an unrelated error in the following case.
        // Only this lifecycle's own reason is absorbed: fetch and signal listeners reject
        // with it, while any other AbortError is a real failure of the case.
        if (closing && abort.signal.aborted && error === abort.signal.reason) return;
        throw error;
      });
      pending.add(operation);
      // Keep a rejection observer after the runner's timeout. Return the original promise
      // so an ordinary assertion/rejection still fails the test that owns it.
      void operation.then(() => pending.delete(operation), () => pending.delete(operation));
      return operation;
    },
    close(): Promise<void> {
      return closing ??= (async () => {
        abort.abort();
        // Stop listeners while requests settle; a request may be waiting for that stop.
        // Its finally and afterEach share the same stop promise instead of racing teardown.
        const stopped = Promise.allSettled(stops.map(stop => stop()));
        await Promise.allSettled([...pending]);
        const results = await stopped;
        const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
        if (failures.length) throw new AggregateError(failures, "test case listener cleanup failed");
      })();
    },
  };
}
