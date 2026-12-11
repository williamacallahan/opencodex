import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAccountQuota, flushQuotaObservationsForTests, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { boundedAcknowledge, boundedSettle, runOptionalAsyncFlushHooks } from "../../src/lib/optional-shutdown-hooks";
import { removeTreeWithRetry } from "../helpers/remove-tree";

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
    expect(existsSync(join(home, "codex-quota-cache.json"))).toBe(false);
    await runOptionalAsyncFlushHooks();
    const stored = JSON.parse(readFileSync(join(home, "codex-quota-cache.json"), "utf8")).quotas;
    expect(stored["pool-a"].weeklyPercent).toBe(33);
  });

  test("a flush never waits longer than its bound for a write that does not finish", async () => {
    const started = Date.now();
    await boundedSettle(new Promise(() => {}), 50);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("bounded acknowledgment", () => {
  test("reports whether the work finished inside the bound instead of passing a timeout off as success", async () => {
    expect(await boundedAcknowledge(new Promise(() => {}), 30)).toBe(false);
    expect(await boundedAcknowledge(Promise.resolve(), 1_000)).toBe(true);
  });
});
