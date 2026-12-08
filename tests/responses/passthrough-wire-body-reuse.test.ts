import { describe, expect, test } from "bun:test";
import { resolvePassthroughOutboundRequestBody } from "../../src/server/responses/outbound-request-body";

describe("resolvePassthroughOutboundRequestBody", () => {
  test("skips parsing when outbound body is not needed", () => {
    let getterCalled = false;
    const req = {
      get body(): string {
        getterCalled = true;
        return '{"model":"gpt-5"}';
      },
    };
    expect(resolvePassthroughOutboundRequestBody(req, false)).toBeUndefined();
    expect(getterCalled).toBe(false);
  });

  test("reuses wireBodyObject without reparsing body string", () => {
    const wireObj = { model: "gpt-5", tools: [{ type: "function", name: "read" }] };
    const req = {
      body: "not-valid-json-proves-no-reparse",
      wireBodyObject: wireObj,
    };
    expect(resolvePassthroughOutboundRequestBody(req, true)).toBe(wireObj);
  });

  test("falls back to parsing body when wireBodyObject is absent", () => {
    expect(resolvePassthroughOutboundRequestBody({ body: '{"model":"gpt-5"}' }, true)).toEqual({ model: "gpt-5" });
  });
});
