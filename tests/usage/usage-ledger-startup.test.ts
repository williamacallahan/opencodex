import { trimTest } from "../helpers/archive-host";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { loginRestartingResponse } from "../../src/codex/auth-api/http";
import { inferenceRefused, isDraining, tryAcquireNativeMainProfileClaim } from "../../src/server/lifecycle";
import { acceptSystemRestart } from "../../src/server/management/system-restart";
import { stopUsageLedgerRetention } from "../../src/server/usage-ledger-retention";
import { activateFencedLedgerAppends, appendFencedLedgerRow, freezeLedgerAppends, heldLedgerAppendsDrained, resumeLedgerAppends } from "../../src/usage/ledger-append";
import { openLedgerSuccessor } from "../../src/usage/ledger-append-io";
import { appendUsageEntry, usageLedgerAppendFailureStats } from "../../src/usage/log";
import { runReady } from "../../src/cli/ready";
import { probeReadiness } from "../../src/server/proxy-liveness";
import { acquireSpendLedgerOwner, mintSpendLedgerStorage } from "../../src/lib/spend-ledger-owner";
import { setArchiveStorageProbeForTests } from "../../src/usage/archive-binding";
import { bindArchiveStore } from "../../src/usage/archive-catalog";
import { deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { MIN_USAGE_LEDGER_MAX_BYTES } from "../../src/usage/retention-contract";
import { startServer, waitForFailedStartRollback } from "../../src/server";
import { createReadinessGate } from "../../src/server/readiness";
import { setUsageLedgerAdmissionStatus, usageLedgerUnderPressure } from "../../src/usage/ledger-admission";
import { setUsageLedgerStartupTestOptions } from "../../src/server/usage-ledger-retention";
import type { OcxConfig } from "../../src/types";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { ARCHIVE_MOUNT, HOME_MOUNT, row } from "../helpers/trim-home";

const LEDGER = row("a1", 5) + row("a2", 5) + row("a3", 5);
const OWNER_CHILD = join(import.meta.dir, "..", "helpers", "spend-ledger-owner-child.ts");

let home = "";
let previousHome: string | undefined;
let upstream: ReturnType<typeof Bun.serve> | null = null;
let upstreamRequests = 0;
const servers = new Set<ReturnType<typeof startServer>>();

const ledgerPath = (): string => join(home, "usage.jsonl");
const ledgerBytes = (): string => readFileSync(ledgerPath(), "utf8");
const gatePath = (): string => `${home}.startup-gate`;
const openGate = (): void => writeFileSync(gatePath(), "");

const heldWorker = (): Worker =>
  new Worker(new URL("../helpers/gated-startup-worker.ts", import.meta.url).href, { env: { ...process.env } });

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-ledger-startup-")));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(join(home, "usage-archive"), { mode: 0o700 });
  setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === join(home, "usage-archive") ? ARCHIVE_MOUNT : HOME_MOUNT) });
  setUsageLedgerStartupTestOptions({ spawn: heldWorker });
  upstreamRequests = 0;
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    upstreamRequests += 1;
    return Response.json({ id: "chatcmpl-startup", object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "served" }, finish_reason: "stop" }] });
  } });
});

afterEach(async () => {
  for (const server of servers) { servers.delete(server); await server.stop(true); }
  await upstream?.stop(true);
  upstream = null;
  deactivateFencedLedgerAppends();
  setUsageLedgerAdmissionStatus("ready");
  setUsageLedgerStartupTestOptions(undefined);
  setArchiveStorageProbeForTests(null);
  for (const suffix of [".startup-gate", ".startup-spawned"]) rmSync(`${home}${suffix}`, { force: true });
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function configure(usageLedgerMaxBytes?: number): void {
  saveConfig({ port: 0, hostname: "127.0.0.1", websockets: true, defaultProvider: "stub", providers: { stub: {
    adapter: "openai-chat", baseUrl: `http://127.0.0.1:${upstream!.port}/v1`, allowPrivateNetwork: true, authMode: "key", apiKey: "synthetic",
  } }, ...(usageLedgerMaxBytes === undefined ? {} : { usageLedgerMaxBytes }) } as OcxConfig);
}

/** The server's own startup sync is not under test: its readiness gate is marked ready, so `/readyz` reports only the ledger. */
function start(): ReturnType<typeof startServer> {
  const readinessGate = createReadinessGate();
  readinessGate.markReady();
  const server = startServer(0, { readinessGate });
  servers.add(server);
  return server;
}

const get = (server: ReturnType<typeof startServer>, path: string): Promise<Response> => fetch(new URL(path, server.url));
const chat = (server: ReturnType<typeof startServer>): Promise<Response> => fetch(new URL("/v1/chat/completions", server.url), {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "stub/test", stream: false, messages: [{ role: "user", content: "hello" }] }),
});

interface RetentionStatus { phase?: string; reason?: string }
async function retention(server: ReturnType<typeof startServer>): Promise<RetentionStatus> {
  const response = await managementFetch(new URL("/api/settings", server.url));
  expect(response.status).toBe(200);
  return ((await response.json()) as { usageLedgerRetention: RetentionStatus }).usageLedgerRetention;
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** The lease as a second process sees it: acquired only once every reference in this one is gone. */
async function secondProcessAcquires(): Promise<string> {
  const child = Bun.spawn([process.execPath, OWNER_CHILD], {
    env: { ...process.env, OPENCODEX_HOME: home, OCX_SPEND_OWNER_CHILD: "{}" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return (JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { status: string }).status;
}

function bindHome(): void {
  const lease = acquireSpendLedgerOwner(home);
  try {
    const state = bindArchiveStore(home, mintSpendLedgerStorage("usage-store.json"));
    if (state.state !== "bound") throw new Error(`expected a bound home, got ${state.state}`);
  } finally { lease.release(); }
}

const rowsIn = (text: string): number => text.split("\n").filter(Boolean).length;

describe("usage ledger startup", () => {
  test("a nonempty unbound home with a limit holds the data plane until startup finishes, then admits exactly one new row", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const server = start();

    expect((await get(server, "/healthz")).status).toBe(200);
    expect((await get(server, "/readyz")).status).toBe(503);
    const refused = await chat(server);
    expect(refused.status).toBe(503);
    // Not a restart: no restart marker, code or wording, and no work unrelated to the ledger is refused with it.
    expect(refused.headers.get("x-opencodex-restarting")).toBeNull();
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("usage_ledger_not_ready");
    expect(isDraining()).toBe(false);
    expect(loginRestartingResponse()).toBeNull();
    const claim = tryAcquireNativeMainProfileClaim();
    expect(claim).not.toBeNull();
    claim?.release();
    const readyz = await get(server, "/readyz");
    expect(((await readyz.json()) as { status: string }).status).toBe("pending");
    expect(upstreamRequests).toBe(0);
    expect((await retention(server)).phase).toBe("starting");
    expect((await get(server, "/api/usage")).status).toBe(401);
    expect((await managementFetch(new URL("/api/usage", server.url))).status).toBe(503);
    expect(ledgerBytes()).toBe(LEDGER);

    openGate();
    await until(async () => (await get(server, "/readyz")).status === 200, "readiness after startup");

    expect(ledgerBytes()).toBe(LEDGER);
    expect((await retention(server)).phase).toBe("idle");
    expect((await chat(server)).status).toBe(200);
    expect(upstreamRequests).toBe(1);
    await until(() => rowsIn(ledgerBytes()) === rowsIn(LEDGER) + 1, "usage row written by worker");
    expect(ledgerBytes().startsWith(LEDGER)).toBe(true);
  });

  trimTest("a bound home restarted with the limit unset still resolves, replays and serves", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    bindHome();
    configure();
    const server = start();

    expect((await get(server, "/readyz")).status).toBe(503);
    expect((await chat(server)).status).toBe(503);
    expect(upstreamRequests).toBe(0);

    openGate();
    await until(async () => (await get(server, "/readyz")).status === 200, "readiness after startup");

    expect((await retention(server)).phase).toBe("idle");
    expect((await chat(server)).status).toBe(200);
    await until(() => rowsIn(ledgerBytes()) === rowsIn(LEDGER) + 1, "usage row written by worker");
    expect(ledgerBytes().startsWith(LEDGER)).toBe(true);
  });

  test("an invalid marker fences the ledger: turns and history readers are refused and no plain writer appends", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    writeFileSync(join(home, "usage-store.json"), "{not json");
    openGate();
    configure();
    const server = start();

    await until(async () => (await retention(server)).phase === "fenced", "the fenced phase");

    expect((await retention(server)).reason).toBeDefined();
    expect((await get(server, "/healthz")).status).toBe(200);
    const readyz = await get(server, "/readyz");
    expect(readyz.status).toBe(503);
    expect(((await readyz.json()) as { status: string }).status).toBe("failed");
    // `ocx ready --wait` stops on the terminal state instead of polling to its timeout.
    const printed: string[] = [];
    const exitCode = await runReady({ json: true, wait: true, timeoutSeconds: 30 }, {
      findLive: async () => ({ pid: process.pid, port: server.port!, hostname: "127.0.0.1" }),
      probe: (port, opts) => probeReadiness(port, opts), sleep: async () => { throw new Error("polled a terminal state"); },
      stdout: { log: line => printed.push(line) },
    });
    expect(exitCode).toBe(1);
    expect(JSON.parse(printed[0]!)).toMatchObject({ ready: false, status: "failed" });
    expect((await chat(server)).status).toBe(503);
    expect(upstreamRequests).toBe(0);
    const history = await managementFetch(new URL("/api/usage", server.url));
    expect(history.status).toBe(503);
    expect(((await history.json()) as { error: string }).error).toBe("usage_ledger_unavailable");
    expect(ledgerBytes()).toBe(LEDGER);
    expect(readFileSync(join(home, "usage-store.json"), "utf8")).toBe("{not json");
  });

  test("an open Responses WebSocket is refused a new turn while the ledger is not ready, and served once it is", async () => {
    configure();
    const server = start();
    await until(async () => (await get(server, "/readyz")).status === 200, "readiness");
    const url = new URL("/v1/responses", server.url);
    url.protocol = "ws:";
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("websocket failed to open")), { once: true });
    });
    const nextFrame = (): Promise<string> => new Promise(resolve => socket.addEventListener("message", event => resolve(String(event.data)), { once: true }));
    try {
      setUsageLedgerAdmissionStatus("pending");
      const refused = nextFrame();
      socket.send(JSON.stringify({ type: "response.create", model: "stub/test", input: "hello" }));
      expect(await refused).toContain("503");
      expect(upstreamRequests).toBe(0);
      expect(existsSync(ledgerPath())).toBe(false);

      setUsageLedgerAdmissionStatus("ready");
      const served = nextFrame();
      socket.send(JSON.stringify({ type: "response.create", model: "stub/test", input: "hello" }));
      await served;
      await until(() => upstreamRequests === 1, "the admitted turn to reach the upstream");
    } finally { socket.close(); }
  });

  test("stopping while the startup worker runs releases the lease and leaves exactly the persisted rows", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const server = start();
    await until(() => existsSync(`${home}.startup-spawned`), "the startup worker to start");

    await server.stop(true);
    servers.delete(server);

    expect(await secondProcessAcquires()).toBe("acquired");
    expect(ledgerBytes()).toBe(LEDGER);
    expect(existsSync(join(home, "usage-store.json"))).toBe(false);
  });

  test("a listener that fails to start leaves the home unowned and the ledger as it was", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("taken") });
    try {
      let failure: unknown;
      try { startServer(occupied.port); } catch (error) { failure = error; }
      expect(failure).toBeDefined();
      await waitForFailedStartRollback(failure);
    } finally { await occupied.stop(true); }
    openGate();
    await Bun.sleep(100);

    expect(await secondProcessAcquires()).toBe("acquired");
    expect(ledgerBytes()).toBe(LEDGER);
    expect(existsSync(join(home, "usage-store.json"))).toBe(false);
    expect(existsSync(`${home}.startup-spawned`)).toBe(false);
  });

  test("a markerless home with no limit takes the plain path: ready at once, nothing bound, one row appended", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure();
    const server = start();

    expect((await get(server, "/readyz")).status).toBe(200);
    expect((await retention(server)).phase).toBeUndefined();
    expect((await chat(server)).status).toBe(200);

    expect(readdirSync(join(home, "usage-archive"))).toEqual([]);
    expect(existsSync(join(home, "usage-store.json"))).toBe(false);
    await until(() => rowsIn(ledgerBytes()) === rowsIn(LEDGER) + 1, "usage row written by worker");
    expect(ledgerBytes().startsWith(LEDGER)).toBe(true);
  });

  test("a transient refusal keeps the ledger pending and retries until startup succeeds, without a restart", async () => {
    setUsageLedgerStartupTestOptions({ spawn: heldWorker }, { retryDelaysMs: [30, 30], steadyDelayMs: 30 });
    writeFileSync(ledgerPath(), LEDGER);
    openGate();
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const server = start();
    // An appender this process already holds makes the first attempts answer "appender-frozen".
    activateFencedLedgerAppends();

    await Bun.sleep(150);
    expect((await retention(server)).phase).toBe("starting");
    expect((await chat(server)).status).toBe(503);

    deactivateFencedLedgerAppends();
    await until(async () => (await retention(server)).phase === "idle", "startup to succeed on a retry");
    expect((await chat(server)).status).toBe(200);
    expect(ledgerBytes().startsWith(LEDGER)).toBe(true);
  });

  test("a transient refusal that never clears fences with its reason once the retry budget is spent", async () => {
    setUsageLedgerStartupTestOptions({ spawn: heldWorker }, { retryDelaysMs: [20], steadyDelayMs: 20, retryBudgetMs: 120 });
    writeFileSync(ledgerPath(), LEDGER);
    openGate();
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const server = start();
    activateFencedLedgerAppends();

    await until(async () => (await retention(server)).phase === "fenced", "the fence after the budget");
    expect((await retention(server)).reason).toBe("appender-frozen");
    expect(ledgerBytes()).toBe(LEDGER);
  });

  test("startup with no outcome in time fences with startup-timeout, and a late outcome changes nothing", async () => {
    setUsageLedgerStartupTestOptions({ spawn: heldWorker }, { decisionMs: 100 });
    writeFileSync(ledgerPath(), LEDGER);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const server = start();

    await until(async () => (await retention(server)).phase === "fenced", "the startup timeout");
    expect((await retention(server)).reason).toBe("startup-timeout");
    expect((await chat(server)).status).toBe(503);

    openGate();
    await Bun.sleep(300);
    expect((await retention(server)).phase).toBe("fenced");
    expect((await chat(server)).status).toBe(503);
    expect(upstreamRequests).toBe(0);
    expect(ledgerBytes()).toBe(LEDGER);
  });

  test("a second start on the same home joins the first, and a failed one leaves it serving", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const first = start();
    await until(() => existsSync(`${home}.startup-spawned`), "the startup worker to start");

    const joined = start();
    await joined.stop(true);
    servers.delete(joined);
    const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("taken") });
    try {
      let failure: unknown;
      try { startServer(occupied.port); } catch (error) { failure = error; }
      expect(failure).toBeDefined();
      await waitForFailedStartRollback(failure);
    } finally { await occupied.stop(true); }
    expect((await retention(first)).phase).toBe("starting");

    openGate();
    await until(async () => (await retention(first)).phase === "idle", "the first server's startup to finish");
    expect((await chat(first)).status).toBe(200);
    await until(() => rowsIn(ledgerBytes()) === rowsIn(LEDGER) + 1, "usage row written by worker");
  });

  test("a restart whose retention worker has not exited takes the parent-exit handoff", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    start();
    await until(() => existsSync(`${home}.startup-spawned`), "the startup worker to start");
    expect(await stopUsageLedgerRetention(0)).toBe(false);

    const starts: boolean[] = [];
    let scheduled: (() => void | Promise<void>) | null = null;
    acceptSystemRestart({
      isDraining: () => false, getActiveTurnCount: () => 0, isSupervisedServiceChild: () => false, listenPort: () => 10123,
      schedule: fn => { scheduled = fn; }, scheduleDeadline: () => () => {}, now: () => 10_000, setDraining: () => {},
      drainAndShutdown: async () => {}, stopListener: () => {}, spawnStart: (_port, waitForHealth) => { starts.push(waitForHealth !== false); },
      markRecycling: () => {}, exitProcess: () => {},
    });
    await scheduled!();
    expect(starts).toEqual([false]);
  });

  trimTest("an append on a bound home after the lease was released is refused and counted, and the ledger is not written", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const server = start();
    openGate();
    await until(async () => (await retention(server)).phase === "idle", "startup");
    await server.stop(true);
    servers.delete(server);
    const failuresBefore = usageLedgerAppendFailureStats().count;

    expect(() => appendUsageEntry({ requestId: "late", timestamp: 1_700_000_000_999, provider: "mock", model: "m" })).toThrow();

    expect(usageLedgerAppendFailureStats().count).toBe(failuresBefore + 1);
    expect(ledgerBytes()).toBe(LEDGER);
  });

  trimTest("Logs after a plain start and then a bound start in one process hold only the bound ledger's entries", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    configure();
    const plain = start();
    await plain.stop(true);
    servers.delete(plain);

    const replaced = row("b1", 5) + row("b2", 5);
    writeFileSync(ledgerPath(), replaced);
    configure(MIN_USAGE_LEDGER_MAX_BYTES);
    const bound = start();
    openGate();
    await until(async () => (await retention(bound)).phase === "idle", "the bound startup");

    const logs = await managementFetch(new URL("/api/logs", bound.url));
    expect(logs.status).toBe(200);
    const ids = JSON.stringify(await logs.json());
    expect(ids).toContain("b1");
    expect(ids).toContain("b2");
    expect(ids).not.toContain("a1");
  });

  trimTest("a frozen appender with its journal at three quarters turns inference away, and the held rows land in order once it resumes", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    bindHome();
    configure();
    openGate();
    const server = start();
    await until(async () => (await get(server, "/readyz")).status === 200, "readiness after startup");

    const { fence } = freezeLedgerAppends();
    const ids = Array.from({ length: 192 }, (_, index) => `p${String(index).padStart(3, "0")}`);
    for (const id of ids.slice(0, 100)) appendFencedLedgerRow(row(id, 5), () => {});
    // Below three quarters of the row cap a frozen appender still takes turns.
    expect(inferenceRefused()).toBe(false);
    for (const id of ids.slice(100)) appendFencedLedgerRow(row(id, 5), () => {});

    expect(inferenceRefused()).toBe(true);
    const refused = await chat(server);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("usage_ledger_not_ready");
    expect((await get(server, "/readyz")).status).toBe(503);
    expect(upstreamRequests).toBe(0);

    resumeLedgerAppends(fence, openLedgerSuccessor(ledgerPath()));
    await heldLedgerAppendsDrained();
    expect(inferenceRefused()).toBe(false);
    expect((await chat(server)).status).toBe(200);
    const positions = ids.map(id => ledgerBytes().indexOf(`"requestId":"${id}"`));
    expect(positions.every(position => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  trimTest("a fenced ledger answers its terminal refusal without retry advice, whatever its journal holds", async () => {
    writeFileSync(ledgerPath(), LEDGER);
    bindHome();
    configure();
    openGate();
    const server = start();
    await until(async () => (await get(server, "/readyz")).status === 200, "readiness after startup");

    freezeLedgerAppends();
    for (let index = 0; index < 192; index += 1) appendFencedLedgerRow(row(`q${index}`, 5), () => {});
    for (const name of readdirSync(home).filter(file => file.startsWith("usage-replay-"))) rmSync(join(home, name));
    try { appendFencedLedgerRow(row("after-loss", 5), () => {}); } catch { /* the journal is gone: the row is refused */ }
    await until(async () => (await retention(server)).phase === "fenced", "the fence");

    // The journal is still above the watermark, which must not turn a terminal refusal into "starting, retry".
    expect(usageLedgerUnderPressure()).toBe(true);
    const refused = await chat(server);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBeNull();
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain("unavailable");
    const readyz = await get(server, "/readyz");
    expect(readyz.status).toBe(503);
    expect(((await readyz.json()) as { status: string }).status).toBe("failed");
  });
});
