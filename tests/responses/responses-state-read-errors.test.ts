/**
 * A spill read that fails for a reason that says nothing about the stored bytes (permission,
 * I/O error) must leave the entry and its file alone and ask the client to retry, while a
 * directory where the file should be is as terminal as a bad digest.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResponses } from "../../src/server/responses";
import { handleResponsesWithPolicyFallback } from "../../src/server/responses/policy-fallback";
import { previousResponseReplayRefusal } from "../../src/server/responses/core-errors";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import {
  clearResponseStateForTests,
  clearResponseStateMemoryForTests,
  expandPreviousResponseInput,
  flushPendingResponseSpillsForTests,
  previousResponseReplayFailure,
  rememberResponseState,
  responseStateMetrics,
  setResponseStateByteCapForTests,
} from "../../src/responses/state";
import { responseSpillDirectory } from "../../src/responses/spill-store";
import { setPlatformForTests } from "../../src/lib/windows-secret-acl";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { chatStream, chatSuccess } from "../helpers/combo-failover-upstream";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxConfig } from "../../src/types";

const unreadable = process.platform === "win32" || process.getuid?.() === 0;

async function spillOne(id: string): Promise<string> {
  rememberResponseState(
    { model: "m", input: "stored question" },
    { id, output: [{ type: "message", role: "assistant", content: `stored answer ${"p".repeat(8192)}` }], status: "completed" },
  );
  await flushPendingResponseSpillsForTests();
  expect(responseStateMetrics().spillStubCount).toBe(1);
  return join(responseSpillDirectory(), readdirSync(responseSpillDirectory())[0]!);
}

function delta(id: string): { model: string; previous_response_id: string; input: string } {
  return { model: "m", previous_response_id: id, input: "next question" };
}

const config: OcxConfig = {
  port: 0,
  defaultProvider: "chat",
  providers: { chat: { adapter: "openai-chat", authMode: "key", apiKey: "fixture", baseUrl: "https://state.example.test/v1" } },
  combos: { translated: { targets: [{ provider: "chat", model: "fixture" }] } },
};

describe("spill read errors", () => {
  let home: string;
  const priorHome = process.env["OPENCODEX_HOME"];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-state-read-errors-"));
    process.env["OPENCODEX_HOME"] = home;
    clearResponseStateMemoryForTests();
    setPlatformForTests("linux");
    setResponseStateByteCapForTests(6000);
  });

  afterEach(() => {
    setPlatformForTests(null);
    setResponseStateByteCapForTests(null);
    clearResponseStateForTests();
    removeTreeWithRetry(home);
    if (priorHome === undefined) delete process.env["OPENCODEX_HOME"];
    else process.env["OPENCODEX_HOME"] = priorHome;
  });

  test.skipIf(unreadable)("an unreadable spill is a busy refusal that keeps the entry and its file, then replays once readable", async () => {
    const file = await spillOne("resp_locked");
    chmodSync(file, 0o000);
    try {
      const request = delta("resp_locked");
      expandPreviousResponseInput(request);
      const failure = previousResponseReplayFailure(request);
      expect(failure?.reason).toBe("read_unavailable");
      const refusal = previousResponseReplayRefusal(failure!);
      expect(refusal.status).toBe(503);
      expect(refusal.headers.get("retry-after")).toBe("1");
      expect(isNonReplayableResponse(refusal)).toBe(true);
      expect(((await refusal.json()) as { error: { code: string } }).error.code).toBe("server_busy");
      expect(existsSync(file)).toBe(true);
      expect(responseStateMetrics().spillStubCount).toBe(1);
      expect(responseStateMetrics().tombstoneCount).toBe(0);
    } finally {
      chmodSync(file, 0o600);
    }
    const retry = expandPreviousResponseInput(delta("resp_locked")) as { input: unknown[] };
    expect(retry.input).toHaveLength(3);
    expect(JSON.stringify(retry.input)).toContain("stored question");
  });

  test.skipIf(unreadable).each(["direct chat provider", "combo"])("%s: the client gets server_busy and no provider is called", async target => {
    const file = await spillOne("resp_busy");
    chmodSync(file, 0o000);
    const wires: string[] = [];
    const release = acquireOwnedSpendHome();
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const wire = await new Request(url, init).text();
      wires.push(wire);
      return JSON.parse(wire).stream ? chatStream("reply") : chatSuccess("reply", "fixture");
    }, { preconnect() {} }));
    const send = (): Promise<Response> => handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: target === "combo" ? "combo/translated" : "chat/fixture", input: "next question", previous_response_id: "resp_busy", stream: false }),
    }), config, { model: "", provider: "" });
    try {
      const refused = await send();
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(isNonReplayableResponse(refused)).toBe(true);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("server_busy");
      expect(wires).toEqual([]);
      expect(existsSync(file)).toBe(true);

      chmodSync(file, 0o600);
      const served = await send();
      expect(served.status).toBe(200);
      await served.text();
      expect(wires).toHaveLength(1);
      expect(wires[0]).toContain("stored question");
      expect(wires[0]).toContain("next question");
    } finally {
      if (existsSync(file)) chmodSync(file, 0o600);
      fetchSpy.mockRestore();
      release();
    }
  });

  test("a routing profile does not open another candidate for a busy continuation", async () => {
    let calls = 0;
    const refusal = previousResponseReplayRefusal({ code: "previous_response_not_found", reason: "read_unavailable" });
    const response = await handleResponsesWithPolicyFallback(
      new Request("http://localhost/v1/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "policy/daily", input: "x", stream: false }) }),
      config,
      {},
      {},
      {
        runCore: async (req, _config, context, options) => {
          calls += 1;
          options.onRequestBodyParsed?.(await req.json());
          context.routeDecision = {
            version: 1, decisionId: "d", createdAt: 1, requestedModel: "policy/daily", routeKind: "policy", profile: { id: "daily", revision: "r" }, requirements: [],
            candidates: [
              { provider: "chat", model: "fixture", eligible: true, exclusions: [], score: { total: 0.9, components: {} } },
              { provider: "chat", model: "second", eligible: true, exclusions: [], score: { total: 0.8, components: {} } },
            ],
            selected: { candidateIndex: 0, provider: "chat", model: "fixture", reason: "highest-score" },
          };
          return refusal;
        },
      },
    );
    expect(calls).toBe(1);
    expect(response.status).toBe(503);
  });

  test.each([
    ["a directory at the spill path", (path: string) => { rmSync(path); mkdirSync(path); }],
    ["bytes whose digest does not match", (path: string) => writeFileSync(path, "x".repeat(statSizeOf(path)))],
  ])("%s is corrupt: the entry is tombstoned", async (_label, damage) => {
    const file = await spillOne("resp_bad");
    damage(file);
    const request = delta("resp_bad");
    expandPreviousResponseInput(request);
    expect(previousResponseReplayFailure(request)?.reason).toBe("spill_corrupt");
    expect(responseStateMetrics().tombstoneCount).toBe(1);
  });
});

function statSizeOf(path: string): number {
  return Bun.file(path).size;
}
