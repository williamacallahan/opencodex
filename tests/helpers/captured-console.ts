import { afterEach, beforeEach, spyOn } from "bun:test";
import { format } from "node:util";
import { EVENT_LOOP_STALL } from "./operator-log-families";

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
 * A pattern limits capture to matching lines. Other lines still reach the suite log guard.
 */
export function captureConsole(levels: readonly ConsoleLevel[], matching?: RegExp): CapturedConsole {
  const written = new Map<ConsoleLevel, string[]>();
  const spies = levels.map(level => {
    const original = console[level].bind(console);
    const lines: string[] = [];
    written.set(level, lines);
    return spyOn(console, level).mockImplementation((...args: unknown[]) => {
      const line = format(...args);
      if (matching && !matching.test(line)) original(...args);
      else lines.push(line);
    });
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
export function captureConsoleEachTest(
  levels: readonly ConsoleLevel[],
  matching?: RegExp,
): Pick<CapturedConsole, "lines"> {
  let current: CapturedConsole | undefined;
  beforeEach(() => { current = captureConsole(levels, matching); });
  // The lines stay readable after restore so a test's own afterEach can still assert on them.
  afterEach(() => { current?.restore(); });
  return { lines: level => current?.lines(level) ?? [] };
}

/** The test harness's own Windows temp-removal holder report (scripts/test-temp-lock.ts), not product output. */
const TEST_TEMP_EBUSY = /^\[test-temp\] first EBUSY on /;

/** The lines no allowed pattern accounts for: assert it is empty so an unexpected warning still fails the test. */
export function unexpectedLines(lines: readonly string[], allowed: readonly RegExp[]): string[] {
  return lines.filter(line => !EVENT_LOOP_STALL.test(line) && !TEST_TEMP_EBUSY.test(line)
    && !allowed.some(pattern => pattern.test(line)));
}
