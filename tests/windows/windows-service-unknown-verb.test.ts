import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as realLock from "../../src/lib/windows-service-mutation-lock";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * On Windows every service verb runs inside the per-user mutation lock. An unknown verb must be refused before
 * it, so a typo neither waits on a lock another process holds nor creates lock files. The lock module is wrapped
 * to use a scratch path and to count entries; everything else is the real command.
 */
let root: string;
let lockPath: string;
let entered: number;
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const noHardening = { hardenDirectory: () => {}, hardenFile: () => {} };

// Captured before the mock: the module namespace is a live binding that mock.module repoints at the wrapper.
const realWithLock = realLock.withWindowsServiceMutationLock;
const BusyError = realLock.WindowsServiceMutationBusyError;
const realExports = { ...realLock };
mock.module("../../src/lib/windows-service-mutation-lock", () => ({
  ...realExports,
  withWindowsServiceMutationLock: <T,>(operation: () => Promise<T>) => {
    entered += 1;
    return realWithLock(operation, { lockPath, ...noHardening });
  },
}));
const { serviceCommand } = await import("../../src/service/cli");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-service-verb-"));
  lockPath = join(root, "lock-dir", "windows-service-mutation.sqlite");
  entered = 0;
  process.exitCode = undefined;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  process.exitCode = undefined;
  removeTreeWithRetry(root);
});

test("an unknown verb prints usage without entering the lock or creating lock files", async () => {
  const errors: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  try {
    await serviceCommand("nope");
  } finally { spy.mockRestore(); }
  expect(errors.join("\n")).toContain("Usage: ocx service [install|repair|restart|start|stop|status|uninstall|remove|claim]");
  expect(process.exitCode).toBe(1);
  expect(entered).toBe(0);
  expect(existsSync(join(root, "lock-dir"))).toBe(false);
});

test("an unknown verb still prints usage while another process holds the lock", async () => {
  mkdirSync(join(root, "lock-dir"));
  const holder = new Database(lockPath, { create: true });
  holder.run("PRAGMA busy_timeout = 0");
  holder.run("BEGIN IMMEDIATE");
  const errors: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  try {
    await serviceCommand("nope");
    expect(errors.join("\n")).toContain("Usage: ocx service");
    expect(entered).toBe(0);
    // Control: a real mutation verb does reach the held lock and is refused there.
    const refusal = await serviceCommand("stop").then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(BusyError);
    expect(entered).toBe(1);
  } finally {
    spy.mockRestore();
    holder.run("ROLLBACK");
    holder.close();
  }
});
