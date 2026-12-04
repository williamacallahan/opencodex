import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate, zstdDecompress } from "node:zlib";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { publicHeaderValue } from "../lib/http-response-semantics";
import { combineCredentialMasks, createOutboundCredentialMask, type CredentialMask } from "../lib/outbound-credential-registry";
import { messagesEndToEndHeaders } from "./messages-native-integrity";

const MAX_DECOMPRESSED_ERROR_BYTES = 1024 * 1024;
const gunzipAsync = promisify(gunzip);
const inflateAsync = promisify(inflate);
const brotliDecompressAsync = promisify(brotliDecompress);
const zstdDecompressAsync = promisify(zstdDecompress);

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
 * Buffers every error payload, identity included, before masking: the caller records the
 * provider's own error class from `buffered`, and a streamed identity body reaches the client
 * unread. Bounded-decodes gzip/deflate/br/zstd, and fails closed when a body exceeds limits or
 * cannot be decoded safely.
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
    const read = await readBoundedResponseBytes(new Response(mask.redirectBody(body)), {
      maxBytes: MAX_DECOMPRESSED_ERROR_BYTES,
      signal,
    });
    if (read.oversized) {
      return failClosedErrorBody(cleanHeaders, "Upstream error response omitted after exceeding safe redaction limit.");
    }
    const encoded = new Uint8Array(read.bytes);
    return { buffered: encoded, stream: new ReadableStream({ start(c) { c.enqueue(encoded); c.close(); } }) };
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
    const bound = { maxOutputLength: MAX_DECOMPRESSED_ERROR_BYTES };
    if (encoding === "gzip" || encoding === "x-gzip") plain = await gunzipAsync(raw, bound);
    else if (encoding === "deflate") plain = await inflateAsync(raw, bound);
    else if (encoding === "br") plain = await brotliDecompressAsync(raw, bound);
    else if (encoding === "zstd") plain = await zstdDecompressAsync(raw, bound);
    else return failClosedErrorBody(cleanHeaders, "Upstream error response omitted because compressed error body could not be safely decoded.");
    const encoded = new TextEncoder().encode(mask(plain.toString("utf8")));
    return { buffered: encoded, stream: new ReadableStream({ start(c) { c.enqueue(encoded); c.close(); } }) };
  } catch {
    return failClosedErrorBody(cleanHeaders, "Upstream error response omitted because compressed error body could not be safely decoded.");
  }
}
