import { gunzipSync, inflateSync } from "node:zlib";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { classifyContentCoding, publicHeaderValue } from "../lib/http-response-semantics";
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

/**
 * Scrub non-2xx upstream error bodies so provider credentials never reach callers.
 * Decodes bounded gzip/deflate error payloads before masking; streams identity bodies through `mask.redirectBody`.
 */
export async function maskNonOkPassthroughBody(
  body: ReadableStream<Uint8Array>,
  upstreamHeaders: Headers,
  cleanHeaders: Headers,
  mask: CredentialMask,
  signal: AbortSignal,
): Promise<{ stream: ReadableStream<Uint8Array>; buffered?: Uint8Array<ArrayBuffer> }> {
  const coding = classifyContentCoding(upstreamHeaders);
  if (coding.kind === "decodable") {
    const read = await readBoundedResponseBytes(new Response(body), {
      maxBytes: MAX_DECOMPRESSED_ERROR_BYTES,
      signal,
    });
    const raw = Buffer.from(read.bytes);
    let text: string;
    try {
      const plain = coding.format === "gzip"
        ? gunzipSync(raw, { maxOutputLength: MAX_DECOMPRESSED_ERROR_BYTES })
        : inflateSync(raw, { maxOutputLength: MAX_DECOMPRESSED_ERROR_BYTES });
      text = mask(plain.toString("utf8"));
      cleanHeaders.delete("content-encoding");
      cleanHeaders.delete("content-length");
    } catch {
      // Malformed compressed error body cannot safely be forwarded unmasked.
      text = mask(raw.toString("utf8"));
      cleanHeaders.delete("content-encoding");
      cleanHeaders.delete("content-length");
    }
    const encoded = new TextEncoder().encode(text);
    return { buffered: encoded, stream: new ReadableStream({ start(c) { c.enqueue(encoded); c.close(); } }) };
  }
  return { stream: mask.redirectBody(body) };
}
