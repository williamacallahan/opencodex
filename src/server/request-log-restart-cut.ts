import { ServerShutdownError } from "../lib/abort";
import { hasRestartRefusalDelivered } from "../lib/client-error-body";
import type { RequestLogContext, FinalRequestLogMeta } from "./request-log";

/**
 * How a forced restart shapes the final row.
 *
 * A genuine terminal already read from the origin wins a simultaneous shutdown abort, unless the relay then
 * handed the caller the restart refusal instead (the provider's terminal was parsed but never delivered). That case
 * is a split outcome on one row: the logical request ended with the restart refusal, while the physical attempt
 * completed with its own status and usage, as for any outer owner whose outcome differs from the attempt's.
 */
export function restartCutOf(logCtx: RequestLogContext, meta: FinalRequestLogMeta | undefined): { shutdown: boolean; splitAttempt: boolean } {
  if (!(logCtx.cancellationReason instanceof ServerShutdownError)) return { shutdown: false, splitAttempt: false };
  const genuineTerminal = Boolean(meta?.terminalStatus) && logCtx.terminalSource === "upstream";
  if (!genuineTerminal) return { shutdown: true, splitAttempt: false };
  const refused = hasRestartRefusalDelivered(logCtx);
  return { shutdown: refused, splitAttempt: refused };
}
