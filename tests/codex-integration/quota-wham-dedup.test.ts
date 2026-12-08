import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearAccountQuota,
  getAccountQuotaHistory,
  setAccountQuotaFromParsed,
} from "../../src/codex/quota";
import { saveCodexAccountCredential, capturePoolQuotaWriter } from "../../src/codex/account-store";
import { recoverStaleResponseStateTemps } from "../../src/responses/state/temp-recovery";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const dirs: string[] = [];
let prevHome: string | undefined;

function freshHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-quota-dedup-"));
  dirs.push(dir);
  prevHome ??= process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = dir;
  clearAccountQuota();
  return dir;
}

afterEach(() => {
  clearAccountQuota();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  prevHome = undefined;
  for (const dir of dirs.splice(0)) removeTreeWithRetry(dir);
});

describe("codex quota wham dedup and temp recovery", () => {
  test("deduplicates identical same-source wham samples within 5m while preserving source transitions", () => {
    freshHome();
    const cred = { accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 3600_000, chatgptAccountId: "acct-1" };
    const generation = saveCodexAccountCredential("pool-a", cred);
    const writer = capturePoolQuotaWriter("pool-a", { ...cred, generation })!;
    const raw = { shortPercent: 12, shortResetAt: Date.now() + 3600_000, weeklyPercent: 20, weeklyResetAt: Date.now() + 86400_000 };
    const t0 = Date.now() - 120_000;

    setAccountQuotaFromParsed("pool-a", raw, undefined, undefined, raw, { writer, observedAt: t0, source: "wham", raw }, true);
    setAccountQuotaFromParsed("pool-a", raw, undefined, undefined, raw, { writer, observedAt: t0 + 60_000, source: "wham", raw }, true);
    expect(getAccountQuotaHistory("pool-a").observations).toHaveLength(1);

    setAccountQuotaFromParsed("pool-a", raw, undefined, undefined, raw, { writer, observedAt: t0 + 70_000, source: "response-header", raw }, true);
    expect(getAccountQuotaHistory("pool-a").observations).toHaveLength(2);
    expect(getAccountQuotaHistory("pool-a").observations.map(row => row.source)).toEqual(["wham", "response-header"]);

    setAccountQuotaFromParsed("pool-a", raw, undefined, undefined, raw, { writer, observedAt: t0 + 90_000, source: "response-header", raw }, true);
    expect(getAccountQuotaHistory("pool-a").observations).toHaveLength(2);
  });

  test("temp recovery reclaims stale codex-quota-cache and provider-account-quota-cache temps", () => {
    const dir = freshHome();
    const staleCodex = join(dir, "codex-quota-cache.json.ocx.999999.1.tmp");
    const staleProvider = join(dir, "provider-account-quota-cache.json.ocx.999999.2.tmp");
    writeFileSync(staleCodex, "{}");
    writeFileSync(staleProvider, "{}");
    const oldTime = new Date(Date.now() - 30 * 60_000);
    utimesSync(staleCodex, oldTime, oldTime);
    utimesSync(staleProvider, oldTime, oldTime);

    const res = recoverStaleResponseStateTemps(dir, {
      isProcessAlive: () => false,
      bootTime: () => Date.now() - 60 * 60_000,
    });
    expect(res.removed).toBe(2);
    expect(existsSync(staleCodex)).toBe(false);
    expect(existsSync(staleProvider)).toBe(false);
  });
});
