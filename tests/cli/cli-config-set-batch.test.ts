import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleConfigCommand } from "../../src/cli/config-command";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const dirs: string[] = [];
let prevHome: string | undefined;

function freshHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-cfg-batch-"));
  dirs.push(dir);
  prevHome ??= process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = dir;
  writeFileSync(join(dir, "config.json"), "{}\n");
  return dir;
}

afterEach(() => {
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  prevHome = undefined;
  for (const dir of dirs.splice(0)) removeTreeWithRetry(dir);
});

describe("ocx config set multi-pair batching", () => {
  test("applies multiple path/value pairs in one commit and skips rewriting when unchanged", async () => {
    const dir = freshHome();
    const out: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { out.push(args.map(String).join(" ")); };
    try {
      const code1 = await handleConfigCommand(["set", "port", "4242", "hostname", "127.0.0.1", "--json"]);
      expect(code1).toBe(0);
      const parsed1 = JSON.parse(out.at(-1)!);
      expect(parsed1.ok).toBe(true);
      expect(parsed1.updates).toEqual([
        { path: "port", value: 4242 },
        { path: "hostname", value: "127.0.0.1" },
      ]);
      const configPath = join(dir, "config.json");
      const saved = JSON.parse(readFileSync(configPath, "utf8"));
      expect(saved.port).toBe(4242);
      expect(saved.hostname).toBe("127.0.0.1");
      const mtime1 = statSync(configPath).mtimeMs;

      await Bun.sleep(20);
      const code2 = await handleConfigCommand(["set", "port", "4242", "hostname", "127.0.0.1", "--json"]);
      expect(code2).toBe(0);
      expect(statSync(configPath).mtimeMs).toBe(mtime1);
    } finally {
      console.log = origLog;
    }
  });

  test("rejects odd argument counts for multi-pair config set", async () => {
    freshHome();
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => { errs.push(args.map(String).join(" ")); };
    try {
      const code = await handleConfigCommand(["set", "port", "4242", "hostname"]);
      expect(code).not.toBe(0);
      expect(errs.join("\n")).toContain("pairs");
    } finally {
      console.error = origErr;
    }
  });
});
