import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { ServerShutdownError } from "../../src/lib/abort";
import { startServer } from "../../src/server";
import { abortAndReleaseAllTurns, resetLifecycleDrainStateForTests, tryAdmitTurn } from "../../src/server/lifecycle";
import { handleLive } from "../../src/server/live";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * Caller-owned Live creation hands one POST to the provider. A forced restart after that POST and before its
 * headers may already have created the call: the no-retry refusal. Before the POST nothing was sent: retryable.
 */
const originalFetch = globalThis.fetch;
const TOKEN = fakeChatGptJwt({ chatgpt_account_id: "acct-123" });
let home: string;
let savedHome: string | undefined;
let codexHome: IsolatedCodexHome | null = null;
let stop: (() => Promise<void>) | undefined;

beforeEach(() => {
  savedHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-live-restart-cut-"));
  mkdirSync(home, { recursive: true });
  process.env.OPENCODEX_HOME = home;
  codexHome = installIsolatedCodexHome("ocx-live-restart-cut-codex-");
});
afterEach(async () => {
  await stop?.(); stop = undefined;
  globalThis.fetch = originalFetch;
  resetLifecycleDrainStateForTests();
  codexHome?.restore(); codexHome = null;
  if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = savedHome;
  removeTreeWithRetry(home);
});

function forwardConfig(): OcxConfig {
  return {
    port: 0, defaultProvider: "openai", openaiProviderTierVersion: 2,
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" } },
  } as OcxConfig;
}
function multipartLiveBody(sdp = "v=0"): { body: Uint8Array; contentType: string } {
  const boundary = "codex-realtime-call-boundary";
  const parts = [`--${boundary}`, `Content-Disposition: form-data; name="sdp"`, `Content-Type: application/sdp`, ``, sdp,
    `--${boundary}`, `Content-Disposition: form-data; name="session"`, `Content-Type: application/json`, ``, JSON.stringify({ model: "gpt-live" }), `--${boundary}--`, ``];
  return { body: new TextEncoder().encode(parts.join("\r\n")), contentType: `multipart/form-data; boundary=${boundary}` };
}
const usage = () => Response.json({ rate_limit: { allowed: true, primary_window: { used_percent: 0, limit_window_seconds: 18_000 } } });
const isUsage = (input: RequestInfo | URL) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  return url.hostname === "chatgpt.com" && url.pathname === "/backend-api/wham/usage";
};
const liveHeaders = (contentType: string) => ({ "content-type": contentType, authorization: `Bearer ${TOKEN}`, "chatgpt-account-id": "acct-123" });

test("a restart after the caller-owned live POST and before its headers is the no-retry refusal", async () => {
  const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of quiet) spy.mockImplementation(() => {});
  let posts = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (isUsage(input)) return Promise.resolve(usage());
    if (init?.method !== "POST") return Promise.resolve(Response.json({}));
    posts += 1;
    const signal = init.signal as AbortSignal;
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }) as unknown as typeof fetch;
  saveConfig(forwardConfig());
  const server = startServer(0, { inspectNativeCodexOwnership: ownedServiceHomeInspection("live restart cut fixture") });
  stop = async () => { await server.stop(true); };
  try {
    const { body, contentType } = multipartLiveBody("v=0-offer");
    const pending = originalFetch(new URL("/v1/live", server.url), { method: "POST", headers: liveHeaders(contentType), body: body as unknown as BodyInit })
      .then(async response => ({ response, text: await response.text() }));
    void pending.catch(() => {});
    const deadline = Date.now() + 5_000;
    while (posts === 0) {
      if (Date.now() > deadline) throw new Error("the live POST was never sent");
      await Bun.sleep(5);
    }
    abortAndReleaseAllTurns();
    const { response, text } = await Promise.race([pending, Bun.sleep(3_000).then(() => { throw new Error("live outlived the cut"); })]);
    expect(posts).toBe(1);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.has("retry-after")).toBe(false);
    expect(text).toContain("upstream_reset_replay_refused");
  } finally { for (const spy of quiet) spy.mockRestore(); }
});

test("a restart before the caller-owned live POST sends nothing and is the retryable shutdown answer", async () => {
  const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of quiet) spy.mockImplementation(() => {});
  let posts = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (isUsage(input)) return Promise.resolve(usage());
    if (init?.method === "POST") posts += 1;
    return Promise.resolve(new Response("v=0", { status: 201 }));
  }) as unknown as typeof fetch;
  const config = forwardConfig();
  saveConfig(config);
  const { body, contentType } = multipartLiveBody("v=0-offer");
  const lease = tryAdmitTurn()!;
  lease.cancel(new ServerShutdownError());
  try {
    const response = await handleLive(new Request("http://localhost/v1/live", { method: "POST", headers: liveHeaders(contentType), body: body as unknown as BodyInit }),
      config, { model: "", provider: "" }, lease);
    await response.text();
    expect(posts).toBe(0);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
  } finally { for (const spy of quiet) spy.mockRestore(); lease.release(); }
});
