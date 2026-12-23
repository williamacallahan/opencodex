import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import https from "node:https";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { createCertificateAuthority, issueServerLeaf } from "../../src/claude/intercept/local-ca";
import { pinnedHttpGet } from "../../src/lib/pinned-http";
import {
  ColdTlsDialGate,
  configurePinnedAgent,
  DEFAULT_MAX_CONCURRENT_COLD_TLS_DIALS,
  pinnedDialOptions,
  setMaxConcurrentColdTlsDialsForTests,
  sharedColdTlsDialGate,
} from "../../src/lib/pinned-dial";
import { describeUpstreamTransportError, sendExactly } from "../../src/server/agy-passthrough-send";

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

describe("pinned dial", () => {
  let server: Server | undefined;
  const cleanupServers: Array<Server | NetServer> = [];
  const cleanupSockets = new Set<Socket>();

  afterEach(async () => {
    setMaxConcurrentColdTlsDialsForTests(undefined);
    for (const socket of cleanupSockets) socket.destroy();
    cleanupSockets.clear();
    if (server) {
      const closing = server;
      server = undefined;
      await new Promise<void>(resolve => closing.close(() => resolve()));
    }
    while (cleanupServers.length > 0) {
      const closing = cleanupServers.pop()!;
      await new Promise<void>(resolve => closing.close(() => resolve()));
    }
  });

  async function listenIpv4Only(): Promise<number> {
    server = createServer((_req, res) => { res.end("ok"); });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  async function listenStalledTcp(onConnect?: () => void): Promise<number> {
    const netSrv = createNetServer(socket => {
      cleanupSockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => cleanupSockets.delete(socket));
      onConnect?.();
    });
    cleanupServers.push(netSrv);
    await new Promise<void>(resolve => netSrv.listen(0, "127.0.0.1", resolve));
    return (netSrv.address() as AddressInfo).port;
  }

  test("lookup answers every validated address, or the first when a single answer is asked for", () => {
    const dial = pinnedDialOptions([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]);
    const lookup = dial.lookup as unknown as (host: string, options: unknown, cb: (...args: unknown[]) => void) => void;
    let all: unknown;
    lookup("x", { all: true }, (_err, answers) => { all = answers; });
    expect(all).toEqual([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]);
    let single: unknown[] = [];
    lookup("x", {}, (...args) => { single = args; });
    expect(single).toEqual([null, "::1", 6]);
    expect(dial.autoSelectFamily).toBe(true);
    expect(() => pinnedDialOptions([])).toThrow();
  });

  test("sendExactly falls back to the next pinned address when the first refuses the connection", async () => {
    const port = await listenIpv4Only();
    const response = await sendExactly(
      new URL(`http://pinned.test:${port}/ping`),
      new Headers(),
      new Uint8Array(),
      new AbortController().signal,
      5_000,
      5_000,
      "GET",
      undefined,
      [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }],
    );
    expect(response.status).toBe(200);
  });

  test("pinnedHttpGet falls back to the next pinned address when the first refuses the connection", async () => {
    const port = await listenIpv4Only();
    const response = await pinnedHttpGet(
      `http://pinned.test:${port}/ping`,
      [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }],
      undefined,
      { connectTimeoutMs: 5_000 },
    );
    expect(response.status).toBe(200);
  });

  test("a send where every pinned address refuses reports the refused addresses, code, and syscall", async () => {
    const port = await listenIpv4Only();
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    const error = await sendExactly(
      new URL(`http://pinned.test:${port}/ping`),
      new Headers(),
      new Uint8Array(),
      new AbortController().signal,
      5_000,
      5_000,
      "GET",
      undefined,
      [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }],
    ).then(() => undefined, caught => caught as Error);
    expect(error).toBeDefined();
    const described = describeUpstreamTransportError(error);
    expect(described.code).toBe("ECONNREFUSED");
    expect(described.syscall).toBe("connect");
    expect(described.message).toContain("127.0.0.1");
    expect(error!.message).toContain("ECONNREFUSED");
  });

  test("ColdTlsDialGate enforces FIFO admission, idempotent release, and clean abort eviction", async () => {
    expect(DEFAULT_MAX_CONCURRENT_COLD_TLS_DIALS).toBe(4);
    const gate = new ColdTlsDialGate(2);
    const r1 = await gate.acquire();
    const r2 = await gate.acquire();
    expect(gate.inFlightCount).toBe(2);
    expect(gate.queuedCount).toBe(0);

    const grantedOrder: string[] = [];
    const abortMid = new AbortController();
    const p3 = gate.acquire().then(release => { grantedOrder.push("w3"); return release; });
    const pAbort = gate.acquire(abortMid.signal).then(release => { grantedOrder.push("abort"); return release; });
    const p4 = gate.acquire().then(release => { grantedOrder.push("w4"); return release; });
    expect(gate.queuedCount).toBe(3);

    abortMid.abort(new Error("caller-cancelled"));
    await expect(pAbort).rejects.toThrow("caller-cancelled");
    expect(gate.queuedCount).toBe(2);
    expect(gate.inFlightCount).toBe(2);

    // Duplicate release of r1 must not over-release a second slot.
    r1();
    r1();
    const r3 = await p3;
    expect(grantedOrder).toEqual(["w3"]);
    expect(gate.inFlightCount).toBe(2);
    expect(gate.queuedCount).toBe(1);

    r2();
    const r4 = await p4;
    expect(grantedOrder).toEqual(["w3", "w4"]);
    expect(gate.inFlightCount).toBe(2);
    expect(gate.queuedCount).toBe(0);

    r3();
    r4();
    expect(gate.inFlightCount).toBe(0);
    expect(gate.queuedCount).toBe(0);
  });

  test("configurePinnedAgent caps concurrent cold TLS dials, bypasses reused sockets, and releases aborted waiters", async () => {
    const ca = createCertificateAuthority({ commonName: "cold-tls gate fixture ca", validityDays: 1 });
    const leaf = issueServerLeaf(ca, "cold-tls gate fixture ca", ["127.0.0.1"]);
    const tlsSrv = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
      req.resume();
      req.on("end", () => setTimeout(() => res.end("ok"), 30));
    });
    cleanupServers.push(tlsSrv);
    await new Promise<void>(resolve => tlsSrv.listen(0, "127.0.0.1", resolve));
    const tlsPort = (tlsSrv.address() as AddressInfo).port;

    let stalledAccepts = 0;
    const stalledPort = await listenStalledTcp(() => { stalledAccepts += 1; });
    let unusedAccepts = 0;
    const unusedPort = await listenStalledTcp(() => { unusedAccepts += 1; });

    const gate = new ColdTlsDialGate(2);
    const agent = configurePinnedAgent(
      new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 32, ca: ca.certPem }),
      { getIdleSocketTimeoutMs: () => 10_000, coldTlsDialGate: gate },
    );

    const httpsGet = (port: number, signal?: AbortSignal) => new Promise<{ status: number; reused: boolean }>((resolve, reject) => {
      const req = https.request({ host: "127.0.0.1", port, method: "GET", agent, signal }, res => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, reused: Boolean((req as { reusedSocket?: boolean }).reusedSocket) }));
      });
      req.on("error", reject);
      req.end();
    });

    try {
      // 1. Burst 10 cold HTTPS requests: concurrent cold handshakes stay <= 2 and permits release before slow responses end.
      let peakInFlight = 0;
      const sample = setInterval(() => {
        if (gate.inFlightCount > peakInFlight) peakInFlight = gate.inFlightCount;
      }, 1);
      const burst = await Promise.all(Array.from({ length: 10 }, () => httpsGet(tlsPort)));
      clearInterval(sample);
      expect(burst.every(entry => entry.status === 200)).toBe(true);
      expect(peakInFlight).toBeLessThanOrEqual(2);
      expect(gate.inFlightCount).toBe(0);
      expect(gate.queuedCount).toBe(0);

      // 2. Saturate all cold-TLS slots with stalled TLS handshakes; warm pooled keep-alive reuse must NOT block.
      const stall1 = new AbortController();
      const stall2 = new AbortController();
      const pStall1 = httpsGet(stalledPort, stall1.signal).catch(err => err);
      const pStall2 = httpsGet(stalledPort, stall2.signal).catch(err => err);
      await waitFor(() => gate.inFlightCount === 2 && stalledAccepts === 2);

      const warmResult = await httpsGet(tlsPort);
      expect(warmResult).toEqual({ status: 200, reused: true });
      expect(gate.inFlightCount).toBe(2);

      // 3. A queued cold request that aborts before getting a slot is evicted cleanly and never dials its target.
      const queuedAbort = new AbortController();
      const pQueued = httpsGet(unusedPort, queuedAbort.signal);
      await waitFor(() => gate.queuedCount === 1);
      queuedAbort.abort(new Error("queued-abort"));
      await expect(pQueued).rejects.toThrow();
      expect(gate.queuedCount).toBe(0);
      expect(unusedAccepts).toBe(0);

      // 4. Aborting the stalled handshakes releases every permit back to 0.
      stall1.abort();
      stall2.abort();
      await Promise.all([pStall1, pStall2]);
      await waitFor(() => gate.inFlightCount === 0 && gate.queuedCount === 0);
    } finally {
      agent.destroy();
    }
  });

  test("sendExactly and pinnedHttpGet share the cold TLS dial gate and evict aborted queued callers", async () => {
    setMaxConcurrentColdTlsDialsForTests(2);
    let stalledAccepts = 0;
    const stalledPort = await listenStalledTcp(() => { stalledAccepts += 1; });
    let queuedTargetAccepts = 0;
    const queuedPort = await listenStalledTcp(() => { queuedTargetAccepts += 1; });

    const stall1 = new AbortController();
    const stall2 = new AbortController();
    const pStall1 = sendExactly(
      new URL(`https://127.0.0.1:${stalledPort}/v1internal:loadCodeAssist`),
      new Headers(),
      new Uint8Array(),
      stall1.signal,
      5_000,
      5_000,
    ).catch(err => err);
    const pStall2 = sendExactly(
      new URL(`https://127.0.0.1:${stalledPort}/v1internal:fetchUserInfo`),
      new Headers(),
      new Uint8Array(),
      stall2.signal,
      5_000,
      5_000,
    ).catch(err => err);
    await waitFor(() => sharedColdTlsDialGate.inFlightCount === 2 && stalledAccepts === 2);

    const queuedSendAbort = new AbortController();
    const queuedPinnedAbort = new AbortController();
    const pQueuedSend = sendExactly(
      new URL(`https://127.0.0.1:${queuedPort}/v1internal:fetchAvailableModels`),
      new Headers(),
      new Uint8Array(),
      queuedSendAbort.signal,
      5_000,
      5_000,
    );
    const pQueuedPinned = pinnedHttpGet(
      `https://queued.invalid:${queuedPort}/probe`,
      { address: "127.0.0.1", family: 4 },
      queuedPinnedAbort.signal,
      { rejectUnauthorized: false, connectTimeoutMs: 5_000 },
    );

    await waitFor(() => sharedColdTlsDialGate.queuedCount === 2);
    expect(queuedTargetAccepts).toBe(0);

    queuedSendAbort.abort(new Error("cancel-send"));
    queuedPinnedAbort.abort(new Error("cancel-pinned"));
    await expect(pQueuedSend).rejects.toMatchObject({ name: "AgyUpstreamSendError", phase: "aborted", bytesWritten: 0 });
    await expect(pQueuedPinned).rejects.toThrow("cancel-pinned");
    expect(sharedColdTlsDialGate.queuedCount).toBe(0);
    expect(queuedTargetAccepts).toBe(0);

    stall1.abort();
    stall2.abort();
    await Promise.all([pStall1, pStall2]);
    await waitFor(() => sharedColdTlsDialGate.inFlightCount === 0 && sharedColdTlsDialGate.queuedCount === 0);
  });
});
