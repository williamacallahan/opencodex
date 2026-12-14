function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withoutError(value: Record<string, unknown>): boolean {
  return value.error == null && value.last_error == null;
}

/** Chat gives an explicit terminal event name precedence. Normalize its private view only. */
export function namedResponsesTerminal(payload: Record<string, unknown>, name: unknown) {
  if (name === payload.type || (name !== "response.completed" && name !== "response.incomplete" && name !== "response.failed")) return undefined;
  return { ...payload, type: name };
}

/** A sparse streaming terminal may omit the snapshot or its status. An explicitly invalid
 * snapshot, a conflicting status or a non-null error is not evidence of successful completion. */
export function confirmedResponsesEvent(payload: unknown, eventName?: string): boolean {
  if (!record(payload) || (eventName ?? payload.type) !== "response.completed" || !withoutError(payload)) return false;
  if (!("response" in payload)) return true;
  const response = payload.response;
  return record(response) && withoutError(response) && (!("status" in response) || response.status === "completed")
    && (response.output == null || Array.isArray(response.output));
}

/** A Chat projection needs output and no error. Responses JSON may omit status, but cannot contradict completion. */
export function deliverableResponsesJson(payload: unknown): payload is Record<string, unknown> {
  return record(payload) && withoutError(payload) && Array.isArray(payload.output)
    && (!("status" in payload) || payload.status === "completed");
}

/** Buffered JSON has no completion event of its own: prefix evidence requires the explicit status as well. */
export function confirmedResponsesJson(payload: unknown): boolean {
  return deliverableResponsesJson(payload) && payload.status === "completed";
}
