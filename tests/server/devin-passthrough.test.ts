import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getRequestLogEntries } from "../../src/server/request-log";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { saveConfig } from "../../src/config";
import { clearGenericFailoverHealth } from "../../src/oauth/generic-account-failover";
import { listAccounts, saveCredential, setAccountPaused } from "../../src/oauth/store";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import {
  isAllowedDevinRpcPath,
  resetDevinAccountState,
  resolveDevinPassthroughBaseUrl,
  rewriteDevinProtoCredentials,
} from "../../src/server/devin-passthrough";
import { encodeMessage, encodeString, encodeVarintField, frameConnectStream, iterFields, parseConnectFrames } from "../../src/adapters/devin/cloud-direct/wire";
import type { OcxConfig } from "../../src/types";
import { abortAndReleaseAllTurns, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Captured = { path: string; headers: Headers; bytes: Buffer };
const hubKey = `ocx_data_${"d".repeat(40)}`;
const hubKeyHeader = { "x-opencodex-api-key": hubKey };

function buildSampleProto(apiKey: string, userJwt?: string): Buffer {
  const metaParts = [
    encodeString(1, "devin-cli"),
    encodeString(2, "3000.14.30821"),
    encodeString(3, apiKey),
    encodeString(4, "en"),
  ];
  if (userJwt) metaParts.push(encodeString(21, userJwt));
  return Buffer.concat([
    encodeMessage(1, Buffer.concat(metaParts)),
    encodeString(2, "prompt-body-intact"),
    encodeVarintField(7, 42),
  ]);
}

function buildConnectEosFrame(payload: Record<string, unknown>): Buffer {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const hdr = Buffer.alloc(5);
  hdr[0] = 0x02;
  hdr.writeUInt32BE(raw.length, 1);
  return Buffer.concat([hdr, raw]);
}

function extractMetadataStrings(proto: Buffer): Map<number, string> {
  const result = new Map<number, string>();
  for (const field of iterFields(proto)) {
    if (field.num === 1 && field.wire === 2 && Buffer.isBuffer(field.value)) {
      for (const mf of iterFields(field.value)) {
        if (mf.wire === 2 && Buffer.isBuffer(mf.value)) {
          result.set(mf.num, mf.value.toString("utf8"));
        }
      }
    }
  }
  return result;
}

describe("devin pass-through public HTTP lane", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let savedApiToken: string | undefined;
  let release: (() => void) | undefined;
  let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;
  let upstream: ReturnType<typeof Bun.serve> | undefined;
  let calls: Captured[];
  let reply: (captured: Captured) => Response;

  beforeEach(async () => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    savedApiToken = process.env.OPENCODEX_API_AUTH_TOKEN;
    home = mkdtempSync(join(tmpdir(), "ocx-devin-passthrough-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    process.env.OPENCODEX_API_AUTH_TOKEN = hubKey;
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    release = acquireOwnedSpendHome();
    calls = [];
    reply = () => new Response(Buffer.from([0x0a, 0x02, 0x6f, 0x6b]), {
      status: 200,
      headers: { "content-type": "application/proto" },
    });
    clearGenericFailoverHealth();
    clearPoolRotationState();
    resetDevinAccountState();

    await saveCredential("devin", {
      access: "devin-session-token$pool-one.jwt.sig",
      refresh: "devin-session-token$pool-one.jwt.sig",
      expires: Number.MAX_SAFE_INTEGER,
      accountId: "devin-one",
      email: "one@example.com",
    });
    await saveCredential("devin", {
      access: "devin-session-token$pool-two.jwt.sig",
      refresh: "devin-session-token$pool-two.jwt.sig",
      expires: Number.MAX_SAFE_INTEGER,
      accountId: "devin-two",
      email: "two@example.com",
    });

    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const captured = { path: url.pathname, headers: req.headers, bytes: Buffer.from(await req.arrayBuffer()) };
        calls.push(captured);
        return reply(captured);
      },
    });

    const config = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "devin",
      providers: {
        devin: { adapter: "devin", authMode: "oauth", baseUrl: upstream.url.origin, allowPrivateNetwork: true, liveModels: false },
      },
      clientIntegrations: { codex: false },
      checkForUpdates: false,
      syncResumeHistory: false,
    } as OcxConfig;
    saveConfig(config);
    proxy = (await import("../../src/server")).startServer(0);
  });

  afterEach(async () => {
    try {
      await proxy?.stop(true);
      proxy = undefined;
      await upstream?.stop(true);
      upstream = undefined;
      await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
    } finally {
      resetLifecycleDrainStateForTests();
      clearGenericFailoverHealth();
      clearPoolRotationState();
      resetDevinAccountState();
      release?.();
      release = undefined;
      if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      if (savedApiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN; else process.env.OPENCODEX_API_AUTH_TOKEN = savedApiToken;
      removeTreeWithRetry(home);
    }
  });

  test("rewrites Metadata.api_key and strips Metadata.user_jwt across merged field-1 chunks and rejects malformed varints", () => {
    const merged = Buffer.concat([
      buildSampleProto("synthetic-placeholder-key"),
      encodeMessage(1, encodeString(21, "second-chunk-stale.jwt.value")),
    ]);
    const rewritten = rewriteDevinProtoCredentials(merged, "devin-session-token$real.jwt.sig");
    expect(rewritten).not.toBeNull();
    const meta = extractMetadataStrings(rewritten!);
    expect(meta.get(1)).toBe("devin-cli");
    expect(meta.get(3)).toBe("devin-session-token$real.jwt.sig");
    expect(meta.has(21)).toBe(false);
    const top = [...iterFields(rewritten!)];
    expect(top.find(f => f.num === 2)?.value.toString()).toBe("prompt-body-intact");
    expect(top.find(f => f.num === 7)?.value).toBe(42n);

    // Overlong varint (>10 bytes) must fail closed (null), not DoS.
    const overlongVarint = Buffer.alloc(64, 0x80);
    expect(rewriteDevinProtoCredentials(overlongVarint, "devin-session-token$real.jwt.sig")).toBeNull();
  });

  test("allows the seat RPCs the Devin CLI calls at start-up and still blocks auth and credential RPCs", () => {
    const seat = "/exa.seat_management_pb.SeatManagementService";
    for (const method of ["GetUserStatus", "GetPlanStatus", "GetCliTeamSettings"]) expect(isAllowedDevinRpcPath(`${seat}/${method}`)).toBe(true);
    for (const method of ["RegisterUser", "ExchangeDevinCLIPKCECode", "EnablePartnerProvider"]) expect(isAllowedDevinRpcPath(`${seat}/${method}`)).toBe(false);
    expect(isAllowedDevinRpcPath("/exa.auth_pb.AuthService/GetCliTeamSettings")).toBe(false);
  });

  test("enforces Cognition host allowlist and preserves EU/FedStart tenant path prefixes", () => {
    const defaultCfg = { providers: { devin: { adapter: "devin", authMode: "oauth", baseUrl: "https://server.codeium.com" } } } as OcxConfig;
    expect(resolveDevinPassthroughBaseUrl(defaultCfg, "https://eu.windsurf.com/_route/api_server")).toBe(
      "https://eu.windsurf.com/_route/api_server",
    );
    expect(resolveDevinPassthroughBaseUrl(defaultCfg, "https://evil.example.com/steal")).toBe(
      "https://server.codeium.com",
    );
    expect(resolveDevinPassthroughBaseUrl(defaultCfg, "http://127.0.0.1:9999")).toBe(
      "https://server.codeium.com",
    );
  });

  test("forwards unary application/proto (including gzip) and strips sensitive headers", async () => {
    const body = gzipSync(buildSampleProto("synthetic-placeholder-key"));
    const res = await fetch(`http://127.0.0.1:${proxy!.port}/devin/exa.seat_management_pb.SeatManagementService/GetUserStatus`, {
      method: "POST",
      headers: {
        "content-type": "application/proto",
        "content-encoding": "gzip",
        "connect-protocol-version": "1",
        authorization: "Basic synthetic-placeholder-key-synthetic-placeholder-key",
        cookie: "session=secret",
        "x-api-key": "leaked",
        referer: `https://hub.example.test/devin/${hubKey}/secret`,
        "x-opencodex-api-key": hubKey,
        "x-user-id": "claude-oc:session-1", "x-lgw-cache-key": "claude-oc:conversation-1",
        "x-lgw-client-host": "laptop-1", "x-lgw-client-address": "192.0.2.66",
      },
      body,
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/exa.seat_management_pb.SeatManagementService/GetUserStatus");
    expect(calls[0]!.headers.get("authorization")).toBe(
      "Basic devin-session-token$pool-one.jwt.sig-devin-session-token$pool-one.jwt.sig",
    );
    expect(calls[0]!.headers.get("cookie")).toBeNull();
    expect(calls[0]!.headers.get("x-api-key")).toBeNull();
    expect(calls[0]!.headers.get("referer")).toBeNull();
    expect(calls[0]!.headers.get("x-opencodex-api-key")).toBeNull();
    for (const name of ["x-user-id", "x-lgw-cache-key", "x-lgw-client-host", "x-lgw-client-address"]) expect(calls[0]!.headers.has(name)).toBe(false);
    const row = getRequestLogEntries().find(entry => entry.workload === "claude-oc:session-1");
    expect(row?.workload).toBe("claude-oc:session-1");
    expect(row?.clientHost).toBe("laptop-1");
  });

  test("a forced restart after the request reached Devin is not a resendable 503", async () => {
    reply = () => new Promise<Response>(() => {}) as unknown as Response;
    // The interrupted request logs its own upstream failure line; this case asserts it below.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const pending = fetch(`http://127.0.0.1:${proxy!.port}/devin/exa.seat_management_pb.SeatManagementService/GetUserStatus`, {
      method: "POST",
      headers: { "content-type": "application/proto", "connect-protocol-version": "1", authorization: "Basic synthetic-placeholder-key-synthetic-placeholder-key", ...hubKeyHeader },
      body: new Uint8Array(buildSampleProto("synthetic-placeholder-key")),
    });
    while (calls.length === 0) await Bun.sleep(5);
    abortAndReleaseAllTurns();
    const res = await pending;
    expect(res.status).toBe(429);
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(res.headers.has("retry-after")).toBe(false);
    expect(calls).toHaveLength(1);
    expect(warn.mock.calls.map(call => String(call[0])).some(line => line.includes("cause=transport-ambiguous final=503"))).toBe(true);
    warn.mockRestore();
  });

  test("a forced restart after Devin's compressed error headers, while its body stalls, is the no-retry refusal", async () => {
    // The error headers are out and the gzip body never completes: the cut rejects the body reader.
    reply = () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([0x1f, 0x8b])); } }), {
      status: 503, headers: { "content-type": "application/json", "content-encoding": "gzip" },
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pending = fetch(`http://127.0.0.1:${proxy!.port}/devin/exa.seat_management_pb.SeatManagementService/GetUserStatus`, {
        method: "POST",
        headers: { "content-type": "application/proto", "connect-protocol-version": "1", authorization: "Basic synthetic-placeholder-key-synthetic-placeholder-key", ...hubKeyHeader },
        body: new Uint8Array(buildSampleProto("synthetic-placeholder-key")),
      });
      while (calls.length === 0) await Bun.sleep(5);
      await Bun.sleep(100);
      abortAndReleaseAllTurns();
      const res = await pending;
      expect(res.status).toBe(429);
      expect(res.headers.get("x-should-retry")).toBe("false");
      expect(res.headers.has("retry-after")).toBe(false);
      expect(calls).toHaveLength(1);
    } finally { warn.mockRestore(); }
  });

  test("fails over on HTTP 429 and on HTTP 200 Connect EOS resource_exhausted trailer", async () => {
    const framed = frameConnectStream(buildSampleProto("synthetic-placeholder-key"), true);
    let attempt = 0;
    reply = () => {
      attempt++;
      if (attempt === 1) {
        return new Response(
          Buffer.concat([
            frameConnectStream(Buffer.from([0x0a, 0x02, 0x6f, 0x6b]), false),
            buildConnectEosFrame({ error: { code: "resource_exhausted", message: "quota reached" } }),
          ]),
          { status: 200, headers: { "content-type": "application/connect+proto" } },
        );
      }
      return new Response(frameConnectStream(Buffer.from([0x0a, 0x02, 0x6f, 0x6b]), false), {
        status: 200,
        headers: { "content-type": "application/connect+proto" },
      });
    };

    const url = `http://127.0.0.1:${proxy!.port}/devin/exa.api_server_pb.ApiServerService/GetChatMessage`;
    const headers = {
      "content-type": "application/connect+proto",
      "connect-protocol-version": "1",
      authorization: "Basic synthetic-placeholder-key-synthetic-placeholder-key",
      ...hubKeyHeader,
    };

    const first = await fetch(url, { method: "POST", headers, body: framed });
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    await Bun.sleep(20);

    const second = await fetch(url, { method: "POST", headers, body: framed });
    expect(second.status).toBe(200);
    await second.arrayBuffer();

    expect(calls).toHaveLength(2);
    const firstMeta = extractMetadataStrings(parseConnectFrames(calls[0]!.bytes)[0]!.payload);
    const secondMeta = extractMetadataStrings(parseConnectFrames(calls[1]!.bytes)[0]!.payload);
    expect(firstMeta.get(3)).toBe("devin-session-token$pool-one.jwt.sig");
    expect(secondMeta.get(3)).toBe("devin-session-token$pool-two.jwt.sig");
  });

  test("never rewrites unauthenticated analytics payloads even with field-1/field-3 and balances distinct callers", async () => {
    const analyticsBody = Buffer.concat([encodeMessage(1, encodeString(3, "event-id-must-not-be-overwritten")), encodeString(2, "payload")]);
    const analyticsRes = await fetch(
      `http://127.0.0.1:${proxy!.port}/devin/exa.product_analytics_pb.ProductAnalyticsService/BatchRecordAnalyticsEvents`,
      { method: "POST", headers: { "content-type": "application/proto", ...hubKeyHeader }, body: analyticsBody },
    );
    expect(analyticsRes.status).toBe(200);
    expect(calls[0]!.headers.get("authorization")).toBeNull();
    expect(calls[0]!.bytes.equals(analyticsBody)).toBe(true);

    const url = `http://127.0.0.1:${proxy!.port}/devin/exa.seat_management_pb.SeatManagementService/GetUserStatus`;
    const body = buildSampleProto("synthetic-placeholder-key");
    const r1 = await fetch(url, { method: "POST", headers: { "content-type": "application/proto", authorization: "Basic host-a", ...hubKeyHeader }, body });
    const r2 = await fetch(url, { method: "POST", headers: { "content-type": "application/proto", authorization: "Basic host-b", ...hubKeyHeader }, body });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(extractMetadataStrings(calls[1]!.bytes).get(3)).not.toBe(extractMetadataStrings(calls[2]!.bytes).get(3));
  });

  test("rejects browser Origin, unsupported content types, invalid paths, unauthorized keys, and paused pools", async () => {
    const base = `http://127.0.0.1:${proxy!.port}/devin/exa.seat_management_pb.SeatManagementService/GetUserStatus`;
    const auth = "Basic synthetic-placeholder-key-synthetic-placeholder-key";

    const badKey = await fetch(base, {
      method: "POST", headers: { "content-type": "application/proto", authorization: auth, "x-opencodex-api-key": "wrong-key" }, body: buildSampleProto("synthetic-placeholder-key"),
    });
    expect(badKey.status).toBe(401);

    const missingKey = await fetch(base, {
      method: "POST", headers: { "content-type": "application/proto", authorization: auth }, body: buildSampleProto("synthetic-placeholder-key"),
    });
    expect(missingKey.status).toBe(401);

    const badPath = await fetch(`http://127.0.0.1:${proxy!.port}/devin/etc/passwd`, {
      method: "POST", headers: { "content-type": "application/proto", authorization: auth, ...hubKeyHeader }, body: Buffer.alloc(0),
    });
    expect(badPath.status).toBe(404);

    const browserReq = await fetch(base, {
      method: "POST", headers: { "content-type": "application/proto", origin: "https://evil.example", authorization: auth, ...hubKeyHeader }, body: buildSampleProto("synthetic-placeholder-key"),
    });
    expect(browserReq.status).toBe(403);

    const badCt = await fetch(base, {
      method: "POST", headers: { "content-type": "application/json", authorization: auth, ...hubKeyHeader }, body: "{}",
    });
    expect(badCt.status).toBe(415);

    const badGrpcWeb = await fetch(base, {
      method: "POST", headers: { "content-type": "application/grpc-web+proto", authorization: auth, ...hubKeyHeader }, body: Buffer.from([0, 0, 0, 0, 0]),
    });
    expect(badGrpcWeb.status).toBe(415);
    expect(calls).toHaveLength(0);

    // Pausing all accounts returns 503 (unavailable), not 429 (cooling down).
    for (const row of listAccounts("devin")) {
      await setAccountPaused("devin", row.id, true);
    }
    const pausedRes = await fetch(base, {
      method: "POST", headers: { "content-type": "application/proto", authorization: auth, ...hubKeyHeader }, body: buildSampleProto("synthetic-placeholder-key"),
    });
    expect(pausedRes.status).toBe(503);
  });

  test("refuses a key carried in the URL path instead of admitting it", async () => {
    const urlKeyed = `http://127.0.0.1:${proxy!.port}/devin/${hubKey}/exa.seat_management_pb.SeatManagementService/GetUserStatus`;
    const headers = { "content-type": "application/proto", authorization: "Basic synthetic-placeholder-key-synthetic-placeholder-key" };
    const body = buildSampleProto("synthetic-placeholder-key");

    const urlKeyOnly = await fetch(urlKeyed, { method: "POST", headers, body });
    expect(urlKeyOnly.status).toBe(404);
    const urlKeyBesideHeader = await fetch(urlKeyed, { method: "POST", headers: { ...headers, ...hubKeyHeader }, body });
    expect(urlKeyBesideHeader.status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});
