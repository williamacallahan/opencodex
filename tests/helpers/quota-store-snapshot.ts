import { Database } from "bun:sqlite";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { commitQuotaStore, wipeQuotaStore } from "../../src/codex/quota-store";

/** The committed quota store as the retired JSON snapshot looked, so assertions read the same evidence. */
export function readQuotaStoreSnapshot(home: string): {
  version: 1;
  quotas: Record<string, { weeklyPercent: number; updatedAt: number }>;
  mainPolicyQuota?: { identityKey: string; quota: Record<string, unknown> };
  history: { version: 1; accounts: Record<string, { identity: string; samples: Record<string, unknown>[] }> };
} {
  const db = new Database(join(home, "codex-quota.sqlite"), { readonly: true });
  try {
    const snapshot: ReturnType<typeof readQuotaStoreSnapshot> = { version: 1, quotas: {}, history: { version: 1, accounts: {} } };
    for (const row of db.query<{ accountId: string; quotaJson: string | null; mainPolicyJson: string | null }, []>("SELECT accountId, quotaJson, mainPolicyJson FROM quota").all()) {
      if (row.quotaJson !== null) snapshot.quotas[row.accountId] = JSON.parse(row.quotaJson);
      if (row.mainPolicyJson !== null) snapshot.mainPolicyQuota = JSON.parse(row.mainPolicyJson);
    }
    const samples = db.query<{ accountId: string; historyIdentity: string; observedAt: number; source: string; credentialGeneration: number; windowsJson: string }, []>(
      "SELECT accountId, historyIdentity, observedAt, source, credentialGeneration, windowsJson FROM sample ORDER BY accountId, observedAt, seq").all();
    for (const row of samples) {
      const account = snapshot.history.accounts[row.accountId] ??= { identity: row.historyIdentity, samples: [] };
      account.samples.push({ observedAt: row.observedAt, source: row.source, credentialGeneration: row.credentialGeneration, windows: JSON.parse(row.windowsJson) });
    }
    return snapshot;
  } finally { db.close(); }
}

/** Replace the store's rows with a snapshot of the same shape, as a restart that found different evidence would see them. */
export function writeQuotaStoreSnapshot(home: string, snapshot: Omit<ReturnType<typeof readQuotaStoreSnapshot>, "history"> & Partial<Pick<ReturnType<typeof readQuotaStoreSnapshot>, "history">>): void {
  wipeQuotaStore(home);
  const quotaUpserts = Object.entries(snapshot.quotas).map(([accountId, quota]) => ({
    accountId, quotaJson: JSON.stringify(quota),
    mainPolicyJson: accountId === "__main__" && snapshot.mainPolicyQuota ? JSON.stringify(snapshot.mainPolicyQuota) : null,
  }));
  if (snapshot.mainPolicyQuota && !snapshot.quotas.__main__) quotaUpserts.push({ accountId: "__main__", quotaJson: null, mainPolicyJson: JSON.stringify(snapshot.mainPolicyQuota) });
  let seq = 1;
  const sampleInserts = Object.entries(snapshot.history?.accounts ?? {}).flatMap(([accountId, account]) => account.samples.map(sample => ({
    accountId, historyIdentity: account.identity, observedAt: sample.observedAt as number, seq: seq++, source: sample.source as string,
    credentialGeneration: sample.credentialGeneration as number, windowsJson: JSON.stringify(sample.windows),
  })));
  commitQuotaStore(home, { quotaUpserts, quotaDeletes: [], sampleInserts, sampleDeletes: [] });
}

/** Return a home to its pre-migration state (no store), so a legacy JSON fixture written next is imported. */
export function removeQuotaStoreFiles(home: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) unlinkIfPresent(join(home, `codex-quota.sqlite${suffix}`));
}

function unlinkIfPresent(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
