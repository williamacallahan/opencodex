/**
 * Anthropic OAuth on the managed native Messages lane (PF-10, behind
 * `protocols.rollout.managedMessagesNativeOAuth`).
 *
 * Credential. Shared Anthropic routing chooses the account for the session and model;
 * the same generation-fenced selection commit as the Responses transport admits it. A lost
 * commit re-evaluates routing so a concurrent manual switch or policy edit wins. Selection,
 * token resolution and affinity binding run at dispatch only, never during planning.
 *
 * Pools. Native Messages uses the OAuth owner's strategy, model allowlist, session affinity,
 * pause and cooldown admission. Pre-output refusal recovery proposes a replacement account;
 * this module admits and binds its exact generation before a rebuilt request may send.
 * A lane-change 409 remains distinct from typed local authentication/pause/cooldown refusals.
 *
 * Tool names. An OAuth request carries client tool names under the Claude OAuth prefix, as the
 * adapter sends them; the answer's `tool_use` names are mapped back here, for exactly the names
 * the builder renamed.
 *
 * No token, account id or body content is logged or returned in an error message.
 */
import type { OAuthAccessSnapshot } from "../oauth";
import { anthropicRoutingFor, type AnthropicAccountSelection, type AnthropicPoolMove } from "../oauth/anthropic-routing";
import { anthropicModelFamily } from "../oauth/anthropic-model-family";
import { classifyAnthropic429 } from "../oauth/anthropic-rate-limit-policy";
import { resolveAnthropicModelRouteForInstance, type AnthropicRouteDecision } from "../oauth/anthropic-model-routes";
import type { CodexAffinityMove, CodexAffinityReason } from "../codex/routing";
import { classifyAnthropicRecoveryOutcome, describeAnthropicSelectionAffinity } from "./request-log";
import { configuredAnthropicInstance, type AnthropicInstanceId } from "../providers/anthropic-instance";
import { resolveAnthropicMessagesUrl } from "../adapters/anthropic";
import { routedProviderConfig } from "../router";
import {
  captureOAuthAccountSelection,
  commitOAuthAccountSelection,
  credentialGeneration,
  getAccountCredentialWithStatus,
} from "../oauth/store";
import type { TranslatorBudget } from "../lib/translator-budget";
import type { OcxConfig } from "../types";
import { relaySseWithPayloadRewrite } from "./sse-payload-rewrite";

const MAX_SELECTION_ATTEMPTS = 3;

type Selection = NonNullable<ReturnType<typeof captureOAuthAccountSelection>>;
type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The committed selection and the credential snapshot one native request is served with. */
export interface NativeOAuthBinding {
  readonly instance: AnthropicInstanceId;
  /** Config-authorized physical destination, captured before any credential await. */
  readonly routeTarget: string;
  readonly selection: Selection;
  readonly requiresAffinity?: true;
  readonly sameAccountRetry?: true;
  readonly subagentFamily?: true;
  readonly snapshot: OAuthAccessSnapshot;
  /** Anthropic account UUID from the same stored generation, distinct from snapshot.accountId. */
  readonly providerAccountUuid?: string;
  readonly routeDecision: AnthropicRouteDecision | null;
  readonly sessionKey: string | null;
  readonly model?: string;
  readonly config: OcxConfig;
  readonly manualSelectionGeneration: number;
  readonly affinityResetGeneration: number;
  readonly affinityMove?: CodexAffinityMove;
  readonly affinityReason?: CodexAffinityReason;
  readonly poolMove?: AnthropicPoolMove;
}

/** The selection moved or became ineligible while resolving. Maps to a 409 retry. */
export class NativeOAuthSelectionChangedError extends Error {
  constructor() {
    super("OAuth account selection changed; retry the request");
    this.name = "NativeOAuthSelectionChangedError";
  }
}

/** Invalid operator route configuration remains a request refusal, not an auth failure. */
export class NativeOAuthModelRouteError extends Error {}

/**
 * Current configured ownership and target; a revoked B never resolves orphan credentials.
 *
 * Adapter, auth mode and destination are read from the routed provider, the same normalization the
 * settled route used to compute its target. Routing canonicalizes the primary row's adapter and auth
 * mode from the registry, so a raw-field comparison would refuse an existing Pool 1 row the route
 * already accepted. B's own raw-row shape is still enforced through `configuredAnthropicInstance`.
 */
function nativeOAuthRouteTarget(instance: AnthropicInstanceId, config: OcxConfig): string {
  const provider = config.providers[instance];
  if (configuredAnthropicInstance(config, instance) !== instance || !provider || provider.disabled === true) {
    throw new NativeOAuthSelectionChangedError();
  }
  let routed: ReturnType<typeof routedProviderConfig>;
  try {
    routed = routedProviderConfig(instance, provider);
  } catch {
    // A destination the router now refuses is a moved route, not a different failure class.
    throw new NativeOAuthSelectionChangedError();
  }
  if (routed.authMode !== "oauth" || routed.adapter !== "anthropic") throw new NativeOAuthSelectionChangedError();
  return resolveAnthropicMessagesUrl(routed);
}

function currentRoute(instance: AnthropicInstanceId, config: OcxConfig, model?: string): AnthropicRouteDecision | null {
  const resolved = model ? resolveAnthropicModelRouteForInstance(instance, config, model) : { decision: null };
  if (resolved.error) throw new NativeOAuthModelRouteError(`Invalid Anthropic model routes: ${resolved.error}`);
  return resolved.decision ? { ...resolved.decision, accounts: [...resolved.decision.accounts] } : null;
}

function routeIsCurrent(instance: AnthropicInstanceId, config: OcxConfig, model: string | undefined, decision: AnthropicRouteDecision | null): boolean {
  return JSON.stringify(currentRoute(instance, config, model)) === JSON.stringify(decision);
}

export interface NativeOAuthBindingOptions {
  /** Settled route destination; retries may never authorize a replacement destination. */
  routeTarget?: string;
  sessionKey?: string | null;
  model?: string;
  /** An account proposed by the shared pre-output refusal recovery policy. */
  candidateAccountId?: string;
  /** The account that served the original attempt, not a vote to change Active. */
  previousAccountId?: string;
  previousPoolMoveFromAccountId?: string;
  previousPoolMove?: AnthropicPoolMove;
  previousAffinityMove?: NativeOAuthBinding["affinityMove"];
  previousAffinityReason?: NativeOAuthBinding["affinityReason"];
  recoveryStatus?: number;
  recoveryHeaders?: Headers;
  /** Selection captured before asynchronous refusal classification or throttle wait. */
  expectedRecoverySelection?: Selection | null;
  expectedRecoveryRouteDecision?: AnthropicRouteDecision | null;
  expectedAffinityResetGeneration?: number;
  /** Read parent session affinity without touching, binding, or mutating base/store/RR state (count_tokens, subagents). */
  readOnlyAffinity?: boolean;
  /** Allow binding/retiring per-family overrides even while `readOnlyAffinity` keeps parent base affinity read-only (real subagents, never count_tokens). */
  allowFamilyAffinityBind?: boolean;
  /** Ignore subagent per-family overrides so parent requests and count_tokens read parent base affinity consistently. */
  ignoreFamilyAffinity?: boolean;
  /** Keep per-subagent detour origins isolated from count_tokens while parent affinity stays read-only. */
  recordDetour?: boolean;
  detourAgentId?: string;
  /** Encoded request byte size so large unbound sessions prefer seats with maximum headroom. */
  estimatedPromptBytes?: number;
}

/** Compatibility entrypoint: the original instance only. */
export function resolveNativeOAuthBinding(config: OcxConfig, options: NativeOAuthBindingOptions = {}): Promise<NativeOAuthBinding> {
  return resolveNativeOAuthBindingForInstance("anthropic", config, options);
}

/** Resolve the shared pool selector and commit its exact credential generation for dispatch. */
export async function resolveNativeOAuthBindingForInstance(
  instance: AnthropicInstanceId,
  config: OcxConfig,
  options: NativeOAuthBindingOptions = {},
): Promise<NativeOAuthBinding> {
  const routeTarget = options.routeTarget ?? nativeOAuthRouteTarget(instance, config);
  const routing = anthropicRoutingFor(instance);
  const affinityResetGeneration = options.expectedAffinityResetGeneration ?? routing.affinityResetGeneration();
  const assertAffinityCurrent = () => {
    if (routing.affinityResetGeneration() !== affinityResetGeneration) throw new NativeOAuthSelectionChangedError();
  };
  const assertOwner = () => {
    assertAffinityCurrent();
    if (nativeOAuthRouteTarget(instance, config) !== routeTarget) throw new NativeOAuthSelectionChangedError();
  };
  const sessionKey = options.sessionKey ?? null;
  const model = options.model;
  for (let attempt = 0; attempt < MAX_SELECTION_ATTEMPTS; attempt++) {
    assertOwner();
    const routeDecision = currentRoute(instance, config, model);
    const manualSelectionGeneration = routing.captureAnthropicManualSelectionGeneration();
    const selection = captureOAuthAccountSelection(instance);
    // A recovery candidate may replace a terminal active credential, including pool-off.
    // A newer committed selection or route discards the proposal and uses normal admission.
    const recoverySelectionMatches = !!options.expectedRecoverySelection
      && selection?.accountId === options.expectedRecoverySelection.accountId
      && selection?.revision === options.expectedRecoverySelection.revision;
    const recoveryRouteMatches = options.expectedRecoveryRouteDecision === undefined
      || JSON.stringify(options.expectedRecoveryRouteDecision) === JSON.stringify(routeDecision);
    const recoveryAccountId = attempt === 0 && options.candidateAccountId && recoverySelectionMatches && recoveryRouteMatches
      ? options.candidateAccountId : undefined;
    const detourAgentId = options.detourAgentId || undefined;
    const useSubagentFamily = options.readOnlyAffinity === true && options.ignoreFamilyAffinity !== true;
    const routingOpts = options.readOnlyAffinity
      ? {
          readOnly: true,
          ...(options.allowFamilyAffinityBind ? { allowFamilyAffinityBind: true } : {}),
          ...(options.ignoreFamilyAffinity ? { ignoreFamilyAffinity: true } : {}),
          ...(options.recordDetour ? { recordDetour: true } : {}),
          ...(detourAgentId ? { detourAgentId } : {}),
          ...(options.estimatedPromptBytes !== undefined ? { estimatedPromptBytes: options.estimatedPromptBytes } : {}),
        }
      : {
          ...(options.ignoreFamilyAffinity ? { ignoreFamilyAffinity: true } : {}),
          ...(options.estimatedPromptBytes !== undefined ? { estimatedPromptBytes: options.estimatedPromptBytes } : {}),
        };
    const dispatchSelection = recoveryAccountId
      ? undefined
      : await routing.resolveAnthropicDispatchSelection(config, sessionKey, routeDecision, model, routingOpts);
    assertOwner();
    if (!routeIsCurrent(instance, config, model, routeDecision)) continue;
    const proposed: AnthropicAccountSelection = dispatchSelection
      ?? routing.resolveAnthropicAccountForSession(
        sessionKey, config, Date.now(), routeDecision, model,
        { readOnly: true, ...(useSubagentFamily ? (options.allowFamilyAffinityBind ? { allowFamilyAffinityBind: true } : {}) : { ignoreFamilyAffinity: true }) },
      );
    const accountId = recoveryAccountId ?? dispatchSelection!.accountId;
    if (!selection) continue;
    if (!routing.isAnthropicAccountAdmitted(accountId, { model, decision: routeDecision })) {
      throw new NativeOAuthSelectionChangedError();
    }
    const candidate = await routing.getAnthropicPoolAccessSnapshot(accountId);
    assertOwner();
    if (candidate.provider !== instance) throw new NativeOAuthSelectionChangedError();
    if (!routeIsCurrent(instance, config, model, routeDecision)) continue;
    // An already-bound conversation can use its own seat without changing the default for new sessions.
    const retainsAffinity = proposed.reason === "affinity" && proposed.accountId === accountId;
    const retriesSameAccount = recoveryAccountId !== undefined && recoveryAccountId === options.previousAccountId;
    // A recovery candidate other than the resolver's pick, or a pick that detours around a live binding,
    // is served without moving the session off its binding or fsyncing auth.json.
    const detours = routing.isAnthropicAccountPoolEnabled(config)
      && (proposed.detour === true
        || (recoveryAccountId !== undefined && accountId !== proposed.accountId
          && (options.readOnlyAffinity === true || (proposed.reason === "manual" && options.previousAccountId !== undefined)))
        || (proposed.reason === "affinity" && proposed.accountId !== accountId));
    const skipStoreCommit = options.readOnlyAffinity === true || retainsAffinity || retriesSameAccount || detours;
    const committed = skipStoreCommit ? selection : await commitOAuthAccountSelection(instance, candidate.accountId, {
      expectedSelection: selection,
      expectedCredentialGeneration: candidate.generation,
      requireUsableAccount: true,
      assertSelectionCurrent: assertAffinityCurrent,
    });
    assertOwner();
    if (committed) {
      if (skipStoreCommit) {
        const liveSelection = captureOAuthAccountSelection(instance);
        if (detours && (!liveSelection || liveSelection.accountId !== selection.accountId || liveSelection.revision !== selection.revision)) continue;
      }
      if (!routeIsCurrent(instance, config, model, routeDecision)
        || manualSelectionGeneration !== routing.captureAnthropicManualSelectionGeneration()) continue;
      if (!skipStoreCommit && !routing.commitAnthropicSelectionRouting(candidate.accountId, selection, committed, {
        config, sessionKey, model, routeDecision,
        reason: accountId === proposed.accountId ? proposed.reason : undefined,
        intent: detours ? "serve" : "place",
        ignoreFamilyAffinity: true,
        familyAffinityBind: proposed.familyAffinityBind === true,
        expectedCredentialGeneration: candidate.generation,
      })) continue;
      const row = getAccountCredentialWithStatus(instance, candidate.accountId);
      if (row && !row.paused && !row.needsReauth && row.credential.access === candidate.accessToken && credentialGeneration(row.credential) === candidate.generation) {
        const requiresAffinity = retainsAffinity || (retriesSameAccount && selection.accountId !== accountId);
        let { affinity: affinityMove, affinityReason } = describeAnthropicSelectionAffinity(proposed, candidate.accountId, Boolean(sessionKey));
        if (!sessionKey) {
          affinityMove = "unbound";
          affinityReason = "no_conversation";
        } else if (detours && affinityMove !== "detour") {
          affinityMove = "detour";
          if (affinityReason !== "quota_headroom" && affinityReason !== "quota_refusal" && affinityReason !== "unusable") {
            affinityReason = "transient";
          }
        }
        let poolMove: AnthropicPoolMove | undefined = proposed.poolMove && proposed.poolMove.fromAccountId !== candidate.accountId
          ? proposed.poolMove
          : undefined;
        let recordRecoveryDetourHome: string | undefined;
        let allowFamilyBind = proposed.familyAffinityBind === true;
        if (retriesSameAccount) {
          if (options.previousAffinityMove) affinityMove = options.previousAffinityMove;
          if (options.previousAffinityReason) affinityReason = options.previousAffinityReason;
          if (options.previousPoolMove) poolMove = options.previousPoolMove;
        } else if (recoveryAccountId !== undefined && options.previousAccountId && candidate.accountId !== options.previousAccountId) {
          const prevAdm = routing.anthropicAdmissionFor(options.previousAccountId, Date.now(), model);
          const outcome = classifyAnthropicRecoveryOutcome(prevAdm, options.recoveryStatus, options.recoveryHeaders);
          affinityMove = outcome.affinity;
          affinityReason = outcome.affinityReason;
          if (outcome.cause === "unusable") {
            poolMove = undefined;
            allowFamilyBind = false;
          } else {
            const fromAccountId = options.previousPoolMoveFromAccountId ?? options.previousAccountId;
            poolMove = fromAccountId !== candidate.accountId ? { fromAccountId, cause: outcome.cause } : undefined;
            const homeId = proposed.reason === "affinity" && proposed.accountId
              ? proposed.accountId
              : (proposed.poolMove?.fromAccountId ?? options.previousAccountId);
            const modelFamily = model !== undefined ? anthropicModelFamily(model) : undefined;
            const isFamilyQuotaRefusal = modelFamily !== undefined
              && (prevAdm.kind === "held" ? prevAdm.reason === "family"
                : modelFamily === "Fable" && options.recoveryHeaders !== undefined && classifyAnthropic429(options.recoveryHeaders) === "family-quota");
            if (detours && outcome.cause === "pool_transient_detour" && candidate.accountId !== homeId) {
              recordRecoveryDetourHome = homeId;
              allowFamilyBind = false;
            } else if (outcome.cause === "pool_usage_limit" && candidate.accountId === homeId) {
              allowFamilyBind = false;
            } else if (outcome.cause === "pool_usage_limit" && candidate.accountId !== homeId) {
              if (!allowFamilyBind && isFamilyQuotaRefusal && options.readOnlyAffinity && options.allowFamilyAffinityBind) {
                allowFamilyBind = true;
              }
              if (options.readOnlyAffinity && options.recordDetour && !(allowFamilyBind && model && options.allowFamilyAffinityBind)) {
                recordRecoveryDetourHome = homeId;
                allowFamilyBind = false;
              }
            }
          }
        }
        const binding: NativeOAuthBinding = { instance, routeTarget, selection: committed, snapshot: candidate, providerAccountUuid: row.credential.accountId, routeDecision, sessionKey, model, config, manualSelectionGeneration, affinityResetGeneration, affinityMove, affinityReason, ...(poolMove ? { poolMove } : {}), ...(requiresAffinity ? { requiresAffinity: true } : {}), ...(retriesSameAccount ? { sameAccountRetry: true } : {}), ...(useSubagentFamily ? { subagentFamily: true } : {}) };
        if (nativeOAuthBindingIsCurrent(binding)) {
          if (sessionKey) {
            if (skipStoreCommit && allowFamilyBind && model && (!options.readOnlyAffinity || options.allowFamilyAffinityBind)) {
              routing.bindAnthropicFamilyAffinity(sessionKey, model, candidate.accountId, Date.now());
            } else if ((!options.readOnlyAffinity || options.recordDetour) && recordRecoveryDetourHome && poolMove) {
              routing.recordAnthropicDetourOrigin(sessionKey, recordRecoveryDetourHome, candidate.accountId, poolMove.cause, model, undefined, detourAgentId);
            }
          }
          return binding;
        }
      }
      if (retriesSameAccount) throw new NativeOAuthSelectionChangedError();
    }
  }
  throw new NativeOAuthSelectionChangedError();
}

/**
 * Whether a binding may still be sent: a live pooled session affinity or the same committed
 * selection, plus the same usable credential generation. Checked before every physical send.
 */
export function nativeOAuthBindingIsCurrent(binding: NativeOAuthBinding): boolean {
  const { instance } = binding;
  const routing = anthropicRoutingFor(instance);
  try {
    if (nativeOAuthRouteTarget(instance, binding.config) !== binding.routeTarget) return false;
  } catch { return false; }
  if (binding.snapshot.provider !== instance) return false;
  if (binding.manualSelectionGeneration !== routing.captureAnthropicManualSelectionGeneration()
    || !routeIsCurrent(instance, binding.config, binding.model, binding.routeDecision)) return false;
  const selected = captureOAuthAccountSelection(instance);
  const row = getAccountCredentialWithStatus(instance, binding.snapshot.accountId);
  const sessionRoute = routing.isAnthropicAccountPoolEnabled(binding.config) && binding.sessionKey
    ? routing.resolveAnthropicAccountForSession(binding.sessionKey, binding.config, Date.now(), binding.routeDecision, binding.model, { readOnly: true, ...(!binding.subagentFamily ? { ignoreFamilyAffinity: true } : {}) }) : null;
  // Another conversation may move the automatic active pointer without revoking this
  // session's affinity. Manual selection clears affinity and precedes it in the selector.
  const selectionCurrent = sessionRoute?.reason === "affinity"
    && sessionRoute.accountId === binding.snapshot.accountId
    || (!binding.requiresAffinity && selected?.accountId === binding.selection.accountId && selected?.revision === binding.selection.revision);
  return selectionCurrent
    && !!row && !row.paused && !row.needsReauth && row.credential.expires > Date.now()
    && routing.isAnthropicAccountAdmitted(binding.snapshot.accountId, { model: binding.model, decision: binding.routeDecision })
    && row.credential.access === binding.snapshot.accessToken
    && credentialGeneration(row.credential) === binding.snapshot.generation
    && row.credential.accountId === binding.providerAccountUuid;
}

/** Map a `tool_use` block's wire name back to the caller's name; other blocks are untouched. */
function restoredBlock(block: unknown, names: ReadonlyMap<string, string>): unknown {
  if (!isRec(block) || block.type !== "tool_use" || typeof block.name !== "string") return block;
  const original = names.get(block.name);
  return original === undefined ? block : { ...block, name: original };
}

/** A Messages result with renamed `tool_use` names mapped back. Returns the input when unchanged. */
export function restoreOAuthToolNamesInMessage(message: Rec, names: ReadonlyMap<string, string>): Rec {
  if (names.size === 0 || !Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map(block => restoredBlock(block, names)) };
}

/** The upstream Messages stream with renamed `tool_use` names mapped back in `content_block_start`. */
export function restoreOAuthToolNamesInSse(
  body: ReadableStream<Uint8Array>,
  names: ReadonlyMap<string, string>,
  translatorBudget: TranslatorBudget,
): ReadableStream<Uint8Array> {
  if (names.size === 0) return body;
  return relaySseWithPayloadRewrite(body, (payload) => {
    if (!payload.includes("content_block_start")) return payload;
    let parsed: unknown;
    try { parsed = JSON.parse(payload); } catch { return payload; }
    if (!isRec(parsed) || parsed.type !== "content_block_start") return payload;
    const restored = restoredBlock(parsed.content_block, names);
    return restored === parsed.content_block ? payload : JSON.stringify({ ...parsed, content_block: restored });
  }, translatorBudget);
}
