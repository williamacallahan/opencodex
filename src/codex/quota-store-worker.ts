import { checkpointQuotaStore, closeQuotaStoreHandle, commitQuotaStore, quotaStoreHandleStatsForTests, wipeQuotaStore } from "./quota-store";
import type { QuotaStoreReply, QuotaStoreRequest } from "./quota-store-client";

declare const self: Worker;

// The one thread that writes the quota database: requests run to completion in arrival order, so a
// clear-all posted after a flush can never be overtaken by it.
self.onmessage = (event: MessageEvent<QuotaStoreRequest>) => {
  const request = event.data;
  if (request.op === "exit") { closeQuotaStoreHandle(); process.exit(1); }
  let reply: QuotaStoreReply;
  try {
    if (request.op === "commit") reply = { id: request.id, commitMs: commitQuotaStore(request.dir, request.changes) };
    else if (request.op === "wipe") {
      const commitMs = wipeQuotaStore(request.dir);
      reply = commitMs === undefined ? { id: request.id } : { id: request.id, commitMs };
    }
    else if (request.op === "checkpoint") {
      const durableCommitSeq = checkpointQuotaStore(request.dir);
      reply = durableCommitSeq === undefined ? { id: request.id } : { id: request.id, durableCommitSeq };
    }
    else if (request.op === "close") { closeQuotaStoreHandle(); reply = { id: request.id }; }
    else reply = { id: request.id, handle: quotaStoreHandleStatsForTests() };
  } catch (error) {
    reply = { id: request.id, error: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(reply);
};
