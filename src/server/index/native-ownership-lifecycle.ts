import {
  blockNativeMainStartupForUnownedServiceHome,
  prepareNativeMainStartupLifecycle,
  type NativeMainStartupLifecycle,
} from "../../codex/native-profile-startup";
import { shouldSyncCodexOnStart } from "../../codex/desired-state";
import type { NativeCodexOwnership } from "../../integrations/native/ownership-preflight";
import { serviceStatePathsForOpenCodexHome } from "../../service";
import type { OcxConfig } from "../../types";
import { inspectStartupOwnership, type StartServerDeps } from "./startup-warnings";

type StartupHomes = ReturnType<typeof import("../../service").currentServiceHomes> | null;
type StartupStatePaths = readonly string[] | null;

export function startNativeMainStartupLifecycle(params: {
  config: OcxConfig;
  deps: StartServerDeps;
  startupOwnershipHomes: StartupHomes;
  startupOwnershipStatePaths: StartupStatePaths;
  resolveServiceHomes: () => NonNullable<StartupHomes>;
}): NativeMainStartupLifecycle {
  const { config, deps, startupOwnershipHomes, startupOwnershipStatePaths, resolveServiceHomes } = params;
  // Native-main startup ownership creates several SQLite coordination files in
  // CODEX_HOME. When the user has disabled the Codex integration, starting the
  // proxy must not manufacture those Codex artifacts merely to serve other
  // clients; no Codex request can use this lifecycle in that state.
  // Re-probe here instead of trusting the earlier cache decision: startup work
  // between the two sites must not widen the service-install race.
  const nativeOwnership = shouldSyncCodexOnStart(config) ? inspectStartupOwnership(
    deps,
    startupOwnershipHomes,
    startupOwnershipStatePaths,
  ) : null;
  const preparedNativeMainLifecycle = nativeOwnership !== null && nativeOwnership.ownership !== "foreign"
    && startupOwnershipHomes !== null
    ? prepareNativeMainStartupLifecycle(
      deps.nativeMainStartup,
      { codexHome: startupOwnershipHomes.codexHome, configDir: startupOwnershipHomes.opencodexHome },
    )
    : null;
  let retryOwnershipHomes = startupOwnershipHomes;
  let retryOwnershipStatePaths = startupOwnershipStatePaths;
  let retryPreparedNativeMainLifecycle = preparedNativeMainLifecycle;
  const reprobeNativeOwnership = (): NativeCodexOwnership => {
    // If startup could not resolve the homes at all, preserve a bounded retry
    // without guessing an authority. The first successful resolution is pinned
    // together with its service-state paths before ownership is inspected.
    if (retryOwnershipHomes === null || retryOwnershipStatePaths === null) {
      try {
        const homes = resolveServiceHomes();
        const statePaths = serviceStatePathsForOpenCodexHome(homes.opencodexHome);
        retryOwnershipHomes = homes;
        retryOwnershipStatePaths = statePaths;
      } catch {
        return "unknown";
      }
    }
    const homes = retryOwnershipHomes;
    const statePaths = retryOwnershipStatePaths;
    const answer = inspectStartupOwnership(deps, homes, statePaths).ownership;
    if (answer !== "owned") return answer;
    retryPreparedNativeMainLifecycle ??= prepareNativeMainStartupLifecycle(
      deps.nativeMainStartup,
      { codexHome: homes.codexHome, configDir: homes.opencodexHome },
    );
    // An ownership verdict without a lifecycle bound to that same home is not
    // enough to reopen native-main admission.
    return retryPreparedNativeMainLifecycle ? "owned" : "unknown";
  };
  const ownershipRetryOptions = {
    reprobe: reprobeNativeOwnership,
    expectedHomeId: () => retryPreparedNativeMainLifecycle?.homeId ?? null,
    startOwnedLifecycle: () => {
      if (!retryPreparedNativeMainLifecycle) {
        throw new Error("Native-main ownership became known before its startup lifecycle was prepared.");
      }
      return retryPreparedNativeMainLifecycle.start();
    },
  };
  return nativeOwnership !== null
    ? nativeOwnership.ownership === "owned"
      ? preparedNativeMainLifecycle
        ? preparedNativeMainLifecycle.start()
        : blockNativeMainStartupForUnownedServiceHome(
          "ownership-unknown",
          ownershipRetryOptions,
        )
      : nativeOwnership.ownership === "foreign"
        ? blockNativeMainStartupForUnownedServiceHome("foreign-ownership")
        : blockNativeMainStartupForUnownedServiceHome(
          "ownership-unknown",
          // #2108: an `unknown` verdict means the probe could not answer, not that this host
          // is unownable. Hand the fence a way to re-ask so a host that becomes answerable
          // after boot reopens on its own instead of needing `ocx restart`. A `foreign`
          // verdict ignores this by design — that one is a fact, not a question.
          ownershipRetryOptions,
        )
    : {
      homeId: null,
      settled: Promise.resolve({ status: "ready", homeId: null }),
      release: async () => {},
    };
}
