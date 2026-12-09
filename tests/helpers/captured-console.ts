import { afterEach, beforeEach, spyOn } from "bun:test";
import { format } from "node:util";

export type ConsoleLevel = "debug" | "log" | "info" | "warn" | "error";

export interface CapturedConsole {
  /** The formatted lines written at one level since capture started. */
  lines(level: ConsoleLevel): string[];
  /** Stop capturing and put the real console methods back. */
  restore(): void;
}

/**
 * Take over the named console levels so a test can assert what the product logged instead of
 * letting it reach the worker's output. The product writes operator logs straight to `console`,
 * so this is the seam a test uses for a warning or error it provokes on purpose.
 */
export function captureConsole(levels: readonly ConsoleLevel[]): CapturedConsole {
  const written = new Map<ConsoleLevel, string[]>();
  const spies = levels.map(level => {
    const lines: string[] = [];
    written.set(level, lines);
    return spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(format(...args)); });
  });
  return {
    lines: level => written.get(level) ?? [],
    restore: () => { for (const spy of spies) spy.mockRestore(); },
  };
}

/**
 * Capture the named levels around every test of the enclosing describe block (or file) and give
 * the lines back through one handle that always reads the current test's capture. Register it at
 * describe scope, before the hooks that start the server under test.
 */
export function captureConsoleEachTest(levels: readonly ConsoleLevel[]): Pick<CapturedConsole, "lines"> {
  let current: CapturedConsole | undefined;
  beforeEach(() => { current = captureConsole(levels); });
  // The lines stay readable after restore so a test's own afterEach can still assert on them.
  afterEach(() => { current?.restore(); });
  return { lines: level => current?.lines(level) ?? [] };
}

/**
 * The always-on stall monitor warns whenever the serving thread is held for 1 s or more. Whether a case does
 * that depends on the runner's load (a 50 MiB relay on Linux, real-server startup on Windows CI), so no case can
 * assert its absence; tests of the monitor itself assert the line directly.
 */
const EVENT_LOOP_STALL = /^\[opencodex\] level=warn event=event_loop\.stall stall_ms=\d+ /;
/** The test harness's own Windows temp-removal holder report (scripts/test-temp-lock.ts), not product output. */
const TEST_TEMP_EBUSY = /^\[test-temp\] first EBUSY on /;

/** The lines no allowed pattern accounts for: assert it is empty so an unexpected warning still fails the test. */
export function unexpectedLines(lines: readonly string[], allowed: readonly RegExp[]): string[] {
  return lines.filter(line => !EVENT_LOOP_STALL.test(line) && !TEST_TEMP_EBUSY.test(line)
    && !allowed.some(pattern => pattern.test(line)));
}
