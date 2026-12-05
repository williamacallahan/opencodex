import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { settledUsageResponse } from "../helpers/usage-cold-read";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { noteArchiveChanged } from "../../src/usage/archive-segments";
import { handleManagementAPI } from "../../src/server/management-api";
import { resetUsageReadCacheForTests, usageLogPath } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { jsonl, writeArchiveTotals, writeSegment } from "../helpers/usage-archive-rows";

const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };
const HOUR = 3_600_000;
const AT = Date.UTC(2026, 10, 20, 10, 5);

let home: string;
let previousHome: string | undefined;

function attempt(ordinal: number, fields: Record<string, unknown>): Record<string, unknown> {
  return { ordinal, adapter: "openai-responses", status: 200, durationMs: 100, sendCount: 1, recoveryKinds: [], usageStatus: "reported", ...fields };
}

/** (a) a plain row; (b) a combo whose first target failed and whose second served it as Reserve; (c) a combo its first target served. */
const ROWS = [
  {
    requestId: "plain", timestamp: AT, provider: "anthropic", model: "claude-3-haiku-20240307", status: 200, durationMs: 100,
    usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 10 }, client: "claude_code",
  },
  {
    requestId: "failover", timestamp: AT + 60_000, provider: "combo", model: "team-combo", requestedModel: "team-combo", status: 200,
    durationMs: 300, usageStatus: "reported", usage: { inputTokens: 200, outputTokens: 20 }, client: "codex_cli",
    attempts: [
      attempt(1, { provider: "deepseek", model: "deepseek-chat", adapter: "openai-chat", status: 429, durationMs: 50, usageStatus: "unreported" }),
      attempt(2, { provider: "openai", model: "gpt-5.5", wireModel: "gpt-reserve", usage: { inputTokens: 200, outputTokens: 20 }, accountLogLabel: "p0a1b2c" }),
    ],
  },
  {
    requestId: "first-target", timestamp: AT + 120_000, provider: "combo", model: "team-combo", requestedModel: "team-combo", status: 200,
    durationMs: 100, usageStatus: "reported", usage: { inputTokens: 50, outputTokens: 5 }, client: "codex_cli",
    attempts: [attempt(1, { provider: "codex-lb", model: "gpt-5.5", usage: { inputTokens: 50, outputTokens: 5 } })],
  },
];

async function get<T>(path: string): Promise<T> {
  const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
  const response = await settledUsageResponse(() => handleManagementAPI(req, new URL(req.url), config, {}));
  if (response.status !== 200) throw new Error(`GET ${path} answered ${response?.status}`);
  return await response.json() as T;
}

interface Figures { requests: number; totalTokens: number }
interface Pricing { pricedRequests: number; unpricedRequests: number; unmeteredRequests: number; estimatedCostUsd: number }
const pricing = ({ pricedRequests, unpricedRequests, unmeteredRequests, estimatedCostUsd }: Pricing): Pricing =>
  ({ pricedRequests, unpricedRequests, unmeteredRequests, estimatedCostUsd });
interface LiveBody { summary: Figures; providers: Array<{ provider: string } & Figures>; models: Array<{ model: string } & Figures> }
interface ArchiveBody { attribution: string; summary: Figures & { attemptCount: number }; byProvider: { rows: Array<{ key: string } & Figures> }; byModel: { rows: Array<{ key: string } & Figures> } }

const pick = ({ requests, totalTokens }: Figures): Figures => ({ requests, totalTokens });
function byKey<T extends Figures>(rows: readonly T[], keyOf: (row: T) => string): Record<string, Figures> {
  const out: Record<string, Figures> = {};
  for (const row of rows) {
    const current = out[keyOf(row)] ?? { requests: 0, totalTokens: 0 };
    out[keyOf(row)] = { requests: current.requests + row.requests, totalTokens: current.totalTokens + row.totalTokens };
  }
  return out;
}

/**
 * Replace the live ledger with one that starts later, as a published trim leaves it, and wait until
 * the usage filter index verifies where it starts, which a read schedules in the background.
 */
async function retireLiveLedger(): Promise<void> {
  const startsAt = AT + 30 * 24 * HOUR;
  writeFileSync(usageLogPath(), jsonl([{ ...ROWS[0], requestId: "after-trim", timestamp: startsAt }]));
  resetUsageReadCacheForTests();
  noteArchiveChanged();
  const verified = async () => (await get<{ coverage: { liveLedgerSince: string | null } }>(`/api/usage/archive?since=${AT}&until=${AT + HOUR}`)).coverage.liveLedgerSince;
  for (const started = Date.now(); await verified() !== new Date(startsAt).toISOString(); await Bun.sleep(25)) {
    if (Date.now() - started > 10_000) throw new Error("the live ledger's earliest row was never verified");
  }
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-archive-attribution-"));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(join(home, "usage-archive"), { mode: 0o700 });
  resetUsageReadCacheForTests();
});

afterEach(() => {
  closeRequestHistoryIndex();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("archive attribution matches the live summary", () => {
  test("totals, per-provider and per-model figures, and a provider filter equal /api/usage over the same rows", async () => {
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(ROWS));
    await writeArchiveTotals(writeSegment(join(home, "usage-archive"), "901", jsonl(ROWS), "2026-11-20T10-05-00.000Z"));
    const hour = Math.floor(AT / HOUR) * HOUR;
    const liveWindow = `since=${hour}&until=${hour + HOUR - 1}`;
    const archiveWindow = `since=${hour}&until=${hour + HOUR}`;

    const live = await get<LiveBody>(`/api/usage?range=all&${liveWindow}`);
    const liveOpenai = await get<LiveBody>(`/api/usage?range=all&${liveWindow}&provider=openai`);
    // The same rows in the live ledger would make the segment look like its copy, so it moves on first.
    await retireLiveLedger();
    const archive = await get<ArchiveBody>(`/api/usage/archive?${archiveWindow}`);
    expect(archive.attribution).toBe("per-attempt");
    expect(pick(archive.summary)).toEqual(pick(live.summary));
    expect(archive.summary).toMatchObject({ requests: 3, attemptCount: 4 });
    expect(byKey(archive.byProvider.rows, row => row.key)).toEqual(byKey(live.providers, row => row.provider));
    expect(byKey(archive.byModel.rows, row => row.key)).toEqual(byKey(live.models, row => row.model));
    // Reserve, named only by the serving attempt's wire model, is its own model row in both.
    expect(byKey(archive.byModel.rows, row => row.key)["gpt-reserve"]).toEqual({ requests: 1, totalTokens: 220 });
    expect(archive.byProvider.rows.map(row => row.key)).not.toContain("combo");

    // The filter selects one attempt of the failover request, whose pricing class the totals keep once:
    // the answer is the live one or declined.
    const archiveOpenai = await get<ArchiveBody & { complete: boolean }>(`/api/usage/archive?${archiveWindow}&provider=openai`);
    if (archiveOpenai.complete) {
      expect(pick(archiveOpenai.summary)).toEqual(pick(liveOpenai.summary));
      expect(pricing(archiveOpenai.summary as unknown as Pricing)).toEqual(pricing(liveOpenai.summary as unknown as Pricing));
    } else {
      expect(archiveOpenai.summary).toBeNull();
    }
  });

  test("a filter to a request's first, unmetered attempt gives the live pricing figures or declines them", async () => {
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl(ROWS));
    await writeArchiveTotals(writeSegment(join(home, "usage-archive"), "903", jsonl(ROWS), "2026-11-20T10-05-00.000Z"));
    const hour = Math.floor(AT / HOUR) * HOUR;
    const live = await get<LiveBody>(`/api/usage?range=all&since=${hour}&until=${hour + HOUR - 1}&provider=deepseek`);
    await retireLiveLedger();
    const archive = await get<ArchiveBody & { complete: boolean }>(`/api/usage/archive?since=${hour}&until=${hour + HOUR}&provider=deepseek`);
    if (archive.complete) {
      expect(pick(archive.summary)).toEqual(pick(live.summary));
      expect(pricing(archive.summary as unknown as Pricing)).toEqual(pricing(live.summary as unknown as Pricing));
    } else {
      expect(archive.summary).toBeNull();
    }
  });

  test.each([
    ["the measured attempt first and the unmetered one last", [
      { provider: "alpha", model: "gpt-5.5", usage: { inputTokens: 40, outputTokens: 4 } },
      { provider: "beta", model: "unpriced-model", status: 429, usageStatus: "unreported" },
    ]],
    ["the unmetered attempt first and the measured one last", [
      { provider: "alpha", model: "unpriced-model", status: 429, usageStatus: "unreported" },
      { provider: "beta", model: "gpt-5.5", usage: { inputTokens: 40, outputTokens: 4 } },
    ]],
  ])("with %s, every filtered and per-attempt pricing figure is the live one or declined", async (_label, attempts) => {
    const row = {
      requestId: "two-attempts", timestamp: AT, provider: "combo", model: "team-combo", requestedModel: "team-combo", status: 200,
      durationMs: 100, usageStatus: "reported", usage: { inputTokens: 40, outputTokens: 4 }, client: "codex_cli",
      attempts: attempts.map((fields, index) => attempt(index + 1, fields)),
    };
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl([row]));
    await writeArchiveTotals(writeSegment(join(home, "usage-archive"), "904", jsonl([row]), "2026-11-20T10-05-00.000Z"));
    const hour = Math.floor(AT / HOUR) * HOUR;
    const live = await get<LiveBody>(`/api/usage?range=all&since=${hour}&until=${hour + HOUR - 1}`);
    const liveByProvider = Object.fromEntries(await Promise.all(["alpha", "beta"].map(async provider =>
      [provider, await get<LiveBody>(`/api/usage?range=all&since=${hour}&until=${hour + HOUR - 1}&provider=${provider}`)] as const)));
    await retireLiveLedger();
    for (const provider of ["alpha", "beta"]) {
      const archive = await get<ArchiveBody & { complete: boolean }>(`/api/usage/archive?since=${hour}&until=${hour + HOUR}&provider=${provider}`);
      if (archive.complete) expect(pricing(archive.summary as unknown as Pricing)).toEqual(pricing(liveByProvider[provider]!.summary as unknown as Pricing));
      else expect(archive.summary).toBeNull();
    }
    // Per-provider rows of the unfiltered answer: the live figure, or no pricing figure at all.
    const archive = await get<ArchiveBody & { complete: boolean }>(`/api/usage/archive?since=${hour}&until=${hour + HOUR}`);
    expect(archive.complete).toBe(true);
    for (const rowOfProvider of archive.byProvider.rows as unknown as Array<{ key: string } & Partial<Pricing>>) {
      const liveRow = (live.providers as unknown as Array<{ provider: string } & Partial<Pricing>>).find(entry => entry.provider === rowOfProvider.key);
      for (const field of ["pricedRequests", "unpricedRequests", "unmeteredRequests"] as const) {
        if (rowOfProvider[field] !== null) expect(rowOfProvider[field]).toBe(liveRow?.[field] ?? 0);
      }
    }
  });

  test("a legacy sidecar declines every provider, model and provider-and-model selection of some of a request's attempts", async () => {
    const row = {
      requestId: "three-attempts", timestamp: AT, provider: "combo", model: "team-combo", requestedModel: "team-combo", status: 200,
      durationMs: 300, usageStatus: "reported", usage: { inputTokens: 70, outputTokens: 7 }, client: "codex_cli",
      attempts: [
        attempt(1, { provider: "alpha", model: "unpriced-model", status: 429, usageStatus: "unreported" }),
        attempt(2, { provider: "beta", model: "unpriced-model", usage: { inputTokens: 30, outputTokens: 3 } }),
        attempt(3, { provider: "gamma", model: "gpt-5.5", usage: { inputTokens: 40, outputTokens: 4 } }),
      ],
    };
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl([row]));
    await writeArchiveTotals(writeSegment(join(home, "usage-archive"), "906", jsonl([row]), "2026-11-20T10-05-00.000Z"));
    await retireLiveLedger();
    const hour = Math.floor(AT / HOUR) * HOUR;
    for (const filter of ["provider=alpha", "provider=gamma", "model=gpt-5.5", "model=unpriced-model", "provider=beta&model=unpriced-model"]) {
      const archive = await get<ArchiveBody & { complete: boolean; coverage: { inexact: Array<{ reason: string }> } }>(`/api/usage/archive?since=${hour}&until=${hour + HOUR}&${filter}`);
      expect({ filter, complete: archive.complete, summary: archive.summary, reasons: archive.coverage.inexact.map(item => item.reason) })
        .toEqual({ filter, complete: false, summary: null, reasons: ["split-overlap"] });
    }
  });

  test("two attempts in one provider and model bucket give the live estimated cost under a provider filter", async () => {
    const row = {
      requestId: "same-bucket", timestamp: AT, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 200,
      usageStatus: "unmetered", client: "codex_cli",
      attempts: [
        attempt(1, { provider: "openai", model: "gpt-5.5", usage: { inputTokens: 30_000, outputTokens: 3_000 } }),
        attempt(2, { provider: "openai", model: "gpt-5.5", status: 499, usageStatus: "unreported" }),
      ],
    };
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl([row]));
    await writeArchiveTotals(writeSegment(join(home, "usage-archive"), "905", jsonl([row]), "2026-11-20T10-05-00.000Z"));
    const hour = Math.floor(AT / HOUR) * HOUR;
    const live = await get<LiveBody>(`/api/usage?range=all&since=${hour}&until=${hour + HOUR - 1}&provider=openai`);
    await retireLiveLedger();
    const archive = await get<ArchiveBody & { complete: boolean }>(`/api/usage/archive?since=${hour}&until=${hour + HOUR}&provider=openai`);
    expect(archive.complete).toBe(true);
    expect(pricing(archive.summary as unknown as Pricing)).toEqual(pricing(live.summary as unknown as Pricing));
    expect(archive.summary).toMatchObject({ estimatedCostUsd: 0 });
  });

  test("a row retried on a second account of the same provider counts once for that provider", async () => {
    const retried = {
      requestId: "account-retry", timestamp: AT, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 200, usageStatus: "reported",
      usage: { inputTokens: 80, outputTokens: 8 },
      attempts: [
        attempt(1, { provider: "openai", model: "gpt-5.5", status: 429, usageStatus: "unreported", accountLogLabel: "p0a1b2c" }),
        attempt(2, { provider: "openai", model: "gpt-5.5", usage: { inputTokens: 80, outputTokens: 8 }, accountLogLabel: "p0d1e2f" }),
      ],
    };
    mkdirSync(dirname(usageLogPath()), { recursive: true });
    writeFileSync(usageLogPath(), jsonl([retried]));
    await writeArchiveTotals(writeSegment(join(home, "usage-archive"), "902", jsonl([retried]), "2026-11-20T10-05-00.000Z"));
    const hour = Math.floor(AT / HOUR) * HOUR;
    const live = await get<LiveBody>(`/api/usage?range=all&since=${hour}&until=${hour + HOUR - 1}`);
    await retireLiveLedger();
    const archive = await get<ArchiveBody>(`/api/usage/archive?since=${hour}&until=${hour + HOUR}&provider=openai`);
    expect(archive.summary.requests).toBe(1);
    expect(byKey(archive.byProvider.rows, row => row.key)).toEqual(byKey(live.providers, row => row.provider));
  });
});
