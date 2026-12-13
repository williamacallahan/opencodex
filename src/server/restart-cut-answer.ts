import { ServerShutdownError } from "../lib/abort";
import type { TurnDispatchReceipt } from "../lib/provider-admission-wait";
import { shutdownCutResponse } from "./anthropic-native-passthrough";
import { turnCutResponse } from "./responses/core-errors";

/** The error envelope the answering route speaks: OpenAI-shaped (Chat, Responses, compact) or Anthropic-shaped (Messages). */
export type RestartCutEnvelope = "openai" | "anthropic";

/**
 * The one decision every collector and body read makes when a forced restart cut the admitted turn
 * while it waited on an upstream stream or body: the recorded cut first, then the turn's receipt,
 * then the route's own envelope.
 *
 * Returns nothing when the turn was not cut, or when the caller disconnected (a disconnect keeps
 * the caller's own 499). Otherwise the answer is the receipt's: the replay refusal once a send may
 * have happened (429, `x-should-retry: false`, no `Retry-After`), the retryable shutdown answer
 * before one. A collector may have remembered an error frame and kept reading to EOF, so what it
 * saw is not proof of terminal ordering; the receipt makes that ambiguity safe, because a turn that
 * may have run is never invited to resend.
 */
export function restartCutAnswer(input: {
  callerSignal?: AbortSignal;
  /** The signal the lease cut aborts: a controller linked with `linkTurnCancellation`, or one a cut propagates into. */
  cutSignal?: AbortSignal;
  receipt: TurnDispatchReceipt;
  envelope: RestartCutEnvelope;
}): Response | undefined {
  if (input.callerSignal?.aborted) return undefined;
  const reason = input.cutSignal?.reason;
  if (!(reason instanceof ServerShutdownError)) return undefined;
  return input.envelope === "anthropic" ? shutdownCutResponse(input.receipt) : turnCutResponse(reason, input.receipt);
}

/**
 * The same decision for a value a route THREW: a forced-restart exception, or the very reason the turn's
 * lease recorded for its cut, surfaces as the receipt's answer in the route's envelope instead of an
 * unhandled 500. Anything else is not this decision and returns nothing, so unrelated exceptions keep
 * their own handling.
 */
export function thrownRestartCutAnswer(input: {
  error: unknown;
  receipt: TurnDispatchReceipt;
  callerSignal?: AbortSignal;
  envelope: RestartCutEnvelope;
}): Response | undefined {
  const recorded = input.receipt.cut;
  const reason = input.error instanceof ServerShutdownError ? input.error
    : recorded !== undefined && input.error === recorded.reason ? recorded.reason : undefined;
  if (!(reason instanceof ServerShutdownError)) return undefined;
  return restartCutAnswer({ callerSignal: input.callerSignal, cutSignal: AbortSignal.abort(reason), receipt: input.receipt, envelope: input.envelope });
}
