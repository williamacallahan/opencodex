import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pinnedHttpGet } from "../../src/lib/pinned-http";
import { pinnedDialOptions } from "../../src/lib/pinned-dial";
import { describeUpstreamTransportError, sendExactly } from "../../src/server/agy-passthrough-send";

describe("pinned dial", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
    server = undefined;
  });

  async function listenIpv4Only(): Promise<number> {
    server = createServer((_req, res) => { res.end("ok"); });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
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
});
