import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  watch,
  writeFileSync,
} from "node:fs";
import { availableParallelism, cpus, hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, win32 } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
import type { UserIdentity } from "../src/codex/convergence-types";
import {
  resolveEffectiveUserIdentity,
  resolveEffectiveUserRuntimeRoot,
} from "../src/codex/user-identity";
import { resolveTrustedWindowsPowerShellExe } from "../src/lib/windows-elevation";
import { hardenSecretDir } from "../src/lib/windows-secret-acl";
import { openTestRunLockGate, TEST_RUN_LOCK_RELEASE_WAIT_MS, withTestRunLockGate } from "./test-run-lock-gate";

export const TEST_RUN_ID_ENV = "OCX_TEST_RUN_ID";
export const TEST_RUN_LOCK_PATH_ENV = "OCX_TEST_RUN_LOCK_PATH";
export const TEST_RUN_LOCK_TOKEN_ENV = "OCX_TEST_RUN_LOCK_TOKEN";
export const TEST_RUN_JOINED_MEMBER_ENV = "OCX_TEST_JOINED_MEMBER";
export const TEST_RUN_NO_QUEUE_ENV = "OCX_TEST_NO_QUEUE";
export const TEST_RUN_MAX_CONCURRENCY_ENV = "OCX_TEST_MAX_CONCURRENCY";
const OWNER_FILE = "owner.json";
const MEMBERS_DIR = "members";
const INCOMPLETE_OWNER_GRACE_MS = 10_000;
const POSIX_PRIVATE_MODE = 0o700;
const DEFAULT_MIN_SLOTS = 4;
const DEFAULT_MAX_SLOTS = 8;
const MAX_WAIT_BACKOFF_MS = 1_000;
const INITIAL_WAIT_BACKOFF_MS = 50;
const WAITER_YIELD_STALE_MS = 1_500;

/**
 * Resolve the bounded semaphore width for concurrent OpenCodex test runners (`W`).
 * Clamps host core count to `[4, 8]`, or honors `OCX_TEST_MAX_CONCURRENCY` in `[1, 32]`.
 */
export function resolveDefaultTestRunSlotCount(env: NodeJS.ProcessEnv = process.env): number {
  const override = env[TEST_RUN_MAX_CONCURRENCY_ENV]?.trim();
  if (override && /^\d+$/.test(override)) {
    const parsed = Number(override);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return Math.min(32, parsed);
  }
  const hostCores = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
  const normalized = Number.isFinite(hostCores) && hostCores > 0 ? hostCores : DEFAULT_MIN_SLOTS;
  return Math.min(DEFAULT_MAX_SLOTS, Math.max(DEFAULT_MIN_SLOTS, normalized));
}

interface RuntimeDirectoryEntry {
  uid: number;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface TestRunRuntimeFileSystem {
  lstatSync(path: string): RuntimeDirectoryEntry;
  mkdirSync(path: string, options: { mode?: number; recursive?: boolean }): void;
  accessSync(path: string, mode: number): void;
}

export interface ResolveDefaultTestRunLockPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  tempDir?: string;
  hostName?: string;
  fileSystem?: TestRunRuntimeFileSystem;
  resolveIdentity?: () => UserIdentity;
  resolveRuntimeRoot?: (identity: Extract<UserIdentity, { platform: "win32" }>) => string;
  hardenWindowsDirectory?: (path: string) => void;
}

const runtimeFileSystem: TestRunRuntimeFileSystem = {
  lstatSync,
  mkdirSync(path, options) { mkdirSync(path, options); },
  accessSync,
};

export interface TestRunLockOwner {
  version: 1;
  runId: string;
  token: string;
  pid: number;
  acquiredAt: string;
  processStart?: string;
}

export interface TestRunLock {
  acquired: boolean;
  lockPath?: string;
  owner: TestRunLockOwner | null;
  release(): void;
}

export interface AcquireTestRunLockOptions {
  runId: string;
  ownerPid?: number;
  lockPath?: string;
  validatedRuntimePath?: boolean;
  joinExistingOwnerToken?: string;
  maxSlots?: number;
  pollMs?: number;
  maxWaitMs?: number;
  env?: NodeJS.ProcessEnv;
  onWait?: (owner: TestRunLockOwner | null) => void;
  onAcquiredAfterWait?: (elapsedMs: number) => void;
  /** Unreadable process identity preserves the conservative live-PID veto. */
  processStartBatch?: TestRunProcessStartReader;
}

/** Platform-tagged process-start identities; null means unreadable. */
export type TestRunProcessStartReader = (
  pids: readonly number[],
) => ReadonlyMap<number, string | null>;

export interface ResolveInheritedTestRunLockOptions {
  wrappedRunId?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hostName?: string;
}

export interface InheritedTestRunLock {
  lockPath: string;
  ownerToken: string;
}

export interface ResolveWrappedTestRunLockPathOptions {
  env?: NodeJS.ProcessEnv;
  resolve?: (options: ResolveDefaultTestRunLockPathOptions) => string;
}

export interface BareTestRunIdentity {
  ownerPid: number;
  runId: string;
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "unknown error";
  return String((error as { code?: unknown }).code ?? "unknown error");
}

function inspectRuntimeDirectory(options: {
  path: string;
  fileSystem: TestRunRuntimeFileSystem;
  expectedUid?: number;
  requirePrivateMode?: boolean;
  allowMissing?: boolean;
}): string | null {
  let entry: RuntimeDirectoryEntry;
  try {
    entry = options.fileSystem.lstatSync(options.path);
  } catch (error) {
    if (options.allowMissing && errorCode(error) === "ENOENT") return null;
    return `cannot be inspected (${errorCode(error)})`;
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) return "is not a real directory";
  if (options.expectedUid !== undefined && entry.uid !== options.expectedUid) {
    return "is not owned by the current uid";
  }
  if (options.requirePrivateMode && (entry.mode & 0o777) !== POSIX_PRIVATE_MODE) {
    return "does not have mode 0700";
  }
  try {
    options.fileSystem.accessSync(options.path, constants.W_OK | constants.X_OK);
  } catch (error) {
    return `is not writable/searchable (${errorCode(error)})`;
  }
  return null;
}

function machineDiscriminator(hostName: string): string {
  const normalized = hostName.trim().toLowerCase();
  if (!normalized) throw new Error("the OS hostname is empty");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function matchesSlotLockName(base: string, expectedName: string): boolean {
  if (base === expectedName) return true;
  const prefix = `${expectedName}.slot-`;
  if (!base.startsWith(prefix)) return false;
  return /^\d+$/.test(base.slice(prefix.length));
}

/**
 * Read a wrapper-provided lock capability on Windows or POSIX without repeating
 * directory/semaphore slot discovery in every Bun worker. Missing env on POSIX
 * degrades cleanly for standalone callers; malformed or partial capabilities fail closed.
 */
export function resolveInheritedTestRunLock(
  options: ResolveInheritedTestRunLockOptions,
): InheritedTestRunLock | undefined {
  if (!options.wrappedRunId) return undefined;
  const platform = options.platform ?? process.platform;
  if (options.env?.[TEST_RUN_NO_QUEUE_ENV] === "1") return undefined;
  const candidate = options.env?.[TEST_RUN_LOCK_PATH_ENV]?.trim();
  const ownerToken = options.env?.[TEST_RUN_LOCK_TOKEN_ENV]?.trim();
  if (platform !== "win32" && !candidate && !ownerToken) return undefined;
  if (!candidate || !ownerToken) {
    throw new Error("The wrapped Bun test lock capability is incomplete; refusing inherited lock access.");
  }

  const expectedName = `opencodex-bun-test-${machineDiscriminator(options.hostName ?? hostname())}.lock`;
  const tokenValid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ownerToken);
  if (platform === "win32") {
    if (
      !win32.isAbsolute(candidate)
      || !matchesSlotLockName(win32.basename(candidate), expectedName)
      || win32.basename(win32.dirname(candidate)) !== "bun-test-locks"
      || !tokenValid
    ) {
      throw new Error("The wrapped Bun test lock capability is invalid; refusing inherited lock access.");
    }
    return { lockPath: candidate, ownerToken };
  }
  const parent = posix.dirname(candidate);
  if (
    !posix.isAbsolute(candidate)
    || parent === "/"
    || parent === "."
    || !matchesSlotLockName(posix.basename(candidate), expectedName)
    || !tokenValid
  ) {
    throw new Error("The wrapped Bun test lock capability is invalid; refusing inherited lock access.");
  }
  return { lockPath: candidate, ownerToken };
}

/** Reuse a wrapper-joined worker lock within the same PID across isolated test files. */
export function tryReuseJoinedTestRunLock(options: {
  runId: string;
  lockPath: string;
  ownerToken: string;
  pid?: number;
  env?: NodeJS.ProcessEnv;
}): TestRunLock | null {
  const pid = options.pid ?? process.pid;
  const expectedKey = `${pid}:${options.runId}:${options.lockPath}:${options.ownerToken}`;
  if ((options.env ?? process.env)[TEST_RUN_JOINED_MEMBER_ENV] !== expectedKey) return null;
  const current = readOwner(options.lockPath);
  if (current?.runId === options.runId && current.token === options.ownerToken) {
    return { acquired: false, lockPath: options.lockPath, owner: current, release() {} };
  }
  return null;
}

/** Resolve once in the wrapper, preserving the no-queue escape hatch as a true no-op. */
export function resolveWrappedTestRunLockPath(
  options: ResolveWrappedTestRunLockPathOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  if (env[TEST_RUN_NO_QUEUE_ENV] === "1") return undefined;
  return (options.resolve ?? resolveDefaultTestRunLockPath)({ env });
}

/**
 * Resolve a user-scoped, machine-local default lock path without relying on HOME.
 *
 * Windows uses the effective-token SID and known-folder runtime root, then
 * hardens a dedicated child with the repository's required ACL policy.
 * POSIX XDG runtime directories are accepted only after an ownership and access
 * check, including exact mode 0700. The fallback is a private UID namespace
 * under the OS temp directory.
 * The hostname digest remains part of the lock name in either case: even if an
 * administrator redirects either root to shared storage, host-local PID liveness
 * checks can never reclaim or join another machine's lock.
 */
export function resolveDefaultTestRunLockPath(
  options: ResolveDefaultTestRunLockPathOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const tempDir = options.tempDir ?? tmpdir();
  const fileSystem = options.fileSystem ?? runtimeFileSystem;
  let discriminator: string;
  try {
    discriminator = machineDiscriminator(options.hostName ?? hostname());
  } catch (cause) {
    throw new Error(
      "Cannot resolve a safe user-scoped Bun test lock: the machine identity is unavailable.",
      { cause },
    );
  }

  if (platform === "win32") {
    let identity: UserIdentity;
    try {
      identity = (options.resolveIdentity ?? resolveEffectiveUserIdentity)();
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows effective identity is unavailable.",
        { cause },
      );
    }
    if (identity.platform !== "win32") {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the effective identity does not match Windows.",
      );
    }

    let runtimeRoot: string;
    try {
      runtimeRoot = (options.resolveRuntimeRoot ?? resolveEffectiveUserRuntimeRoot)(identity);
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows effective-user runtime is unavailable.",
        { cause },
      );
    }
    if (!win32.isAbsolute(runtimeRoot)) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows effective-user runtime path is not absolute.",
      );
    }

    const lockRoot = win32.join(runtimeRoot, "bun-test-locks");
    const issueBeforeCreate = inspectRuntimeDirectory({
      path: lockRoot,
      fileSystem,
      allowMissing: true,
    });
    if (issueBeforeCreate) {
      throw new Error(
        `Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory ${issueBeforeCreate}.`,
      );
    }

    try {
      fileSystem.mkdirSync(lockRoot, { recursive: true });
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory cannot be created.",
        { cause },
      );
    }
    const issueBeforeHardening = inspectRuntimeDirectory({ path: lockRoot, fileSystem });
    if (issueBeforeHardening) {
      throw new Error(
        `Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory ${issueBeforeHardening}.`,
      );
    }
    try {
      const harden = options.hardenWindowsDirectory
        ?? ((path: string) => {
          if (!hardenSecretDir(path, { required: true }).ok) {
            throw new Error("required ACL hardening did not complete");
          }
        });
      harden(lockRoot);
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory cannot be secured.",
        { cause },
      );
    }

    const issueAfterHardening = inspectRuntimeDirectory({ path: lockRoot, fileSystem });
    if (issueAfterHardening) {
      throw new Error(
        `Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory ${issueAfterHardening}.`,
      );
    }
    return win32.join(lockRoot, `opencodex-bun-test-${discriminator}.lock`);
  }

  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (!Number.isInteger(uid) || (uid ?? -1) < 0) {
    throw new Error(
      "Cannot resolve a safe user-scoped Bun test lock: the current POSIX uid is unavailable.",
    );
  }

  const failures: string[] = [];
  const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntimeDir) {
    if (!posix.isAbsolute(xdgRuntimeDir)) {
      failures.push("XDG_RUNTIME_DIR is not absolute");
    } else {
      const issue = inspectRuntimeDirectory({
        path: xdgRuntimeDir,
        fileSystem,
        expectedUid: uid,
        requirePrivateMode: true,
      });
      if (!issue) return posix.join(xdgRuntimeDir, `opencodex-bun-test-${discriminator}.lock`);
      failures.push(`XDG_RUNTIME_DIR ${issue}`);
    }
  }

  if (!posix.isAbsolute(tempDir)) {
    failures.push("the OS temporary directory is not absolute");
  } else {
    const fallback = posix.join(tempDir, `opencodex-test-runtime-${uid}`);
    try {
      fileSystem.mkdirSync(fallback, { mode: POSIX_PRIVATE_MODE });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        failures.push(`the temporary UID runtime directory cannot be created (${errorCode(error)})`);
      }
    }
    if (!failures.some(failure => failure.startsWith("the temporary UID runtime directory cannot be created"))) {
      const issue = inspectRuntimeDirectory({
        path: fallback,
        fileSystem,
        expectedUid: uid,
        requirePrivateMode: true,
      });
      if (!issue) return posix.join(fallback, `opencodex-bun-test-${discriminator}.lock`);
      failures.push(`the temporary UID runtime directory ${issue}`);
    }
  }

  throw new Error(
    "Cannot resolve a safe user-scoped Bun test lock. "
      + "Ensure XDG_RUNTIME_DIR is an existing writable mode-0700 directory owned by the current uid, "
      + `or make the OS temporary directory usable for a mode-0700 UID runtime (${failures.join("; ")}).`,
  );
}

/**
 * Give one bare Bun invocation a stable identity without conflating sibling commands.
 *
 * Without `--parallel`, the preload runs in the test-runner process itself and its
 * parent may be a long-lived shell or agent host shared by many unrelated commands.
 * Bun parallel workers expose `BUN_TEST_WORKER_ID` and share one short-lived parent
 * controller, so only that case may safely rendezvous on the parent PID.
 */
export function resolveBareTestRunIdentity(options: {
  pid: number;
  ppid: number;
  workerId?: string;
}): BareTestRunIdentity {
  const coordinatorPid = options.workerId ? options.ppid : options.pid;
  return { ownerPid: options.pid, runId: `bare-${coordinatorPid}` };
}

function ownerPath(lockPath: string): string {
  return join(lockPath, OWNER_FILE);
}

function memberPath(lockPath: string, owner: TestRunLockOwner, pid: number, start?: string): string {
  // Old readers parseInt the prefix and match the token suffix. A separate path
  // prevents an old writer's append-empty registration retaining a stale identity.
  const prefix = start ? `${pid}.v2.${createHash("sha256").update(start).digest("hex")}` : String(pid);
  return join(lockPath, MEMBERS_DIR, `${prefix}-${owner.token}`);
}

function readOwner(lockPath: string): TestRunLockOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(ownerPath(lockPath), "utf8")) as Partial<TestRunLockOwner>;
    if (parsed.version !== 1 || typeof parsed.runId !== "string" || typeof parsed.token !== "string"
      || !Number.isInteger(parsed.pid) || (parsed.pid ?? 0) <= 0 || typeof parsed.acquiredAt !== "string") {
      return null;
    }
    // A malformed optional identity must not discard an otherwise live owner.
    const { processStart, ...owner } = parsed;
    return { ...owner, ...(validProcessStart(processStart) ? { processStart } : {}) } as TestRunLockOwner;
  } catch (error) {
    if (error instanceof SyntaxError || errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function processIsAlive(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : null;
  }
}

function validProcessStart(value: unknown): value is string {
  return typeof value === "string" && (
    /^linux:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(0|[1-9]\d*)$/.test(value)
    || (/^win32:[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value.slice(6))))
    || (/^darwin:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)
      && Number.isFinite(Date.parse(value.slice(7)))
      && new Date(value.slice(7)).toISOString().replace(".000Z", "Z") === value.slice(7))
  );
}

let cachedLinuxBootId: string | undefined;

/** No wall-clock conversion: btime shifts when the system clock is corrected. */
function linuxProcessStart(pid: number): string | null {
  try {
    cachedLinuxBootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().toLowerCase() || undefined;
    if (!cachedLinuxBootId) return null;
    return parseLinuxTestProcessStart(
      readFileSync(`/proc/${pid}/stat`, "utf8"),
      cachedLinuxBootId,
    );
  } catch {
    return null;
  }
}

export function parseLinuxTestProcessStart(stat: string, bootId: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const ticks = stat.slice(close + 2).trim().split(/\s+/)[19];
  if (!ticks || !/^\d{1,20}$/.test(ticks)) return null;
  const identity = `linux:${bootId.trim().toLowerCase()}:${BigInt(ticks)}`;
  return validProcessStart(identity) ? identity : null;
}

/** Strict English ps tokens in UTC; never parse a locale-dependent local date. */
export function parseDarwinTestProcessStart(value: string): string | null {
  const match = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) +(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +(\d{1,2}) +(\d{2}):(\d{2}):(\d{2}) +(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(match[2]!);
  const parts = [Number(match[7]), month, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])] as const;
  const date = new Date(Date.UTC(...parts));
  if (date.getUTCFullYear() !== parts[0] || date.getUTCMonth() !== month
    || date.getUTCDate() !== parts[2] || date.getUTCHours() !== parts[3]
    || date.getUTCMinutes() !== parts[4] || date.getUTCSeconds() !== parts[5]
    || ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()] !== match[1]) return null;
  return `darwin:${date.toISOString().replace(".000Z", "Z")}`;
}

interface DarwinSysctlLib {
  sysctl(
    name: ReturnType<typeof ptr>,
    namelen: number,
    oldp: ReturnType<typeof ptr>,
    oldlenp: ReturnType<typeof ptr>,
    newp: null,
    newlen: number,
  ): number;
}

const DARWIN_CTL_KERN = 1;
const DARWIN_KERN_PROC = 14;
const DARWIN_KERN_PROC_PID = 1;
const DARWIN_KINFO_PROC_BYTES = 648;

let darwinSysctlLib: DarwinSysctlLib | null | undefined;

function darwinSysctlQuery(): DarwinSysctlLib | null {
  if (darwinSysctlLib !== undefined) return darwinSysctlLib;
  if (process.arch === "ia32") {
    darwinSysctlLib = null;
    return null;
  }
  try {
    darwinSysctlLib = dlopen("/usr/lib/libSystem.B.dylib", {
      sysctl: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.usize],
        returns: FFIType.i32,
      },
    }).symbols as unknown as DarwinSysctlLib;
  } catch {
    darwinSysctlLib = null;
  }
  return darwinSysctlLib;
}

/**
 * Spawn-free Darwin start identity via sysctl(CTL_KERN, KERN_PROC, KERN_PROC_PID).
 * `ok: true` with `start: null` means the PID does not exist and avoids spawning `/bin/ps`.
 */
export function darwinSysctlProcessStart(pid: number): { ok: true; start: string | null } | { ok: false } {
  const lib = darwinSysctlQuery();
  if (!lib) return { ok: false };
  try {
    const mib = new Int32Array([DARWIN_CTL_KERN, DARWIN_KERN_PROC, DARWIN_KERN_PROC_PID, pid]);
    const buf = new Uint8Array(DARWIN_KINFO_PROC_BYTES);
    const sizeOut = new BigUint64Array([BigInt(DARWIN_KINFO_PROC_BYTES)]);
    const rc = lib.sysctl(ptr(mib), 4, ptr(buf), ptr(sizeOut), null, 0);
    if (rc !== 0) return { ok: false };
    if (sizeOut[0] === 0n) return { ok: true, start: null };
    if (Number(sizeOut[0]) < 16) return { ok: false };
    const tvSec = new DataView(buf.buffer).getBigInt64(0, true);
    if (tvSec <= 0n || tvSec > 32_503_680_000n) return { ok: false };
    const identity = `darwin:${new Date(Number(tvSec) * 1000).toISOString().replace(".000Z", "Z")}`;
    return validProcessStart(identity) ? { ok: true, start: identity } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function darwinPsProcessStartBatch(pids: readonly number[]): Map<number, string | null> {
  const out = new Map<number, string | null>(pids.map(pid => [pid, null]));
  if (pids.length === 0) return out;
  try {
    const stdout = execFileSync("/bin/ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
    for (const raw of stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(raw);
      if (!match) continue;
      const pid = Number(match[1]);
      if (out.has(pid)) out.set(pid, parseDarwinTestProcessStart(match[2]!));
    }
  } catch {
    /* Unreadable identity keeps the live veto. */
  }
  return out;
}

function darwinProcessStartBatch(pids: readonly number[]): Map<number, string | null> {
  const out = new Map<number, string | null>();
  const fallback: number[] = [];
  for (const pid of new Set(pids)) {
    const direct = darwinSysctlProcessStart(pid);
    if (direct.ok) out.set(pid, direct.start);
    else fallback.push(pid);
  }
  for (const [pid, start] of darwinPsProcessStartBatch(fallback)) out.set(pid, start);
  return out;
}

const WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** FILETIME ticks are 100 ns units since 1601-01-01; this is its epoch offset in ms. */
const WINDOWS_FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000;

interface Kernel32ProcessQuery {
  OpenProcess(access: number, inherit: number, pid: number): bigint;
  GetProcessTimes(
    handle: bigint,
    creation: BigUint64Array,
    exit: BigUint64Array,
    kernel: BigUint64Array,
    user: BigUint64Array,
  ): number;
  CloseHandle(handle: bigint): number;
}

let kernel32ProcessQuery: Kernel32ProcessQuery | null | undefined;

function windowsKernel32ProcessQuery(): Kernel32ProcessQuery | null {
  if (kernel32ProcessQuery !== undefined) return kernel32ProcessQuery;
  try {
    // HANDLEs travel as u64 (bigint), never as a JS number: pointer-width values
    // do not all fit, and a truncated handle would name a different object.
    kernel32ProcessQuery = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
      GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    }).symbols as Kernel32ProcessQuery;
  } catch {
    kernel32ProcessQuery = null;
  }
  return kernel32ProcessQuery;
}

/**
 * Spawn-free process start identity: OpenProcess + GetProcessTimes costs
 * microseconds per pid, where a powershell.exe probe costs hundreds of
 * milliseconds — and the lock is evaluated once per isolated test file.
 * PROCESS_QUERY_LIMITED_INFORMATION is enough for same-user processes; a
 * process we cannot open yields null, never a false identity.
 */
function kernel32ProcessStart(pid: number): string | null {
  const k32 = windowsKernel32ProcessQuery();
  if (k32 === null) return null;
  let handle = 0n;
  try {
    handle = BigInt(k32.OpenProcess(WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
    if (handle === 0n) return null;
    const times = new BigUint64Array(4);
    if (k32.GetProcessTimes(
      handle,
      times.subarray(0, 1),
      times.subarray(1, 2),
      times.subarray(2, 3),
      times.subarray(3, 4),
    ) === 0) {
      return null;
    }
    if (times[0] === 0n) return null;
    return `win32:${Number(times[0]! / 10_000n) - WINDOWS_FILETIME_EPOCH_OFFSET_MS}`;
  } catch {
    return null;
  } finally {
    try {
      if (handle !== 0n) k32.CloseHandle(handle);
    } catch {
      /* already closed */
    }
  }
}

function windowsCimProcessStartBatch(pids: readonly number[]): Map<number, string | null> {
  const out = new Map<number, string | null>(pids.map(pid => [pid, null]));
  if (pids.length === 0) return out;
  try {
    // One CIM query covers every candidate — serializing per-process PowerShell
    // launches is what made an unbatched probe shape expensive.
    const filter = pids.map(pid => `ProcessId=${pid}`).join(" OR ");
    const stdout = execFileSync(resolveTrustedWindowsPowerShellExe(), [
      "-NoProfile",
      "-NoLogo",
      "-NonInteractive",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { [string]$_.ProcessId + [char]9 + ([DateTimeOffset]$_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() }`,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, windowsHide: true });
    for (const line of stdout.split(/\r?\n/)) {
      const tab = line.indexOf("\t");
      if (tab <= 0) continue;
      const pid = Number(line.slice(0, tab));
      const identity = `win32:${line.slice(tab + 1).trim()}`;
      if (out.has(pid) && validProcessStart(identity)) out.set(pid, identity);
    }
  } catch {
    /* Unreadable identity keeps the live veto. */
  }
  return out;
}

function windowsProcessStartBatch(pids: readonly number[]): Map<number, string | null> {
  const out = new Map<number, string | null>();
  const unprobed: number[] = [];
  for (const pid of new Set(pids)) {
    const start = kernel32ProcessStart(pid);
    if (start === null) unprobed.push(pid);
    else out.set(pid, start);
  }
  // One CIM query covers only what OpenProcess could not read (for example a
  // process the caller lacks access to), so the spawn never runs at all in the
  // common same-user case.
  for (const [pid, start] of windowsCimProcessStartBatch(unprobed)) out.set(pid, start);
  return out;
}

let ownProcessStart: string | undefined;

/**
 * Start identity of the process currently holding each PID, in one platform call
 * where the platform offers it: a single powershell.exe spawn or `ps` invocation
 * covers whatever kernel reads could not resolve, while Linux and the Windows
 * FFI path stay spawn-free. Only the caller's own start is memoized — it cannot
 * change while this process lives. Foreign pids are re-probed every call because
 * a cached start is exactly the evidence a recycled PID would falsify. Entries
 * stay null when the platform source is unreadable — the caller turns that into
 * the live veto, so a probe failure can only ever keep waiting, never reclaim a
 * live run's lock.
 */
export function readTestRunProcessStartBatch(pids: readonly number[]): Map<number, string | null> {
  const out = new Map<number, string | null>();
  const foreign: number[] = [];
  for (const pid of new Set(pids)) {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffff_ffff) out.set(pid, null);
    else if (pid === process.pid && ownProcessStart !== undefined) out.set(pid, ownProcessStart);
    else foreign.push(pid);
  }
  const probed = process.platform === "win32"
    ? windowsProcessStartBatch(foreign)
    : process.platform === "darwin"
      ? darwinProcessStartBatch(foreign)
      : process.platform === "linux"
        ? new Map(foreign.map(pid => [pid, linuxProcessStart(pid)]))
        : new Map(foreign.map(pid => [pid, null]));
  for (const [pid, start] of probed) {
    out.set(pid, start);
    if (pid === process.pid && start !== null) ownProcessStart = start;
  }
  return out;
}

interface LockLivenessEvidence {
  startBatch: TestRunProcessStartReader;
}

function readStart(evidence: LockLivenessEvidence, pid: number): string | undefined {
  try {
    const start = evidence.startBatch([pid]).get(pid);
    return validProcessStart(start) ? start : undefined;
  } catch {
    return undefined;
  }
}

/** Only two valid, comparable identities can prove PID reuse. */
function identitiesMayMatch(
  recorded: string | undefined,
  current: string | undefined,
): boolean {
  return !recorded || !current || recorded.split(":", 1)[0] !== current.split(":", 1)[0]
    || recorded === current;
}

function ownerRecordIsLive(
  owner: TestRunLockOwner,
  evidence: LockLivenessEvidence,
): boolean {
  const alive = processIsAlive(owner.pid);
  if (alive !== true) return alive !== false;
  return !owner.processStart || identitiesMayMatch(owner.processStart, readStart(evidence, owner.pid));
}

function liveMemberExists(
  lockPath: string,
  owner: TestRunLockOwner,
  evidence: LockLivenessEvidence,
): boolean {
  const membersDir = join(lockPath, MEMBERS_DIR);
  let files: string[];
  try {
    files = readdirSync(membersDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  const suffix = `-${owner.token}`;
  const candidates: { pid: number; start: string }[] = [];
  for (const file of files) {
    if (!file.endsWith(suffix)) continue;
    const pid = Number.parseInt(file.slice(0, -suffix.length), 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const alive = processIsAlive(pid);
    if (alive === false) continue;
    if (alive === null) return true;
    // Legacy and unreadable/malformed modern markers always veto on a live PID.
    // Never interpret content in a PID-only path: an old writer appends empty.
    if (!/^\d+\.v2\.[0-9a-f]{64}$/.test(file.slice(0, -suffix.length))) return true;
    try {
      const start: unknown = JSON.parse(readFileSync(join(membersDir, file), "utf8"));
      if (!validProcessStart(start) || memberPath(lockPath, owner, pid, start) !== join(membersDir, file)) return true;
      candidates.push({ pid, start });
    } catch {
      return true;
    }
  }
  if (candidates.length === 0) return false;
  // One batched probe per evaluation bounds the spawn cost to a single platform
  // call regardless of how many member records survived the liveness gate.
  try {
    const starts = evidence.startBatch([...new Set(candidates.map(candidate => candidate.pid))]);
    return candidates.some(candidate => {
      const current = starts.get(candidate.pid);
      return identitiesMayMatch(candidate.start, validProcessStart(current) ? current : undefined);
    });
  } catch {
    return true;
  }
}

function lockIsLive(lockPath: string, owner: TestRunLockOwner, evidence: LockLivenessEvidence): boolean {
  return ownerRecordIsLive(owner, evidence) || liveMemberExists(lockPath, owner, evidence);
}

function registerMember(lockPath: string, owner: TestRunLockOwner, pid: number, evidence: LockLivenessEvidence): boolean {
  const generation = readGeneration(lockPath);
  if (!generation || !ownsLock(lockPath, owner)) return false;
  const membersPath = join(lockPath, MEMBERS_DIR);
  const start = readStart(evidence, pid);
  const path = memberPath(lockPath, owner, pid, start);
  try {
    mkdirSync(membersPath, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path, start ? JSON.stringify(start) : "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
  if (sameGeneration(lockPath, generation) && ownsLock(lockPath, owner)) return true;
  // A nonparticipating old executable may replace the canonical directory.
  // Do not unlink through that changed path, even to roll back a marker.
  return false;
}

function incompleteOwnerIsRecent(lockPath: string): boolean {
  try {
    return Date.now() - statSync(lockPath).mtimeMs < INCOMPLETE_OWNER_GRACE_MS;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

interface LockGeneration { dev: bigint; ino: bigint; ownerText: string | null }

function readGeneration(lockPath: string): LockGeneration | null {
  try {
    const entry = lstatSync(lockPath, { bigint: true });
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Unsafe Bun test lock directory.");
    let ownerText: string | null = null;
    try { ownerText = readFileSync(ownerPath(lockPath), "utf8"); }
    catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
    return { dev: entry.dev, ino: entry.ino, ownerText };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function sameGeneration(lockPath: string, expected: LockGeneration): boolean {
  const current = readGeneration(lockPath);
  return current?.dev === expected.dev && current.ino === expected.ino && current.ownerText === expected.ownerText;
}

function retireLockDirectory(lockPath: string, expected: LockGeneration): string | null {
  if (!sameGeneration(lockPath, expected)) return null;
  const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
  try {
    renameSync(lockPath, stalePath);
  } catch (error) {
    if (["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
  if (!sameGeneration(stalePath, expected)) {
    // Cannot undo an old in-flight actor's pathname race. Preserve the displaced
    // object rather than deleting it or overwriting a newer canonical owner.
    throw new Error("Bun test lock changed during retirement; the displaced directory was preserved.");
  }
  return stalePath;
}

function ownsLock(lockPath: string, owner: TestRunLockOwner): boolean {
  const current = readOwner(lockPath);
  return current?.runId === owner.runId && current.token === owner.token && current.pid === owner.pid;
}

interface WaiterTicket {
  path: string;
  key: string;
}

function createWaiterTicket(waitersDir: string, startedAt: number): WaiterTicket | null {
  const key = `${String(startedAt).padStart(15, "0")}-${String(process.pid).padStart(7, "0")}-${randomUUID()}`;
  const path = join(waitersDir, key);
  try {
    mkdirSync(waitersDir, { recursive: true, mode: POSIX_PRIVATE_MODE });
    writeFileSync(path, JSON.stringify({ pid: process.pid, ts: startedAt }), { mode: 0o600, flag: "wx" });
    return { path, key };
  } catch {
    return null;
  }
}

function removeWaiterTicket(ticket: WaiterTicket | null): void {
  if (!ticket) return;
  try { unlinkSync(ticket.path); } catch { /* already gone */ }
}

function touchWaiterTicket(ticket: WaiterTicket | null): void {
  if (!ticket) return;
  try {
    const now = new Date();
    utimesSync(ticket.path, now, now);
  } catch { /* best-effort freshness heartbeat */ }
}

/**
 * A contender without a ticket has not queued yet, so every live waiter is earlier than it:
 * yielding to all of them keeps a fresh arrival from barging past the queue when a slot frees.
 */
function shouldYieldToEarlierWaiter(waitersDir: string, ownTicket: WaiterTicket | null): boolean {
  let files: string[];
  try {
    files = readdirSync(waitersDir).sort();
  } catch {
    return false;
  }
  const now = Date.now();
  for (const name of files) {
    if (ownTicket && name >= ownTicket.key) return false;
    const match = /^(\d+)-0*(\d+)-/.exec(name);
    if (!match) continue;
    const pid = Number(match[2]);
    if (processIsAlive(pid) === false) {
      try { unlinkSync(join(waitersDir, name)); } catch { /* raced cleanup */ }
      continue;
    }
    const ticketPath = join(waitersDir, name);
    try {
      const mtimeMs = statSync(ticketPath).mtimeMs;
      if (now - mtimeMs < WAITER_YIELD_STALE_MS) return true;
    } catch {
      /* disappeared while checking */
    }
  }
  return false;
}

async function waitForLockChange(watchDir: string, waitMs: number): Promise<void> {
  if (waitMs <= 0) return;
  await new Promise<void>(resolve => {
    let settled = false;
    let watcher: ReturnType<typeof watch> | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { watcher?.close(); } catch { /* ignore */ }
      resolve();
    };
    const timer = setTimeout(done, waitMs);
    try {
      watcher = watch(watchDir, { persistent: false }, () => done());
      watcher.on("error", () => {});
    } catch {
      /* Fall back cleanly to timed sleep when fs.watch is unavailable (e.g., ENOSPC). */
    }
  });
}

function cleanupRetiredPaths(paths: string[]): void {
  for (const stalePath of paths.splice(0)) {
    try { rmSync(stalePath, { recursive: true }); }
    catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
}

/**
 * Acquire a slot from the user-scoped, machine-local OpenCodex Bun-test semaphore.
 *
 * A stable SQLite sibling (`<base>.gate.sqlite`) serializes generation transitions
 * across slots `0..maxSlots-1`. Recursive deletion and process identity probing run
 * outside `BEGIN IMMEDIATE` to eliminate lock convoy contention.
 */
export async function acquireTestRunLock(options: AcquireTestRunLockOptions): Promise<TestRunLock> {
  const env = options.env ?? process.env;
  if (env[TEST_RUN_NO_QUEUE_ENV] === "1") {
    return { acquired: false, owner: null, release() {} };
  }

  const usesDefaultLockPath = options.lockPath === undefined || options.validatedRuntimePath === true;
  const lockPath = options.lockPath ?? resolveDefaultTestRunLockPath({ env });
  const slotCount = Number.isInteger(options.maxSlots) && (options.maxSlots ?? 1) > 1
    ? Math.min(32, options.maxSlots!)
    : 1;
  const slotPaths = Array.from({ length: slotCount }, (_, index) => (
    index === 0 ? lockPath : `${lockPath}.slot-${index}`
  ));
  const ownerPid = options.ownerPid ?? process.pid;
  const evidence: LockLivenessEvidence = {
    startBatch: options.processStartBatch ?? readTestRunProcessStartBatch,
  };
  if (options.processStartBatch === undefined && options.joinExistingOwnerToken === undefined && ownerPid === process.pid) {
    readTestRunProcessStartBatch([ownerPid]);
  }
  const pollMs = Math.max(1, options.pollMs ?? 5_000);
  const maxWaitMs = Math.max(pollMs, options.maxWaitMs ?? 45 * 60 * 1000);
  // Required path/ACL setup is outside the queue-wait budget, just like default
  // runtime resolution. Keep one SQLite connection across asynchronous polls.
  const gate = openTestRunLockGate(lockPath);
  const startedAt = Date.now();
  const waitersDir = `${lockPath}.waiters`;
  let announced = false;
  let ticket: WaiterTicket | null = null;
  let backoffMs = Math.min(pollMs, INITIAL_WAIT_BACKOFF_MS);
  const stalePathsToRemove: string[] = [];

  const claimEmptySlot = (slotPath: string): TestRunLock => {
    const processStart = processIsAlive(ownerPid) === true ? readStart(evidence, ownerPid) : undefined;
    const owner: TestRunLockOwner = {
      version: 1,
      runId: options.runId,
      token: randomUUID(),
      pid: ownerPid,
      acquiredAt: new Date().toISOString(),
      ...(processStart ? { processStart } : {}),
    };
    const created = (() => {
      if (readGeneration(slotPath)) throw Object.assign(new Error("Lock already exists."), { code: "EEXIST" });
      mkdirSync(slotPath, { mode: POSIX_PRIVATE_MODE });
      return readGeneration(slotPath);
    })();
    try {
      writeFileSync(ownerPath(slotPath), `${JSON.stringify(owner)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (error) {
      // No recursive deletion through the current path after publication fails.
      if (created && sameGeneration(slotPath, created)) {
        try { rmdirSync(slotPath); }
        catch (cleanupError) {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(cleanupError))) throw cleanupError;
        }
      }
      throw error;
    }
    const acquiredGeneration = readGeneration(slotPath);
    if (!created || !acquiredGeneration || created.dev !== acquiredGeneration.dev
      || created.ino !== acquiredGeneration.ino || !ownsLock(slotPath, owner)) {
      throw new Error("Bun test lock generation changed during owner publication.");
    }
    return {
      acquired: true,
      lockPath: slotPath,
      owner,
      release() {
        let retired: string | null = null;
        const released = withTestRunLockGate(lockPath, () => {
          if (!ownsLock(slotPath, owner)) return;
          retired = retireLockDirectory(slotPath, acquiredGeneration);
        }, TEST_RUN_LOCK_RELEASE_WAIT_MS);
        if (!released) throw new Error("Timed out entering the Bun test lock generation gate during release.");
        if (retired) cleanupRetiredPaths([retired]);
      },
    };
  };

  const tryAcquire = (): TestRunLock | "retry" | null => {
    if (options.joinExistingOwnerToken !== undefined) {
      const current = readOwner(lockPath);
      if (
        current?.runId === options.runId
        && current.token === options.joinExistingOwnerToken
        && lockIsLive(lockPath, current, evidence)
        && registerMember(lockPath, current, process.pid, evidence)
      ) {
        return { acquired: false, lockPath, owner: current, release() {} };
      }
      throw new Error(
        "Cannot join the wrapper-owned Bun test lock because its exact live owner no longer matches; "
          + "refusing to create or reclaim an inherited path.",
      );
    }

    // Pass 1: let parallel sibling workers of the same run join their coordinator slot.
    const slotStates: Array<{ slotPath: string; generation: LockGeneration | null; current: TestRunLockOwner | null; live: boolean }> = [];
    for (const slotPath of slotPaths) {
      const generation = readGeneration(slotPath);
      if (!generation) {
        slotStates.push({ slotPath, generation: null, current: null, live: false });
        continue;
      }
      const current = readOwner(slotPath);
      const live = current === null ? incompleteOwnerIsRecent(slotPath) : lockIsLive(slotPath, current, evidence);
      if (current?.runId === options.runId && live) {
        if (registerMember(slotPath, current, process.pid, evidence)) {
          return { acquired: false, lockPath: slotPath, owner: current, release() {} };
        }
        return "retry";
      }
      slotStates.push({ slotPath, generation, current, live });
    }

    if (shouldYieldToEarlierWaiter(waitersDir, ticket)) return null;

    // Pass 2: claim a free or stale slot.
    for (const state of slotStates) {
      if (state.generation === null) {
        try {
          return claimEmptySlot(state.slotPath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "EEXIST") {
            if (usesDefaultLockPath && ["EACCES", "ENOENT", "EPERM", "EROFS"].includes(code ?? "")) {
              throw new Error(
                "Cannot acquire the user-scoped Bun test lock because its validated runtime directory "
                  + "became unavailable or unwritable. Check the effective-user runtime directory and its permissions.",
                { cause: error },
              );
            }
            throw error;
          }
          continue;
        }
      }
      if (!state.live && state.generation) {
        const retired = retireLockDirectory(state.slotPath, state.generation);
        if (!retired) continue;
        stalePathsToRemove.push(retired);
        try {
          return claimEmptySlot(state.slotPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new Error("Bun test lock changed between retirement and owner publication.");
          }
          throw error;
        }
      }
    }
    return null;
  };

  const watchDir = dirname(lockPath);
  try {
    for (;;) {
      let attempt: { value: TestRunLock | "retry" | null } | undefined;
      try {
        attempt = gate.run(tryAcquire, options.joinExistingOwnerToken !== undefined ? 150 : 0);
      } finally {
        cleanupRetiredPaths(stalePathsToRemove);
      }
      if (attempt?.value === "retry" && Date.now() - startedAt < maxWaitMs) continue;
      if (attempt?.value && attempt.value !== "retry") {
        if (attempt.value.acquired && announced) options.onAcquiredAfterWait?.(Date.now() - startedAt);
        return attempt.value;
      }
      const current = readOwner(lockPath);
      if (!announced) {
        announced = true;
        ticket = createWaiterTicket(waitersDir, startedAt);
        options.onWait?.(current);
      }
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= maxWaitMs) {
        const holder = current ? `pid ${current.pid} (run ${current.runId})` : "an initializing runner";
        throw new Error(
          `timed out after ${Math.round(maxWaitMs / 1000)}s waiting for ${holder} to release ${lockPath}; `
          + `set ${TEST_RUN_NO_QUEUE_ENV}=1 only when overlapping test runners are intentional`,
        );
      }
      const stepMs = Math.min(pollMs, backoffMs, Math.max(1, maxWaitMs - elapsedMs));
      await waitForLockChange(watchDir, stepMs);
      touchWaiterTicket(ticket);
      backoffMs = Math.min(pollMs, MAX_WAIT_BACKOFF_MS, backoffMs * 2);
    }
  } finally {
    removeWaiterTicket(ticket);
    gate.close();
  }
}

/**
 * Serialize only tests that contend on a shared machine-global resource (such as localhost:54545),
 * keeping parallel test runner slots unlocked for disjoint suites.
 */
export async function withExclusiveTestResourceLock<T>(
  resourceName: string,
  action: () => Promise<T> | T,
  options: { env?: NodeJS.ProcessEnv; maxWaitMs?: number } = {},
): Promise<T> {
  const baseEnv = options.env ?? process.env;
  // Sandboxed workers each get a private TMPDIR, so resolving from it would give every worker its
  // own lock. Use the run lock's directory, or the host temp directory the sandbox recorded.
  const explicitLockPath = baseEnv[TEST_RUN_LOCK_PATH_ENV]?.trim();
  const hostTempDir = baseEnv.OCX_REAL_TMPDIR?.trim();
  const runtimeDir = explicitLockPath && isAbsolute(explicitLockPath)
    ? dirname(explicitLockPath)
    : dirname(resolveDefaultTestRunLockPath({ env: baseEnv, ...(hostTempDir ? { tempDir: hostTempDir } : {}) }));
  const discriminator = machineDiscriminator(hostname());
  const slug = resourceName.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "resource";
  const lockPath = join(runtimeDir, `opencodex-test-resource-${slug}-${discriminator}.lock`);
  const lock = await acquireTestRunLock({
    runId: `${slug}-${randomUUID()}`,
    lockPath,
    validatedRuntimePath: true,
    maxSlots: 1,
    pollMs: 250,
    maxWaitMs: options.maxWaitMs ?? 120_000,
    env: { ...baseEnv, [TEST_RUN_NO_QUEUE_ENV]: undefined },
  });
  try {
    return await action();
  } finally {
    lock.release();
  }
}
