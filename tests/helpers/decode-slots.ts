import { gzipSync } from "node:zlib";
import { decodeRequestBody, MAX_CONCURRENT_DECODES } from "../../src/server/request-decompress";

/** Decodes that hold every slot, so the next decode is queued; await each to drain them. */
export function occupyEveryDecodeSlot(): Promise<Uint8Array>[] {
  const large = gzipSync(Buffer.alloc(64 * 1024 * 1024));
  return Array.from({ length: MAX_CONCURRENT_DECODES }, () => decodeRequestBody(large, "gzip"));
}
