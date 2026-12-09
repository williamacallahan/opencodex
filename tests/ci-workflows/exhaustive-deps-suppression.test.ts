import { describe, expect, test } from "bun:test";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../helpers/repo-root";

// Moved byte for byte from ci-workflows.test.ts to keep that file under its size cap.
const root = pathToFileURL(repoRoot() + "/");

async function readText(path: string): Promise<string> {
  return await Bun.file(new URL(path, root)).text();
}

describe("gui exhaustive-deps stays enforced everywhere", () => {
  // Models.tsx used to be the one file where both gates (oxlint and react-doctor) had
  // exhaustive-deps switched off by config. The page was split into hooks and components whose
  // dependency lists are real, so nothing may be exempt any more.

  test("no oxlint override turns exhaustive-deps off for any file", async () => {
    const oxlintrc = JSON.parse(await readText("gui/.oxlintrc.json")) as {
      rules?: Record<string, unknown>;
      overrides?: Array<{ files?: string[]; rules?: Record<string, unknown> }>;
    };
    const ruleSets = [oxlintrc.rules ?? {}, ...(oxlintrc.overrides ?? []).map(entry => entry.rules ?? {})];
    const exhaustiveDeps = ruleSets.flatMap(rules => Object.entries(rules))
      .filter(([id]) => id === "react/exhaustive-deps" || id === "react-hooks/exhaustive-deps");

    // The base override must keep the rule on; any other override must not mention it at all.
    expect(exhaustiveDeps).toEqual([["react/exhaustive-deps", "warn"]]);
    expect((oxlintrc.overrides ?? []).some(entry => (entry.files ?? []).includes("src/pages/Models.tsx"))).toBe(false);
  });

  test("react-doctor neither turns the rule off nor ignores a file for it", async () => {
    const config = JSON.parse(await readText("gui/doctor.config.json")) as {
      blocking?: string;
      ignore?: { overrides?: Array<{ files?: string[]; rules?: string[] }> };
      rules?: Record<string, unknown>;
    };

    expect(config.rules).not.toHaveProperty("react-doctor/exhaustive-deps");
    expect(config.rules).not.toHaveProperty("react-hooks/exhaustive-deps");
    for (const entry of config.ignore?.overrides ?? []) {
      expect(entry.rules ?? []).not.toContain("react-hooks/exhaustive-deps");
      expect(entry.rules ?? []).not.toContain("react-doctor/exhaustive-deps");
    }

    // blocking must stay at warning; flipping it to error would hide the next finding
    // instead of this one. scripts/doctor-gui-if-changed.ts documents that contract.
    expect(config.blocking).toBe("warning");
  });

  test("no Models page source file carries an exhaustive-deps disable comment", async () => {
    const offenders: string[] = [];
    for await (const path of new Bun.Glob("gui/src/{pages,components}/{Models,Model,use-model}*.{ts,tsx}").scan({ cwd: repoRoot() })) {
      const text = await readText(path);
      if (/(?:eslint|oxlint|react-doctor)-disable[^\n]*exhaustive-deps/.test(text)) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });
});
