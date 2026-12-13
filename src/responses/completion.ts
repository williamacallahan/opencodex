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
  if (!("response" in payload)) return true;
  const response = payload.response;
  return record(response) && withoutError(response) && (!("status" in response) || response.status === "completed")
    && (response.output == null || Array.isArray(response.output));
}

/** Buffered JSON has no completion event of its own: require the completed status and output. */
export function confirmedResponsesJson(payload: unknown): boolean {
  return record(payload) && withoutError(payload) && payload.status === "completed" && Array.isArray(payload.output);
}

export const INVALID_COMPLETION_CODE = "invalid_response_completion";

// Project only known numeric counters. Never copy rejected output, error text, or arbitrary
// usage extensions into the failure; even a snapshot at the input size limit has a small result.
function tokenCounts(source: unknown, fields: readonly string[]): Record<string, number> | undefined {
  if (!record(source)) return undefined;
  let counts: Record<string, number> | undefined;
  for (const key of fields) {
    const value = source[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) (counts ??= {})[key] = value;
  }
  return counts;
}

function failureUsage(source: unknown) {
  if (!record(source)) return undefined;
  let totals = tokenCounts(source, ["input_tokens", "output_tokens", "total_tokens"]);
  // The accounting reader also accepts the Chat spellings from compatible Responses servers.
  const legacy = totals?.input_tokens === undefined || totals.output_tokens === undefined
    ? tokenCounts(source, ["prompt_tokens", "completion_tokens"]) : undefined;
  const useLegacy = legacy?.prompt_tokens !== undefined && legacy.completion_tokens !== undefined;
  if (useLegacy) totals = { ...totals, input_tokens: legacy.prompt_tokens!, output_tokens: legacy.completion_tokens! };
  if (!totals) return undefined;
  const input = useLegacy ? source.prompt_tokens_details : source.input_tokens_details;
  const readWrite = tokenCounts(input, ["cached_tokens", "cache_write_tokens", "cache_write_1h_tokens"]);
  const ttl = record(input) ? tokenCounts(input.cache_write_tokens_details, ["ttl_30m_tokens", "ttl_12h_tokens"]) : undefined;
  const output = tokenCounts(useLegacy ? source.completion_tokens_details : source.output_tokens_details, ["reasoning_tokens"]);
  return { ...totals, ...(readWrite || ttl ? { input_tokens_details: { ...readWrite,
    ...(ttl ? { cache_write_tokens_details: ttl } : {}) } } : {}), ...(output ? { output_tokens_details: output } : {}) };
}

/** Undefined means keep the original bytes. A rejected success has no trustworthy output or tool calls. */
export function rejectedCompletionFailure(payload: unknown, eventName?: string) {
  if (!record(payload) || (eventName ?? payload.type) !== "response.completed" || confirmedResponsesEvent(payload, eventName)) return undefined;
  const usage = (record(payload.response) ? failureUsage(payload.response.usage) : undefined) ?? failureUsage(payload.usage);
  const error = { type: "server_error", code: INVALID_COMPLETION_CODE, message: "Upstream sent an invalid response completion" };
  return { type: "response.failed" as const, response: { status: "failed" as const, error, ...(usage ? { usage } : {}) } };
}
