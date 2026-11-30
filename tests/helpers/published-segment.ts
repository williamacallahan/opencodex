import { createHash, randomUUID } from "node:crypto";
import { renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentSpendLedgerOwnerGeneration } from "../../src/lib/spend-ledger-owner";
import type { ArchiveCatalog } from "../../src/usage/archive-catalog";
import type { PublishedSegment, RowTimes, TrimPhase } from "../../src/usage/archive-catalog-trim";
import { revisionOf } from "../../src/usage/ledger-retention-files";
import { HOME_MOUNT, type TrimHome } from "./trim-home";

/**
 * One catalog-level publication with a real prefix file in the store, recorded the way a trim records it:
 * the file's own identity before sealing, its real hash, and the revision of the file as written. `revision: false`
 * leaves the revision out of the receipt; `rows` records the prefix's raw row times (unknown by default); `onPhase` runs right after the operation enters PREPARING, PREFIX_SEALED and CUTOVER_READY. The live ledger is replaced by a small successor file whose identity the publication records.
 */
export function publishSegment(fixture: TrimHome, owner: ArchiveCatalog, options: { content?: string; revision?: boolean; rows?: RowTimes; onPhase?: (phase: TrimPhase) => void } = {}): PublishedSegment {
  const content = options.content ?? "x".repeat(60);
  const { epoch, identity } = owner.liveState();
  const source = identity ?? { ino: "900", birthNs: "9001", mount: HOME_MOUNT };
  const pending = owner.beginTrim({
    source, capturedBytes: Buffer.byteLength(content) + 100, capturedRevision: "r1", cutOffset: Buffer.byteLength(content), maxBytes: 80,
    leaseGeneration: currentSpendLedgerOwnerGeneration(), bootNonce: "t",
  });
  options.onPhase?.("PREPARING");
  const path = join(fixture.storeDir, `segment-${pending.prefixObjectId}.jsonl`);
  writeFileSync(path, content, { mode: 0o600 });
  const stat = statSync(path, { bigint: true });
  owner.recordOwnedTrimObject(pending.opId, { objectId: pending.prefixObjectId, ino: String(stat.ino), birthNs: String(stat.birthtimeNs) });
  const prefix = {
    objectId: pending.prefixObjectId, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex"), rows: options.rows ?? { known: false } as const,
  };
  owner.sealPrefix(pending.opId, prefix);
  options.onPhase?.("PREFIX_SEALED");
  // The successor is the real live ledger from here on, as a cutover leaves it.
  const staged = join(fixture.home, `usage.jsonl.${randomUUID()}`);
  writeFileSync(staged, `successor ${epoch}\n`);
  const liveStat = statSync(staged, { bigint: true });
  renameSync(staged, fixture.ledger);
  const successor = { ino: String(liveStat.ino), birthNs: String(liveStat.birthtimeNs), mount: HOME_MOUNT };
  owner.recordOwnedTrimObject(pending.opId, { objectId: pending.successorObjectId, ino: successor.ino, birthNs: successor.birthNs });
  owner.recordCutoverReady(pending.opId, {
    source: { identity: source, finalBytes: 100 + Buffer.byteLength(content), revision: "r2" },
    successor: { objectId: pending.successorObjectId, identity: successor, bytes: 100, sha256: "b".repeat(64) },
    prefix, ...(options.revision === false ? {} : { prefixRevision: revisionOf(stat) }),
  });
  options.onPhase?.("CUTOVER_READY");
  return owner.finishTrim(pending.opId, successor).segment;
}
