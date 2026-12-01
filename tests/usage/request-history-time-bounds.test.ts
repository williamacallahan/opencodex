import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { appendUsageEntry, normalizeUsageEntryForTest, resetUsageReadCacheForTests } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const BOUND_MS = Date.parse("2026-12-01T04:00:00Z");
const config: OcxConfig = { port: 10100, defaultProvider: "a", providers: {} };
const previousHome = process.env.OPENCODEX_HOME;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-history-bounds-"));
  process.env.OPENCODEX_HOME = home;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
  for (const [requestId, timestamp] of [["before", BOUND_MS - 1000], ["after", BOUND_MS + 1000]] as const) {
    appendUsageEntry(normalizeUsageEntryForTest({
      requestId, timestamp, provider: "a", model: "m1", status: 200, durationMs: 10, usageStatus: "reported",
    }));
  }
});

afterEach(() => {
  closeRequestHistoryIndex();
  resetUsageReadCacheForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

async function historyGet(query: string): Promise<Response> {
  const req = new ManagementRequest(`http://localhost/api/request-history?${query}`, { method: "GET" });
  const response = await handleManagementAPI(req, new URL(req.url), config, { refreshCodexCatalog: async () => {} });
  expect(response).not.toBeNull();
  return response!;
}

async function requestIds(query: string): Promise<string[]> {
  const response = await historyGet(query);
  expect(response.status).toBe(200);
  const body = await response.json() as { entries: Array<{ requestId?: string; id?: string }> };
  return body.entries.map(row => row.requestId ?? row.id ?? "").sort();
}

describe("request-history from/to accept epoch milliseconds or ISO-8601 with a zone", () => {
  test("an ISO datetime with Z selects the same rows as the epoch value", async () => {
    expect(await requestIds(`from=${encodeURIComponent("2026-12-01T04:00:00Z")}`)).toEqual(["after"]);
    expect(await requestIds(`from=${BOUND_MS}`)).toEqual(["after"]);
  });

  test("an ISO datetime with an offset is converted to the same instant", async () => {
    expect(await requestIds(`from=${encodeURIComponent("2026-11-30T23:00:00-05:00")}`)).toEqual(["after"]);
    expect(await requestIds(`to=${encodeURIComponent("2026-12-01T06:00:00+02:00")}`)).toEqual(["before"]);
  });

  test.each([
    ["from", "2026-12-01", "invalid_from"],
    ["from", "2026-12-01T04:00:00", "invalid_from"],
    ["from", "yesterday", "invalid_from"],
    ["to", "2026-12-01T04:00:00", "invalid_to"],
    ["to", "garbage", "invalid_to"],
  ])("%s=%s answers 400 %s and names both accepted forms", async (name, value, code) => {
    const response = await historyGet(`${name}=${encodeURIComponent(value)}`);
    expect(response.status).toBe(400);
    const body = await response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe(code);
    expect(body.error.message).toContain("epoch milliseconds");
    expect(body.error.message).toContain("ISO-8601");
  });
});
