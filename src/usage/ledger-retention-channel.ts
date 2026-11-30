/**
 * The serving thread's side of one trim worker: one command at a time, and a terminal state that is
 * observed rather than assumed. A worker that errors, exits or never replies settles the pending
 * command, and `stop` returns only once the thread's exit has been seen, because the spend lease
 * reference is held until then.
 */
import type { RetentionReply, RetentionRequest } from "./ledger-retention-protocol";

export class WorkerTimeoutError extends Error {
  constructor() {
    super("the trim worker did not reply in time");
    this.name = "WorkerTimeoutError";
  }
}

export class WorkerChannel {
  private pending: { resolve: (reply: RetentionReply) => void; reject: (error: Error) => void } | null = null;
  private readonly exited: Promise<void>;

  constructor(private readonly worker: Worker) {
    let markExited!: () => void;
    this.exited = new Promise(resolve => { markExited = resolve; });
    worker.addEventListener("message", (event: MessageEvent<RetentionReply>) => this.settle(pending => pending.resolve(event.data)));
    worker.addEventListener("error", (event: Event) => this.settle(pending => pending.reject(new Error((event as ErrorEvent).message || "the trim worker failed"))));
    worker.addEventListener("close", () => {
      this.settle(pending => pending.reject(new Error("the trim worker exited")));
      markExited();
    }, { once: true });
  }

  private settle(act: (pending: NonNullable<WorkerChannel["pending"]>) => void): void {
    const pending = this.pending;
    this.pending = null;
    if (pending) act(pending);
  }

  /** Posts synchronously, so a caller inside a cutover turn does not yield before the command is sent. Rejects after `timeoutMs`. */
  request(command: RetentionRequest, timeoutMs: number): Promise<RetentionReply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.settle(pending => pending.reject(new WorkerTimeoutError())), timeoutMs);
      this.pending = { resolve: reply => { clearTimeout(timer); resolve(reply); }, reject: error => { clearTimeout(timer); reject(error); } };
      try {
        this.worker.postMessage(command);
      } catch (error) {
        this.settle(pending => pending.reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
  }

  /** Terminate the thread and wait for its exit. */
  async stop(): Promise<void> {
    try { this.worker.terminate(); } catch { /* already gone */ }
    await this.exited;
  }
}
