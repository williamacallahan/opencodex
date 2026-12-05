import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexLaunchProjectAliasIsOwned } from "../../src/cli/codex-launch-ownership";
import { codexTokenWithheldDiagnostic, type CodexTokenRefusal } from "../../src/cli/codex-launch-diagnostics";
import { setTrustedWindowsElevationExecutablesForTests } from "../../src/lib/windows-elevation";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// The Windows ownership probe is one PowerShell run with a fixed 5 s deadline. Its failure modes must stay
// distinguishable to the user, because "the probe was slow" and "the path is not owned" need different action.
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const roots: string[] = [];

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  setTrustedWindowsElevationExecutablesForTests(null);
  for (const root of roots.splice(0)) removeTreeWithRetry(root);
});

function probe(result: { exitCode: number | null; success: boolean; exitedDueToTimeout?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "ocx-ownership-probe-"));
  roots.push(root);
  const target = join(root, "config.toml");
  writeFileSync(target, "");
  Object.defineProperty(process, "platform", { value: "win32" });
  setTrustedWindowsElevationExecutablesForTests({ powershell: join(root, "powershell.exe") });
  const spawn = spyOn(Bun, "spawnSync").mockImplementation((() => result) as unknown as typeof Bun.spawnSync);
  const reasons: CodexTokenRefusal[] = [];
  try {
    const owned = codexLaunchProjectAliasIsOwned(target, reason => reasons.push(reason));
    const options = spawn.mock.calls[0]![1] as { timeout: number };
    return { owned, reasons, deadline: options.timeout };
  } finally { spawn.mockRestore(); }
}

describe("Windows ownership probe outcomes", () => {
  test("a deadline expiry reports a timeout and keeps the 5 second deadline", () => {
    const outcome = probe({ exitCode: null, success: false, exitedDueToTimeout: true });
    expect(outcome).toEqual({ owned: false, reasons: ["ownershipTimeout"], deadline: 5_000 });
    expect(codexTokenWithheldDiagnostic("ownershipTimeout")).toContain("ownership check timed out");
    expect(codexTokenWithheldDiagnostic("ownershipTimeout")).not.toContain("unaudited");
  });

  test("an abnormal exit reports that the check could not run, not that the path is unowned", () => {
    expect(probe({ exitCode: null, success: false })).toMatchObject({ owned: false, reasons: ["ownershipFailed"] });
    expect(probe({ exitCode: 4294967295, success: false })).toMatchObject({ owned: false, reasons: ["ownershipFailed"] });
  });

  test("the script's own refusal verdicts leave the caller's own reason in place", () => {
    // Exit 2 is what a path chain writable by another principal returns outside namespace mode.
    for (const exitCode of [1, 2, 3]) {
      expect(probe({ exitCode, success: false })).toMatchObject({ owned: false, reasons: [] });
    }
  });

  test("exit 0 is owned", () => {
    expect(probe({ exitCode: 0, success: true })).toMatchObject({ owned: true, reasons: [] });
  });
});
