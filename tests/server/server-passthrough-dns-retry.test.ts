import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import type { AgyUpstreamSendError as AgyUpstreamSendErrorType } from "../../src/server/agy-passthrough-send";
import type { CodexWsStageRecord } from "../../src/server/responses/codex-ws-wire";

type LookupEntry = { address: string; family: number };
let customLookup: ((hostname: string) => Promise<LookupEntry[]>) | null = null;
const realDnsPromises = { ...(await import("node:dns/promises")) };
const realLookup = realDnsPromises.lookup.bind(realDnsPromises);

afterAll(() => {
  mock.module("node:dns/promises", () => realDnsPromises);
});

mock.module("node:dns/promises", () => ({
  ...realDnsPromises,
  lookup: (hostname: string, options?: unknown) => {
    if (customLookup) return customLookup(hostname);
    return (realLookup as (h: string, o?: unknown) => Promise<unknown>)(hostname, options);
  },
}));

const {
  DestinationDnsResolutionError,
  invalidatePositiveDnsCache,
  resetDestinationDnsCacheForTests,
  resolvePublicAddresses,
} = await import("../../src/lib/destination-policy");
const {
  providerOutboundGet,
  ProviderOutboundPolicyError,
  ProviderOutboundSendCancelledError,
} = await import("../../src/lib/provider-outbound");
const { PinnedHttpError } = await import("../../src/lib/pinned-http");
const {
  AgyUpstreamSendError,
  logPassthroughUpstreamFailure,
  PassthroughEgressPolicyError,
  resolveAndSendExactly,
  sendExactly,
} = await import("../../src/server/agy-passthrough-send");
const { NativeComboWsEvidence } = await import("../../src/server/responses/combo-stream-evidence");

describe("passthrough DNS cache and connect retry", () => {
  const realDateNow = Date.now;

  beforeEach(() => {
    customLookup = null;
    Date.now = realDateNow;
    resetDestinationDnsCacheForTests();
  });

  afterEach(() => {
    customLookup = null;
    Date.now = realDateNow;
    resetDestinationDnsCacheForTests();
  });

  test("caps IPv6-only positive DNS cache TTL to 5s initially and 2s after prior IPv4", async () => {
    let nowMs = 1_000_000;
    Date.now = () => nowMs;
    let calls = 0;
    let answers: LookupEntry[] = [{ address: "2606:4700:4700::1111", family: 6 }];
    customLookup = async () => {
      calls += 1;
      return answers;
    };

    await resolvePublicAddresses("https://dns-ttl.example/v1", { context: "test", cacheTtlMs: 60_000 });
    await resolvePublicAddresses("https://dns-ttl.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(calls).toBe(1);

    nowMs += 5_001;
    answers = [{ address: "93.184.216.34", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }];
    const dual = await resolvePublicAddresses("https://dns-ttl.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(calls).toBe(2);
    expect(dual.addresses.some(entry => entry.family === 4)).toBe(true);

    nowMs += 59_000;
    await resolvePublicAddresses("https://dns-ttl.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(calls).toBe(2);

    nowMs += 2_000;
    answers = [{ address: "2606:4700:4700::1001", family: 6 }];
    await resolvePublicAddresses("https://dns-ttl.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(calls).toBe(3);

    nowMs += 1_500;
    await resolvePublicAddresses("https://dns-ttl.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(calls).toBe(3);

    nowMs += 600;
    answers = [{ address: "93.184.216.35", family: 4 }];
    const recovered = await resolvePublicAddresses("https://dns-ttl.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(calls).toBe(4);
    expect(recovered.addresses).toEqual([{ address: "93.184.216.35", family: 4 }]);
  });

  test("invalidatePositiveDnsCache prevents stale in-flight lookups from re-poisoning cache", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    let calls = 0;
    customLookup = async () => {
      calls += 1;
      if (calls === 1) {
        await firstGate;
        return [{ address: "2606:4700:4700::dead", family: 6 }];
      }
      return [{ address: `93.184.216.${30 + calls}`, family: 4 }];
    };

    const pendingFirst = resolvePublicAddresses("https://dns-race.example/v1", { context: "test", cacheTtlMs: 60_000 });
    await Promise.resolve();
    invalidatePositiveDnsCache("dns-race.example");
    const freshSecond = await resolvePublicAddresses("https://dns-race.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(freshSecond.addresses).toEqual([{ address: "93.184.216.32", family: 4 }]);

    releaseFirst();
    const firstResult = await pendingFirst;
    expect(firstResult.addresses).toEqual([{ address: "2606:4700:4700::dead", family: 6 }]);

    const cachedAfter = await resolvePublicAddresses("https://dns-race.example/v1", { context: "test", cacheTtlMs: 60_000 });
    expect(cachedAfter.addresses).toEqual([{ address: "93.184.216.32", family: 4 }]);
    expect(calls).toBe(2);

    const bypassed = await resolvePublicAddresses("https://dns-race.example/v1", {
      context: "test",
      cacheTtlMs: 60_000,
      bypassCache: true,
    });
    expect(calls).toBe(3);
    expect(bypassed.addresses).toEqual([{ address: "93.184.216.33", family: 4 }]);
  });

  test("resolveAndSendExactly handles connect retry, rotation, IPv6 literals, empty refresh, and rebind policy errors", async () => {
    const staleIpv6 = [{ address: "2606:4700:4700::64", family: 6 }, { address: "2606:4700:4700::65", family: 6 }];
    const freshDual = [{ address: "93.184.216.40", family: 4 }, { address: "2606:4700:4700::64", family: 6 }];
    const invalidated: string[] = [];
    const seenPinned: unknown[] = [];
    let refreshedCallback: unknown = null;
    let onSendCount = 0;

    const result = await resolveAndSendExactly(
      new URL("https://retry-connect.example/v1"),
      new Headers(),
      new Uint8Array(),
      new AbortController().signal,
      {
        context: "test",
        cacheTtlMs: 60_000,
        initialAddresses: staleIpv6,
        rotateIndex: 1,
        onSend: () => { onSendCount += 1; },
        onAddressesRefreshed: addresses => { refreshedCallback = addresses; },
        invalidate: hostname => { invalidated.push(hostname); },
        resolve: async (_url, opts) => {
          expect(opts?.bypassCache).toBe(true);
          return { hostname: "retry-connect.example", addresses: freshDual, privateNetwork: false };
        },
        send: async (_url, _headers, _body, _signal, _ht, _ct, _method, onSend, pinned) => {
          seenPinned.push(pinned);
          if (seenPinned.length === 1) {
            throw new AgyUpstreamSendError("connect ECONNREFUSED", {
              phase: "connect",
              code: "ECONNREFUSED",
              elapsedMs: 5,
              host: "retry-connect.example",
              reusedSocket: false,
            });
          }
          onSend?.();
          return { status: 200, statusText: "OK", headers: new Headers(), body: new ReadableStream<Uint8Array>() };
        },
      },
    );

    expect(invalidated).toEqual(["retry-connect.example"]);
    expect(seenPinned).toEqual([[staleIpv6[1], staleIpv6[0]], [freshDual[1], freshDual[0]]]);
    expect(refreshedCallback).toEqual(freshDual);
    expect(result.addresses).toEqual(freshDual);
    expect(onSendCount).toBe(1);

    // Bracketed IPv6 literal URL must skip DNS invalidation/re-resolution completely.
    let ipv6ResolveCalls = 0;
    await expect(resolveAndSendExactly(
      new URL("https://[::1]:8443/v1"),
      new Headers(),
      new Uint8Array(),
      new AbortController().signal,
      {
        context: "test",
        initialAddresses: [{ address: "::1", family: 6 }],
        invalidate: () => { ipv6ResolveCalls += 1; },
        resolve: async () => { ipv6ResolveCalls += 1; return { hostname: "::1", addresses: [], privateNetwork: true }; },
        send: async () => {
          throw new AgyUpstreamSendError("literal ipv6 refused", {
            phase: "connect",
            code: "ECONNREFUSED",
            elapsedMs: 2,
            host: "[::1]:8443",
            reusedSocket: false,
          });
        },
      },
    )).rejects.toThrow("literal ipv6 refused");
    expect(ipv6ResolveCalls).toBe(0);

    // Non-DNS rebind failure on re-resolution throws PassthroughEgressPolicyError (mapped to 502, never retried).
    await expect(resolveAndSendExactly(
      new URL("https://rebind-blocked.example/v1"),
      new Headers(),
      new Uint8Array(),
      new AbortController().signal,
      {
        context: "test",
        initialAddresses: [{ address: "93.184.216.43", family: 4 }],
        invalidate: () => {},
        resolve: async () => {
          throw new Error("test hostname rebind-blocked.example resolves to private network (127.0.0.1)");
        },
        send: async () => {
          throw new AgyUpstreamSendError("connect refused", {
            phase: "connect",
            code: "ECONNREFUSED",
            elapsedMs: 2,
            host: "rebind-blocked.example",
            reusedSocket: false,
          });
        },
      },
    )).rejects.toBeInstanceOf(PassthroughEgressPolicyError);

    // Empty refreshed addresses or DNS unavailability keep original connect error (never dial unpinned).
    let emptyRetryCalls = 0;
    await expect(resolveAndSendExactly(
      new URL("https://empty-refresh.example/v1"),
      new Headers(),
      new Uint8Array(),
      new AbortController().signal,
      {
        context: "test",
        initialAddresses: [{ address: "93.184.216.44", family: 4 }],
        invalidate: () => {},
        resolve: async () => ({ hostname: "empty-refresh.example", addresses: [], privateNetwork: false }),
        send: async () => {
          emptyRetryCalls += 1;
          throw new AgyUpstreamSendError("original connect error", {
            phase: "connect",
            code: "ECONNREFUSED",
            elapsedMs: 2,
            host: "empty-refresh.example",
            reusedSocket: false,
          });
        },
      },
    )).rejects.toThrow("original connect error");
    expect(emptyRetryCalls).toBe(1);

    await expect(resolveAndSendExactly(
      new URL("https://dns-down.example/v1"),
      new Headers(),
      new Uint8Array(),
      new AbortController().signal,
      {
        context: "test",
        initialAddresses: [{ address: "93.184.216.45", family: 4 }],
        invalidate: () => {},
        resolve: async () => { throw new DestinationDnsResolutionError("dns unavailable"); },
        send: async () => {
          throw new AgyUpstreamSendError("original connect failure", {
            phase: "connect",
            code: "ECONNREFUSED",
            elapsedMs: 2,
            host: "dns-down.example",
            reusedSocket: false,
          });
        },
      },
    )).rejects.toThrow("original connect failure");

    // Aborted signal never retries even on connect phase.
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(resolveAndSendExactly(
      new URL("https://aborted.example/v1"),
      new Headers(),
      new Uint8Array(),
      abortCtrl.signal,
      {
        context: "test",
        initialAddresses: [{ address: "93.184.216.46", family: 4 }],
        invalidate: () => { throw new Error("must not invalidate when aborted"); },
        send: async () => {
          throw new AgyUpstreamSendError("aborted", {
            phase: "connect",
            code: "ECONNREFUSED",
            elapsedMs: 1,
            host: "aborted.example",
            reusedSocket: false,
          } satisfies ConstructorParameters<typeof AgyUpstreamSendErrorType>[1]);
        },
      },
    )).rejects.toThrow("aborted");
  });

  test("providerOutboundGet retries once on connect error with fresh DNS, supports allowPrivateNetwork, and skips non-connect failures", async () => {
    let calls = 0;
    customLookup = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "2606:4700:4700::dead", family: 6 }]
        : [{ address: "93.184.216.50", family: 4 }];
    };
    const seenPeers: string[] = [];
    const res = await providerOutboundGet(
      "test-provider",
      { baseUrl: "https://outbound.example/v1", allowPrivateNetwork: false },
      "https://outbound.example/v1/models",
      {},
      {
        pinnedGet: async (_url, pinned) => {
          seenPeers.push(pinned.address);
          if (seenPeers.length === 1) {
            throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
          }
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(res.status).toBe(200);
    expect(seenPeers).toEqual(["2606:4700:4700::dead", "93.184.216.50"]);
    expect(calls).toBe(2);

    // allowPrivateNetwork=true must also allow GET connect retry when DNS rotates from IPv6 to RFC1918.
    calls = 0;
    customLookup = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "fd00:1234::1", family: 6 }]
        : [{ address: "10.0.0.5", family: 4 }];
    };
    const privatePeers: string[] = [];
    const privRes = await providerOutboundGet(
      "priv-provider",
      { baseUrl: "https://private.example/v1", allowPrivateNetwork: true },
      "https://private.example/v1/models",
      {},
      {
        pinnedGet: async (_url, pinned) => {
          privatePeers.push(pinned.address);
          if (privatePeers.length === 1) {
            throw new PinnedHttpError("connect_timeout", "connect timed out");
          }
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(privRes.status).toBe(200);
    expect(privatePeers).toEqual(["fd00:1234::1", "10.0.0.5"]);

    // Non-connect 60s timeout or beforeSend cancellation must NOT invalidate cache or retry.
    calls = 0;
    customLookup = async () => {
      calls += 1;
      return [{ address: "93.184.216.60", family: 4 }];
    };
    await expect(providerOutboundGet(
      "timeout-provider",
      { baseUrl: "https://timeout.example/v1" },
      "https://timeout.example/v1/models",
      {},
      { pinnedGet: async () => { throw new Error("provider response timed out"); } },
    )).rejects.toThrow("provider response timed out");
    await providerOutboundGet(
      "timeout-provider",
      { baseUrl: "https://timeout.example/v1" },
      "https://timeout.example/v1/models",
      {},
      { pinnedGet: async () => new Response("ok") },
    );
    expect(calls).toBe(1);

    await expect(providerOutboundGet(
      "cancelled-provider",
      { baseUrl: "https://cancelled.example/v1" },
      "https://cancelled.example/v1/models",
      {},
      {
        beforeSend: () => false,
        pinnedGet: async () => new Response("ok"),
      },
    )).rejects.toBeInstanceOf(ProviderOutboundSendCancelledError);

    // Rebind to loopback when allowPrivateNetwork=false fails closed with ProviderOutboundPolicyError.
    calls = 0;
    customLookup = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "93.184.216.61", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };
    await expect(providerOutboundGet(
      "rebind-provider",
      { baseUrl: "https://rebind-get.example/v1" },
      "https://rebind-get.example/v1/models",
      {},
      {
        pinnedGet: async () => {
          throw Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH" });
        },
      },
    )).rejects.toBeInstanceOf(ProviderOutboundPolicyError);
  });

  test("NativeComboWsEvidence accepts valid flat overloaded errors and rejects invalid wrappers", () => {
    const baseStage = (): CodexWsStageRecord => ({
      transport: "websocket",
      reuseKind: "fresh",
      createQueued: false,
      requestBytes: null,
      upstreamFrames: 3,
      controlFrames: 1,
      relayedEvents: 2,
      terminalEvent: "error",
      terminalErrorStatus: null,
      terminalIncompleteReason: null,
    });
    const run = (terminalFrame: Record<string, unknown>) => {
      const stage = baseStage();
      const evidence = new NativeComboWsEvidence();
      evidence.bind(stage);
      evidence.commit("empty_reasoning_item");
      evidence.observe({
        type: "response.output_item.added",
        item: { type: "reasoning", id: "rs_1", status: "in_progress", summary: [] },
      }, false, true);
      evidence.observe(terminalFrame, false, true);
      return evidence.warningSuffix(stage);
    };

    expect(run({
      type: "error",
      code: "server_is_overloaded",
      message: "Service overloaded",
    })).toBe(
      " ws_commit_event=response.output_item.added ws_commit_item=reasoning ws_commit_reason=empty_reasoning_item ws_terminal_event=error",
    );
    expect(run({ type: "error", code: "server_is_overloaded", status: 500 })).toBe("");
    expect(run({ type: "error", code: "server_is_overloaded", status: 503, status_code: 503 })).toBe("");
    expect(run({ type: "error", code: "server_is_overloaded", message: { nested: "bad" } })).toBe("");
    expect(run({ type: "error", code: "server_is_overloaded", unknown_extra: true })).toBe("");
  });

  test("AgyUpstreamSendError records connect/write telemetry and bounds pre-write vs idempotent transport retries", async () => {
    // 1. Post-flush pre-header ECONNRESET: non-idempotent POST is NOT retried and records connectMs/writeFinishMs/bytesWritten.
    let flushConnections = 0;
    const postFlushServer = createNetServer(socket => {
      flushConnections += 1;
      socket.once("data", () => {
        if (flushConnections <= 1) {
          socket.destroy();
          return;
        }
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
      });
    });
    await new Promise<void>(resolve => postFlushServer.listen(0, "127.0.0.1", resolve));
    const postFlushPort = (postFlushServer.address() as AddressInfo).port;
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const target = new URL(`http://127.0.0.1:${postFlushPort}/v1internal:generateContent`);
      const nonIdempotentErr = await sendExactly(
        target,
        new Headers({ "content-type": "application/json" }),
        new TextEncoder().encode('{"prompt":"once"}'),
        new AbortController().signal,
        2_000,
        2_000,
      ).then(() => undefined, caught => caught as AgyUpstreamSendErrorType);
      expect(nonIdempotentErr).toBeInstanceOf(AgyUpstreamSendError);
      expect(flushConnections).toBe(1);
      expect(nonIdempotentErr!.phase).toBe("headers");
      expect(nonIdempotentErr!.code).toBe("ECONNRESET");
      expect(typeof nonIdempotentErr!.connectMs).toBe("number");
      expect(typeof nonIdempotentErr!.writeFinishMs).toBe("number");
      expect(nonIdempotentErr!.bytesWritten).toBeGreaterThan(0);

      logPassthroughUpstreamFailure({
        prefix: "[agy-passthrough]",
        requestId: "req-telemetry-1",
        targetKey: "method",
        target: "/v1internal:generateContent",
        account: "acct-1",
        defaultPhase: "unknown",
        startedAt: Date.now(),
        cancelled: false,
        draining: false,
      }, nonIdempotentErr);
      const logged = JSON.parse(String(warnSpy.mock.calls.at(-1)?.[0]).replace("[agy-passthrough] upstream failure ", "")) as Record<string, unknown>;
      expect(logged.connectMs).toBe(nonIdempotentErr!.connectMs);
      expect(logged.writeFinishMs).toBe(nonIdempotentErr!.writeFinishMs);
      expect(logged.bytesWritten).toBe(nonIdempotentErr!.bytesWritten);

      // 2. Same post-flush pre-header ECONNRESET with `idempotent: true` retries once on a fresh socket and succeeds.
      flushConnections = 0;
      const recovered = await sendExactly(
        new URL(`http://127.0.0.1:${postFlushPort}/v1internal:loadCodeAssist`),
        new Headers({ "content-type": "application/json" }),
        new TextEncoder().encode("{}"),
        new AbortController().signal,
        2_000,
        2_000,
        "POST",
        undefined,
        undefined,
        { idempotent: true },
      );
      expect(recovered.status).toBe(200);
      expect(await new Response(recovered.body).text()).toBe("ok");
      expect(flushConnections).toBe(2);

      // 3. Tight total deadline leaving no room for retry backoff fails without exceeding caller budget.
      flushConnections = 0;
      await expect(sendExactly(
        new URL(`http://127.0.0.1:${postFlushPort}/v1internal:loadCodeAssist`),
        new Headers({ "content-type": "application/json" }),
        new TextEncoder().encode("{}"),
        new AbortController().signal,
        40,
        40,
        "POST",
        undefined,
        undefined,
        { idempotent: true },
      )).rejects.toMatchObject({ name: "AgyUpstreamSendError", phase: "headers", code: "ECONNRESET" });
      expect(flushConnections).toBe(1);

      // 4. Caller abort during retry backoff aborts immediately without issuing a second attempt.
      flushConnections = 0;
      const abortCtrl = new AbortController();
      const abortServer = createNetServer(socket => {
        flushConnections += 1;
        socket.once("data", () => {
          socket.destroy();
          setTimeout(() => abortCtrl.abort(new Error("caller-aborted-backoff")), 15);
        });
      });
      await new Promise<void>(resolve => abortServer.listen(0, "127.0.0.1", resolve));
      const abortPort = (abortServer.address() as AddressInfo).port;
      try {
        await expect(sendExactly(
          new URL(`http://127.0.0.1:${abortPort}/v1internal:loadCodeAssist`),
          new Headers({ "content-type": "application/json" }),
          new TextEncoder().encode("{}"),
          abortCtrl.signal,
          2_000,
          2_000,
          "POST",
          undefined,
          undefined,
          { idempotent: true },
        )).rejects.toMatchObject({ name: "AgyUpstreamSendError", phase: "aborted" });
        expect(flushConnections).toBe(1);
      } finally {
        await new Promise<void>(resolve => abortServer.close(() => resolve()));
      }
    } finally {
      warnSpy.mockRestore();
      await new Promise<void>(resolve => postFlushServer.close(() => resolve()));
    }

    // 5. Verified pre-write TLS ECONNRESET (bytesWritten === 0, no writeFinishMs) gets 1 bounded retry even on non-idempotent POST.
    let preTlsConnections = 0;
    const preTlsDrop = createNetServer(socket => {
      preTlsConnections += 1;
      setTimeout(() => socket.destroy(), 10);
    });
    await new Promise<void>(resolve => preTlsDrop.listen(0, "127.0.0.1", resolve));
    const preTlsPort = (preTlsDrop.address() as AddressInfo).port;
    try {
      const preWriteErr = await sendExactly(
        new URL(`https://127.0.0.1:${preTlsPort}/v1internal:streamGenerateContent`),
        new Headers({ "content-type": "application/json" }),
        new TextEncoder().encode('{"prompt":"pre-tls"}'),
        new AbortController().signal,
        2_000,
        1_000,
      ).then(() => undefined, caught => caught as AgyUpstreamSendErrorType);
      expect(preWriteErr).toBeInstanceOf(AgyUpstreamSendError);
      expect(preTlsConnections).toBe(2);
      expect(preWriteErr!.phase).toBe("connect");
      expect(preWriteErr!.code).toBe("ECONNRESET");
      expect(preWriteErr!.connectMs).toBeUndefined();
      expect(preWriteErr!.writeFinishMs).toBeUndefined();
      expect(preWriteErr!.bytesWritten).toBe(0);
    } finally {
      await new Promise<void>(resolve => preTlsDrop.close(() => resolve()));
    }
  });
});
