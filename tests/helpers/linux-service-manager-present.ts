import { spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";

/**
 * Makes this process read as a Linux host whose systemd user manager answers: `/.dockerenv` is
 * reported absent and every `systemctl` probe succeeds with empty output. Everything else passes
 * through, so a unit file is still found or missing on the real filesystem.
 *
 * Service diagnostics and `platformOps` refuse a container ("unsupported in Docker") and a host
 * without a user manager ("systemd not found") before they reach the paths these tests cover, so
 * the answer would otherwise depend on where the suite runs. The same two probes are masked in
 * `service-status-json.test.ts` for the same reason. A spawned CLI gets this through
 * `linux-service-manager-present-preload.ts`.
 */
export function presentLinuxServiceManager(): () => void {
  const realExists = fs.existsSync;
  const realExecSync = childProcess.execSync;
  const exists = spyOn(fs, "existsSync").mockImplementation(((path: fs.PathLike) =>
    String(path) === "/.dockerenv" ? false : realExists(path)) as never);
  const exec = spyOn(childProcess, "execSync").mockImplementation(((command: string, options?: unknown) =>
    /^systemctl\b/.test(command) ? "" : realExecSync(command, options as never)) as never);
  return () => {
    exec.mockRestore();
    exists.mockRestore();
  };
}
