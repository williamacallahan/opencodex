import { randomUUID } from "node:crypto";
import { UsageColdReadPendingError } from "../../usage/cold-rebuild-slot";
import { observedUsageRevision, observeUsageRevision, usageIdentityEpoch } from "../../usage/revision-observation";
import { cutPredecessorKey, revisionBirthNs } from "../../usage/adjacent-cut-read";
import { currentLedgerPublication, ledgerCutoverInFlight } from "../../usage/ledger-publication";
import { USAGE_ARCHIVE_RETENTION_DAYS } from "../../usage/retention-contract";
import { readFileSync } from "node:fs";
import type { CatalogModel } from "../../codex/catalog";
import { catalogModelSlug, invalidateCodexModelsCache, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  getConfigDir,
  hasOwnProvider,
  isValidProviderName,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../../config";
import {
  clearLoginState,
  getLoginStatus,
  isPublicOAuthProvider,
  listOAuthProviders,
  startLoginFlow,
  submitManualLoginCode,
  upsertOAuthProvider,
} from "../../oauth";
import { removeCredential } from "../../oauth/store";
import { getFailureProjection } from "../../usage/failure-projection-cache";
import { MAX_USAGE_CONFIGURED_KEYS, parseUsageSource, snapshotConfiguredKeyIds } from "../../usage/source-filter";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";
import { deriveProviderPresets } from "../../providers/derive";
import { providerCodexAccountMode } from "../../providers/registry";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { executeArchivedCleanup, listTrashEntries, pickWireCleanupTestHooks, previewArchivedCleanup, type CleanupMode, type RestoreErrorCode } from "../../storage/cleanup";
import { runArchivedCleanupJob } from "../../storage/cleanup-job";
import { getRestoreTrashTestStreamResponse, runRestoreTrashEntryJob } from "../../storage/restore-job";
import {
  normalizeStorageCleanupPolicy,
  parseStorageCleanupPolicyInput,
  writeStorageCleanupPolicyToConfig,
} from "../../storage/policy";
import {
  getStorageCleanupPolicyJobState,
  getStorageCleanupPolicyTestStreamResponse,
  requestStorageCleanupPolicyRun,
} from "../../storage/policy-job";
import {
  currentUsageLogRevision,
  usageLogIdentityKey,
  usageLogRevisionKey,
} from "../../usage/log";
import { getUsageDebugLogEntries } from "../../usage/debug";
import { parseUsageTimeWindow, type UsageTimeWindow } from "../../usage/time-range";
import { USAGE_RANGES, USAGE_SURFACES, parseRange, parseUsageSurface, rangeWindow, type UsageRange, type UsageSummary, type UsageSurface } from "../../usage/summary";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { getProviderRegistryEntry } from "../../providers/registry";
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
import type { OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";
import { drainAndShutdown } from "../lifecycle";
import { parseAttributionFilter } from "../request-attribution";
import { getRequestLogEntries, queryRequestLogs, type RequestLogEntry } from "../request-log";
import { decodeRequestLogCursor, selectRequestLogPoll } from "../request-log-cursor";
import { upstreamDiagnosticLogProjection } from "../request-log-terminal-status";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../../usage/cost";
import { userCostOverlayVersion } from "../../usage/user-cost-overlays";
import type { PersistedUsageAttempt } from "../../usage/log";
import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { applySystemEnvToggle } from "../system-env";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import {
  discardUsageSummaryCacheEntry,
  getUsageSummaryCacheEntry,
  heldUsageSummary,
  holdUsageSummaryForRetry,
  retireUsageSummaryRevision,
  setUsageSummaryCacheEntry,
} from "./usage-summary-cache";
import {
  getFilteredUsageAggregate,
  getJevStatsAggregate,
  getUsageAggregate,
} from "./usage-aggregate-cache";
import { normalizeJevStatsComboId } from "../../usage/jev-stats";

function nextLocalMidnight(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  return next.getTime();
}

function usageSummaryExpiresAt(
  _range: UsageRange,
  _surface: UsageSurface,
  now: number,
): number {
  return nextLocalMidnight(now);
}

function refreshedUsageSummary<T extends UsageSummary & { historyTruncated: boolean }>(summary: T, range: UsageRange, now: number): T {
  const { since } = rangeWindow(range, now);
  return { ...summary, since, generatedAt: now };
}

/** After a published cut, totals cover the live ledger only; every `/api/usage` answer, cached or fresh, says so. */
function withRetainedHistory<T extends object>(body: T): T | (T & { retainedHistory: { archiveRetentionDays: number } }) {
  const trimmed = currentLedgerPublication(getConfigDir)?.trimmedPrefixBytes ?? 0;
  return trimmed > 0 ? { ...body, retainedHistory: { archiveRetentionDays: USAGE_ARCHIVE_RETENTION_DAYS } } : body;
}

function configuredUsageKeyIds(config: OcxConfig): string[] {
  const keys = config.apiKeys ?? [];
  if (keys.length > MAX_USAGE_CONFIGURED_KEYS) throw new Error("configured key snapshot exceeds limit");
  return snapshotConfiguredKeyIds(keys.map(key => key.id));
}

/** Only used after a previously authorized session expires during an async read. */
function expiredUsageSession(): Response {
  return Response.json({ error: "session_expired" }, { status: 401, headers: { "cache-control": "no-store" } });
}

export async function handleLogsUsageRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, syncClaudeAgentDefsBestEffort } = ctx;

  if (url.pathname === "/api/logs" && req.method === "GET") {
    const rawCursor = url.searchParams.get("cursor");
    const cursor = rawCursor === null ? null : decodeRequestLogCursor(rawCursor);
    if (rawCursor !== null && cursor === null) {
      return jsonResponse({ error: { code: "invalid_cursor", message: "invalid cursor" } }, 400);
    }
    const all = getRequestLogEntries();
    const queried = queryRequestLogs(all, url.searchParams);
    const total = queried.total;
    // Not point-free: requestLogDto takes an options object second, and Array.map would pass the
    // element INDEX into it. An explicit arrow keeps the default (decode rate included) and is
    // what /api/logs wants; /api/request-history opts out at its own call sites.
    const projectDiagnostics = upstreamDiagnosticLogProjection();
    const logs = queried.logs.map(entry => requestLogDto(entry, { projectDiagnostics }));
    const poll = selectRequestLogPoll(logs, url.searchParams, cursor);
    return jsonResponse({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      generatedAt: Date.now(),
      total,
      ...poll,
    });
  }

  if (url.pathname === "/api/debug" && req.method === "GET") {
    return jsonResponse(getDebugSettings());
  }

  if (url.pathname === "/api/debug/logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug/usage-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getUsageDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/claude/inbound-debug" && req.method === "GET") {
    const { getClaudeInboundDebugEntries } = await import("../../claude/inbound-debug");
    const { isClaudeDebugEnabled } = await import("../../lib/debug-settings");
    return jsonResponse({ enabled: isClaudeDebugEnabled(), entries: getClaudeInboundDebugEntries() });
  }

  if (url.pathname === "/api/debug/injection-logs" && req.method === "GET") {
    const { after, limit } = parseDebugLogQuery(url);
    return jsonResponse(getInjectionDebugLogEntries({ after, limit }));
  }

  if (url.pathname === "/api/debug" && req.method === "PUT") {
    let body: { debug?: unknown; usage?: unknown; injection?: unknown; claude?: unknown; reset?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.reset === true) return jsonResponse(clearDebugSettings());
    if (body.reset === "debug" || body.reset === "provider") return jsonResponse(clearDebugSetting("debug"));
    if (body.reset === "usage") return jsonResponse(clearDebugSetting("usage"));
    if (body.reset === "injection") return jsonResponse(clearDebugSetting("injection"));
    if (body.reset === "claude") return jsonResponse(clearDebugSetting("claude"));
    const partial: Partial<Record<DebugFlag, boolean>> = {};
    for (const key of ["debug", "usage", "injection", "claude"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean") return jsonResponse({ error: `${key} must be a boolean` }, 400);
      partial[key] = body[key];
    }
    if (Object.keys(partial).length === 0) {
      return jsonResponse({ error: "provide debug/usage/injection/claude booleans or reset:true" }, 400);
    }
    // Turning capture off should also flush already-captured entries (privacy contract).
    if (partial.claude === false) {
      const { clearClaudeInboundDebug } = await import("../../claude/inbound-debug");
      clearClaudeInboundDebug();
    }
    return jsonResponse(setDebugSettings(partial));
  }

  if (url.pathname === "/api/usage/source-facets" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (config.runtimeRole === "client") return jsonResponse({ error: "source facets unavailable on a child" }, 403);
    const parsed = parseUsageSource(url.searchParams);
    if (parsed.kind !== "filtered" || [...url.searchParams.keys()].some(key => !["client", "device", "apiKeyId"].includes(key))) {
      return Response.json({ error: "invalid usage source filter" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    try {
      const ids = configuredUsageKeyIds(config);
      if (parsed.filter.device.kind === "key" && !ids.includes(parsed.filter.device.id)) {
        return Response.json({ error: "unknown key" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const links = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      const { getUsageSourceFacets } = await import("./usage-source-facets");
      const facets = await getUsageSourceFacets(parsed.filter, ids);
      const revoked = auth(ctx, "dashboard");
      if (revoked) return expiredUsageSession();
      const currentIds = configuredUsageKeyIds(config);
      const currentLinks = JSON.stringify(readStoreFor(ctx).links.map(({ apiKeyId, alias }) => [apiKeyId, alias]).sort());
      if (JSON.stringify(ids) !== JSON.stringify(currentIds) || links !== currentLinks) throw new Error("inventory changed");
      return Response.json(facets, { headers: { "cache-control": "no-store" } });
    } catch (failure) {
      if (auth(ctx, "dashboard")) return expiredUsageSession();
      // Pending: the fold is finishing in the background and fills the 15-second cache.
      const retryAfter = failure instanceof UsageColdReadPendingError ? failure.retryAfterSeconds : 1;
      return Response.json({ error: "usage_facets_unavailable" }, { status: 503, headers: { "cache-control": "no-store", "retry-after": String(retryAfter) } });
    }
  }

  if (url.pathname === "/api/usage/devices" && req.method === "GET") {
    const { auth, readStoreFor } = await import("./link-route-state");
    const denied = auth(ctx, "dashboard");
    if (denied) return denied;
    if (ctx.config.runtimeRole === "client") return jsonResponse({ error: "device inventory unavailable on a child" }, 403);
    try {
      const aliases = new Map<string, string | null>();
      for (const link of readStoreFor(ctx).links) {
        aliases.set(link.apiKeyId, aliases.has(link.apiKeyId) ? null : link.alias);
      }
      const devices = [...aliases].sort(([left], [right]) => left.localeCompare(right))
        .map(([apiKeyId, alias]) => ({ apiKeyId, alias }));
      return Response.json({ devices }, { headers: { "cache-control": "no-store" } });
    } catch {
      return jsonResponse({ error: "link_store_unavailable" }, 503);
    }
  }

  if (url.pathname === "/api/usage" && req.method === "GET") {
    const source = parseUsageSource(url.searchParams);
    if (source.kind === "invalid") return jsonResponse({ error: "invalid usage source filter" }, 400);
    const { parseUsageClientAddressQuery } = await import("../request-attribution");
    const clientAddressQuery = parseUsageClientAddressQuery(url.searchParams);
    if (clientAddressQuery.kind === "invalid") return jsonResponse({ error: "invalid clientAddress filter" }, 400);
    if (clientAddressQuery.kind === "valid" && (url.searchParams.has("jev") || url.searchParams.has("failures"))) {
      return jsonResponse({ error: "invalid clientAddress filter" }, 400);
    }
    const unconfigured = source.kind === "filtered" && source.filter.device.kind === "unconfigured";
    const sessionGuard = unconfigured ? (await import("./link-route-state")).auth : null;
    if (sessionGuard) {
      const denied = sessionGuard(ctx, "dashboard");
      if (denied) return denied;
    }
    let configuredIds: string[] | undefined;
    if (unconfigured) {
      try { configuredIds = configuredUsageKeyIds(config); }
      catch { return Response.json({ error: "usage_inventory_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } }); }
    }
    if (url.searchParams.get("jev") === "1") {
      const range = parseRange(url.searchParams.get("range"));
      const rawComboId = url.searchParams.get("comboId");
      const comboId = rawComboId === null ? undefined : normalizeJevStatsComboId(rawComboId);
      if (rawComboId !== null && (comboId === undefined || comboId !== rawComboId.trim())) {
        return jsonResponse({ error: "invalid comboId" }, 400);
      }
      const now = Date.now();
      const { since } = rangeWindow(range, now);
      try {
        const aggregate = await getJevStatsAggregate({ comboId, since });
        return jsonResponse(withRetainedHistory({
          ...aggregate.accumulator.summarize(range, now),
          ...(aggregate.usageIncomplete
            ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const }
            : {}),
          historyTruncated: false,
          truncatedPrefixBytes: 0,
          entriesTruncated: false,
          entriesDropped: 0,
        }));
      } catch {
        return jsonResponse({ error: "read_failed" }, 500);
      }
    }
    // A sub-resource on the same route rather than a route of its own. It answers a different
    // question -- which failures keep recurring, rather than what was spent -- and it costs a
    // ledger scan, so it is opt-in: a dashboard asking for the usage summary must not pay for
    // a projection it did not ask for.
    if (url.searchParams.get("failures") === "1") {
      const projection = await getFailureProjection();
      return jsonResponse(withRetainedHistory({
        fingerprintVersion: projection.fingerprintVersion,
        historyIncomplete: projection.historyIncomplete,
        unattributedFailures: projection.unattributedFailures,
        invalidTimestampFailures: projection.invalidTimestampFailures,
        // Every field here is a closed roster member, a count or a timestamp. The scanner's
        // checkpoint identity, the configured provider name, the model and the account label
        // stay internal -- a grouping that promises to carry no content has to keep that
        // promise at its boundary too.
        failures: projection.groups,
      }));
    }
    const range = parseRange(url.searchParams.get("range"));
    const surface = parseUsageSurface(url.searchParams.get("surface"));
    let window: UsageTimeWindow | undefined;
    try {
      window = parseUsageTimeWindow(url.searchParams.get("since"), url.searchParams.get("until"));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : "invalid usage time window" }, 400);
    }
    // A filtered summary must never reach the cache or the warm loop below:
    // the key is `range:surface`, so a filtered entry stored under it would be
    // served to the next unfiltered caller, dashboard included.
    const attribution = parseAttributionFilter(url.searchParams);
    const filter = {
      provider: url.searchParams.get("provider"),
      model: url.searchParams.get("model"),
      apiKeyId: url.searchParams.get("apiKeyId"),
      ...(Object.keys(attribution).length ? { attribution } : {}),
      ...(source.kind === "filtered" ? { sourceFilter: source.filter } : {}),
      ...(configuredIds ? { configuredApiKeyIds: configuredIds } : {}),
    };
    const filterRequested = source.kind === "filtered" || window !== undefined || filter.attribution !== undefined || [filter.provider, filter.model, filter.apiKeyId]
      .some(value => typeof value === "string" && value.trim() !== "");
    const now = Date.now();
    try {
      const cacheKey = `${range}:${surface}`;
      const effectiveReadLimit = config.managementUsageMaxReadBytes ?? 64 * 1024 * 1024;
      const observed = currentUsageLogRevision();
      // A cutover installed after this point retires every answer this request waits for: it answers
      // `usage_rebuilding`, and a build that finishes afterwards offers nothing.
      const publication = currentLedgerPublication(getConfigDir);
      const ledgerCrossed = (): boolean => currentLedgerPublication(getConfigDir) !== publication;
      const observedTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      // Filtered responses never read or write this cache. A cached summary stays valid while the
      // ledger only grows past the revision last observed with it; a shrink, a replacement or a
      // same-length rewrite drops it before any ordinary or dated hit.
      const cached = filterRequested ? undefined : getUsageSummaryCacheEntry(cacheKey) ?? heldUsageSummary(cacheKey);
      const rewritten = cached !== undefined && observeUsageRevision(cached.observed, observed) === "rewritten";
      // A rewritten or shrunk revision retires every summary of it, including the copy held for a
      // retry; budget eviction alone never does.
      // One exception: the publication proves this file is one direct cut of the file the summary was
      // computed from. That summary stays, to be served only as a dated answer until the rebuild publishes.
      const cut = publication?.adjacentCut;
      // The summary must also fit inside the file that was cut and predate no destructive change seen on it.
      const carried = rewritten && cut !== undefined && cached.publication !== publication && cached.birthNs === cut.predecessor.birthNs
        && publication?.epoch === (cached.publication?.epoch ?? 0) + 1
        && cached.observed.identityKey === cutPredecessorKey(publication, observed)
        && cached.observed.size <= cut.archivedBytes + cut.successorBytes
        && cached.observed.epoch === usageIdentityEpoch(cached.observed.identityKey);
      // A trim can replace the file before it installs the token that explains the replacement: keep the summary until then.
      if (rewritten && !carried && ledgerCutoverInFlight(getConfigDir)) throw new UsageColdReadPendingError("running");
      const cachedValid = cached !== undefined && (carried || !rewritten)
        && cached.maxReadBytes === effectiveReadLimit
        && cached.overlayVersion === userCostOverlayVersion()
        && cached.timeZone === observedTimeZone
        && now < cached.expiresAt;
      // A summary carried across a cut is never a fresh hit: it serves only as the dated answer below.
      if (cached && cachedValid && !carried && now < cached.freshUntil) {
        return jsonResponse(withRetainedHistory(refreshedUsageSummary(cached.summary, range, now)));
      }
      if (cached && !cachedValid) {
        if (rewritten) retireUsageSummaryRevision(cached.revisionKey);
        else discardUsageSummaryCacheEntry(cacheKey);
      }
      if (filterRequested) {
        const filteredAggregate = await getFilteredUsageAggregate(filter, window, "background");
        if (ledgerCrossed()) throw new UsageColdReadPendingError("running");
        if (sessionGuard) {
          const denied = sessionGuard(ctx, "dashboard");
          if (denied) return expiredUsageSession();
          const currentIds = configuredUsageKeyIds(config);
          if (JSON.stringify(currentIds) !== JSON.stringify(configuredIds)) {
            return Response.json({ error: "usage_inventory_changed" }, { status: 503, headers: { "cache-control": "no-store" } });
          }
        }
        const accumulator = filteredAggregate.accumulator;
        const body = {
          ...accumulator.summarize(range, now, surface),
          ...(filteredAggregate.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const }
            : unconfigured && filteredAggregate.usageInvalidRows ? { usageIncomplete: true as const } : {}),
          historyTruncated: false,
          truncatedPrefixBytes: 0,
          entriesTruncated: false,
          entriesDropped: 0,
          snapshotWindowStart: accumulator.snapshotWindow.start,
          snapshotWindowEnd: accumulator.snapshotWindow.end,
          ...(filteredAggregate.snapshotAt !== undefined ? { snapshotAt: new Date(filteredAggregate.snapshotAt).toISOString() } : {}),
        };
        const answer = withRetainedHistory(body);
        return unconfigured ? Response.json(answer, { headers: { "cache-control": "no-store" } }) : jsonResponse(answer);
      }

      const configuredApiKeyIds = (config.apiKeys ?? []).map(key => key.id);
      // Every range and surface summary of one completed aggregate, cached together. A background
      // rebuild publishes them on completion, so the retry its 503 asks for finds a bounded answer even
      // if the full accumulator was evicted meanwhile.
      const cacheBaseSummaries = (aggregate: Awaited<ReturnType<typeof getUsageAggregate>>, at: number, holdForRetry = false) => {
        const baseAccumulator = aggregate.accumulator;
        const baseReadMetadata = {
          ...(aggregate.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const } : {}),
          historyTruncated: false,
          truncatedPrefixBytes: 0,
          entriesTruncated: false,
          entriesDropped: 0,
          snapshotWindowStart: baseAccumulator.snapshotWindow.start,
          snapshotWindowEnd: baseAccumulator.snapshotWindow.end,
        } as const;
        const requestedSummary = { ...baseAccumulator.summarize(range, at, surface), ...baseReadMetadata };
        // An input changed after the scan: the aggregate is internally consistent, so serve it uncached.
        if (userCostOverlayVersion() !== aggregate.overlayVersion
          || Intl.DateTimeFormat().resolvedOptions().timeZone !== aggregate.timeZone) return requestedSummary;
        const revisionReadAt = Date.now();
        const birthNs = revisionBirthNs(aggregate.revision);
        // A trim replaced the file under this aggregate: answer with it, but keep the entries the cut's token can explain.
        if (birthNs === undefined && ledgerCutoverInFlight(getConfigDir)) return requestedSummary;
        // Derived from the canonical constants rather than re-listed: a subset literal type-checks
        // perfectly happily, so a range added to the union would never be warmed or invalidated.
        for (const nextRange of USAGE_RANGES as readonly UsageRange[]) {
          for (const nextSurface of USAGE_SURFACES as readonly UsageSurface[]) {
            const entry = {
              birthNs, publication,
              revisionKey: `${usageLogRevisionKey(aggregate.revision)}\0${effectiveReadLimit}`,
              identityKey: `${usageLogIdentityKey(aggregate.revision)}\0${effectiveReadLimit}`,
              maxReadBytes: effectiveReadLimit,
              overlayVersion: aggregate.overlayVersion,
              timeZone: aggregate.timeZone,
              expiresAt: usageSummaryExpiresAt(nextRange, nextSurface, at),
              freshUntil: at + 60_000,
              observed: observedUsageRevision(aggregate.revision, aggregate.epoch),
              revisionReadAt,
              summary: nextRange === range && nextSurface === surface
                ? requestedSummary
                : { ...baseAccumulator.summarize(nextRange, at, nextSurface), ...baseReadMetadata },
            };
            if (holdForRetry && nextRange === range && nextSurface === surface) holdUsageSummaryForRetry(cacheKey, entry);
            setUsageSummaryCacheEntry(`${nextRange}:${nextSurface}`, entry);
          }
        }
        return requestedSummary;
      };
      let aggregate: Awaited<ReturnType<typeof getUsageAggregate>>;
      try {
        aggregate = await getUsageAggregate({
          now,
          configuredApiKeyIds,
          managementUsageMaxReadBytes: effectiveReadLimit,
          cold: "background",
          onBuilt: built => { if (!ledgerCrossed()) cacheBaseSummaries(built, Date.now(), true); },
        });
      } catch (failure) {
        // While the rebuild runs, a summary still valid for this file is the dated answer.
        if (failure instanceof UsageColdReadPendingError && cached && cachedValid && !ledgerCrossed()) {
          return jsonResponse(withRetainedHistory({ ...refreshedUsageSummary(cached.summary, range, now), snapshotAt: new Date(cached.revisionReadAt).toISOString() }));
        }
        throw failure;
      }
      if (ledgerCrossed()) throw new UsageColdReadPendingError("running");
      return jsonResponse(withRetainedHistory(cacheBaseSummaries(aggregate, now)));
    } catch (failure) {
      if (sessionGuard && sessionGuard(ctx, "dashboard")) return expiredUsageSession();
      if (failure instanceof UsageColdReadPendingError) {
        // Not an empty report and not a failure: the whole-ledger rebuild runs in the background.
        return Response.json({ error: "usage_rebuilding" }, {
          status: 503,
          headers: { "cache-control": "no-store", "retry-after": String(failure.retryAfterSeconds) },
        });
      }
      // A missing ledger is handled as an empty installation by the reader. Reaching this catch
      // therefore means the report is unavailable, not that usage was measured as zero. Keep the
      // transport status aligned with the JEV projection above so every dashboard consumer can
      // retain its last valid snapshot instead of caching fabricated zero totals.
      return jsonResponse({ error: "read_failed" }, 500);
    }
  }

  if (url.pathname === "/api/storage/cleanup/preview" && req.method === "POST") {
    let body: { percent?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const percent = typeof body?.percent === "number" ? body.percent : Number.NaN;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return jsonResponse({ error: "invalid_percent" }, 400);
    }
    const preview = previewArchivedCleanup(percent);
    // Omit absolute host paths (codexHome / absPath) from the wire response.
    return jsonResponse({
      percent: preview.percent,
      count: preview.count,
      bytes: preview.bytes,
      digest: preview.digest,
      // Dashboard only lists a handful; count/bytes/digest already bind the full set.
      candidates: preview.candidates.slice(0, 50).map(({ relPath, bytes, mtimeMs, physicalRelPaths }) => ({
        relPath,
        bytes,
        mtimeMs,
        physicalRelPaths,
      })),
    });
  }

  if (url.pathname === "/api/storage/cleanup" && req.method === "POST") {
    let body: { percent?: unknown; mode?: unknown; digest?: unknown; _test?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const percent = typeof body?.percent === "number" ? body.percent : Number.NaN;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      return jsonResponse({ error: "invalid_percent" }, 400);
    }
    const mode = body?.mode;
    if (mode !== "quarantine" && mode !== "permanent") {
      return jsonResponse({ error: "invalid_mode" }, 400);
    }
    const digest = typeof body?.digest === "string" ? body.digest : "";
    const testHooks =
      process.env.OPENCODEX_CLEANUP_TEST_HOOKS === "1" &&
      body &&
      typeof body === "object" &&
      "_test" in body
        ? pickWireCleanupTestHooks(body._test)
        : undefined;
    try {
      const result = await runArchivedCleanupJob({
        percent,
        mode: mode as CleanupMode,
        digest,
        ...(testHooks ? { _test: testHooks } : {}),
      });
      if (!result.ok) {
        const status =
          result.error === "codex_busy"
            || result.error === "stale_preview"
            || result.error === "referenced_history"
            || result.error === "pinned_thread"
            || result.error === "storage_mutation_busy"
            || result.error === "restore_pending_overlap"
            ? 409
            : result.error === "invalid_mode" || result.error === "invalid_digest"
              ? 400
              : 500;
        const messages: Record<string, string> = {
          codex_busy: "Codex is using state.sqlite — try again after quitting Codex.",
          storage_mutation_busy: "Another storage cleanup or restore is in progress — try again shortly.",
          stale_preview: "Archived files changed since preview — run Preview again.",
          restore_pending_overlap: "Selected archives overlap an incomplete trash restore — finish or retry restore first.",
          referenced_history: "Selected archives are still referenced by forked or paginated history.",
          pinned_thread: "Selected archives include a pinned thread — unpin it in Codex before cleanup.",
          invalid_digest: "Preview digest is missing or invalid.",
          invalid_mode: "mode must be quarantine or permanent.",
          fs_failed: "Filesystem cleanup failed. Some changes may already be applied — check CODEX_HOME/.trash and any recovery path in the response.",
          db_reconcile_failed: "Could not update Codex state database.",
          cleanup_failed: "Cleanup failed.",
        };
        return jsonResponse({
          ok: false,
          error: result.error ?? "cleanup_failed",
          message: messages[result.error ?? ""] ?? messages.cleanup_failed,
          ...(result.trashDir ? { trashDir: result.trashDir } : {}),
        }, status);
      }
      return jsonResponse({
        ok: true,
        mode: result.mode,
        percent: result.percent,
        count: result.count,
        bytes: result.bytes,
        ...(result.trashDir ? { trashDir: result.trashDir } : {}),
        removedPaths: result.removedPaths,
        ...(result.skippedReferencedPaths?.length ? { skippedReferencedPaths: result.skippedReferencedPaths } : {}),
      });
    } catch {
      return jsonResponse({
        ok: false,
        error: "cleanup_failed",
        message: "Cleanup failed.",
      }, 500);
    }
  }

  if (url.pathname === "/api/storage/trash" && req.method === "GET") {
    try {
      const entries = listTrashEntries();
      return jsonResponse({
        entries: entries.map(({ id, epoch, fileCount, bytes, quarantinedAt, mode }) => ({
          id,
          epoch,
          fileCount,
          bytes,
          ...(quarantinedAt !== undefined ? { quarantinedAt } : {}),
          ...(mode ? { mode } : {}),
        })),
      });
    } catch {
      return jsonResponse({ error: "trash_list_failed", entries: [] }, 500);
    }
  }

  if (url.pathname === "/api/storage/trash/restore/test-stream" && req.method === "GET") {
    if (process.env.OPENCODEX_CLEANUP_TEST_HOOKS === "1") {
      const stream = getRestoreTrashTestStreamResponse();
      if (stream) return stream;
    }
    // Always answer this test-only path — never fall through to the GUI SPA (200 HTML).
    return jsonResponse({ error: "not_available" }, 404);
  }

  if (url.pathname === "/api/storage/trash/restore" && req.method === "POST") {
    let body: { id?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const id = typeof body?.id === "string" ? body.id : "";
    if (!id.trim()) {
      return jsonResponse({ error: "invalid_trash", message: "Trash entry id is required." }, 400);
    }
    try {
      const result = await runRestoreTrashEntryJob(id);
      if (!result.ok) {
        const status =
          result.error === "codex_busy"
            || result.error === "dest_exists"
            || result.error === "storage_mutation_busy"
            ? 409
            : result.error === "missing_trash"
              ? 404
              : result.error === "invalid_trash"
                ? 400
                : 500;
        const messages: Record<RestoreErrorCode, string> = {
          invalid_trash: "Trash entry id is missing or invalid.",
          missing_trash: "Trash entry was not found.",
          codex_busy: "Codex is using state.sqlite — try again after quitting Codex.",
          storage_mutation_busy: "Another storage cleanup or restore is in progress — try again shortly.",
          dest_exists: "Restore destination already exists — remove or rename the archived file and retry.",
          fs_failed: "Filesystem restore failed. Some files may already be restored — check archived_sessions and .trash.",
          db_reconcile_failed: "Could not restore Codex state database rows.",
          restore_failed: "Restore failed.",
          restore_worker_timeout: "Restore took too long (over 10 minutes) and was stopped.",
          restore_worker_aborted: "Restore was cancelled during shutdown.",
          restore_worker_failed: "Restore worker crashed or failed unexpectedly.",
        };
        const errorCode = result.error ?? "restore_failed";
        const baseMessage = messages[errorCode] ?? messages.restore_failed;
        const message =
          result.message && errorCode === "restore_worker_failed"
            ? `${baseMessage} (${result.message})`
            : baseMessage;
        return jsonResponse({
          ok: false,
          error: errorCode,
          message,
          count: result.count,
          bytes: result.bytes,
          restoredPaths: result.restoredPaths,
          ...(result.trashDir ? { trashDir: result.trashDir } : {}),
        }, status);
      }
      return jsonResponse({
        ok: true,
        trashDir: result.trashDir,
        count: result.count,
        bytes: result.bytes,
        restoredPaths: result.restoredPaths,
      });
    } catch {
      return jsonResponse({
        ok: false,
        error: "restore_failed",
        message: "Restore failed.",
      }, 500);
    }
  }

  if (url.pathname === "/api/storage/cleanup-policy/test-stream" && req.method === "GET") {
    const stream = getStorageCleanupPolicyTestStreamResponse();
    if (stream) return stream;
    // Production: hook is off. Return an explicit JSON 404 — do not fall through to the GUI.
    return jsonResponse({ error: "not_found" }, 404);
  }

  if (url.pathname === "/api/storage/cleanup-policy" && req.method === "GET") {
    const policy = normalizeStorageCleanupPolicy(config.storageCleanupPolicy);
    return jsonResponse({
      ...policy,
      job: getStorageCleanupPolicyJobState(),
    });
  }

  if (url.pathname === "/api/storage/cleanup-policy" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    const previous = normalizeStorageCleanupPolicy(config.storageCleanupPolicy);
    const parsed = parseStorageCleanupPolicyInput(raw, previous);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    // Never enable implicitly: if client omitted enabled, keep previous (default false).
    const body = raw as Record<string, unknown>;
    if (body.enabled === undefined) parsed.policy.enabled = previous.enabled;
    const saved = writeStorageCleanupPolicyToConfig(parsed.policy);
    config.storageCleanupPolicy = saved;
    return jsonResponse({ ok: true, policy: saved, job: getStorageCleanupPolicyJobState() });
  }

  if (url.pathname === "/api/storage/cleanup-policy/run" && req.method === "POST") {
    try {
      const accepted = requestStorageCleanupPolicyRun({ reason: "manual", force: true });
      if (!accepted.accepted) {
        return jsonResponse({
          ok: false,
          started: false,
          error: "already_running",
          message: "A cleanup policy run is already in progress.",
          job: accepted.state,
          policy: normalizeStorageCleanupPolicy(config.storageCleanupPolicy),
        }, 409);
      }
      // Return promptly — clients poll GET for skip/defer/success/error outcomes.
      return jsonResponse({
        ok: true,
        started: true,
        job: accepted.state,
        policy: normalizeStorageCleanupPolicy(config.storageCleanupPolicy),
      });
    } catch {
      return jsonResponse({ ok: false, error: "cleanup_failed" }, 500);
    }
  }

  return null;
}
