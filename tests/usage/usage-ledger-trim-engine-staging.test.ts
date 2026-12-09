import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { activateFencedLedgerAppends, appendFencedLedgerRow, deactivateFencedLedgerAppends, freezeLedgerAppends, heldLedgerAppendsDrained, resumeLedgerAppends } from "../../src/usage/ledger-append";
import { openLedgerSuccessor, setLedgerWriteStepForTests } from "../../src/usage/ledger-append-io";
import type { ArchiveCatalog, BoundArchiveBinding } from "../../src/usage/archive-catalog";
import { ArchiveTrimError } from "../../src/usage/archive-catalog-trim";
import { servingThreadLease } from "../../src/usage/archive-lease";
import { runLedgerStartup } from "../../src/usage/ledger-retention";
import { prefixPathOf, successorPathOf } from "../../src/usage/ledger-retention-objects";
import { prepareTrim, type TrimInput } from "../../src/usage/ledger-retention-engine";
import { resolvePendingTrim } from "../../src/usage/ledger-retention-resolve";
import { MAX_BYTES, TrimHome, rowsFrom, testWorker, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(() => { setLedgerWriteStepForTests(null); deactivateFencedLedgerAppends(); fixture.teardown(); });

/** The catalog, except that recording `role`'s object is refused once as another connection would refuse it; `duringRefusal` sees the file the staging had just created. */
function refusingOnce(catalog: ArchiveCatalog, role: "prefix" | "successor", duringRefusal: (path: string) => void = () => undefined): ArchiveCatalog {
  let refused = false;
  return new Proxy(catalog, {
    get(target, key) {
      if (key !== "recordOwnedTrimObject") return Reflect.get(target, key, target);
      return (opId: string, object: { objectId: string }) => {
        const operation = target.lastTrim()!;
        const reserved = role === "prefix" ? operation.prefixObjectId : operation.successorObjectId;
        if (!refused && object.objectId === reserved) {
          refused = true;
          duringRefusal(role === "prefix" ? prefixPath(reserved) : successorPath(reserved));
          throw new ArchiveTrimError("busy", "another connection holds the catalog");
        }
        return (target.recordOwnedTrimObject as (id: string, o: unknown) => void).call(target, opId, object);
      };
    },
  });
}
let bound: BoundArchiveBinding;
const prefixPath = (id: string): string => prefixPathOf(bound, id);
const successorPath = (id: string): string => successorPathOf(bound, id);

function stage(): { original: Buffer; catalog: ArchiveCatalog; input: (catalog: ArchiveCatalog) => TrimInput } {
  writeFileSync(fixture.ledger, rowsFrom(0, 1300));
  bound = fixture.bound();
  const catalog = fixture.ownerCatalog(bound);
  const input = (use: ArchiveCatalog): TrimInput => ({ binding: bound, catalog: use, lease: servingThreadLease(fixture.home), maxBytes: MAX_BYTES, bootNonce: "boot-test" });
  return { original: readFileSync(fixture.ledger), catalog, input };
}

const resolve = () => resolvePendingTrim(bound, servingThreadLease(fixture.home));
const last = (catalog: ArchiveCatalog) => catalog.lastTrim()!;

/** Finalize a prepared trim through the real fence and return the segment and live bytes. */
async function publish(input: TrimInput, catalog: ArchiveCatalog): Promise<Buffer> {
  activateFencedLedgerAppends();
  const prepared = await prepareTrim(input);
  if (prepared.kind !== "prepared") throw new Error(JSON.stringify(prepared));
  const { fence, detachedFd } = freezeLedgerAppends();
  const outcome = prepared.trim.finalize(detachedFd);
  if (detachedFd !== undefined) closeSync(detachedFd);
  if (outcome.kind !== "published") throw new Error(JSON.stringify(outcome));
  resumeLedgerAppends(fence, openLedgerSuccessor(fixture.ledger));
  await heldLedgerAppendsDrained();
  return Buffer.concat([gunzipSync(readFileSync(join(bound.storeDir, `segment-${outcome.publication.segment.segmentId}.jsonl.gz`))), readFileSync(fixture.ledger)]);
}

trimDescribe("a staging file whose record fails is removed by the code that created it", () => {
  for (const role of ["successor", "prefix"] as const) {
    test(`a refused record of the ${role} leaves no file at the reserved path, cleanup is confirmed, and the next trim publishes the exact bytes`, async () => {
      const { original, catalog, input } = stage();
      let path = "";
      const outcome = await prepareTrim(input(refusingOnce(catalog, role, created => { path = created; expect(existsSync(created)).toBe(true); })));

      expect(outcome).toMatchObject({ kind: "deferred", reason: "catalog-refused", cleanup: "confirmed" });
      expect(existsSync(path)).toBe(false);
      expect(last(catalog)).toMatchObject({ phase: "ABORTED", cleanupConfirmed: true });
      expect(await resolve()).toMatchObject({ kind: "nothing-pending" });
      expect((await publish(input(catalog), catalog)).equals(original)).toBe(true);
    });
  }

  test("a path replaced by a different inode before the cleanup is left alone, and cleanup stays outstanding", async () => {
    const { catalog, input } = stage();
    let path = "";
    const outcome = await prepareTrim(input(refusingOnce(catalog, "successor", created => {
      path = created;
      unlinkSync(created);
      writeFileSync(created, "someone else's file");
    })));

    expect(outcome).toMatchObject({ kind: "deferred", reason: "catalog-refused", cleanup: "outstanding" });
    expect(readFileSync(path, "utf8")).toBe("someone else's file");
    expect(await resolve()).toMatchObject({ kind: "aborted", cleanup: "outstanding" });
    expect(last(catalog).cleanupConfirmed).toBe(false);
  });

  test("an unrecorded file left by a killed process stays outstanding through a restart, and no trim starts", async () => {
    const { catalog, input } = stage();
    let path = "";
    // The state a process killed between creating the file and recording it leaves: an aborted operation and an unrecorded file at its reserved name.
    await prepareTrim(input(refusingOnce(catalog, "successor", created => { path = created; unlinkSync(created); writeFileSync(created, "leftover"); })));

    const started = await runLedgerStartup({ home: fixture.home, allowBind: false }, { spawn: testWorker });
    expect(started.kind).toBe("bound");
    if (started.kind !== "bound") return;
    activateFencedLedgerAppends(started.binding);
    expect(started.resolution).toMatchObject({ kind: "aborted", cleanup: "outstanding" });
    expect(readFileSync(path, "utf8")).toBe("leftover");
    expect(await prepareTrim(input(catalog))).toMatchObject({ kind: "deferred", reason: "operation-unresolved" });
  });
});
