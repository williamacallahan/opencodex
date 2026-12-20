import { ConfigUninstallInProgressError } from "./config-ownership";
import type { FileIdentity } from "./file-identity";
import { UnsafeSqlitePathError } from "./private-sqlite-path";
import { SessionAffinitySqliteHandle, type SessionAffinityDelta } from "./session-affinity-sqlite";

export type SessionAffinityWorkerErrorCode = "CONFIG_UNINSTALL_IN_PROGRESS" | "UNSAFE_SQLITE_PATH";

export type SessionAffinityWorkerRequest =
  | {
    id: number;
    op: "commit";
    dbPath: string;
    home: string;
    legacyJsonPath?: string;
    delta: SessionAffinityDelta;
  }
  | { id: number; op: "checkpoint"; dbPath: string }
  | { id: number; op: "close"; dbPath: string; checkpoint: boolean }
  | { id: number; op: "shutdown" };

type CommandOf<T> = T extends { id: number } ? Omit<T, "id"> : never;
export type SessionAffinityWorkerCommand = CommandOf<SessionAffinityWorkerRequest>;

export type SessionAffinityWorkerReply =
  | { id: number; ok: true; durationMs?: number }
  | {
    id: number;
    ok: false;
    durationMs?: number;
    error: string;
    errorCode?: SessionAffinityWorkerErrorCode;
  };

declare const self: Worker;

/** Cache verified `migrated_json=1` state keyed by dbPath + exact file identity so handles close after every commit. */
const migratedIdentities = new Map<string, FileIdentity>();

function errorCodeOf(error: unknown): SessionAffinityWorkerErrorCode | undefined {
  if (error instanceof ConfigUninstallInProgressError) return "CONFIG_UNINSTALL_IN_PROGRESS";
  if (error instanceof UnsafeSqlitePathError) return "UNSAFE_SQLITE_PATH";
  return undefined;
}

function handleRequest(request: SessionAffinityWorkerRequest): SessionAffinityWorkerReply {
  if (request.op === "checkpoint") {
    return { id: request.id, ok: true };
  }
  if (request.op === "close") {
    migratedIdentities.delete(request.dbPath);
    return { id: request.id, ok: true };
  }
  if (request.op === "shutdown") {
    migratedIdentities.clear();
    return { id: request.id, ok: true };
  }
  const startedAt = performance.now();
  const handle = new SessionAffinitySqliteHandle(request.dbPath, request.home, { recordTelemetry: false });
  let checkpointOnClose = false;
  try {
    if (request.legacyJsonPath !== undefined) handle.setLegacyJsonPath(request.legacyJsonPath);
    const knownIdentity = migratedIdentities.get(request.dbPath);
    if (knownIdentity) handle.markMigratedIfIdentityMatches(knownIdentity);
    handle.commitDelta(request.delta);
    const finalIdentity = handle.getFileIdentity();
    if (finalIdentity && handle.isMigrated()) {
      migratedIdentities.set(request.dbPath, finalIdentity);
    } else {
      migratedIdentities.delete(request.dbPath);
    }
    checkpointOnClose = false;
    return { id: request.id, ok: true, durationMs: performance.now() - startedAt };
  } catch (error) {
    migratedIdentities.delete(request.dbPath);
    const errorCode = errorCodeOf(error);
    return {
      id: request.id,
      ok: false,
      durationMs: performance.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      ...(errorCode ? { errorCode } : {}),
    };
  } finally {
    // Always close before replying so main-thread readers/tests never hit SQLITE_BUSY on an idle worker handle.
    handle.close(checkpointOnClose);
  }
}

self.onmessage = (event: MessageEvent<SessionAffinityWorkerRequest>) => {
  self.postMessage(handleRequest(event.data));
};
