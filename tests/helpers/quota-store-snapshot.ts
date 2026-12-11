import { Database } from "bun:sqlite";
import { join } from "node:path";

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
