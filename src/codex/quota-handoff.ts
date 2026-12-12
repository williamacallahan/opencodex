import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileStreamed } from "../config/atomic-write";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import type { QuotaStoreContents } from "./quota-store";
import type { StoredAccountQuota } from "./quota-types";

/**
 * Who owns the quota data, decided by one marker file and one database identity, never by a timestamp.
 *
 * Ownership moves one way. The only automatic transition is JSON to SQLite, once: the first start with
 * authority on and no database identity imports the JSON in one transaction that also stamps the store's
 * identity (`store_id`, `generation = 1`), then writes the marker. The only way back is the operator's
 * export, which writes the JSON from memory and flips the marker to `json`. Everything that is not an
 * unambiguous match is held: no store is written and no side is picked.
 */
const MARKER_FILENAME = "codex-quota-handoff.json";
export interface QuotaOwnerMarker { owner: "sqlite" | "json"; storeId: string; generation: number }
export type QuotaMarkerRead =
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string }
  | { kind: "found"; marker: QuotaOwnerMarker };

export function readOwnerMarker(dir: string): QuotaMarkerRead {
  let text: string;
  try { text = readFileSync(join(dir, MARKER_FILENAME), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", reason: `the ownership marker cannot be read (${(error as NodeJS.ErrnoException).code ?? "I/O error"})` };
  }
  const parsed = parseJson(text) as { owner?: unknown; store_id?: unknown; generation?: unknown } | undefined;
  if (parsed && (parsed.owner === "sqlite" || parsed.owner === "json") && typeof parsed.store_id === "string" && parsed.store_id !== ""
    && typeof parsed.generation === "number" && Number.isSafeInteger(parsed.generation) && parsed.generation >= 1)
    return { kind: "found", marker: { owner: parsed.owner, storeId: parsed.store_id, generation: parsed.generation } };
  return { kind: "unreadable", reason: "the ownership marker is malformed" };
}

/**
 * The string writer fsyncs neither the file nor its directory, and the marker decides which store wins
 * after a power loss. The streamed form fsyncs the temp file before the rename and the parent directory
 * after it, and the strict flag makes a failed directory sync fail the write.
 */
export function writeDurableFile(path: string, content: string): void {
  const bytes = Buffer.from(content, "utf8");
  atomicWriteFileStreamed(path, (descriptor) => {
    let written = 0;
    while (written < bytes.length) written += writeSync(descriptor, bytes, written, bytes.length - written);
  }, {}, { strictDirectorySync: true });
}

export function writeOwnerMarker(dir: string, marker: QuotaOwnerMarker): void {
  writeDurableFile(join(dir, MARKER_FILENAME), `${JSON.stringify({ version: 2, owner: marker.owner, store_id: marker.storeId, generation: marker.generation })}\n`);
}

export type QuotaOwnership =
  | { kind: "json" }
  | { kind: "import" }
  | { kind: "load"; storeId: string; generation: number }
  | { kind: "held"; reason: string };

/** Thrown for ownership the marker and the database do not settle; the caller holds inference and writes nothing. */
export class QuotaOwnershipAmbiguousError extends Error {}

/**
 * The marker and the database's own identity, reconciled. `stored` is the database as read (undefined when
 * there is none); it is only consulted with authority on.
 */
export function decideOwnership(input: { authority: boolean; marker: QuotaMarkerRead; stored: QuotaStoreContents | undefined }): QuotaOwnership {
  const { authority, marker, stored } = input;
  if (marker.kind === "unreadable") return { kind: "held", reason: marker.reason };
  if (marker.kind === "absent") {
    if (!authority) return { kind: "json" };
    return stored?.storeId === undefined ? { kind: "import" }
      : { kind: "held", reason: `the database carries identity ${stored.storeId} but no marker names an owner` };
  }
  const { owner, storeId, generation } = marker.marker;
  if (owner === "json") {
    return authority ? { kind: "held", reason: "the data was exported to the JSON; restart with both switches unset" } : { kind: "json" };
  }
  if (!authority) return { kind: "held", reason: "the marker names SQLite as the owner but the authority switch is unset; the JSON is stale" };
  if (!stored) return { kind: "held", reason: "the database named by the marker is missing" };
  if (stored.storeId === undefined) return { kind: "held", reason: "the database carries no identity (empty or replaced)" };
  if (stored.storeId !== storeId) return { kind: "held", reason: `the database identity ${stored.storeId} is not the marker's ${storeId}` };
  if ((stored.generation ?? 0) < generation) return { kind: "held", reason: `the database generation ${stored.generation} is older than the marker's ${generation}` };
  return { kind: "load", storeId, generation };
}

const parseObject = (text: string | null): Record<string, unknown> | undefined => {
  const parsed = text === null ? undefined : parseJson(text);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
};

/** A committed store as the snapshot the loader takes: quotas, the main policy row, and the latest identity's history. */
export function snapshotFromStore(stored: QuotaStoreContents): QuotaDiskFile {
  const quotas: Record<string, StoredAccountQuota> = {};
  let mainPolicy: unknown;
  for (const row of stored.quotas) {
    const quota = parseObject(row.quotaJson);
    if (quota) quotas[row.accountId] = quota as unknown as StoredAccountQuota;
    if (row.accountId === MAIN_CODEX_ACCOUNT_ID) mainPolicy = parseObject(row.mainPolicyJson);
  }
  const accounts: Record<string, { identity: string; samples: unknown[] }> = {};
  for (const row of stored.samples) {
    const sample = { observedAt: row.observedAt, source: row.source, credentialGeneration: row.credentialGeneration, windows: parseJson(row.windowsJson) };
    const account = accounts[row.accountId];
    // Rows arrive in seq order: a later identity replaced the earlier one.
    if (!account || account.identity !== row.historyIdentity) accounts[row.accountId] = { identity: row.historyIdentity, samples: [sample] };
    else account.samples.push(sample);
  }
  return { version: 1, quotas, ...(mainPolicy ? { mainPolicyQuota: mainPolicy as MainPolicyQuota } : {}), history: { version: 1, accounts } };
}

export type QuotaHandoffAction = "export";
export interface QuotaHandoffResult { action: QuotaHandoffAction; owner: "json"; generation: number; changed: boolean }

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The legacy file is malformed, oversized or not a regular file; unreadable is an I/O failure instead. */
export class LegacyQuotaCacheInvalidError extends Error {}

/** A cache read is bounded even if a file grows between stat and read. */
export function readQuotaCacheBounded(path: string): string {
  const limit = 4 * 1024 * 1024;
  const flags = fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new LegacyQuotaCacheInvalidError("quota cache exceeds bounds");
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - total));
      const size = readSync(fd, chunk, 0, chunk.length, null);
      if (!size) return Buffer.concat(chunks, total).toString("utf8");
      chunks.push(chunk.subarray(0, size)); total += size;
    }
    throw new LegacyQuotaCacheInvalidError("quota cache exceeds bounds");
  } finally { closeSync(fd); }
}

/** Legacy snapshot, read once by the SQLite migration (quota, private non-secret publication UUIDs and policy identity; never token-derived fingerprints). */
export const QUOTA_CACHE_FILENAME = "codex-quota-cache.json";

export type QuotaDiskFile = {
  version: 1;
  quotas: Record<string, StoredAccountQuota>;
  mainPolicyQuota?: MainPolicyQuota;
  history?: unknown;
};

export type MainPolicyQuota = { identityKey: string; quota: StoredAccountQuota };
