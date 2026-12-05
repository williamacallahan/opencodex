import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cancelPendingAccountQuotaPersist,
  flushAccountQuotaPersistence,
  readPersistedAccountQuotas,
  readPersistedKiroVerdicts,
  schedulePersistAccountQuotas,
  settleAccountQuotaPersistForTests,
} from "../../src/providers/account-quota-disk";
import type { ProviderQuota } from "../../src/providers/quota-types";
import { kiroEvidenceIdentity } from "../../src/providers/kiro-account-state-disk";
import type { ProviderAccount } from "../../src/oauth/types";
import { CONFIG_UNINSTALL_MANIFEST, recordOwnedConfigPath } from "../../src/lib/config-ownership";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
let home: string;
const FILE = "provider-account-quota-cache.json";
const KEY = "cursor\u0000acct-a";

const settle = () => flushAccountQuotaPersistence();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-quota-persist-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  cancelPendingAccountQuotaPersist();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const quota = (percent: number, updatedAt = Date.now()): ProviderQuota => ({
  monthlyPercent: percent,
  updatedAt,
});

describe("provider account quota persistence", () => {
  test("Kiro rows require a stable identity without exposing credential fields", async () => {
    const account: ProviderAccount = { id: "acct-a", loginId: "11111111-1111-4111-8111-111111111111",
      credential: { access: "secret-access", refresh: "secret-refresh", expires: 0,
        email: "private@example.com", kiro: { profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/PRIVATE",
          clientId: "secret-client" } } };
    const key = "kiro\u0000acct-a";
    const identity = kiroEvidenceIdentity(account);
    schedulePersistAccountQuotas(() => [[key, { ...quota(45), identity }]]);
    await settle();
    const raw = readFileSync(join(home, FILE), "utf8");
    expect(raw).toContain(identity);
    expect(raw).toContain("monthlyPercent");
    for (const secret of ["secret-access", "secret-refresh", "private@example.com", "profile/PRIVATE", "secret-client"])
      expect(raw).not.toContain(secret);
    schedulePersistAccountQuotas(() => [[key, quota(45)]]);
    await settle();
    expect(readPersistedAccountQuotas().has(key)).toBe(false);
  });
  test("rows survive a restart", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
    await settle();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(15);
  });

  test("a stale snapshot is discarded rather than ordering the pool on old data", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15, Date.now() - 7 * 60 * 60_000)]]);
    await settle();
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("an agy observation outlives a restart for days; untagged Antigravity rows do not", async () => {
    const day = 24 * 60 * 60_000;
    const agy = "google-antigravity\u0000acct-agy";
    const observed = (age: number) => ({ ...quota(30, Date.now() - age), identity: "a".repeat(64) });
    schedulePersistAccountQuotas(() => [
      [agy, observed(2 * day)],
      ["google-antigravity\u0000acct-old", observed(9 * day)],
      ["google-antigravity\u0000acct-untagged", quota(30, Date.now() - 2 * day)],
    ]);
    await settle();
    expect([...readPersistedAccountQuotas().keys()]).toEqual([agy]);
  });

  test("an older Claude snapshot keeps its future weekly reset, not an undated five-hour reading", async () => {
    const now = Date.now();
    const week = "anthropic\u0000weekly";
    const next = "anthropic2\u0000next";
    const reading = {
      updatedAt: now - 7 * 60 * 60_000,
      anthropicCredentialGeneration: "a".repeat(64),
      fiveHourPercent: 100,
      weeklyPercent: 24,
      weeklyResetAt: now + 60 * 60_000,
    };
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, rows: {
      [week]: { ...reading, customWindows: { broken: true }, displayWindows: [null] },
      [next]: reading,
    } }));
    const expected = {
      updatedAt: reading.updatedAt, anthropicCredentialGeneration: reading.anthropicCredentialGeneration,
      weeklyPercent: 24, weeklyResetAt: reading.weeklyResetAt,
    };
    const loaded = readPersistedAccountQuotas(now);
    for (const key of [week, next]) expect(loaded.get(key)).toEqual(expected);
  });

  test("a corrupt file is ignored instead of breaking startup", async () => {
    writeFileSync(join(home, FILE), "{ not json");
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("a file from a future schema version is ignored", async () => {
    writeFileSync(join(home, FILE), JSON.stringify({ version: 2, rows: { [KEY]: quota(5) } }));
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("a missing file is not an error", async () => {
    expect(existsSync(join(home, FILE))).toBe(false);
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("the snapshot carries percentages only, never credentials or identities", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
    await settle();
    const raw = readFileSync(join(home, FILE), "utf8");
    expect(raw).toContain("monthlyPercent");
    for (const forbidden of ["access", "refresh", "Bearer", "@", "profileArn", "clientSecret"]) {
      expect(raw).not.toContain(forbidden);
    }
  });

  test("writes are debounced so a burst costs one file write", async () => {
    for (let i = 0; i < 5; i++) schedulePersistAccountQuotas(() => [[KEY, quota(i)]]);
    await settle();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(4);
  });

  test("a cancelled write leaves no file behind", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
    cancelPendingAccountQuotaPersist();
    await settle();
    expect(existsSync(join(home, FILE))).toBe(false);
  });
});

describe("provider quota snapshot deadlines", () => {
  let elapsed: number;
  let restoreClock: () => void;
  const advance = (ms: number) => {
    elapsed += ms;
    jest.advanceTimersByTime(ms);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    elapsed = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    restoreClock = () => clock.mockRestore();
  });

  afterEach(() => {
    cancelPendingAccountQuotaPersist();
    restoreClock();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test("a later snapshot follows an in-flight write", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(10)]]);
    advance(2_000);
    await Promise.resolve();
    schedulePersistAccountQuotas(() => [[KEY, quota(20)]]);
    advance(2_000);
    await settleAccountQuotaPersistForTests();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(20);
  });

  test("cancelling an in-flight write preserves the snapshot visible at cancellation", async () => {
    const path = join(home, FILE);
    const prior = JSON.stringify({ version: 1, rows: { [KEY]: quota(5) } });
    writeFileSync(path, prior);
    const next = quota(10);
    const admitted = Promise.withResolvers<void>();
    schedulePersistAccountQuotas(() => {
      admitted.resolve();
      return [[KEY, next]];
    });
    advance(2_000);
    await admitted.promise;
    // Windows publishes in the admitted turn; the asynchronous writer is still preparing its temp.
    const visibleAtCancel = readFileSync(path, "utf8");
    cancelPendingAccountQuotaPersist();
    await settleAccountQuotaPersistForTests();
    expect(readFileSync(path, "utf8")).toBe(visibleAtCancel);
    if (process.platform === "win32") {
      expect([...readPersistedAccountQuotas()]).toEqual([[KEY, next]]);
    } else expect(visibleAtCancel).toBe(prior);
  });

  test("a snapshot write registers its file with the home's uninstall manifest", async () => {
    recordOwnedConfigPath(home, join(home, "seed.json"));
    schedulePersistAccountQuotas(() => [[KEY, quota(10)]]);
    advance(2_000);
    await settleAccountQuotaPersistForTests();
    const manifest = JSON.parse(readFileSync(join(home, CONFIG_UNINSTALL_MANIFEST), "utf8")) as { paths: string[] };
    expect(manifest.paths.map(entry => entry.split(/[\\/]/).pop())).toContain(FILE);
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(10);
  });

  test("a snapshot write publishes nothing once the uninstall tombstone exists", async () => {
    recordOwnedConfigPath(home, join(home, "seed.json"));
    const manifestPath = join(home, CONFIG_UNINSTALL_MANIFEST);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as object;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, uninstallStartedAt: Date.now() }, null, 2) + "\n");
    schedulePersistAccountQuotas(() => [[KEY, quota(10)]]);
    advance(2_000);
    await settleAccountQuotaPersistForTests();
    expect(existsSync(join(home, FILE))).toBe(false);
  });

  test("a short burst keeps the 2000 ms idle debounce", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(10)]]);
    advance(100);
    schedulePersistAccountQuotas(() => [[KEY, quota(20)]]);
    advance(1_999);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    await settleAccountQuotaPersistForTests();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(20);
  });

  test("sustained updates persist the latest row and verdict callbacks at ten seconds", async () => {
    const key = "kiro\u0000acct-a";
    const identity = "a".repeat(64);
    for (let batch = 0; batch < 2; batch++) {
      for (let update = 1; update <= 10; update++) {
        const percent = batch * 10 + update;
        schedulePersistAccountQuotas(() => [[key, { ...quota(percent), identity }]],
          () => [[key, { exhausted: percent >= 20, identity, observedAt: Date.now() }]]);
        advance(1_000);
      }
      await settleAccountQuotaPersistForTests();
      expect(readPersistedAccountQuotas().get(key)?.monthlyPercent).toBe((batch + 1) * 10);
      expect(readPersistedKiroVerdicts().get(key)?.exhausted).toBe(batch === 1);
    }
  });

  test("cancellation resets the deadline before the next home schedules a write", async () => {
    const oldHome = home;
    for (let update = 0; update < 9; update++) {
      schedulePersistAccountQuotas(() => [[KEY, quota(update)]]);
      advance(1_000);
    }
    cancelPendingAccountQuotaPersist();
    home = mkdtempSync(join(tmpdir(), "ocx-quota-persist-next-"));
    process.env.OPENCODEX_HOME = home;
    try {
      schedulePersistAccountQuotas(() => [["cursor\u0000new-account", quota(15)]]);
      advance(1_999);
      expect(existsSync(join(home, FILE))).toBe(false);
      expect(existsSync(join(oldHome, FILE))).toBe(false);
      advance(1);
      await settleAccountQuotaPersistForTests();
      expect([...readPersistedAccountQuotas().keys()]).toEqual(["cursor\u0000new-account"]);
    } finally {
      removeTreeWithRetry(oldHome);
    }
  });

  test("a failed write remains best-effort and the next update gets a fresh debounce", async () => {
    mkdirSync(join(home, FILE));
    schedulePersistAccountQuotas(() => [[KEY, quota(10)]]);
    expect(() => advance(2_000)).not.toThrow();
    await settleAccountQuotaPersistForTests();
    rmdirSync(join(home, FILE));
    advance(10_000);
    schedulePersistAccountQuotas(() => [[KEY, quota(20)]]);
    advance(1_999);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    await settleAccountQuotaPersistForTests();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(20);
  });
});

// #7815: a cache write under the config root waits out an overlapping optional config-root ACL
// flight, whose inheritance would otherwise race the new file's explicit grant.
test("a snapshot write waits for an in-flight config-root ACL flight, then lands", async () => {
  const acl = await import("../../src/lib/windows-secret-acl");
  const { setSyntheticWindowsPrincipalForTests } = await import("../../src/lib/windows-user-principal");
  const success = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  acl.resetHardenedStateForTests();
  acl.setPlatformForTests("win32");
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
  acl.setIcaclsRunnerForTests(() => success);
  acl.setAsyncIcaclsRunnerForTests(async () => { entered(); await held; return success; });
  try {
    const flight = acl.hardenSecretDirAsync(home, { required: false });
    await started;
    try {
      schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
      await flushAccountQuotaPersistence(50);
      expect(existsSync(join(home, FILE))).toBe(false);
    } finally { release(); await flight; }
    await flushAccountQuotaPersistence();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(15);
  } finally {
    acl.setAsyncIcaclsRunnerForTests(null);
    acl.setIcaclsRunnerForTests(null);
    acl.setPlatformForTests(null);
    setSyntheticWindowsPrincipalForTests(null);
    acl.resetHardenedStateForTests();
  }
});

test("a snapshot still waiting for ACL admission is dropped by cancellation", async () => {
  const acl = await import("../../src/lib/windows-secret-acl");
  const { setSyntheticWindowsPrincipalForTests } = await import("../../src/lib/windows-user-principal");
  const success = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  acl.resetHardenedStateForTests();
  acl.setPlatformForTests("win32");
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
  acl.setIcaclsRunnerForTests(() => success);
  acl.setAsyncIcaclsRunnerForTests(async () => { entered(); await held; return success; });
  try {
    const flight = acl.hardenSecretDirAsync(home, { required: false });
    await started;
    try {
      schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
      await flushAccountQuotaPersistence(50);
      // The timer fired and the write is waiting; a clear must still win.
      cancelPendingAccountQuotaPersist();
    } finally { release(); await flight; }
    await flushAccountQuotaPersistence();
    expect(existsSync(join(home, FILE))).toBe(false);
  } finally {
    acl.setAsyncIcaclsRunnerForTests(null);
    acl.setIcaclsRunnerForTests(null);
    acl.setPlatformForTests(null);
    setSyntheticWindowsPrincipalForTests(null);
    acl.resetHardenedStateForTests();
  }
});

test("Anthropic rows with valid generation and future resets survive > 6h up to 8d; resetless rows still expire at 6h", async () => {
  const day = 24 * 60 * 60_000;
  const now = Date.now();
  const futureKey = "anthropic\u0000acct-future";
  const tooOldKey = "anthropic\u0000acct-too-old";
  const noResetKey = "anthropic\u0000acct-no-reset";
  const expiredResetKey = "anthropic\u0000acct-expired-reset";
  const gen = "b".repeat(64);
  schedulePersistAccountQuotas(() => [
    [futureKey, { fiveHourPercent: 20, fiveHourResetAt: now - 60_000, weeklyPercent: 35, weeklyResetAt: now + 5 * day, updatedAt: now - 2 * day, anthropicCredentialGeneration: gen }],
    [tooOldKey, { weeklyPercent: 35, weeklyResetAt: now + day, updatedAt: now - 9 * day, anthropicCredentialGeneration: gen }],
    [noResetKey, { fiveHourPercent: 20, updatedAt: now - 2 * day, anthropicCredentialGeneration: gen }],
    [expiredResetKey, { fiveHourPercent: 20, fiveHourResetAt: now - 1_000, updatedAt: now - 2 * day, anthropicCredentialGeneration: gen }],
  ]);
  await settle();
  const restored = readPersistedAccountQuotas(now);
  expect([...restored.keys()]).toEqual([futureKey]);
  expect(restored.get(futureKey)?.weeklyPercent).toBe(35);
});
