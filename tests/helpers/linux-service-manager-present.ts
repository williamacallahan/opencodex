import { spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";

const READ_ONLY_SYSTEMCTL = /^systemctl(?: --user)? (?:--version|show-environment|is-enabled\b|is-active\b)/;

/**
 * Makes this process read as a Linux host whose systemd user manager answers: `/.dockerenv` is
 * reported absent and the read-only `systemctl` probes (`--version`, `show-environment`, `is-enabled`,
 * `is-active`) succeed with empty output. Any other `systemctl` call throws, so a fixture can never start,
 * stop or enable a real unit. Everything else passes through, so a unit file is still found or missing on
 * the real filesystem. The returned function restores the spies and `XDG_RUNTIME_DIR`, which `isSystemd()`
 * may seed.
 *
 * Service diagnostics and `platformOps` refuse a container ("unsupported in Docker") and a host
 * without a user manager ("systemd not found") before they reach the paths these tests cover, so
 * the answer would otherwise depend on where the suite runs. The same two probes are masked in
 * `service-status-json.test.ts` for the same reason. A spawned CLI gets this through
 * `linux-service-manager-present-preload.ts`.
 */
export function presentLinuxServiceManager(): () => void {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  const realExists = fs.existsSync;
  const realExecSync = childProcess.execSync;
  const exists = spyOn(fs, "existsSync").mockImplementation(((path: fs.PathLike) =>
    String(path) === "/.dockerenv" ? false : realExists(path)) as never);
  const exec = spyOn(childProcess, "execSync").mockImplementation(((command: string, options?: unknown) =>
    {
      if (!/^systemctl\b/.test(command)) return realExecSync(command, options as never);
      if (!READ_ONLY_SYSTEMCTL.test(command)) throw new Error(`unexpected service-manager call under the fixture: ${command}`);
      return "";
    }) as never);
  return () => {
    exec.mockRestore();
    exists.mockRestore();
    if (runtimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = runtimeDir;
  };
}
