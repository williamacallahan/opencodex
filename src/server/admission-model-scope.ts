import { projectLocalModelRefusalLog } from "./request-log-failure-detail";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../lib/error-destination";
import { markProxyError } from "../lib/client-error-body";
import type { DataPlaneAdmission } from "./auth-cors";
import { isApiAuthRequired } from "./auth-cors";
import type { OcxApiKeyEntry, OcxConfig } from "../types";
import type { RouteResult } from "../router";
import { COMBO_NAMESPACE, preservesPhysicalComboProvider, resolveComboId } from "../combos/identifiers";
import { comboRowDisabled, modelRowHidden, nativeSelectorDisabled } from "../providers/model-row-visibility";
import { getStaleCached } from "../codex/model-cache";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { markResponseNonReplayable } from "../lib/upstream-retry";

/**
 * Per-admission-key model and provider scope.
 *
 * A hub that serves several clients with their own `ocx_data_…` keys needs a
 * mail or cron key to be unable to spend a coding key's Grok or Claude quota.
 * Hub-level model selection cannot express that: it hides a model from
 * everyone or from no one (#5049).
 *
 * Two rules decide what this is and is not:
 *
 * A scope names DESTINATIONS, not selectors. It is evaluated against the
 * resolved route — the provider and model a turn will actually bill — never
 * against the string the client sent. A client-supplied label is not a
 * permission subject: alias resolution, a combo pick, a policy fallback and a
 * compaction override all rewrite that string, so a scope checked before them
 * would authorize one destination and reach another.
 *
 * A scope is never management authority. It narrows which models an inference
 * key may call and grants nothing else; reading or editing a scope stays on
 * the management credential.
 */
export interface AdmissionModelScope {
  /** Every inherited scope must also admit the final destination. */
  readonly allOf?: readonly AdmissionModelScope[];
  /** True when the configured API key record has been revoked or removed. */
  readonly denyAll?: true;
  /** Resolved provider names this key may reach. Empty means every provider. */
  readonly providers: readonly string[];
  /** Resolved destinations this key may reach. Empty means every model. */
  readonly models: readonly string[];
}

/** The resolved destination a scope decision is made about. */
export interface ScopedRoute {
  readonly providerName: string;
  readonly modelId: string;
}

const normalize = (value: string): string => value.trim().toLowerCase();

/** Does this scope admit this provider on its own terms? */
function providerAllowedByScope(scope: AdmissionModelScope, providerName: string): boolean {
  if (scope.denyAll) return false;
  return scope.providers.length === 0 || scope.providers.includes(normalize(providerName));
}

/** Whether the admission scope permits `providerName` at all (ignoring model restrictions). */
export function scopeAllowsProvider(scope: AdmissionModelScope | undefined, providerName: string): boolean {
  if (!scope) return true;
  if (scope.denyAll) return false;
  return providerAllowedByScope(scope, providerName)
    && (scope.allOf?.every(part => scopeAllowsProvider(part, providerName)) ?? true);
}

function unnamedDestinationAllowedByScope(scope: AdmissionModelScope, providerName: string): boolean {
  if (scope.denyAll) return false;
  return providerAllowedByScope(scope, providerName) && scope.models.length === 0
    && (scope.allOf?.every(part => unnamedDestinationAllowedByScope(part, providerName)) ?? true);
}

function normalizedList(values: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const normalized = normalize(value);
    if (normalized) seen.add(normalized);
  }
  return [...seen];
}

/** Read the scope a stored key declares. An entry with neither list is unrestricted. */
export function admissionModelScopeOf(entry: Pick<OcxApiKeyEntry, "allowedProviders" | "allowedModels">): AdmissionModelScope | undefined {
  const providers = normalizedList(entry.allowedProviders);
  const models = normalizedList(entry.allowedModels);
  return providers.length === 0 && models.length === 0 ? undefined : { providers, models };
}

/**
 * The scope that applies to one request, or undefined when nothing is scoped.
 *
 * Only a configured key carries a scope. The environment token and loopback
 * admission have no stored record to attach one to, so they stay unrestricted;
 * an operator who wants them narrowed issues a configured key instead.
 */
export function resolveAdmissionModelScope(
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
): AdmissionModelScope | undefined {
  if (admission?.kind === "configured") {
    const entry = (config.apiKeys ?? []).find(key => key.id === admission.keyId);
    if (!entry) return { providers: [], models: [], denyAll: true };
    return intersectAdmissionModelScopes(admissionModelScopeOf(entry), admission.callerPolicy?.modelScope);
  }
  return admission?.callerPolicy?.modelScope;
}

export function intersectAdmissionModelScopes(a: AdmissionModelScope | undefined, b: AdmissionModelScope | undefined): AdmissionModelScope | undefined {
  if (a?.denyAll || b?.denyAll) return { providers: [], models: [], denyAll: true };
  return a && b ? { providers: [], models: [], allOf: [a, b] } : a ?? b;
}

/** Consent comes from stored operator config, never request headers. Use the full listener config. */
export function admissionMayUseMeteredComboTargets(
  config: Pick<OcxConfig, "apiKeys" | "hostname">,
  admission: DataPlaneAdmission | undefined,
  combo?: { allowMeteredTargets?: boolean },
): boolean {
  const caller = admission?.callerPolicy;
  if (caller && (!caller.allowMeteredComboTargets || caller.meteredRequiresComboOptIn && combo?.allowMeteredTargets !== true)) return false;
  if (admission?.kind === "configured") {
    const entry = (config.apiKeys ?? []).find(key => key.id === admission.keyId);
    return entry?.allowMeteredComboTargets === true;
  }
  // A loopback-admitted internal hop's captured policy already holds this branch's decision for
  // its listener, or the consent of the validated key it presented (#7894); it was checked above.
  if (admission?.kind === "loopback" && caller) return true;
  // Linked ingress always carries keyed admission, even when the primary bind is loopback.
  // A secondary loopback listener on a public proxy does not qualify either.
  return (!admission || admission.kind === "loopback")
    && !isApiAuthRequired(config) && combo?.allowMeteredTargets === true;
}

/**
 * Does this scope admit this resolved destination?
 *
 * The two lists are independent conditions and both must hold when both are
 * declared: a key allowed one provider and one model may not reach that
 * model on a different provider, which is what a combo child or a policy
 * fallback would otherwise do while the requested selector stayed the same.
 *
 * A model entry matches the bare resolved model id or the fully qualified
 * `provider/model` form, so an operator can scope one model everywhere or
 * pin it to a single provider without a second field.
 */
export function routeAllowedByScope(
  scope: AdmissionModelScope | undefined,
  route: ScopedRoute,
): boolean {
  if (!scope) return true;
  if (scope.denyAll) return false;
  if (scope.allOf?.some(part => !routeAllowedByScope(part, route))) return false;
  const model = normalize(route.modelId);
  if (!providerAllowedByScope(scope, route.providerName)) return false;
  if (scope.models.length === 0) return true;
  return scope.models.includes(model) || scope.models.includes(normalize(route.providerName) + "/" + model);
}

/**
 * A request that asked for a destination its key may not reach.
 *
 * Carries the selector the client sent rather than the destination it resolved
 * to: the caller needs to know which of its own requests was refused, and a
 * key that may not reach a provider has no business learning that an alias it
 * named points there. The resolved destination goes to the server log.
 */
export class AdmissionModelDeniedError extends Error {
  readonly requestedModel: string;
  readonly deniedProvider: string;
  readonly deniedModel: string;
  constructor(requestedModel: ClientFacingModelLabel, route: ScopedRoute) {
    super("model " + clientFacingModelText(requestedModel) + " is not allowed for this API key");
    this.name = "AdmissionModelDeniedError";
    this.requestedModel = clientFacingModelText(requestedModel);
    this.deniedProvider = route.providerName;
    this.deniedModel = route.modelId;
  }
}

/** Stable wire type for a scope refusal. */
export const MODEL_NOT_ALLOWED_FOR_KEY = "model_not_allowed_for_key";

/**
 * How a refusal names a destination whose model nobody stated.
 *
 * This is message vocabulary, never a model id. It is not compared against
 * `allowedModels`, so an operator who copies it out of a refusal into a list
 * cannot grant "whatever the upstream picks" — the one destination a model list
 * is unable to describe.
 */
export const UNNAMED_DESTINATION_MODEL = "(unnamed)";

/** The HTTP body a scope refusal returns. 403: authenticated, not permitted. */
export function admissionModelDeniedBody(error: AdmissionModelDeniedError): {
  error: { type: string; message: string; model: string };
} {
  return {
    error: {
      type: MODEL_NOT_ALLOWED_FOR_KEY,
      message: error.message,
      model: error.requestedModel,
    },
  };
}

/**
 * The refusal a scoped request gets: 403, not 404.
 *
 * The key authenticated; it simply may not reach this destination. Reporting
 * "not found" instead would tell a client its credential is wrong and invite
 * it to retry with another, and would make an operator's own denial
 * indistinguishable from a typo in the model name.
 */
/** Project scope refusals before any caller finalizes its request log. */
export function projectAdmissionModelDeniedLog(error: AdmissionModelDeniedError, logCtx: import("./request-log").RequestLogContext): AdmissionModelDeniedError {
  projectLocalModelRefusalLog(logCtx, clientFacingModelLabel(error.requestedModel,
    error.requestedModel === UNNAMED_DESTINATION_MODEL ? "unnamed" : "requested"));
  logCtx.requestedModel = error.requestedModel;
  return error;
}

export function admissionModelDeniedResponse(error: AdmissionModelDeniedError): Response {
  const response = new Response(JSON.stringify(admissionModelDeniedBody(error)), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
  markResponseNonReplayable(response);
  return markProxyError(response, "scope");
}

/**
 * Refuse a resolved destination this key may not reach.
 *
 * Every request-path site that produces or re-produces a route calls this, so
 * the direct name, an alias, a combo child, a policy or subagent fallback and
 * a compaction override are all checked at the point they become concrete
 * rather than once at the front door.
 */
export function assertRouteAllowedByScope(
  scope: AdmissionModelScope | undefined,
  requestedModel: ClientFacingModelLabel,
  route: ScopedRoute,
): void {
  if (!routeAllowedByScope(scope, route)) {
    throw new AdmissionModelDeniedError(requestedModel, route);
  }
}

/**
 * The refusal a non-routed data-plane surface returns, or undefined when the
 * destination is permitted.
 *
 * The Responses path resolves a route inside a try/catch and throws from the
 * point the destination becomes concrete. The endpoints beside it -- images,
 * audio, voice and the search relay -- have no router and no such boundary:
 * each picks its own upstream inline and returns a Response. This is the same
 * predicate against the same kind of resolved destination, shaped for that
 * control flow, so a key that may not reach a provider is refused identically
 * whichever surface it asked through.
 *
 * `destination.modelId` is undefined when nobody named the model this request
 * will run: the relay copies the body and the upstream picks, or a voice join
 * attaches to a call this process never recorded. A key with a model list is
 * then refused, because no entry in that list can describe the destination; a
 * key scoped only by provider is judged on the provider alone.
 */
export function admissionScopeDenial(
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
  requestedModel: string | undefined,
  destination: { readonly providerName: string; readonly modelId: string | undefined },
): Response | undefined {
  const scope = resolveAdmissionModelScope(config, admission);
  if (!scope) return undefined;
  const allowed = destination.modelId === undefined
    ? unnamedDestinationAllowedByScope(scope, destination.providerName)
    : routeAllowedByScope(scope, { providerName: destination.providerName, modelId: destination.modelId });
  if (allowed) return undefined;
  return admissionModelDeniedResponse(new AdmissionModelDeniedError(
    clientFacingModelLabel(requestedModel, requestedModel === undefined ? "unnamed" : "requested"),
    {
      providerName: destination.providerName,
      modelId: destination.modelId ?? UNNAMED_DESTINATION_MODEL,
    },
  ));
}

/**
 * A client named a model whose catalog row is switched off.
 *
 * Switching a row off hides it from the model lists; without this refusal the router still
 * served it when a client named it (a disabled gateway row answered 200 on /v1/chat/completions).
 * The refusal applies only to the route a client's own selector resolved to. A combo child, policy
 * or subagent fallback, compaction target, memory phase, shadow-call target, decision-model call
 * and advisor or vision sidecar call are hub-chosen destinations that may name a disabled row on
 * purpose, so those entry points never call the assertion.
 */
export class DisabledModelError extends Error {
  readonly requestedModel: string;
  constructor(requestedModel: ClientFacingModelLabel) {
    const label = clientFacingModelText(requestedModel);
    super("model " + label + " is disabled on this hub");
    this.name = "DisabledModelError";
    this.requestedModel = label;
  }
}

/** Stable wire code for a refusal of a disabled model. */
export const MODEL_DISABLED = "model_disabled";

/**
 * `modelRowHidden` with the inputs the catalog gives it: the provider's last-known roster supplies the
 * row itself (alias, family metadata) and the roster Antigravity effort families and allowlist
 * projection resolve against. With no roster cached the row is its provider and id alone.
 */
export function routedRowHidden(config: Parameters<typeof modelRowHidden>[0], providerName: string, modelId: string): boolean {
  const roster = getStaleCached(providerName) ?? [];
  const row = roster.find(candidate => candidate.id === modelId) ?? { provider: providerName, id: modelId };
  return modelRowHidden(config, row, roster);
}

/**
 * Throws when the route a client's own selector resolved to is a row the catalog hides: the same
 * predicate (`src/providers/model-row-visibility.ts`) the catalog filters by, so nothing is
 * hidden without also being refused. A combo parent is judged by its own disable; its children
 * are hub-chosen and never reach this check. A policy profile has no disable path.
 */
export function assertClientNamedModelEnabled(
  config: Pick<OcxConfig, "disabledModels" | "providers" | "modelDiscovery" | "combos" | "omitDisabledNativeModels">,
  requestedModel: ClientFacingModelLabel,
  route: Pick<RouteResult, "providerName" | "provider" | "modelId" | "combo" | "routeKind" | "codexAccountNamespace">,
  /** The model string the client sent: a combo selector is not resolved by the router until dispatch. */
  selector: string,
): void {
  const comboId = resolveComboId(config, selector);
  if (comboId !== null) {
    if (comboRowDisabled(config, comboId)) throw new DisabledModelError(requestedModel);
    return;
  }
  if (route.routeKind === "policy") return;
  if (route.combo !== undefined) {
    if (comboRowDisabled(config, route.combo.comboId)) throw new DisabledModelError(requestedModel);
    return;
  }
  // Native OpenAI rows are stored bare (or account-qualified) and hidden only by the opt-in omission.
  if (isCanonicalOpenAiForwardProvider(route.provider)) {
    if (config.omitDisabledNativeModels === true && nativeSelectorDisabled(config, route.modelId,
      ...(route.codexAccountNamespace ? [`${route.codexAccountNamespace}/${route.modelId}`] : []))) {
      throw new DisabledModelError(requestedModel);
    }
    return;
  }
  if (routedRowHidden(config, route.providerName, route.modelId)) throw new DisabledModelError(requestedModel);
}

/** 404 with the stable `model_disabled` code, so a client can tell a switched-off row from a typo. */
export function disabledModelResponse(error: DisabledModelError): Response {
  const response = new Response(JSON.stringify({
    error: { type: "invalid_request_error", code: MODEL_DISABLED, message: error.message },
  }), { status: 404, headers: { "Content-Type": "application/json" } });
  markResponseNonReplayable(response);
  return markProxyError(response);
}

/**
 * A combo target's concrete route when this scope may reach it; dispatch and listing share this one
 * test. Listing a combo means "at least one target is in the key's scope"; it does not model the
 * fallback hop policy that decides whether a given turn can reach that target.
 */
export function scopedComboTargetRoute<Route extends ScopedRoute>(
  scope: AdmissionModelScope | undefined,
  target: { provider: string; model: string },
  routeConcrete: (selector: string) => Route,
): Route | undefined {
  try {
    const route = routeConcrete(`${target.provider}/${target.model}`);
    return routeAllowedByScope(scope, route) ? route : undefined;
  } catch { return undefined; }
}

/**
 * Does this scope NAME the provider? A model name alone does not prove that a provider serves it
 * (the rule `src/quota-pool/client.ts` always applied), so a provider is named only when
 * `allowedProviders` admits it or an `allowedModels` entry is `<provider>/<model>` for it. A bare
 * model entry names no provider, and a slash that is not a provider prefix (`anthropic/claude-x`
 * served by `openrouter`) counts for the provider `allowedProviders` admits, not for `anthropic`.
 * An unscoped admission names every provider.
 */
export function scopeNamesProvider(scope: AdmissionModelScope | undefined, providerName: string): boolean {
  if (!scope) return true;
  if (scope.denyAll) return false;
  if (scope.allOf?.some(part => !scopeNamesProvider(part, providerName))) return false;
  if (scope.providers.length > 0) return providerAllowedByScope(scope, providerName);
  if (scope.models.length === 0) return true;
  const prefix = normalize(providerName) + "/";
  return scope.models.some(model => model.startsWith(prefix));
}

/**
 * What the admitted key may see in every model-list format: a row is listed exactly when its
 * DECLARED provider and model id are in the key's scope, as the OpenAI list has always done. This is
 * not a reachability check. It does not model blocked-model redirects, `claudeCode.modelMap`, alias
 * decoding, Fast-row replacements or combo fallback hops; the data-plane refusal stays the only
 * authority on whether a request is served. The one exception is a virtual combo, which has no
 * provider of its own and is listed when at least one of its targets is in scope, through the same
 * test dispatch uses. A native slug compares as its bare model id, without any account selector.
 * The scope and the key's metered-combo consent are read here, once, so a key revoked while a list
 * is being built cannot widen that list. An unscoped admission keeps every row.
 */
export function scopedModelListing(
  config: OcxConfig,
  admission: DataPlaneAdmission | undefined,
  routeConcrete: (selector: string) => ScopedRoute,
) {
  const scope = resolveAdmissionModelScope(config, admission);
  const consent = { apiKeys: config.apiKeys, hostname: config.hostname };
  const allows = (providerName: string, modelId: string): boolean => routeAllowedByScope(scope, { providerName, modelId });
  const native = (slug: string): boolean => allows(OPENAI_CODEX_PROVIDER_ID, slug.slice(slug.indexOf("/") + 1));
  // Judged by its targets, never by its own name; a physical provider called `combo` is an
  // ordinary provider (the router's own rule). One router call per target, at most.
  const comboListed = (comboId: string): boolean => {
    const combo = config.combos?.[comboId];
    const metered = admissionMayUseMeteredComboTargets(consent, admission, combo);
    return combo?.targets.some(target => (metered || !target.metered)
      && scopedComboTargetRoute(scope, target, routeConcrete) !== undefined) ?? false;
  };
  /** Whether the scope names this provider; a provider-level fact, never a model id. */
  const providerReachable = (providerName: string): boolean => scopeNamesProvider(scope, providerName);
  const virtualCombos = !preservesPhysicalComboProvider(config);
  const routed = (model: { provider: string; id: string }): boolean => !scope
    || (model.provider === COMBO_NAMESPACE && virtualCombos ? comboListed(model.id) : allows(model.provider, model.id));
  return {
    native,
    routed,
    providerReachable,
    /** Desktop rows carry their typed destination, so a provider named `native` is never mistaken for OpenAI. */
    desktopAdmit: scope
      ? (destination: { native: boolean; provider: string; id: string }): boolean => destination.native ? native(destination.id) : routed(destination)
      : undefined,
  };
}
