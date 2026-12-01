import { parseJsonBodyBytes } from "./json-body-parse";
import type { JsonParseJob, JsonParseReply } from "./request-json-offload";

declare const self: Worker;

// Jobs arrive one message at a time and run to completion, so the worker holds one decoded text and
// one parsed tree at once, the residency bound the serving thread's own parse had.
self.onmessage = (event: MessageEvent<JsonParseJob>) => {
  const { id, bytes, request } = event.data;
  let reply: JsonParseReply;
  try {
    reply = { id, ok: true, result: parseJsonBodyBytes(bytes, request) };
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    reply = {
      id, ok: false,
      error: { name, message: error instanceof Error ? error.message : String(error), key: (error as { key?: unknown } | null)?.key as string | undefined },
    };
  }
  try {
    self.postMessage(reply);
  } catch (error) {
    // The tree could not be cloned (for example, nesting past the clone recursion limit). Say so,
    // and the serving thread parses this body itself.
    self.postMessage({ id, ok: false, unavailable: true, error: { name: "DataCloneError", message: error instanceof Error ? error.message : String(error) } } satisfies JsonParseReply);
  }
};
