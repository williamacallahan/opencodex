import { QUOTA_HISTORY_LIMITS } from "./quota-history";

/** History as one side of a reconciliation holds it: raw, validated later by the history loader. */
export interface RawHistoryAccount { identity: string; samples: unknown[] }
export type RawHistory = Record<string, RawHistoryAccount>;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const observedAtOf = (sample: unknown): number => isRecord(sample) && typeof sample.observedAt === "number" ? sample.observedAt : Number.NEGATIVE_INFINITY;
const newestOf = (account: RawHistoryAccount): number => account.samples.reduce<number>((newest, sample) => Math.max(newest, observedAtOf(sample)), Number.NEGATIVE_INFINITY);
const sampleKey = (sample: unknown): string => {
  const row = isRecord(sample) ? sample : {};
  return JSON.stringify([row.observedAt, row.source, row.credentialGeneration, row.windows]);
};

/** The newer of two timestamped rows; a tie keeps the store's, which is the side that has been committed. */
export function newerByUpdatedAt<T>(store: T | undefined, legacy: T | undefined, updatedAt: (row: T) => number): T | undefined {
  if (store === undefined) return legacy;
  if (legacy === undefined) return store;
  return updatedAt(legacy) > updatedAt(store) ? legacy : store;
}

/**
 * Union the two histories per account. The same identity merges samples (equal observations count
 * once, the newest 200 stay); a different identity keeps the side that observed last, so a credential
 * replacement on either side wins as a whole. The result is clipped to the global history limits.
 */
export function mergeHistories(store: RawHistory, legacy: RawHistory): { version: 1; accounts: RawHistory } {
  const merged: RawHistory = {};
  for (const id of new Set([...Object.keys(store), ...Object.keys(legacy)])) {
    const left = store[id];
    const right = legacy[id];
    if (!left || !right) { merged[id] = (left ?? right)!; continue; }
    if (left.identity !== right.identity) { merged[id] = newestOf(right) > newestOf(left) ? right : left; continue; }
    const seen = new Set<string>();
    const samples = [...left.samples, ...right.samples].filter((sample) => {
      const key = sampleKey(sample);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => observedAtOf(a) - observedAtOf(b));
    merged[id] = { identity: left.identity, samples };
  }
  for (const account of Object.values(merged)) account.samples = account.samples.slice(-QUOTA_HISTORY_LIMITS.perAccount);
  // Drop the accounts that observed longest ago until the whole fits the account, sample and byte limits.
  const byRecency = Object.keys(merged).sort((a, b) => newestOf(merged[b]!) - newestOf(merged[a]!));
  const kept: RawHistory = {};
  let samples = 0;
  for (const id of byRecency) {
    const account = merged[id]!;
    if (Object.keys(kept).length >= QUOTA_HISTORY_LIMITS.accounts || samples + account.samples.length > QUOTA_HISTORY_LIMITS.samples) continue;
    kept[id] = account;
    samples += account.samples.length;
    if (new TextEncoder().encode(JSON.stringify({ version: 1, accounts: kept })).byteLength > QUOTA_HISTORY_LIMITS.bytes) {
      delete kept[id];
      samples -= account.samples.length;
    }
  }
  return { version: 1, accounts: kept };
}

