import { createGunzip, createInflate } from "node:zlib";
import { usageFromGemini } from "../adapters/google";
import type { OcxUsage } from "../types";
import { createPassthroughPayloadObserver } from "./agy-passthrough-send";
import { recordKeyAttemptUsage, type RequestLogContext } from "./request-log";

/** How long a finished response waits for its compressed copy to drain before the usage is given up. */
const DRAIN_GRACE_MS = 100;
const MAX_PENDING_WRITES = 256;
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_SSE_LINE_BYTES = 64 * 1024;
/** A model id as Gemini writes `modelVersion`; anything else is not kept. */
const SERVING_MODEL = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,95}$/;

/**
 * Reads token usage from a relayed Cloud Code response without making the reader part of the
 * client's backpressure, the request's settlement, or its failure modes: every fault and every
 * bound gives the usage up and leaves the relayed bytes alone.
 */
export function observeAgyUsage(contentType: string | null, encoding: string | null, logCtx: RequestLogContext) {
  let latest: OcxUsage | undefined;
  let invalidCache = false;
  let servingModel: string | undefined;
  let failed = false;
  let lineBytes = 0;
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  const sse = mediaType === "text/event-stream";
  // Nothing else carries usage, so such a body is not copied or inflated at all.
  if (!sse && mediaType !== "application/json") {
    logCtx.agyUsageObservation = "unsupported_media_type";
    return undefined;
  }
  const coding = encoding?.trim().toLowerCase();
  const format = coding === "gzip" || coding === "x-gzip" ? "gzip" : coding === "deflate" ? "deflate" : undefined;
  if (coding && coding !== "identity" && !format) {
    logCtx.agyUsageObservation = "unsupported_encoding";
    return undefined;
  }
  const maxJsonBytes = 512 * 1024;
  let remainingJsonBytes = maxJsonBytes;
  const observer = createPassthroughPayloadObserver(contentType, null, maxJsonBytes, payload => {
    for (const envelope of Array.isArray(payload) ? payload : [payload]) {
      if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) continue;
      const response = (envelope as { response?: unknown }).response;
      if (!response || typeof response !== "object" || Array.isArray(response)) continue;
      const version = (response as { modelVersion?: unknown }).modelVersion;
      if (typeof version === "string" && SERVING_MODEL.test(version)) servingModel = version;
      const metadata = (response as { usageMetadata?: unknown }).usageMetadata;
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
      const raw = metadata as Record<string, unknown>;
      const counters = ["promptTokenCount", "candidatesTokenCount", "cachedContentTokenCount", "thoughtsTokenCount"];
      if (counters.some(key => raw[key] !== undefined && (typeof raw[key] !== "number" || !Number.isFinite(raw[key])))) continue;
      // Cloud Code's counters are proto3 JSON (omitting 0) and trailing streamGenerateContent chunks
      // may carry partial metadata. Accumulate each monotonic stream counter so partial or zeroed
      // trailing chunks never overwrite earlier prompt, cached, output, or thought totals (#1550, infra#1911).
      const nextCounter = (incoming: unknown, previous: number | undefined): number | undefined =>
        typeof incoming === "number" ? (previous === undefined ? incoming : Math.max(previous, incoming)) : previous;
      const promptTokenCount = nextCounter(raw.promptTokenCount, latest?.inputTokens);
      const candidatesTokenCount = nextCounter(raw.candidatesTokenCount, latest?.outputTokens);
      const cachedContentTokenCount = nextCounter(raw.cachedContentTokenCount, latest?.cachedInputTokens) ?? 0;
      const thoughtsTokenCount = nextCounter(raw.thoughtsTokenCount, latest?.reasoningOutputTokens);
      latest = usageFromGemini({
        ...(promptTokenCount !== undefined ? { promptTokenCount } : {}),
        ...(candidatesTokenCount !== undefined ? { candidatesTokenCount } : {}),
        cachedContentTokenCount,
        ...(thoughtsTokenCount !== undefined ? { thoughtsTokenCount } : {}),
      });
      if (!latest) continue;
      if (raw.cachedContentTokenCount !== undefined) invalidCache = false;
      const read = latest.cachedInputTokens;
      if (read !== undefined && (!Number.isSafeInteger(latest.inputTokens) || !Number.isSafeInteger(read) || read < 0 || read > latest.inputTokens)) {
        invalidCache = true;
      }
      // An omitted counter cannot repair a previously contradictory observation.
      if (invalidCache) delete latest.cachedInputTokens;
    }
  }, payload => payload.includes("usageMetadata") || (!servingModel && payload.includes("modelVersion")));
  // Fixed-size output blocks, so a highly compressible body cannot expand into one large buffer.
  const decoder = format === "gzip" ? createGunzip({ chunkSize: 16_384 })
    : format === "deflate" ? createInflate({ chunkSize: 16_384 }) : undefined;
  const drained = decoder && Promise.withResolvers<void>();
  let pending = 0;
  // Wakes settlement itself rather than waiting for the decoder's native teardown.
  const abandon = () => { failed = true; drained?.resolve(); decoder?.destroy(); };
  const accept = (chunk: Uint8Array) => {
    if (failed) return;
    if (sse) {
      // Scans only the new bytes, so the same stream gives the same verdict however it is chunked.
      for (let start = 0; start < chunk.length;) {
        const lf = chunk.indexOf(10, start);
        lineBytes += (lf < 0 ? chunk.length : lf) - start;
        if (lineBytes > MAX_SSE_LINE_BYTES) { abandon(); return; }
        if (lf < 0) break;
        lineBytes = 0;
        start = lf + 1;
      }
    }
    observer.observe(chunk);
    // Identity and decoded bytes hit the same bound. The observer releases its buffer on overflow.
    if (!sse && (remainingJsonBytes -= chunk.byteLength) < 0) abandon();
  };
  decoder?.on("data", (part: Buffer) => {
    try { accept(part); } catch { abandon(); }
  });
  decoder?.once("end", () => drained?.resolve());
  decoder?.once("error", abandon);
  decoder?.once("close", () => { if (!decoder.readableEnded) abandon(); });
  return {
    /** Never throws: it runs inside the relay's pump, where a throw would read as a transport failure. */
    observe(chunk: Uint8Array) {
      if (failed || chunk.byteLength === 0) return;
      try {
        if (!decoder) { accept(chunk); return; }
        if (pending >= MAX_PENDING_WRITES || decoder.writableLength + chunk.byteLength > MAX_PENDING_BYTES) {
          abandon(); return;
        }
        pending++;
        decoder.write(new Uint8Array(chunk), () => { pending--; });
      } catch { abandon(); }
    },
    async finish(complete: boolean) {
      if (!complete) { abandon(); return; }
      if (!failed && decoder && drained) {
        const timer = setTimeout(abandon, DRAIN_GRACE_MS);
        try { decoder.end(); await drained.promise; }
        catch { abandon(); }
        finally { clearTimeout(timer); }
      }
      if (failed) {
        logCtx.agyUsageObservation = "observation_incomplete";
        return;
      }
      observer.finish();
      if (!latest) logCtx.agyUsageObservation = "no_usage_observed";
      // The lane logs the RPC method as its model, so only a response that names one gets a cache history.
      if (servingModel) logCtx.cacheHistoryModel = servingModel;
      if (latest) {
        recordKeyAttemptUsage(logCtx, latest);
        // These are raw Gemini counters, not bridge-normalized zero defaults.
        logCtx.usageWireParsed = false;
      }
    },
  };
}
