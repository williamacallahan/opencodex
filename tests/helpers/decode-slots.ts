import { gzipSync } from "node:zlib";
import { decodeRequestBody, MAX_CONCURRENT_DECODES } from "../../src/server/request-decompress";

export const OCCUPIED_DECODE_SLOT_BYTES = 128 * 1024 * 1024;

/** Decodes that hold every slot, so the next decode is queued; await each to drain them. */
export function occupyEveryDecodeSlot(): Promise<Uint8Array>[] {
  const large = gzipSync(Buffer.alloc(OCCUPIED_DECODE_SLOT_BYTES));
  return Array.from({ length: MAX_CONCURRENT_DECODES }, () => decodeRequestBody(large, "gzip"));
}
