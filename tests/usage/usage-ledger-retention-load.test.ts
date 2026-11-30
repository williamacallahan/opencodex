import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstLoadTimePathTo } from "../helpers/import-graph";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/** What only the trim needs: the catalog and its schema, the engine, the run, the worker and its channel. The appender is the log path's own and already loads with it. */
const TRIM_MODULES = /\/src\/usage\/(archive-catalog[^/]*|archive-worker-lease|ledger-retention-(?:run|engine|channel|worker|resolve|files|objects|protocol))\.ts$/;

describe("loading the retention module", () => {
  let home: string;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.OPENCODEX_HOME;
    home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-retention-load-")));
    process.env.OPENCODEX_HOME = home;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    removeTreeWithRetry(home);
  });

  test("does not statically reach the catalog, the engine, the run or the worker", () => {
    expect(firstLoadTimePathTo("src/usage/ledger-retention.ts", path => TRIM_MODULES.test(path))).toBeNull();
  });

  test("checking the size of an unbound home opens no database and creates nothing", async () => {
    writeFileSync(join(home, "usage.jsonl"), "x".repeat(10));
    const { enforceUsageLedgerSizeLimit } = await import("../../src/usage/ledger-retention");
    expect(enforceUsageLedgerSizeLimit(2 * 1024 * 1024)).toMatchObject({ kind: expect.stringMatching(/unchanged|disabled/) });
    expect(existsSync(join(home, "usage-archive"))).toBe(false);
    expect(readdirSync(home).sort()).toEqual(["usage.jsonl"]);
  });
});
