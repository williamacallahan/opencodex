import type { AdapterEvent } from "../../types";
import { bridgeToResponsesSSE, buildResponseJSON } from "../../bridge";
import { trackStreamLifetime } from "../lifecycle";
import type { TranslatorBudget } from "../../lib/translator-budget";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesEffects } from "./response-effects";

/**
 * Answer a turn the adapter declared needs no inference (`localTerminal`): no send, no empty-completion
 * guard, and the same lease lifetime tracking as every other streaming return.
 */
export function answerLocalTerminal(input: {
  localTerminal: { reason: NonNullable<RequestLogContext["localTerminalReason"]> };
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  parsed: PreparedResponsesRequest["parsed"];
  toolBridgeMaps: PreparedResponsesRequest["toolBridgeMaps"];
  translatorBudget: TranslatorBudget;
  cancelResponseCompletion: ResponsesEffects["cancelResponseCompletion"];
  notifyResponseComplete: ResponsesEffects["notifyResponseComplete"];
  cleanupUpstreamAbort: () => void;
  upstream: AbortController;
}): Response {
  const {
    localTerminal, logCtx, options, parsed, toolBridgeMaps, translatorBudget,
    cancelResponseCompletion, notifyResponseComplete, cleanupUpstreamAbort, upstream,
  } = input;
  logCtx.localTerminalReason = localTerminal.reason;
  // Mark the physical attempt too, not just the parent row. `finishRequestAttempt` finalizes the
  // attempt through the same estimated-provider path, so without this the row reads exact while
  // its own attempt still claims an estimate — the detailed accounting a maintainer actually
  // reads for a zero-send turn.
  if (logCtx.activeAttempt) logCtx.activeAttempt.locallyAnswered = true;
  cleanupUpstreamAbort();
  upstream.abort();
  const terminalEvents: AdapterEvent[] = [{
    type: "done",
    endTurn: true,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }];
  if (parsed.stream) {
    const localSse = bridgeToResponsesSSE(
      (async function* () { yield* terminalEvents; })(),
      parsed._responseModelId ?? parsed.modelId,
      toolBridgeMaps.toolNsMap,
      toolBridgeMaps.freeformToolNames,
      toolBridgeMaps.toolSearchToolNames,
      cancelResponseCompletion,
      2_000,
      {
        translatorBudget,
        onCompletedResponse: notifyResponseComplete,
        ...(options.forceEmptyResponseId ? { responseId: "" } : {}),
        ...(options.onFirstOutput ? { onFirstOutput: options.onFirstOutput } : {}),
      },
    );
    // Same lifetime tracking as every other streaming return in this function: the turn
    // admission lease is released when the body finishes or the client disconnects. Returning
    // the raw stream would hold a lease for a turn that already has all of its output.
    const localTurnAc = new AbortController();
    return new Response(
      trackStreamLifetime(localSse, localTurnAc, undefined, options.turnAdmissionLease),
      {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
        },
      },
    );
  }
  const json = buildResponseJSON(terminalEvents, parsed._responseModelId ?? parsed.modelId, { translatorBudget });
  notifyResponseComplete(json);
  return new Response(JSON.stringify(json), { headers: { "Content-Type": "application/json" } });
}
