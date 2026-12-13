import { spyOn } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { flushNativeMainStartupReleases } from "../../src/codex/native-profile-startup";
import * as codexRuntime from "../../src/codex/runtime";
import { deriveStartupHealth } from "../../src/codex/autostart-health";
import { clearAccountNeedsReauth } from "../../src/codex/auth-api";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { configuredAdminToken } from "../../src/lib/admin-secrets";
import { resetDebugLogBufferForTests } from "../../src/lib/debug-log-buffer";
import { resetDebugSettingsForTests } from "../../src/lib/debug-settings";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { clearHealthHistoryCacheForTests } from "../../src/routing/health";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { startServer, waitForFailedStartRollback } from "../../src/server";
import { stopServerListener } from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { ownedServiceHomeInspection } from "./owned-service-home-inspection";
import type { IsolatedCodexHome } from "./isolated-codex-home";
import { settleQuotaProducers, teardownQuotaFixture, type QuotaSettlement } from "./quota-settlement";
import { removeTreeWithRetry } from "./remove-tree";

export { currentServerFixtureConfig } from "./current-server-fixture-config";

export function managementHeaders(initial?: HeadersInit): Headers {
  const token = configuredAdminToken();
  if (!token) throw new Error("management token was not initialized");
  const headers = new Headers(initial);
  headers.set("x-opencodex-api-key", token);
  return headers;
}

/** A runner timeout does not cancel its async body or execute its local finally first. */
function ownManagementServer(server: ReturnType<typeof startServer>, restoreRuntime: () => void) {
  const abort = new AbortController();
  let body: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  return {
    server,
    signal: abort.signal,
    run(work: () => Promise<void>): Promise<void> {
      abort.signal.throwIfAborted();
      body = work().catch(error => {
        if (closing && abort.signal.aborted && error instanceof Error && error.name === "AbortError") return;
        throw error;
      });
      return body;
    },
    close(): Promise<void> {
      return closing ??= (async () => {
        try {
          abort.abort();
          // Start the actual listener/lifecycle stop while the canceled request settles.
          // The existing stop helper memoizes this promise for repeated teardown callers.
          const stopped = Promise.allSettled([stopServerListener(server)]);
          await Promise.allSettled(body ? [body] : []);
          const [result] = await stopped;
          if (result.status === "rejected") throw result.reason;
        } finally {
          restoreRuntime();
        }
      })();
    },
  };
}

export type ManagementServerFixture = ReturnType<typeof ownManagementServer>;

/** Prepare real auth/ACL state while isolating unrelated host diagnostic projections. */
export async function startManagementServerFixture(
  configDir: string,
  fixtureConfig: OcxConfig,
): Promise<ManagementServerFixture> {
  if (existsSync(configDir)) removeTreeWithRetry(configDir);
  mkdirSync(configDir, { recursive: true });
  process.env.OPENCODEX_HOME = configDir;
  saveConfig({ ...fixtureConfig, clientIntegrations: { codex: false } });
  // Real config/token ACL preparation belongs to fixture readiness, not the HTTP
  // response deadline. Keep the production startup and the ordinary 5s test limit.
  // Neither management endpoint exercises native Codex synchronization or the
  // developer's installed service. Keep those external owners outside this fixture.
  const runtime = spyOn(codexRuntime, "getCodexRuntimeSnapshot").mockReturnValue({
    runtime: { command: "codex-fixture", version: null, source: "fallback" }, failures: [],
  });
  try {
    const server = startServer(0, {
      inspectNativeCodexOwnership: ownedServiceHomeInspection("management HTTP sandbox"),
      managementApi: {
        // /api/settings projects runtime/service diagnostics, but their host probes
        // are not auth/CORS behavior. Keep admission, routing and response decoration real.
        getCachedStartupHealth: async () => deriveStartupHealth({
          routingKind: "native", autostartEnabled: false, serviceInstalled: false,
          serviceViable: false, serviceEnabled: false, serviceRunning: false,
          serviceStale: false, serviceConflict: false, serviceSupported: true,
          shimInstalled: false, shimHealthy: false, platform: process.platform,
        }),
      },
    });
    return ownManagementServer(server, () => runtime.mockRestore());
  } catch (error) {
    try {
      await waitForFailedStartRollback(error);
    } finally {
      runtime.mockRestore();
    }
    throw error;
  }
}

/**
 * Reset fixture evidence and settle producers while the caller still owns both homes. Quota
 * settlement is bounded and reported, never thrown, so the caller can decide what it is still
 * safe to remove (`teardownServerAuthFixture`).
 */
async function settleFixtureProducers(configDir: string, codexHome?: string): Promise<QuotaSettlement> {
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("pool-a");
  clearAccountNeedsReauth("pool-b");
  const settlement = await settleQuotaProducers();
  resetCodexModelEntitlementCacheForTests();
  resetDebugSettingsForTests();
  resetDebugLogBufferForTests();
  // These producers and the process-wide SQLite index can outlive a stopped listener.
  // Drain/close them before the caller restores paths or removes the files.
  await flushNativeMainStartupReleases();
  await flushConfigDirHardeningForTests();
  clearHealthHistoryCacheForTests();
  closeRequestHistoryIndex();
  await flushWindowsSecretAclReapsBeforeRemoval(configDir);
  if (codexHome) await flushWindowsSecretAclReapsBeforeRemoval(codexHome);
  return settlement;
}

/** Settle for a caller that removes nothing itself: a stalled or failed quota write fails the case at its deadline. */
export async function settleServerAuthFixture(configDir: string, codexHome?: string): Promise<void> {
  const settlement = await settleFixtureProducers(configDir, codexHome);
  if (settlement.failure) throw settlement.failure;
}

/** The server-auth fixture's `afterEach` tail: see `teardownQuotaFixture`. */
export function teardownServerAuthFixture(options: {
  configDir: string;
  codexHome?: IsolatedCodexHome | null;
  removeDirs: readonly string[];
  restore: () => void;
}): Promise<void> {
  return teardownQuotaFixture({
    removeDirs: options.removeDirs,
    codexHome: options.codexHome,
    restore: options.restore,
    settle: () => settleFixtureProducers(options.configDir, options.codexHome?.path),
  });
}
