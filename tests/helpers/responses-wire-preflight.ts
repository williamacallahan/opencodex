import { expect, spyOn } from "bun:test";
import type { AdapterRequest } from "../../src/adapters/base";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import type { OcxParsedRequest } from "../../src/types";

export function observeBuiltResponsesRequest(observe: (built: AdapterRequest, parsed: OcxParsedRequest) => void) {
  const definition = ADAPTER_REGISTRY["openai-responses"];
  const create = definition.create;
  return spyOn(definition, "create").mockImplementation((provider, context) => {
    const adapter = create(provider, context);
    const build = adapter.buildRequest.bind(adapter);
    adapter.buildRequest = async (parsed, incoming) => {
      const built = await build(parsed, incoming);
      observe(built, parsed);
      return built;
    };
    return adapter;
  });
}

/** Count outbound preflight reads, not the later parsing of a rejection or a sanitized replay. */
export function observePreflightParses() {
  const originalParse = JSON.parse;
  const bodies: string[] = [];
  const spy = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    const frames = new Error().stack?.split("\n") ?? [];
    const parser = frames.findIndex(frame => frame.includes("parseOutboundRequestBody"));
    if (parser >= 0 && frames[parser + 1]?.includes("passthrough-dispatch.ts")) bodies.push(text);
    return originalParse(text, reviver);
  });
  return { bodies, restore: () => spy.mockRestore() };
}

export const FUNCTION_OUTPUT_DECRYPT_MESSAGE = "Encrypted function output content could not be decrypted or decoded.";

export function decryptStreamResponse(wire: string, contentType: string | null): Response {
  // A string body would implicitly add text/plain even when headers are omitted.
  const response = new Response(new TextEncoder().encode(wire), {
    status: 200,
    ...(contentType === null ? {} : { headers: { "content-type": contentType } }),
  });
  expect(response.headers.get("content-type")).toBe(contentType);
  return response;
}

export function streamedFunctionOutputDecryptFailure(contentType: string | null = "text/event-stream"): Response {
  const failed = {
    type: "response.failed",
    response: {
      id: "resp-function-output-failed",
      status: "failed",
      error: { message: FUNCTION_OUTPUT_DECRYPT_MESSAGE, type: "server_error", code: "upstream_server_error" },
    },
  };
  return decryptStreamResponse(`event: response.failed\ndata: ${JSON.stringify(failed)}\n\ndata: [DONE]\n\n`, contentType);
}

export function streamedSuccess(id: string): Response {
  const completed = { type: "response.completed", response: { id, status: "completed", model: "model-a", output: [] } };
  return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}
