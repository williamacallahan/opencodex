// The trim worker with its first command held until the test opens the gate, or until the serving thread releases the
// liveness cell (a stop), as a worker between two checks would notice. Both marker files sit beside the home, never in it,
// so neither is part of the ledger's directory. A message that arrives before a handler exists is dropped, so the handler is
// installed first and wrapped.
import { existsSync, writeFileSync } from "node:fs";
import { workerLease } from "../../src/usage/archive-worker-lease";
import type { RetentionRequest } from "../../src/usage/ledger-retention-protocol";
import "./trim-test-worker";

declare const self: Worker;
const home = process.env.OPENCODEX_HOME!;
const handler = self.onmessage!;
writeFileSync(`${home}.startup-spawned`, "");
self.onmessage = async (event: MessageEvent<RetentionRequest>) => {
  const lease = workerLease(event.data.ticket);
  while (!existsSync(`${home}.startup-gate`) && lease.held()) await Bun.sleep(5);
  handler.call(self, event);
};
