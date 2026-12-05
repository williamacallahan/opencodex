import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveHostCapable } from "../helpers/archive-host";

test.skipIf(!archiveHostCapable)("a trim opening whose commit succeeded but reply failed remains owed", async () => {
  const previous = process.env.OPENCODEX_HOME;
  const safeHome = mkdtempSync(join(tmpdir(), "ocx-begin-uncertain-"));
  process.env.OPENCODEX_HOME = safeHome;
  const { TrimHome, rowsFrom, MAX_BYTES } = await import("../helpers/trim-home");
  const { servingThreadLease } = await import("../../src/usage/archive-lease");
  const { prepareTrim } = await import("../../src/usage/ledger-retention-engine");
  const fixture = new TrimHome();
  fixture.setup();
  try {
    writeFileSync(fixture.ledger, rowsFrom(0, 1300));
    const binding = fixture.bound();
    const catalog = fixture.ownerCatalog(binding);
    const uncertain = { ...catalog, beginTrim: (...args: Parameters<typeof catalog.beginTrim>) => {
      catalog.beginTrim(...args);
      throw Object.assign(new Error("commit acknowledgement failed"), { code: "EIO" });
    } };
    const outcome = await prepareTrim({ binding, catalog: uncertain, lease: servingThreadLease(fixture.home), maxBytes: MAX_BYTES, bootNonce: "boot-test" });
    expect(outcome).toEqual({ kind: "deferred", reason: "io-error", cleanup: "pending" });
    expect(fixture.durable(binding, reader => reader.pendingTrim())?.phase).toBe("PREPARING");
  } finally {
    fixture.teardown();
    if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous;
    rmSync(safeHome, { recursive: true, force: true });
  }
});
