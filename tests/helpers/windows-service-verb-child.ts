// Child process for windows-service-unknown-verb.test.ts. It spoofs win32, points the service mutation lock at a
// scratch file, counts entries into it, and turns any service-manager discovery into an immediate failure, so the
// fixture can never reach a real registered task. The overrides live only in this process.
import { mock } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import * as realLock from "../../src/lib/windows-service-mutation-lock";
import * as realOrchestration from "../../src/service/orchestration";

const [verb, lockPath] = process.argv.slice(2) as [string, string];
let entered = 0;
let managerReached = false;
const realWithLock = realLock.withWindowsServiceMutationLock;
const realLockExports = { ...realLock };
const realOrchestrationExports = { ...realOrchestration };

mock.module("../../src/lib/windows-service-mutation-lock", () => ({
  ...realLockExports,
  withWindowsServiceMutationLock: <T,>(operation: () => Promise<T>) => {
    entered += 1;
    return realWithLock(operation, { lockPath, hardenDirectory: () => {}, hardenFile: () => {} });
  },
}));
mock.module("../../src/service/orchestration", () => ({
  ...realOrchestrationExports,
  platformOps: () => { managerReached = true; throw new Error("service manager discovery reached under the fixture"); },
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { ...platform, value: "win32" });
const { serviceCommand } = await import("../../src/service/cli");

const errors: string[] = [];
console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
let failure: string | undefined;
try { await serviceCommand(verb); } catch (error) { failure = error instanceof Error ? error.name : String(error); }
console.log(JSON.stringify({
  entered, managerReached, failure, exitCode: process.exitCode ?? 0, errors, lockDirCreated: existsSync(dirname(lockPath)),
}));
process.exit(0);
