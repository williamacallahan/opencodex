/**
 * Work the dashboard asks for and a runner outside this process does: a price refit, or asking the
 * real Claude Code CLI which accounts hold a limit reset. A runner long-polls for a job and posts the
 * result; several may each serve some of the kinds.
 *
 * Kept in memory only: every kind is a repeatable read, so a restart may drop them. Expiry is worked
 * out when a job is read, so nothing runs while nobody asks.
 */
import { randomUUID } from "node:crypto";

export const HARNESS_JOB_KINDS = ["recalculate-prices", "check-resets"] as const;
export type HarnessJobKind = typeof HARNESS_JOB_KINDS[number];
export type HarnessJobState = "queued" | "running" | "done" | "failed" | "expired";
/** Times are epoch milliseconds; `error` is a short code. */
export interface HarnessJob {
  id: string;
  kind: HarnessJobKind;
  state: HarnessJobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}

export const HARNESS_QUEUED_EXPIRY_MS = 2 * 60_000;
export const HARNESS_RUNNING_EXPIRY_MS = 10 * 60_000;
const PRICES_REUSE_MS = 10 * 60_000;
const RUNNER_ONLINE_MS = 90_000;
export const HARNESS_CLAIM_HOLD_MS = 25_000;

export function createHarnessJobs(now: () => number = Date.now) {
  /** Only the latest job of each kind. */
  const latest = new Map<HarnessJobKind, HarnessJob>();
  /** The held claims, one per set of kinds; `end` ends a claim with a job or with nothing. */
  const waiters = new Map<string, { kinds: readonly HarnessJobKind[]; end: (job: HarnessJob | null) => void }>();
  const waiterFor = (kind: HarnessJobKind) => [...waiters.values()].find(waiter => waiter.kinds.includes(kind));
  const lastClaimAt = new Map<HarnessJobKind, number>();

  function expire(job: HarnessJob, at: number, error: string): void {
    job.state = "expired";
    job.finishedAt = at;
    job.error = error;
  }

  function read(kind: HarnessJobKind): HarnessJob | undefined {
    const job = latest.get(kind);
    if (job?.state === "queued" && now() - job.createdAt > HARNESS_QUEUED_EXPIRY_MS) expire(job, job.createdAt + HARNESS_QUEUED_EXPIRY_MS, "runner_offline");
    if (job?.state === "running" && now() - job.startedAt! > HARNESS_RUNNING_EXPIRY_MS) expire(job, job.startedAt! + HARNESS_RUNNING_EXPIRY_MS, "timed_out");
    return job;
  }

  function start(job: HarnessJob): HarnessJob {
    job.state = "running";
    job.startedAt = now();
    return { ...job };
  }

  /** The running job with this id: the only kind of job that can still take a result. */
  function running(id: string): HarnessJob | undefined {
    const job = HARNESS_JOB_KINDS.map(read).find(candidate => candidate?.id === id);
    return job?.state === "running" ? job : undefined;
  }

  return {
    enqueue(kind: HarnessJobKind): HarnessJob {
      const job = read(kind);
      if (job && (job.state === "queued" || job.state === "running"
        || (kind === "recalculate-prices" && job.state === "done" && now() - job.finishedAt! < PRICES_REUSE_MS))) return { ...job };
      const created: HarnessJob = { id: randomUUID(), kind, state: "queued", createdAt: now() };
      latest.set(kind, created);
      waiterFor(kind)?.end(start(created));
      return { ...created };
    },

    /**
     * The oldest queued job of these kinds, now running, or the next one queued within `holdMs`, else
     * null. A newer claim ends an older one for the same kinds and leaves the others waiting. A claim
     * whose caller has gone is never handed a job.
     */
    claim({ kinds = HARNESS_JOB_KINDS, signal, holdMs = HARNESS_CLAIM_HOLD_MS }: {
      kinds?: readonly HarnessJobKind[]; signal?: AbortSignal; holdMs?: number;
    } = {}): Promise<HarnessJob | null> {
      if (signal?.aborted) return Promise.resolve(null);
      const served = HARNESS_JOB_KINDS.filter(kind => kinds.includes(kind)), key = served.join();
      for (const kind of served) lastClaimAt.set(kind, now());
      waiters.get(key)?.end(null);
      const queued = served.map(read).filter(job => job?.state === "queued")
        .sort((a, b) => a!.createdAt - b!.createdAt)[0];
      if (queued) return Promise.resolve(start(queued));
      return new Promise(resolve => {
        const end = (job: HarnessJob | null): void => {
          waiters.delete(key);
          clearTimeout(timer);
          signal?.removeEventListener("abort", abandon);
          resolve(job);
        };
        const abandon = (): void => end(null);
        const timer = setTimeout(abandon, holdMs);
        waiters.set(key, { kinds: served, end });
        signal?.addEventListener("abort", abandon, { once: true });
      });
    },

    running,

    /** End a running job; false when it is unknown, already finished or expired. */
    finish(id: string, error?: string): boolean {
      const job = running(id);
      if (!job) return false;
      job.state = error === undefined ? "done" : "failed";
      job.finishedAt = now();
      if (error !== undefined) job.error = error;
      return true;
    },

    jobs(): Partial<Record<HarnessJobKind, HarnessJob>> {
      return Object.fromEntries(HARNESS_JOB_KINDS.flatMap(kind => {
        const job = read(kind);
        return job ? [[kind, { ...job }]] : [];
      }));
    },

    /** Whether a runner that serves this kind is around. */
    runner(kind: HarnessJobKind): { online: boolean; lastSeenAt: number | null } {
      const lastSeenAt = lastClaimAt.get(kind) ?? null;
      return { online: waiterFor(kind) !== undefined || (lastSeenAt !== null && now() - lastSeenAt < RUNNER_ONLINE_MS), lastSeenAt };
    },
  };
}

export type HarnessJobs = ReturnType<typeof createHarnessJobs>;

export const harnessJobs: HarnessJobs = createHarnessJobs();
