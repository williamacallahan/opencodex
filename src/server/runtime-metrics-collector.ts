import { isCodexAccountPaused } from "../codex/account-pause";
import { isAccountNeedsReauth } from "../codex/account-runtime-state";
import { listCodexAccountIds } from "../codex/account-store";
import { isCodexAccountInCooldown } from "../codex/routing/health-store";
import { appOwnedBytesSnapshot } from "../lib/app-owned-memory";
import { MUSE_PROVIDER_ID, VIBE_PROVIDER_ID } from "../lib/native-harness";
import {
  POOL_METRIC_NAMES,
  snapshotRuntimeTelemetryCounters,
  type PoolAccountState,
  type PoolMetricName,
} from "../lib/runtime-telemetry-store";
import { getAnthropicAccountHealthSnapshot } from "../oauth/anthropic-routing";
import { eligibleFailoverAccounts } from "../oauth/generic-account-failover";
import { accountNeedsReauthForStatus, listAccounts } from "../oauth/store";
import { ANTIGRAVITY_OAUTH_STORE_KEY } from "../providers/antigravity-quota-identity";
import { isKeyInCooldown } from "../providers/api-key-cooldowns";
import { apiKeyPoolEntryId } from "../providers/api-keys";
import { responseStateMetrics } from "../responses/state";
import { spillCounters } from "../responses/state/spill-failure";
import type { OcxConfig } from "../types";
import { usageLedgerUnderPressure } from "../usage/ledger-admission";
import { remainingAgyHoldSeconds } from "./agy-passthrough-accounts";
import { isMuseAccountInCooldown } from "./muse-passthrough-keys";
import { inboundBodyBudget } from "./inbound-body-budget";
import { requestPreparationMetrics } from "./request-decompress";
import {
  getActiveTurnCount,
  MAX_ACTIVE_SESSION_LANES,
  MAX_ACTIVE_TURNS,
  sessionLaneMetrics,
} from "./lifecycle";
import type { RequestMetricsRuntimeCollector, RequestMetricsRuntimeSnapshot } from "./request-metrics";

const POOL_ACCOUNTS_CACHE_TTL_MS = 15_000;

type PoolCounts = Record<PoolMetricName, Record<PoolAccountState, number>>;

function emptyPoolCounts(): PoolCounts {
  const out = {} as PoolCounts;
  for (const pool of POOL_METRIC_NAMES) {
    out[pool] = { healthy: 0, cooling: 0, reauth_required: 0, paused: 0 };
  }
  return out;
}

function collectPoolAccounts(config: OcxConfig, now: number): PoolCounts {
  const counts = emptyPoolCounts();

  try {
    for (const id of listCodexAccountIds()) {
      if (isCodexAccountPaused(config, id)) counts.codex.paused += 1;
      else if (isAccountNeedsReauth(id)) counts.codex.reauth_required += 1;
      else if (isCodexAccountInCooldown(id, now)) counts.codex.cooling += 1;
      else counts.codex.healthy += 1;
    }
  } catch { /* passive metrics snapshot never throws */ }

  try {
    for (const account of listAccounts("anthropic")) {
      if (account.paused === true) counts.anthropic.paused += 1;
      else if (accountNeedsReauthForStatus("anthropic", account, now)) counts.anthropic.reauth_required += 1;
      else if ((getAnthropicAccountHealthSnapshot(account.id, now)?.cooldownUntil ?? 0) > now) counts.anthropic.cooling += 1;
      else counts.anthropic.healthy += 1;
    }
  } catch { /* passive metrics snapshot never throws */ }

  try {
    const agyEligible = new Set(eligibleFailoverAccounts(ANTIGRAVITY_OAUTH_STORE_KEY, now));
    for (const account of listAccounts(ANTIGRAVITY_OAUTH_STORE_KEY)) {
      if (account.paused === true) counts.antigravity.paused += 1;
      else if (accountNeedsReauthForStatus(ANTIGRAVITY_OAUTH_STORE_KEY, account, now)) counts.antigravity.reauth_required += 1;
      else if (remainingAgyHoldSeconds(account.id, now) !== undefined || !agyEligible.has(account.id)) counts.antigravity.cooling += 1;
      else counts.antigravity.healthy += 1;
    }
  } catch { /* passive metrics snapshot never throws */ }

  try {
    const devinEligible = new Set(eligibleFailoverAccounts("devin", now));
    for (const account of listAccounts("devin")) {
      if (account.paused === true) counts.devin.paused += 1;
      else if (accountNeedsReauthForStatus("devin", account, now)) counts.devin.reauth_required += 1;
      else if (!devinEligible.has(account.id)) counts.devin.cooling += 1;
      else counts.devin.healthy += 1;
    }
  } catch { /* passive metrics snapshot never throws */ }

  try {
    const vibeProvider = config.providers[VIBE_PROVIDER_ID];
    const pool = vibeProvider?.apiKeyPool;
    if (pool && pool.length > 0) {
      for (const entry of pool) {
        const keyId = entry.id || apiKeyPoolEntryId(entry.key);
        if (entry.disabled === true) counts.vibe.paused += 1;
        else if (isKeyInCooldown(VIBE_PROVIDER_ID, keyId, now)) counts.vibe.cooling += 1;
        else counts.vibe.healthy += 1;
      }
    } else if (vibeProvider?.apiKey?.trim()) {
      const keyId = apiKeyPoolEntryId(vibeProvider.apiKey);
      if (isKeyInCooldown(VIBE_PROVIDER_ID, keyId, now)) counts.vibe.cooling += 1;
      else counts.vibe.healthy += 1;
    }
  } catch { /* passive metrics snapshot never throws */ }

  try {
    for (const account of listAccounts(MUSE_PROVIDER_ID)) {
      if (account.paused === true) counts.muse.paused += 1;
      else if (accountNeedsReauthForStatus(MUSE_PROVIDER_ID, account, now)) counts.muse.reauth_required += 1;
      else if (isMuseAccountInCooldown(account.id, now, account.credential.access?.trim())) counts.muse.cooling += 1;
      else counts.muse.healthy += 1;
    }
  } catch { /* passive metrics snapshot never throws */ }

  return counts;
}

export function createRuntimeMetricsCollector(
  getConfig: () => OcxConfig,
  now = () => Date.now(),
): RequestMetricsRuntimeCollector {
  let cachedPoolAccounts: { at: number; counts: PoolCounts } | null = null;

  return (): RequestMetricsRuntimeSnapshot => {
    const currentMs = now();
    if (!cachedPoolAccounts || currentMs - cachedPoolAccounts.at >= POOL_ACCOUNTS_CACHE_TTL_MS) {
      cachedPoolAccounts = { at: currentMs, counts: collectPoolAccounts(getConfig(), currentMs) };
    }
    const mem = process.memoryUsage();
    const responseState = responseStateMetrics();
    const appOwned = appOwnedBytesSnapshot();
    const bodyBudget = inboundBodyBudget.snapshot();
    const lanes = sessionLaneMetrics();
    const counters = snapshotRuntimeTelemetryCounters();

    return {
      activeTurns: getActiveTurnCount(),
      activeTurnsLimit: MAX_ACTIVE_TURNS,
      activeSessionLanes: lanes.active,
      activeSessionLanesLimit: MAX_ACTIVE_SESSION_LANES,
      bodyAdmissionInUseBytes: bodyBudget.reservedBytes,
      bodyAdmissionLimitBytes: inboundBodyBudget.capacity(),
      bodyAdmissionRejectionsTotal: inboundBodyBudget.rejectedCount(),
      preparation: requestPreparationMetrics(),
      memoryBytes: {
        rss: mem.rss,
        heap_used: mem.heapUsed,
        heap_total: mem.heapTotal,
        external: mem.external,
        array_buffers: mem.arrayBuffers,
        response_state: responseState.totalBytes,
        translator_buffers: appOwned.observedInFlight.translator_buffers?.currentBytes ?? 0,
      },
      bodyPhaseDuration: counters.bodyPhaseDuration,
      eventLoopDelay: counters.eventLoopDelay,
      eventLoopStallsTotal: counters.eventLoopStallsTotal,
      responseStateEntries: {
        hot: responseState.residentCount,
        spilled: responseState.spillStubCount,
      },
      responseStateBytes: {
        hot: responseState.totalBytes,
        spilled: responseState.spillPayloadBytes,
      },
      responseSpillEvents: {
        spilled: spillCounters.writes,
        reloaded: spillCounters.reloads,
        evicted: spillCounters.headroomEvictions,
        failed: spillCounters.writeFailures + spillCounters.readFailures,
      },
      storageWriteDuration: counters.storageWriteDuration,
      storageWriteFailures: counters.storageWriteFailures,
      quotaStoreCommitDuration: counters.quotaStoreCommitDuration,
      usageLedgerUnderPressure: usageLedgerUnderPressure() ? 1 : 0,
      poolAccounts: cachedPoolAccounts.counts,
      upstreamFailures: counters.upstreamFailures,
    };
  };
}
