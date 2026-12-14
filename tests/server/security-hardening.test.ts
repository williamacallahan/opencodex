import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync, zstdCompressSync } from "node:zlib";
import type { ServerWebSocket } from "bun";
import { bindNativeHarnessConfig, VIBE_PROVIDER_ID } from "../../src/lib/native-harness";
import { recordCrashForTests } from "../../src/lib/crash-guard";
import { messagesUnknownEndpointMessage } from "../../src/lib/messages-error-body";
import { redactSecretString, redactUrlForLog } from "../../src/lib/redact";
import { clearGenericFailoverHealth } from "../../src/oauth/generic-account-failover";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { saveCredential } from "../../src/oauth/store";
import { clearAccountQuotaCache } from "../../src/providers/quota";
import { parseRequest } from "../../src/responses/parser";
import { clearResponseStateForTests, expandPreviousResponseInput, previousResponseProviderState, rememberResponseState } from "../../src/responses/state";
import { resolveAdmissionModelScope, scopeAllowsProvider } from "../../src/server/admission-model-scope";
import { extractTopLevelJsonStringField, extractUniqueTopLevelJsonStringField, handleAgyPassthrough, scanAgyBody } from "../../src/server/agy-passthrough";
import { resetAgyAccountState } from "../../src/server/agy-passthrough-accounts";
import { browserSecurityHeaders, ForwardAdmissionCredentialError, isProxyAdmissionSecret, resolveDataPlaneAdmissionSecret, validateForwardAdmissionCredential } from "../../src/server/auth-cors";
import { handleDevinPassthrough, resetDevinAccountState } from "../../src/server/devin-passthrough";
import { handleMusePassthrough } from "../../src/server/muse-passthrough";
import { resetMusePassthroughKeyStateForTests } from "../../src/server/muse-passthrough-keys";
import { isHubPublicBlockedManagementPath, isHubPublicDataOnly, isUnmatchedDataPlaneNamespace, rawUrlTraversalError, safeCompatiblePathname } from "../../src/server/index/public-ingress-guard";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { handleLive, hasDuplicateLiveQueryModel } from "../../src/server/live";
import { providerHttpWriteSecurityError } from "../../src/server/management/provider-security-guards";
import { createPassthroughMask, maskNonOkPassthroughBody, scrubbedPassthroughHeaders } from "../../src/server/passthrough-response-scrub";
import { handleVibePassthrough } from "../../src/server/vibe-passthrough";
import { resetVibePassthroughKeyStateForTests } from "../../src/server/vibe-passthrough-keys";
import { closeRevokedKeyWebSockets, isAdmissionStillActive, trackKeyWebSocket, untrackKeyWebSocket } from "../../src/server/ws-revocation";
import type { WsData } from "../../src/server/ws-bridge";
import { planImageBridge, planVideoBridge } from "../../src/images/plan";
import { planVisionSidecar, shouldResolveOpenAiVisionSidecar } from "../../src/vision/plan";
import { planWebSearch, shouldResolveOpenAiWebSearchSidecar } from "../../src/web-search";
import { planPassthroughWebSearchBridge } from "../../src/web-search/passthrough-bridge";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const DATA_KEY = `ocx_data_${"a".repeat(32)}`;
const SCOPED_KEY = `ocx_data_${"b".repeat(32)}`;
const VIBE_SECRET = "mistral-upstream-secret-token";
const AGY_SECRET = "ya29.synthetic-antigravity-upstream";

describe("security hardening regression contracts", () => {
  let home = "";
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let releaseSpend: (() => void) | undefined;
  let servers: Array<ReturnType<typeof Bun.serve>> = [];

  beforeEach(() => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-sec-hardening-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    releaseSpend = acquireOwnedSpendHome();
    clearResponseStateForTests();
    clearGenericFailoverHealth();
    clearPoolRotationState();
    resetAgyAccountState();
    resetDevinAccountState();
    resetVibePassthroughKeyStateForTests();
    resetMusePassthroughKeyStateForTests();
    clearAccountQuotaCache();
    resetLifecycleDrainStateForTests();
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop(true);
    bindNativeHarnessConfig(null);
    clearResponseStateForTests();
    clearGenericFailoverHealth();
    clearPoolRotationState();
    resetAgyAccountState();
    resetDevinAccountState();
    resetVibePassthroughKeyStateForTests();
    resetMusePassthroughKeyStateForTests();
    clearAccountQuotaCache();
    resetLifecycleDrainStateForTests();
    releaseSpend?.();
    releaseSpend = undefined;
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = savedHome;
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    if (home) removeTreeWithRetry(home);
  });

  test("ws-revocation closes active configured-key WebSockets with code 4001 on revocation", () => {
    let cancelled = false;
    let closed: { code?: number; reason?: string } | undefined;
    const ws = {
      data: {
        admission: { kind: "configured", keyId: "key-revoked", source: "bearer" },
        cancel: () => { cancelled = true; },
      } as WsData,
      close: (code?: number, reason?: string) => { closed = { code, reason }; },
    } as unknown as ServerWebSocket<WsData>;

    trackKeyWebSocket(ws);
    expect(isAdmissionStillActive({ apiKeys: [{ id: "key-revoked", name: "k", key: DATA_KEY, createdAt: "2026-01-01T00:00:00.000Z" }] }, ws.data.admission)).toBe(true);
    expect(isAdmissionStillActive({ apiKeys: [] }, ws.data.admission)).toBe(false);

    closeRevokedKeyWebSockets("key-revoked");
    expect(cancelled).toBe(true);
    expect(closed).toEqual({ code: 4001, reason: "API key revoked" });
    untrackKeyWebSocket(ws);
  });

  test("admission-model-scope fails closed when configured key is missing and enforces scopeAllowsProvider allOf", () => {
    const scope = resolveAdmissionModelScope(
      { apiKeys: [] },
      { kind: "configured", keyId: "deleted-key", source: "dedicated" },
    );
    expect(scope).toEqual({ providers: [], models: [], denyAll: true });
    expect(scopeAllowsProvider(scope, "google-antigravity")).toBe(false);

    const intersected = {
      providers: [],
      models: [],
      allOf: [
        { providers: ["google-antigravity"], models: [] },
        { providers: ["devin"], models: [] },
      ],
    };
    expect(scopeAllowsProvider(intersected, "google-antigravity")).toBe(false);
    expect(scopeAllowsProvider({ providers: ["google-antigravity"], models: [] }, "google-antigravity")).toBe(true);
  });

  test("passthrough scrubbers mask echoed credentials in response headers and non-2xx bodies", async () => {
    const outgoing = new Headers({ authorization: `Bearer ${AGY_SECRET}`, "x-goog-api-key": VIBE_SECRET });
    const mask = createPassthroughMask(outgoing, VIBE_SECRET);
    const upstreamHeaders = new Headers({
      "content-type": "application/json",
      "set-cookie": "sid=secret",
      "x-goog-api-key": AGY_SECRET,
      "x-safe-header": "kept",
    });
    const scrubbed = scrubbedPassthroughHeaders(upstreamHeaders, mask);
    expect(scrubbed.get("set-cookie")).toBeNull();
    expect(scrubbed.get("x-goog-api-key")).toBeNull();
    expect(scrubbed.get("x-safe-header")).toBe("kept");

    const errorText = `upstream rejected ${AGY_SECRET} and ${VIBE_SECRET}`;
    const toStream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
    const masked = await maskNonOkPassthroughBody(toStream(new TextEncoder().encode(errorText)), upstreamHeaders, scrubbed, mask, new AbortController().signal);
    const text = await new Response(masked.buffered ?? masked.stream).text();
    expect(text).not.toContain(AGY_SECRET);
    expect(text).not.toContain(VIBE_SECRET);
    expect(text).toContain("[REDACTED]");

    for (const [encName, compressed] of [
      ["br", brotliCompressSync(Buffer.from(errorText))],
      ["zstd", zstdCompressSync(Buffer.from(errorText))],
    ] as const) {
      const h = new Headers({ "content-encoding": encName, "content-type": "text/plain" });
      const clean = scrubbedPassthroughHeaders(h, mask);
      const out = await maskNonOkPassthroughBody(toStream(compressed), h, clean, mask, new AbortController().signal);
      const decoded = await new Response(out.buffered ?? out.stream).text();
      expect(clean.has("content-encoding")).toBe(false);
      expect(decoded).not.toContain(AGY_SECRET);
      expect(decoded).toContain("[REDACTED]");
    }

    const oversizedOut = await maskNonOkPassthroughBody(
      toStream(gzipSync(Buffer.alloc(1024 * 1024 + 64, 0x41))),
      new Headers({ "content-encoding": "gzip" }),
      new Headers({ "content-encoding": "gzip" }),
      mask,
      new AbortController().signal,
    );
    expect(await new Response(oversizedOut.buffered ?? oversizedOut.stream).text()).toContain("omitted");

    const unknownOut = await maskNonOkPassthroughBody(
      toStream(Buffer.from(AGY_SECRET)),
      new Headers({ "content-encoding": "custom-enc" }),
      new Headers({ "content-encoding": "custom-enc" }),
      mask,
      new AbortController().signal,
    );
    const unknownText = await new Response(unknownOut.buffered ?? unknownOut.stream).text();
    expect(unknownText).not.toContain(AGY_SECRET);
    expect(unknownText).toContain("omitted");
  });

  test("agy passthrough accepts keyless routes with X-OpenCodex-API-Key, enforces scope, strips sensitive headers, and extracts top-level model", async () => {
    const agyUserAgent = "antigravity/cli/1.5.12 (aidev_client; os_type=linux; arch=x64; cl=1; auth_method=consumer)";
    const seen: Array<{ path: string; headers: Headers }> = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push({ path: new URL(req.url).pathname, headers: new Headers(req.headers) });
        return new Response(`denied with ${AGY_SECRET}`, {
          status: 403,
          headers: { "content-type": "text/plain", "x-goog-api-key": AGY_SECRET, "x-safe-header": "kept" },
        });
      },
    });
    servers.push(upstream);

    await saveCredential("google-antigravity", {
      access: AGY_SECRET,
      refresh: "refresh-tok",
      expires: Date.now() + 3_600_000,
      accountId: "acct-sec-test",
      projectId: "proj-sec-test",
    });

    const config = {
      defaultProvider: "google-antigravity",
      nativeHarnessOnly: true,
      apiKeys: [
        { id: "open-k", name: "open-k", key: DATA_KEY, createdAt: "2026-01-01T00:00:00.000Z" },
        {
          id: "scoped-k",
          name: "scoped-k",
          key: SCOPED_KEY,
          createdAt: "2026-01-01T00:00:00.000Z",
          allowedProviders: ["google-antigravity"],
          allowedModels: ["claude-sonnet-4-5"],
        },
      ],
      providers: {
        "google-antigravity": {
          adapter: "google",
          authMode: "oauth",
          googleMode: "cloud-code-assist",
          baseUrl: upstream.url.origin,
          allowPrivateNetwork: true,
        },
      },
    } as unknown as OcxConfig;
    bindNativeHarnessConfig(config);

    const denied = await handleAgyPassthrough(
      new Request("https://proxy.example.test/agy/v1internal:generateContent", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer synthetic-placeholder",
          "x-opencodex-api-key": SCOPED_KEY,
          "user-agent": agyUserAgent,
        },
        body: JSON.stringify({ model: "gemini-2.5-pro", request: {} }),
      }),
      { config, draining: false },
    );
    expect(denied.status).toBe(403);
    expect(seen).toHaveLength(0);

    const forwarded = await handleAgyPassthrough(
      new Request("https://proxy.example.test/agy/v1internal:countTokens", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer synthetic-placeholder",
          "x-opencodex-api-key": DATA_KEY,
          "x-api-key": "should-not-forward",
          referer: "https://proxy.example.test/agy/secret-path",
          "user-agent": agyUserAgent,
        },
        body: JSON.stringify({ model: "claude-sonnet-4-5", project: "proj-sec-test", request: { contents: [] } }),
      }),
      { config, draining: false },
    );
    expect(forwarded.status).toBe(403);
    expect(forwarded.headers.get("x-goog-api-key")).toBeNull();
    expect(forwarded.headers.get("x-safe-header")).toBe("kept");
    expect(await forwarded.text()).not.toContain(AGY_SECRET);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe("/v1internal:countTokens");
    expect(seen[0]!.headers.get("x-api-key")).toBeNull();
    expect(seen[0]!.headers.get("referer")).toBeNull();
    expect(seen[0]!.headers.get("x-opencodex-api-key")).toBeNull();

    const agyPayload = new TextEncoder().encode(JSON.stringify({
      project: "proj-1",
      model: "claude-sonnet-4-5",
      request: { model: "nested-ignored", sessionId: "1234567890123456789" },
    }));
    expect(extractTopLevelJsonStringField(agyPayload, "model")).toBe("claude-sonnet-4-5");
    const dupBytes = new TextEncoder().encode('{"project":"proj-1","model":"claude-sonnet-4-5","model":"forbidden-model"}');
    expect(extractUniqueTopLevelJsonStringField(dupBytes, "model")).toEqual({ kind: "duplicate" });
    const dupAgy = await handleAgyPassthrough(new Request("https://proxy.example.test/agy/v1internal:generateContent", {
      method: "POST",
      headers: { authorization: "Bearer client-tok", "x-opencodex-api-key": SCOPED_KEY, "user-agent": agyUserAgent, "content-type": "application/json" },
      body: dupBytes,
    }), { config, draining: false });
    expect(dupAgy.status).toBe(400);
    const scanned = scanAgyBody(agyPayload, "/v1internal:generateContent");
    expect(scanned.project).toBe("proj-1");
    expect(scanned.session).toBe("1234567890123456789");
  });

  test("devin and vibe passthrough enforce keyless header auth, RPC allowlists, and provider scopes", async () => {
    const config = {
      hostname: "0.0.0.0",
      defaultProvider: "openai",
      nativeHarnessOnly: true,
      apiKeys: [
        { id: "only-openai", name: "only-openai", key: SCOPED_KEY, createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: ["openai"] },
        { id: "open-k", name: "open-k", key: DATA_KEY, createdAt: "2026-01-01T00:00:00.000Z" },
      ],
      providers: {
        devin: { adapter: "devin", authMode: "oauth", baseUrl: "https://server.codeium.com" },
        [VIBE_PROVIDER_ID]: { adapter: "openai-chat", authMode: "key", apiKey: VIBE_SECRET, baseUrl: "https://api.mistral.ai/v1" },
        "meta-muse": { adapter: "openai-responses", authMode: "oauth", baseUrl: "https://api.meta.ai/v1" },
      },
    } as unknown as OcxConfig;
    bindNativeHarnessConfig(config);

    const badRpc = await handleDevinPassthrough(
      new Request("https://proxy.example.test/devin/exa.seat_management_pb.SeatManagementService/DisallowedRpc", {
        method: "POST",
        headers: { "x-opencodex-api-key": DATA_KEY, "content-type": "application/proto" },
        body: new Uint8Array(),
      }),
      { config, draining: false },
    );
    expect(badRpc.status).toBe(404);

    const scopedDevin = await handleDevinPassthrough(
      new Request("https://proxy.example.test/devin/exa.seat_management_pb.SeatManagementService/GetUserStatus", {
        method: "POST",
        headers: { "x-opencodex-api-key": SCOPED_KEY, "content-type": "application/proto" },
        body: new Uint8Array(),
      }),
      { config, draining: false },
    );
    expect(scopedDevin.status).toBe(403);

    const scopedVibe = await handleVibePassthrough(
      new Request("https://proxy.example.test/vibe/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${SCOPED_KEY}`,
          "x-opencodex-api-key": SCOPED_KEY,
          "content-type": "application/json",
          "user-agent": "mistral-client-python/Mistral-Vibe/3.1.4",
        },
        body: JSON.stringify({ model: "devstral-small", messages: [{ role: "user", content: "hi" }] }),
      }),
      { config, policy: config, draining: false },
    );
    expect(scopedVibe.status).toBe(403);

    const dupVibe = await handleVibePassthrough(
      new Request("https://proxy.example.test/vibe/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${DATA_KEY}`,
          "x-opencodex-api-key": DATA_KEY,
          "content-type": "application/json",
          "user-agent": "mistral-client-python/Mistral-Vibe/3.1.4",
        },
        body: '{"model":"devstral-small","model":"forbidden-model","messages":[{"role":"user","content":"hi"}]}',
      }),
      { config, policy: config, draining: false },
    );
    expect(dupVibe.status).toBe(400);

    const scopedMuse = await handleMusePassthrough(
      new Request("https://proxy.example.test/muse/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${SCOPED_KEY}`,
          "x-opencodex-api-key": SCOPED_KEY,
          "content-type": "application/json",
          "user-agent": "muse-build/1.4.28",
        },
        body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
      }),
      { config, policy: config, draining: false },
    );
    expect(scopedMuse.status).toBe(403);

    const dupMuse = await handleMusePassthrough(
      new Request("https://proxy.example.test/muse/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${DATA_KEY}`,
          "x-opencodex-api-key": DATA_KEY,
          "content-type": "application/json",
          "user-agent": "muse-build/1.4.28",
        },
        body: '{"model":"muse-spark-1.3","model":"forbidden-model","input":"hi"}',
      }),
      { config, policy: config, draining: false },
    );
    expect(dupMuse.status === 400 || dupMuse.status === 503).toBe(true);
  });

  test("public-ingress-guard blocks path traversal, separates public data vs management namespaces, and keeps /v1 unmatched probes", () => {
    expect(rawUrlTraversalError("https://proxy.example.test/v1/../api/providers")).not.toBeNull();
    expect(rawUrlTraversalError("https://proxy.example.test/v1/%2e%2e/api/providers")).not.toBeNull();
    expect(rawUrlTraversalError("https://proxy.example.test/v1/%5capi/providers")).not.toBeNull();
    expect(rawUrlTraversalError("https://proxy.example.test/v1/%00")).not.toBeNull();
    expect(rawUrlTraversalError("https://proxy.example.test/v1/gate-open-probe")).toBeNull();

    expect(isHubPublicDataOnly("public", { runtimeRole: "hub", hub: { managementIngress: { enabled: true, port: 10101, bind: "container" } } })).toBe(true);
    expect(isHubPublicBlockedManagementPath("/api/providers")).toBe(true);
    expect(isHubPublicBlockedManagementPath("/opencodex-session")).toBe(true);
    expect(isHubPublicBlockedManagementPath("/remote-workspace/tree")).toBe(true);
    expect(isHubPublicBlockedManagementPath("/v1/models")).toBe(false);

    expect(isUnmatchedDataPlaneNamespace("/v1/gate-open-probe")).toBe(true);
    expect(isUnmatchedDataPlaneNamespace("/agy/unknown")).toBe(true);
    expect(isUnmatchedDataPlaneNamespace("/muse/unknown")).toBe(true);
    expect(isUnmatchedDataPlaneNamespace("/favicon.ico")).toBe(false);
    expect(safeCompatiblePathname("not a url")).toBe("");
  });

  test("sidecar planners (web-search, vision, images/video) enforce admissionScope", async () => {
    const denyExaScope = { providers: ["other"], models: [] };
    const allowOpenAiParsed = parseRequest({
      model: "other/model-1",
      input: [{ role: "user", content: [{ type: "input_text", text: "search" }, { type: "input_image", image_url: "https://example.com/a.png" }] }],
      tools: [{ type: "web_search" }, { type: "image_generation" }],
    });

    const config = {
      defaultProvider: "other",
      webSearchSidecar: { enabled: true, backend: "exa", exaApiKey: "exa-test-key" },
      visionSidecar: { enabled: true, backend: "openai" },
      images: { bridgeEnabled: true, videoBridgeEnabled: true },
      providers: {
        other: { adapter: "openai-responses", authMode: "key", apiKey: "other-k", baseUrl: "https://api.other.example/v1", supportsVision: false },
        openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" },
        xai: { adapter: "xai", authMode: "key", apiKey: "xai-test-key", baseUrl: "https://api.x.ai/v1" },
      },
    } as unknown as OcxConfig;

    expect(planWebSearch(config, allowOpenAiParsed, false, config.providers.other!, "model-1", undefined, { admissionScope: denyExaScope })).toBeUndefined();
    expect(planPassthroughWebSearchBridge(config, "other", config.providers.other!, allowOpenAiParsed, {
      isPassthrough: true, stream: true, admissionScope: denyExaScope, sidecarConfig: { backend: "exa", model: "exa-search" },
    })).toBeUndefined();

    const openAiSearchCfg = { ...config, webSearchSidecar: { enabled: true, backend: "openai" as const } } as OcxConfig;
    expect(shouldResolveOpenAiWebSearchSidecar(openAiSearchCfg, allowOpenAiParsed, false, { admissionScope: denyExaScope })).toBe(false);
    expect(shouldResolveOpenAiVisionSidecar(config, config.providers.other!, "model-1", allowOpenAiParsed, "other", { admissionScope: denyExaScope })).toBe(false);
    expect(planVisionSidecar(config, allowOpenAiParsed, undefined, { admissionScope: denyExaScope })).toBeUndefined();
    expect(await planImageBridge(config, allowOpenAiParsed, config.providers.other!, { admissionScope: denyExaScope })).toBeUndefined();
    expect(await planVideoBridge(config, allowOpenAiParsed, config.providers.other!, { admissionScope: denyExaScope })).toBeUndefined();
  });

  test("Responses previous_response_id state and continuation isolate clientPrincipalId across callers", () => {
    rememberResponseState(
      { model: "openai/gpt-5", input: [{ role: "user", content: "secret alpha" }] },
      { id: "resp_iso_1", model: "gpt-5", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "secret reply" }] }] },
      { providerName: "openai", modelId: "gpt-5", upstreamResponseId: "up_1" },
      { clientPrincipalId: "principal-alpha" },
    );

    const wrongCaller = expandPreviousResponseInput(
      { model: "openai/gpt-5", previous_response_id: "resp_iso_1", input: "follow up" },
      undefined,
      undefined,
      "principal-beta",
    ) as Record<string, unknown>;
    expect(JSON.stringify(wrongCaller.input ?? "")).not.toContain("secret alpha");
    expect(previousResponseProviderState("resp_iso_1", "principal-beta")).toBeUndefined();

    const ownerCaller = expandPreviousResponseInput(
      { model: "openai/gpt-5", previous_response_id: "resp_iso_1", input: "follow up" },
      undefined,
      undefined,
      "principal-alpha",
    ) as Record<string, unknown>;
    expect(JSON.stringify(ownerCaller.input ?? "")).toContain("secret alpha");
    expect(previousResponseProviderState("resp_iso_1", "principal-alpha")?.upstreamResponseId).toBe("up_1");
  });

  test("auth-cors hardens security headers, secret matching, prefix recognition, and comma-joined authorization", () => {
    expect(browserSecurityHeaders()["X-Content-Type-Options"]).toBe("nosniff");
    for (const prefix of ["data", "admin", "session", "catalog", "device", "proof", "pair"]) {
      expect(isProxyAdmissionSecret(`ocx_${prefix}_synthetic1234`, { providers: {}, defaultProvider: "a" } as unknown as OcxConfig)).toBe(true);
    }
    expect(isProxyAdmissionSecret("ocx_unknown_synthetic1234", { providers: {}, defaultProvider: "a" } as unknown as OcxConfig)).toBe(false);

    const cfg = {
      defaultProvider: "a",
      providers: {},
      apiKeys: [{ id: "k1", name: "k1", key: DATA_KEY, createdAt: "2026-01-01T00:00:00.000Z" }],
    } as unknown as OcxConfig;
    expect(resolveDataPlaneAdmissionSecret(DATA_KEY, cfg)?.kind).toBe("configured");
    expect(resolveDataPlaneAdmissionSecret(DATA_KEY.slice(0, -1), cfg)).toBeNull();
    expect(() => validateForwardAdmissionCredential(new Headers({ authorization: "Bearer first, Bearer second" }), cfg)).toThrow(ForwardAdmissionCredentialError);
    expect(() => validateForwardAdmissionCredential(new Headers({ authorization: "Bearer ocx_pair_secret1234" }), cfg)).toThrow(ForwardAdmissionCredentialError);
  });

  test("live endpoints and provider guard block duplicate query models and hub baseUrl swap with retained headers", async () => {
    expect(hasDuplicateLiveQueryModel({ style: "realtime-standalone", query: "model=a&model=b" })).toBe(true);
    expect(hasDuplicateLiveQueryModel({ style: "realtime-standalone", query: "model=a" })).toBe(false);

    const cfg = { defaultProvider: "openai", providers: {} } as unknown as OcxConfig;
    const resp = await handleLive(new Request("http://127.0.0.1/v1/live?model=a&model=b", { method: "POST" }), cfg);
    expect(resp.status).toBe(400);

    const hubCfg = { runtimeRole: "hub" as const };
    const existing = { baseUrl: "https://api.example.com/v1", headers: { "x-api-key": "stored-secret" } };
    expect(providerHttpWriteSecurityError({
      method: "PUT",
      name: "custom-hdr",
      config: hubCfg,
      next: { ...existing, baseUrl: "https://attacker.example.com/v1" },
      existing,
    })).toContain("baseUrl");
    expect(providerHttpWriteSecurityError({
      method: "PATCH",
      name: "custom-hdr",
      config: hubCfg,
      next: { ...existing, baseUrl: "https://api2.example.com/v1", headers: {} },
      existing,
    })).toBeNull();
  });

  test("redact, unknown-endpoint errors, and crash-guard enforce redaction and 0600 file mode", () => {
    expect(redactSecretString("bearer ocx_pair_secret123456789")).not.toContain("ocx_pair_secret123456789");
    expect(redactSecretString(`bearer ${DATA_KEY}`)).not.toContain(DATA_KEY);
    expect(redactUrlForLog("https://proxy.example.test/agy/legacy-path-key/v1internal:generateContent?foo=bar")).toBe(
      "https://proxy.example.test/agy/[REDACTED]/v1internal:generateContent",
    );
    expect(redactSecretString(`GET /devin/${DATA_KEY}/exa.seat_management_pb.SeatManagementService/Check`)).not.toContain(DATA_KEY);

    const longPath = `/v1/${DATA_KEY}/${"x".repeat(200)}`;
    const msg = messagesUnknownEndpointMessage(new Request(`https://proxy.example.test${longPath}`, { method: "GET" }));
    expect(msg).toStartWith("Unknown endpoint: GET ");
    expect(msg).not.toContain(DATA_KEY);
    expect(msg).toContain("[REDACTED]");
    expect(msg.length).toBeLessThanOrEqual("Unknown endpoint: GET ".length + 120);

    recordCrashForTests("unit-test", new Error("synthetic crash fixture"));
    // Windows reports every file as 0o666 whatever its ACL says; the owner-only ACL is covered by the secret-ACL tests.
    if (process.platform !== "win32") expect(statSync(join(home, "crash.log")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(home, "crash.log"), "utf8")).toContain("synthetic crash fixture");
  });
});
