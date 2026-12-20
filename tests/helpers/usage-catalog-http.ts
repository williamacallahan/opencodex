import { expect } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { acquireSpendLedgerOwner, spendLedgerOwnerSnapshot } from "../../src/lib/spend-ledger-owner";
import { baseProviderLabel } from "../../src/providers/label";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { archiveSegmentFileName, resolveStoreSegmentPath } from "../../src/usage/archive-binding";
import { isCompressedArchivePath } from "../../src/usage/archive-gzip";
import { activateFencedLedgerAppends, appendFencedLedgerRow, heldLedgerAppendsDrained } from "../../src/usage/ledger-append";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { runCatalogTotals, runLedgerTrim, settleLedgerTrim } from "../../src/usage/ledger-retention";
import {
  accountLabelForAttribution, addEstimatedCost, cacheTokensFromUsage, computeEntryCost, usageAttributions,
} from "../../src/usage/summary";
import { usageDisplayTotalTokens } from "../../src/usage/totals";
import { ManagementRequest } from "./management-auth";
import { MAX_BYTES, testWorker, type TrimHome } from "./trim-home";

const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };
export const HOUR = 3_600_000;
export const FIRST_AT = Date.UTC(2026, 10, 1, 8, 30);
export const WINDOW = { since: Date.UTC(2026, 10, 1), until: Date.UTC(2026, 10, 9) };
export const segmentName = archiveSegmentFileName;
export const trimmedSegmentName = (segmentId: string): string => archiveSegmentFileName(segmentId, { compressed: true });

export const attempt = (ordinal: number, fields: Record<string, unknown>): Record<string, unknown> =>
  ({ ordinal, adapter: "openai-responses", status: 200, durationMs: 100, sendCount: 1, recoveryKinds: [], usageStatus: "reported", ...fields });

/** About 1.2 KiB. Every fifth row is a failover whose first attempt another provider failed, so a provider filter splits it. */
export function catalogRow(index: number): Record<string, unknown> {
  const served = { provider: "openai", model: "gpt-5.5", usage: { inputTokens: 100 + index, outputTokens: 10, cacheReadInputTokens: index % 3 }, accountLogLabel: "p0a1b2c" };
  const base = { requestId: `req-${index}-${"p".repeat(850)}`, timestamp: FIRST_AT + index * 7 * 60_000, status: 200, durationMs: 100, usageStatus: "reported", client: "codex_cli" };
  if (index % 5 === 0) {
    const failed = attempt(1, { provider: "deepseek", model: "deepseek-chat", status: 429, usageStatus: "unreported" });
    return { ...base, provider: "combo", model: "team-combo", requestedModel: "team-combo", usage: served.usage, attempts: [failed, attempt(2, served)] };
  }
  if (index % 2) return { ...base, provider: "openai", model: "gpt-5.5", usage: served.usage, accountLogLabel: "p0a1b2c" };
  return { ...base, provider: "anthropic", model: "claude-3-haiku-20240307", usage: { inputTokens: 100 + index, outputTokens: 10 } };
}
export const catalogRows = (from: number, count: number): string =>
  Array.from({ length: count }, (_, offset) => `${JSON.stringify(catalogRow(from + offset))}\n`).join("");

/** A bound home whose ledger exceeds the ceiling, with the fenced appender active as the enabling unit leaves it. */
export function stageCatalogLedger(fixture: TrimHome, count = 1300): void {
  writeFileSync(fixture.ledger, catalogRows(0, count));
  fixture.bound();
  activateFencedLedgerAppends();
}

/** One real trim through the real worker; returns the published segment's id. */
export async function trimOnce(fixture: TrimHome): Promise<string> {
  const outcome = await runLedgerTrim({ home: fixture.home, maxBytes: MAX_BYTES }, { spawn: testWorker });
  if (outcome.kind !== "published") throw new Error(JSON.stringify(outcome));
  await heldLedgerAppendsDrained();
  await settleLedgerTrim();
  return outcome.publication.segment.segmentId;
}

export async function appendRows(from: number, count: number): Promise<void> {
  for (let index = from; index < from + count; index++) appendFencedLedgerRow(`${JSON.stringify(catalogRow(index))}\n`, () => undefined);
  await heldLedgerAppendsDrained();
}

/** Fill the successor past the trim ceiling with complete rows and verify they reached disk. */
export async function refillCatalogLedger(fixture: TrimHome, from: number): Promise<number> {
  let bytes = statSync(fixture.ledger).size;
  expect(bytes).toBeLessThanOrEqual(MAX_BYTES);
  let appended = 0;
  for (; bytes <= MAX_BYTES; appended++) {
    const line = `${JSON.stringify(catalogRow(from + appended))}\n`;
    appendFencedLedgerRow(line, () => undefined);
    bytes += Buffer.byteLength(line);
  }
  await heldLedgerAppendsDrained();
  expect(statSync(fixture.ledger).size).toBe(bytes);
  return appended;
}

export const prefixOf = (fixture: TrimHome, segmentId: string): string => {
  const path = resolveStoreSegmentPath(fixture.storeDir, segmentId);
  const raw = readFileSync(path);
  return isCompressedArchivePath(path) ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
};

/** Take the home's lease back if the test gave it up, then build and attach one segment's totals on the real worker. */
export async function attachTotals(fixture: TrimHome, segmentId: string): Promise<void> {
  if (spendLedgerOwnerSnapshot().ownership !== "held") fixture.lease = acquireSpendLedgerOwner(fixture.home);
  const outcome = await runCatalogTotals({ home: fixture.home, segmentId }, { spawn: testWorker });
  if (outcome.kind !== "attached") throw new Error(JSON.stringify(outcome));
}

export interface Figures {
  requests: number; attemptCount: number; inputTokens: number; outputTokens: number; cacheReadInputTokens: number; totalTokens: number;
  estimatedCostUsd: number; pricedRequests: number; unpricedRequests: number; unmeteredRequests: number;
}
export interface TotalsBody {
  complete: boolean; summary: Figures | null; byHour: Array<{ key: string } & Figures> | null;
  byAccount: { rows: Array<{ key: string; attemptCount: number }> } | null;
  coverage: { pending: boolean; pendingSegments: string[]; failed: Array<{ segment: string; reason: string }>; ambiguousSegments: string[]; capped: boolean };
  error?: { code: string };
}
export interface RowsBody {
  entries: Array<{ requestId: string }>; incomplete: boolean;
  coverage: { pending: boolean; pendingSegments: string[]; failed: Array<{ segment: string; reason: string }>; ambiguousSegments: string[] };
}

export async function getJson<T>(path: string, signal?: AbortSignal): Promise<{ status: number; retryAfter: string | null; text: string; body: T }> {
  const req = new ManagementRequest(`http://localhost${path}`, { method: "GET", ...(signal ? { signal } : {}) });
  const response = await handleManagementAPI(req, new URL(req.url), config, {});
  if (!response) throw new Error(`no management route for ${path}`);
  const text = await response.text();
  return { status: response.status, retryAfter: response.headers.get("Retry-After"), text, body: JSON.parse(text) as T };
}

export const archiveGet = (query = "", window = WINDOW, signal?: AbortSignal) =>
  getJson<TotalsBody>(`/api/usage/archive?since=${new Date(window.since).toISOString()}&until=${new Date(window.until).toISOString()}${query}`, signal);
export const rowsGet = (since: number, until: number) =>
  getJson<RowsBody>(`/api/usage/archive/rows?since=${new Date(since).toISOString()}&until=${new Date(until).toISOString()}`);

type Filter = { provider?: string; model?: string; account?: string };
const noFigures = (): Figures => ({
  requests: 0, attemptCount: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, pricedRequests: 0, unpricedRequests: 0, unmeteredRequests: 0,
});

/**
 * The window's figures from the archived bytes alone, by the live summary's own rules: its attributions, its
 * cache split and its cost. A filtered total sums the matching attempts' tokens. A provider or model selection
 * of only some of a request's attributions has no stored price (a request's pricing class is kept once), so the
 * answer withholds every pricing figure (`pricing: "withheld"`); any other answer is priced exactly. Nothing
 * here calls the totals builder or the fold under test.
 */
export function oracle(prefixes: readonly string[], since: number, until: number, filter: Filter = {}): { summary: Figures; byHour: Array<[string, Figures]>; pricing: "exact" | "withheld" } {
  const summary = noFigures();
  const hours = new Map<string, Figures>();
  const filtered = Object.keys(filter).length > 0;
  let pricing: "exact" | "withheld" = "exact";
  for (const line of prefixes.flatMap(prefix => prefix.split("\n")).filter(text => text !== "")) {
    const entry = JSON.parse(line) as PersistedUsageEntry;
    const hour = Math.floor(entry.timestamp / HOUR) * HOUR;
    if (hour < since || hour >= until) continue;
    const all = usageAttributions(entry);
    const parts = all.filter(part =>
      (filter.provider === undefined || baseProviderLabel(part.provider).toLowerCase() === filter.provider.toLowerCase())
      && (filter.model === undefined || (typeof part.model === "string" ? part.model : "").toLowerCase() === filter.model.toLowerCase())
      && (filter.account === undefined || (accountLabelForAttribution(part.provider, part.accountLogLabel) ?? "") === filter.account));
    if (parts.length === 0) continue;
    const bucketsOf = (list: typeof all): number => new Set(list.map(part => `${baseProviderLabel(part.provider)}|${String(part.model)}|${part.accountLogLabel ?? ""}`)).size;
    if ((filter.provider !== undefined || filter.model !== undefined) && bucketsOf(parts) < bucketsOf(all)) pricing = "withheld";
    const key = new Date(hour).toISOString();
    if (!hours.has(key)) hours.set(key, noFigures());
    for (const figures of [summary, hours.get(key)!]) {
      figures.requests += 1;
      figures.attemptCount += parts.length;
      for (const usage of filtered ? parts.map(part => part.usage) : [entry.usage]) {
        figures.inputTokens += usage?.inputTokens ?? 0;
        figures.outputTokens += usage?.outputTokens ?? 0;
        figures.cacheReadInputTokens += cacheTokensFromUsage(usage).read ?? 0;
        figures.totalTokens += usageDisplayTotalTokens(usage, filtered ? undefined : entry.totalTokens) ?? 0;
      }
      addEstimatedCost(figures, entry, computeEntryCost(entry));
    }
  }
  return { summary, byHour: [...hours].sort(([left], [right]) => left.localeCompare(right)), pricing };
}

/** Every hour with rows, in order, with the same counts, tokens and pricing as the oracle's. */
export function expectByHour(actual: Array<{ key: string } & Figures> | null, expected: { byHour: Array<[string, Figures]>; pricing: "exact" | "withheld" }): void {
  if (!actual) throw new Error("expected hours, got null");
  expect(actual.map(hour => hour.key)).toEqual(expected.byHour.map(([key]) => key));
  actual.forEach((hour, at) => expectFigures(hour, expected.byHour[at]![1], expected.pricing));
}

const PRICING_FIELDS = ["estimatedCostUsd", "pricedRequests", "unpricedRequests", "unmeteredRequests"] as const;

/** Counts and tokens match exactly. Pricing matches (cost to nine places) when exact, and is null in every field when withheld. */
export function expectFigures(actual: Figures | null, expected: Figures, pricing: "exact" | "withheld" = "exact"): void {
  if (!actual) throw new Error("expected figures, got null");
  const { estimatedCostUsd, pricedRequests, unpricedRequests, unmeteredRequests, ...counts } = expected;
  expect(actual).toMatchObject(counts);
  if (pricing === "withheld") {
    for (const field of PRICING_FIELDS) expect(actual[field as keyof Figures]).toBeNull();
    return;
  }
  expect(actual).toMatchObject({ pricedRequests, unpricedRequests, unmeteredRequests });
  expect(actual.estimatedCostUsd).toBeCloseTo(estimatedCostUsd, 9);
}
