import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileStreamed } from "../config/atomic-write";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import type { QuotaStoreContents } from "./quota-store";
import type { StoredAccountQuota } from "./quota-types";

/**
 * The durable handoff between the two stores, in both directions. The sidecar file names which store
 * owns the data (`sqlite` or `json`) and is written with fsync of the file and its directory; the
 * SQLite meta row repeats it from inside the commit. Enabling authority imports the JSON exactly once
 * (while the sidecar does not say `sqlite`); disabling it exports the store to the JSON exactly once
 * and flips the sidecar to `json`; enabling again imports the JSON written since. No timestamp is read.
 */
const HANDOFF_FILENAME = "codex-quota-handoff.json";
export interface QuotaHandoff { owner: "sqlite" | "json"; epoch: number }

function readHandoff(dir: string): QuotaHandoff | undefined {
  let text: string;
  try { text = readFileSync(join(dir, HANDOFF_FILENAME), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = parseJson(text) as Partial<QuotaHandoff> | undefined;
  return parsed && (parsed.owner === "sqlite" || parsed.owner === "json") && Number.isSafeInteger(parsed.epoch) && parsed.epoch! >= 0
    ? { owner: parsed.owner, epoch: parsed.epoch! } : undefined;
}

/**
 * The string writer fsyncs neither the file nor its directory, and the handoff decides which store
 * wins after a power loss. The streamed form fsyncs the temp file before the rename and the parent
 * directory after it.
 */
export function writeDurableFile(path: string, content: string): void {
  const bytes = Buffer.from(content, "utf8");
  atomicWriteFileStreamed(path, (descriptor) => {
    let written = 0;
    while (written < bytes.length) written += writeSync(descriptor, bytes, written, bytes.length - written);
  }, {}, { strictDirectorySync: true });
}

export function writeHandoff(dir: string, owner: QuotaHandoff["owner"], epoch: number): void {
  writeDurableFile(join(dir, HANDOFF_FILENAME), `${JSON.stringify({ version: 1, owner, epoch })}\n`);
}

/** The store's own record of the handoff, parsed. */
export function parseStoreHandoff(value: string | undefined): QuotaHandoff | undefined {
  const match = value === undefined ? null : /^(sqlite|json):(\d+)$/.exec(value);
  if (!match) return undefined;
  const epoch = Number(match[2]);
  return Number.isSafeInteger(epoch) ? { owner: match[1] as QuotaHandoff["owner"], epoch } : undefined;
}

/**
 * The sidecar marker and the store's committed record, reconciled. A marker naming SQLite is honored
 * only by a database whose committed epoch equals it, so a replacement database (restored, recreated,
 * or one with no quota tables) can never stand in for the one that holds the hard lock. The one
 * legitimate gap is a crash between an import's acknowledged commit (`sqlite:<epoch + 1>`) and its
 * sidecar write. A sidecar lost or left unreadable by a power cut still lets the committed record
 * decide. A mismatch throws, so the caller holds inference and never writes the database.
 */
export function reconcileHandoff(sidecar: QuotaHandoff | undefined, stored: QuotaStoreContents | undefined): QuotaHandoff | undefined {
  const committed = parseStoreHandoff(stored?.handoff);
  if (!sidecar) return committed;
  if (sidecar.owner === "sqlite") {
    if (committed?.owner === "sqlite" && committed.epoch === sidecar.epoch) return sidecar;
    throw quotaOwnershipMismatch(sidecar, stored === undefined ? "the database is missing" : stored.handoff === undefined ? "the database carries no ownership epoch" : `the database committed ${stored.handoff}`);
  }
  if (!committed || committed.epoch <= sidecar.epoch) return sidecar;
  if (committed.owner === "sqlite" && committed.epoch === sidecar.epoch + 1) return committed;
  throw quotaOwnershipMismatch(sidecar, `the database committed ${stored?.handoff}`);
}

function quotaOwnershipMismatch(sidecar: QuotaHandoff, reason: string): Error {
  const message = `quota store ownership epoch does not match the marker (${sidecar.owner}:${sidecar.epoch}; ${reason}); inference stays held and the database is left untouched`;
  console.error(`[codex-quota] ${message}`);
  return new Error(message);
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

export function readHandoffSafely(dir: string): QuotaHandoff | undefined {
  try { return readHandoff(dir); } catch { return undefined; }
}

export type QuotaHandoffAction = "export" | "reimport";
export interface QuotaHandoffResult { action: QuotaHandoffAction; owner: QuotaHandoff["owner"]; epoch: number; changed: boolean }

/** The JSON an operator edited, which must parse as a snapshot: a malformed edit fails the action, never falls back to the store. */
export function readEditedSnapshotText(dir: string): string {
  const path = join(dir, QUOTA_CACHE_FILENAME);
  let text: string;
  try { text = readQuotaCacheBounded(path); } catch (error) {
    throw new Error(`the quota JSON cannot be re-imported: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "the file is missing" : "it cannot be read"}; ownership is unchanged`);
  }
  const parsed = parseJson(text) as QuotaDiskFile | undefined;
  if (!(parsed && parsed.version === 1 && parsed.quotas && typeof parsed.quotas === "object"))
    throw new Error("the quota JSON cannot be re-imported: it is not a valid snapshot; ownership is unchanged");
  return text;
}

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
