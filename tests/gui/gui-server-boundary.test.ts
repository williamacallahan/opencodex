import { afterEach, describe, expect, test } from "bun:test";
import { builtinModules } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { repoRoot } from "../helpers/repo-root";

/**
 * The GUI is type-checked and bundled for the browser (`cd gui && bun run build`, which the hub
 * image runs), so every module it reaches in `../src` must be browser-safe. Root `tsc -p .` and
 * the server tests cannot see this: a type-only import from a GUI-reachable module into a server
 * module (quota-window-conflict -> quota-history -> quota-store) pulled `node:fs`, Bun, and
 * `src/lib/windows-*.ts` into the GUI compile and broke the image build while everything else
 * stayed green. Type-only imports are followed on purpose: they are erased at runtime but not by
 * the GUI type check.
 */

/** Server-only trees the GUI must never reach, whatever those files import. */
const SERVER_ONLY_DIRS = ["src/server/", "src/cli/", "src/lab/"] as const;
const NODE_BUILTINS = new Set(builtinModules.map(name => name.replace(/^node:/, "").split("/")[0]!));

const SPECIFIER_RE = /\b(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

function specifiersOf(source: string): string[] {
  const specs: string[] = [];
  for (const match of stripComments(source).matchAll(SPECIFIER_RE)) specs.push((match[1] ?? match[2] ?? match[3] ?? match[4])!);
  return specs;
}

/** The reason a module cannot run or type-check in the browser, or null when it is browser-safe. */
function serverOnlyReason(source: string): string | null {
  for (const spec of specifiersOf(source)) {
    if (spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun") return `imports ${spec}`;
    if (NODE_BUILTINS.has(spec.split("/")[0]!)) return `imports node builtin ${spec}`;
  }
  if (/(^|[^\w.$])Bun\s*\./.test(stripComments(source))) return "uses the Bun global";
  return null;
}

function resolveSpecifier(spec: string, fromFile: string, root: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = join(root, "gui", "src", spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(fromFile), spec);
  else return null;
  const bare = base.replace(/\.(?:js|jsx)$/, "");
  for (const candidate of [base, ...[".ts", ".tsx", ".d.ts"].map(ext => bare + ext), join(base, "index.ts"), join(base, "index.tsx")]) {
    if (/\.(?:tsx?|mts)$/.test(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

function walkSources(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkSources(path, found);
    else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name)) found.push(path);
  }
  return found;
}

/** Every chain from `gui/src` into a server-only module under `root`, spelled with repo-relative paths. */
export function guiServerOnlyChains(root: string): string[] {
  const guiSrc = join(root, "gui", "src");
  const toRel = (path: string) => relative(root, path).replaceAll("\\", "/");
  const previous = new Map<string, string | null>();
  const queue: string[] = [];
  for (const entry of walkSources(guiSrc)) {
    previous.set(entry, null);
    queue.push(entry);
  }
  const chains: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const spec of specifiersOf(readFileSync(current, "utf8"))) {
      const next = resolveSpecifier(spec, current, root);
      if (!next || previous.has(next)) continue;
      previous.set(next, current);
      const rel = toRel(next);
      if (rel.startsWith("gui/")) {
        queue.push(next);
        continue;
      }
      const reason = SERVER_ONLY_DIRS.some(dir => rel.startsWith(dir)) ? "is in a server-only directory" : serverOnlyReason(readFileSync(next, "utf8"));
      if (reason) {
        const chain: string[] = [];
        for (let node: string | null = next; node; node = previous.get(node) ?? null) chain.push(toRel(node));
        chains.push(`${chain.reverse().join(" -> ")} (${rel} ${reason})`);
        continue;
      }
      queue.push(next);
    }
  }
  return chains;
}

describe("GUI reaches no server-only module", () => {
  test("gui/src imports nothing server-only, type-only imports included", () => {
    expect(guiServerOnlyChains(repoRoot())).toEqual([]);
  });

  describe("scanner on a scratch tree", () => {
    const scratch: string[] = [];
    afterEach(() => {
      for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    function tree(files: Record<string, string>): string {
      const root = mkdtempSync(join(tmpdir(), "gui-server-boundary-"));
      scratch.push(root);
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      return root;
    }

    test("reports the pre-fix quota chain: a type-only import reaching a node:fs module", () => {
      const root = tree({
        "gui/src/page.ts": 'import { parse } from "../../src/codex/conflict";\nexport const x = parse;\n',
        "src/codex/conflict.ts": 'import { history } from "./history";\nexport const parse = history;\n',
        "src/codex/history.ts": 'import type { SampleRow } from "./store";\nexport const history = (row: SampleRow) => row;\n',
        "src/codex/store.ts": 'import { readFileSync } from "node:fs";\nexport interface SampleRow { id: string }\nexport const load = readFileSync;\n',
      });
      expect(guiServerOnlyChains(root)).toEqual([
        "gui/src/page.ts -> src/codex/conflict.ts -> src/codex/history.ts -> src/codex/store.ts (src/codex/store.ts imports node:fs)",
      ]);
    });

    test("passes once the type lives in a dependency-free module", () => {
      const root = tree({
        "gui/src/page.ts": 'import { parse } from "../../src/codex/conflict";\nexport const x = parse;\n',
        "src/codex/conflict.ts": 'import { history } from "./history";\nexport const parse = history;\n',
        "src/codex/history.ts": 'import type { SampleRow } from "./sample-types";\nexport const history = (row: SampleRow) => row;\n',
        "src/codex/sample-types.ts": "export interface SampleRow { id: string }\n",
        "src/codex/store.ts": 'import { readFileSync } from "node:fs";\nexport const load = readFileSync;\n',
      });
      expect(guiServerOnlyChains(root)).toEqual([]);
    });

    test("reports a Bun global and a server-only directory", () => {
      const root = tree({
        "gui/src/a.ts": 'import { f } from "../../src/lib/uses-bun";\nimport type { S } from "../../src/server/shape";\nexport { f };\n',
        "src/lib/uses-bun.ts": "export const f = () => Bun.env.HOME;\n",
        "src/server/shape.ts": "export interface S { a: 1 }\n",
      });
      expect(guiServerOnlyChains(root).sort()).toEqual([
        "gui/src/a.ts -> src/lib/uses-bun.ts (src/lib/uses-bun.ts uses the Bun global)",
        "gui/src/a.ts -> src/server/shape.ts (src/server/shape.ts is in a server-only directory)",
      ]);
    });
  });
});
