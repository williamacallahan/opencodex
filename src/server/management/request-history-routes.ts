/**
 * Cursor-paginated request-history API (RI-02).
 *
 * - `GET /api/request-history` - keyset-paginated rows with filters
 * - `GET /api/request-history/:requestId` - one canonical row
 * - `GET /api/request-history/:requestId/route-decision` - why-this-route
 *   explanation (RI-09): durable trace + attempts + outcome
 *
 * The index is a derived projection of `usage.jsonl`; every response carries
 * an `index` status block so callers can see schema version, indexed rows and
 * any repair the indexer performed.
 */

import {
  queryRequestHistory,
  requestHistoryRowById,
  REQUEST_HISTORY_MAX_PAGE_SIZE,
} from "../../routing/history/indexer";
import { InvalidCursorError } from "../../routing/history/cursor";
import { parseAttributionFilter } from "../request-attribution";
import { requestLogEntryFromPersistedUsage } from "../request-log";
import { upstreamDiagnosticLogProjection } from "../request-log-terminal-status";
import { parseIsoDatetime } from "../../usage/time-range";
import { requestLogDto } from "./shared";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import type { PersistedUsageEntry } from "../../usage/log";

function parseQueryInt(raw: string | null): number | undefined | "invalid" {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "invalid";
  const value = Number(trimmed);
  return Number.isInteger(value) ? value : "invalid";
}

const TIME_BOUND_MESSAGE = (name: "from" | "to") =>
  `${name} must be epoch milliseconds (integer) or an ISO-8601 datetime with Z or a UTC offset`;

/** `from` and `to` take epoch milliseconds or a full ISO-8601 datetime with `Z` or an offset. */
function parseTimeBound(raw: string | null): number | undefined | "invalid" {
  const integer = parseQueryInt(raw);
  if (integer !== "invalid" || raw === null) return integer;
  return parseIsoDatetime(raw.trim()) ?? "invalid";
}

function finalAttemptTarget(entry: PersistedUsageEntry): { provider: string; model: string } {
  const attempts = entry.attempts;
  if (Array.isArray(attempts) && attempts.length > 0) {
    const last = attempts[attempts.length - 1];
    if (last && typeof last.provider === "string" && typeof last.model === "string") {
      return { provider: last.provider, model: last.model };
    }
  }
  return { provider: entry.provider, model: entry.model };
}

export async function handleRequestHistoryRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { url, req, config } = ctx;
  if (!url.pathname.startsWith("/api/request-history")) return null;

  if (url.pathname === "/api/request-history" && req.method === "GET") {
    const statusRaw = parseQueryInt(url.searchParams.get("status"));
    if (statusRaw === "invalid") {
      return jsonResponse({ error: { code: "invalid_status", message: "status must be an integer from 100 to 599" } }, 400, req, config);
    }
    const status = statusRaw;
    if (status !== undefined && (status < 100 || status > 599)) {
      return jsonResponse({ error: { code: "invalid_status", message: "status must be an integer from 100 to 599" } }, 400, req, config);
    }
    const fromRaw = parseTimeBound(url.searchParams.get("from"));
    if (fromRaw === "invalid") {
      return jsonResponse({ error: { code: "invalid_from", message: TIME_BOUND_MESSAGE("from") } }, 400, req, config);
    }
    const toRaw = parseTimeBound(url.searchParams.get("to"));
    if (toRaw === "invalid") {
      return jsonResponse({ error: { code: "invalid_to", message: TIME_BOUND_MESSAGE("to") } }, 400, req, config);
    }
    const from = fromRaw;
    const to = toRaw;
    if (from !== undefined && to !== undefined && from > to) {
      return jsonResponse({ error: { code: "invalid_range", message: "from must not be after to" } }, 400, req, config);
    }
    const limitRaw = url.searchParams.get("limit");
    const limitParsed = limitRaw === null ? undefined : parseQueryInt(limitRaw);
    if (limitParsed === "invalid") {
      return jsonResponse(
        { error: { code: "invalid_limit", message: `limit must be an integer from 1 to ${REQUEST_HISTORY_MAX_PAGE_SIZE}` } },
        400,
        req,
        config,
      );
    }
    const limit = limitParsed;
    if (limit !== undefined && (limit < 1 || limit > REQUEST_HISTORY_MAX_PAGE_SIZE)) {
      return jsonResponse(
        { error: { code: "invalid_limit", message: `limit must be an integer from 1 to ${REQUEST_HISTORY_MAX_PAGE_SIZE}` } },
        400,
        req,
        config,
      );
    }
    const cursor = url.searchParams.get("cursor");
    try {
      const page = await queryRequestHistory({
        provider: url.searchParams.get("provider")?.trim() || undefined,
        model: url.searchParams.get("model")?.trim() || undefined,
        requestedModel: url.searchParams.get("requestedModel")?.trim() || undefined,
        status,
        conversationId: url.searchParams.get("conversationId")?.trim() || undefined,
        surface: url.searchParams.get("surface")?.trim() || undefined,
        inboundProtocol: url.searchParams.get("inboundProtocol")?.trim() || undefined,
        apiKeyId: url.searchParams.get("apiKeyId")?.trim() || undefined,
        profileId: url.searchParams.get("profileId")?.trim() || undefined,
        ...parseAttributionFilter(url.searchParams),
        fallback: url.searchParams.get("fallback") === "true"
          ? true
          : url.searchParams.get("fallback") === "false" ? false : undefined,
        from,
        to,
      }, cursor, limit);
      const projectDiagnostics = upstreamDiagnosticLogProjection();
      return jsonResponse({
        // The decode rate is a Logs-page metric; this endpoint shares the DTO but not its
        // contract, so it opts out rather than silently widening its own response shape (#4038).
        entries: page.rows.map(row => requestLogDto(requestLogEntryFromPersistedUsage(row, { projectDiagnostics }), { includeDecodeRate: false, projectDiagnostics })),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        hasMore: page.hasMore,
        index: {
          ...(page.meta.rebuilding && { rebuilding: true }),
          schemaVersion: page.meta.schemaVersion,
          indexedRows: page.meta.indexedRows,
          sourceSize: page.meta.sourceSize,
          sourceMtimeMs: page.meta.sourceMtimeMs,
          builtAtMs: page.meta.builtAtMs,
          lastError: page.meta.lastError,
        },
      }, 200, req, config);
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        return jsonResponse({ error: { code: "invalid_cursor", message: "invalid cursor" } }, 400, req, config);
      }
      throw err;
    }
  }

  if (url.pathname.startsWith("/api/request-history/") && req.method === "GET") {
    // Why-this-route explanation (RI-09): trace + attempts + outcome.
    if (url.pathname.endsWith("/route-decision")) {
      let requestId: string;
      try {
        requestId = decodeURIComponent(
          url.pathname.slice("/api/request-history/".length, -"/route-decision".length),
        );
      } catch {
        return jsonResponse({ error: { code: "not_found", message: "unknown request" } }, 404, req, config);
      }
      if (!requestId || requestId.includes("/")) {
        return jsonResponse({ error: { code: "not_found", message: "unknown request" } }, 404, req, config);
      }
      const entry = await requestHistoryRowById(requestId);
      if (!entry) {
        return jsonResponse({ error: { code: "not_found", message: "unknown request" } }, 404, req, config);
      }
      const trace = entry.routeDecision ?? null;
      const final = finalAttemptTarget(entry);
      return jsonResponse({
        requestId,
        routeDecision: trace,
        // The account decision belongs in the why-this-route answer: a rebound with its cause is
        // the difference between "the pool moved this conversation" and "this is a new session".
        affinity: entry.affinity
          ? { move: entry.affinity, reason: entry.affinityReason ?? null,
            ...(entry.affinityUnusableReason ? { unusableReason: entry.affinityUnusableReason } : {}) }
          : null,
        attemptSequence: entry.attempts ?? [],
        outcome: {
          status: entry.status,
          ...(entry.terminalStatus ? { terminalStatus: entry.terminalStatus } : {}),
          ...(entry.closeReason ? { closeReason: entry.closeReason } : {}),
          ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
          ...(entry.usageStatus ? { usageStatus: entry.usageStatus } : {}),
        },
        summary: {
          requestedModel: entry.requestedModel ?? entry.model,
          routeKind: trace?.routeKind ?? null,
          ...(trace?.profile ? { profileId: trace.profile.id, revision: trace.profile.revision } : {}),
          selected: trace?.selected
            ? { provider: trace.selected.provider, model: trace.selected.model }
            : null,
          finalProvider: final.provider,
          finalModel: final.model,
        },
      }, 200, req, config);
    }

    let requestId: string;
    try {
      requestId = decodeURIComponent(url.pathname.slice("/api/request-history/".length));
    } catch {
      return jsonResponse({ error: { code: "not_found", message: "unknown request" } }, 404, req, config);
    }
    if (!requestId || requestId.includes("/")) {
      return jsonResponse({ error: { code: "not_found", message: "unknown request" } }, 404, req, config);
    }
    const entry = await requestHistoryRowById(requestId);
    if (!entry) {
      return jsonResponse({ error: { code: "not_found", message: "unknown request" } }, 404, req, config);
    }
    return jsonResponse(requestLogDto(requestLogEntryFromPersistedUsage(entry), { includeDecodeRate: false }), 200, req, config);
  }

  return null;
}
