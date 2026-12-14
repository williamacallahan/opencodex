/**
 * Shared public-ingress dispatch for native CLI pass-through prefixes (`/agy/*`, `/devin/*`,
 * `/vibe/*`, `/muse/*`) and origin-root Muse Code product endpoints (`/muse-code/search`,
 * `/muse-code/browser_open`, plus `/muse-code/models` for dedicated `meta-muse`-scoped keys).
 */
import { MUSE_CODE_MODELS_PATH } from "../codex/context-compat";
import { MUSE_PROVIDER_ID } from "../lib/native-harness";
import type { OcxConfig } from "../types";
import { resolveAdmissionModelScope, type AdmissionModelScope } from "./admission-model-scope";
import { resolveApiAuth, type RequestPolicyView } from "./auth-cors";
import type { disableResponsesRequestTimeout } from "./responses/fetch-helpers";
import type { RequestMetricsRecorder } from "./request-metrics";
import type { ServerIngress } from "./index/serve-options";
import { hasUnsafeMusePathSequence, isMuseCodeProductPath } from "./muse-passthrough";

export interface PublicPassthroughDispatchContext {
  readonly ingress: ServerIngress;
  readonly config: OcxConfig;
  readonly policy: RequestPolicyView;
  readonly draining: boolean;
  readonly server?: Parameters<typeof disableResponsesRequestTimeout>[1];
  readonly requestMetrics?: RequestMetricsRecorder;
}

function rawPathnameOf(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "");
  const queryIdx = withoutOrigin.search(/[?#]/);
  return queryIdx === -1 ? withoutOrigin : withoutOrigin.slice(0, queryIdx);
}

/** True only when an admission scope explicitly narrows providers strictly to `meta-muse` without model narrowing. */
export function isDedicatedMetaMuseScope(scope: AdmissionModelScope | undefined): boolean {
  if (!scope || scope.denyAll) return false;
  return scope.providers.length === 1
    && scope.providers[0] === MUSE_PROVIDER_ID
    && scope.models.length === 0
    && (scope.allOf === undefined || scope.allOf.every(isDedicatedMetaMuseScope));
}

function isMusePassthroughTarget(
  req: Request,
  rawPathname: string,
  config: OcxConfig,
  policy: RequestPolicyView,
): boolean {
  if (rawPathname.startsWith("/muse/") || isMuseCodeProductPath(rawPathname)) {
    return true;
  }
  if (rawPathname.startsWith("/muse-code/") && hasUnsafeMusePathSequence(rawPathname)) {
    return true;
  }
  if (rawPathname === MUSE_CODE_MODELS_PATH) {
    const admission = resolveApiAuth(req, policy);
    if (!admission) return false;
    return isDedicatedMetaMuseScope(resolveAdmissionModelScope(config, admission));
  }
  return false;
}

/** Handle OPTIONS preflight for browser-refusing pass-through lanes on public ingress. */
export async function dispatchPublicPassthroughOptions(
  req: Request,
  ctx: PublicPassthroughDispatchContext,
): Promise<Response | undefined> {
  if (ctx.ingress !== "public") return undefined;
  const rawPathname = rawPathnameOf(req.url);
  if (rawPathname.startsWith("/vibe/")) {
    const { handleVibePassthrough } = await import("./vibe-passthrough");
    return handleVibePassthrough(req, {
      config: ctx.config,
      policy: ctx.policy,
      draining: ctx.draining,
      server: ctx.server,
      ...(ctx.requestMetrics ? { requestMetrics: ctx.requestMetrics } : {}),
    });
  }
  if (isMusePassthroughTarget(req, rawPathname, ctx.config, ctx.policy)) {
    const { handleMusePassthrough } = await import("./muse-passthrough");
    return handleMusePassthrough(req, {
      config: ctx.config,
      policy: ctx.policy,
      draining: ctx.draining,
      server: ctx.server,
      ...(ctx.requestMetrics ? { requestMetrics: ctx.requestMetrics } : {}),
    });
  }
  return undefined;
}

/** Dispatch `/agy/*`, `/devin/*`, `/vibe/*`, `/muse/*`, and native Muse product routes on public ingress. */
export async function dispatchPublicPassthrough(
  req: Request,
  ctx: PublicPassthroughDispatchContext,
): Promise<Response | undefined> {
  if (ctx.ingress !== "public") return undefined;
  const rawPathname = rawPathnameOf(req.url);
  if (rawPathname.startsWith("/agy/")) {
    const { handleAgyPassthrough } = await import("./agy-passthrough");
    return handleAgyPassthrough(req, {
      config: ctx.config,
      draining: ctx.draining,
      server: ctx.server,
      ...(ctx.requestMetrics ? { requestMetrics: ctx.requestMetrics } : {}),
    });
  }
  if (rawPathname.startsWith("/devin/")) {
    const { handleDevinPassthrough } = await import("./devin-passthrough");
    return handleDevinPassthrough(req, {
      config: ctx.config,
      draining: ctx.draining,
      server: ctx.server,
      ...(ctx.requestMetrics ? { requestMetrics: ctx.requestMetrics } : {}),
    });
  }
  if (rawPathname.startsWith("/vibe/")) {
    const { handleVibePassthrough } = await import("./vibe-passthrough");
    return handleVibePassthrough(req, {
      config: ctx.config,
      policy: ctx.policy,
      draining: ctx.draining,
      server: ctx.server,
      ...(ctx.requestMetrics ? { requestMetrics: ctx.requestMetrics } : {}),
    });
  }
  if (isMusePassthroughTarget(req, rawPathname, ctx.config, ctx.policy)) {
    const { handleMusePassthrough } = await import("./muse-passthrough");
    return handleMusePassthrough(req, {
      config: ctx.config,
      policy: ctx.policy,
      draining: ctx.draining,
      server: ctx.server,
      ...(ctx.requestMetrics ? { requestMetrics: ctx.requestMetrics } : {}),
    });
  }
  return undefined;
}
