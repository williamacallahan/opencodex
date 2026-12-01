/**
 * Worker thread of one ledger trim: every file copy, hash, sync and catalog commit happens here, so the
 * serving thread's turns stay free of disk work. It holds the open catalog and the staged files between
 * `prepare` and `finalize`; the serving thread terminates it after the last reply.
 */
import { openArchiveCatalog, recoverArchiveBinding, type ArchiveCatalog } from "./archive-catalog";
import { workerLease } from "./archive-worker-lease";
import { buildCatalogTotals } from "./ledger-retention-catalog-totals";
import { expireArchiveCommand } from "./ledger-retention-expiry";
import { prepareTrim, type PreparedTrim } from "./ledger-retention-engine";
import { resolvePendingTrim } from "./ledger-retention-resolve";
import { startupCommand } from "./ledger-retention-startup";
import type { RetentionReply, RetentionRequest } from "./ledger-retention-protocol";

declare const self: Worker;

let session: { readonly catalog: ArchiveCatalog; readonly trim: PreparedTrim } | undefined;

function endSession(): PreparedTrim | undefined {
  const ended = session;
  session = undefined;
  ended?.catalog.close();
  return ended?.trim;
}

async function handle(request: RetentionRequest): Promise<RetentionReply> {
  if (request.type === "prepare" || request.type === "resolve") {
    const { ticket } = request;
    const lease = workerLease(ticket);
    const binding = recoverArchiveBinding(ticket.home, lease);
    if (binding.state !== "bound" || (ticket.storeId !== undefined && binding.storeId !== ticket.storeId)) {
      return request.type === "resolve"
        ? { type: "resolved", outcome: { kind: "refused", refusal: binding.state === "refused" ? binding.reason : "not-bound" } }
        : { type: "deferred", deferral: { kind: "deferred", reason: "catalog-refused", cleanup: "none" } };
    }
    if (request.type === "resolve") return { type: "resolved", outcome: await resolvePendingTrim(binding, lease) };
    const catalog = openArchiveCatalog(binding, "owner", lease);
    try {
      const outcome = await prepareTrim({ binding, catalog, lease, maxBytes: request.maxBytes, ...(request.maxPrefixBytes === undefined ? {} : { maxPrefixBytes: request.maxPrefixBytes }), bootNonce: request.ticket.bootNonce, attemptMs: request.attemptMs });
      if (outcome.kind === "prepared") {
        session = { catalog, trim: outcome.trim };
        return { type: "prepared", opId: outcome.trim.opId, source: outcome.trim.source };
      }
      catalog.close();
      return outcome.kind === "unchanged" ? { type: "unchanged", bytes: outcome.bytes } : { type: "deferred", deferral: outcome };
    } catch (error) {
      catalog.close();
      throw error;
    }
  }
  if (request.type === "startup") return { type: "startup-complete", outcome: await startupCommand(request) };
  if (request.type === "expire-archive") return { type: "archive-expired", outcome: expireArchiveCommand(request) };
  if (request.type === "build-totals") return { type: "totals-built", outcome: await buildCatalogTotals(request) };
  const active = session;
  if (!active) throw new Error("no trim is prepared");
  try {
    if (request.type === "abandon") return { type: "deferred", deferral: active.trim.abandon("appender-unavailable") };
    return { type: "finalized", outcome: active.trim.finalize(request.detachedFd) };
  } finally {
    endSession();
  }
}

self.onmessage = (event: MessageEvent<RetentionRequest>) => {
  void handle(event.data).catch((error: unknown): RetentionReply => {
    endSession();
    return { type: "error", name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error) };
  }).then(reply => self.postMessage(reply));
};
