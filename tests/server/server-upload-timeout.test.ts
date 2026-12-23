import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { snapshotRuntimeTelemetryCounters } from "../../src/lib/runtime-telemetry-store";
import { addFinalRequestLog, clearRequestLogsForTests, getRequestLogEntries, nextRequestLogId } from "../../src/server/request-log";
import { readJsonRequestBody, REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE, RequestBodyUploadTimeoutError, setRequestBodyUploadTimeoutsForTests } from "../../src/server/request-decompress";
import * as timeouts from "../../src/server/responses/fetch-helpers";
import type { OcxConfig } from "../../src/types";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

const hubKey = `ocx_data_${"r".repeat(40)}`;

const logs = captureConsoleEachTest(["info", "warn", "error"]);
const ALLOWED_LOGS = [
  /^\[(?:responses|responses-compact|chat-completions|claude-messages|messages-native|ollama)\] request body upload timeout \{/,
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
  /^\[opencodex\] level=warn local refusal .* status=408 reason=request_body_upload_timeout$/,
  /^\[opencodex\] level=warn upstream failure .* status=408 .* final=408 terminal=true$/,
  /^\[local-control\] socket path is too long; ocx link status will use the TCP listener$/,
];
afterEach(() => {
  expect(unexpectedLines([...logs.lines("info"), ...logs.lines("warn"), ...logs.lines("error")], ALLOWED_LOGS)).toEqual([]);
});

describe("data-plane JSON upload timeouts and pre-body-read idleTimeout disable", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let release: (() => void) | undefined;
  let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;

  beforeEach(async () => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-server-upload-timeout-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    release = acquireOwnedSpendHome();
    clearRequestLogsForTests();
    const config: OcxConfig = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "openai",
      apiKeys: [{ id: "k1", name: "fixture", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z" }],
      providers: {
        openai: { adapter: "openai-responses", apiKey: "synthetic-key", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, models: ["gpt-test"], liveModels: false },
        anthropic: { adapter: "anthropic", apiKey: "synthetic-key", baseUrl: "http://127.0.0.1:1", allowPrivateNetwork: true, models: ["claude-sonnet-4-5"], liveModels: false },
      },
      clientIntegrations: { codex: false },
      checkForUpdates: false,
      syncResumeHistory: false,
    } as OcxConfig;
    saveConfig(config);
    proxy = (await import("../../src/server")).startServer(0);
  });

  afterEach(async () => {
    setRequestBodyUploadTimeoutsForTests(undefined);
    await proxy?.stop(true);
    proxy = undefined;
    await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
    release?.();
    release = undefined;
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
    await removeTreeAfterBackgroundWork(home);
  });

  for (const route of [
    { path: "/v1/responses", label: "responses", partial: '{"model":"openai/gpt-test","input":"secret-cellular-upload' },
    { path: "/v1/responses/compact", label: "responses-compact", partial: '{"model":"openai/gpt-test","input":[{"role":"user","content":"secret-cellular-upload' },
    { path: "/v1/messages", label: "claude-messages", partial: '{"model":"openai/gpt-test","messages":[{"role":"user","content":"secret-cellular-upload' },
    { path: "/v1/messages/count_tokens", label: "claude-messages", partial: '{"model":"anthropic/claude-sonnet-4-5","messages":[{"role":"user","content":"secret-cellular-upload' },
    { path: "/v1/chat/completions", label: "chat-completions", partial: '{"model":"openai/gpt-test","messages":[{"role":"user","content":"secret-cellular-upload' },
  ] as const) {
    test(`${route.path} disables Bun idleTimeout before body read and returns logged 408 on stalled upload`, async () => {
      setRequestBodyUploadTimeoutsForTests(250, 70);
      const before = snapshotRuntimeTelemetryCounters().upstreamFailures.map(row => ({ ...row }));
      const realDisable = timeouts.disableResponsesRequestTimeout;
      let timeoutDisabledBeforeEnd = false;
      const timeoutSpy = spyOn(timeouts, "disableResponsesRequestTimeout").mockImplementation((req, server) => {
        timeoutDisabledBeforeEnd = true;
        return realDisable(req, server);
      });
      try {
        const answer = await new Promise<{ status: number; text: string; requestId?: string | string[] }>((resolve) => {
          const outgoing = request({
            host: "127.0.0.1",
            port: proxy!.port,
            path: route.path,
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-opencodex-api-key": hubKey,
              "transfer-encoding": "chunked",
            },
          }, message => {
            let text = "";
            message.setEncoding("utf8");
            message.on("data", chunk => { text += chunk; });
            message.on("end", () => resolve({ status: message.statusCode ?? 0, text, requestId: message.headers["x-opencodex-request-id"] }));
          });
          outgoing.on("error", () => {
            // Peer closing after sending 408 may emit EPIPE/ECONNRESET on the unfinished request stream.
          });
          outgoing.write(route.partial);
          setTimeout(() => outgoing.destroy(), 2_000).unref();
        });
        expect(timeoutDisabledBeforeEnd).toBe(true);
        expect(answer.status).toBe(408);
        const parsed = JSON.parse(answer.text) as { error?: { type?: string; message?: string } };
        // Messages answers in Anthropic's closed type vocabulary; the OpenAI-shaped routes keep request_timeout.
        expect(parsed.error?.type).toBe(route.label === "claude-messages" ? "timeout_error" : "request_timeout");
        const warnLine = logs.lines("warn").find(line => line.startsWith(`[${route.label}] request body upload timeout `));
        expect(warnLine).toBeDefined();
        const detail = JSON.parse(warnLine!.slice(`[${route.label}] request body upload timeout `.length)) as {
          timeoutCause?: string; elapsedMs?: number; wireBytes?: number; request?: string; stage?: string;
        };
        expect(detail.stage).toBe("wire");
        expect(getRequestLogEntries()[0]).toMatchObject({
          status: 408, terminalSource: "synthetic", failureCause: "transport-unsent",
          localTerminalReason: "request_body_upload_timeout", errorCode: "request_body_upload_timeout",
        });
        expect(snapshotRuntimeTelemetryCounters().upstreamFailures).toEqual(before);
        expect(logs.lines("warn").some(line => line.includes("upstream failure"))).toBe(false);
        if (route.label === "claude-messages") {
          expect(getRequestLogEntries().filter(row => row.requestId === detail.request)).toHaveLength(1);
          expect(detail.request).toMatch(/^ocx-[a-f0-9]{32}$/);
          expect(answer.requestId).toBe(detail.request);
        }
        expect(detail.timeoutCause).toBe("body-idle");
        expect(detail.wireBytes).toBeGreaterThan(0);
        expect(warnLine).not.toContain("secret-cellular-upload");
        expect(warnLine).not.toContain(hubKey);
      } finally {
        timeoutSpy.mockRestore();
      }
    });
  }

  test("a provider 408 without an attempt row is not evidence of an unsent upload", () => {
    const upstreamCount = () => snapshotRuntimeTelemetryCounters().upstreamFailures.reduce((sum, row) => sum + row.count, 0);
    const before = upstreamCount();
    addFinalRequestLog(nextRequestLogId(), Date.now(), {
      provider: "anthropic", model: "claude-sonnet-4-5", terminalSource: "upstream",
    }, 408, { closeReason: "non_stream" });
    expect(getRequestLogEntries()[0]?.failureCause).not.toBe("transport-unsent");
    expect(upstreamCount()).toBe(before + 1);
    expect(logs.lines("warn").some(line => line.includes("upstream failure"))).toBe(true);
  });

  test("/v1/responses enforces total upload deadline when a slow trickle avoids chunk-idle", async () => {
    setRequestBodyUploadTimeoutsForTests(120, 500);
    const answer = await new Promise<{ status: number; text: string }>((resolve) => {
      let interval: ReturnType<typeof setInterval> | undefined;
      const outgoing = request({
        host: "127.0.0.1",
        port: proxy!.port,
        path: "/v1/responses",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opencodex-api-key": hubKey,
          "transfer-encoding": "chunked",
        },
      }, message => {
        if (interval) clearInterval(interval);
        let text = "";
        message.setEncoding("utf8");
        message.on("data", chunk => { text += chunk; });
        message.on("end", () => resolve({ status: message.statusCode ?? 0, text }));
      });
      outgoing.on("error", () => { if (interval) clearInterval(interval); });
      outgoing.write('{"model":"openai/gpt-test","input":"');
      interval = setInterval(() => {
        if (!outgoing.destroyed && !outgoing.writableEnded) outgoing.write("a");
      }, 25);
    });
    expect(answer.status).toBe(408);
    const warnLine = logs.lines("warn").find(line => line.startsWith("[responses] request body upload timeout "));
    expect(warnLine).toBeDefined();
    const detail = JSON.parse(warnLine!.slice("[responses] request body upload timeout ".length)) as { timeoutCause?: string; wireBytes?: number };
    expect(detail.timeoutCause).toBe("total");
    expect(detail.wireBytes).toBeGreaterThan(36);
    for (let wait = 0; wait < 100 && getRequestLogEntries().length === 0; wait++) await Bun.sleep(10);
    expect(getRequestLogEntries()[0]?.status).toBe(408);
  });

  test("/v1/responses classifies a client disconnect before the upload deadline as 499 instead of 408", async () => {
    setRequestBodyUploadTimeoutsForTests(2_000, 1_000);
    await new Promise<void>((resolve) => {
      const outgoing = request({
        host: "127.0.0.1",
        port: proxy!.port,
        path: "/v1/responses",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opencodex-api-key": hubKey,
          "transfer-encoding": "chunked",
        },
      });
      outgoing.on("error", () => resolve());
      outgoing.on("close", () => resolve());
      outgoing.write('{"model":"openai/gpt-test","input":"half');
      setTimeout(() => outgoing.destroy(), 30);
    });
    for (let wait = 0; wait < 100 && getRequestLogEntries().length === 0; wait++) await Bun.sleep(10);
    expect(getRequestLogEntries()[0]?.status).toBe(499);
    expect(logs.lines("warn").filter(line => line.includes("request body upload timeout"))).toHaveLength(0);
  });

  for (const route of [
    { path: "/api/chat", partial: '{"model":"openai/gpt-test","messages":[{"role":"user","content":"secret-ollama-upload' },
    { path: "/api/show", partial: '{"model":"openai/gpt-test","extra":"secret-ollama-show' },
  ] as const) {
    test(`${route.path} returns logged 408 on stalled upload instead of 400`, async () => {
      setRequestBodyUploadTimeoutsForTests(250, 70);
      const answer = await new Promise<{ status: number; text: string }>((resolve) => {
        const outgoing = request({
          host: "127.0.0.1",
          port: proxy!.port,
          path: route.path,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencodex-api-key": hubKey,
            "transfer-encoding": "chunked",
          },
        }, message => {
          let text = "";
          message.setEncoding("utf8");
          message.on("data", chunk => { text += chunk; });
          message.on("end", () => resolve({ status: message.statusCode ?? 0, text }));
        });
        outgoing.on("error", () => {});
        outgoing.write(route.partial);
        setTimeout(() => outgoing.destroy(), 2_000).unref();
      });
      expect(answer.status).toBe(408);
      expect(JSON.parse(answer.text)).toEqual({ error: REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE });
      const warnLine = logs.lines("warn").find(line => line.startsWith("[ollama] request body upload timeout "));
      expect(warnLine).toBeDefined();
      expect(warnLine).not.toContain("secret-ollama");
      expect(warnLine).not.toContain(hubKey);
    });
  }

  test("readJsonRequestBody preserves RequestBodyUploadTimeoutError if abort fires right after timeout", async () => {
    setRequestBodyUploadTimeoutsForTests(250, 50);
    const controller = new AbortController();
    const stalledStream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode('{"partial":'));
      },
      cancel() {
        // Simulate Bun firing req.signal abort as soon as the timeout cancels the body stream.
        controller.abort(new Error("late-abort-after-timeout"));
      },
    });
    const req = new Request("http://127.0.0.1/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stalledStream,
      signal: controller.signal,
    });
    let caught: unknown;
    try {
      await readJsonRequestBody(req);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RequestBodyUploadTimeoutError);
    expect(controller.signal.aborted).toBe(true);
  });
});
