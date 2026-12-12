import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, saveConfig, withConfigMutationLockAsync } from "../../src/config";
import { ConfigMutationLockError } from "../../src/config/mutation-lock";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused } from "../../src/oauth/account-auto-pause";
import { AccountRefusalStreaks } from "../../src/oauth/account-auto-pause-policy";
import { getValidAccessSnapshotForAccount } from "../../src/oauth";
import { getAccountSet, saveCredential, setAccountPaused, setActiveAccount } from "../../src/oauth/store";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const refusal = () => Response.json({ error: { type: "permission_error",
  message: "OAuth authentication is currently not allowed for this organization" } }, { status: 403 });
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const oldHome = process.env.OPENCODEX_HOME;
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ocx-auto-pause-retry-")); process.env.OPENCODEX_HOME = home; });
afterEach(() => {
  if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
  removeTreeWithRetry(home);
});

/** Holds the config mutation lock until `release()`. */
async function holdConfigLock() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let acquired!: () => void;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const held = withConfigMutationLockAsync(async () => { acquired(); await gate; });
  await ready;
  return { release: () => { release(); return held; } };
}

async function oauthFixture() {
  const name = "command-code";
  const config: OcxConfig = getDefaultConfig();
  config.providers = { [name]: { adapter: "openai-chat", baseUrl: "https://example.test/v1", authMode: "oauth", accountAutoPause: { enabled: true } } };
  config.defaultProvider = name;
  for (let n = 0; n < 2; n++) await saveCredential(name, { access: `synthetic-access-${n}`, refresh: `synthetic-refresh-${n}`,
    expires: Date.now() + 3_600_000, accountId: `synthetic-${n}`, source: "oauth" });
  const ids = getAccountSet(name)!.accounts.map(a => a.id);
  await setActiveAccount(name, ids[0]!);
  saveConfig(config);
  const snapshot = await getValidAccessSnapshotForAccount(name, ids[0]!);
  const capture = () => captureAccountAutoPauseAttempt(name, config.providers[name]!, { config, oauth: snapshot },
    new Headers({ authorization: `Bearer ${snapshot.accessToken}` }))!;
  return { name, ids, snapshot, capture };
}

test("the automatic pause fails fast on a held config lock instead of waiting", async () => {
  const f = await oauthFixture();
  const row = getAccountSet(f.name)!.accounts[0]!;
  const lock = await holdConfigLock();
  const started = performance.now();
  await expect(setAccountPaused(f.name, row.id, true, { generation: f.snapshot.generation, pauseRevision: row.pauseRevision,
    details: { reason: "subscription_expired", pausedAt: Date.now() } })).rejects.toBeInstanceOf(ConfigMutationLockError);
  expect(performance.now() - started).toBeLessThan(500);
  await lock.release();
  expect(getAccountSet(f.name)!.accounts[0]!.paused).not.toBe(true);
});

test("a pause lost to a held config lock lands by itself once the lock clears, with no further refusal", async () => {
  const f = await oauthFixture();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await f.capture()(refusal());
    const lock = await holdConfigLock();
    const response = await f.capture()(refusal());
    expect(wasAccountAutoPaused(response)).toBe(false);
    expect(getAccountSet(f.name)!.accounts[0]!.paused).not.toBe(true);
    await lock.release();
    for (let waited = 0; waited < 3_000 && getAccountSet(f.name)!.accounts[0]!.paused !== true; waited += 100) await sleep(100);
    expect(getAccountSet(f.name)!.accounts[0]!.paused).toBe(true);
  } finally { warn.mockRestore(); }
});

test("retries stop with one warning when the lock never clears, and each attempt is delayed", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const tracker = new AccountRefusalStreaks([5, 10, 15]);
    let attempts = 0;
    const pause = async () => { attempts++; throw new ConfigMutationLockError("busy"); };
    await expect(tracker.observe("k", "i", 1, Promise.resolve("subscription_expired"), false, () => true, pause)).rejects.toBeInstanceOf(ConfigMutationLockError);
    expect(attempts).toBe(1);
    await sleep(150);
    expect(attempts).toBe(4);
    expect(warn.mock.calls.filter(([text]) => String(text).includes("after retries"))).toHaveLength(1);
  } finally { warn.mockRestore(); }
});

test("a pending retry is cancelled when the streak resets or the account is no longer current", async () => {
  const tracker = new AccountRefusalStreaks([20]);
  let attempts = 0;
  const pause = async () => { attempts++; throw new ConfigMutationLockError("busy"); };
  await expect(tracker.observe("reset", "i", 1, Promise.resolve("subscription_expired"), false, () => true, pause)).rejects.toThrow();
  await tracker.observe("reset", "i", 1, Promise.resolve(undefined), true, () => true, pause);
  let live = true;
  await expect(tracker.observe("gone", "i", 1, Promise.resolve("subscription_expired"), false, () => live, pause)).rejects.toThrow();
  live = false;
  await sleep(80);
  expect(attempts).toBe(2);
});
