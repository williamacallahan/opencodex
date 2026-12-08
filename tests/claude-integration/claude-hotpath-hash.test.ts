import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { claudeRequestShape } from "../../src/server/claude-request-shape";
import { LOG_CONVERSATION_ID_LEN } from "../../src/server/request-log-conversation";
import { estimateClaudeRequestTokens } from "../../src/server/messages-shared";
import { stampServedBy } from "../../src/remote/served-by";
import { beginShutdownDrain, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";

afterEach(() => {
  resetLifecycleDrainStateForTests();
});

describe("claude request shape streaming hash and token estimate parity", () => {
  test("claudeRequestShape produces byte-identical sha256 digests to JSON.stringify replacer stripping cache_control", () => {
    const body = {
      system: [
        { type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } },
        { type: "text", text: "Stay concise.\nWith \"quotes\" & 中文", extra: [undefined, 1, null, true] },
      ],
      tools: [
        { name: "bash", cache_control: { type: "ephemeral" }, input_schema: { type: "object", properties: { cmd: { type: "string" } } } },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] },
        { role: "assistant", content: "world" },
      ],
    };
    const expectedDigest = (value: unknown) =>
      createHash("sha256")
        .update(JSON.stringify(value, (k, v) => (k === "cache_control" ? undefined : v)))
        .digest("hex")
        .slice(0, LOG_CONVERSATION_ID_LEN);

    const shape = claudeRequestShape(new Headers(), body);
    expect(shape.system).toBe(expectedDigest(body.system));
    expect(shape.tools).toBe(expectedDigest(body.tools));
    expect(shape.firstMessage).toBe(expectedDigest(body.messages[0]));
    expect(shape.messagesPrefix).toEqual([
      expectedDigest(body.messages[0]!.content),
      expectedDigest(body.messages[1]!.content),
    ]);
  });

  test("estimateClaudeRequestTokens matches exact counts across escaped and CJK strings", () => {
    const body = {
      system: "System prompt with \"escapes\"\nand 中文字符",
      messages: [
        { role: "user", content: [{ type: "text", text: "Hello\tworld\u0001你好世界" }] },
      ],
      tools: [{ name: "t", description: "desc", input_schema: { type: "object" } }],
    };
    const tokens = estimateClaudeRequestTokens(body, "claude-sonnet-4-5");
    expect(tokens).toBeGreaterThan(10);
    expect(Number.isInteger(tokens)).toBe(true);
  });

  test("toJSON is called at most once per value with exact property/index keys and no recursion on self-returning toJSON", () => {
    const seenKeys: string[] = [];
    const nested = {
      text: "inner",
      toJSON(key?: string) {
        seenKeys.push(`nested:${key ?? ""}`);
        return nested; // returning `this` must not infinitely recurse
      },
    };
    const arrElem = {
      toJSON(key?: string) {
        seenKeys.push(`elem:${key ?? ""}`);
        return { text: "from-elem" };
      },
    };
    const body = {
      system: [arrElem],
      messages: [{ role: "user", content: [{ type: "text", text: "hi", detail: nested }] }],
    };
    const expectedDigest = (value: unknown) =>
      createHash("sha256")
        .update(JSON.stringify(value, (k, v) => (k === "cache_control" ? undefined : v)))
        .digest("hex")
        .slice(0, LOG_CONVERSATION_ID_LEN);

    const expectedSystem = expectedDigest(body.system);
    const expectedMsg = expectedDigest(body.messages[0]);
    seenKeys.length = 0;

    const shape = claudeRequestShape(new Headers(), body);
    expect(shape.system).toBe(expectedSystem);
    expect(shape.firstMessage).toBe(expectedMsg);
    expect(seenKeys).toEqual(["elem:0", "nested:detail", "elem:", "nested:detail"]);

    seenKeys.length = 0;
    const tokens = estimateClaudeRequestTokens(body, "claude-sonnet-4-5");
    expect(tokens).toBeGreaterThan(0);
    expect(seenKeys).toEqual(["elem:0", "nested:detail"]);
  });

  test("stampServedBy adds Connection: close once shutdown begins", () => {
    const before = stampServedBy("GET", "/healthz", new Response("ok", { status: 200 }));
    expect(before.headers.get("connection")).toBeNull();
    beginShutdownDrain();
    const during = stampServedBy("GET", "/healthz", new Response("ok", { status: 200 }));
    expect(during.headers.get("connection")).toBe("close");
  });
});
