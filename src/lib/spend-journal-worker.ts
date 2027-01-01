import { SpendJournalFileWriter } from "./spend-journal-io";

export type SpendJournalWorkerRequest =
  | { id: number; op: "appendLines"; path: string; lines: readonly string[] }
  | { id: number; op: "rewrite"; path: string; lines: readonly string[] }
  | { id: number; op: "close"; path?: string }
  | { id: number; op: "setTestHold"; buffer: SharedArrayBuffer | null };

type CommandOf<T> = T extends { id: number } ? Omit<T, "id"> : never;
export type SpendJournalWorkerCommand = CommandOf<SpendJournalWorkerRequest>;

export type SpendJournalWorkerReply =
  | { id: number; ok: true; durationMs?: number }
  | { id: number; ok: false; durationMs?: number; error: string };

declare const self: Worker;

const SPEND_JOURNAL_STAT_RECHECK_MS = 1_000;
const TEST_HOLD_TIMEOUT_MS = 15_000;

let activeWriter: SpendJournalFileWriter | null = null;
let testHoldView: Int32Array | null = null;

function maybeWaitTestHold(): void {
  if (!testHoldView) return;
  if (Atomics.load(testHoldView, 0) === 1) {
    Atomics.wait(testHoldView, 0, 1, TEST_HOLD_TIMEOUT_MS);
  }
}

function writerFor(path: string): SpendJournalFileWriter {
  if (activeWriter?.path === path) return activeWriter;
  activeWriter?.close();
  activeWriter = new SpendJournalFileWriter(path, SPEND_JOURNAL_STAT_RECHECK_MS);
  return activeWriter;
}

function closeActiveWriter(path?: string): void {
  if (!activeWriter) return;
  if (path !== undefined && activeWriter.path !== path) return;
  activeWriter.close();
  activeWriter = null;
}

function handleRequest(request: SpendJournalWorkerRequest): SpendJournalWorkerReply {
  if (request.op === "setTestHold") {
    testHoldView = request.buffer ? new Int32Array(request.buffer) : null;
    return { id: request.id, ok: true };
  }
  if (request.op === "close") {
    closeActiveWriter(request.path);
    return { id: request.id, ok: true };
  }
  const startedAt = performance.now();
  try {
    const writer = writerFor(request.path);
    if (request.op === "appendLines") {
      writer.appendLines(request.lines, maybeWaitTestHold);
    } else {
      writer.rewrite(request.lines, maybeWaitTestHold);
    }
    return { id: request.id, ok: true, durationMs: performance.now() - startedAt };
  } catch (error) {
    return {
      id: request.id,
      ok: false,
      durationMs: performance.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// Single thread owns observe-only spend-journal writes so messages apply in FIFO arrival order.
self.onmessage = (event: MessageEvent<SpendJournalWorkerRequest>) => {
  const request = event.data;
  let reply: SpendJournalWorkerReply;
  try {
    reply = handleRequest(request);
  } catch (error) {
    reply = {
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  self.postMessage(reply);
};
