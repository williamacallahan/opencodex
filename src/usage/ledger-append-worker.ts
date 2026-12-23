import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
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
    op: "appendBatch";
    configId: number;
    rows: Uint8Array[];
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
  | { id: number; ok: true; endOffset?: number; endOffsets?: number[]; detachedFd?: number; retireFailure?: string; opened?: boolean; durationMs?: number }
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
let plainHandle: { path: string; fd: number; dev: bigint; ino: bigint; checkedAt: number } | null = null;
let testHoldView: Int32Array | null = null;

function closePlainHandle(): void {
  if (!plainHandle) return;
  const fd = plainHandle.fd;
  plainHandle = null;
  try { closeSync(fd); } catch { /* already closed */ }
}

function openPlainHandle(dir: string, path: string, now: number): { path: string; fd: number; dev: bigint; ino: bigint; checkedAt: number } {
  ensurePlainDir(dir, now);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, flags, 0o600);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      throw Object.assign(new Error("usage ledger path is not a regular file"), { code: "EISDIR" });
    }
    if ((Number(stat.mode) & 0o777) !== 0o600) {
      try { fchmodSync(fd, 0o600); } catch { /* best-effort on platforms that ignore chmod */ }
    }
    return { path, fd, dev: stat.dev, ino: stat.ino, checkedAt: now };
  } catch (error) {
    try { closeSync(fd); } catch { /* ignore */ }
    throw error;
  }
}

function ensurePlainHandle(dir: string, path: string, now: number): { path: string; fd: number; dev: bigint; ino: bigint; checkedAt: number } {
  if (plainHandle && plainHandle.path === path) {
    if (now >= plainHandle.checkedAt && now - plainHandle.checkedAt < PLAIN_PERMISSION_RECHECK_MS) {
      return plainHandle;
    }
    try {
      const current = lstatSync(path, { bigint: true });
      const opened = fstatSync(plainHandle.fd, { bigint: true });
      if (current.isFile() && current.dev === plainHandle.dev && current.ino === plainHandle.ino && opened.nlink > 0n) {
        if ((Number(opened.mode) & 0o777) !== 0o600) {
          try { fchmodSync(plainHandle.fd, 0o600); } catch { /* best-effort */ }
        }
        plainHandle.checkedAt = now;
        return plainHandle;
      }
    } catch {
      // Missing or replaced path: reopen below.
    }
  }
  closePlainHandle();
  plainHandle = openPlainHandle(dir, path, now);
  return plainHandle;
}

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
    closePlainHandle();
    const retireFailure = retireActiveHandle();
    configuredId = request.configId;
    configuredPath = request.path;
    mayCreate = request.mayCreate;
    expectedLive = request.expectedLive;
    resumedUnproven = false;
    return retireFailure !== undefined ? { id: request.id, ok: true, retireFailure } : { id: request.id, ok: true };
  }
  if (request.op === "installSuccessor") {
    closePlainHandle();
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
    closePlainHandle();
    configuredId = null;
    configuredPath = null;
    return retireFailure !== undefined ? { id: request.id, ok: true, retireFailure } : { id: request.id, ok: true };
  }
  if (request.op === "append" || request.op === "appendBatch") {
    closePlainHandle();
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
    const rows = request.op === "appendBatch" ? request.rows : [request.bytes];
    if (rows.length === 0) {
      return {
        id: request.id,
        ok: true,
        endOffset: handle?.endOffset ?? 0,
        endOffsets: [],
        opened: false,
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
      const payload = rows.length === 1 ? rows[0]! : Buffer.concat(rows);
      writeAll(active.fd, payload);
      let offset = active.endOffset;
      const endOffsets: number[] = [];
      for (const rowBytes of rows) {
        offset += rowBytes.length;
        endOffsets.push(offset);
      }
      active.endOffset = offset;
      active.tailSettled = true;
      active.torn = false;
      return {
        id: request.id,
        ok: true,
        endOffset: offset,
        ...(request.op === "appendBatch" ? { endOffsets } : {}),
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
  const bytes = Buffer.from(request.line, "utf-8");
  const doAppend = (): void => {
    const active = ensurePlainHandle(request.dir, request.path, now);
    maybeWaitTestHold();
    writeAll(active.fd, bytes);
  };
  try {
    try {
      doAppend();
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
      ensuredPlainDir = null;
      closePlainHandle();
      doAppend();
    }
    return { id: request.id, ok: true, durationMs: performance.now() - startedAt };
  } catch (error) {
    closePlainHandle();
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
