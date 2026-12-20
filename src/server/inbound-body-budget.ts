import { DEFAULT_CONCURRENT_INBOUND_BODY_BYTES, resolveConcurrentInboundBodyLimitBytes } from "../lib/inbound-body-policy";
export { DEFAULT_CONCURRENT_INBOUND_BODY_BYTES, MAX_CONCURRENT_INBOUND_BODY_BYTES } from "../lib/inbound-body-policy";
export const MAX_QUEUED_INBOUND_BODIES = 32;
export const INBOUND_BODY_QUEUE_TIMEOUT_MS = 120_000;

export interface InboundBodyLease {
  /** Monotonic grant time, before the awaiting request gets another turn. */
  readonly grantedAt: number;
  /** Return unused allowance after the bounded reader measures the accepted body. */
  shrink(bytes: number): void;
  /** Return the remaining charge exactly once when the HTTP owner settles. */
  release(): void;
}

/** FIFO admission whose bounded waiters neither read uploads nor own reservations. */
export function createInboundBodyBudget(capacity: number, maxQueued = MAX_QUEUED_INBOUND_BODIES) {
  if (!Number.isSafeInteger(capacity) || capacity <= 0
    || !Number.isSafeInteger(maxQueued) || maxQueued < 0) {
    throw new RangeError("Invalid inbound body budget");
  }
  let reservedBytes = 0;
  let activeLeases = 0;
  let rejectedRequests = 0;
  let queuedBytes = 0;
  let waitingWireBytes = 0;
  // Set iteration preserves arrival order; cancellation removes the exact waiter without scanning.
  const pending = new Set<{ bytes: number; admit(): void; cancel(): void }>();
  const drain = (): void => {
    for (const entry of pending) {
      if (entry.bytes > capacity - reservedBytes) break;
      entry.admit();
    }
  };
  /** Charge an allowance and give its HTTP owner an idempotent release handle. */
  const grant = (bytes: number): InboundBodyLease => {
    let held = bytes;
    let released = false;
    reservedBytes += held;
    activeLeases++;
    return {
      grantedAt: performance.now(),
      /** Never increase a reservation or accept an invalid measurement. */
      shrink(measured) {
        if (released || !Number.isFinite(measured) || measured < 0) return;
        const next = Math.min(held, Math.max(1, Math.ceil(measured)));
        reservedBytes -= held - next;
        held = next;
        drain();
      },
      /** Free only this lease, including when EOF and cancellation race. */
      release() {
        if (released) return;
        released = true;
        reservedBytes -= held;
        activeLeases--;
        drain();
      },
    };
  };
  return {
    /** Report the current shared allowance without confusing it with measured charges. */
    capacity: () => capacity,
    /** Startup configuration changes the same owner; existing leases and FIFO waiters survive. */
    setCapacity(bytes: number): void {
      if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new RangeError("Invalid inbound body capacity");
      capacity = bytes;
      drain();
    },
    /** Observe counters without exposing request bodies or identities. */
    snapshot: () => ({ reservedBytes, activeLeases, queuedRequests: pending.size }),
    /** Immediately reject queued waiters (without touching active leases) so shutdown drain never waits behind them. */
    abortQueuedWaiters(): number {
      const waiters = [...pending];
      for (const entry of waiters) {
        if (!pending.has(entry)) continue;
        entry.cancel();
      }
      return waiters.length;
    },
    queueBytes: () => ({ queuedBytes, waitingWireBytes }),
    /** Cumulative count of admissions rejected for capacity or queue timeout. */
    rejectedCount: () => rejectedRequests,
    /** Wait for an entire upload allowance; null preserves the caller's overload response. */
    acquire(bytes: number, signal: AbortSignal, waitMs = INBOUND_BODY_QUEUE_TIMEOUT_MS, wireBytes = 0): Promise<InboundBodyLease | null> {
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > capacity) {
        return Promise.reject(new RangeError("Invalid inbound body reservation"));
      }
      if (signal.aborted) return Promise.reject(signal.reason);
      if (!pending.size && bytes <= capacity - reservedBytes) return Promise.resolve(grant(bytes));
      if (pending.size >= maxQueued || !Number.isFinite(waitMs) || waitMs <= 0) {
        rejectedRequests += 1;
        return Promise.resolve(null);
      }
      return new Promise<InboundBodyLease | null>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;
        /** Detach every waiter resource before admitting, timing out, or rejecting it. */
        const cleanup = (): void => {
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          pending.delete(entry);
          queuedBytes -= bytes;
          waitingWireBytes -= wireBytes;
        };
        /** A cancelled head must not strand a smaller eligible follower. */
        const onAbort = (): void => {
          if (settled) return;
          cleanup();
          reject(signal.reason);
          drain();
        };
        const entry = { bytes,
          /** Transfer a queued caller to a charged lease once, before resolving it. */
          admit() {
            if (settled) return;
            cleanup();
            resolve(grant(bytes));
          },
          /** Immediately release a queued waiter during shutdown drain without granting a lease. */
          cancel() {
            if (settled) return;
            cleanup();
            rejectedRequests += 1;
            resolve(null);
          },
        };
        pending.add(entry);
        queuedBytes += bytes;
        waitingWireBytes += wireBytes;
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          if (settled) return;
          cleanup();
          rejectedRequests += 1;
          resolve(null);
          drain();
        }, Math.min(waitMs, INBOUND_BODY_QUEUE_TIMEOUT_MS));
        if (signal.aborted) onAbort();
      });
    },
  };
}

export type InboundBodyBudget = ReturnType<typeof createInboundBodyBudget>;
export const inboundBodyBudget = createInboundBodyBudget(DEFAULT_CONCURRENT_INBOUND_BODY_BYTES);
const requestLeases = new WeakMap<Request, InboundBodyLease>();
const admittedHttpBodies = new WeakSet<Request>();

/** Mark the original body immediately before its admitted HTTP handler runs. */
export function markAdmittedHttpBody(req: Request): void {
  if (req.body) admittedHttpBodies.add(req);
}

/** A rewritten or in-memory body is not another upload, even inside the same turn. */
export function takeAdmittedHttpBody(req: Request): boolean {
  return admittedHttpBodies.delete(req);
}

/** Adopt one startup policy for every listener without resetting live accounting. */
export function configureInboundBodyBudget(configured?: number): void {
  inboundBodyBudget.setCapacity(resolveConcurrentInboundBodyLimitBytes(configured));
}

/** Connect only the admitted HTTP request to its bounded reader; internal reads own no lease. */
export function bindInboundBodyLease(req: Request, lease: InboundBodyLease): () => void {
  requestLeases.set(req, lease);
  return () => { if (requestLeases.get(req) === lease) requestLeases.delete(req); };
}

/** Only an accepted, measured body can replace an HTTP owner's upload allowance. */
export function updateInboundBodyReservation(req: Request, bytes: number): void {
  requestLeases.get(req)?.shrink(bytes);
}
