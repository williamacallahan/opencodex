import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { protectedHomeForTests } from "../../src/lib/test-home-guard";
import { getDefaultConfig, loadConfig } from "../../src/config";
import { pruneStaleInvalidConfigBackups } from "../../src/config/salvage";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let savedHome: string | undefined;
let testDir = "";

beforeEach(() => {
  savedHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-config-non-object-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = savedHome;
  if (testDir && existsSync(testDir)) removeTreeWithRetry(testDir);
  testDir = "";
});

test.each([
  ["number", "123"],
  ["boolean", "true"],
  ["string", JSON.stringify("not-an-object")],
  ["array", "[]"],
  ["null", "null"],
])("backs up a top-level %s instead of repairing it", (_kind, raw) => {
  const configPath = join(testDir, "config.json");
  writeFileSync(configPath, raw);
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});

  try {
    expect(loadConfig()).toEqual(getDefaultConfig());
    const backups = readdirSync(testDir).filter(name => name.startsWith("config.json.invalid-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(testDir, backups[0]), "utf-8")).toBe(raw);
    expect(readFileSync(configPath, "utf-8")).toBe(raw);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Could not load opencodex config"));
  } finally {
    errorSpy.mockRestore();
  }
});

test("prunes stale and excess config.json.invalid-* backups while keeping active config and .bak", () => {
  const configPath = join(testDir, "config.json");
  const bakPath = join(testDir, "config.json.bak");
  writeFileSync(configPath, "{}");
  writeFileSync(bakPath, "{}");

  const now = 2_000_000_000_000;
  const names = [
    { name: "config.json.invalid-oldest", ageMs: 20_000 },
    { name: "config.json.invalid-old", ageMs: 5_000 },
    { name: "config.json.invalid-mid", ageMs: 500 },
    { name: "config.json.invalid-newest", ageMs: 100 },
  ];
  for (const entry of names) {
    const file = join(testDir, entry.name);
    writeFileSync(file, "{}");
    const mtime = new Date(now - entry.ageMs);
    utimesSync(file, mtime, mtime);
  }

  const removed = pruneStaleInvalidConfigBackups(configPath, { maxKeep: 2, maxAgeMs: 1_000, now });
  expect(removed).toBe(2);
  expect(readdirSync(testDir).filter(name => name.startsWith("config.json.invalid-")).sort()).toEqual([
    "config.json.invalid-mid",
    "config.json.invalid-newest",
  ]);
  expect(existsSync(configPath)).toBe(true);
  expect(existsSync(bakPath)).toBe(true);
});

test("pruneStaleInvalidConfigBackups refuses the real OpenCodex home under test", () => {
  expect(() => pruneStaleInvalidConfigBackups(join(protectedHomeForTests(), "config.json"))).toThrow(
    "refusing to write the real OpenCodex home",
  );
});
