// The trim worker with each command that carries a lease ticket (prepare, resolve, ...) held until `<home>.command-gate` exists, or the
// serving thread releases the liveness cell. Commands without a ticket (finalize, abandon) pass straight through. `<home>.command-seen`
// is written when the first held command arrives. Both marker files sit beside the home, never in it.
import { existsSync, writeFileSync } from "node:fs";
import { workerLease } from "../../src/usage/archive-worker-lease";
import type { RetentionRequest } from "../../src/usage/ledger-retention-protocol";
import "./trim-test-worker";

declare const self: Worker;
const home = process.env.OPENCODEX_HOME!;
const handler = self.onmessage!;
self.onmessage = async (event: MessageEvent<RetentionRequest>) => {
  if ("ticket" in event.data) {
    writeFileSync(`${home}.command-seen`, "");
    const lease = workerLease(event.data.ticket);
    while (!existsSync(`${home}.command-gate`) && lease.held()) await Bun.sleep(5);
  }
  handler.call(self, event);
};
