/**
 * Rebuilds `tests/fixtures/operator-log-allowlist.json`, the per-file list of operator-log families
 * a test file may print without asserting them (see `tests/helpers/suite-operator-log-default.ts`).
 *
 *   OCX_TEST_OPERATOR_LOG_RECORD=/tmp/ocx-logs.jsonl bun run test
 *   bun scripts/test-operator-log-allowlist.ts /tmp/ocx-logs.jsonl            # print the diff
 *   bun scripts/test-operator-log-allowlist.ts /tmp/ocx-logs.jsonl --write    # rewrite the fixture
 *
 * A record names a file and a family; a line no family names is listed separately because it is
 * never allowed: fix the test that prints it. The fixture is merged, never shrunk by a single run,
 * so a line that only a loaded machine provokes keeps its entry. Remove an entry by hand when a
 * file stops printing the family.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface LogRecord {
  file: string | null;
  level: string;
  family: string | null;
  line: string;
  inCase: boolean;
}

const fixturePath = join(import.meta.dir, "..", "tests", "fixtures", "operator-log-allowlist.json");
const [recordPath, ...flags] = process.argv.slice(2);
if (!recordPath) {
  console.error("usage: bun scripts/test-operator-log-allowlist.ts <record.jsonl> [--write]");
  process.exit(2);
}

const current: { [file: string]: string[] } = JSON.parse(readFileSync(fixturePath, "utf8"));
const merged = new Map<string, Set<string>>(Object.entries(current).map(([file, families]) => [file, new Set(families)]));
const unnamed = new Map<string, Map<string, number>>();
let added = 0;

for (const text of readFileSync(recordPath, "utf8").split("\n")) {
  if (!text) continue;
  const entry = JSON.parse(text) as LogRecord;
  const file = entry.file ?? "(outside a test file)";
  if (entry.family === null) {
    const lines = unnamed.get(file) ?? new Map<string, number>();
    lines.set(entry.line, (lines.get(entry.line) ?? 0) + 1);
    unnamed.set(file, lines);
    continue;
  }
  if (entry.file === null) continue;
  const families = merged.get(entry.file) ?? new Set<string>();
  if (!families.has(entry.family)) added += 1;
  families.add(entry.family);
  merged.set(entry.file, families);
}

const next: { [file: string]: string[] } = {};
for (const file of [...merged.keys()].sort()) next[file] = [...(merged.get(file) ?? [])].sort();

for (const [file, lines] of [...unnamed].sort(([a], [b]) => a.localeCompare(b))) {
  for (const [line, count] of lines) console.log(`UNNAMED ${file} x${count}: ${line.slice(0, 160)}`);
}
console.log(`${Object.keys(next).length} files, ${added} new file-family pairs, ${unnamed.size} files print lines no family names`);

if (flags.includes("--write")) {
  // One entry per line keeps the fixture under the repository's line-count ratchet.
  const body = Object.entries(next).map(([file, families]) => `  ${JSON.stringify(file)}: ${JSON.stringify(families)}`).join(",\n");
  writeFileSync(fixturePath, `{\n${body}\n}\n`);
  console.log(`wrote ${fixturePath}`);
}
