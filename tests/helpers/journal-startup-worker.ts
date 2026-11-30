// The startup worker with the storage probe, and (when the case asks) a real short write of the first journaled row followed by a kill,
// so the crash happens on the worker thread that anchors and applies the batch, as it does in production.
import { writeSync } from "node:fs";
import "./trim-test-worker";
import { setLedgerWriteStepForTests } from "../../src/usage/ledger-append-io";
import { setHeldLedgerJournalCheckpointForTests } from "../../src/usage/ledger-append-journal";

const shortWriteBytes = (JSON.parse(process.env.CASE ?? "{}") as { shortWriteBytes?: number }).shortWriteBytes;
if (shortWriteBytes !== undefined) {
  let armed = false;
  setHeldLedgerJournalCheckpointForTests(point => { armed = point === "row-writing"; });
  setLedgerWriteStepForTests((fd, buffer, offset, length) => {
    if (!armed) return writeSync(fd, buffer, offset, length);
    const wrote = writeSync(fd, buffer, offset, Math.min(length, shortWriteBytes));
    process.kill(process.pid, "SIGKILL");
    // The signal reaches the process asynchronously: no further byte may be written meanwhile.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
    return wrote;
  });
}
