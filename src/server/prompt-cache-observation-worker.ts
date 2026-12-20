import { walkPromptCachePrefix } from "./prompt-cache-prefix";
import type { PrefixWorkerRequest, PrefixWorkerReply } from "./prompt-cache-observer";

declare const self: Worker;

// Serialize asynchronous decompression so the resident worker keeps one active walk.
let pending = Promise.resolve();
self.onmessage = (event: MessageEvent<PrefixWorkerRequest>) => {
  pending = pending.then(async () => {
    const { id, chunks, encoding, completed } = event.data;
    let reply: PrefixWorkerReply;
    try {
      let bytes: Uint8Array;
      if (chunks.length === 1) {
        bytes = chunks[0]!;
      } else {
        bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      }
      reply = { id, prefix: await walkPromptCachePrefix(bytes, encoding) };
    } catch (error) {
      // Walk failures are typed results; an exception here is a defect, so name it without prompt bytes.
      reply = { id, failed: true, error: (error instanceof Error ? `${error.name}: ${error.message}` : typeof error).slice(0, 200) };
    }
    self.postMessage(reply);
    // Typed walk failures count too: any published result proves the queue is moving.
    Atomics.add(new Uint32Array(completed), 0, 1);
  });
};
