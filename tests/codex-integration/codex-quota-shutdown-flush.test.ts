import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAccountQuota, flushQuotaObservationsForTests, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { boundedSettle, runOptionalAsyncFlushHooks } from "../../src/lib/optional-shutdown-hooks";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { readQuotaStoreSnapshot } from "../helpers/quota-store-snapshot";

const previousHome = process.env.OPENCODEX_HOME;
let home: string;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocx-codex-quota-flush-"));
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  await flushQuotaObservationsForTests();
});

afterEach(async () => {
  clearAccountQuota();
  await flushQuotaObservationsForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("Codex quota snapshot at shutdown", () => {
  test("a snapshot still waiting on its debounce timer is on disk once the shutdown flush hooks settle", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 33 });
    // The 250 ms debounce has not fired, so nothing is written yet.
    expect(existsSync(join(home, "codex-quota.sqlite"))).toBe(false);
    await runOptionalAsyncFlushHooks();
    const stored = readQuotaStoreSnapshot(home).quotas;
    expect(stored["pool-a"].weeklyPercent).toBe(33);
  });

  test("a flush never waits longer than its bound for a write that does not finish", async () => {
    const started = Date.now();
    await boundedSettle(new Promise(() => {}), 50);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
