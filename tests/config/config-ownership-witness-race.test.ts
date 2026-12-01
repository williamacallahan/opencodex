import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeConfigOwnership, setWitnessReadHookForTests } from "../../src/lib/config-ownership";
import { repoPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const modulePath = repoPath("src/lib/config-ownership.ts");
const dirs: string[] = [];

afterEach(() => {
  setWitnessReadHookForTests(undefined);
  for (const dir of dirs.splice(0)) removeTreeWithRetry(dir);
});

/** What another process does when it starts on an empty home: publish the manifest and owner marker. */
function publishOwnershipFromAnotherProcess(dir: string): void {
  const script = `import { initializeConfigOwnership } from ${JSON.stringify(modulePath)};\n`
    + `process.exit(initializeConfigOwnership(${JSON.stringify(dir)}) ? 0 : 2);`;
  const result = Bun.spawnSync([process.execPath, "-e", script], { stderr: "inherit" });
  expect(result.exitCode).toBe(0);
}

describe("config ownership witness", () => {
  test("a manifest published after the home was found populated makes the home owned", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-ownership-witness-"));
    dirs.push(dir);
    const legacy = join(dir, "legacy.json");
    writeFileSync(legacy, "{}");
    // The other process claims the home while it looks empty to it, after this one listed it.
    setWitnessReadHookForTests(() => {
      setWitnessReadHookForTests(undefined);
      rmSync(legacy);
      publishOwnershipFromAnotherProcess(dir);
      writeFileSync(legacy, "{}");
    });
    expect(initializeConfigOwnership(dir)).toBe(true);
  });
});
