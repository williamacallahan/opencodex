import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileAsync, atomicWriteFileStreamed, windowsHardeningApplies } from "../config/atomic-write";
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
  /** `namesSqlite` is set when a malformed file still says `owner: "sqlite"`; with the switches unset only that is honored. */
  | { kind: "unreadable"; reason: string; namesSqlite: boolean }
  | { kind: "found"; marker: QuotaOwnerMarker };

/** With the switches unset a marker matters only if it names SQLite; malformed, unreadable and `json` markers are ignored. */
export function markerNamesSqlite(marker: QuotaMarkerRead): boolean {
  return (marker.kind === "found" && marker.marker.owner === "sqlite") || (marker.kind === "unreadable" && marker.namesSqlite);
}

export function readOwnerMarker(dir: string): QuotaMarkerRead {
  let text: string;
  try { text = readFileSync(join(dir, MARKER_FILENAME), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", reason: `the ownership marker cannot be read (${(error as NodeJS.ErrnoException).code ?? "I/O error"})`, namesSqlite: false };
  }
  const parsed = parseJson(text) as { owner?: unknown; store_id?: unknown; generation?: unknown } | undefined;
  if (parsed && (parsed.owner === "sqlite" || parsed.owner === "json") && typeof parsed.store_id === "string" && parsed.store_id !== ""
    && typeof parsed.generation === "number" && Number.isSafeInteger(parsed.generation) && parsed.generation >= 1)
    return { kind: "found", marker: { owner: parsed.owner, storeId: parsed.store_id, generation: parsed.generation } };
  return { kind: "unreadable", reason: "the ownership marker is malformed", namesSqlite: parsed?.owner === "sqlite" };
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

/**
 * The highest commit sequence this process has seen acknowledged for a store, kept outside the database so
 * a restored backup (same `store_id`, older rows) is detected. It is written at the import and then at most
 * every `HIGH_WATER_INTERVAL_MS` and at shutdown, so a rollback of the database by less than that many
 * seconds of commits is not detectable; anything older is.
 */
const HIGH_WATER_FILENAME = "codex-quota-highwater.json";
export const HIGH_WATER_INTERVAL_MS = 5 * 60_000;
export type QuotaHighWater = { kind: "absent" } | { kind: "unreadable" } | { kind: "found"; storeId: string; commitSeq: number };

export function readHighWater(dir: string): QuotaHighWater {
  let text: string;
  try { text = readFileSync(join(dir, HIGH_WATER_FILENAME), "utf8"); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
  const parsed = parseJson(text) as { store_id?: unknown; commit_seq?: unknown } | undefined;
  return parsed && typeof parsed.store_id === "string" && typeof parsed.commit_seq === "number" && Number.isSafeInteger(parsed.commit_seq) && parsed.commit_seq >= 0
    ? { kind: "found", storeId: parsed.store_id, commitSeq: parsed.commit_seq } : { kind: "unreadable" };
}

export function writeHighWater(dir: string, storeId: string, commitSeq: number): void {
  writeDurableFile(join(dir, HIGH_WATER_FILENAME), `${JSON.stringify({ version: 1, store_id: storeId, commit_seq: commitSeq })}\n`);
}

export interface HighWaterTarget { storeId: string; commitSeq: number }
export interface HighWaterOutcome { onWritten?: () => void; onFailed: (error: unknown) => void }

let highWaterInFlight: Promise<void> | undefined;
/** Every write still running, superseded ones included: a superseded write is still unlinking its temp file. */
const highWaterWrites = new Set<Promise<void>>();
let highWaterRerun = false;
let highWaterEpoch = 0;

/**
 * Write the commit high-water mark without holding the event loop for its fsyncs.
 *
 * The synchronous form fsynced the temp file and the directory on the main thread (about 16 ms
 * median and 140 ms worst on a production NVMe host), once per `HIGH_WATER_INTERVAL_MS`, and the store's
 * acknowledgement waited behind it. This form keeps the same durability (temp fsync, rename,
 * best-effort directory fsync) on the threadpool. At most one write is in flight per process; a
 * request that arrives meanwhile is folded into one rerun that reads `current()` again, so the
 * newest mark replaces any older queued one and two writes never race on the file. Windows keeps the
 * synchronous form, as every other config writer does, to exclude overlapping root ACL propagation.
 * Failures reach `atomicWriteFileAsync`'s `quota` failure counter and `onFailed`.
 */
export function scheduleHighWater(dir: string, current: () => HighWaterTarget | undefined, outcome: HighWaterOutcome): void {
  if (windowsHardeningApplies()) {
    const target = current();
    if (!target) return;
    try { writeHighWater(dir, target.storeId, target.commitSeq); outcome.onWritten?.(); } catch (error) { outcome.onFailed(error); }
    return;
  }
  if (highWaterInFlight) { highWaterRerun = true; return; }
  const run = (): void => {
    const target = current();
    if (!target) { highWaterInFlight = undefined; return; }
    const epoch = highWaterEpoch;
    const mine: Promise<void> = atomicWriteFileAsync(
      join(dir, HIGH_WATER_FILENAME),
      `${JSON.stringify({ version: 1, store_id: target.storeId, commit_seq: target.commitSeq })}\n`,
      undefined,
      undefined,
      { durable: true, atomicSyncRename: true, ownershipRoot: dir, shouldCommit: () => epoch === highWaterEpoch },
    ).then(
      () => { if (epoch === highWaterEpoch) outcome.onWritten?.(); },
      (error: unknown) => { if (epoch === highWaterEpoch) outcome.onFailed(error); },
    ).then(() => {
      highWaterWrites.delete(mine);
      if (epoch !== highWaterEpoch) return; // superseded: a newer chain owns the slot
      const again = highWaterRerun && current()?.commitSeq !== target.commitSeq;
      highWaterRerun = false;
      if (again) run(); else highWaterInFlight = undefined;
    });
    highWaterInFlight = mine;
    highWaterWrites.add(mine);
  };
  run();
}

/** A synchronous writer is about to publish the mark: an async write not yet at its rename must not land over it. */
export function supersedeHighWater(): void {
  highWaterEpoch += 1;
  highWaterRerun = false;
  highWaterInFlight = undefined;
}

/** Resolves once no high-water write is running, including superseded ones and the rerun a burst folded into. */
export async function settleHighWater(): Promise<void> {
  while (highWaterWrites.size > 0) await Promise.all([...highWaterWrites]);
}

export type QuotaOwnership =
  | { kind: "json" }
  | { kind: "import" }
  | { kind: "load"; storeId: string; generation: number; commitSeq: number }
  | { kind: "held"; reason: string };

/** Thrown for ownership the marker and the database do not settle; the caller holds inference and writes nothing. */
export class QuotaOwnershipAmbiguousError extends Error {}

/**
 * The marker and the database's own identity, reconciled. `stored` is the database as read (undefined when
 * there is none); it is only consulted with authority on.
 */
export function decideOwnership(input: { authority: boolean; marker: QuotaMarkerRead; stored: QuotaStoreContents | undefined; highWater?: QuotaHighWater }): QuotaOwnership {
  const { authority, marker, stored } = input;
  if (!authority) return markerNamesSqlite(marker)
    ? { kind: "held", reason: "the marker names SQLite as the owner but the authority switch is unset; the JSON is stale" } : { kind: "json" };
  if (marker.kind === "unreadable") return { kind: "held", reason: marker.reason };
  if (marker.kind === "absent") {
    return stored?.storeId === undefined ? { kind: "import" }
      : { kind: "held", reason: `the database carries identity ${stored.storeId} but no marker names an owner` };
  }
  const { owner, storeId, generation } = marker.marker;
  if (owner === "json") {
    return { kind: "held", reason: "the data was exported to the JSON; restart with both switches unset" };
  }
  if (!stored) return { kind: "held", reason: "the database named by the marker is missing" };
  if (stored.storeId === undefined) return { kind: "held", reason: "the database carries no identity (empty or replaced)" };
  if (stored.storeId !== storeId) return { kind: "held", reason: `the database identity ${stored.storeId} is not the marker's ${storeId}` };
  if ((stored.generation ?? 0) < generation) return { kind: "held", reason: `the database generation ${stored.generation} is older than the marker's ${generation}` };
  const highWater = input.highWater;
  if (highWater?.kind === "unreadable") return { kind: "held", reason: "the commit high-water file is malformed" };
  if (highWater?.kind === "found" && highWater.storeId === storeId && (stored.commitSeq ?? 0) < highWater.commitSeq)
    return { kind: "held", reason: `the database is behind its high-water mark (commit ${stored.commitSeq ?? 0} < ${highWater.commitSeq}); it looks restored from a backup` };
  return { kind: "load", storeId, generation, commitSeq: stored.commitSeq ?? 0 };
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
