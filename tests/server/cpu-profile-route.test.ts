/**
 * POST /api/system/cpu-profile through the real management dispatcher. Authentication is the
 * gate every /api/* request passes before dispatch, so the refusal cases run `requireManagementAuth`
 * against this route and against GET /api/system/memory and compare.
 */
import { describe, expect, test } from "bun:test";
import { handleManagementAPI } from "../../src/server/management-api";
import { requireManagementAuth, type ManagementAuthState } from "../../src/server/management-auth";
import {
  LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER,
  LOCAL_MANAGEMENT_CAPABILITY_HEADER,
  LOCAL_MANAGEMENT_CAPABILITY_TTL_MS,
  LOCAL_MANAGEMENT_EXPECTED_PID_HEADER,
  LOCAL_MANAGEMENT_NONCE_HEADER,
  LOCAL_MANAGEMENT_READ_PATHS,
  createLocalManagementReadCapability,
} from "../../src/lib/local-management-capability";
import { ManagementRequest } from "../helpers/management-auth";
import type { OcxConfig } from "../../src/types";

const URL_TEXT = "http://127.0.0.1:10100/api/system/cpu-profile";
const config: OcxConfig = {
  port: 10100,
  defaultProvider: "openai",
  providers: { openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", apiKey: "fixture", defaultModel: "fixture" } },
};

interface ProfileBody {
  seconds: number;
  intervalMicros: number;
  startedAt: string;
  samples: number;
  topSelf: Array<{ function: string; source: string; line?: number; samples: number; share: number }>;
  topInclusive: Array<{ function: string; source: string; samples: number }>;
  topStacks: Array<{ frames: string[]; samples: number }>;
}

function post(body: unknown, signal?: AbortSignal): Promise<Response | null> {
  const request = new ManagementRequest(URL_TEXT, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    signal,
  });
  return handleManagementAPI(request, new URL(URL_TEXT), config);
}

let sink = 0;
function spinForCpuProfileTest(): void {
  let accumulator = sink;
  for (let index = 0; index < 3_000_000; index++) accumulator = (accumulator * 31 + index) | 0;
  sink = accumulator;
}

describe("POST /api/system/cpu-profile", () => {
  test("names the function that was busy during the capture, with repository-relative sources", async () => {
    const timer = setInterval(spinForCpuProfileTest, 5);
    try {
      const response = await post({ seconds: 1 });
      expect(response?.status).toBe(200);
      const body = await response!.json() as ProfileBody;
      expect(body.seconds).toBe(1);
      expect(body.intervalMicros).toBe(2000);
      expect(Number.isNaN(Date.parse(body.startedAt))).toBe(false);
      expect(body.samples).toBeGreaterThan(0);
      const busy = body.topSelf.find(entry => entry.function === "spinForCpuProfileTest");
      expect(busy?.source).toBe("tests/server/cpu-profile-route.test.ts");
      expect(JSON.stringify(body)).not.toContain(process.cwd());
    } finally {
      clearInterval(timer);
    }
  });

  test("rejects bad input with 400 and starts nothing", async () => {
    const bodies: unknown[] = [
      { seconds: 0 }, { seconds: 31 }, { seconds: 1.5 }, { seconds: "5" },
      { intervalMicros: 499 }, { intervalMicros: 10_001 }, { intervalMicros: 2000.5 },
      { seconds: 1, extra: true }, [1], "{not json", "null",
    ];
    for (const body of bodies) {
      const response = await post(body);
      expect(response?.status, JSON.stringify(body)).toBe(400);
      expect(await response!.json()).toMatchObject({ success: false });
    }
  });

  test("a second request during a capture gets 409 with Retry-After, and the lock clears afterwards", async () => {
    const first = post({ seconds: 2 });
    await Bun.sleep(150);
    const second = await post({ seconds: 1 });
    expect(second?.status).toBe(409);
    expect(Number(second!.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect((await first)?.status).toBe(200);
    const third = await post({ seconds: 1 });
    expect(third?.status).toBe(200);
  });

  test("a client that disconnects ends the capture and releases the lock", async () => {
    const controller = new AbortController();
    const aborted = post({ seconds: 30 }, controller.signal);
    await Bun.sleep(150);
    controller.abort();
    expect((await aborted)?.status).toBe(200);
    expect((await post({ seconds: 1 }))?.status).toBe(200);
  });
});

describe("authentication", () => {
  const state: ManagementAuthState = {
    available: true, token: "cpu-profile-fixture-admin", source: "environment", sessions: new Map(), pairingGrants: new Map(),
  };
  const local = { pid: process.pid, port: 10100, attestationSecret: "A".repeat(43) };
  const origin = "http://127.0.0.1:10100";

  test("an unauthenticated caller is refused exactly as the memory route refuses it", async () => {
    const memory = requireManagementAuth(new ManagementRequest(`${origin}/api/system/memory`), state, config, local);
    const profile = requireManagementAuth(new ManagementRequest(URL_TEXT, { method: "POST" }), state, config, local);
    expect(profile?.status).toBe(401);
    expect(profile?.status).toBe(memory?.status);
    expect(await profile!.json()).toEqual(await memory!.json());
  });

  test("the admin credential is admitted and a memory-read capability is not replayable here", () => {
    const admin = new ManagementRequest(URL_TEXT, { method: "POST", headers: { "x-opencodex-api-key": state.available ? state.token : "" } });
    expect(requireManagementAuth(admin, state, config, local)).toBeNull();

    const nonce = "B".repeat(43);
    const expiresAt = Date.now() + LOCAL_MANAGEMENT_CAPABILITY_TTL_MS;
    const memoryCapability = createLocalManagementReadCapability(
      local.attestationSecret, nonce, "GET", LOCAL_MANAGEMENT_READ_PATHS.systemMemory, local.pid, local.port, expiresAt,
    )!;
    const headers = {
      [LOCAL_MANAGEMENT_EXPECTED_PID_HEADER]: String(local.pid),
      [LOCAL_MANAGEMENT_NONCE_HEADER]: nonce,
      [LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER]: String(expiresAt),
      [LOCAL_MANAGEMENT_CAPABILITY_HEADER]: memoryCapability,
    };
    const replay = requireManagementAuth(new ManagementRequest(URL_TEXT, { method: "POST", headers }), state, config, local);
    expect(replay?.status).toBe(401);
  });
});
