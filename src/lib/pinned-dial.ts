import type { Agent as HttpAgent, ClientRequest, RequestOptions } from "node:http";
import type { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";

export type PinnedAddress = { address: string; family: number };

/**
 * Bound concurrent cold TLS handshakes strictly below Bun's bun-usockets per-loop
 * low-priority socket cap (5) so post-restart connection bursts drain in FIFO order
 * instead of overflowing into the LIFO low-priority stack.
 */
export const DEFAULT_MAX_CONCURRENT_COLD_TLS_DIALS = 4;

type LookupCallback = (...args: unknown[]) => void;

type CreateSocketCallback = (err: Error | null, socket?: Socket) => void;
type AgentWithCreateSocket = (HttpAgent | HttpsAgent) & {
  createSocket?: (req: ClientRequest, options: RequestOptions, cb: CreateSocketCallback) => void;
};

interface DialWaiter {
  readonly grant: () => void;
}

function toAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  if (signal?.reason !== undefined) return new Error(String(signal.reason));
  return new DOMException("The operation was aborted", "AbortError");
}

/**
 * FIFO semaphore bounding concurrent cold TLS handshakes without holding permits
 * across response streaming or blocking pooled keep-alive socket reuse.
 */
export class ColdTlsDialGate {
  private maxLimit: number;
  private active = 0;
  private readonly waiters = new Set<DialWaiter>();

  constructor(maxConcurrent = DEFAULT_MAX_CONCURRENT_COLD_TLS_DIALS) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new RangeError(`maxConcurrent must be a positive integer, got ${maxConcurrent}`);
    }
    this.maxLimit = maxConcurrent;
  }

  get maxConcurrent(): number {
    return this.maxLimit;
  }

  get inFlightCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.waiters.size;
  }

  setMaxConcurrent(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`maxConcurrent must be a positive integer, got ${limit}`);
    }
    this.maxLimit = limit;
    this.drain();
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.active > 0) this.active -= 1;
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.maxLimit && this.waiters.size > 0) {
      const next = this.waiters.values().next().value;
      if (!next) break;
      this.waiters.delete(next);
      this.active += 1;
      next.grant();
    }
  }

  private grantWithRelease(onGrant: (release: () => void) => void): void {
    const release = this.createRelease();
    try {
      onGrant(release);
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Acquire immediately when below capacity, or enqueue in FIFO order until a permit frees
   * or the caller cancels/aborts. Calling `release` more than once is a no-op.
   */
  acquireSyncOrQueue(
    onGrant: (release: () => void) => void,
    onCancel?: (error?: Error) => void,
    signal?: AbortSignal,
  ): { cancel: (error?: Error) => void } {
    if (signal?.aborted) {
      onCancel?.(toAbortError(signal));
      return { cancel: () => {} };
    }
    if (this.active < this.maxLimit) {
      this.active += 1;
      this.grantWithRelease(onGrant);
      return { cancel: () => {} };
    }

    let settled = false;
    const onSignalAbort = () => cancel(toAbortError(signal));
    const cleanupSignal = () => {
      signal?.removeEventListener("abort", onSignalAbort);
    };
    const waiter: DialWaiter = {
      grant: () => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        this.grantWithRelease(onGrant);
      },
    };
    const cancel = (error?: Error) => {
      if (settled) return;
      settled = true;
      this.waiters.delete(waiter);
      cleanupSignal();
      onCancel?.(error);
    };
    this.waiters.add(waiter);
    signal?.addEventListener("abort", onSignalAbort, { once: true });
    return { cancel };
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      this.acquireSyncOrQueue(
        release => resolve(release),
        error => reject(error ?? toAbortError(signal)),
        signal,
      );
    });
  }
}

/** Process-wide cold TLS dial gate shared across all pinned Node HTTPS transports. */
export const sharedColdTlsDialGate = new ColdTlsDialGate(DEFAULT_MAX_CONCURRENT_COLD_TLS_DIALS);

/** Test-only: adjust or restore the shared cold TLS dial concurrency cap. */
export function setMaxConcurrentColdTlsDialsForTests(limit: number | undefined): void {
  sharedColdTlsDialGate.setMaxConcurrent(limit ?? DEFAULT_MAX_CONCURRENT_COLD_TLS_DIALS);
}

/**
 * Release a cold TLS dial permit once the socket finishes its TLS handshake or terminates,
 * removing sibling listeners so pooled keep-alive sockets carry zero extra handlers.
 */
export function releaseOnTlsHandshakeDone(socket: Socket, release: () => void): () => void {
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    socket.removeListener("secureConnect", releaseOnce);
    socket.removeListener("error", releaseOnce);
    socket.removeListener("close", releaseOnce);
    release();
  };
  if (socket.destroyed || (!socket.connecting && !socket.pending)) {
    releaseOnce();
    return releaseOnce;
  }
  socket.once("secureConnect", releaseOnce);
  socket.once("error", releaseOnce);
  socket.once("close", releaseOnce);
  return releaseOnce;
}

function destroyPinnedIdleSocket(this: Socket): void {
  this.destroy();
}

/** Clear the pooled idle-eviction timer when a socket is checked out for an active request. */
export function clearPinnedIdleSocketTimeout(socket: Socket): void {
  socket.removeListener("timeout", destroyPinnedIdleSocket);
  socket.setTimeout(0);
}

export interface ConfigurePinnedAgentOptions {
  readonly getIdleSocketTimeoutMs: () => number;
  /** When set (HTTPS agents), gates fresh socket establishment through this FIFO semaphore. */
  readonly coldTlsDialGate?: ColdTlsDialGate;
}

/**
 * Configure a pooled HTTP/HTTPS agent with pinned-address pool keys, idle-only keep-alive
 * socket eviction, and optional FIFO cold-TLS handshake concurrency limiting.
 * Reused sockets from `freeSockets` never enter `createSocket` and bypass the cold-dial gate.
 */
export function configurePinnedAgent<T extends HttpAgent | HttpsAgent>(
  agent: T,
  options: ConfigurePinnedAgentOptions,
): T {
  const baseGetName = agent.getName.bind(agent);
  agent.getName = (reqOptions?: Parameters<typeof baseGetName>[0]): string => {
    const pinnedPoolKey = (reqOptions as { _pinnedPoolKey?: string } | undefined)?._pinnedPoolKey ?? "";
    return `${baseGetName(reqOptions)}:${pinnedPoolKey}`;
  };
  agent.on("free", (socket: Socket) => {
    socket.removeListener("timeout", destroyPinnedIdleSocket);
    if (socket.destroyed) return;
    socket.once("timeout", destroyPinnedIdleSocket);
    socket.setTimeout(options.getIdleSocketTimeoutMs());
  });

  const gate = options.coldTlsDialGate;
  const target = agent as AgentWithCreateSocket;
  if (gate && typeof target.createSocket === "function") {
    const origCreateSocket = target.createSocket.bind(agent);
    const queuedCancels = new Set<(error?: Error) => void>();

    target.createSocket = (req: ClientRequest, reqOptions: RequestOptions, cb: CreateSocketCallback): void => {
      const dialSignal = (reqOptions as { _dialSignal?: AbortSignal })._dialSignal;
      const startDial = (release: () => void) => {
        if (req.destroyed || dialSignal?.aborted) {
          release();
          const err = dialSignal?.aborted ? toAbortError(dialSignal) : new Error("Request destroyed before connect");
          queueMicrotask(() => {
            if (req.listenerCount("error") > 0) cb(err);
          });
          return;
        }
        try {
          origCreateSocket(req, reqOptions, (err, socket) => {
            if (err || !socket) {
              release();
              cb(err, socket);
              return;
            }
            releaseOnTlsHandshakeDone(socket, release);
            cb(null, socket);
          });
        } catch (error) {
          release();
          throw error;
        }
      };

      let handle: { cancel: (error?: Error) => void } | undefined;
      let grantedOrCancelled = false;
      let destroyHooked = false;
      const hadOwnDestroy = Object.prototype.hasOwnProperty.call(req, "destroy");
      const origDestroy = req.destroy;
      const restoreDestroy = () => {
        if (!destroyHooked) return;
        destroyHooked = false;
        if (hadOwnDestroy) {
          req.destroy = origDestroy;
        } else {
          delete (req as { destroy?: ClientRequest["destroy"] }).destroy;
        }
      };
      const cancelQueued = (error?: Error) => {
        queuedCancels.delete(cancelQueued);
        restoreDestroy();
        handle?.cancel(error);
      };

      handle = gate.acquireSyncOrQueue(
        release => {
          grantedOrCancelled = true;
          queuedCancels.delete(cancelQueued);
          restoreDestroy();
          startDial(release);
        },
        error => {
          grantedOrCancelled = true;
          queuedCancels.delete(cancelQueued);
          restoreDestroy();
          queueMicrotask(() => {
            if (error !== undefined || req.listenerCount("error") > 0) {
              cb(error ?? new Error("Request destroyed before connect"));
            }
          });
        },
        dialSignal,
      );

      // If `acquireSyncOrQueue` queued the request instead of running synchronously,
      // hook `req.destroy` so timeouts and AbortSignal cancellations evict the waiter immediately.
      if (!grantedOrCancelled) {
        destroyHooked = true;
        queuedCancels.add(cancelQueued);
        req.destroy = function (this: ClientRequest, destroyError?: Error): ClientRequest {
          cancelQueued(destroyError);
          return origDestroy.call(this, destroyError);
        };
      }
    };

    const origAgentDestroy = agent.destroy.bind(agent);
    agent.destroy = (): void => {
      const err = new Error("Agent destroyed before connect");
      for (const cancel of [...queuedCancels]) cancel(err);
      queuedCancels.clear();
      origAgentDestroy();
    };
  }

  return agent;
}

/**
 * Dial options for a connection restricted to addresses the destination policy already
 * validated. `lookup` answers with every validated address and `autoSelectFamily` lets the
 * socket fall back to the next one on a connect failure, so one unreachable family (an IPv6
 * route that refuses) does not fail a request an alternate address could serve. Nothing
 * outside the validated list can be dialed.
 */
export function pinnedDialOptions(addresses: readonly PinnedAddress[]): {
  autoSelectFamily: true;
  lookup: never;
  _pinnedPoolKey: string;
} {
  if (addresses.length === 0) throw new Error("pinned dial requires at least one validated address");
  const answers = addresses.map(({ address, family }) => ({ address, family }));
  const lookup = (_hostname: string, lookupOptions: unknown, callback?: LookupCallback): void => {
    const cb = typeof lookupOptions === "function" ? (lookupOptions as LookupCallback) : callback;
    if (!cb) return;
    const opts = typeof lookupOptions === "function" ? undefined : lookupOptions;
    if (opts && typeof opts === "object" && (opts as { all?: boolean }).all) {
      cb(null, answers.map(answer => ({ ...answer })));
      return;
    }
    cb(null, answers[0]!.address, answers[0]!.family);
  };
  return {
    autoSelectFamily: true,
    lookup: lookup as never,
    _pinnedPoolKey: answers.map(answer => `${answer.address}:${answer.family}`).join(","),
  };
}
