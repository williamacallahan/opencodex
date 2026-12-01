import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { markCodexAccountValidated, saveCodexAccountCredential, readCodexAccountRecord } from "../../src/codex/account-store";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const credential = (accountId: string) => ({
  accessToken: `access-${accountId}`, refreshToken: `refresh-${accountId}`,
  expiresAt: Date.now() + 3_600_000, chatgptAccountId: accountId,
});

let home: TempHome;
beforeEach(() => {
  const ok = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => ok);
  setAsyncIcaclsRunnerForTests(async () => ok);
  home = createTempHome("ocx-identity-backfill-");
});
afterEach(async () => {
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null); setAsyncIcaclsRunnerForTests(null);
  home.remove();
});

describe("pool seat quota history identity backfill", () => {
  test("a seat stored without an identity gains one at the next locked load and keeps it", () => {
    const path = home.path("codex-accounts.json");
    writeFileSync(path, JSON.stringify({ legacy: { credential: credential("acct-legacy"), generation: 4 } }));
    expect(readCodexAccountRecord("legacy")?.quotaHistoryIdentity).toBeUndefined();

    // A locked load that changes nothing itself: only the backfill's own write can store the identity.
    markCodexAccountValidated("no-such-seat");
    const first = readCodexAccountRecord("legacy");
    expect(first?.quotaHistoryIdentity).toMatch(UUID_V4);
    expect(first?.generation).toBe(4);
    expect(JSON.parse(readFileSync(path, "utf8")).legacy.quotaHistoryIdentity).toBe(first?.quotaHistoryIdentity);

    saveCodexAccountCredential("third", credential("acct-third"));
    expect(readCodexAccountRecord("legacy")?.quotaHistoryIdentity).toBe(first?.quotaHistoryIdentity);
  });
});
