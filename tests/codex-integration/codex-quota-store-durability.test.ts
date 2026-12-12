import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkpointQuotaStore, closeQuotaStoreHandle, commitQuotaStore, commitSynchronousLevel, quotaStorePath, quotaStoreSynchronousForTests, wipeQuotaStore,
  type QuotaStoreChanges,
} from "../../src/codex/quota-store";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-quota-durability-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  closeQuotaStoreHandle();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const base = { quotaUpserts: [], quotaDeletes: [], sampleInserts: [], sampleDeletes: [] } satisfies QuotaStoreChanges;
const imported = (): QuotaStoreChanges => ({ ...base, identity: { storeId: "store-a", generation: 1 } });
const owned = (): QuotaStoreChanges => ({ ...base, expectStoreId: "store-a", quotaUpserts: [{ accountId: "a", quotaJson: "{}", mainPolicyJson: null }] });

describe("quota store write durability", () => {
  test("the write handle runs synchronous=NORMAL, and an import commit that syncs its log leaves it NORMAL again", () => {
    commitQuotaStore(home, imported());
    expect(quotaStoreSynchronousForTests()).toBe(1);
    commitQuotaStore(home, owned());
    expect(quotaStoreSynchronousForTests()).toBe(1);
  });

  test("only the import and a clear-all ask for a synced log; ordinary saves do not", () => {
    expect(commitSynchronousLevel(imported())).toBe("FULL");
    expect(commitSynchronousLevel(owned())).toBe("NORMAL");
    // A full-state save carries rows, so it is an ordinary save; a replaceAll with no rows is a clear-all.
    expect(commitSynchronousLevel({ ...base, replaceAll: true, expectStoreId: "store-a", quotaUpserts: owned().quotaUpserts })).toBe("NORMAL");
  });

  test("a clear-all commit and the wipe op both ask for a synced log, and leave the handle NORMAL", () => {
    expect(commitSynchronousLevel({ ...base, replaceAll: true, expectStoreId: "store-a" })).toBe("FULL");
    expect(commitSynchronousLevel({ ...base, replaceAll: true, identity: { storeId: "store-b", generation: 1 } })).toBe("FULL");
    commitQuotaStore(home, imported());
    commitQuotaStore(home, { ...base, replaceAll: true, expectStoreId: "store-a" });
    expect(quotaStoreSynchronousForTests()).toBe(1);
    expect(wipeQuotaStore(home)).toBeNumber();
    expect(quotaStoreSynchronousForTests()).toBe(1);
  });

  test("a completed checkpoint reports the commit sequence it covered", () => {
    commitQuotaStore(home, imported());
    commitQuotaStore(home, owned());
    commitQuotaStore(home, owned());
    expect(checkpointQuotaStore(home)).toBe(3);
  });

  test("a checkpoint that cannot cover the whole log reports nothing, so the previous mark stays", () => {
    commitQuotaStore(home, imported());
    expect(checkpointQuotaStore(home)).toBe(1);
    // A reader holding an older snapshot stops the checkpoint short of the commits made after it.
    const reader = new Database(quotaStorePath(home), { readonly: true });
    try {
      reader.exec("BEGIN");
      reader.query("SELECT count(*) FROM quota").get();
      commitQuotaStore(home, owned());
      commitQuotaStore(home, owned());
      expect(checkpointQuotaStore(home)).toBeUndefined();
    } finally {
      reader.exec("ROLLBACK");
      reader.close();
    }
    expect(checkpointQuotaStore(home)).toBe(3);
  });

  test("a directory with no store has nothing to checkpoint", () => {
    expect(checkpointQuotaStore(home)).toBeUndefined();
  });
});
