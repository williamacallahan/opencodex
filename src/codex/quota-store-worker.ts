import { commitQuotaStore, wipeQuotaStore } from "./quota-store";
import type { QuotaStoreReply, QuotaStoreRequest } from "./quota-store-client";

declare const self: Worker;

// The one thread that writes the quota database: requests run to completion in arrival order, so a
// clear-all posted after a flush can never be overtaken by it.
self.onmessage = (event: MessageEvent<QuotaStoreRequest>) => {
  const request = event.data;
  if (request.op === "exit") process.exit(1);
  let reply: QuotaStoreReply;
  try {
    if (request.op === "commit") commitQuotaStore(request.dir, request.changes);
    else wipeQuotaStore(request.dir);
    reply = { id: request.id };
  } catch (error) {
    reply = { id: request.id, error: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(reply);
};
