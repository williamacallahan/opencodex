import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelPendingAccountQuotaPersist, readPersistedAccountQuotas, schedulePersistAccountQuotas } from "../../src/providers/account-quota-disk";
import { runOptionalAsyncFlushHooks } from "../../src/lib/optional-shutdown-hooks";
import type { ProviderQuota } from "../../src/providers/quota-types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
const KEY = "cursor\u0000acct-a";
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-quota-flush-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  cancelPendingAccountQuotaPersist();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("provider account quota snapshot at shutdown", () => {
  test("a snapshot still waiting on its debounce timer is on disk once the shutdown flush hooks settle", async () => {
    const quota: ProviderQuota = { monthlyPercent: 21, updatedAt: Date.now() };
    schedulePersistAccountQuotas(() => [[KEY, quota]]);
    expect(existsSync(join(home, "provider-account-quota-cache.json"))).toBe(false);
    await runOptionalAsyncFlushHooks();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(21);
  });
});
