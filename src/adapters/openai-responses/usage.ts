import type { OcxUsage } from "../../types";
import { isPlainObject } from "./internal";

/** Read the Responses `usage` block, if the gateway sent one. */
export function usageFromResponsesPayload(payload: unknown): OcxUsage | undefined {
  if (!isPlainObject(payload) || !isPlainObject(payload.usage)) return undefined;
  const usage = payload.usage;
  const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  // openai/codex#41980: the raw usage object is wire data a rebuilt response.completed must keep —
  // unknown keys (subscription metadata, future counters) ride along even when the token counts
  // themselves are zero or absent (metadata-only usage).
  const knownKeys = new Set(["input_tokens", "output_tokens", "total_tokens", "input_tokens_details", "output_tokens_details"]);
  const inputDetails = isPlainObject(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const outputDetails = isPlainObject(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
  const cacheWriteDetails = isPlainObject(inputDetails?.cache_write_tokens_details)
    ? inputDetails.cache_write_tokens_details
    : undefined;
  const hasExtras = Object.keys(usage).some(key => !knownKeys.has(key))
    || (inputDetails !== undefined
      && Object.keys(inputDetails).some(key => key !== "cached_tokens" && key !== "cache_write_tokens"
        && key !== "cache_write_1h_tokens" && key !== "cache_write_tokens_details"))
    || (inputDetails !== undefined
      && Object.hasOwn(inputDetails, "cache_write_tokens_details")
      && (!cacheWriteDetails
        || Object.keys(cacheWriteDetails).some(key => key !== "ttl_30m_tokens" && key !== "ttl_12h_tokens")))
    || (outputDetails !== undefined
      && Object.keys(outputDetails).some(key => key !== "reasoning_tokens"));
  if (inputTokens === 0 && outputTokens === 0 && !hasExtras) return undefined;
  const ttl30m = typeof cacheWriteDetails?.ttl_30m_tokens === "number" ? cacheWriteDetails.ttl_30m_tokens : undefined;
  const ttl12h = typeof cacheWriteDetails?.ttl_12h_tokens === "number" ? cacheWriteDetails.ttl_12h_tokens : undefined;
  const cacheWriteTotal = typeof inputDetails?.cache_write_tokens === "number"
    ? inputDetails.cache_write_tokens
    : (ttl30m !== undefined || ttl12h !== undefined ? (ttl30m ?? 0) + (ttl12h ?? 0) : undefined);
  return {
    inputTokens,
    outputTokens,
    ...(typeof usage.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {}),
    ...(typeof inputDetails?.cached_tokens === "number" ? { cachedInputTokens: inputDetails.cached_tokens } : {}),
    ...(cacheWriteTotal !== undefined ? { cacheCreationInputTokens: cacheWriteTotal } : {}),
    ...(typeof inputDetails?.cache_write_1h_tokens === "number"
      ? { cacheCreation1hInputTokens: inputDetails.cache_write_1h_tokens } : {}),
    ...(ttl12h !== undefined ? { cacheCreation12hInputTokens: ttl12h } : {}),
    ...(typeof outputDetails?.reasoning_tokens === "number" ? { reasoningOutputTokens: outputDetails.reasoning_tokens } : {}),
    ...(hasExtras ? { rawUsage: { ...usage } } : {}),
  };
}
