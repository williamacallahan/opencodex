import { describe, expect, test } from "bun:test";
import {
  outboundResponsesBodyCarriesEncryptedFunctionOutput,
  outboundResponsesBodyCarriesOpaqueBlob,
  retainedReasoningStreamCandidate,
  retainedReasoningStreamRejection,
} from "../../src/server/responses/core-opaque-recovery";
import { parseOutboundRequestBody } from "../../src/server/responses/outbound-request-body";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxParsedRequest } from "../../src/types";

type Rec = Record<string, unknown>;

const encryptedPart = { type: "encrypted_content", encrypted_content: "ciphertext" };
const parsedRequest = (strip?: boolean): OcxParsedRequest => ({ _stripReasoningEncryptedContent: strip }) as unknown as OcxParsedRequest;
const rejection = { type: "error", code: "invalid_encrypted_content", message: "nope" };
const logContext = (): RequestLogContext => ({ model: "m", provider: "p" });

/** Bodies the outbound adapter could physically send, as text, including ones the snapshot parser rejects. */
const bodies: Array<[label: string, text: string]> = [
  ["function_call_output with an encrypted part", JSON.stringify({ model: "m", input: [{ type: "function_call_output", call_id: "c", output: [encryptedPart] }] })],
  ["custom_tool_call_output with an encrypted part", JSON.stringify({ input: [{ type: "custom_tool_call_output", call_id: "c", output: [encryptedPart] }] })],
  ["agent_message with an encrypted part", JSON.stringify({ input: [{ type: "agent_message", content: [encryptedPart] }] })],
  ["function output with an empty ciphertext", JSON.stringify({ input: [{ type: "function_call_output", output: [{ type: "encrypted_content", encrypted_content: "" }] }] })],
  ["function output with plain text", JSON.stringify({ input: [{ type: "function_call_output", call_id: "c", output: "done" }] })],
  ["reasoning item with encrypted content", JSON.stringify({ input: [{ type: "reasoning", encrypted_content: "blob", summary: [] }] })],
  ["compaction item with encrypted content", JSON.stringify({ input: [{ type: "compaction", encrypted_content: "blob" }] })],
  ["reasoning item without encrypted content", JSON.stringify({ input: [{ type: "reasoning", summary: [] }] })],
  ["no opaque state at all", JSON.stringify({ model: "m", input: [{ type: "message", role: "user", content: "hi" }] })],
  ["non-object items in input", JSON.stringify({ input: [null, 1, "x", [], { type: "reasoning", encrypted_content: "blob" }] })],
  ["input is a string", JSON.stringify({ input: "hello" })],
  ["input is an object", JSON.stringify({ input: { type: "reasoning", encrypted_content: "blob" } })],
  ["no input", JSON.stringify({ model: "m" })],
  ["empty object", "{}"],
  ["array body", JSON.stringify([{ input: [{ type: "reasoning", encrypted_content: "blob" }] }])],
  ["string body", JSON.stringify("x")],
  ["number body", "1"],
  ["null body", "null"],
  ["empty text", ""],
  ["invalid JSON", "{\"input\": [{\"type\": \"reasoning\""],
  ["whitespace", "  "],
];

describe("the outbound body predicates give one answer for the parsed snapshot and for the wire text", () => {
  for (const [label, text] of bodies) {
    test(label, () => {
      const snapshot: Rec | undefined = parseOutboundRequestBody(text);
      expect(outboundResponsesBodyCarriesEncryptedFunctionOutput(snapshot)).toBe(outboundResponsesBodyCarriesEncryptedFunctionOutput(text));
      expect(outboundResponsesBodyCarriesOpaqueBlob(snapshot)).toBe(outboundResponsesBodyCarriesOpaqueBlob(text));
      for (const strip of [undefined, false, true]) {
        expect(retainedReasoningStreamCandidate(parsedRequest(strip), outboundResponsesBodyCarriesOpaqueBlob(snapshot)))
          .toBe(retainedReasoningStreamCandidate(parsedRequest(strip), outboundResponsesBodyCarriesOpaqueBlob(text)));
        const viaSnapshot = logContext();
        const viaText = logContext();
        expect(retainedReasoningStreamRejection(rejection, parsedRequest(strip), outboundResponsesBodyCarriesOpaqueBlob(snapshot), viaSnapshot)).toBe(
          retainedReasoningStreamRejection(rejection, parsedRequest(strip), outboundResponsesBodyCarriesOpaqueBlob(text), viaText),
        );
        expect(viaSnapshot).toEqual(viaText);
      }
    });
  }

  test("the corpus exercises both answers of every predicate and a rejected snapshot", () => {
    const answers = (predicate: (body: string) => boolean) => new Set(bodies.map(([, text]) => predicate(text)));
    expect(answers(outboundResponsesBodyCarriesEncryptedFunctionOutput)).toEqual(new Set([true, false]));
    expect(answers(outboundResponsesBodyCarriesOpaqueBlob)).toEqual(new Set([true, false]));
    expect(answers(text => retainedReasoningStreamCandidate(parsedRequest(), outboundResponsesBodyCarriesOpaqueBlob(text)))).toEqual(new Set([true, false]));
    expect(bodies.some(([, text]) => parseOutboundRequestBody(text) === undefined)).toBe(true);
  });

  const reasoningBody = JSON.stringify({ input: [{ type: "reasoning", encrypted_content: "blob", summary: [] }] });
  const blobless = JSON.stringify({ input: [{ type: "message", role: "user", content: "hi" }] });

  for (const [label, text, expected] of [["carries reasoning ciphertext", reasoningBody, true], ["carries no opaque state", blobless, false]] as const) {
    test(`an invalid_encrypted_content frame is ${expected ? "a rejection" : "not a rejection"} when the outbound body ${label}, for the snapshot and the text`, () => {
      for (const body of [parseOutboundRequestBody(text), text]) {
        const log = logContext();
        expect(retainedReasoningStreamRejection(rejection, parsedRequest(), outboundResponsesBodyCarriesOpaqueBlob(body), log)).toBe(expected);
        expect(log.terminalHttpStatus).toBe(expected ? 400 : undefined);
      }
    });
  }

  test("a stripped reasoning request is never a rejection, whatever the body carries", () => {
    const log = logContext();
    expect(retainedReasoningStreamRejection(rejection, parsedRequest(true), outboundResponsesBodyCarriesOpaqueBlob(parseOutboundRequestBody(reasoningBody)), log)).toBe(false);
    expect(log.terminalHttpStatus).toBeUndefined();
  });
});
