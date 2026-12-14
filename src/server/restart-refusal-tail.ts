import { CLIENT_ERROR_CONTRACTS } from "../lib/client-error-body";
import { UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../lib/upstream-retry";

/**
 * The last event of a Responses stream a forced restart cut after the request may have run.
 *
 * Codex (66f6da603) retries every `response.failed` whose code is not on its fatal list, and ignores a
 * `retryable` flag (codex-api/src/sse/responses_error.rs:41-98, `_ => ApiError::Retryable`). The one shape
 * it treats as final and never retries is `response.incomplete` with any `incomplete_details.reason` other
 * than `interrupted` or `content_filter`: it becomes `ApiError::ResponseIncomplete`
 * (codex-api/src/sse/responses.rs:419-452), which `CodexErr::retry_delay` answers with no delay
 * (protocol/src/error.rs:419-436). The proxy's own Chat and Messages converters read that tail through the
 * `converter` wire (`response.failed`), which they already map to a final error.
 */
export type RestartRefusalWire = "responses" | "converter";

const refusal = { type: "server_error", code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, message: CLIENT_ERROR_CONTRACTS.shutdown_interrupted };

export function restartRefusalPayload(wire: RestartRefusalWire): string {
  if (wire === "converter") {
    return JSON.stringify({ type: "response.failed", response: { status: "failed", error: refusal, last_error: refusal, retryable: false } });
  }
  return JSON.stringify({
    type: "response.incomplete",
    response: { status: "incomplete", incomplete_details: { reason: UPSTREAM_RESET_REPLAY_REFUSED_CODE, message: refusal.message }, error: refusal, last_error: refusal },
  });
}

export function restartRefusalFrame(encoder: TextEncoder, wire: RestartRefusalWire): Uint8Array {
  const type = wire === "converter" ? "response.failed" : "response.incomplete";
  return encoder.encode(`\n\nevent: ${type}\ndata: ${restartRefusalPayload(wire)}\n\ndata: [DONE]\n\n`);
}

/** Whether a parsed Responses event is the proxy's own restart refusal tail. */
export function isRestartRefusalIncomplete(parsed: unknown): boolean {
  const response = (parsed as { type?: unknown; response?: { incomplete_details?: { reason?: unknown } } } | null);
  return response?.type === "response.incomplete" && response.response?.incomplete_details?.reason === UPSTREAM_RESET_REPLAY_REFUSED_CODE;
}
