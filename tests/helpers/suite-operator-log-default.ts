import { afterEach, beforeEach, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { format } from "node:util";
import allowlistData from "../fixtures/operator-log-allowlist.json";
import { type ConsoleLevel } from "./captured-console";
import { judgeOperatorLine, operatorLogFamilyOf } from "./operator-log-families";

/**
 * The suite-level default for the operator logs a test provokes without capturing them itself.
 *
 * The product writes its operator log straight to `console`, so a test that drives a failover, a
 * refresh, or a config repair prints that line into the suite output unless it takes the console
 * over (`captured-console.ts`, `operator-log-guard.ts`). This default makes that the rule for every
 * test file instead of a habit per file: it wraps the console once per worker, and a line is then
 * either
 *   - a known operator-log family the running file is listed for in
 *     `tests/fixtures/operator-log-allowlist.json`: counted and not repeated into the run output, or
 *   - anything else (a family the file is not listed for, or a line no family names, such as a
 *     debugging `console.log` left in a test): printed as usual and, when it happens inside a case,
 *     it fails that case.
 *
 * A test that provokes a line on purpose still asserts it with `guardOperatorLogs`: its spy sits on
 * top of this wrapper, takes the line first, and this default never sees it. The product logger is
 * untouched; only the console it writes to is wrapped, and only inside the test process.
 *
 * `OCX_TEST_SHOW_OPERATOR_LOGS=1` lets every known line through for debugging a case.
 * `OCX_TEST_OPERATOR_LOG_RECORD=<file>` appends one JSON record per observed line instead of
 * failing, which `scripts/test-operator-log-allowlist.ts` merges into the allow-list fixture.
 */

const LEVELS: readonly ConsoleLevel[] = ["debug", "log", "info", "warn", "error"];
const showAll = process.env.OCX_TEST_SHOW_OPERATOR_LOGS === "1";
const recordPath = process.env.OCX_TEST_OPERATOR_LOG_RECORD;
const allowlist: Readonly<Record<string, readonly string[]>> = allowlistData;

/** The repository-relative path of the running test file, with forward slashes on every platform. */
function runningTestFile(): string | undefined {
  const path = expect.getState().testPath;
  if (!path) return undefined;
  const marker = "/tests/";
  const normalized = path.replaceAll("\\", "/");
  const at = normalized.lastIndexOf(marker);
  return at === -1 ? undefined : normalized.slice(at + 1);
}

let inCase = false;
const refused: string[] = [];

function record(level: ConsoleLevel, family: string | undefined, line: string, file: string | undefined): void {
  if (!recordPath) return;
  try {
    appendFileSync(recordPath, `${JSON.stringify({ file: file ?? null, level, family: family ?? null, line, inCase })}\n`);
  } catch { /* recording is a maintenance aid; a failed append never changes a test */ }
}

function wrap(level: ConsoleLevel): void {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]): void => {
    const first = format(...args).split("\n", 1)[0] ?? "";
    const file = runningTestFile();
    record(level, operatorLogFamilyOf(first), first, file);
    if (recordPath) return;
    const verdict = judgeOperatorLine(first, { inCase, file, allowlist });
    if (verdict.kind === "print") {
      original(...args);
      if (verdict.refusal) refused.push(`${level}: ${verdict.refusal}`);
    } else if (showAll) original(...args);
  };
}

for (const level of LEVELS) wrap(level);

beforeEach(() => {
  refused.length = 0;
  inCase = true;
});

afterEach(() => {
  inCase = false;
  const lines = refused.splice(0);
  expect(lines, "operator log lines this case printed without a test asserting them; capture them with guardOperatorLogs, or list the family for this file in tests/fixtures/operator-log-allowlist.json").toEqual([]);
});
