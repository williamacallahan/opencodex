/** Levels a storage Worker forwards to the main thread's console. */
export const STORAGE_WORKER_LOG_LEVELS = ["log", "info", "warn", "error"] as const;

type StorageWorkerLogLevel = typeof STORAGE_WORKER_LOG_LEVELS[number];

function isStorageWorkerLogLevel(value: unknown): value is StorageWorkerLogLevel {
  return STORAGE_WORKER_LOG_LEVELS.some(level => level === value);
}

/** Replay one `{ type: "log" }` Worker message on this thread's console; false when it is not one. */
export function replayStorageWorkerLog(message: Record<string, unknown>): boolean {
  if (message.type !== "log") return false;
  if (isStorageWorkerLogLevel(message.level) && typeof message.text === "string") console[message.level](message.text);
  return true;
}
