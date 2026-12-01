// The trim worker, except that while `<home>.expiry-hold` exists an expiry pass stops (blocking this thread) at the step the marker names, until `<home>.expiry-go` exists, so a test can act between two retirements. It writes `<home>.expiry-held` when it stops.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expireArchiveCommand } from "../../src/usage/ledger-retention-expiry";
import type { RetentionRequest } from "../../src/usage/ledger-retention-protocol";
import "./trim-test-worker";

declare const self: Worker;
const home = process.env.OPENCODEX_HOME!;
const handler = self.onmessage!;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
self.onmessage = (event: MessageEvent<RetentionRequest>) => {
  const request = event.data;
  if (request.type !== "expire-archive" || !existsSync(`${home}.expiry-hold`)) return handler.call(self, event);
  // The marker's content names the step to stop at; empty means after a completed deletion.
  const holdAt = readFileSync(`${home}.expiry-hold`, "utf8") || "slot-cleared";
  const outcome = expireArchiveCommand(request, step => {
    if (step !== holdAt) return;
    writeFileSync(`${home}.expiry-held`, "");
    while (!existsSync(`${home}.expiry-go`)) Atomics.wait(sleeper, 0, 0, 5);
    // `<home>.expiry-fail` makes the pass fail at the step it was held at, the way a filesystem error there would.
    if (existsSync(`${home}.expiry-fail`)) throw Object.assign(new Error("the held step failed"), { code: "EIO" });
  });
  self.postMessage({ type: "archive-expired", outcome });
};
