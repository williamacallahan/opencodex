/**
 * Serving-thread stall log: one `level=warn event=event_loop.stall` line when the event loop
 * could not run a timer for a second or more past its schedule. A blocked serving thread logs
 * nothing while it is blocked, so the gap between two timer ticks is the only record that
 * separates it from a quiet period. Always on: one unref'd timer, no config.
 */

const TICK_MS = 1_000;
const STALL_THRESHOLD_MS = 1_000;
const BYTES_PER_MB = 1024 * 1024;

type EventLoopStallOptions = {
  now?: () => number;
  log?: (line: string) => void;
  /** Arms the repeating tick and returns its canceller. */
  schedule?: (tick: () => void, intervalMs: number) => () => void;
};

function scheduleUnrefInterval(tick: () => void, intervalMs: number): () => void {
  const timer = setInterval(tick, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/** Returns the function that stops the monitor. */
export function startEventLoopStallMonitor(options?: EventLoopStallOptions): () => void {
  const now = options?.now ?? (() => performance.now());
  const log = options?.log ?? ((line: string) => console.warn(line));
  const schedule = options?.schedule ?? scheduleUnrefInterval;
  let lastTickAt = now();
  return schedule(() => {
    const tickAt = now();
    const stallMs = tickAt - lastTickAt - TICK_MS;
    lastTickAt = tickAt;
    if (stallMs < STALL_THRESHOLD_MS) return;
    const memory = process.memoryUsage();
    log(`[opencodex] level=warn event=event_loop.stall stall_ms=${Math.round(stallMs)} rss_mb=${Math.round(memory.rss / BYTES_PER_MB)} heap_used_mb=${Math.round(memory.heapUsed / BYTES_PER_MB)}`);
  }, TICK_MS);
}
