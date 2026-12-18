/**
 * The `agy` pass-through lane through the real public listener. Google is a loopback capture server
 * named by the operator's provider row; every credential is synthetic and any `fetch` to another
 * origin fails the case. Requests reach the hub through `node:http`, which, like agy, sends no
 * `Accept` header unless told to, so header preservation is observable end to end.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUnlabelledShapeLogForTests } from "../../src/server/agy-unlabelled-shape";
import { gzipSync } from "node:zlib";
import { saveConfig } from "../../src/config";
import { clearGenericFailoverHealth } from "../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential, setAccountPaused } from "../../src/oauth/store";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { resetAgyAccountState } from "../../src/server/agy-passthrough-accounts";
import { clearAccountQuotaCache } from "../../src/providers/quota";
import type { OcxConfig } from "../../src/types";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

type Captured = { method: string; path: string; query: string; headers: Headers; bytes: Uint8Array };
type Answer = { status: number; headers: Record<string, string | string[] | undefined>; text: string };
const hubKey = `ocx_data_${"a".repeat(40)}`;
const otherKey = `ocx_data_${"b".repeat(40)}`;
const agyAgent = "antigravity/cli/1.5.12 (aidev_client; os_type=darwin; arch=arm64; cl=1; auth_method=consumer)";
const generate = String.raw`{"project":"synthetic-project-two","requestId":"agent-x","request":{"contents":[{"role":"user","parts":[{"text":"café a"}]}],"sessionId":"s"},"model":"gemini-3.8-flash-low","userAgent":"antigravity","requestType":"agent","future":{"n":9007199254740993,"dup":1,"dup":2}}`;
const sse = 'data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]}}]}}\r\n\r\n';

// Per-request telemetry, the refusals and Google failures these cases provoke, and the shape log.
const logs = captureConsoleEachTest(["info", "warn", "error"]);
const ALLOWED_LOGS = [
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
  /^\[opencodex\] level=info event=agy\.unlabelled_generate_shape /,
  /^\[opencodex\] level=warn upstream failure /,
  /^\[agy-passthrough\] local refusal \{/,
  /^\[local-control\] socket path is too long; ocx link status will use the TCP listener$/,
];
afterEach(() => {
  expect(unexpectedLines([...logs.lines("info"), ...logs.lines("warn"), ...logs.lines("error")], ALLOWED_LOGS)).toEqual([]);
});

describe("agy pass-through public HTTP lane", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let savedFetch: typeof fetch;
  let release: (() => void) | undefined;
  let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;
  let upstream: ReturnType<typeof Bun.serve> | undefined;
  let calls: Captured[];
  let reply: (captured: Captured) => Response;
  let unexpected: number;
  let tokens: Record<string, string>;

  beforeEach(async () => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-agy-passthrough-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    release = acquireOwnedSpendHome();
    calls = []; unexpected = 0;
    reply = () => new Response(sse, { headers: { "content-type": "text/event-stream", "x-google-fixture": "kept" } });
    clearGenericFailoverHealth(); clearPoolRotationState(); resetAgyAccountState(); clearAccountQuotaCache();
    for (const slot of ["one", "two", "three"]) {
      await saveCredential("google-antigravity", { access: `synthetic-pool-${slot}`, refresh: `synthetic-refresh-${slot}`,
        expires: Date.now() + 3_600_000, accountId: `synthetic-${slot}`, projectId: `synthetic-project-${slot}` });
    }
    tokens = Object.fromEntries(getAccountSet("google-antigravity")!.accounts.map(row => [row.credential.projectId!, `Bearer ${row.credential.access}`]));
    upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const url = new URL(req.url);
      const captured = { method: req.method, path: url.pathname, query: url.search, headers: req.headers, bytes: new Uint8Array(await req.arrayBuffer()) };
      calls.push(captured);
      return reply(captured);
    } });
    savedFetch = globalThis.fetch;
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === upstream?.url.origin || (proxy && url.origin === `http://127.0.0.1:${proxy.port}`)) return savedFetch(input, init);
      unexpected++;
      throw new Error("agy fixture blocked unexpected network");
    }, { preconnect() {} }) as typeof fetch;
  });

  afterEach(async () => {
    try {
      await proxy?.stop(true); proxy = undefined;
      await upstream?.stop(true); upstream = undefined;
      await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
      expect(unexpected).toBe(0);
    } finally {
      globalThis.fetch = savedFetch;
      clearGenericFailoverHealth(); clearPoolRotationState(); resetAgyAccountState(); clearAccountQuotaCache();
      release?.(); release = undefined;
      if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      await removeTreeAfterBackgroundWork(home);
    }
  });

  async function launch(options: { allowedProviders?: string[]; nativeHarnessOnly?: boolean; agyFailover?: { enabled?: boolean; autoSwitchThreshold?: number } } = {}) {
    const config: OcxConfig = {
      port: 0, hostname: "0.0.0.0", defaultProvider: "google-antigravity", nativeHarnessOnly: options.nativeHarnessOnly ?? true,
      apiKeys: [
        { id: "agy", name: "fixture-agy", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z", ...(options.allowedProviders ? { allowedProviders: options.allowedProviders } : {}) },
        { id: "other", name: "fixture-other", key: otherKey, createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: ["anthropic"] },
      ],
      providers: {
        "google-antigravity": {
          adapter: "google", authMode: "oauth", baseUrl: upstream!.url.origin, allowPrivateNetwork: true, googleMode: "cloud-code-assist", models: ["gemini-3.8-flash"], liveModels: false,
          ...(options.agyFailover ? { oauthAccountFailover: options.agyFailover } : {}),
        },
        anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com", models: ["claude-sonnet-4-5"], liveModels: false },
      },
      clientIntegrations: { codex: false }, checkForUpdates: false, syncResumeHistory: false,
    } as OcxConfig;
    saveConfig(config);
    proxy = (await import("../../src/server")).startServer(0);
  }

  function post(method: string, body: string | Uint8Array, headers: Record<string, string> = {}, key = hubKey, path = `/agy/v1internal:${method}`): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const outgoing = request({ host: "127.0.0.1", port: proxy!.port, path, method: "POST", headers: {
        "content-type": "application/json", "accept-encoding": "gzip", "user-agent": agyAgent, authorization: "Bearer caller-own-token",
        "x-forwarded-for": "203.0.113.9", "x-request-id": "envoy-generated", "x-envoy-attempt-count": "1",
        "x-opencodex-api-key": key, cookie: "c=1", "x-future-client": "opaque", ...headers,
      } }, message => {
        let text = "";
        message.setEncoding("utf8");
        message.on("data", chunk => { text += chunk; });
        message.on("end", () => resolve({ status: message.statusCode ?? 0, headers: message.headers, text }));
      });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }

  function get(path: string, headers: Record<string, string> = {}, key = hubKey): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const outgoing = request({ host: "127.0.0.1", port: proxy!.port, path, method: "GET", headers: {
        "accept-encoding": "gzip", "user-agent": agyAgent, authorization: "Bearer caller-own-token",
        "x-forwarded-for": "203.0.113.9", "x-request-id": "envoy-generated", "x-envoy-attempt-count": "1",
        "x-opencodex-api-key": key, cookie: "c=1", "x-future-client": "opaque", ...headers,
      } }, message => {
        let text = "";
        message.setEncoding("utf8");
        message.on("data", chunk => { text += chunk; });
        message.on("end", () => resolve({ status: message.statusCode ?? 0, headers: message.headers, text }));
      });
      outgoing.on("error", reject);
      outgoing.end();
    });
  }

  test("forwards agy's bytes, path, query and headers unchanged except the pooled bearer", async () => {
    await launch();
    const response = await post("streamGenerateContent?alt=sse", generate, { "x-user-id": "claude-oc:session-1", "x-lgw-cache-key": "claude-oc:conversation-1", "x-lgw-client-host": "laptop-1", "x-lgw-client-address": "192.0.2.66" });
    expect(response.status).toBe(200);
    expect(response.text).toBe(sse);
    expect(response.headers["x-google-fixture"]).toBe("kept");
    expect(calls).toHaveLength(1);
    const sent = calls[0]!;
    expect(sent.bytes).toEqual(new TextEncoder().encode(generate));
    expect(sent.path).toBe("/v1internal:streamGenerateContent");
    expect(sent.query).toBe("?alt=sse");
    expect(sent.headers.get("authorization")).toBe(tokens["synthetic-project-two"]);
    expect(sent.headers.get("user-agent")).toBe(agyAgent);
    expect(sent.headers.get("accept-encoding")).toBe("gzip");
    expect(sent.headers.get("x-future-client")).toBe("opaque");
    // Exactly agy's end-to-end headers: nothing added (no Accept), and nothing the hub's proxies added.
    expect([...sent.headers.keys()].sort()).toEqual(
      ["accept-encoding", "authorization", "connection", "content-length", "content-type", "host", "user-agent", "x-future-client"]);
    // The launcher's attribution is recorded on the hub's row and never sent to Google.
    const row = getRequestLogEntries().find(entry => entry.workload === "claude-oc:session-1");
    expect(row?.clientHost).toBe("laptop-1");
  });

  describe("agy's own session from the request body", () => {
    const trajectory = "3f0b6c1e-8d2a-4b7e-9c51-2a6d8e4f1b07";
    const cascade = "9a7c2e4b-1f3d-4c8a-b6e2-5d0f7a1c3e94";
    const root = "c4e81a2f-6b9d-4e07-a3c5-8f2b1d6e9a40";
    const generation = (request: Record<string, unknown>) => JSON.stringify({
      project: "synthetic-project-two", requestId: "per-request-1", model: "gemini-3.8-flash-low",
      request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], ...request },
    });
    async function recorded(method: string, body: string | Uint8Array, headers: Record<string, string> = {}) {
      clearRequestLogsForTests();
      const response = await post(method, body, headers);
      expect(response.status).toBe(200);
      const sent = calls.at(-1)!;
      // A pass-through stays one: Google receives agy's exact bytes and headers.
      expect(sent.bytes).toEqual(typeof body === "string" ? new TextEncoder().encode(body) : body);
      expect([...sent.headers.keys()].sort()).toEqual(
        ["accept-encoding", "authorization", "connection", "content-length", "content-type", "host", "user-agent", "x-future-client", ...Object.keys(headers)].filter((name, index, all) => all.indexOf(name) === index).sort());
      // The row is finalized when the relayed stream ends, which can trail the response by a moment.
      for (let waited = 0; waited < 2_000 && getRequestLogEntries().length === 0; waited += 10) await Bun.sleep(10);
      const [row] = getRequestLogEntries();
      if (!row) throw new Error("no row recorded");
      return row;
    }

    test("the trajectory names the session and a non-root cascade names the agent", async () => {
      await launch();
      const labels = { trajectory_id: trajectory, cascade_id: cascade, root_cascade_id: root, request_id: "per-request-2" };
      const row = await recorded("streamGenerateContent?alt=sse", generation({ labels, sessionId: "1234567890123456789" }));
      expect(row).toMatchObject({ client: "antigravity_cli", harnessSessionId: trajectory, harnessAgentId: cascade,
        workload: `antigravity:${trajectory}`, workloadSource: "harness" });
      // The routing project and per-request ids are never recorded.
      for (const secret of ["synthetic-project-two", "per-request-1", "per-request-2"]) expect(JSON.stringify(row)).not.toContain(secret);
    });

    test("the root cascade itself is no agent", async () => {
      await launch();
      const row = await recorded("streamGenerateContent?alt=sse", generation({ labels: { trajectory_id: trajectory, cascade_id: root, root_cascade_id: root } }));
      expect(row.harnessSessionId).toBe(trajectory);
      expect(row).not.toHaveProperty("harnessAgentId");
    });

    test("without labels the decimal sessionId names the session", async () => {
      await launch();
      const row = await recorded("streamGenerateContent?alt=sse", generation({ sessionId: "1234567890123456789" }));
      expect(row).toMatchObject({ harnessSessionId: "1234567890123456789", workload: "antigravity:1234567890123456789", workloadSource: "harness" });
    });

    test("the Cloud Code session id with its leading minus names the session by its digits", async () => {
      await launch();
      const row = await recorded("streamGenerateContent?alt=sse", generation({ sessionId: "-1234567890123456789" }));
      expect(row).toMatchObject({ harnessSessionId: "1234567890123456789", workload: "antigravity:1234567890123456789" });
    });

    test("a gzip-compressed body names its session, and Google still receives the compressed bytes", async () => {
      await launch();
      const compressed = gzipSync(Buffer.from(generation({ labels: { trajectory_id: trajectory, cascade_id: cascade, root_cascade_id: root } })));
      const row = await recorded("streamGenerateContent?alt=sse", new Uint8Array(compressed), { "content-encoding": "gzip" });
      expect(row).toMatchObject({ harnessSessionId: trajectory, harnessAgentId: cascade });
    });

    test("labels after a large contents array and a string that spells out labels are read correctly", async () => {
      await launch();
      const decoy = `"request":{"labels":{"trajectory_id":"${cascade}"}}`;
      const late = await recorded("streamGenerateContent?alt=sse", generation({
        contents: [{ role: "user", parts: [{ text: `${decoy}${"x".repeat(2_000_000)}` }] }], labels: { trajectory_id: trajectory },
      }));
      expect(late.harnessSessionId).toBe(trajectory);
      const spelled = await recorded("streamGenerateContent?alt=sse", generation({ contents: [{ role: "user", parts: [{ text: decoy }] }] }));
      expect(spelled).not.toHaveProperty("harnessSessionId");
    });

    test("a writeTrajectoryAcls call names its session by its top-level trajectoryId", async () => {
      await launch();
      const row = await recorded("writeTrajectoryAcls", JSON.stringify({ trajectoryId: trajectory, acls: [] }));
      expect(row).toMatchObject({ harnessSessionId: trajectory, workload: `antigravity:${trajectory}` });
    });

    test("a generate request with no session logs its shape once and Google receives the same bytes", async () => {
      await launch();
      resetUnlabelledShapeLogForTests();
      {
        const body = generation({ extra: "zz-marker-77" });
        await recorded("streamGenerateContent?alt=sse", body);
        await recorded("streamGenerateContent?alt=sse", body);
        await recorded("streamGenerateContent?alt=sse", generation({ sessionId: "5" }));
        const shapes = logs.lines("info").filter(line => line.includes("agy.unlabelled_generate_shape"));
        expect(shapes).toHaveLength(1);
        // A field name outside the schema's own is never copied into the line.
        expect(shapes[0]).toContain("request_keys=\"contents,other\"");
        expect(shapes[0]).not.toContain("zz-marker-77");
        expect(shapes[0]).not.toContain("synthetic-project-two");
      }
    });

    describe("a call that names no session gets its class's own workload", () => {
      // agy builds a monitoring call's requestId as `<mode>/<random UUID>` and sets no labels on it.
      const monitoring = (request: Record<string, unknown> = {}) => JSON.stringify({
        project: "synthetic-project-two", requestId: "agent_monitoring/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", model: "gemini-3.8-flash-low",
        userAgent: "antigravity", requestType: "agent_monitoring",
        request: { contents: [{ role: "user", parts: [{ text: "zz-marker-prompt" }] }], generationConfig: {}, ...request },
      });

      test("a monitoring call is antigravity:monitoring, with the harness and address of any other call, and logs no shape", async () => {
        await launch();
        resetUnlabelledShapeLogForTests();
        {
          const generate = await recorded("streamGenerateContent?alt=sse", generation({ labels: { trajectory_id: trajectory } }));
          const row = await recorded("streamGenerateContent?alt=sse", monitoring());
          expect(row).toMatchObject({ client: "antigravity_cli", workload: "antigravity:monitoring", workloadSource: "hub" });
          expect(row).not.toHaveProperty("harnessSessionId");
          expect(row.clientAddress).toBe(generate.clientAddress);
          expect(row.userAgent).toBe(generate.userAgent);
          expect(logs.lines("info").join("\n")).not.toContain("agy.unlabelled_generate_shape");
        }
      });

      test("a monitoring call that carries a trajectory label is attributed to it, with no hub change", async () => {
        await launch();
        const row = await recorded("streamGenerateContent?alt=sse", monitoring({ labels: { trajectory_id: trajectory } }));
        expect(row).toMatchObject({ harnessSessionId: trajectory, workload: `antigravity:${trajectory}`, workloadSource: "harness" });
      });

      test("account, quota, model-list and analytics calls each have a fixed workload; any other method keeps the hub's label", async () => {
        await launch();
        for (const [method, workload] of [
          ["loadCodeAssist", "antigravity:account"], ["fetchUserInfo", "antigravity:account"], ["onboardUser", "antigravity:account"],
          ["retrieveUserQuotaSummary", "antigravity:quota"], ["fetchAvailableModels", "antigravity:models"],
          ["recordTrajectoryAnalytics", "antigravity:analytics"], ["listExperiments", "antigravity:via-opencodex"],
        ] as const) {
          const row = await recorded(method, JSON.stringify({ project: "synthetic-project-two" }));
          expect([method, row.workload, row.workloadSource, row.client]).toEqual([method, workload, "hub", "antigravity_cli"]);
        }
      });
    });

    test("a malformed, label-less or non-JSON body keeps the hub's label", async () => {
      await launch();
      const malformed = await recorded("streamGenerateContent?alt=sse", generation({ labels: { trajectory_id: "not-a-uuid" }, sessionId: "12ab" }));
      expect(malformed).toMatchObject({ workload: "antigravity:via-opencodex", workloadSource: "hub" });
      expect(malformed).not.toHaveProperty("harnessSessionId");
      const nonJson = await recorded("listExperiments", "not json at all");
      expect(nonJson).toMatchObject({ client: "antigravity_cli", workload: "antigravity:via-opencodex", workloadSource: "hub" });
      expect(nonJson).not.toHaveProperty("harnessSessionId");
    });
  });

  test("keeps project-less calls on the caller's account and learns and stores the project Google returns", async () => {
    await launch();
    let served = "";
    reply = captured => {
      served = captured.headers.get("authorization")!;
      return Response.json({ cloudaicompanionProject: "learned-project", currentTier: { id: "standard-tier" } });
    };
    const first = await post("loadCodeAssist", '{"metadata":{"ideType":"ANTIGRAVITY"}}');
    expect(first.status).toBe(200);
    expect(JSON.parse(first.text)).toEqual({ cloudaicompanionProject: "learned-project", currentTier: { id: "standard-tier" } });
    const owner = served;
    await post("loadCodeAssist", '{"metadata":{"ideType":"ANTIGRAVITY"}}');
    expect(served).toBe(owner);
    await post("loadCodeAssist", '{"metadata":{}}', { authorization: "Bearer another-caller" });
    expect(served).not.toBe(owner);
    // Google answered both callers with the same project, so both accounts now own it; a new caller
    // naming it may go to either owner, never to an account that does not own it.
    const owners = [owner, served];
    reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
    await post("fetchUserInfo", '{"project":"learned-project"}', { authorization: "Bearer a-third-caller" });
    expect(owners).toContain(served);
    const stored = () => getAccountSet("google-antigravity")!.accounts.find(row => `Bearer ${row.credential.access}` === owner)?.credential.projectId;
    for (let attempt = 0; attempt < 50 && stored() !== "learned-project"; attempt++) await Bun.sleep(10);
    expect(stored()).toBe("learned-project");
  });

  test("records each account's quota from Google's answers to agy's own quota calls, which reach agy unchanged", async () => {
    await launch();
    const { readPassiveProviderAccountQuotas } = await import("../../src/providers/quota/account-cache");
    const { fetchObservedAntigravityQuota } = await import("../../src/providers/quota/vendor-probes-oauth");
    const accountFor = (project: string) => getAccountSet("google-antigravity")!.accounts.find(row => row.credential.projectId === project)!.id;
    const observed = async (accountId: string, ready: (quota: unknown) => boolean = () => true) => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const row = readPassiveProviderAccountQuotas("google-antigravity").find(entry => entry.accountId === accountId);
        if (row?.quota && ready(row.quota)) return row.quota;
        await Bun.sleep(10);
      }
      return undefined;
    };
    const summary = { groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: 0.6 }] }] };
    const models = (fraction: number) => ({ models: { "gemini-3.8-flash": { quotaInfo: { remainingFraction: fraction } } } });
    // Provider-wide family windows only; per-model detail rows carry a modelId.
    const percents = (quota: unknown) => ((quota as { customWindows?: Array<{ percent: number; modelId?: string }> }).customWindows ?? [])
      .filter(window => window.modelId === undefined).map(window => Math.round(window.percent));

    const modelPercents = (quota: unknown) => ((quota as { customWindows?: Array<{ percent: number; modelId?: string }> }).customWindows ?? [])
      .filter(window => window.modelId !== undefined).map(window => Math.round(window.percent));

    reply = () => Response.json(summary);
    const answer = await post("retrieveUserQuotaSummary", '{"project":"synthetic-project-two"}');
    expect(JSON.parse(answer.text)).toEqual(summary);
    const two = accountFor("synthetic-project-two");
    expect(percents(await observed(two))).toEqual([40]);

    // A per-model reading in the same session does not replace that account's fresher summary, and
    // on its own it is kept as per-model rows only: one model's counter is not a family window.
    reply = () => Response.json(models(0.1));
    await post("fetchAvailableModels", '{"project":"synthetic-project-two"}');
    reply = () => Response.json(models(0.75));
    await post("fetchAvailableModels", '{"project":"synthetic-project-three"}');
    const three = accountFor("synthetic-project-three");
    const threeQuota = await observed(three);
    expect([percents(threeQuota), modelPercents(threeQuota)]).toEqual([[], [25]]);
    expect(percents(await observed(two))).toEqual([40]);

    // The pool's provider row prefers the freshest observation that has family windows.
    const row = fetchObservedAntigravityQuota("google-antigravity");
    expect(row?.observed).toBe(true);
    expect(percents(row?.quota)).toEqual([40]);
    expect(calls.map(call => call.path)).toEqual([
      "/v1internal:retrieveUserQuotaSummary", "/v1internal:fetchAvailableModels", "/v1internal:fetchAvailableModels",
    ]);
  });

  test("an observation never moves to another sign-in, and a row with no agy sign-in is not an observation", async () => {
    await launch();
    const { readPassiveProviderAccountQuotas, recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const account = () => getAccountSet("google-antigravity")!.accounts.find(row => row.credential.projectId === "synthetic-project-one")!;
    const id = account().id;
    const observedIds = () => readPassiveProviderAccountQuotas("google-antigravity").map(row => row.accountId);

    // A probe-era row with no sign-in attached is not shown.
    recordPassiveAccountQuota("google-antigravity", id, { customWindows: [{ label: "Gem", percent: 90 }], updatedAt: Date.now() }, Number.MAX_SAFE_INTEGER);
    expect(observedIds()).toEqual([]);

    // The answer arrives after another login took the slot: it is not written for the new login.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    reply = () => new Response(new ReadableStream({ async start(controller) {
      await held;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: 0.5 }] }] })));
      controller.close();
    } }), { headers: { "content-type": "application/json" } });
    const pending = post("retrieveUserQuotaSummary", '{"project":"synthetic-project-one"}');
    for (let attempt = 0; attempt < 50 && calls.length === 0; attempt++) await Bun.sleep(10);
    await mergeAccountCredential("google-antigravity", id, { ...account().credential, refresh: "synthetic-refresh-other-login", accountId: "synthetic-other-login" });
    release();
    expect((await pending).status).toBe(200);
    await Bun.sleep(50);
    expect(observedIds()).toEqual([]);
  });

  test("when Google hands several accounts the same project, a caller keeps its own account", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    let served = "";
    reply = captured => { served = captured.headers.get("authorization")!; return Response.json({ cloudaicompanionProject: "shared-project" }); };
    // The rotation hands a second caller the pool's second account.
    await post("loadCodeAssist", "{}", { authorization: "Bearer first-caller" });
    await post("loadCodeAssist", "{}", { authorization: "Bearer second-caller" });
    const own = served;
    expect(own).not.toBe(tokens["synthetic-project-one"]);
    // Every pooled account now owns the same project, the first one in the roster included.
    for (const row of getAccountSet("google-antigravity")!.accounts) {
      await mergeAccountCredential("google-antigravity", row.id, { ...row.credential, projectId: "shared-project" });
    }
    reply = captured => { served = captured.headers.get("authorization")!; return new Response(sse, { headers: { "content-type": "text/event-stream" } }); };
    expect((await post("streamGenerateContent?alt=sse", '{"project":"shared-project"}', { authorization: "Bearer second-caller" })).status).toBe(200);
    expect(served).toBe(own);
  });

  test("a days-old agy observation stays on the Accounts tab but never reaches routing or the quota pool", async () => {
    await launch();
    const { getCachedProviderAccountQuota, observedAntigravityAccountQuota, recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const [fresh, old] = getAccountSet("google-antigravity")!.accounts;
    const record = (row: typeof fresh, age: number) => recordPassiveAccountQuota("google-antigravity", row!.id,
      { customWindows: [{ label: "Gem", percent: 100 }], updatedAt: Date.now() - age }, Number.MAX_SAFE_INTEGER,
      antigravityLoginIdentity(row!.id, row!.credential));
    record(fresh, 60_000);
    record(old, 2 * 24 * 60 * 60_000);
    expect(observedAntigravityAccountQuota(fresh!.id)?.customWindows?.[0]?.percent).toBe(100);
    expect(getCachedProviderAccountQuota("google-antigravity", fresh!.id)?.customWindows?.[0]?.percent).toBe(100);
    expect(observedAntigravityAccountQuota(old!.id)?.customWindows?.[0]?.percent).toBe(100);
    expect(getCachedProviderAccountQuota("google-antigravity", old!.id)).toBeNull();
  });

  test("new callers whose first call names a shared project spread across its owners", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    for (const row of getAccountSet("google-antigravity")!.accounts) {
      await mergeAccountCredential("google-antigravity", row.id, { ...row.credential, projectId: "shared-project" });
    }
    const served: string[] = [];
    reply = captured => { served.push(captured.headers.get("authorization")!); return new Response(sse, { headers: { "content-type": "text/event-stream" } }); };
    // A restart or agy refreshing its own token makes a caller new; it must not pile onto one owner.
    for (const caller of ["refreshed-a", "refreshed-b", "refreshed-c"]) {
      expect((await post("streamGenerateContent?alt=sse", '{"project":"shared-project"}', { authorization: `Bearer ${caller}` })).status).toBe(200);
    }
    expect(new Set(served).size).toBe(3);
    // Each caller then stays on the account it was given.
    const given = served[0];
    served.length = 0;
    for (let request = 0; request < 2; request++) {
      expect((await post("streamGenerateContent?alt=sse", '{"project":"shared-project"}', { authorization: "Bearer refreshed-a" })).status).toBe(200);
    }
    expect(served).toEqual([given!, given!]);
  });

  test("at a turn boundary a caller moves to a clearly less-used account of its project, and every follow-up lands there", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    for (const row of getAccountSet("google-antigravity")!.accounts) {
      await mergeAccountCredential("google-antigravity", row.id, { ...row.credential, projectId: "shared-project" });
    }
    const rows = getAccountSet("google-antigravity")!.accounts;
    const bearer = (index: number) => `Bearer ${rows[index]!.credential.access}`;
    const usage = (percents: number[]) => rows.forEach((row, index) => recordPassiveAccountQuota("google-antigravity", row.id,
      { customWindows: [{ label: "Gem (Weekly)", percent: percents[index]! }], updatedAt: Date.now() }, Number.MAX_SAFE_INTEGER,
      antigravityLoginIdentity(row.id, row.credential)));
    reply = () => Response.json({ cloudaicompanionProject: "shared-project" });
    // Each request must succeed and reach Google itself; the account is read from that request.
    const send = async (method: string, body: string) => {
      const before = calls.length;
      expect((await post(method, body, { authorization: "Bearer one-signin" })).status).toBe(200);
      expect(calls).toHaveLength(before + 1);
      return calls.at(-1)!.headers.get("authorization");
    };
    const turn = () => send("loadCodeAssist", "{}");
    // A new caller starts on the least-used account.
    usage([60, 5, 40]);
    expect(await turn()).toBe(bearer(1));
    // Its account fills up; at the next turn it moves to the clearly emptier one.
    usage([60, 70, 40]);
    expect(await turn()).toBe(bearer(2));
    // agy keeps its cached project and open trajectory; both follow the caller to the new account.
    reply = () => new Response(sse, { headers: { "content-type": "text/event-stream" } });
    expect(await send("streamGenerateContent?alt=sse", '{"project":"shared-project"}')).toBe(bearer(2));
    reply = () => Response.json({});
    expect(await send("writeTrajectoryAcls", '{"trajectoryId":"t"}')).toBe(bearer(2));
    // Within the margin it stays, so two close accounts do not trade it every turn.
    usage([36, 70, 40]);
    expect(await turn()).toBe(bearer(2));
  });

  test("a turn never moves a bound caller to an emptier account whose project is not known yet", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    // Two accounts own the shared project; the third was imported under nativeHarnessOnly with no project.
    for (const [index, row] of getAccountSet("google-antigravity")!.accounts.entries()) {
      await mergeAccountCredential("google-antigravity", row.id, { ...row.credential, projectId: index < 2 ? "shared-project" : undefined });
    }
    const rows = getAccountSet("google-antigravity")!.accounts;
    const usage = (percents: number[]) => rows.forEach((row, index) => recordPassiveAccountQuota("google-antigravity", row.id,
      { customWindows: [{ label: "Gem (Weekly)", percent: percents[index]! }], updatedAt: Date.now() }, Number.MAX_SAFE_INTEGER,
      antigravityLoginIdentity(row.id, row.credential)));
    reply = () => Response.json({ cloudaicompanionProject: "shared-project" });
    const turn = async () => {
      expect((await post("loadCodeAssist", "{}", { authorization: "Bearer one-signin" })).status).toBe(200);
      return calls.at(-1)!.headers.get("authorization");
    };
    usage([5, 60, 50]);
    expect(await turn()).toBe(`Bearer ${rows[0]!.credential.access}`);
    // The third account is far emptier, but the caller's other sessions would follow it there before its answer
    // showed its project; the other owner is within the margin, so the caller stays.
    usage([70, 65, 0]);
    expect(await turn()).toBe(`Bearer ${rows[0]!.credential.access}`);
    expect(calls).toHaveLength(2);
  });

  test("the Accounts tab shows which account sent agy's requests to Google, and nothing for a refused one", async () => {
    await launch();
    const { managementFetch } = await import("../helpers/management-auth");
    const { agyServing } = await import("../../src/server/agy-passthrough-accounts");
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const roster = async () => (await (await managementFetch(`http://127.0.0.1:${proxy!.port}/api/oauth/accounts?provider=google-antigravity`)).json() as
      { accounts: Array<{ id: string; agyServing?: { active: boolean; lastAt: number } | null }> }).accounts;
    expect((await roster()).map(row => row.agyServing)).toEqual([null, null, null]);
    // A request refused before any send leaves every account unmarked.
    const two = getAccountSet("google-antigravity")!.accounts.find(row => row.credential.projectId === "synthetic-project-two")!;
    await setAccountPaused("google-antigravity", two.id, true);
    expect((await post("streamGenerateContent", generate)).status).toBe(503);
    expect(calls).toHaveLength(0);
    expect((await roster()).map(row => row.agyServing)).toEqual([null, null, null]);
    reply = () => Response.json({});
    expect((await post("loadCodeAssist", "{}")).status).toBe(200);
    expect(calls).toHaveLength(1);
    const served = getAccountSet("google-antigravity")!.accounts.find(row => `Bearer ${row.credential.access}` === calls[0]!.headers.get("authorization"))!;
    const rows = await roster();
    expect(rows.find(row => row.id === served.id)?.agyServing).toEqual({ active: true, lastAt: expect.any(Number) });
    expect(rows.filter(row => row.id !== served.id).map(row => row.agyServing)).toEqual([null, null]);
    expect(agyServing(served.id, Date.now() + 11 * 60_000)?.active).toBe(false);
    // Another Google sign-in in that slot has sent nothing yet.
    await mergeAccountCredential("google-antigravity", served.id, { ...served.credential, refresh: "synthetic-refresh-other", accountId: "synthetic-other" });
    expect((await roster()).find(row => row.id === served.id)?.agyServing).toBeNull();
  });

  test("a cooling account's caller moves to an owner of its project before an emptier account of another project", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const [one, two] = getAccountSet("google-antigravity")!.accounts;
    for (const row of [one!, two!]) await mergeAccountCredential("google-antigravity", row.id, { ...row.credential, projectId: "shared-project" });
    const rows = getAccountSet("google-antigravity")!.accounts;
    rows.forEach((row, index) => recordPassiveAccountQuota("google-antigravity", row.id,
      { customWindows: [{ label: "Gem (Weekly)", percent: [0, 30, 0][index]! }], updatedAt: Date.now() }, Number.MAX_SAFE_INTEGER,
      antigravityLoginIdentity(row.id, row.credential)));
    let status = 200;
    reply = () => status === 200 ? Response.json({}) : new Response("{}", { status, headers: { "retry-after": "30" } });
    expect((await post("loadCodeAssist", "{}", { authorization: "Bearer one-signin" })).status).toBe(200);
    expect(calls.at(-1)!.headers.get("authorization")).toBe(`Bearer ${rows[0]!.credential.access}`);
    // The first account hits its limit; the third is emptier but owns another project.
    status = 429;
    expect((await post("loadCodeAssist", "{}", { authorization: "Bearer one-signin" })).status).toBe(429);
    status = 200;
    expect((await post("loadCodeAssist", "{}", { authorization: "Bearer one-signin" })).status).toBe(200);
    expect(calls.at(-1)!.headers.get("authorization")).toBe(`Bearer ${rows[1]!.credential.access}`);
  });

  test("a turn never moves a caller to an emptier account that does not own its project", async () => {
    await launch();
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const rows = getAccountSet("google-antigravity")!.accounts;
    const usage = (percents: number[]) => rows.forEach((row, index) => recordPassiveAccountQuota("google-antigravity", row.id,
      { customWindows: [{ label: "Gem (Weekly)", percent: percents[index]! }], updatedAt: Date.now() }, Number.MAX_SAFE_INTEGER,
      antigravityLoginIdentity(row.id, row.credential)));
    reply = () => Response.json({});
    usage([60, 5, 40]);
    expect((await post("loadCodeAssist", "{}", { authorization: "Bearer one-signin" })).status).toBe(200);
    expect(calls.at(-1)!.headers.get("authorization")).toBe(tokens["synthetic-project-two"]);
    // Every account owns a different project, so moving would leave agy's cached project on the wrong token.
    usage([0, 90, 0]);
    expect((await post("loadCodeAssist", "{}", { authorization: "Bearer one-signin" })).status).toBe(200);
    expect(calls.at(-1)!.headers.get("authorization")).toBe(tokens["synthetic-project-two"]);
  });

  test("a project Google returned to one sign-in is forgotten when another sign-in replaces that slot", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    reply = () => Response.json({ cloudaicompanionProject: "learned-project" });
    expect((await post("loadCodeAssist", "{}")).status).toBe(200);
    const served = calls.at(-1)!.headers.get("authorization");
    const slot = () => getAccountSet("google-antigravity")!.accounts.find(row => `Bearer ${row.credential.access}` === served)!;
    for (let attempt = 0; attempt < 50 && slot().credential.projectId !== "learned-project"; attempt++) await Bun.sleep(10);
    // A different Google sign-in now holds the slot, with its own project.
    await mergeAccountCredential("google-antigravity", slot().id, { ...slot().credential, refresh: "synthetic-refresh-other",
      accountId: "synthetic-other", projectId: "other-signin-project" });
    const before = calls.length;
    expect((await post("streamGenerateContent", '{"project":"learned-project"}', { authorization: "Bearer someone-new" })).status).toBe(400);
    expect(calls).toHaveLength(before);
  });

  test("a model-list reply never replaces an account's family reading, however old", async () => {
    await launch();
    const { observedAntigravityAccountQuota, recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const two = getAccountSet("google-antigravity")!.accounts.find(row => row.credential.projectId === "synthetic-project-two")!;
    recordPassiveAccountQuota("google-antigravity", two.id, { customWindows: [{ label: "Gem (Weekly)", percent: 40 }],
      updatedAt: Date.now() - 2 * 60 * 60_000 }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(two.id, two.credential));
    reply = () => Response.json({ models: { "gemini-3.8-flash": { quotaInfo: { remainingFraction: 0.1 } } } });
    expect((await post("fetchAvailableModels", '{"project":"synthetic-project-two"}')).status).toBe(200);
    await Bun.sleep(50);
    expect(observedAntigravityAccountQuota(two.id)?.customWindows).toEqual([{ label: "Gem (Weekly)", percent: 40 }]);
  });

  test("a 429 passes through unchanged; only loadCodeAssist moves the caller, trajectory writes stay put", async () => {
    await launch();
    let served = "";
    reply = captured => {
      served = captured.headers.get("authorization")!;
      return new Response('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}', { status: 429, headers: { "retry-after": "30", "content-type": "application/json" } });
    };
    const limited = await post("loadCodeAssist", "{}");
    expect(limited.status).toBe(429);
    expect(limited.text).toBe('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}');
    expect(logs.lines("warn").some(line => /level=warn upstream failure .*route=\/agy\/rpc .*model=loadCodeAssist status=429 type=RESOURCE_EXHAUSTED /.test(line))).toBe(true);
    const cooled = served;
    reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
    const before = calls.length;
    expect((await post("writeTrajectoryAcls", '{"trajectoryId":"t"}')).status).toBe(200);
    expect(served).toBe(cooled);
    expect((await post("loadCodeAssist", "{}")).status).toBe(200);
    expect(served).not.toBe(cooled);
    expect(calls).toHaveLength(before + 2);
  });

  const accountIdFor = (bearer: string) => getAccountSet("google-antigravity")!.accounts.find(row => `Bearer ${row.credential.access}` === bearer)!.id;
  const eligibleAt = async (at: number) => (await import("../../src/oauth/generic-account-failover")).eligibleFailoverAccounts("google-antigravity", at);

  for (const [label, message, held] of [
    ["a quota 429 keeps the account out of rotation for hours, not a minute", "You have exhausted your capacity on this model.", true],
    ["a transient 429 cools the account only for the delay Google states", "Quota exceeded: requests per second.", false],
  ] as const) {
    test(label, async () => {
      await launch();
      if (!held) {
        // Every account carries an older spent reading: a short-lived 429 still must not turn it into a long hold.
        const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
        const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
        for (const row of getAccountSet("google-antigravity")!.accounts) {
          recordPassiveAccountQuota("google-antigravity", row.id,
            { customWindows: [{ label: "Gem (Weekly)", percent: 100, resetAt: Date.now() + 80 * 60 * 60_000 }], updatedAt: Date.now() - 60 * 60_000 },
            Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(row.id, row.credential));
        }
      }
      let served = "";
      reply = captured => {
        served = captured.headers.get("authorization")!;
        return new Response(JSON.stringify({ error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } }), { status: 429, headers: { "retry-after": "30", "content-type": "application/json" } });
      };
      expect((await post("loadCodeAssist", "{}")).status).toBe(429);
      const refused = accountIdFor(served);
      // Either way the account is cooled at once, so agy's next turn moves the caller.
      expect((await eligibleAt(Date.now() + 10_000)).includes(refused)).toBe(false);
      const tenMinutesLater = Date.now() + 10 * 60_000;
      for (let wait = 0; wait < 50 && (await eligibleAt(tenMinutesLater)).includes(refused); wait++) await Bun.sleep(10);
      if (!held) await Bun.sleep(100);
      expect((await eligibleAt(tenMinutesLater)).includes(refused)).toBe(!held);
      if (!held) return;
      // A later short-lived 429 on the held account (a call naming its project still reaches it) never cuts the hold.
      const project = Object.keys(tokens).find(id => tokens[id] === served)!;
      reply = () => new Response(JSON.stringify({ error: { code: 429, message: "Too many requests per minute.", status: "RESOURCE_EXHAUSTED" } }),
        { status: 429, headers: { "retry-after": "30", "content-type": "application/json" } });
      expect((await post("streamGenerateContent", JSON.stringify({ project, request: {} }))).status).toBe(429);
      await Bun.sleep(100);
      expect((await eligibleAt(tenMinutesLater)).includes(refused)).toBe(false);
      // Once the hold ends, an account Google refused for quota is eligible but still ranks full: with no
      // reading since, it is never assumed unused, so new callers keep going to accounts that are not known spent.
      // A refusal with no stated delay and no spent reading may name one model, so it holds for one hour.
      const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
      expect((await eligibleAt(Date.now() + 59 * 60_000)).includes(refused)).toBe(false);
      const afterHold = Date.now() + 61 * 60_000;
      expect((await eligibleAt(afterHold)).includes(refused)).toBe(true);
      for (const caller of ["a", "b", "c", "d"]) {
        const choice = chooseAgyAccount({ project: undefined, callerKey: `after-hold-${caller}`, mayRotate: true }, afterHold);
        expect(choice.kind === "account" && choice.accountId).not.toBe(refused);
      }
    });
  }

  test("held accounts come back staggered, not all at the same moment", async () => {
    await launch();
    const { agySpentHoldSeconds } = await import("../../src/server/agy-passthrough-accounts");
    const now = Date.now();
    const holds = getAccountSet("google-antigravity")!.accounts.map(row => agySpentHoldSeconds(row.id, now, { statedSeconds: 20 * 60 * 60 }));
    for (const hold of holds) expect(hold).toBeGreaterThan(7 * 60 * 60);
    for (const hold of holds) expect(hold).toBeLessThanOrEqual(8 * 60 * 60);
    expect(new Set(holds).size).toBe(holds.length);
  });

  test("a spent reading keeps the account last until it resets or a newer reading shows capacity", async () => {
    await launch();
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const now = Date.now();
    const rows = getAccountSet("google-antigravity")!.accounts;
    const read = (index: number, percent: number, ageMs: number) => recordPassiveAccountQuota("google-antigravity", rows[index]!.id,
      { customWindows: [{ label: "Gem (Weekly)", percent, resetAt: now + 80 * 60 * 60_000 }], updatedAt: now - ageMs },
      Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(rows[index]!.id, rows[index]!.credential));
    read(0, 100, 7 * 60 * 60_000);
    read(1, 50, 0);
    read(2, 60, 0);
    const pick = (at: number, caller: string) => {
      const choice = chooseAgyAccount({ project: undefined, callerKey: caller, mayRotate: true }, at);
      return choice.kind === "account" ? choice.accountId : choice.kind;
    };
    // Seven and then nine hours after agy read it spent, the account still ranks full instead of unused.
    expect(pick(now, "fresh-a")).toBe(rows[1]!.id);
    expect(pick(now + 2 * 60 * 60_000, "fresh-b")).not.toBe(rows[0]!.id);
    // A newer reading that shows capacity puts it back in line at once.
    read(0, 10, 0);
    expect(pick(now, "fresh-c")).toBe(rows[0]!.id);
  });

  test("a recheck run reads the spent account, sends no turn, moves no caller, and a capacity reading restores it", async () => {
    await launch();
    const { observedAntigravityAccountQuota, recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const spent = getAccountSet("google-antigravity")!.accounts[0]!;
    recordPassiveAccountQuota("google-antigravity", spent.id,
      { customWindows: [{ label: "Gem (Weekly)", percent: 100, resetAt: Date.now() + 80 * 60 * 60_000 }], updatedAt: Date.now() - 9 * 60 * 60_000 },
      Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(spent.id, spent.credential));
    const spentBearer = `Bearer ${spent.credential.access}`;
    const recheck = (method: string, run = "run-00000001") => `/agy/recheck/${run}/v1internal:${method}`;
    let served = "";
    reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
    // A session on this sign-in is placed on an account with capacity.
    expect((await post("loadCodeAssist", "{}")).status).toBe(200);
    const session = served;
    expect(session).not.toBe(spentBearer);
    // A recheck run from the same sign-in reads the spent account (including GET cascadeNuxes).
    expect((await post("loadCodeAssist", "{}", {}, hubKey, recheck("loadCodeAssist"))).status).toBe(200);
    expect(served).toBe(spentBearer);
    expect((await get("/agy/recheck/run-00000001/v1internal/cascadeNuxes")).status).toBe(200);
    expect(served).toBe(spentBearer);
    expect(calls.at(-1)?.method).toBe("GET");
    expect(calls.at(-1)?.path).toBe("/v1internal/cascadeNuxes");
    // It never sends a model turn, or any call outside agy's start-up and quota reads.
    const sent = calls.length;
    const turn = JSON.stringify({ project: spent.credential.projectId, request: {} });
    for (const method of ["streamGenerateContent", "streamGenerateChat", "completeCode", "claimBankedQuotaReset"]) {
      expect((await post(method, turn, {}, hubKey, recheck(method))).status).toBe(403);
    }
    expect((await get("/agy/recheck/run-00000001/v1internal/agentPlugins")).status).toBe(403);
    expect(logs.lines("warn").findLast(line => line.startsWith("[agy-passthrough] local refusal "))).toContain('"reason":"recheck-method"');
    expect(calls).toHaveLength(sent);
    // Hold the account the way production does: a quota 429 on a turn that names its project.
    reply = () => new Response(JSON.stringify({ error: { code: 429, message: "You have exhausted your capacity on this model.", status: "RESOURCE_EXHAUSTED" } }),
      { status: 429, headers: { "content-type": "application/json" } });
    expect((await post("streamGenerateContent", turn, { authorization: "Bearer spent-session" })).status).toBe(429);
    const tenMinutesLater = Date.now() + 10 * 60_000;
    for (let wait = 0; wait < 50 && (await eligibleAt(tenMinutesLater)).includes(spent.id); wait++) await Bun.sleep(10);
    expect((await eligibleAt(tenMinutesLater)).includes(spent.id)).toBe(false);
    const summary = (buckets: Array<{ window: string; remainingFraction: number }>) => {
      reply = captured => { served = captured.headers.get("authorization")!; return Response.json({ groups: [{ displayName: "Gemini", buckets }] }); };
      return post("retrieveUserQuotaSummary", JSON.stringify({ project: spent.credential.projectId }), {}, hubKey, recheck("retrieveUserQuotaSummary"));
    };
    // A reading without the weekly bucket that was spent proves nothing, so the hold stays, however often it comes.
    for (let repeat = 0; repeat < 2; repeat++) {
      expect((await summary([{ window: "5h", remainingFraction: 0.9 }])).status).toBe(200);
      expect(served).toBe(spentBearer);
      await Bun.sleep(100);
      expect((await eligibleAt(tenMinutesLater)).includes(spent.id)).toBe(false);
    }
    // A reading showing the weekly bucket with room again releases it.
    expect((await summary([{ window: "5h", remainingFraction: 0.9 }, { window: "weekly", remainingFraction: 0.7 }])).status).toBe(200);
    for (let wait = 0; wait < 50 && !(await eligibleAt(tenMinutesLater)).includes(spent.id); wait++) await Bun.sleep(10);
    expect((await eligibleAt(tenMinutesLater)).includes(spent.id)).toBe(true);
    expect((observedAntigravityAccountQuota(spent.id)?.customWindows ?? []).every(window => window.percent < 100)).toBe(true);
    // The session stayed on its own account throughout.
    reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
    expect((await post("loadCodeAssist", "{}")).status).toBe(200);
    expect(served).toBe(session);
    // With nothing held any more, the next run finds no account due.
    expect((await post("loadCodeAssist", "{}", { authorization: "Bearer next-run" }, hubKey, recheck("loadCodeAssist", "run-00000002"))).status).toBe(409);
  });

  test("GET /agy/recheck/status reports due state without mutating runs, and enforces auth and GET-only", async () => {
    await launch();
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const { extendAgyHold, releaseAgyHold } = await import("../../src/server/agy-passthrough-accounts");
    const probeStatus = (headers: Record<string, string> = { "x-opencodex-api-key": hubKey }, method = "GET") =>
      fetch(`http://127.0.0.1:${proxy!.port}/agy/recheck/status`, { method, headers });

    // 1. Auth, origin, and method boundaries (zero upstream calls).
    expect((await probeStatus({})).status).toBe(401);
    expect((await probeStatus({ "x-opencodex-api-key": "ocx_wrong_key" })).status).toBe(401);
    expect((await probeStatus({ "x-opencodex-api-key": hubKey, origin: "https://example.invalid" })).status).toBe(403);
    expect((await probeStatus({ "x-opencodex-api-key": hubKey }, "POST")).status).toBe(405);
    expect(calls).toHaveLength(0);

    // 2. Healthy pool reports due=false with Cache-Control: no-store (no agy User-Agent or Google bearer needed).
    const healthy = await probeStatus();
    expect(healthy.status).toBe(200);
    expect(healthy.headers.get("cache-control")).toBe("no-store");
    expect(await healthy.json()).toEqual({ due: false });
    expect(calls).toHaveLength(0);

    // 3. Account held by 429 reports due=true repeatedly without consuming a recheck run.
    const [acctA, acctB] = getAccountSet("google-antigravity")!.accounts;
    extendAgyHold(acctA!.id, 3_600);
    expect(await (await probeStatus()).json()).toEqual({ due: true });
    expect(await (await probeStatus()).json()).toEqual({ due: true });
    expect(calls).toHaveLength(0);
    // Starting an actual recheck run still claims the due account.
    reply = () => Response.json({});
    expect((await post("loadCodeAssist", "{}", {}, hubKey, "/agy/recheck/run-00000010/v1internal:loadCodeAssist")).status).toBe(200);
    releaseAgyHold(acctA!.id);

    // 4. Account with 100% weekly quota past recheck window also reports due=true.
    recordPassiveAccountQuota("google-antigravity", acctB!.id,
      { customWindows: [{ label: "Gem (Weekly)", percent: 100, resetAt: Date.now() + 80 * 60 * 60_000 }], updatedAt: Date.now() - 9 * 60 * 60_000 },
      Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(acctB!.id, acctB!.credential));
    expect(await (await probeStatus()).json()).toEqual({ due: true });
  });

  test("scheduled recheck runs on one sign-in read different held accounts, one each", async () => {
    await launch();
    const { chooseAgyRecheckAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const now = Date.now();
    for (const row of getAccountSet("google-antigravity")!.accounts) {
      recordPassiveAccountQuota("google-antigravity", row.id,
        { customWindows: [{ label: "Gem (Weekly)", percent: 100, resetAt: now + 80 * 60 * 60_000 }], updatedAt: now - 9 * 60 * 60_000 },
        Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(row.id, row.credential));
    }
    // Each launcher run has its own id; these come 5 minutes apart (a manual run beside the schedule).
    const read = [0, 1, 2].map(run => {
      const choice = chooseAgyRecheckAccount({ project: undefined, runId: `run-0000000${run}` }, now + run * 5 * 60_000);
      return choice.kind === "account" ? choice.accountId : choice.kind;
    });
    expect(new Set(read).size).toBe(3);
    // A run keeps its account for all its calls, even slow ones, and an expired run id is never given another.
    const again = chooseAgyRecheckAccount({ project: undefined, runId: "run-00000000" }, now + 4 * 60_000);
    expect(again.kind === "account" && again.accountId).toBe(read[0]);
    expect(chooseAgyRecheckAccount({ project: undefined, runId: "run-00000000" }, now + 20 * 60_000).kind).toBe("recheck-idle");
    // A fourth run before any account is due again finds nothing to read, and a run that names a project first
    // does not start a check.
    expect(chooseAgyRecheckAccount({ project: undefined, runId: "run-00000009" }, now + 15 * 60_000).kind).toBe("recheck-idle");
    expect(chooseAgyRecheckAccount({ project: "any-project", runId: "run-0000000a" }, now).kind).toBe("project-unowned");
  });

  test("agy reading its own account spent moves the caller at its next turn, before any 429", async () => {
    await launch();
    let served = "";
    reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
    expect((await post("loadCodeAssist", "{}")).status).toBe(200);
    const spent = served;
    const project = Object.keys(tokens).find(id => tokens[id] === spent)!;
    reply = captured => {
      served = captured.headers.get("authorization")!;
      return Response.json({ groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: 0 }] }] });
    };
    expect((await post("retrieveUserQuotaSummary", JSON.stringify({ project }))).status).toBe(200);
    expect(served).toBe(spent);
    for (let wait = 0; wait < 50 && (await eligibleAt(Date.now())).includes(accountIdFor(spent)); wait++) await Bun.sleep(10);
    reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
    expect((await post("loadCodeAssist", "{}")).status).toBe(200);
    expect(served).not.toBe(spent);
  });

  for (const [label, message, quarantined] of [
    ["Google's verification demand marks the account needs-reauth(verify) and moves its callers", "Please verify your account to continue using Antigravity.", true],
    ["any other 403 passes through and leaves the account in the pool", "Permission denied on model gemini-3.8-pro for this tier.", false],
  ] as const) {
    test(label, async () => {
      await launch();
      let served = "";
      const denied = JSON.stringify({ error: { code: 403, message, status: "PERMISSION_DENIED" } });
      reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
      expect((await post("loadCodeAssist", "{}")).status).toBe(200);
      const refused = served;
      const project = Object.keys(tokens).find(id => tokens[id] === refused)!;
      const refusedRow = () => getAccountSet("google-antigravity")!.accounts.find(row => row.credential.projectId === project)!;
      reply = captured => {
        served = captured.headers.get("authorization")!;
        return new Response(denied, { status: 403, headers: { "content-type": "application/json" } });
      };
      const answer = await post("streamGenerateContent", JSON.stringify({ project, request: {} }));
      expect(answer.status).toBe(403);
      expect(answer.text).toBe(denied);
      for (let wait = 0; wait < 50 && refusedRow().needsReauth !== true; wait++) await Bun.sleep(10);
      expect(refusedRow().needsReauth === true).toBe(quarantined);
      if (quarantined) expect(refusedRow().needsReauthReason).toBe("verify_account");
      reply = captured => { served = captured.headers.get("authorization")!; return Response.json({}); };
      expect((await post("loadCodeAssist", "{}")).status).toBe(200);
      expect(served === refused).toBe(!quarantined);
      if (!quarantined) return;
      for (const caller of ["first", "second", "third"]) {
        expect((await post("loadCodeAssist", "{}", { authorization: `Bearer new-caller-${caller}` })).status).toBe(200);
        expect(served).not.toBe(refused);
      }
    });
  }

  test("refuses before any upstream call when the key, client, project, account or switch does not qualify", async () => {
    await launch({ allowedProviders: ["google-antigravity"] });
    const refusals: Array<[Promise<Answer>, number]> = [
      [post("loadCodeAssist", "{}", {}, "not-a-hub-key"), 401],
      [post("loadCodeAssist", "{}", {}, otherKey), 403],
      [post("loadCodeAssist", "{}", { "user-agent": "curl/8.7.1" }), 403],
      [post("loadCodeAssist", "{}", { "user-agent": "antigravity/ide/2.5.5 (aidev_client)" }), 403],
      [post("loadCodeAssist", "{}", { authorization: "" }), 403],
      [post("loadCodeAssist", "{}", { origin: "https://example.invalid" }), 403],
      [post("streamGenerateContent", '{"project":"someone-elses-project"}'), 400],
      [post("streamGenerateContent", '{"request":{}}'), 400],
      [post("models", "{}", {}, hubKey, `/agy/v1/models`), 404],
      [post("loadCodeAssist", "{}", {}, hubKey, `/agy/${hubKey}/v1internal:loadCodeAssist`), 404],
      [post("loadCodeAssist", "{}", { "x-opencodex-api-key": "" }, hubKey, `/agy/${hubKey}/v1internal:loadCodeAssist`), 404],
    ];
    for (const [pending, status] of refusals) {
      const response = await pending;
      expect(response.status).toBe(status);
      expect(JSON.parse(response.text).error.message).toStartWith("opencodex: ");
    }
    const two = getAccountSet("google-antigravity")!.accounts.find(row => row.credential.projectId === "synthetic-project-two")!;
    await setAccountPaused("google-antigravity", two.id, true);
    expect((await post("streamGenerateContent", generate)).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test("serves nothing while nativeHarnessOnly is off", async () => {
    await launch({ nativeHarnessOnly: false });
    expect((await post("loadCodeAssist", "{}")).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test("nativeHarnessOnly refuses a translated Responses turn on the Antigravity pool before any upstream call", async () => {
    await launch();
    const response = await fetch(new URL("/v1/responses", `http://127.0.0.1:${proxy!.port}`), {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencodex-api-key": hubKey },
      body: JSON.stringify({ model: "google-antigravity/gemini-3.8-flash", input: "synthetic", stream: false }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("only the agy harness");
    expect(calls).toHaveLength(0);
  });

  for (const nativeHarnessOnly of [true, false]) {
    test(`the provider list names the one client each subscription provider serves (switch ${nativeHarnessOnly ? "on" : "off"})`, async () => {
      await launch({ nativeHarnessOnly });
      const admin = readFileSync(join(home, "admin-api-token"), "utf8").trim();
      const response = await fetch(new URL("/api/providers", `http://127.0.0.1:${proxy!.port}`), { headers: { "x-opencodex-api-key": admin } });
      expect(response.status).toBe(200);
      const rows = await response.json() as Array<{ name: string; nativeHarness?: string }>;
      const harness = Object.fromEntries(rows.map(row => [row.name, row.nativeHarness]));
      expect(harness).toEqual(nativeHarnessOnly
        ? { "google-antigravity": "agy", anthropic: "claude-code" }
        : { "google-antigravity": undefined, anthropic: undefined });
    });
  }

  test("chooseAgyAccount resolves project-scoped and project-less calls in a single auth.json read", async () => {
    await launch();
    const fs = await import("node:fs");
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const authPath = join(home, "auth.json");
    const readSpy = spyOn(fs, "readFileSync");
    try {
      const countAuthReads = () => readSpy.mock.calls.filter(([target]) => String(target) === authPath).length;
      const beforeProject = countAuthReads();
      const projectChoice = chooseAgyAccount({ project: "synthetic-project-one", callerKey: "caller-single-read", mayRotate: false });
      expect(projectChoice.kind).toBe("account");
      expect(countAuthReads() - beforeProject).toBeLessThanOrEqual(1);

      const beforeProjectless = countAuthReads();
      const projectlessChoice = chooseAgyAccount({ project: undefined, callerKey: "caller-single-read", mayRotate: true });
      expect(projectlessChoice.kind).toBe("account");
      expect(countAuthReads() - beforeProjectless).toBeLessThanOrEqual(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  test("Antigravity observations and passthrough balancing ignore Claude usage and rank by highest Gemini usage", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const { observedAntigravityAccountQuota, recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { fetchObservedAntigravityQuota } = await import("../../src/providers/quota/vendor-probes-oauth");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const accounts = getAccountSet("google-antigravity")!.accounts;
    const [acctA, acctB] = accounts as [typeof accounts[number], typeof accounts[number]];
    for (const row of [acctA, acctB]) {
      await mergeAccountCredential("google-antigravity", row.id, { ...row.credential, projectId: "shared-gemini-project" });
    }
    const now = Date.now();
    // Account A is low on Gemini (20%), high on Claude (95%); Account B is high on Argon/Gemini (42%), low on Claude (5%).
    recordPassiveAccountQuota("google-antigravity", acctA.id, {
      customWindows: [
        { label: "Gem", percent: 20 },
        { label: "Gem (Weekly)", percent: 36.67 },
        { label: "Cla", percent: 95 },
        { label: "Cla (Weekly)", percent: 51.12 },
      ],
      updatedAt: now - 10_000,
    }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(acctA.id, acctA.credential));
    recordPassiveAccountQuota("google-antigravity", acctB.id, {
      customWindows: [
        { label: "Gem", percent: 25 },
        { label: "Argon (Weekly)", modelId: "gemini-4-argon", percent: 42 },
        { label: "Cla (Weekly)", percent: 5 },
      ],
      updatedAt: now,
    }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(acctB.id, acctB.credential));

    const obsA = observedAntigravityAccountQuota(acctA.id);
    expect(obsA?.customWindows?.map(w => w.label)).toEqual(["Gem", "Gem (Weekly)"]);
    const providerRow = fetchObservedAntigravityQuota("google-antigravity");
    expect(providerRow?.quota.customWindows?.some(w => w.label.startsWith("Cla"))).toBe(false);
    // All remaining accounts (C, etc.) should rank above or before A if unmeasured; isolate A vs B by removing others or measuring usage directly on shared owners with others high:
    for (const rest of accounts.slice(2)) {
      await mergeAccountCredential("google-antigravity", rest.id, { ...rest.credential, projectId: "other-project" });
    }
    const chosen = chooseAgyAccount({ project: "shared-gemini-project", callerKey: "gemini-usage-test", mayRotate: true }, now);
    expect(chosen).toMatchObject({ kind: "account", accountId: acctA.id });
  });

  async function isolateSharedProjectPool(projectId = "shared-pin-project") {
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const accounts = getAccountSet("google-antigravity")!.accounts;
    const [acctA, acctB] = accounts as [typeof accounts[number], typeof accounts[number]];
    for (const row of [acctA, acctB]) {
      await mergeAccountCredential("google-antigravity", row.id, { ...row.credential, projectId });
    }
    for (const rest of accounts.slice(2)) {
      await mergeAccountCredential("google-antigravity", rest.id, { ...rest.credential, projectId: "other-isolated-project" });
    }
    const setUsage = (row: typeof acctA, percent: number, at: number) => {
      const latest = getAccountSet("google-antigravity")!.accounts.find(a => a.id === row.id)!;
      recordPassiveAccountQuota("google-antigravity", row.id, {
        customWindows: [{ label: "Gem", percent, resetAt: at + 3_600_000 }],
        updatedAt: at,
      }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(row.id, latest.credential));
    };
    return { acctA, acctB, setUsage };
  }

  test("warm session stays pinned across 10pp loadCodeAssist rebalance and cooling writeTrajectoryAcls while new sessions pick emptier owners", async () => {
    await launch();
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { rotateGenericOAuthAccountOn429 } = await import("../../src/oauth/generic-account-failover");
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    const s1 = "11111111-1111-4111-8111-111111111111";
    const s2 = "22222222-2222-4222-8222-222222222222";
    setUsage(acctA, 10, now);
    setUsage(acctB, 60, now);

    // First turn binds s1 (and caller-1) to least-used acctA.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-1", mayRotate: false, session: s1 }, now))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-1", mayRotate: true }, now))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Sibling loadCodeAssist rebalances caller-1 to acctB once acctB is 60pp less used.
    setUsage(acctA, 80, now + 30_000);
    setUsage(acctB, 20, now + 30_000);
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-1", mayRotate: true }, now + 60_000))
      .toEqual({ kind: "account", accountId: acctB.id });

    // Warm session s1 stays pinned on acctA for both streamGenerateContent and writeTrajectoryAcls.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-1", mayRotate: false, session: s1 }, now + 120_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-1", mayRotate: false, session: s1 }, now + 121_000))
      .toEqual({ kind: "account", accountId: acctA.id });

    // A brand-new session on the same caller takes the emptier account acctB.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-1", mayRotate: false, session: s2 }, now + 122_000))
      .toEqual({ kind: "account", accountId: acctB.id });

    // While acctA cools down, writeTrajectoryAcls for s1 remains on acctA (usable), while streamGenerateContent fails over.
    const poolConfig = {
      port: 0,
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: "https://127.0.0.1" },
      },
    } as OcxConfig;
    rotateGenericOAuthAccountOn429(poolConfig, "google-antigravity", acctA.id, "60", now + 125_000, null, false);
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-1", mayRotate: false, session: s1 }, now + 126_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-1", mayRotate: false, session: s1 }, now + 127_000))
      .toEqual({ kind: "account", accountId: acctB.id });
  });

  test("warm session stays pinned across callerKey (local bearer) refreshes end to end", async () => {
    await launch();
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    setUsage(acctA, 15, now);
    setUsage(acctB, 70, now);

    const s1 = "33333333-3333-4333-8333-333333333333";
    const turnBody = JSON.stringify({
      project: "shared-pin-project",
      requestId: "req-bearer-pin",
      model: "gemini-3.8-flash",
      request: { contents: [{ role: "user", parts: [{ text: "hello" }] }], labels: { trajectory_id: s1 } },
    });

    const first = await post("streamGenerateContent?alt=sse", turnBody, { authorization: "Bearer agy-local-bearer-1" });
    expect(first.status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctA.credential.access}`);

    // Make acctB dramatically emptier and refresh agy's local bearer token.
    setUsage(acctA, 85, now + 1_000);
    setUsage(acctB, 10, now + 1_000);
    const second = await post("streamGenerateContent?alt=sse", turnBody, { authorization: "Bearer agy-local-bearer-2" });
    expect(second.status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctA.credential.access}`);
  });

  test("warm session persists across hub restart and invalidates when the slot login changes", async () => {
    await launch();
    const { mergeAccountCredential } = await import("../../src/oauth/store");
    const { chooseAgyAccount, flushAgySessionAffinity } = await import("../../src/server/agy-passthrough-accounts");
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    const s1 = "44444444-4444-4444-8444-444444444444";
    setUsage(acctA, 10, now);
    setUsage(acctB, 70, now);

    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-restart", mayRotate: false, session: s1 }, now))
      .toEqual({ kind: "account", accountId: acctA.id });
    await flushAgySessionAffinity();

    // Flip usage strongly in favor of acctB and wipe in-memory maps while keeping disk persistence.
    setUsage(acctA, 90, now + 10_000);
    setUsage(acctB, 10, now + 10_000);
    resetAgyAccountState({ preservePersisted: true });

    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-after-restart", mayRotate: false, session: s1 }, now + 60_000))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Replacing the Google sign-in in slot acctA voids its login fence on the next lookup.
    await mergeAccountCredential("google-antigravity", acctA.id, {
      ...acctA.credential,
      refresh: "synthetic-refresh-replaced-login",
      accountId: "synthetic-replaced-sub",
    });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-after-reauth", mayRotate: false, session: s1 }, now + 120_000))
      .toEqual({ kind: "account", accountId: acctB.id });
  });

  test("idle session past AGY_CACHE_LIFETIME_MS rebalances at 10pp gap and stays put below margin", async () => {
    await launch();
    const { AGY_CACHE_LIFETIME_MS, chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    const s1 = "55555555-5555-4555-8555-555555555555";
    setUsage(acctA, 10, now);
    setUsage(acctB, 60, now);

    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-ttl", mayRotate: false, session: s1 }, now))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Past 30m idle with only a 7pp difference (<10pp BALANCE_MARGIN_PERCENT): stay on acctA.
    const t1 = now + AGY_CACHE_LIFETIME_MS + 1_000;
    setUsage(acctA, 55, t1);
    setUsage(acctB, 48, t1);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-ttl", mayRotate: false, session: s1 }, t1))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Past 30m idle with a 15pp difference (>=10pp): rebalance onto acctB.
    const t2 = t1 + AGY_CACHE_LIFETIME_MS + 1_000;
    setUsage(acctA, 55, t2);
    setUsage(acctB, 40, t2);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-ttl", mayRotate: false, session: s1 }, t2))
      .toEqual({ kind: "account", accountId: acctB.id });
  });

  test("PUT /api/oauth/accounts/active steers the next new session or unbound caller without moving running chats or spent accounts", async () => {
    await launch();
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    const admin = readFileSync(join(home, "admin-api-token"), "utf8").trim();
    const setActiveViaApi = async (accountId: string) => fetch(new URL("/api/oauth/accounts/active", `http://127.0.0.1:${proxy!.port}`), {
      method: "PUT",
      headers: { "content-type": "application/json", "x-opencodex-api-key": admin },
      body: JSON.stringify({ provider: "google-antigravity", accountId }),
    });

    setUsage(acctA, 10, now);
    setUsage(acctB, 50, now);
    const s1 = "66666666-6666-4666-8666-666666666666";
    const s2 = "77777777-7777-4777-8777-777777777777";
    const s3 = "88888888-8888-4888-8888-888888888888";
    const s4 = "99999999-9999-4999-8999-999999999999";

    // S1 starts on least-used acctA; caller-live binds to acctA.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-live", mayRotate: false, session: s1 }, now))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-live", mayRotate: true }, now))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Select higher-usage acctB via management API.
    expect((await setActiveViaApi(acctB.id)).status).toBe(200);

    // Running warm chat S1, its bound loadCodeAssist, and sessionless monitoring calls stay on acctA and do NOT consume the pick.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-live", mayRotate: false, session: s1 }, now + 5_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-live", mayRotate: true }, now + 6_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-live", mayRotate: false }, now + 7_000))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Next new session S2 consumes the one-shot pick onto acctB; subsequent S3 falls back to least-used acctA.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-live", mayRotate: false, session: s2 }, now + 8_000))
      .toEqual({ kind: "account", accountId: acctB.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-live", mayRotate: false, session: s3 }, now + 9_000))
      .toEqual({ kind: "account", accountId: acctA.id });

    // A fresh unbound caller also consumes a new manual selection on loadCodeAssist and carries it into its first turn.
    expect((await setActiveViaApi(acctB.id)).status).toBe(200);
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-unbound", mayRotate: true }, now + 10_000))
      .toEqual({ kind: "account", accountId: acctB.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-unbound", mayRotate: false, session: "aaaa1111-1111-4111-8111-111111111111" }, now + 11_000))
      .toEqual({ kind: "account", accountId: acctB.id });

    // Selecting a 100%-Gemini-spent account is ignored on unbound placement.
    setUsage(acctB, 100, now + 12_000);
    expect((await setActiveViaApi(acctB.id)).status).toBe(200);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-live", mayRotate: false, session: s4 }, now + 13_000))
      .toEqual({ kind: "account", accountId: acctA.id });
  });

  test("429 cooldown records pool_seat_release so prompt_cache.outcome attributes the failover move to pool_usage_limit", async () => {
    await launch();
    const { clearPoolSeatReleases, poolSeatReleaseAt } = await import("../../src/lib/pool-seat-release");
    const { oauthAccountLogLabel } = await import("../../src/codex/account-label");
    const { promptCacheOutcomeLine } = await import("../../src/server/prompt-cache-outcome");
    const { stopNativePromptCacheObservations } = await import("../../src/server/prompt-cache-observer");
    clearPoolSeatReleases();
    stopNativePromptCacheObservations();

    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    setUsage(acctA, 10, now);
    setUsage(acctB, 50, now);

    const s1 = "bbbb2222-2222-4222-8222-222222222222";
    const usageSse = `data: ${JSON.stringify({
      response: {
        modelVersion: "gemini-3.8-flash",
        usageMetadata: { promptTokenCount: 4096, candidatesTokenCount: 64, cachedContentTokenCount: 0 },
      },
    })}\r\n\r\n`;
    const body = JSON.stringify({
      project: "shared-pin-project",
      requestId: "req-429-attr",
      model: "gemini-3.8-flash",
      request: { contents: [{ role: "user", parts: [{ text: "prompt" }] }], labels: { trajectory_id: s1 } },
    });

    const outcomeLines = { get length() { return this.all.length; }, get all() { return logs.lines("info").filter(line => line.includes("event=prompt_cache.outcome")); }, at: (index: number) => outcomeLines.all.at(index) };
    let rateLimit: { access: string; retryAfter: string } | undefined;
    reply = captured => {
      if (rateLimit && captured.headers.get("authorization") === `Bearer ${rateLimit.access}`) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": rateLimit.retryAfter } });
      }
      return new Response(usageSse, { headers: { "content-type": "text/event-stream" } });
    };

    try {
      // Turn 1 pins s1 onto acctA.
      expect((await post("streamGenerateContent?alt=sse", body, { authorization: "Bearer agy-429-caller" })).status).toBe(200);
      for (let w = 0; w < 2_000 && outcomeLines.length < 1; w += 10) await Bun.sleep(10);
      expect(outcomeLines.at(-1)).toContain("reuse_expectation=fill");

      // Turn 2 meets 429 on acctA -> cools acctA + records pool seat release; retry moves to acctB.
      rateLimit = { access: acctA.credential.access, retryAfter: "300" };
      expect((await post("streamGenerateContent?alt=sse", body, { authorization: "Bearer agy-429-caller" })).status).toBe(429);
      const failover = await post("streamGenerateContent?alt=sse", body, { authorization: "Bearer agy-429-caller" });
      expect(failover.status).toBe(200);
      expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctB.credential.access}`);
      for (let w = 0; w < 2_000 && outcomeLines.length < 2; w += 10) await Bun.sleep(10);
      const movedLine = outcomeLines.at(-1)!;
      expect(movedLine).toContain("provider_id=google-antigravity");
      expect(movedLine).toContain("account_move_cause=pool_usage_limit");

      rateLimit = { access: acctB.credential.access, retryAfter: "00" };
      expect((await post("streamGenerateContent?alt=sse", body, { authorization: "Bearer agy-429-caller" })).status).toBe(429);
      expect(poolSeatReleaseAt(oauthAccountLogLabel(acctB.id, "google-antigravity"))).toBeUndefined();

      // An unheld move for another conversation keeps credential_changed.
      const unheldConvo = "cccc3333-3333-4333-8333-333333333333";
      const baseTurn = {
        provider: "google-antigravity",
        requestedModel: "streamGenerateContent",
        servedModel: "gemini-3.8-flash",
        usage: { inputTokens: 4096, outputTokens: 64, totalTokens: 4160, cacheReadInputTokens: 0 },
        usageStatus: "reported" as const,
        wireParsed: true,
        nativeCacheWire: true,
        succeeded: true,
        locallyAnswered: false,
        comboParent: false,
        conversationId: unheldConvo,
      };
      const logContext = { model: baseTurn.requestedModel, provider: baseTurn.provider, cacheHistoryModel: baseTurn.servedModel };
      promptCacheOutcomeLine({ ...baseTurn, startedAt: now, finishedAt: now + 10 }, { ...logContext, accountLogLabel: "o111111" });
      const unexpected = promptCacheOutcomeLine({ ...baseTurn, startedAt: now + 10_000, finishedAt: now + 10_010 }, { ...logContext, accountLogLabel: "o222222" });
      expect(unexpected).toContain("account_move_cause=credential_changed");
    } finally {
      clearPoolSeatReleases();
      stopNativePromptCacheObservations();
    }
  });

  test("graceful shutdown flush persists buffered session affinity without explicit flushAgySessionAffinity()", async () => {
    await launch();
    const { drainAndShutdown, resetLifecycleDrainStateForTests } = await import("../../src/server/lifecycle");
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { agyAffinityPath } = await import("../../src/server/agy-session-affinity-store");
    const { existsSync } = await import("node:fs");
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    const s1 = "dddd4444-4444-4444-8444-444444444444";
    setUsage(acctA, 10, now);
    setUsage(acctB, 70, now);

    const turnBody = JSON.stringify({
      project: "shared-pin-project",
      requestId: "req-shutdown-flush",
      model: "gemini-3.8-flash",
      request: { contents: [{ role: "user", parts: [{ text: "hello" }] }], labels: { trajectory_id: s1 } },
    });
    expect((await post("streamGenerateContent?alt=sse", turnBody, { authorization: "Bearer agy-shutdown-bearer" })).status).toBe(200);
    expect(existsSync(agyAffinityPath(home))).toBe(false);

    // Graceful server drain awaits registerOptionalAsyncFlushHook without waiting for the 1s debounce timer.
    try {
      expect(await drainAndShutdown(proxy, 5_000)).toBe(true);
      proxy = undefined;
      expect(existsSync(agyAffinityPath(home))).toBe(true);

      setUsage(acctA, 90, now + 5_000);
      setUsage(acctB, 10, now + 5_000);
      resetAgyAccountState({ preservePersisted: true });
      expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "after-shutdown", mayRotate: false, session: s1 }, now + 60_000))
        .toEqual({ kind: "account", accountId: acctA.id });
    } finally {
      resetLifecycleDrainStateForTests();
    }
  });

  test("idle pinned sessions (30m-24h), bound callers, and unpinned writeTrajectoryAcls do not steal one-shot active selections", async () => {
    await launch();
    const { AGY_CACHE_LIFETIME_MS, chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    const admin = readFileSync(join(home, "admin-api-token"), "utf8").trim();
    const setActiveViaApi = async (accountId: string) => fetch(new URL("/api/oauth/accounts/active", `http://127.0.0.1:${proxy!.port}`), {
      method: "PUT",
      headers: { "content-type": "application/json", "x-opencodex-api-key": admin },
      body: JSON.stringify({ provider: "google-antigravity", accountId }),
    });

    const allAccounts = getAccountSet("google-antigravity")!.accounts;
    const markOthersBusy = (at: number) => {
      for (const rest of allAccounts.slice(2)) setUsage(rest, 90, at);
    };
    setUsage(acctA, 10, now);
    setUsage(acctB, 60, now);
    markOthersBusy(now);
    const sIdle = "eeee5555-5555-4555-8555-555555555555";
    const sLegacy = "ffff6666-6666-4666-8666-666666666666";
    const sNew = "00007777-7777-4777-8777-777777777777";

    // Bind caller-bound and sIdle onto acctA.
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-bound", mayRotate: true }, now))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-bound", mayRotate: false, session: sIdle }, now))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Advance past 30m idle (still within 24h TTL and < 10pp advantage on acctB) and select acctB.
    const tIdle = now + AGY_CACHE_LIFETIME_MS + 1_000;
    setUsage(acctA, 10, tIdle);
    setUsage(acctB, 60, tIdle);
    markOthersBusy(tIdle);
    expect((await setActiveViaApi(acctB.id)).status).toBe(200);

    // 1. Unpinned writeTrajectoryAcls on fresh caller-bound stays on acctA without stealing acctB.
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-bound", mayRotate: false, session: sLegacy }, tIdle))
      .toEqual({ kind: "account", accountId: acctA.id });
    // 2. Idle pinned sIdle (31m) re-evaluates by 10pp margin, stays on acctA, and does not steal acctB.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-bound", mayRotate: false, session: sIdle }, tIdle + 1_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    // 3. New conversation sNew consumes the one-shot acctB selection, while caller-bound stays on acctA for monitoring & loadCodeAssist.
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-bound", mayRotate: false, session: sNew }, tIdle + 2_000))
      .toEqual({ kind: "account", accountId: acctB.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-bound", mayRotate: false }, tIdle + 3_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-bound", mayRotate: true }, tIdle + 4_000))
      .toEqual({ kind: "account", accountId: acctA.id });

    // 4. Repeated loadCodeAssist on a steered unbound caller holds the steered pick until its first turn arrives.
    const tSteer = tIdle + 10_000;
    setUsage(acctA, 10, tSteer);
    setUsage(acctB, 60, tSteer);
    markOthersBusy(tSteer);
    expect((await setActiveViaApi(acctB.id)).status).toBe(200);
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-steered-twice", mayRotate: true }, tSteer))
      .toEqual({ kind: "account", accountId: acctB.id });
    expect(chooseAgyAccount({ project: undefined, callerKey: "caller-steered-twice", mayRotate: true }, tSteer + 5_000))
      .toEqual({ kind: "account", accountId: acctB.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "caller-steered-twice", mayRotate: false, session: "12348888-8888-4888-8888-888888888888" }, tSteer + 6_000))
      .toEqual({ kind: "account", accountId: acctB.id });
  });

  test("short transient 429 detours a warm pinned session without evicting its pin or recording a seat release", async () => {
    await launch();
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { clearPoolSeatReleases, poolSeatReleaseAt } = await import("../../src/lib/pool-seat-release");
    const { oauthAccountLogLabel } = await import("../../src/codex/account-label");
    clearPoolSeatReleases();
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const now = Date.now();
    setUsage(acctA, 10, now);
    setUsage(acctB, 50, now);
    const session = "abcd1111-1111-4111-8111-111111111111";
    const body = JSON.stringify({
      project: "shared-pin-project",
      model: "gemini-4-hydrogen",
      request: { labels: { trajectory_id: session }, contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });

    let rateLimitShort = false;
    reply = captured => {
      if (rateLimitShort && captured.headers.get("authorization") === `Bearer ${acctA.credential.access}`) {
        return new Response("too many requests per minute", { status: 429, headers: { "retry-after": "30" } });
      }
      return new Response('data: {"ok":true}\n\n', { headers: { "content-type": "text/event-stream" } });
    };

    try {
      // Turn 1 pins onto acctA.
      expect((await post("streamGenerateContent?alt=sse", body, { authorization: "Bearer short-429-caller" })).status).toBe(200);
      expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctA.credential.access}`);

      // Turn 2 receives a 30s RPM 429 on acctA: no pool seat release recorded, next turn detours to acctB.
      rateLimitShort = true;
      expect((await post("streamGenerateContent?alt=sse", body, { authorization: "Bearer short-429-caller" })).status).toBe(429);
      expect(poolSeatReleaseAt(oauthAccountLogLabel(acctA.id, "google-antigravity"))).toBeUndefined();

      let decision: { readonly warmPinned?: boolean; readonly detour?: boolean } = {};
      expect(chooseAgyAccount({
        project: "shared-pin-project",
        callerKey: "short-429-caller",
        mayRotate: false,
        session,
        model: "gemini-4-hydrogen",
        onDecision: meta => { decision = meta; },
      }, Date.now() + 1_000)).toEqual({ kind: "account", accountId: acctB.id });
      expect(decision.detour).toBe(true);

      // Once the 30s cooldown expires, the session returns to its warm pin on acctA.
      expect(chooseAgyAccount({
        project: "shared-pin-project",
        callerKey: "short-429-caller",
        mayRotate: false,
        session,
        model: "gemini-4-hydrogen",
      }, Date.now() + 35_000)).toEqual({ kind: "account", accountId: acctA.id });
    } finally {
      clearPoolSeatReleases();
    }
  });

  test("forwards read-only GET /v1internal REST endpoints and enforces method and path boundaries", async () => {
    await launch();
    reply = () => Response.json({ cascadeNuxes: [] });
    const allowedGets = [
      { reqPath: "/agy/v1internal/cascadeNuxes?pageSize=50", upstreamPath: "/v1internal/cascadeNuxes", query: "?pageSize=50", model: "cascadeNuxes" },
      { reqPath: "/agy/v1internal/buildWithGooglePlugins", upstreamPath: "/v1internal/buildWithGooglePlugins", query: "", model: "buildWithGooglePlugins" },
      { reqPath: "/agy/v1internal/webDocsOptions", upstreamPath: "/v1internal/webDocsOptions", query: "", model: "webDocsOptions" },
      { reqPath: "/agy/v1internal/agentPlugins", upstreamPath: "/v1internal/agentPlugins", query: "", model: "agentPlugins" },
      { reqPath: "/agy/v1internal/agentPlugins/google.plugin-1", upstreamPath: "/v1internal/agentPlugins/google.plugin-1", query: "", model: "agentPlugins" },
    ];
    for (const entry of allowedGets) {
      clearRequestLogsForTests();
      const res = await get(entry.reqPath);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ cascadeNuxes: [] });
      const sent = calls.at(-1)!;
      expect(sent.method).toBe("GET");
      expect(sent.path).toBe(entry.upstreamPath);
      expect(sent.query).toBe(entry.query);
      expect(sent.bytes.byteLength).toBe(0);
      expect(sent.headers.get("content-length")).toBeNull();
      expect(sent.headers.get("user-agent")).toBe(agyAgent);
      expect(sent.headers.get("x-future-client")).toBe("opaque");
      expect(Object.values(tokens)).toContain(sent.headers.get("authorization")!);
      for (let wait = 0; wait < 100 && getRequestLogEntries().length === 0; wait++) await Bun.sleep(10);
      expect(getRequestLogEntries()[0]?.model).toBe(entry.model);
    }
    expect(logs.lines("warn").filter(line => line.includes('"reason":"unknown-path"'))).toHaveLength(0);
    expect(logs.lines("info").filter(line => line.includes("event=prompt_cache.outcome"))).toHaveLength(0);

    const callsBeforeRefusals = calls.length;
    const postToGetPath = await post("cascadeNuxes", "{}", {}, hubKey, "/agy/v1internal/cascadeNuxes");
    expect(postToGetPath.status).toBe(405);
    const getToPostPath = await get("/agy/v1internal:loadCodeAssist");
    expect(getToPostPath.status).toBe(405);
    for (const badPath of [
      "/agy/v1internal/unknownResource",
      "/agy/v1internal/agentPlugins/..",
      "/agy/v1internal/agentPlugins/a/b",
      `/agy/${hubKey}/v1internal/cascadeNuxes`,
    ]) {
      const bad = await get(badPath);
      expect(bad.status).toBe(404);
      expect(JSON.parse(bad.text).error.message).toStartWith("opencodex: ");
    }
    expect(calls).toHaveLength(callsBeforeRefusals);
  });

  test("logs relay compression state and wire-vs-decoded byte counts on /agy requests and refusals without leaking secrets", async () => {
    await launch();
    const rawBytes = new TextEncoder().encode(generate);
    const gzippedBytes = gzipSync(rawBytes);

    // 1. Relay-compressed generation request logs relay_decoded=true and both wire_bytes and decoded_bytes.
    const compressedRes = await post("streamGenerateContent?alt=sse", gzippedBytes, {
      "x-opencodex-relay-encoding": "gzip",
    });
    expect(compressedRes.status).toBe(200);
    for (let wait = 0; wait < 100 && !logs.lines("info").some(line => line.includes("event=prompt_cache.outcome")); wait++) await Bun.sleep(10);
    const compressedOutcome = logs.lines("info").findLast(line => line.includes("event=prompt_cache.outcome"))!;
    expect(compressedOutcome).toContain(`relay_decoded=true relay_encoding=gzip wire_bytes=${gzippedBytes.byteLength} decoded_bytes=${rawBytes.byteLength}`);

    // 2. Uncompressed generation request logs relay_decoded=false relay_encoding=none and equal byte counts.
    const prevOutcomeCount = logs.lines("info").filter(line => line.includes("event=prompt_cache.outcome")).length;
    const plainRes = await post("streamGenerateContent?alt=sse", rawBytes);
    expect(plainRes.status).toBe(200);
    for (let wait = 0; wait < 100 && logs.lines("info").filter(line => line.includes("event=prompt_cache.outcome")).length === prevOutcomeCount; wait++) await Bun.sleep(10);
    const plainOutcome = logs.lines("info").findLast(line => line.includes("event=prompt_cache.outcome"))!;
    expect(plainOutcome).toContain(`relay_decoded=false relay_encoding=none wire_bytes=${rawBytes.byteLength} decoded_bytes=${rawBytes.byteLength}`);

    // 2b. Client-compressed Content-Encoding: gzip (without relay header) logs content_encoding=gzip alongside relay_decoded=false.
    const beforeCeCount = logs.lines("info").filter(line => line.includes("event=prompt_cache.outcome")).length;
    const ceRes = await post("streamGenerateContent?alt=sse", gzippedBytes, { "content-encoding": "gzip" });
    expect(ceRes.status).toBe(200);
    for (let wait = 0; wait < 100 && logs.lines("info").filter(line => line.includes("event=prompt_cache.outcome")).length === beforeCeCount; wait++) await Bun.sleep(10);
    const ceOutcome = logs.lines("info").findLast(line => line.includes("event=prompt_cache.outcome"))!;
    expect(ceOutcome).toContain(`relay_decoded=false relay_encoding=none content_encoding=gzip wire_bytes=${gzippedBytes.byteLength} decoded_bytes=${gzippedBytes.byteLength}`);

    // 3. Local refusal after relay decode logs relayEncoding, relayDecoded, declaredBytes, wireBytes, and decodedBytes.
    const missingProject = new TextEncoder().encode('{"request":{"contents":[{"role":"user","parts":[{"text":"secret-prompt-text"}]}]}}');
    const missingProjectGzip = gzipSync(missingProject);
    const refused = await post("streamGenerateContent", missingProjectGzip, {
      "x-opencodex-relay-encoding": "gzip",
    });
    expect(refused.status).toBe(400);
    const refusalLine = logs.lines("warn").findLast(line => line.startsWith("[agy-passthrough] local refusal "))!;
    const detail = JSON.parse(refusalLine.slice("[agy-passthrough] local refusal ".length)) as Record<string, unknown>;
    expect(detail).toMatchObject({
      status: 400,
      reason: "project-required",
      stage: "post-admission",
      relayEncoding: "gzip",
      relayDecoded: true,
      contentEncoding: null,
      declaredBytes: missingProjectGzip.byteLength,
      wireBytes: missingProjectGzip.byteLength,
      decodedBytes: missingProject.byteLength,
    });
    expect(refusalLine).not.toContain(hubKey);
    expect(refusalLine).not.toContain("secret-prompt-text");
    expect(refusalLine).not.toContain("synthetic-pool-");
  });

  test("releases decoded request bytes as soon as upstream headers commit while SSE stays open", async () => {
    await launch();
    let sentBytesRef: WeakRef<Uint8Array> | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === upstream!.url.origin && init?.body instanceof Uint8Array) {
        sentBytesRef = new WeakRef(init.body);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
          },
        });
        return Promise.resolve(new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }));
      }
      return prevFetch(input, init);
    }, { preconnect() {} }) as typeof fetch;

    try {
      const compressed = gzipSync(Buffer.from(JSON.stringify({
        project: "synthetic-project-two",
        requestId: "gc-release-check",
        model: "gemini-3.8-flash-low",
        request: { contents: [{ role: "user", parts: [{ text: "x".repeat(64 * 1024) }] }] },
      })));
      await new Promise<void>((resolve, reject) => {
        const outgoing = request({
          host: "127.0.0.1",
          port: proxy!.port,
          path: `/agy/v1internal:streamGenerateContent?alt=sse`,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "x-opencodex-api-key": hubKey,
            "user-agent": agyAgent,
            authorization: "Bearer caller-own-token",
          },
        }, message => {
          expect(message.statusCode).toBe(200);
          let chunked = false;
          message.on("data", () => {
            if (chunked) return;
            chunked = true;
            void (async () => {
              expect(sentBytesRef).toBeDefined();
              await Bun.sleep(0);
              Bun.gc(true);
              await Bun.sleep(0);
              Bun.gc(true);
              expect(sentBytesRef?.deref()).toBeUndefined();
              streamController?.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              streamController?.close();
            })().catch(reject);
          });
          message.on("end", () => resolve());
          message.on("error", reject);
        });
        outgoing.on("error", reject);
        outgoing.end(compressed);
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("stickyUntilExhausted pins past idle cache expiry across >=10pp gaps until spent, then rotates once to highest capacity", async () => {
    await launch();
    const { chooseAgyAccount, AGY_CACHE_LIFETIME_MS } = await import("../../src/server/agy-passthrough-accounts");
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    const t0 = Date.now();
    setUsage(acctA, 15, t0);
    setUsage(acctB, 60, t0);

    // Initial pick takes highest remaining capacity (acctA: 15% used).
    const first = chooseAgyAccount({ project: "shared-pin-project", callerKey: "k-sticky", mayRotate: false, session: "66666666-6666-4666-8666-666666666666", stickyUntilExhausted: true }, t0);
    expect(first).toEqual({ kind: "account", accountId: acctA.id });

    // Past 30m cache lifetime with acctA at 92% used and acctB at 20% (>70pp less used): stay sticky on acctA.
    const tIdle = t0 + AGY_CACHE_LIFETIME_MS + 60_000;
    setUsage(acctA, 92, tIdle);
    setUsage(acctB, 20, tIdle);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "k-sticky", mayRotate: true, session: "66666666-6666-4666-8666-666666666666", stickyUntilExhausted: true }, tIdle))
      .toEqual({ kind: "account", accountId: acctA.id });

    // Once acctA hits 100% spent, rotate ONCE to acctB (highest remaining capacity) and stay sticky there.
    setUsage(acctA, 100, tIdle + 10);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "k-sticky", mayRotate: true, session: "66666666-6666-4666-8666-666666666666", stickyUntilExhausted: true }, tIdle + 10))
      .toEqual({ kind: "account", accountId: acctB.id });
    setUsage(acctA, 5, tIdle + 20);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "k-sticky", mayRotate: true, session: "66666666-6666-4666-8666-666666666666", stickyUntilExhausted: true }, tIdle + 20))
      .toEqual({ kind: "account", accountId: acctB.id });
  });

  test("public HTTP /agy wires autoSwitchThreshold=0 into sticky loadCodeAssist routing", async () => {
    await launch({ agyFailover: { enabled: true, autoSwitchThreshold: 0 } });
    const { acctA, acctB, setUsage } = await isolateSharedProjectPool();
    for (const row of getAccountSet("google-antigravity")!.accounts) {
      if (row.id !== acctA.id && row.id !== acctB.id) await setAccountPaused("google-antigravity", row.id, true);
    }
    const now = Date.now();
    setUsage(acctA, 20, now);
    setUsage(acctB, 60, now);

    const loadCall = () => post("loadCodeAssist", JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }));
    const r1 = await loadCall();
    expect(r1.status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctA.credential.access}`);

    // Even with a >70pp gap on loadCodeAssist (sessionless caller affinity), sticky mode keeps acctA while < 100%.
    setUsage(acctA, 95, now + 1);
    setUsage(acctB, 10, now + 1);
    const r2 = await loadCall();
    expect(r2.status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctA.credential.access}`);

    // Once acctA hits 100% spent, loadCodeAssist rotates once to highest-capacity acctB and sticks there.
    setUsage(acctA, 100, now + 2);
    const r3 = await loadCall();
    expect(r3.status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctB.credential.access}`);
    setUsage(acctA, 5, now + 3);
    const r4 = await loadCall();
    expect(r4.status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${acctB.credential.access}`);
  });

  test("public HTTP /agy keeps 10pp loadCodeAssist rebalance when autoSwitchThreshold is non-zero", async () => {
    await launch({ agyFailover: { enabled: true, autoSwitchThreshold: 80 } });
    const controlPool = await isolateSharedProjectPool();
    for (const row of getAccountSet("google-antigravity")!.accounts) {
      if (row.id !== controlPool.acctA.id && row.id !== controlPool.acctB.id) {
        await setAccountPaused("google-antigravity", row.id, true);
      }
    }
    const now = Date.now();
    controlPool.setUsage(controlPool.acctA, 20, now + 10);
    controlPool.setUsage(controlPool.acctB, 60, now + 10);
    const loadCall = () => post("loadCodeAssist", JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }));
    expect((await loadCall()).status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${controlPool.acctA.credential.access}`);
    controlPool.setUsage(controlPool.acctA, 55, now + 11);
    controlPool.setUsage(controlPool.acctB, 20, now + 11);
    expect((await loadCall()).status).toBe(200);
    expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${controlPool.acctB.credential.access}`);
  });

  test("unspent future-reset Gem (Weekly) readings stay in balancing past 6 hours and non-sticky warm sessions soft-drain at >=98%", async () => {
    await launch();
    const { chooseAgyAccount } = await import("../../src/server/agy-passthrough-accounts");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const { acctA, acctB } = await isolateSharedProjectPool();
    const now = Date.now();
    const recordWeekly = (row: typeof acctA, percent: number, ageMs: number) => {
      const latest = getAccountSet("google-antigravity")!.accounts.find(a => a.id === row.id)!;
      recordPassiveAccountQuota("google-antigravity", row.id, {
        customWindows: [{ label: "Gem (Weekly)", percent, resetAt: now + 48 * 3_600_000 }],
        updatedAt: now - ageMs,
      }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(row.id, latest.credential));
    };

    // 7h-old unspent 85% weekly reading still outranks 50% fresh reading (is NOT reset to 0% unused).
    recordWeekly(acctA, 85, 7 * 3_600_000);
    recordWeekly(acctB, 50, 1_000);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "retain-7h", mayRotate: false }, now))
      .toEqual({ kind: "account", accountId: acctB.id });

    // Non-sticky warm session drains at >=98% onto an emptier same-project owner, while writeTrajectoryAcls stays put.
    const session = "77777777-7777-4777-8777-777777777777";
    recordWeekly(acctA, 15, 0);
    recordWeekly(acctB, 60, 0);
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "soft-drain", mayRotate: false, session }, now))
      .toEqual({ kind: "account", accountId: acctA.id });

    recordWeekly(acctA, 98, 0);
    recordWeekly(acctB, 25, 0);
    expect(chooseAgyAccount({ project: undefined, callerKey: "soft-drain", mayRotate: false, session }, now + 10_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyAccount({ project: "shared-pin-project", callerKey: "soft-drain", mayRotate: false, session }, now + 11_000))
      .toEqual({ kind: "account", accountId: acctB.id });
  });

  test("tier-2 rechecks refresh active stale (>6h) seats after tier-1 spent/held seats and ignore idle seats", async () => {
    await launch();
    const { chooseAgyRecheckAccount, isAgyRecheckDue, noteAgySent } = await import("../../src/server/agy-passthrough-accounts");
    const { recordPassiveAccountQuota } = await import("../../src/providers/quota/account-cache");
    const { antigravityLoginIdentity } = await import("../../src/providers/antigravity-quota-identity");
    const rows = getAccountSet("google-antigravity")!.accounts;
    const acctA = rows[0]!;
    const acctB = rows[1]!;
    const now = Date.now();
    const recordWeekly = (row: typeof acctA, percent: number, ageMs: number) => recordPassiveAccountQuota("google-antigravity", row.id,
      { customWindows: [{ label: "Gem (Weekly)", percent, resetAt: now + 48 * 3_600_000 }], updatedAt: now - ageMs },
      Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(row.id, row.credential));

    // >6h idle seat: no recheck due.
    recordWeekly(acctA, 60, 7 * 3_600_000);
    recordWeekly(acctB, 50, 1_000);
    expect(isAgyRecheckDue(now)).toBe(false);
    expect(chooseAgyRecheckAccount({ project: undefined, runId: "idle-7h" }, now).kind).toBe("recheck-idle");

    // Seat served traffic AFTER its >6h quota reading: tier-2 recheck becomes due.
    noteAgySent(acctA.id, antigravityLoginIdentity(acctA.id, acctA.credential), now - 60_000);
    expect(isAgyRecheckDue(now)).toBe(true);

    // Tier-1 spent seat (past SPENT_RECHECK_MS) still wins priority over tier-2 stale-active seat.
    recordWeekly(acctB, 100, 9 * 3_600_000);
    expect(chooseAgyRecheckAccount({ project: undefined, runId: "tier1-first" }, now))
      .toEqual({ kind: "account", accountId: acctB.id });

    // Next run picks tier-2 stale-active seat acctA, then suppresses repeats for 6 hours.
    expect(chooseAgyRecheckAccount({ project: undefined, runId: "tier2-second" }, now + 1_000))
      .toEqual({ kind: "account", accountId: acctA.id });
    expect(chooseAgyRecheckAccount({ project: undefined, runId: "tier2-third" }, now + 2_000).kind).toBe("recheck-idle");
  });
});
