import { declaresIndependentChatReasoningControls } from "./reasoning-wire";
import { isCanonicalOpenRouterTarget } from "../../providers/openrouter-routing";
import { resolveReasoningCapabilities } from "../../providers/reasoning-capabilities";
import { modelInList, type OcxProviderConfig } from "../../types";

type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const DASHSCOPE_HOSTS = new Set([
  "dashscope.aliyuncs.com",
  "dashscope-intl.aliyuncs.com",
  "dashscope-us.aliyuncs.com",
  "coding.dashscope.aliyuncs.com",
  "coding-intl.dashscope.aliyuncs.com",
]);

const OPENROUTER_ALIBABA_EXPLICIT_CACHE_MODELS = new Set([
  "deepseek/deepseek-v3.2",
  "qwen/qwen3-max",
  "qwen/qwen-plus",
  "qwen/qwen3.6-plus",
  "qwen/qwen3-coder-plus",
  "qwen/qwen3-coder-flash",
]);

const SNAPSHOT_DATE_SUFFIX_RE = /-\d{2}-\d{2}(?:$|:)/;
const CONTROL_CHAR_RE = /[\r\n\0]/;

function parsedHttpsUrl(baseUrl: string | undefined): URL | null {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  try {
    const url = new URL(baseUrl);
    return url.protocol === "https:" && url.port === "" ? url : null;
  } catch {
    return null;
  }
}

export function isCanonicalOpenRouterUrl(baseUrl: string | undefined): boolean {
  return typeof baseUrl === "string" && isCanonicalOpenRouterTarget(baseUrl);
}

export function isCanonicalDashScopeUrl(baseUrl: string | undefined): boolean {
  const url = parsedHttpsUrl(baseUrl);
  return url !== null && url.protocol === "https:" && url.port === "" && DASHSCOPE_HOSTS.has(url.hostname.toLowerCase());
}

export function isCanonicalMorphUrl(baseUrl: string | undefined): boolean {
  const url = parsedHttpsUrl(baseUrl);
  return url !== null && url.protocol === "https:" && url.port === "" && url.hostname.toLowerCase() === "api.morphllm.com";
}

export function isCanonicalZaiUrl(baseUrl: string | undefined): boolean {
  const url = parsedHttpsUrl(baseUrl);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return host === "api.z.ai" || host.endsWith(".z.ai");
}

export function isCanonicalCerebrasUrl(baseUrl: string | undefined): boolean {
  const url = parsedHttpsUrl(baseUrl);
  return url !== null && url.protocol === "https:" && url.port === "" && url.hostname.toLowerCase() === "api.cerebras.ai";
}

export function sanitizeSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  return trimmed.slice(0, 256);
}

export function needsOpenRouterInjectedCacheBreakpoints(modelId: string): boolean {
  const slug = modelId.trim().toLowerCase().replace(/:.*$/, "");
  if (slug.startsWith("google/")) return false;
  if (slug.startsWith("anthropic/")) return true;
  if (SNAPSHOT_DATE_SUFFIX_RE.test(modelId.trim())) return false;
  return OPENROUTER_ALIBABA_EXPLICIT_CACHE_MODELS.has(slug);
}

function hasAnyMessageCacheControl(messages: readonly unknown[]): boolean {
  for (const msg of messages) {
    if (!isRec(msg) || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (isRec(part) && part.cache_control !== undefined) return true;
    }
  }
  return false;
}

function stripMessageCacheControls(messages: readonly unknown[]): unknown[] {
  let changed = false;
  const next = messages.map(msg => {
    if (!isRec(msg) || !Array.isArray(msg.content)) return msg;
    let partsChanged = false;
    const nextParts = msg.content.map(part => {
      if (!isRec(part) || !Object.hasOwn(part, "cache_control")) return part;
      partsChanged = true;
      const { cache_control: _dropped, ...rest } = part;
      return rest;
    });
    if (!partsChanged) return msg;
    changed = true;
    return { ...msg, content: nextParts };
  });
  return changed ? next : (messages as unknown[]);
}

function markLastTextPartEphemeral(message: unknown): unknown {
  if (!isRec(message)) return message;
  const cc = { type: "ephemeral" };
  if (typeof message.content === "string" && message.content.length > 0) {
    return { ...message, content: [{ type: "text", text: message.content, cache_control: cc }] };
  }
  if (!Array.isArray(message.content)) return message;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const part = message.content[i];
    if (isRec(part) && part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      const nextParts = [...message.content];
      nextParts[i] = { ...part, cache_control: cc };
      return { ...message, content: nextParts };
    }
  }
  return message;
}

/**
 * Enforce provider prompt-cache breakpoint policy on outbound Chat messages:
 * - Strip message-level `cache_control` on OpenRouter `google/*` routes to avoid 2x double-counting (#460).
 * - Inject explicit `{ type: "ephemeral" }` breakpoints on OpenRouter Anthropic/Alibaba explicit-cache
 *   models and canonical DashScope endpoints when the caller supplied no message breakpoint yet.
 */
export function applyChatCacheControlBreakpoints(
  messages: unknown,
  provider: Pick<OcxProviderConfig, "baseUrl">,
  modelId: string,
): unknown {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const isOpenRouter = isCanonicalOpenRouterUrl(provider.baseUrl);
  const slug = modelId.trim().toLowerCase();
  if (isOpenRouter && slug.startsWith("google/")) {
    return stripMessageCacheControls(messages);
  }
  const injectForOpenRouter = isOpenRouter && needsOpenRouterInjectedCacheBreakpoints(modelId);
  const injectForDashScope = isCanonicalDashScopeUrl(provider.baseUrl);
  if (!injectForOpenRouter && !injectForDashScope) return messages;
  if (hasAnyMessageCacheControl(messages)) return messages;

  let systemIdx = -1;
  let userIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isRec(msg)) continue;
    if (msg.role === "system" || msg.role === "developer") systemIdx = i;
    else if (msg.role === "user") userIdx = i;
  }
  if (systemIdx < 0 && userIdx < 0) return messages;

  const out = [...messages];
  if (systemIdx >= 0) out[systemIdx] = markLastTextPartEphemeral(out[systemIdx]);
  if (userIdx >= 0 && userIdx !== systemIdx) out[userIdx] = markLastTextPartEphemeral(out[userIdx]);
  return out;
}

export function applyZaiPreservedThinking(
  body: Record<string, unknown>,
  baseUrl: string | undefined,
): void {
  if (!isCanonicalZaiUrl(baseUrl) || !isRec(body.thinking)) return;
  const type = body.thinking.type;
  if ((type === "enabled" || type === "adaptive") && body.thinking.clear_thinking === undefined) {
    body.thinking = { ...body.thinking, clear_thinking: false };
  }
}

export function applyOpenRouterAutoRequireParameters(
  body: Record<string, unknown>,
  baseUrl: string | undefined,
  configuredRequireParameters: boolean | undefined,
): void {
  if (!isCanonicalOpenRouterUrl(baseUrl) || body.parallel_tool_calls !== false) return;
  if (configuredRequireParameters === false) return;
  const existing = isRec(body.provider) ? body.provider : {};
  if (existing.require_parameters === undefined) {
    body.provider = { ...existing, require_parameters: true };
  }
}

export function applyMorphSessionAffinity(
  body: Record<string, unknown>,
  headers: Record<string, string>,
  baseUrl: string | undefined,
  candidateKeys: readonly unknown[],
): void {
  if (!isCanonicalMorphUrl(baseUrl)) return;
  delete body.prompt_cache_key;
  const hasHeader = Object.keys(headers).some(k => k.toLowerCase() === "x-session-id");
  if (hasHeader) return;
  for (const candidate of candidateKeys) {
    const clean = sanitizeSessionId(candidate);
    if (clean) {
      headers["x-session-id"] = clean;
      return;
    }
  }
}

export function dashScopeWireControlPermissions(options: {
  provider: OcxProviderConfig;
  modelId: string | undefined;
  hasTools: boolean;
  reasoningDisabled: boolean;
  body: Record<string, unknown>;
}): { allowToggle: boolean; allowBudget: boolean } {
  const { provider, modelId, hasTools, reasoningDisabled, body } = options;
  if (reasoningDisabled || body.thinking !== undefined) return { allowToggle: false, allowBudget: false };
  if (modelId === undefined) return { allowToggle: true, allowBudget: true };
  const capabilities = resolveReasoningCapabilities(provider, modelId);
  const toolsOmitEffort = hasTools && modelInList(provider.omitReasoningEffortWithToolsModels, modelId);
  const suppressToggleForTools = toolsOmitEffort && !declaresIndependentChatReasoningControls(provider, modelId);
  return {
    allowToggle: !suppressToggleForTools && capabilities.supportsThinkingToggle !== false,
    allowBudget: !toolsOmitEffort && capabilities.supportsReasoningEffort !== false,
  };
}

export function applyProviderChatWireControls(options: {
  provider: OcxProviderConfig;
  modelId?: string;
  hasTools?: boolean;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  incomingHeaders?: Headers;
  promptCacheKey?: unknown;
  thinkingEnabled?: boolean;
  requestedEffort?: string;
  reasoningDisabled: boolean;
  requireParameters?: boolean;
}): void {
  const {
    provider, modelId, hasTools = false, body, headers, incomingHeaders, promptCacheKey,
    thinkingEnabled, requestedEffort, reasoningDisabled, requireParameters,
  } = options;
  if (isCanonicalOpenRouterUrl(provider.baseUrl)) {
    const sessionId = sanitizeSessionId(incomingHeaders?.get("x-session-id"))
      ?? sanitizeSessionId(promptCacheKey);
    if (sessionId !== undefined) body.session_id = sessionId;
  }
  const { allowToggle } = dashScopeWireControlPermissions({
    provider, modelId, hasTools, reasoningDisabled, body,
  });
  if (isCanonicalDashScopeUrl(provider.baseUrl) && allowToggle && body.thinking_budget === undefined) {
    if (thinkingEnabled !== undefined) body.enable_thinking = thinkingEnabled;
    else if (requestedEffort === "none") body.enable_thinking = false;
  }
  applyZaiPreservedThinking(body, provider.baseUrl);
  applyMorphSessionAffinity(body, headers, provider.baseUrl, [
    incomingHeaders?.get("x-session-id"),
    promptCacheKey,
  ]);
  applyOpenRouterAutoRequireParameters(body, provider.baseUrl, requireParameters);
}
