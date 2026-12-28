import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  CODEX_WS_COOLDOWN_MS,
  CODEX_WS_COOLDOWN_WINDOW_MS,
  CodexWsCooldown,
} from "../../src/server/responses/codex-ws-cooldown";
import { codexWsUpstreamFetch as rawCodexWsUpstreamFetch } from "../../src/server/responses/ws-upstream";
import { registerUpstreamRewriter } from "../../src/plugins/upstream-hooks";
import { captureConsole } from "../helpers/captured-console";
import { BOUNDED_WS_RUNTIME, codexWsUpstreamFetch, streamingInit } from "../helpers/ws-upstream-fixtures";

/**
 * ChatGPT can close one account's WebSockets mid-turn for minutes while HTTP keeps working. A turn
 * that already produced output cannot be replayed, so after two such closes the account's next
 * turns must not dial a socket at all.
 */
const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
const RealWebSocket = globalThis.WebSocket;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
let savedProxyEnv: Record<string, string | undefined>;
let dials = 0;
let script: (emit: (type: string, event?: unknown) => void) => void;

class ScriptedWebSocket {
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  constructor() {
    dials += 1;
    queueMicrotask(() => script((type, event = {}) => {
      for (const listener of [...this.listeners.get(type) ?? []]) listener(event);
    }));
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(value => value !== listener));
  }
  send() {}
  close() {}
}

const created = { data: JSON.stringify({ type: "response.created", response: { id: "r1" } }) };
const dropsMidReply: typeof script = emit => {
  emit("open");
  emit("message", created);
  emit("close", { code: 1006 });
};
const completes: typeof script = emit => {
  emit("open");
  emit("message", created);
  emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } }) });
  emit("close", { code: 1006 });
};

const overHttp = (async () => new Response("over http")) as unknown as typeof fetch;
function turnInit(account: string): RequestInit {
  const init = streamingInit();
  return { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${account}`, "chatgpt-account-id": account } };
}
const turn = (account: string): Promise<Response> => codexWsUpstreamFetch(CODEX_URL, turnInit(account), overHttp);
async function drop(account: string): Promise<void> {
  script = dropsMidReply;
  await expect((await turn(account)).text()).rejects.toThrow("closed before a Responses terminal event");
}

beforeEach(() => {
  savedProxyEnv = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
  dials = 0;
  globalThis.WebSocket = ScriptedWebSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  globalThis.WebSocket = RealWebSocket;
  for (const key of PROXY_ENV_KEYS) {
    if (savedProxyEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedProxyEnv[key];
  }
});

describe("an account whose websockets keep dying mid-turn", () => {
  test("is served over HTTP after the second drop, while other accounts keep their sockets", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await drop("a");
      await drop("a");
      expect(dials).toBe(2);
      expect(await (await turn("a")).text()).toBe("over http");
      expect(dials).toBe(2);
      expect(warn.mock.calls.filter(([line]) => String(line).startsWith("[codex-ws]"))).toHaveLength(1);

      script = completes;
      expect(await (await turn("b")).text()).toContain("response.completed");
      expect(dials).toBe(3);
    } finally { warn.mockRestore(); }
  });

  test("a socket that closes after its turn finished does not count", async () => {
    script = completes;
    for (let i = 0; i < 3; i++) expect(await (await turn("a")).text()).toContain("response.completed");
    expect(dials).toBe(3);
  });
});

describe("which deaths count", () => {
  test("a socket error followed by its close is one death", async () => {
    script = emit => { emit("open"); emit("error"); emit("close", { code: 1006 }); };
    expect((await turn("a")).status).toBe(502);
    script = completes;
    expect(await (await turn("a")).text()).toContain("response.completed");
    expect(dials).toBe(2);
  });

  test("a socket a plugin sent to another host is not held against the account", async () => {
    const unregister = registerUpstreamRewriter("cooldown-fixture", target => { target.url = target.url.replace("chatgpt.com", "localhost"); });
    try {
      for (let i = 0; i < 3; i++) await drop("a");
      expect(dials).toBe(3);
    } finally { unregister(); }
  });

  test("a steering turn keeps its socket during a cooldown", async () => {
    const logs = captureConsole(["warn"], /^\[codex-ws\] an account's ChatGPT websockets keep dropping mid-turn; /);
    try {
      await drop("a");
      await drop("a");
      script = completes;
      const steering = { kind: "steering" as const, relayActive: false, attached: false, ended: false,
        attach: () => () => {}, observe: () => false, steer() {}, continue: () => false };
      await rawCodexWsUpstreamFetch(CODEX_URL, turnInit("a"), overHttp, BOUNDED_WS_RUNTIME, undefined, undefined, steering);
      expect(dials).toBe(3);
      expect(logs.lines("warn")).toHaveLength(1);
    } finally {
      logs.restore();
    }
  });
});

describe("the cooldown clock", () => {
  test("needs both drops inside the window, then returns the account to websockets when it ends", () => {
    let now = 1_000;
    const cooldown = new CodexWsCooldown(() => now);
    expect(cooldown.recordDeath("k")).toBe(false);
    now += CODEX_WS_COOLDOWN_WINDOW_MS;
    expect(cooldown.recordDeath("k")).toBe(false);
    expect(cooldown.active("k")).toBe(false);
    now += 1;
    expect(cooldown.recordDeath("k")).toBe(true);
    // A turn that outlived the window and dies during the cooldown extends it, without a second start.
    now += 2 * CODEX_WS_COOLDOWN_WINDOW_MS;
    expect(cooldown.recordDeath("k")).toBe(false);
    now += CODEX_WS_COOLDOWN_MS - 1;
    expect(cooldown.active("k")).toBe(true);
    now += 1;
    expect(cooldown.active("k")).toBe(false);
    expect(cooldown.recordDeath("k")).toBe(false);
  });

  test("a request that names no account is never tracked", () => {
    const cooldown = new CodexWsCooldown();
    expect(cooldown.key({})).toBeNull();
    expect(cooldown.recordDeath(null)).toBe(false);
    expect(cooldown.active(null)).toBe(false);
  });
});
