import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { publicHeaderValue } from "../lib/http-response-semantics";
import { combineCredentialMasks, createOutboundCredentialMask, type CredentialMask } from "../lib/outbound-credential-registry";
import { messagesEndToEndHeaders } from "./messages-native-integrity";

const MAX_DECOMPRESSED_ERROR_BYTES = 1024 * 1024;

/** Build a CredentialMask covering outbound auth headers and an explicit upstream secret. */
export function createPassthroughMask(headers: Headers, secret: string): CredentialMask {
  const masks: CredentialMask[] = [createOutboundCredentialMask(headers)];
  if (secret) masks.push(createOutboundCredentialMask({ authorization: `Bearer ${secret}` }));
  return combineCredentialMasks(() => masks);
}

/** Filter relayed response headers through end-to-end rules, dropping cookies and leaked secrets. */
export function scrubbedPassthroughHeaders(upstreamHeaders: Headers, mask: CredentialMask): Headers {
  const base = messagesEndToEndHeaders(upstreamHeaders);
  const clean = new Headers();
  base.forEach((value, name) => {
    if (name.toLowerCase() === "set-cookie") return;
    const safe = publicHeaderValue(name, value, mask);
    if (safe !== undefined) clean.set(name, safe);
  });
  return clean;
}

function failClosedErrorBody(
  cleanHeaders: Headers,
  message: string,
): { stream: ReadableStream<Uint8Array>; buffered: Uint8Array<ArrayBuffer> } {
  cleanHeaders.set("content-type", "application/json; charset=UTF-8");
  const encoded = new TextEncoder().encode(JSON.stringify({ error: { message } }));
  return { buffered: encoded, stream: new ReadableStream({ start(c) { c.enqueue(encoded); c.close(); } }) };
}

/**
 * Scrub non-2xx upstream error bodies so provider credentials never reach callers.
 * Bounded-decodes gzip/deflate/br/zstd error payloads before masking, and fails closed
 * when compressed error bodies exceed limits or cannot be decoded safely.
 */
export async function maskNonOkPassthroughBody(
  body: ReadableStream<Uint8Array>,
  upstreamHeaders: Headers,
  cleanHeaders: Headers,
  mask: CredentialMask,
  signal: AbortSignal,
): Promise<{ stream: ReadableStream<Uint8Array>; buffered?: Uint8Array<ArrayBuffer> }> {
  const encoding = (upstreamHeaders.get("content-encoding") ?? "").trim().toLowerCase();
  if (encoding === "" || encoding === "identity") {
    return { stream: mask.redirectBody(body) };
  }
  cleanHeaders.delete("content-encoding");
  cleanHeaders.delete("content-length");
  const read = await readBoundedResponseBytes(new Response(body), {
    maxBytes: MAX_DECOMPRESSED_ERROR_BYTES,
    signal,
  });
  if (read.oversized) {
    return failClosedErrorBody(cleanHeaders, "Upstream error response omitted after exceeding safe redaction limit.");
  }
  const raw = Buffer.from(read.bytes);
  try {
    let plain: Buffer;
    if (encoding === "gzip" || encoding === "x-gzip") plain = gunzipSync(raw, { maxOutputLength: MAX_DECOMPRESSED_ERROR_BYTES });
    else if (encoding === "deflate") plain = inflateSync(raw, { maxOutputLength: MAX_DECOMPRESSED_ERROR_BYTES });
    else if (encoding === "br") plain = brotliDecompressSync(raw, { maxOutputLength: MAX_DECOMPRESSED_ERROR_BYTES });
    else if (encoding === "zstd") plain = zstdDecompressSync(raw, { maxOutputLength: MAX_DECOMPRESSED_ERROR_BYTES });
    else return failClosedErrorBody(cleanHeaders, "Upstream error response omitted because compressed error body could not be safely decoded.");
    const encoded = new TextEncoder().encode(mask(plain.toString("utf8")));
    return { buffered: encoded, stream: new ReadableStream({ start(c) { c.enqueue(encoded); c.close(); } }) };
  } catch {
    return failClosedErrorBody(cleanHeaders, "Upstream error response omitted because compressed error body could not be safely decoded.");
  }
}
