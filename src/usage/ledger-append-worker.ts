import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import {
  handleFor,
  ledgerErrorCode,
  openVerifiedLedger,
  repairLedgerPermissions,
  reverifyLedger,
  retireLedgerHandle,
  settleLedgerTail,
  writeAll,
  type LedgerHandle,
  type LedgerHome,
  type LedgerSuccessorHandle,
} from "./ledger-append-io";
import type { ProvedLive } from "./ledger-replay-grant";

export type UsageAppendWorkerRequest =
  | {
    id: number;
    op: "configure";
    configId: number;
    path: string;
    home: LedgerHome;
    mayCreate: boolean;
    expectedLive: ProvedLive;
  }
  | {
    id: number;
    op: "append";
    configId: number;
    bytes: Uint8Array;
    path: string;
    home: LedgerHome;
  }
  | {
    id: number;
    op: "installSuccessor";
    configId: number;
    opened: LedgerSuccessorHandle;
    resumedUnproven?: boolean;
  }
  | {
    id: number;
    op: "detach";
  }
  | {
    id: number;
    op: "close";
  }
  | {
    id: number;
    op: "plainAppend";
    dir: string;
    path: string;
    line: string;
  }
  | {
    id: number;
    op: "setTestHold";
    buffer: SharedArrayBuffer | null;
  };

type CommandOf<T> = T extends { id: number } ? Omit<T, "id"> : never;
export type UsageAppendWorkerCommand = CommandOf<UsageAppendWorkerRequest>;

export type UsageAppendWorkerReply =
  | { id: number; ok: true; endOffset?: number; detachedFd?: number; retireFailure?: string; opened?: boolean; durationMs?: number }
  | {
    id: number;
    ok: false;
    stage: "open" | "verify" | "write" | "plain" | "control";
    code: string;
    error: string;
    refusedResume?: boolean;
    opened?: boolean;
    retireFailure?: string;
    durationMs?: number;
  };

declare const self: Worker;

const PLAIN_PERMISSION_RECHECK_MS = 1_000;
const TEST_HOLD_TIMEOUT_MS = 15_000;

let handle: LedgerHandle | null = null;
let resumedUnproven = false;
let mayCreate = false;
let expectedLive: ProvedLive = null;
let configuredId: number | null = null;
let configuredPath: string | null = null;

let ensuredPlainDir: { path: string; checkedAt: number } | null = null;
let ensuredPlainFile: { path: string; checkedAt: number } | null = null;
let testHoldView: Int32Array | null = null;

function maybeWaitTestHold(): void {
  if (!testHoldView) return;
  if (Atomics.load(testHoldView, 0) === 1) {
    Atomics.wait(testHoldView, 0, 1, TEST_HOLD_TIMEOUT_MS);
  }
}

function retireActiveHandle(): string | undefined {
  if (!handle) return undefined;
  const active = handle;
  handle = null;
  resumedUnproven = false;
  return retireLedgerHandle(active);
}

function plainPermissionCurrent(check: { path: string; checkedAt: number } | null, path: string, now: number): boolean {
  return check?.path === path && now >= check.checkedAt && now - check.checkedAt < PLAIN_PERMISSION_RECHECK_MS;
}

function ensurePlainDir(dir: string, now: number): void {
  if (plainPermissionCurrent(ensuredPlainDir, dir, now)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best-effort on platforms that ignore chmod */ }
  ensuredPlainDir = { path: dir, checkedAt: now };
}

function handleRequest(request: UsageAppendWorkerRequest): UsageAppendWorkerReply {
  if (request.op === "setTestHold") {
    testHoldView = request.buffer ? new Int32Array(request.buffer) : null;
    return { id: request.id, ok: true };
  }
  if (request.op === "configure") {
    const retireFailure = retireActiveHandle();
    configuredId = request.configId;
    configuredPath = request.path;
    mayCreate = request.mayCreate;
    expectedLive = request.expectedLive;
    resumedUnproven = false;
    return retireFailure !== undefined ? { id: request.id, ok: true, retireFailure } : { id: request.id, ok: true };
  }
  if (request.op === "installSuccessor") {
    const retireFailure = retireActiveHandle();
    configuredId = request.configId;
    handle = handleFor(request.opened);
    resumedUnproven = request.resumedUnproven ?? false;
    mayCreate = false;
    expectedLive = null;
    return retireFailure !== undefined ? { id: request.id, ok: true, retireFailure } : { id: request.id, ok: true };
  }
  if (request.op === "detach") {
    const detachedFd = handle?.fd;
    handle = null;
    resumedUnproven = false;
    return detachedFd !== undefined ? { id: request.id, ok: true, detachedFd } : { id: request.id, ok: true };
  }
  if (request.op === "close") {
    const retireFailure = retireActiveHandle();
    configuredId = null;
    configuredPath = null;
    return retireFailure !== undefined ? { id: request.id, ok: true, retireFailure } : { id: request.id, ok: true };
  }
  if (request.op === "append") {
    const startedAt = performance.now();
    // A respawned worker starts without mayCreate/expectedLive state; refuse loudly instead of bypassing checks.
    if (configuredId !== request.configId) {
      return {
        id: request.id,
        ok: false,
        stage: "open",
        code: "ELEDGER_WORKER_RESET",
        error: "usage ledger worker was reset before this append",
        durationMs: performance.now() - startedAt,
      };
    }
    let stage: "open" | "verify" | "write" = "open";
    let opened = false;
    let retireFailure: string | undefined;
    try {
      if (configuredPath !== null && configuredPath !== request.path) {
        retireFailure = retireActiveHandle();
      }
      configuredPath = request.path;
      if (!handle) {
        stage = "open";
        handle = openVerifiedLedger(request.path, request.home, mayCreate, () => {
          mayCreate = false;
          opened = true;
        }, expectedLive);
        expectedLive = null;
      } else {
        stage = "verify";
        try {
          reverifyLedger(handle, request.path, request.home);
        } catch (error) {
          if (resumedUnproven) {
            retireFailure = retireActiveHandle();
            return {
              id: request.id,
              ok: false,
              stage,
              code: ledgerErrorCode(error),
              error: error instanceof Error ? error.message : String(error),
              refusedResume: true,
              opened,
              ...(retireFailure !== undefined ? { retireFailure } : {}),
              durationMs: performance.now() - startedAt,
            };
          }
          retireFailure = retireActiveHandle();
          throw error;
        }
        resumedUnproven = false;
        mayCreate = false;
      }
      stage = "write";
      const active = handle;
      repairLedgerPermissions(active, Date.now());
      active.torn = true;
      if (!active.tailSettled) settleLedgerTail(active);
      active.tailSettled = false;
      maybeWaitTestHold();
      writeAll(active.fd, request.bytes);
      const endOffset = (active.endOffset += request.bytes.length);
      active.tailSettled = true;
      active.torn = false;
      return {
        id: request.id,
        ok: true,
        endOffset,
        opened,
        ...(retireFailure !== undefined ? { retireFailure } : {}),
        durationMs: performance.now() - startedAt,
      };
    } catch (error) {
      return {
        id: request.id,
        ok: false,
        stage,
        code: ledgerErrorCode(error),
        error: error instanceof Error ? error.message : String(error),
        opened,
        ...(retireFailure !== undefined ? { retireFailure } : {}),
        durationMs: performance.now() - startedAt,
      };
    }
  }
  const startedAt = performance.now();
  const now = Date.now();
  const doAppend = (): void => {
    ensurePlainDir(request.dir, now);
    const filePermissionsCurrent = plainPermissionCurrent(ensuredPlainFile, request.path, now);
    maybeWaitTestHold();
    appendFileSync(request.path, request.line, { encoding: "utf-8", mode: 0o600 });
    if (!filePermissionsCurrent) {
      try { chmodSync(request.path, 0o600); } catch { /* best-effort on platforms that ignore chmod */ }
      ensuredPlainFile = { path: request.path, checkedAt: now };
    }
  };
  try {
    try {
      doAppend();
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
      ensuredPlainDir = null;
      ensuredPlainFile = null;
      doAppend();
    }
    return { id: request.id, ok: true, durationMs: performance.now() - startedAt };
  } catch (error) {
    return {
      id: request.id,
      ok: false,
      stage: "plain",
      code: ledgerErrorCode(error),
      error: error instanceof Error ? error.message : String(error),
      durationMs: performance.now() - startedAt,
    };
  }
}

// Single thread owns usage.jsonl appends so every message executes in FIFO arrival order.
self.onmessage = (event: MessageEvent<UsageAppendWorkerRequest>) => {
  const request = event.data;
  let reply: UsageAppendWorkerReply;
  try {
    reply = handleRequest(request);
  } catch (error) {
    reply = {
      id: request.id,
      ok: false,
      stage: "control",
      code: ledgerErrorCode(error),
      error: error instanceof Error ? error.message : String(error),
    };
  }
  self.postMessage(reply);
};
