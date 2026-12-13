import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { bindNativeHarnessConfig } from "../../src/lib/native-harness";
import { clearGenericFailoverHealth } from "../../src/oauth/generic-account-failover";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { saveCredential } from "../../src/oauth/store";
import { getRequestLogEntries } from "../../src/server/request-log";
import { handleAgyPassthrough } from "../../src/server/agy-passthrough";
import { resetAgyAccountState } from "../../src/server/agy-passthrough-accounts";
import { abortAndReleaseAllTurns, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const hubKey = `ocx_data_${"d".repeat(40)}`;
const agyAgent = "antigravity/cli/1.5.12 (aidev_client; os_type=linux; arch=x64; cl=1; auth_method=consumer)";
const refusalMarker = "[agy-passthrough] local refusal ";

function bindUpstream(port: number): OcxConfig {
  const config: OcxConfig = {
    port: 0,
    defaultProvider: "google-antigravity",
    apiKeys: [{ id: "k1", key: hubKey }],
    nativeHarnessOnly: true,
    providers: {
      "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${port}`, allowPrivateNetwork: true },
    },
  };
  saveConfig(config);
  bindNativeHarnessConfig(config);
  return config;
}

function generateRequest(body: BodyInit): Request {
  return new Request("http://localhost/agy/v1internal:generateContent", {
    method: "POST",
    headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
    body,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
}

function lastRefusal(warnSpy: ReturnType<typeof spyOn>): Record<string, unknown> {
  const line = warnSpy.mock.calls.map(call => String(call[0])).findLast(entry => entry.startsWith(refusalMarker));
  expect(line).toBeDefined();
  return JSON.parse(line!.slice(refusalMarker.length)) as Record<string, unknown>;
}

describe("agy passthrough abort and upload attribution", () => {
  let home: string;
  let savedHome: string | undefined;
  let release: (() => void) | undefined;

  beforeEach(async () => {
    savedHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-agy-abort-attribution-"));
    process.env.OPENCODEX_HOME = home;
    release = acquireOwnedSpendHome();
    clearGenericFailoverHealth();
    clearPoolRotationState();
    resetAgyAccountState();
    await saveCredential("google-antigravity", {
      access: "synthetic-a-access", refresh: "synthetic-a-refresh", expires: Date.now() + 3_600_000,
      accountId: "acct-shared-a", projectId: "proj-shared",
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    resetLifecycleDrainStateForTests();
    bindNativeHarnessConfig(null);
    clearGenericFailoverHealth();
    clearPoolRotationState();
    resetAgyAccountState();
    release?.();
    release = undefined;
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = savedHome;
    removeTreeWithRetry(home);
  });

  test("a body that stops sending between chunks is refused as a chunk-idle upload timeout", async () => {
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{}") });
    const config = bindUpstream(upstream.port);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    let bodyStarted!: () => void;
    const started = new Promise<void>(resolve => { bodyStarted = resolve; });
    // One byte, then silence: only the 60-second gap between chunks can end this read before the
    // two-minute total deadline.
    let sent = false;
    const stalled = new ReadableStream<Uint8Array>({
      pull: controller => {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode("{")); bodyStarted(); return; }
        return new Promise<void>(() => {});
      },
    });
    try {
      jest.useFakeTimers();
      const pending = handleAgyPassthrough(generateRequest(stalled), { config, draining: false });
      await started;
      jest.advanceTimersByTime(60_001);
      const res = await pending;
      expect(res.status).toBe(408);
      expect(lastRefusal(warnSpy)).toMatchObject({ reason: "upload-timeout", timeoutCause: "body-idle", bodyReadStartMs: expect.any(Number) });
    } finally {
      jest.useRealTimers();
      warnSpy.mockRestore();
      await upstream.stop(true);
    }
  });

  test("a turn the hub ends before Google answers is refused as a hub cancellation, not unreachable", async () => {
    let received!: () => void;
    const reached = new Promise<void>(resolve => { received = resolve; });
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => { received(); return new Promise<Response>(() => {}); },
    });
    const config = bindUpstream(upstream.port);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pending = handleAgyPassthrough(generateRequest('{"project":"proj-shared"}'), { config, draining: false });
      await reached;
      abortAndReleaseAllTurns();
      const res = await pending;
      // Google already had the request, so the restart cannot say it did not run: not a resendable 503.
      expect(res.status).toBe(429);
      expect(res.headers.get("x-should-retry")).toBe("false");
      expect(res.headers.has("retry-after")).toBe(false);
      expect(lastRefusal(warnSpy)).toMatchObject({ reason: "hub-cancelled", stage: "post-admission" });
      expect(getRequestLogEntries()).toContainEqual(expect.objectContaining({ status: 503 }));
      expect(getRequestLogEntries()).not.toContainEqual(expect.objectContaining({ status: 499 }));
    } finally {
      warnSpy.mockRestore();
      await upstream.stop(true);
    }
  });
});
