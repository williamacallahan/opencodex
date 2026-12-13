function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withoutError(value: Record<string, unknown>): boolean {
  return value.error == null && value.last_error == null;
}

/** A sparse streaming terminal may omit the snapshot or its status. An explicitly invalid
 * snapshot, a conflicting status or a non-null error is not evidence of successful completion. */
export function confirmedResponsesEvent(payload: unknown, eventName?: string): boolean {
  if (!record(payload) || (eventName ?? payload.type) !== "response.completed" || !withoutError(payload)) return false;
  if (eventName !== undefined && "type" in payload && payload.type !== eventName) return false;
  if (!("response" in payload)) return true;
  const response = payload.response;
  return record(response) && withoutError(response) && (!("status" in response) || response.status === "completed")
    && (response.output == null || Array.isArray(response.output));
}

/** Buffered JSON has no completion event of its own: require the completed status and output. */
export function confirmedResponsesJson(payload: unknown): boolean {
  return record(payload) && withoutError(payload) && payload.status === "completed" && Array.isArray(payload.output);
}
