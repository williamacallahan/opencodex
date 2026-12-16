import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { gzipSync, brotliCompressSync, deflateSync, zstdCompressSync } from "node:zlib";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { bindNativeHarnessConfig } from "../../src/lib/native-harness";
import { clearGenericFailoverHealth, rotateGenericOAuthAccountOn429 } from "../../src/oauth/generic-account-failover";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import { inboundBodyBudget } from "../../src/server/inbound-body-budget";
import { extractTopLevelJsonStringField, handleAgyPassthrough, scanAgyBody, setAgyMaxConcurrentUploadsForTests, setAgyUploadDeadlineMsForTests } from "../../src/server/agy-passthrough";
import {
  abortAndReleaseAllTurns,
  beginShutdownDrain,
  getActiveTurnCount,
  isDraining,
  resetLifecycleDrainStateForTests,
} from "../../src/server/lifecycle";
import { chooseAgyAccount, resetAgyAccountState } from "../../src/server/agy-passthrough-accounts";
import {
  AgyUpstreamSendError,
  createSettledPassthroughBody,
  DEFAULT_AGY_CONNECT_TIMEOUT_MS,
  DEFAULT_AGY_HEADER_TIMEOUT_MS,
  DEFAULT_AGY_RPC_HEADER_TIMEOUT_MS,
  describeUpstreamTransportError,
  sendExactly,
  setAgyIdleSocketTimeoutMsForTests,
} from "../../src/server/agy-passthrough-send";
import { clearPoolSeatReleases, poolSeatReleaseAt } from "../../src/lib/pool-seat-release";
import { captureConfigGeneration } from "../../src/lib/state-store-sweeper";
import { oauthAccountLogLabel } from "../../src/codex/account-label";
import { antigravityLoginIdentity } from "../../src/providers/antigravity-quota-identity";
import { clearAccountQuotaCache, recordPassiveAccountQuota } from "../../src/providers/quota";
import { AGY_CACHE_LIFETIME_MS } from "../../src/server/agy-passthrough-accounts";

type UpstreamFailureLogFields = {
  request?: unknown;
  method?: unknown;
  rpcPath?: unknown;
  account?: unknown;
  phase?: unknown;
  code?: unknown;
  syscall?: unknown;
  message?: unknown;
  elapsedMs?: unknown;
  reusedSocket?: unknown;
  cancelled?: unknown;
  draining?: unknown;
};

function parseUpstreamFailureWarn(call: unknown[]): UpstreamFailureLogFields | undefined {
  const line = String(call[0] ?? "");
  const marker = "[agy-passthrough] upstream failure ";
  if (!line.startsWith(marker)) return undefined;
  return JSON.parse(line.slice(marker.length)) as UpstreamFailureLogFields;
}

/** Poll the process-wide turn counter until it reads `count`, so a drain starts while an upload is open. */
async function waitForActiveTurns(count: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (getActiveTurnCount() !== count && Date.now() < deadline) await Bun.sleep(5);
}
import {
  decodeRelayTransportBody,
  readBoundedRequestBytes,
  RELAY_BODY_ENCODING_HEADER,
} from "../../src/server/index/bounded-request";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";

// Per-request telemetry, the shape log, the refusals these resilience cases provoke, and the token refresh they trigger.
const logs = captureConsoleEachTest(["info", "warn", "error"]);
const ALLOWED_LOGS = [
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
  /^\[opencodex\] level=info event=agy\.unlabelled_generate_shape /,
  /^\[agy-passthrough\] local refusal \{/,
  /^\[opencodex\] OAuth refresh started provider=google-antigravity account=\S+$/,
];
afterEach(() => {
  expect(unexpectedLines([...logs.lines("info"), ...logs.lines("warn"), ...logs.lines("error")], ALLOWED_LOGS)).toEqual([]);
});

const hubKey = `ocx_data_${"c".repeat(40)}`;
const fixtureKey = () => ({ id: "k1", key: hubKey, name: "fixture", createdAt: "2026-01-01T00:00:00.000Z" });
const agyAgent = "antigravity/cli/1.5.12 (aidev_client; os_type=linux; arch=x64; cl=1; auth_method=consumer)";

describe("agy passthrough resilience and zero-AST parsing", () => {
  let home: string;
  let savedHome: string | undefined;
  let release: (() => void) | undefined;

  beforeEach(async () => {
    savedHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-agy-resilience-"));
    process.env.OPENCODEX_HOME = home;
    release = acquireOwnedSpendHome();
    clearGenericFailoverHealth();
    clearPoolRotationState();
    resetAgyAccountState();
    clearAccountQuotaCache();
    mkdirSync(home, { recursive: true });
    await saveCredential("google-antigravity", {
      access: "synthetic-a-access",
      refresh: "synthetic-a-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-shared-a",
      projectId: "proj-shared",
    });
    await saveCredential("google-antigravity", {
      access: "synthetic-b-access",
      refresh: "synthetic-b-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-shared-b",
      projectId: "proj-shared",
    });
  });

  afterEach(() => {
    resetLifecycleDrainStateForTests();
    setAgyUploadDeadlineMsForTests(undefined);
    setAgyMaxConcurrentUploadsForTests(undefined);
    setAgyIdleSocketTimeoutMsForTests(undefined);
    bindNativeHarnessConfig(null);
    clearGenericFailoverHealth();
    clearPoolRotationState();
    resetAgyAccountState();
    clearAccountQuotaCache();
    release?.();
    release = undefined;
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = savedHome;
    removeTreeWithRetry(home);
  });

  test("extractTopLevelJsonStringField handles nested objects, escapes, non-strings, and malformed payloads", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(extractTopLevelJsonStringField(enc('{"request":{"project":"nested"},"project":"top-proj"}'), "project")).toBe("top-proj");
    expect(extractTopLevelJsonStringField(enc('{"arr":[{"project":"inner"}],"\\u0070roject":"esc-proj"}'), "project")).toBe("esc-proj");
    expect(extractTopLevelJsonStringField(enc('{"project":"proj\\/a\\tb"}'), "project")).toBe("proj/a\tb");
    expect(extractTopLevelJsonStringField(enc('{"project":123}'), "project")).toBeUndefined();
    expect(extractTopLevelJsonStringField(enc('{"project":""}'), "project")).toBeUndefined();
    expect(extractTopLevelJsonStringField(enc('{"request":{"project":"only-nested"}}'), "project")).toBeUndefined();
    expect(extractTopLevelJsonStringField(enc("[]"), "project")).toBeUndefined();
    expect(extractTopLevelJsonStringField(enc('{"project":"unterminated'), "project")).toBeUndefined();
  });

  test("chooseAgyAccount rotates cooled-down project owners onto another healthy owner of the same project", () => {
    const now = Date.now();
    const first = chooseAgyAccount({ project: "proj-shared", callerKey: "sticky-caller", mayRotate: false }, now);
    expect(first.kind).toBe("account");
    if (first.kind !== "account") throw new Error("expected account");
    const firstId = first.accountId;

    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: "https://127.0.0.1" },
      },
    };
    rotateGenericOAuthAccountOn429(config, "google-antigravity", firstId, "60", now, null, false);

    const rotated = chooseAgyAccount({ project: "proj-shared", callerKey: "sticky-caller", mayRotate: false }, now + 1);
    expect(rotated.kind).toBe("account");
    if (rotated.kind !== "account") throw new Error("expected account");
    expect(rotated.accountId).not.toBe(firstId);
  });

  test("sendExactly enforces header timeout and handleAgyPassthrough logs safe upstream failure warning", async () => {
    const server = createServer((_req, _res) => {
      // Never sends response headers so the bounded header timeout triggers.
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const target = new URL(`http://127.0.0.1:${port}/v1internal:generateContent`);
      await expect(sendExactly(target, new Headers({ "content-type": "application/json" }), new Uint8Array(2), new AbortController().signal, 30))
        .rejects.toMatchObject({ name: "AgyUpstreamSendError", code: "ETIMEDOUT" });
      try {
        await sendExactly(target, new Headers(), new Uint8Array(2), new AbortController().signal, 25);
        throw new Error("expected timeout");
      } catch (error) {
        expect(error).toBeInstanceOf(AgyUpstreamSendError);
        const typed = error as AgyUpstreamSendError;
        expect(["connect", "headers"]).toContain(typed.phase);
        expect(typed.host).toBe(`127.0.0.1:${port}`);
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    // Exercise handleAgyPassthrough catch path on an unreachable loopback port.
    const deadServer = createServer();
    await new Promise<void>(resolve => deadServer.listen(0, "127.0.0.1", resolve));
    const deadPort = (deadServer.address() as { port: number }).port;
    await new Promise<void>(resolve => deadServer.close(() => resolve()));

    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${deadPort}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const req = new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey,
          "user-agent": agyAgent,
          authorization: "Bearer synthetic-client-secret",
          "content-type": "application/json",
          "content-encoding": "gzip",
        },
        body: gzipSync(Buffer.from('{"project":"proj-shared","secretBodyMarker":"do-not-log"}')),
      });
      const res = await handleAgyPassthrough(req, { config, draining: false });
      expect(res.status).toBe(503);
      const failureCall = warnSpy.mock.calls.find(call => String(call[0]).includes("[agy-passthrough] upstream failure "));
      expect(failureCall).toBeDefined();
      expect(failureCall).toHaveLength(1);
      const detail = parseUpstreamFailureWarn(failureCall!)!;
      expect(detail.code).toBe("ECONNREFUSED");
      expect(detail.syscall).toBe("connect");
      expect(typeof detail.message).toBe("string");
      expect((detail.message as string).length).toBeGreaterThan(0);
      expect(typeof detail.elapsedMs).toBe("number");
      expect("reusedSocket" in detail).toBe(true);
      const serialized = String(failureCall![0]);
      expect(serialized).not.toContain("synthetic-a-access");
      expect(serialized).not.toContain("synthetic-b-access");
      expect(serialized).not.toContain("synthetic-client-secret");
      expect(serialized).not.toContain("do-not-log");

      // The turn was admitted before the send failed, so this refusal proves the admitted stage and the response id.
      const refusalMarker = "[agy-passthrough] local refusal ";
      const refusalLine = warnSpy.mock.calls.map(call => String(call[0])).find(entry => entry.startsWith(refusalMarker));
      expect(refusalLine).toBeDefined();
      const refusal = JSON.parse(refusalLine!.slice(refusalMarker.length)) as { request?: unknown; reason?: unknown; stage?: unknown };
      expect(refusal.reason).toBe("upstream-unreachable");
      expect(detail.request).toBe(refusal.request);
      expect(refusal.stage).toBe("post-admission");
      expect(res.headers.get("x-opencodex-request-id")).toBe(String(refusal.request));
      // A refused connect cannot prove Google never saw the request, and nothing aborted it.
      expect(getRequestLogEntries()).toContainEqual(expect.objectContaining({ status: 503, failureCause: "transport-ambiguous" }));
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("handleAgyPassthrough decodes gzip, deflate, and brotli payloads asynchronously without blocking", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response('{"candidates":[]}', { status: 200, headers: { "content-type": "application/json" } }),
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    try {
      const raw = Buffer.from('{"project":"proj-shared","payload":"ok"}');
      const cases = [
        { encoding: "gzip", body: gzipSync(raw) },
        { encoding: "deflate", body: deflateSync(raw) },
        { encoding: "br", body: brotliCompressSync(raw) },
      ] as const;
      for (const { encoding, body } of cases) {
        const req = new Request(`http://localhost/agy/v1internal:generateContent`, {
          method: "POST",
          headers: { "x-opencodex-api-key": hubKey,
            "user-agent": agyAgent,
            authorization: "Bearer client-tok",
            "content-type": "application/json",
            "content-encoding": encoding,
          },
          body,
        });
        const res = await handleAgyPassthrough(req, { config, draining: false });
        expect(res.status).toBe(200);
        await res.text();
      }
    } finally {
      await upstream.stop(true);
    }
  });

  test("readBoundedRequestBytes fast-rejects oversized content-length and handles single-chunk payloads", async () => {
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
    });
    const oversizedReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "content-length": "2048" },
      body: stream,
    });
    expect(await readBoundedRequestBytes(oversizedReq, 1024)).toBeNull();
    expect(pulled).toBe(false);

    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const singleReq = new Request("http://localhost/test", {
      method: "POST",
      body: payload,
    });
    const read = await readBoundedRequestBytes(singleReq, 1024);
    expect(read).toEqual(payload);
  });

  test("describeUpstreamTransportError redacts tokens, userinfo, headers, and queries safely across cause chains", () => {
    const rootCause = Object.assign(new Error("socket failed"), { code: "ECONNRESET", syscall: "read" });
    const midCause = new Error("relay hop", { cause: rootCause });
    const wrapped = new Error(
      [
        "POST https://synthetic-user:synthetic-urlsecret@upstream.test/v1internal:stream?alt=sse&a=\"1\"&key=secret-qp#frag=topsecret",
        "failed\n\tx-goog-api-key: gsec-123\x1b[31m Bearer synthetic-bearer-tok",
        "Bearer%20enc-bearer Basic:colon-basic devin-session-token$devin12345678",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sigpart123",
      ].join("   "),
      { cause: midCause },
    );
    const described = describeUpstreamTransportError(wrapped);
    expect(described.code).toBe("ECONNRESET");
    expect(described.syscall).toBe("read");
    expect(described.message).toContain("https://");
    expect(described.message).toContain("/v1internal:stream");
    for (const secret of [
      "synthetic-urlsecret",
      "secret-qp",
      "topsecret",
      "gsec-123",
      "synthetic-bearer-tok",
      "enc-bearer",
      "colon-basic",
      "devin12345678",
      "sigpart123",
    ]) {
      expect(described.message).not.toContain(secret);
    }
    expect(described.message).not.toContain("\x1b");
    expect(described.message).toContain("[REDACTED]");
    expect(described.message).not.toMatch(/\s{2,}/);

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { code: undefined, syscall: "" });
    const safeNull = describeUpstreamTransportError(nullProto);
    expect(safeNull.code).toBeNull();
    expect(safeNull.syscall).toBeNull();
    expect(safeNull.message).toBe("[unprintable error]");

    const longDesc = describeUpstreamTransportError(new Error("x".repeat(320)));
    expect(longDesc.message).toHaveLength(200);
  });

  test("createSettledPassthroughBody ignores late pull EOF/error after cancel and protects settle when onError throws", async () => {
    let settleCalls: Array<number | "complete"> = [];
    let abortCalls = 0;
    let onErrorCalls = 0;
    const lateEofSource = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
    });
    const lateEofBody = createSettledPassthroughBody({
      source: lateEofSource,
      settle: status => { settleCalls.push(status); },
      abort: () => { abortCalls += 1; },
      abortStatus: () => undefined,
      onError: () => { onErrorCalls += 1; },
    });
    const eofReader = lateEofBody.getReader();
    const pendingEofPull = eofReader.read();
    await Promise.resolve();
    await eofReader.cancel("client closed");
    expect((await pendingEofPull).done).toBe(true);
    expect(settleCalls).toEqual([499]);
    expect(abortCalls).toBe(1);
    expect(onErrorCalls).toBe(0);

    // Late rejection triggered while abort tears down upstream socket after cancel must also ignore onError.
    settleCalls = [];
    abortCalls = 0;
    onErrorCalls = 0;
    let rejectPendingRead: ((err: Error) => void) | undefined;
    const fakeAbortSource = {
      getReader: () => ({
        read: () => new Promise<ReadableStreamReadResult<Uint8Array>>((_res, rej) => { rejectPendingRead = rej; }),
        cancel: () => Promise.resolve(),
      }),
    } as unknown as ReadableStream<Uint8Array>;
    const abortErrBody = createSettledPassthroughBody({
      source: fakeAbortSource,
      settle: status => { settleCalls.push(status); },
      abort: () => { abortCalls += 1; rejectPendingRead?.(new Error("aborted upstream")); },
      abortStatus: () => 499,
      onError: () => { onErrorCalls += 1; },
    });
    const abortReader = abortErrBody.getReader();
    const pendingAbortPull = abortReader.read();
    await Promise.resolve();
    expect(rejectPendingRead).toBeDefined();
    await abortReader.cancel("client aborted");
    await pendingAbortPull;
    expect(settleCalls).toEqual([499]);
    expect(abortCalls).toBe(1);
    expect(onErrorCalls).toBe(0);

    // Non-aborted upstream failure with throwing onError still settles 502 and errors the consumer.
    settleCalls = [];
    abortCalls = 0;
    const errSource = new ReadableStream<Uint8Array>({
      pull() {
        return Promise.reject(Object.assign(new Error("boom"), { code: "ECONNRESET", syscall: "read" }));
      },
    });
    const errBody = createSettledPassthroughBody({
      source: errSource,
      settle: status => { settleCalls.push(status); },
      abort: () => { abortCalls += 1; },
      abortStatus: () => undefined,
      onError: () => { throw new Error("logger blew up"); },
    });
    await expect(errBody.getReader().read()).rejects.toThrow("boom");
    expect(settleCalls).toEqual([502]);

    // A reply Google finished settles complete, which keeps its usage, even after a shutdown aborted the turn.
    settleCalls = [];
    const finishedBody = createSettledPassthroughBody({
      source: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([7])); controller.close(); } }),
      settle: status => { settleCalls.push(status); },
      abort: () => {},
      abortStatus: () => 503,
    });
    expect(new Uint8Array(await new Response(finishedBody).arrayBuffer())).toEqual(new Uint8Array([7]));
    expect(settleCalls).toEqual(["complete"]);
  });

  test("downstream cancellation completes without waiting for a response observer", async () => {
    const [delivery, observation] = new ReadableStream<Uint8Array>().tee();
    const upstream = new AbortController();
    const relay = createSettledPassthroughBody({
      source: delivery, settle: () => {}, abort: () => upstream.abort(), abortStatus: () => upstream.signal.aborted ? 499 : undefined,
    });
    const cancelled = relay.cancel();
    try {
      expect(await Promise.race([cancelled.then(() => true), Bun.sleep(50).then(() => false)])).toBe(true);
      expect(upstream.signal.aborted).toBe(true);
    } finally {
      await observation.cancel();
      await cancelled;
    }
  });

  test("handleAgyPassthrough logs single-line body-phase failure on premature close and nothing on clean client cancel", async () => {
    const server = createServer((req, res) => {
      if (req.url?.includes("cancelCase=1")) {
        res.writeHead(200, { "content-type": "text/event-stream", "transfer-encoding": "chunked" });
        res.write('data: {"chunk":1}\n\n');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "transfer-encoding": "chunked" });
      res.write('data: {"partial":true}\n\n');
      setTimeout(() => res.socket?.destroy(), 15);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${port}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. Clean consumer cancellation while streaming must emit zero upstream failure logs.
      const cancelReq = new Request(`http://localhost/agy/v1internal:streamGenerateContent?cancelCase=1`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer client-cancel-secret", "content-type": "application/json" },
        body: '{"project":"proj-shared"}',
      });
      const cancelRes = await handleAgyPassthrough(cancelReq, { config, draining: false });
      expect(cancelRes.status).toBe(200);
      const cancelReader = cancelRes.body!.getReader();
      await cancelReader.read();
      await cancelReader.cancel("user stopped");
      expect(warnSpy.mock.calls.filter(c => String(c[0]).includes("upstream failure"))).toHaveLength(0);

      // 2. Premature upstream TCP close logs single-line JSON body-phase failure without secrets.
      const req = new Request(`http://localhost/agy/v1internal:streamGenerateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey,
          "user-agent": agyAgent,
          authorization: "Bearer client-body-fail-secret",
          "content-type": "application/json",
        },
        body: '{"project":"proj-shared"}',
      });
      const res = await handleAgyPassthrough(req, { config, draining: false });
      expect(res.status).toBe(200);
      await expect(res.text()).rejects.toThrow();

      const bodyCall = warnSpy.mock.calls.find(call => parseUpstreamFailureWarn(call)?.phase === "body");
      expect(bodyCall).toBeDefined();
      expect(bodyCall).toHaveLength(1);
      const fields = parseUpstreamFailureWarn(bodyCall!)!;
      expect(fields.phase).toBe("body");
      expect("code" in fields).toBe(true);
      expect("syscall" in fields).toBe(true);
      expect(typeof fields.message).toBe("string");
      expect((fields.message as string).length).toBeGreaterThan(0);
      expect(typeof fields.elapsedMs).toBe("number");
      expect("reusedSocket" in fields).toBe(true);
      expect(fields.cancelled).toBe(false);
      expect(fields.draining).toBe(false);
      const serialized = String(bodyCall![0]);
      expect(serialized).not.toContain("synthetic-a-access");
      expect(serialized).not.toContain("client-body-fail-secret");

      const shutdownReq = new Request(cancelReq.url, {
        method: "POST", headers: cancelReq.headers, body: '{"project":"proj-shared"}',
      });
      const shutdownRes = await handleAgyPassthrough(shutdownReq, { config, draining: false });
      const shutdownReader = shutdownRes.body!.getReader();
      expect((await shutdownReader.read()).done).toBe(false);
      beginShutdownDrain();
      abortAndReleaseAllTurns();
      await shutdownReader.read().catch(() => {});
      await Bun.sleep(0); // The usage observer settles on the next microtask.
      expect(getRequestLogEntries()).toContainEqual(expect.objectContaining({ status: 503, errorCode: "server_shutdown" }));
    } finally {
      resetLifecycleDrainStateForTests();
      warnSpy.mockRestore();
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("sendExactly separates connect/header timeouts from idle keep-alive socket eviction", async () => {
    expect(DEFAULT_AGY_CONNECT_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_AGY_HEADER_TIMEOUT_MS).toBe(200_000);

    // 1. Stalled TLS handshake triggers connect-phase timeout without waiting for the header deadline.
    const stalledTls = createNetServer(_socket => {
      // Accept TCP and hold without speaking TLS so handshake stalls in connect phase.
    });
    await new Promise<void>(resolve => stalledTls.listen(0, "127.0.0.1", resolve));
    const tlsPort = (stalledTls.address() as { port: number }).port;
    try {
      await expect(sendExactly(
        new URL(`https://127.0.0.1:${tlsPort}/v1internal:streamGenerateContent`),
        new Headers(),
        new Uint8Array(2),
        new AbortController().signal,
        2_000,
        40,
      )).rejects.toMatchObject({ name: "AgyUpstreamSendError", phase: "connect", code: "ETIMEDOUT" });
    } finally {
      stalledTls.close();
    }

    // 2. Slow active header responses survive beyond idle eviction, reused sockets do not accumulate
    //    timeout listeners, and idle pooled sockets expire cleanly once idle past the window.
    const seenDelayHeaders: number[] = [];
    const srv = createServer((req, res) => {
      const delay = Number(req.headers["x-delay"] ?? 0);
      seenDelayHeaders.push(delay);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      }, delay);
    });
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    setAgyIdleSocketTimeoutMsForTests(50);
    try {
      const target = new URL(`http://127.0.0.1:${port}/v1internal:generateContent`);
      // Warm keep-alive socket.
      const warm = await sendExactly(target, new Headers({ "x-delay": "0" }), new Uint8Array(2), new AbortController().signal, 2_000, 1_000);
      expect(warm.status).toBe(200);
      await new Response(warm.body).text();

      // Immediate reuse with header delay 150ms > 50ms idle window must succeed repeatedly without accumulating listeners.
      for (let i = 0; i < 4; i += 1) {
        const res = await sendExactly(
          target,
          new Headers({ "x-delay": i === 0 ? "150" : "5" }),
          new Uint8Array(2),
          new AbortController().signal,
          2_000,
          1_000,
        );
        expect(res.status).toBe(200);
        expect(res.reusedSocket).toBe(true);
        await new Response(res.body).text();
      }

      // Leaving the pooled socket idle longer than 50ms evicts it before the next request.
      await new Promise(resolve => setTimeout(resolve, 140));
      const afterIdle = await sendExactly(target, new Headers({ "x-delay": "5" }), new Uint8Array(2), new AbortController().signal, 2_000, 1_000);
      expect(afterIdle.status).toBe(200);
      expect(afterIdle.reusedSocket).toBe(false);
      await new Response(afterIdle.body).text();
      expect(seenDelayHeaders).toHaveLength(6);
    } finally {
      setAgyIdleSocketTimeoutMsForTests(undefined);
      srv.closeAllConnections?.();
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  test("handleAgyPassthrough rotates to an alternate shared-project seat on headers-only upstream 503", async () => {
    clearRequestLogsForTests();
    const received: Array<{ auth: string | null; body: string }> = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push({ auth: req.headers.get("authorization"), body: await req.text() });
        if (received.length === 1) {
          return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response('data: {"ok":true}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const payload = '{"project":"proj-shared","prompt":"hello"}';
      const req = new Request(`http://localhost/agy/v1internal:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer client-503-retry", "content-type": "application/json" },
        body: payload,
      });
      const res = await handleAgyPassthrough(req, { config, draining: false });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('data: {"ok":true}\n\n');
      expect(received).toHaveLength(2);
      expect(received[0]!.auth).not.toBe(received[1]!.auth);
      expect(received[0]!.body).toBe(payload);
      expect(received[1]!.body).toBe(payload);

      const entry = getRequestLogEntries().at(-1);
      expect(entry).toMatchObject({ status: 200, provider: "google-antigravity", model: "streamGenerateContent" });
      expect(entry?.attempts).toHaveLength(2);
      expect(entry?.attempts?.[0]).toMatchObject({
        ordinal: 1,
        status: 503,
        sendCount: 1,
        failureStage: "headers-only",
        failureCause: "upstream-declined",
      });
      expect(entry?.attempts?.[1]).toMatchObject({
        ordinal: 2,
        status: 200,
        sendCount: 1,
        recoveryKinds: ["transient-5xx"],
      });

      const warnLines = warnSpy.mock.calls.map(call => String(call[0]));
      // The resent 503's body is discarded, so its provider class must be read before the resend.
      expect(warnLines.some(line => line.includes("attempt=1 provider=google-antigravity model=streamGenerateContent status=503 type=UNAVAILABLE")
        && line.includes("cause=upstream-declined final=200"))).toBe(true);
      expect(warnLines.some(line => line.includes("final=503"))).toBe(false);
    } finally {
      warnSpy.mockRestore();
      clearRequestLogsForTests();
      await upstream.stop(true);
    }
  });

  test("handleAgyPassthrough retries the SAME credential for a warm pinned session on headers-only upstream 503", async () => {
    clearRequestLogsForTests();
    const received: Array<{ auth: string | null }> = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push({ auth: req.headers.get("authorization") });
        if (received.length === 2) {
          return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response('data: {"ok":true}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const payload = JSON.stringify({
        project: "proj-shared",
        model: "gemini-4-hydrogen",
        request: { labels: { trajectory_id: "55555555-5555-4555-8555-555555555555" } },
      });
      const sendTurn = () => handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer client-warm-503", "content-type": "application/json" },
        body: payload,
      }), { config, draining: false });

      // Turn 1 warms and pins the session to seat A.
      const t1 = await sendTurn();
      expect(t1.status).toBe(200);
      await t1.text();
      // Turn 2 hits a pre-header 503 on seat A; retry must stay on seat A to preserve its implicit prompt cache.
      const t2 = await sendTurn();
      expect(t2.status).toBe(200);
      await t2.text();
      expect(received).toHaveLength(3);
      expect(received[1]!.auth).toBe(received[0]!.auth);
      expect(received[2]!.auth).toBe(received[0]!.auth);
    } finally {
      warnSpy.mockRestore();
      clearRequestLogsForTests();
      await upstream.stop(true);
    }
  });

  test("handleAgyPassthrough caps 503 resends at one retry and respects non-retryable boundaries", async () => {
    clearRequestLogsForTests();
    let mode: "always-503" | "google-503" | "no-retry-header" | "long-retry-after" | "short-retry-after" | "abort-during-wait" | "status-500" | "status-502" = "always-503";
    const googleBody = JSON.stringify({ error: { code: 503, message: "unavailable", status: "UNAVAILABLE" } });
    let calls = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        calls += 1;
        if (mode === "always-503") {
          return new Response(`{"attempt":${calls}}`, { status: 503, headers: { "content-type": "application/json" } });
        }
        if (mode === "google-503") {
          return new Response(googleBody, { status: 503, headers: { "content-type": "application/json" } });
        }
        if (mode === "no-retry-header") {
          return new Response('{"error":"stop"}', { status: 503, headers: { "x-should-retry": "false" } });
        }
        if (mode === "long-retry-after") {
          return new Response('{"error":"wait"}', { status: 503, headers: { "retry-after": "120" } });
        }
        if (mode === "short-retry-after") {
          if (calls === 1) return new Response('{"error":"retry"}', { status: 503, headers: { "retry-after": "1" } });
          return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
        }
        if (mode === "abort-during-wait") {
          return new Response(googleBody, { status: 503, headers: { "content-type": "application/json", "retry-after": "5" } });
        }
        return new Response('{"error":"non-503"}', { status: mode === "status-500" ? 500 : 502 });
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const makeReq = (signal?: AbortSignal) => new Request(`http://localhost/agy/v1internal:generateContent`, {
      method: "POST",
      headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer client-503-bounds", "content-type": "application/json" },
      body: '{"project":"proj-shared"}',
      ...(signal ? { signal } : {}),
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. Double 503 caps at 2 total sends and passes through the second 503 untouched.
      mode = "always-503";
      calls = 0;
      const double503 = await handleAgyPassthrough(makeReq(), { config, draining: false });
      expect(double503.status).toBe(503);
      expect(await double503.text()).toBe('{"attempt":2}');
      expect(calls).toBe(2);

      // 2. x-should-retry: false prevents resend (1 send only).
      mode = "no-retry-header";
      calls = 0;
      const noRetry = await handleAgyPassthrough(makeReq(), { config, draining: false });
      expect(noRetry.status).toBe(503);
      expect(await noRetry.text()).toBe('{"error":"stop"}');
      expect(calls).toBe(1);

      // 3. Retry-After above RETRY_AFTER_CEILING_MS returns immediately without resending.
      mode = "long-retry-after";
      calls = 0;
      const tLong = Date.now();
      const longWait = await handleAgyPassthrough(makeReq(), { config, draining: false });
      expect(Date.now() - tLong).toBeLessThan(300);
      expect(longWait.status).toBe(503);
      expect(longWait.headers.get("retry-after")).toBe("120");
      expect(await longWait.text()).toBe('{"error":"wait"}');
      expect(calls).toBe(1);

      // 4. Retry-After within ceiling is honored before the single resend.
      mode = "short-retry-after";
      calls = 0;
      const tShort = Date.now();
      const shortWait = await handleAgyPassthrough(makeReq(), { config, draining: false });
      expect(Date.now() - tShort).toBeGreaterThanOrEqual(900);
      expect(shortWait.status).toBe(200);
      expect(await shortWait.text()).toBe('{"ok":true}');
      expect(calls).toBe(2);

      // 5. Client abort during 503 backoff returns 499 without a second send and keeps attempt 1's 503.
      mode = "abort-during-wait";
      calls = 0;
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 40);
      const tAbort = Date.now();
      const aborted = await handleAgyPassthrough(makeReq(abortController.signal), { config, draining: false });
      expect(Date.now() - tAbort).toBeLessThan(1_000);
      expect(aborted.status).toBe(499);
      expect(calls).toBe(1);
      const abortRow = getRequestLogEntries().at(-1);
      expect(abortRow?.status).toBe(499);
      expect(abortRow?.attempts).toHaveLength(1);
      expect(abortRow?.attempts?.[0]?.status).toBe(503);
      // The 503 body read before the backoff still names the class when the client leaves during the wait.
      expect(warnSpy.mock.calls.map(args => String(args[0])).some(line => line.includes("attempt=1 provider=google-antigravity")
        && line.includes("status=503 type=UNAVAILABLE") && line.includes("final=499"))).toBe(true);

      // 6. Non-503 5xx (500, 502) never resend on /agy.
      for (const non503 of ["status-500", "status-502"] as const) {
        mode = non503;
        calls = 0;
        const res = await handleAgyPassthrough(makeReq(), { config, draining: false });
        expect(res.status).toBe(non503 === "status-500" ? 500 : 502);
        await res.text();
        expect(calls).toBe(1);
      }

      // 7. An identity-encoded upstream 503 body records the provider's class on the row and in
      // the failure warning, while the client still receives the body unchanged.
      mode = "google-503";
      calls = 0;
      warnSpy.mockClear();
      const google = await handleAgyPassthrough(makeReq(), { config, draining: false });
      expect(google.status).toBe(503);
      expect(await google.text()).toBe(googleBody);
      expect(calls).toBe(2);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(getRequestLogEntries().at(-1)?.failureDetail).toEqual({ code: "provider_error", type: "UNAVAILABLE" });
      expect(warnSpy.mock.calls.map(args => String(args[0])).join("\n")).toContain("type=UNAVAILABLE");
    } finally {
      warnSpy.mockRestore();
      clearRequestLogsForTests();
      await upstream.stop(true);
    }
  });

  test("an /agy upload admitted before a drain finishes on the old hub instead of being refused", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response('{"candidates":[]}', { status: 200, headers: { "content-type": "application/json" } }),
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${upstream.port}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);

    let push: ((chunk: Uint8Array) => void) | undefined;
    let finish: (() => void) | undefined;
    const pendingBody = new ReadableStream<Uint8Array>({
      start(controller) {
        push = chunk => controller.enqueue(chunk);
        finish = () => controller.close();
      },
    });
    const req = new Request(`http://localhost/agy/v1internal:generateContent`, {
      method: "POST",
      headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
      body: pendingBody,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    let settled = false;
    const pending = handleAgyPassthrough(req, { config, draining: false }).finally(() => { settled = true; });
    try {
      // The turn is taken before the body read, so it is active while this upload is still open.
      push!(new TextEncoder().encode('{"project":"proj-shared",'));
      await waitForActiveTurns(1);
      expect(getActiveTurnCount()).toBe(1);
      beginShutdownDrain();
      expect(isDraining()).toBe(true);
      push!(new TextEncoder().encode('"request":{}}'));
      finish!();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"candidates":[]}');
      expect(getActiveTurnCount()).toBe(0);
    } finally {
      if (!settled) {
        finish?.();
        await pending.catch(() => undefined);
      }
      await upstream.stop(true);
    }
  });

  test("an /agy request that arrives during a drain is refused before its body is read", async () => {
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: { "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: "http://127.0.0.1:1", allowPrivateNetwork: true } },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    beginShutdownDrain();
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const req = new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
        body: '{"project":"proj-shared"}',
      });
      const res = await handleAgyPassthrough(req, { config, draining: false });
      expect(res.status).toBe(503);
      expect(getActiveTurnCount()).toBe(0);

      const marker = "[agy-passthrough] local refusal ";
      const line = warnSpy.mock.calls.map(call => String(call[0])).find(entry => entry.startsWith(marker));
      expect(line).toBeDefined();
      const detail = JSON.parse(line!.slice(marker.length)) as { request?: unknown; status?: unknown; reason?: unknown; stage?: unknown; elapsedMs?: unknown };
      expect(detail.status).toBe(503);
      expect(detail.reason).toBe("draining");
      expect(detail.stage).toBe("admission");
      expect(String(detail.request).startsWith("ocx-")).toBe(true);
      // The join key is on the refusal response, so an ingress record that keeps this header can match the hub line.
      expect(res.headers.get("x-opencodex-request-id")).toBe(String(detail.request));
      expect(typeof detail.elapsedMs).toBe("number");
      expect(line).not.toContain(hubKey);
      expect(line).not.toContain("synthetic-client-secret");
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("a stalled /agy upload hits the upload deadline, returns 408, and releases its turn", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response('{"candidates":[]}', { status: 200, headers: { "content-type": "application/json" } }),
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${upstream.port}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    setAgyUploadDeadlineMsForTests(250);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // This stream never sends a byte and never closes: only the deadline ends the read.
      const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) });
      const req = new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
        body: stalled,
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      const pending = handleAgyPassthrough(req, { config, draining: false });
      await waitForActiveTurns(1);
      expect(getActiveTurnCount()).toBe(1);
      const res = await pending;
      expect(res.status).toBe(408);
      expect(getActiveTurnCount()).toBe(0);
      const marker = "[agy-passthrough] local refusal ";
      const line = warnSpy.mock.calls.map(call => String(call[0])).find(entry => entry.startsWith(marker));
      expect(line).toBeDefined();
      const detail = JSON.parse(line!.slice(marker.length)) as {
        request?: unknown; reason?: unknown; stage?: unknown; bodyReadStartMs?: number | null; timeoutCause?: string;
      };
      expect(detail.reason).toBe("upload-timeout");
      // The turn was admitted before the body stalled, so the stage separates this from a drain refusal.
      expect(detail.stage).toBe("post-admission");
      expect(res.headers.get("x-opencodex-request-id")).toBe(String(detail.request));
      expect(detail.bodyReadStartMs).toEqual(expect.any(Number));
      expect(detail.timeoutCause).toBe("total");

      const occupied = await inboundBodyBudget.acquire(inboundBodyBudget.capacity(), new AbortController().signal);
      if (!occupied) throw new Error("could not reserve the body budget for the queue case");
      try {
        const queued = new Request(req.url, { method: "POST", headers: req.headers, body: '{"project":"proj-shared"}' });
        expect((await handleAgyPassthrough(queued, { config, draining: false })).status).toBe(408);
        const queuedLine = warnSpy.mock.calls.map(call => String(call[0])).findLast(entry => entry.startsWith(marker));
        expect(JSON.parse(queuedLine!.slice(marker.length))).toMatchObject({
          reason: "upload-timeout", bodyReadStartMs: null, timeoutCause: "queue",
        });
        expect(getActiveTurnCount()).toBe(0);
      } finally {
        occupied.release();
      }

      // The turn capacity is reusable right after the deadline refusal.
      const ok = new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
        body: '{"project":"proj-shared"}',
      });
      const okRes = await handleAgyPassthrough(ok, { config, draining: false });
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toBe('{"candidates":[]}');
    } finally {
      warnSpy.mockRestore();
      await upstream.stop(true);
    }
  });

  test("an upload past the concurrent-upload bound is refused before it takes a turn", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response('{"candidates":[]}', { status: 200, headers: { "content-type": "application/json" } }),
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${upstream.port}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    setAgyMaxConcurrentUploadsForTests(1);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    let finish: (() => void) | undefined;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) { finish = () => controller.close(); },
      pull: () => new Promise<void>(() => {}),
    });
    const held = new Request(`http://localhost/agy/v1internal:generateContent`, {
      method: "POST",
      headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
      body: stalled,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const heldPending = handleAgyPassthrough(held, { config, draining: false });
    try {
      await waitForActiveTurns(1);
      expect(getActiveTurnCount()).toBe(1);
      const refused = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
        body: '{"project":"proj-shared"}',
      }), { config, draining: false });
      expect(refused.status).toBe(503);
      // The refused upload took no turn, so the held one is still the only active turn.
      expect(getActiveTurnCount()).toBe(1);
      const line = warnSpy.mock.calls.map(call => String(call[0])).find(entry => entry.includes("[agy-passthrough] local refusal "));
      expect(line).toContain('"reason":"upload-capacity"');
    } finally {
      finish?.();
      const heldRes = await heldPending;
      await heldRes.text().catch(() => undefined);
      warnSpy.mockRestore();
      await upstream.stop(true);
    }
  });

  test("falls back to an alternate healthy same-project owner when pre-send refresh fails and tags RPC header timeout", async () => {
    expect(DEFAULT_AGY_RPC_HEADER_TIMEOUT_MS).toBe(30_000);
    const seenAuths: string[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seenAuths.push(req.headers.get("authorization") ?? "");
        return new Response('{"candidates":[]}', { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const [acctA, acctB] = getAccountSet("google-antigravity")!.accounts;
    await saveCredential("google-antigravity", {
      access: "expired-a-access",
      refresh: "",
      expires: 1,
      accountId: "acct-shared-a",
      projectId: "proj-shared",
    });
    expect(getAccountSet("google-antigravity")!.accounts.find(row => row.id === acctA!.id)?.credential.expires).toBe(1);
    recordPassiveAccountQuota("google-antigravity", acctB!.id, {
      updatedAt: Date.now(),
      customWindows: [{ label: "Gemini 5h", percent: 45, resetAt: Date.now() + 3_600_000 }],
    }, captureConfigGeneration(), antigravityLoginIdentity(acctB!.id, acctB!.credential!));

    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${upstream.port}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    clearRequestLogsForTests();
    try {
      const response = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
        body: '{"project":"proj-shared","model":"gemini-3-pro"}',
      }), { config, draining: false });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('{"candidates":[]}');
      expect(seenAuths).toEqual(["Bearer synthetic-b-access"]);
      expect(getRequestLogEntries().at(-1)?.affinity).toBe("detour");
    } finally {
      await upstream.stop(true);
    }
  });

  test("records pool seat release when an idle pinned session rebalances to a less-used owner", () => {
    clearPoolSeatReleases();
    bindNativeHarnessConfig({ port: 0, nativeHarnessOnly: true, providers: {} } as unknown as OcxConfig);
    const [acctA, acctB] = getAccountSet("google-antigravity")!.accounts;
    const gen = captureConfigGeneration();
    const t0 = Date.now();
    recordPassiveAccountQuota("google-antigravity", acctA!.id, {
      updatedAt: t0,
      customWindows: [{ label: "Gemini 5h", percent: 10, resetAt: t0 + 7_200_000 }],
    }, gen, antigravityLoginIdentity(acctA!.id, acctA!.credential!));
    recordPassiveAccountQuota("google-antigravity", acctB!.id, {
      updatedAt: t0,
      customWindows: [{ label: "Gemini 5h", percent: 50, resetAt: t0 + 7_200_000 }],
    }, gen, antigravityLoginIdentity(acctB!.id, acctB!.credential!));

    const first = chooseAgyAccount({
      project: "proj-shared",
      callerKey: "caller-1",
      mayRotate: false,
      session: "sess-rebalance-release",
    }, t0);
    expect(first).toEqual({ kind: "account", accountId: acctA!.id });

    recordPassiveAccountQuota("google-antigravity", acctA!.id, {
      updatedAt: t0,
      customWindows: [{ label: "Gemini 5h", percent: 80, resetAt: t0 + 7_200_000 }],
    }, gen, antigravityLoginIdentity(acctA!.id, acctA!.credential!));
    recordPassiveAccountQuota("google-antigravity", acctB!.id, {
      updatedAt: t0,
      customWindows: [{ label: "Gemini 5h", percent: 5, resetAt: t0 + 7_200_000 }],
    }, gen, antigravityLoginIdentity(acctB!.id, acctB!.credential!));

    const movedAt = t0 + 31 * 60_000;
    const second = chooseAgyAccount({
      project: "proj-shared",
      callerKey: "caller-1",
      mayRotate: false,
      session: "sess-rebalance-release",
    }, movedAt);
    expect(second).toEqual({ kind: "account", accountId: acctB!.id });
    expect(poolSeatReleaseAt(oauthAccountLogLabel(acctA!.id, "google-antigravity"), movedAt)).toBe(movedAt);
    clearPoolSeatReleases();
  });

  test("scanAgyBody single-pass model extraction flags duplicates, skips escaped quotes cleanly, and stays opt-in", () => {
    const enc = (value: string) => new TextEncoder().encode(value);
    const uuid = "12345678-1234-4abc-8def-1234567890ab";
    const single = enc(`{"project":"p1","request":{"labels":{"trajectory_id":"${uuid}"},"contents":[{"parts":[{"text":"escaped \\"quote\\" and trailing slash \\\\"}]}]},"model":"gemini-3-pro"}`);
    expect(scanAgyBody(single, "/v1internal:generateContent")).toEqual({ project: "p1", session: uuid });
    expect(scanAgyBody(single, "/v1internal:generateContent", { extractModel: true })).toEqual({
      project: "p1",
      session: uuid,
      model: "gemini-3-pro",
    });

    const dup = enc(`{"model":"gemini-3-pro","project":"p1","request":{"labels":{"trajectory_id":"${uuid}"},"contents":[{"parts":[{"text":"${"x".repeat(4096)}"}]}]},"model":"gemini-3-flash"}`);
    expect(scanAgyBody(dup, "/v1internal:streamGenerateContent", { extractModel: true })).toEqual({
      project: "p1",
      session: uuid,
      duplicateModel: true,
    });

    const truncated = enc('{"project":"p1","model":"gemini-3-pro"');
    expect(scanAgyBody(truncated, "/v1internal:generateContent", { extractModel: true })).toEqual({ project: "p1" });
  });

  test("small non-generation RPCs bypass upload-capacity starvation while bulk uploads remain capped", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response('{"cloudaicompanionProject":"proj-shared"}', { status: 200, headers: { "content-type": "application/json" } }),
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${upstream.port}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    setAgyMaxConcurrentUploadsForTests(1);
    let finish: (() => void) | undefined;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) { finish = () => controller.close(); },
      pull: () => new Promise<void>(() => {}),
    });
    const heldPending = handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:generateContent`, {
      method: "POST",
      headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
      body: stalled,
      duplex: "half",
    } as RequestInit & { duplex: "half" }), { config, draining: false });
    try {
      await waitForActiveTurns(1);
      const rpcBody = "{}";
      const rpcRes = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey,
          "user-agent": agyAgent,
          authorization: "Bearer synthetic-client-secret",
          "content-type": "application/json",
          "content-length": String(rpcBody.length),
        },
        body: rpcBody,
      }), { config, draining: false });
      expect(rpcRes.status).toBe(200);
      expect(await rpcRes.json()).toEqual({ cloudaicompanionProject: "proj-shared" });

      const bulkOverflow = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer synthetic-client-secret", "content-type": "application/json" },
        body: '{"project":"proj-shared"}',
      }), { config, draining: false });
      expect(bulkOverflow.status).toBe(503);

      const gzippedRpc = gzipSync("{}");
      const compressedRpcOverflow = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey,
          "user-agent": agyAgent,
          authorization: "Bearer synthetic-client-secret",
          "content-type": "application/json",
          "content-length": String(gzippedRpc.byteLength),
          [RELAY_BODY_ENCODING_HEADER]: "gzip",
        },
        body: gzippedRpc,
      }), { config, draining: false });
      expect(compressedRpcOverflow.status).toBe(503);

      const declaredOversized = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey,
          "user-agent": agyAgent,
          authorization: "Bearer synthetic-client-secret",
          "content-type": "application/json",
          "content-length": "50000000",
        },
        body: "{}",
      }), { config, draining: false });
      expect(declaredOversized.status).toBe(413);
    } finally {
      finish?.();
      const heldRes = await heldPending;
      await heldRes.text().catch(() => undefined);
      await upstream.stop(true);
    }
  });

  test("decodes X-OpenCodex-Relay-Encoding gzip and zstd on /agy and enforces relay encoding boundaries", async () => {
    const seen: Array<{ lengthHeader: string | null; relayHeader: string | null; body: string }> = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push({
          lengthHeader: req.headers.get("content-length"),
          relayHeader: req.headers.get(RELAY_BODY_ENCODING_HEADER),
          body: await req.text(),
        });
        return new Response('{"candidates":[]}', { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: `http://127.0.0.1:${upstream.port}`, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    try {
      const payload = JSON.stringify({
        project: "proj-shared",
        request: { contents: [{ role: "user", parts: [{ text: "hello ".repeat(6000) }] }] },
      });
      const gzipped = gzipSync(payload);
      const gzRes = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey,
          "user-agent": agyAgent,
          authorization: "Bearer synthetic-client-secret",
          "content-type": "application/json",
          "content-length": String(gzipped.byteLength),
          [RELAY_BODY_ENCODING_HEADER]: "gzip",
        },
        body: gzipped,
      }), { config, draining: false });
      expect(gzRes.status).toBe(200);

      const zstded = zstdCompressSync(payload);
      const zstRes = await handleAgyPassthrough(new Request(`http://localhost/agy/v1internal:generateContent`, {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey,
          "user-agent": agyAgent,
          authorization: "Bearer synthetic-client-secret",
          "content-type": "application/json",
          "content-length": String(zstded.byteLength),
          [RELAY_BODY_ENCODING_HEADER]: "zstd",
        },
        body: zstded,
      }), { config, draining: false });
      expect(zstRes.status).toBe(200);

      expect(seen).toEqual([
        { lengthHeader: String(Buffer.byteLength(payload)), relayHeader: null, body: payload },
        { lengthHeader: String(Buffer.byteLength(payload)), relayHeader: null, body: payload },
      ]);

      // Boundary checks: conflict with Content-Encoding -> 400; unsupported -> 415; invalid bytes -> 400; overflow -> 413.
      const rawSmall = new Uint8Array([1, 2, 3]);
      expect(await decodeRelayTransportBody(new Request("http://localhost/agy", {
        method: "POST",
        headers: { "content-encoding": "gzip", [RELAY_BODY_ENCODING_HEADER]: "gzip" },
      }), rawSmall, 1024)).toMatchObject({ ok: false, status: 400, reason: "relay-encoding-conflict" });

      expect(await decodeRelayTransportBody(new Request("http://localhost/agy", {
        method: "POST",
        headers: { [RELAY_BODY_ENCODING_HEADER]: "br" },
      }), rawSmall, 1024)).toMatchObject({ ok: false, status: 415, reason: "unsupported-relay-encoding" });

      expect(await decodeRelayTransportBody(new Request("http://localhost/agy", {
        method: "POST",
        headers: { [RELAY_BODY_ENCODING_HEADER]: "gzip" },
      }), rawSmall, 1024)).toMatchObject({ ok: false, status: 400, reason: "invalid-relay-encoding" });

      const bigPlain = new Uint8Array(4096).fill(0x61);
      const overRes = await decodeRelayTransportBody(new Request("http://localhost/agy", {
        method: "POST",
        headers: { [RELAY_BODY_ENCODING_HEADER]: "gzip" },
      }), new Uint8Array(gzipSync(bigPlain)), 512);
      expect(overRes).toMatchObject({ ok: false, status: 413, reason: "body-too-large" });
    } finally {
      await upstream.stop(true);
    }
  });

  test("cold streamGenerateContent 503 failover rebinds the session onto the succeeding owner so Turn 2 keeps its cache", async () => {
    clearRequestLogsForTests();
    const seenAuths: string[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seenAuths.push(req.headers.get("authorization") ?? "");
        if (seenAuths.length === 1) {
          return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", usageMetadata: { promptTokenCount: 16_000, cachedContentTokenCount: 0, candidatesTokenCount: 20 } } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const payload = JSON.stringify({
        project: "proj-shared",
        model: "gemini-3.8-flash",
        request: { labels: { trajectory_id: "77777777-7777-4777-8777-777777777777" } },
      });
      const sendTurn = () => handleAgyPassthrough(new Request("http://localhost/agy/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer cold-503-rebind", "content-type": "application/json" },
        body: payload,
      }), { config, draining: false });

      const t1 = await sendTurn();
      expect(t1.status).toBe(200);
      await t1.text();
      await Bun.sleep(3);
      const t2 = await sendTurn();
      expect(t2.status).toBe(200);
      await t2.text();

      expect(seenAuths).toHaveLength(3);
      expect(seenAuths[1]).not.toBe(seenAuths[0]);
      // Turn 2 must stay on the fallback seat that warmed the cache on Turn 1, never bounce back to seenAuths[0].
      expect(seenAuths[2]).toBe(seenAuths[1]);
    } finally {
      warnSpy.mockRestore();
      await upstream.stop(true);
    }
  });

  test("warm streamGenerateContent short transient 429 detour and return home report pool_transient_detour", async () => {
    clearRequestLogsForTests();
    clearPoolSeatReleases();
    const seenAuths: string[] = [];
    const outcomes: string[] = [];
    const infoSpy = spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.includes("event=prompt_cache.outcome")) outcomes.push(line);
    });
    let phase: "warm" | "cooldown" | "recovered" = "warm";
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const auth = req.headers.get("authorization") ?? "";
        seenAuths.push(auth);
        if (phase === "cooldown" && auth === seenAuths[0]) {
          return new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limit exceeded; retry shortly" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "2" },
          });
        }
        return new Response(
          `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", usageMetadata: { promptTokenCount: 20_000, cachedContentTokenCount: 16_000, candidatesTokenCount: 25 } } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const payload = JSON.stringify({
        project: "proj-shared",
        model: "gemini-3.8-flash",
        request: { labels: { trajectory_id: "88888888-8888-4888-8888-888888888888" } },
      });
      const sendTurn = () => handleAgyPassthrough(new Request("http://localhost/agy/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer warm-detour-return", "content-type": "application/json" },
        body: payload,
      }), { config, draining: false });

      const t1 = await sendTurn();
      expect(t1.status).toBe(200);
      await t1.text();
      await Bun.sleep(3);

      phase = "cooldown";
      const t2 = await sendTurn(); // Hits short 429 on seat A (upstream)
      expect(t2.status).toBe(429);
      await t2.text();
      await Bun.sleep(3);

      const t3 = await sendTurn(); // Detours to seat B
      expect(t3.status).toBe(200);
      await t3.text();
      await Bun.sleep(3);

      // Clear short cooldown so Turn 4 returns home to seat A.
      clearGenericFailoverHealth("google-antigravity");
      phase = "recovered";
      const t4 = await sendTurn();
      expect(t4.status).toBe(200);
      await t4.text();

      expect(seenAuths).toHaveLength(4);
      expect(seenAuths[2]).not.toBe(seenAuths[0]);
      expect(seenAuths[3]).toBe(seenAuths[0]);
      expect(outcomes.filter(line => line.includes("succeeded=true"))).toHaveLength(3);
      const [warmLine, detourLine, returnLine] = outcomes.filter(line => line.includes("succeeded=true"));
      expect(warmLine).toContain("reuse_expectation=fill");
      expect(detourLine).toContain("reuse_expectation=moved");
      expect(detourLine).toContain("account_move_cause=pool_transient_detour");
      expect(returnLine).toContain("reuse_expectation=moved");
      expect(returnLine).toContain("account_move_cause=pool_transient_detour");
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      await upstream.stop(true);
    }
  });

  test("30m-24h expired agy pin stays put when all project owners are cooling", () => {
    bindNativeHarnessConfig({ port: 0, nativeHarnessOnly: true, providers: {} } as unknown as OcxConfig);
    const [acctA, acctB] = getAccountSet("google-antigravity")!.accounts;
    const t0 = Date.now();
    const session = "99999999-9999-4999-8999-999999999999";
    const first = chooseAgyAccount({ project: "proj-shared", callerKey: "k1", mayRotate: false, session, model: "gemini-3.8-flash" }, t0);
    expect(first.kind).toBe("account");
    const chosenId = (first as { kind: "account"; accountId: string }).accountId;
    const otherId = chosenId === acctA!.id ? acctB!.id : acctA!.id;
    const tExpired = t0 + AGY_CACHE_LIFETIME_MS + 10_000;
    const poolConfig = { port: 0, nativeHarnessOnly: true, providers: { "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: "https://example.test" } } } as unknown as OcxConfig;
    rotateGenericOAuthAccountOn429(poolConfig, "google-antigravity", chosenId, "30", tExpired, "gemini-3.8-flash", false);
    rotateGenericOAuthAccountOn429(poolConfig, "google-antigravity", otherId, "30", tExpired, "gemini-3.8-flash", false);
    const second = chooseAgyAccount({ project: "proj-shared", callerKey: "k1", mayRotate: false, session, model: "gemini-3.8-flash" }, tExpired);
    expect(second).toEqual({ kind: "account", accountId: chosenId });
  });

  test("cold refresh failure followed by pre-header 503 failover rebinds sessionAffinity to C so Turn 2 stays on C", async () => {
    clearRequestLogsForTests();
    const originalFetch = globalThis.fetch;
    await saveCredential("google-antigravity", {
      access: "synthetic-c-access",
      refresh: "synthetic-c-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-shared-c",
      projectId: "proj-shared",
    });
    const accounts = getAccountSet("google-antigravity")!.accounts;
    const acctA = accounts.find(row => row.credential.accountId === "acct-shared-a")!;
    const acctB = accounts.find(row => row.credential.accountId === "acct-shared-b")!;
    const acctC = accounts.find(row => row.credential.accountId === "acct-shared-c")!;
    const now = Date.now();
    await saveCredential("google-antigravity", {
      access: "synthetic-a-expired",
      refresh: "synthetic-a-refresh",
      expires: now - 60_000,
      accountId: "acct-shared-a",
      projectId: "proj-shared",
    });
    const latestA = getAccountSet("google-antigravity")!.accounts.find(row => row.id === acctA.id)!;

    globalThis.fetch = (async () => {
      throw new Error("simulated refresh rejection for acct-a");
    }) as unknown as typeof fetch;

    const seenAuths: string[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const auth = req.headers.get("authorization") ?? "";
        seenAuths.push(auth);
        if (auth === "Bearer synthetic-b-access") {
          return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", usageMetadata: { promptTokenCount: 18_000, cachedContentTokenCount: 0, candidatesTokenCount: 20 } } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const gen = captureConfigGeneration();
    recordPassiveAccountQuota("google-antigravity", acctA.id, { updatedAt: now, customWindows: [{ label: "Gemini 5h", percent: 10, resetAt: now + 3_600_000 }] }, gen, antigravityLoginIdentity(latestA.id, latestA.credential)!);
    recordPassiveAccountQuota("google-antigravity", acctB.id, { updatedAt: now, customWindows: [{ label: "Gemini 5h", percent: 20, resetAt: now + 3_600_000 }] }, gen, antigravityLoginIdentity(acctB.id, acctB.credential)!);
    recordPassiveAccountQuota("google-antigravity", acctC.id, { updatedAt: now, customWindows: [{ label: "Gemini 5h", percent: 30, resetAt: now + 3_600_000 }] }, gen, antigravityLoginIdentity(acctC.id, acctC.credential)!);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const payload = JSON.stringify({
        project: "proj-shared",
        model: "gemini-3.8-flash",
        request: { labels: { trajectory_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } },
      });
      const sendTurn = () => handleAgyPassthrough(new Request("http://localhost/agy/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer cold-refresh-503", "content-type": "application/json" },
        body: payload,
      }), { config, draining: false });

      const t1 = await sendTurn();
      expect(t1.status).toBe(200);
      await t1.text();
      await Bun.sleep(3);

      const t2 = await sendTurn();
      expect(t2.status).toBe(200);
      await t2.text();

      expect(seenAuths).toEqual([
        "Bearer synthetic-b-access",
        "Bearer synthetic-c-access",
        "Bearer synthetic-c-access",
      ]);
    } finally {
      warnSpy.mockRestore();
      globalThis.fetch = originalFetch;
      await upstream.stop(true);
    }
  });

  test("failed warm detour does not overwrite prior 2xx detour provenance on return home", async () => {
    clearRequestLogsForTests();
    clearPoolSeatReleases();
    await saveCredential("google-antigravity", {
      access: "synthetic-c-access",
      refresh: "synthetic-c-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acct-shared-c",
      projectId: "proj-shared",
    });
    const accounts = getAccountSet("google-antigravity")!.accounts;
    const acctA = accounts.find(row => row.credential.accountId === "acct-shared-a")!;
    const acctB = accounts.find(row => row.credential.accountId === "acct-shared-b")!;
    const acctC = accounts.find(row => row.credential.accountId === "acct-shared-c")!;
    const now = Date.now();
    const outcomes: string[] = [];
    const infoSpy = spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.includes("event=prompt_cache.outcome")) outcomes.push(line);
    });
    const seenAuths: string[] = [];
    let mode: "warm" | "cool-a" | "fail-c" | "return-home" = "warm";
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const auth = req.headers.get("authorization") ?? "";
        seenAuths.push(auth);
        if (mode === "cool-a" && auth === "Bearer synthetic-a-access") {
          return new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limit exceeded; retry shortly" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "3" },
          });
        }
        if (mode === "fail-c" && auth === "Bearer synthetic-c-access") {
          return new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limit exceeded; retry shortly" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "3" },
          });
        }
        return new Response(
          `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", usageMetadata: { promptTokenCount: 20_000, cachedContentTokenCount: 16_000, candidatesTokenCount: 25 } } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      apiKeys: [fixtureKey()],
      nativeHarnessOnly: true,
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true },
      },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const gen = captureConfigGeneration();
    recordPassiveAccountQuota("google-antigravity", acctA.id, { updatedAt: now, customWindows: [{ label: "Gemini 5h", percent: 5, resetAt: now + 3_600_000 }] }, gen, antigravityLoginIdentity(acctA.id, acctA.credential)!);
    recordPassiveAccountQuota("google-antigravity", acctB.id, { updatedAt: now, customWindows: [{ label: "Gemini 5h", percent: 15, resetAt: now + 3_600_000 }] }, gen, antigravityLoginIdentity(acctB.id, acctB.credential)!);
    recordPassiveAccountQuota("google-antigravity", acctC.id, { updatedAt: now, customWindows: [{ label: "Gemini 5h", percent: 25, resetAt: now + 3_600_000 }] }, gen, antigravityLoginIdentity(acctC.id, acctC.credential)!);
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const payload = JSON.stringify({
        project: "proj-shared",
        model: "gemini-3.8-flash",
        request: { labels: { trajectory_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } },
      });
      const sendTurn = () => handleAgyPassthrough(new Request("http://localhost/agy/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer warm-detour-preserve", "content-type": "application/json" },
        body: payload,
      }), { config, draining: false });

      const t1 = await sendTurn(); // Turn 1 warms A
      expect(t1.status).toBe(200);
      await t1.text();
      await Bun.sleep(3);

      mode = "cool-a";
      const t2 = await sendTurn(); // Turn 2 transiently cools A
      expect(t2.status).toBe(429);
      await t2.text();
      await Bun.sleep(3);
      const t3 = await sendTurn(); // Turn 3 succeeds on detour B -> establishes { A, B }
      expect(t3.status).toBe(200);
      await t3.text();
      await Bun.sleep(3);

      // Cool B momentarily too, so Turn 4 detours to C which fails 429 (non-2xx): must NOT overwrite { A, B }!
      rotateGenericOAuthAccountOn429(config, "google-antigravity", acctB.id, "5", Date.now(), "gemini-3.8-flash", false);
      mode = "fail-c";
      const t4 = await sendTurn();
      expect(t4.status).toBe(429);
      await t4.text();
      await Bun.sleep(3);

      // A recovers -> Turn 5 returns home to A with pool_transient_detour provenance intact (matching Turn 3 on B!).
      clearGenericFailoverHealth("google-antigravity");
      mode = "return-home";
      const t5 = await sendTurn();
      expect(t5.status).toBe(200);
      await t5.text();

      const successLines = outcomes.filter(line => line.includes("succeeded=true"));
      expect(successLines).toHaveLength(3);
      expect(seenAuths[seenAuths.length - 1]).toBe("Bearer synthetic-a-access");
      expect(successLines[2]).toContain("reuse_expectation=moved");
      expect(successLines[2]).toContain("account_move_cause=pool_transient_detour");
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      await upstream.stop(true);
    }
  });

  const seedDetourThreeSeatFixture = async (
    onFetch: (req: Request, auth: string) => Response | Promise<Response>,
  ) => {
    clearRequestLogsForTests();
    clearPoolSeatReleases();
    await saveCredential("google-antigravity", {
      access: "synthetic-c-access", refresh: "synthetic-c-refresh",
      expires: Date.now() + 3_600_000, accountId: "acct-shared-c", projectId: "proj-shared",
    });
    const accounts = getAccountSet("google-antigravity")!.accounts;
    const acctA = accounts.find(row => row.credential.accountId === "acct-shared-a")!;
    const acctB = accounts.find(row => row.credential.accountId === "acct-shared-b")!;
    const acctC = accounts.find(row => row.credential.accountId === "acct-shared-c")!;
    const upstream = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: req => onFetch(req, req.headers.get("authorization") ?? ""),
    });
    const config: OcxConfig = {
      port: 0, defaultProvider: "google-antigravity", apiKeys: [fixtureKey()], nativeHarnessOnly: true,
      providers: { "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true } },
    };
    saveConfig(config);
    bindNativeHarnessConfig(config);
    const seedQuotas = (at: number) => {
      const gen = captureConfigGeneration();
      recordPassiveAccountQuota("google-antigravity", acctA.id, { updatedAt: at, customWindows: [{ label: "Gemini 5h", percent: 5, resetAt: at + 3_600_000 }] }, gen, antigravityLoginIdentity(acctA.id, acctA.credential)!);
      recordPassiveAccountQuota("google-antigravity", acctB.id, { updatedAt: at, customWindows: [{ label: "Gemini 5h", percent: 15, resetAt: at + 3_600_000 }] }, gen, antigravityLoginIdentity(acctB.id, acctB.credential)!);
      recordPassiveAccountQuota("google-antigravity", acctC.id, { updatedAt: at, customWindows: [{ label: "Gemini 5h", percent: 25, resetAt: at + 3_600_000 }] }, gen, antigravityLoginIdentity(acctC.id, acctC.credential)!);
    };
    seedQuotas(Date.now());
    const sseOk = () => new Response(
      `data: ${JSON.stringify({ response: { modelVersion: "gemini-3.8-flash", usageMetadata: { promptTokenCount: 20_000, cachedContentTokenCount: 16_000, candidatesTokenCount: 25 } } })}\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const rate429 = (retryAfter: string) => new Response(
      JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limit exceeded; retry shortly" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": retryAfter } },
    );
    const sendTurn = (session: string, bearer: string) => handleAgyPassthrough(new Request("http://localhost/agy/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ project: "proj-shared", model: "gemini-3.8-flash", request: { labels: { trajectory_id: session } } }),
    }), { config, draining: false });
    return { acctA, acctB, acctC, upstream, config, seedQuotas, sseOk, rate429, sendTurn };
  };

  test("503 return-home clears stale detourByDigest and deferred fallback/consume leaves pins and provenance intact on error", async () => {
    let mode: "warm" | "cool-a" | "detour-c-503-home" = "warm";
    const seenAuths: string[] = [];
    const fx = await seedDetourThreeSeatFixture((_, auth) => {
      seenAuths.push(auth);
      if (mode === "cool-a" && auth === "Bearer synthetic-a-access") return fx.rate429("30");
      if (mode === "detour-c-503-home" && auth === "Bearer synthetic-c-access") {
        clearGenericFailoverHealth("google-antigravity");
        return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', { status: 503, headers: { "content-type": "application/json" } });
      }
      return fx.sseOk();
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const session = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const t1 = await fx.sendTurn(session, "detour-503-home"); expect(t1.status).toBe(200); await t1.text(); await Bun.sleep(3);
      mode = "cool-a";
      const t2 = await fx.sendTurn(session, "detour-503-home"); expect(t2.status).toBe(429); await t2.text(); await Bun.sleep(3);
      const t3 = await fx.sendTurn(session, "detour-503-home"); expect(t3.status).toBe(200); await t3.text(); await Bun.sleep(3);

      // pool-exhausted must NOT wipe { A, B } before an alternate account is confirmed.
      const coldExhaustNow = Date.now() + AGY_CACHE_LIFETIME_MS + 10_000;
      rotateGenericOAuthAccountOn429(fx.config, "google-antigravity", fx.acctA.id, "30", coldExhaustNow, "gemini-3.8-flash", false);
      rotateGenericOAuthAccountOn429(fx.config, "google-antigravity", fx.acctB.id, "30", coldExhaustNow, "gemini-3.8-flash", false);
      rotateGenericOAuthAccountOn429(fx.config, "google-antigravity", fx.acctC.id, "30", coldExhaustNow, "gemini-3.8-flash", false);
      expect(chooseAgyAccount({ project: undefined, callerKey: "k-exhaust", mayRotate: true, session, model: "gemini-3.8-flash" }, coldExhaustNow))
        .toEqual({ kind: "pool-exhausted", retryAfterSeconds: expect.any(Number) });
      clearGenericFailoverHealth("google-antigravity");
      let keptAfterExhaust: Record<string, unknown> = {};
      expect(chooseAgyAccount({
        project: "proj-shared", callerKey: "k-exhaust-check", mayRotate: false, session, model: "gemini-3.8-flash",
        onDecision: meta => { keptAfterExhaust = { ...meta }; },
      }, Date.now())).toEqual({ kind: "account", accountId: fx.acctA.id });
      expect(keptAfterExhaust.returnedFromDetourAccountId).toBe(fx.acctB.id);

      // Turn 4 detours to C, hits 503, retries 200 home on A -> must clear stale { A, B }.
      clearGenericFailoverHealth("google-antigravity");
      rotateGenericOAuthAccountOn429(fx.config, "google-antigravity", fx.acctA.id, "30", Date.now(), "gemini-3.8-flash", false);
      rotateGenericOAuthAccountOn429(fx.config, "google-antigravity", fx.acctB.id, "30", Date.now(), "gemini-3.8-flash", false);
      mode = "detour-c-503-home";
      const t4 = await fx.sendTurn(session, "detour-503-home"); expect(t4.status).toBe(200); await t4.text();
      expect(seenAuths.slice(-2)).toEqual(["Bearer synthetic-c-access", "Bearer synthetic-a-access"]);

      let decisionAfterReturn: Record<string, unknown> = {};
      expect(chooseAgyAccount({
        project: "proj-shared", callerKey: "k-check", mayRotate: false, session, model: "gemini-3.8-flash",
        onDecision: meta => { decisionAfterReturn = { ...meta }; },
      }, Date.now())).toEqual({ kind: "account", accountId: fx.acctA.id });
      expect(decisionAfterReturn.returnedFromDetourAccountId).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
      await fx.upstream.stop(true);
    }
  });

  test("warm pin refresh failure off returnedFromDetourAccount=B uses B->C move provenance while deferred 429 fallback preserves A pin & {A,B}", async () => {
    const originalFetch = globalThis.fetch;
    const outcomes: string[] = [];
    const infoSpy = spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.includes("event=prompt_cache.outcome")) outcomes.push(line);
    });
    let mode: "warm" | "cool-a" | "fail-c-429" | "ok" = "warm";
    const fx = await seedDetourThreeSeatFixture((_, auth) => {
      if (mode === "cool-a" && auth === "Bearer synthetic-a-access") return fx.rate429("3");
      if (mode === "fail-c-429" && auth === "Bearer synthetic-a-access") {
        return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', { status: 503, headers: { "content-type": "application/json" } });
      }
      if (mode === "fail-c-429" && auth === "Bearer synthetic-c-access") return fx.rate429("10");
      return fx.sseOk();
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const session = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const t1 = await fx.sendTurn(session, "refresh-return-from-b"); expect(t1.status).toBe(200); await t1.text(); await Bun.sleep(3);
      mode = "cool-a";
      const t2 = await fx.sendTurn(session, "refresh-return-from-b"); expect(t2.status).toBe(429); await t2.text(); await Bun.sleep(3);
      const t3 = await fx.sendTurn(session, "refresh-return-from-b"); expect(t3.status).toBe(200); await t3.text(); await Bun.sleep(3);

      // Cold/post-cooldown 503 on A with fallback to C failing 429: deferring rebind keeps session on A and { A, B } intact.
      const realNow = Date.now;
      const coldNow = realNow() + AGY_CACHE_LIFETIME_MS + 10_000;
      Date.now = () => coldNow;
      try {
        clearGenericFailoverHealth("google-antigravity");
        fx.seedQuotas(coldNow);
        rotateGenericOAuthAccountOn429(fx.config, "google-antigravity", fx.acctB.id, "30", coldNow, "gemini-3.8-flash", false);
        mode = "fail-c-429";
        const tFailed = await fx.sendTurn(session, "refresh-return-from-b"); expect(tFailed.status).toBe(429); await tFailed.text();
      } finally { Date.now = realNow; }

      clearGenericFailoverHealth("google-antigravity");
      let preservedDecision: Record<string, unknown> = {};
      expect(chooseAgyAccount({
        project: "proj-shared", callerKey: "k-preserve", mayRotate: false, session, model: "gemini-3.8-flash",
        onDecision: meta => { preservedDecision = { ...meta }; },
      }, Date.now())).toEqual({ kind: "account", accountId: fx.acctA.id });
      expect(preservedDecision.returnedFromDetourAccountId).toBe(fx.acctB.id);

      // WarmPinned + returnedFromDetourAccountId=B refresh failure falls back to C (200) -> attributes B->C pool_transient_detour.
      await saveCredential("google-antigravity", {
        access: "synthetic-a-expired", refresh: "synthetic-a-refresh", expires: Date.now() - 60_000,
        accountId: "acct-shared-a", projectId: "proj-shared",
      });
      globalThis.fetch = (async () => { throw new Error("simulated refresh rejection for acct-a"); }) as unknown as typeof fetch;
      rotateGenericOAuthAccountOn429(fx.config, "google-antigravity", fx.acctB.id, "30", Date.now(), "gemini-3.8-flash", false);
      mode = "ok";
      const t4 = await fx.sendTurn(session, "refresh-return-from-b"); expect(t4.status).toBe(200); await t4.text();

      const successLines = outcomes.filter(line => line.includes("succeeded=true"));
      expect(successLines).toHaveLength(3);
      expect(successLines[2]).toContain("reuse_expectation=moved");
      expect(successLines[2]).toContain("account_move_cause=pool_transient_detour");
      expect(successLines[2]).toContain(`account=${oauthAccountLogLabel(fx.acctC.id, "google-antigravity")}`);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      globalThis.fetch = originalFetch;
      await fx.upstream.stop(true);
    }
  });

  test("warm large-context session waits out short transient cooldown on its warm seat instead of detouring", async () => {
    let cooldownSec = "1";
    const seenAuths: string[] = [];
    const fx = await seedDetourThreeSeatFixture((_, auth) => {
      seenAuths.push(auth);
      if (cooldownSec && auth === "Bearer synthetic-a-access") return fx.rate429(cooldownSec);
      return fx.sseOk();
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const session = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const largeBody = JSON.stringify({
        project: "proj-shared",
        model: "gemini-3.8-flash",
        request: {
          labels: { trajectory_id: session },
          contents: [{ role: "user", parts: [{ text: "x".repeat(110_000) }] }],
        },
      });
      const sendLarge = () => handleAgyPassthrough(new Request("http://localhost/agy/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { "x-opencodex-api-key": hubKey, "user-agent": agyAgent, authorization: "Bearer warm-wait", "content-type": "application/json" },
        body: largeBody,
      }), { config: fx.config, draining: false });

      // Turn 1 pins warm onto acctA.
      cooldownSec = "";
      const t1 = await sendLarge();
      expect(t1.status).toBe(200);
      await t1.text();
      await Bun.sleep(3);

      // Turn 2 gets a 1s transient 429 on acctA; cooldown expires on recovery check for Turn 3.
      cooldownSec = "1";
      const t2 = await sendLarge();
      expect(t2.status).toBe(429);
      await t2.text();

      cooldownSec = "";
      // Turn 3 arrives while acctA is inside its 1s transient cooldown: hub waits briefly and keeps acctA!
      const t3 = await sendLarge();
      expect(t3.status).toBe(200);
      await t3.text();
      expect(seenAuths).toEqual([
        "Bearer synthetic-a-access",
        "Bearer synthetic-a-access",
        "Bearer synthetic-a-access",
      ]);

      // Long cooldown (> 12s) still detours immediately to acctB without waiting 20s.
      cooldownSec = "20";
      const t4 = await sendLarge();
      expect(t4.status).toBe(429);
      await t4.text();
      const started = Date.now();
      const t5 = await sendLarge();
      expect(t5.status).toBe(200);
      await t5.text();
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(seenAuths.at(-1)).toBe("Bearer synthetic-b-access");
    } finally {
      warnSpy.mockRestore();
      await fx.upstream.stop(true);
    }
  });
});
