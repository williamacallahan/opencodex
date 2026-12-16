import type { BudgetDenial } from "../../lib/request-execution-budget";
import type { RequestLogContext } from "../request-log";
import type { ComboStreamPreflightResult } from "./combo-stream-preflight";
import { codexWsWrapperStatus, type CodexWsStageRecord, type CodexWsTerminalEvent } from "./codex-ws-wire";

interface ComboAttemptEvidence {
  preflight: ComboStreamPreflightResult["kind"] | "skipped" | "not-applicable" | "threw" | "cancelled";
  hopBlockedBy?: BudgetDenial | "caller-cancelled" | "fallback-policy" | "continuation-owner"
    | "child-send-budget" | "cooldown-retry-withheld" | "hard-stop" | "non-replayable" | "replacement-spent"
    | "stored-pool-replay-spent" | "failure-policy" | "replay-incompatible" | "no-selectable-target";
}

const byAttempt = new WeakMap<object, ComboAttemptEvidence>();

/** Combo decisions are request-local evidence, not historical budget or replay authority. */
export function beginComboAttemptEvidence(attempt: NonNullable<RequestLogContext["activeAttempt"]>): ComboAttemptEvidence {
  const evidence: ComboAttemptEvidence = { preflight: "skipped" };
  byAttempt.set(attempt, evidence);
  return evidence;
}

export function comboAttemptWarningSuffix(attempt: object): string {
  const evidence = byAttempt.get(attempt);
  if (!evidence) return "";
  return ` combo_preflight=${evidence.preflight}${evidence.hopBlockedBy ? ` combo_hop_blocked=${evidence.hopBlockedBy}` : ""}`;
}

export const PRE_OUTPUT_CONTROL_EVENTS = new Set([
  "response.created",
  "response.in_progress",
  "response.queued",
  "response.heartbeat",
]);

const PRE_OUTPUT_EVENT_FIELDS = new Set([
  "type", "response", "sequence_number", "replayUnsafe", "error", "last_error",
  "incomplete_details", "status", "output", "item", "delta", "content", "message", "code",
]);

// These are response identity and request-configuration fields, not output carriers.
// Unknown snapshot extensions commit the original instead of guessing whether they hide output.
const PRE_OUTPUT_SNAPSHOT_FIELDS = new Set([
  "id", "object", "created_at", "completed_at", "status", "model", "output", "error", "last_error",
  "incomplete_details", "usage", "background", "instructions", "max_output_tokens", "max_tool_calls",
  "metadata", "parallel_tool_calls", "previous_response_id", "prompt", "prompt_cache_key",
  "prompt_cache_retention", "reasoning", "safety_identifier", "service_tier", "store", "temperature",
  "text", "tool_choice", "tools", "top_p", "top_logprobs", "truncation", "user", "end_turn", "replayUnsafe",
]);

const PRE_OUTPUT_STRING_FIELDS = [
  "id", "object", "model", "prompt_cache_key", "prompt_cache_retention", "safety_identifier",
  "service_tier", "truncation", "user",
] as const;
const PRE_OUTPUT_NUMBER_FIELDS = ["created_at", "max_output_tokens", "max_tool_calls", "temperature", "top_p", "top_logprobs"] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function recordWithOnly(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every(key => fields.includes(key));
}

function safeSnapshotTools(value: unknown, budget: { remaining: number }, allowWebSearch = false, depth = 0): boolean {
  if (!Array.isArray(value) || depth > 4) return false;
  return value.every(tool => {
    if (--budget.remaining < 0 || !isRecord(tool)) return false;
    if (allowWebSearch && depth === 0 && tool.type === "web_search") {
      return recordWithOnly(tool, ["type"]);
    }
    if (tool.type === "function") {
      return recordWithOnly(tool, ["type", "name", "description", "parameters", "strict"])
        && typeof tool.name === "string"
        && (tool.description == null || typeof tool.description === "string")
        && (tool.parameters == null || isRecord(tool.parameters))
        && (tool.strict == null || typeof tool.strict === "boolean");
    }
    if (tool.type === "custom") {
      if (!recordWithOnly(tool, ["type", "name", "description", "format"])
        || typeof tool.name !== "string"
        || (tool.description != null && typeof tool.description !== "string")) return false;
      if (tool.format == null) return true;
      return recordWithOnly(tool.format, ["type", "syntax", "definition"])
        && (tool.format.type === "text" || tool.format.type === "grammar")
        && (tool.format.syntax == null || typeof tool.format.syntax === "string")
        && (tool.format.definition == null || typeof tool.format.definition === "string");
    }
    if (tool.type === "tool_search") {
      return recordWithOnly(tool, ["type", "execution", "description"])
        && tool.execution === "client" && (tool.description == null || typeof tool.description === "string");
    }
    return tool.type === "namespace" && recordWithOnly(tool, ["type", "name", "description", "tools"])
      && typeof tool.name === "string" && (tool.description == null || typeof tool.description === "string")
      && safeSnapshotTools(tool.tools, budget, allowWebSearch, depth + 1);
  });
}

export function safeSnapshotUsage(value: unknown): boolean {
  if (!recordWithOnly(value, ["input_tokens", "output_tokens", "total_tokens", "input_tokens_details", "output_tokens_details"])) return false;
  for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
    if (value[key] != null && !(typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0)) return false;
  }
  for (const [key, fields] of [
    ["input_tokens_details", ["cached_tokens"]],
    ["output_tokens_details", ["reasoning_tokens"]],
  ] as const) {
    const detail = value[key];
    if (detail != null && (!recordWithOnly(detail, fields)
      || Object.values(detail).some(count => !(typeof count === "number" && Number.isFinite(count) && count >= 0)))) return false;
  }
  return true;
}

export function snapshotMetadataIsSafe(snapshot: Record<string, unknown>, allowWebSearch = false): boolean {
  if (Object.keys(snapshot).some(key => !PRE_OUTPUT_SNAPSHOT_FIELDS.has(key))) return false;
  if (PRE_OUTPUT_STRING_FIELDS.some(key => snapshot[key] != null && typeof snapshot[key] !== "string")) return false;
  if (snapshot.object != null && snapshot.object !== "response") return false;
  if (PRE_OUTPUT_NUMBER_FIELDS.some(key => snapshot[key] != null
    && !(typeof snapshot[key] === "number" && Number.isFinite(snapshot[key])))) return false;
  if (snapshot.parallel_tool_calls != null && typeof snapshot.parallel_tool_calls !== "boolean") return false;
  if (snapshot.tools != null && !safeSnapshotTools(snapshot.tools, { remaining: 4096 }, allowWebSearch)) return false;
  if (snapshot.instructions != null && typeof snapshot.instructions !== "string") return false;
  if (snapshot.prompt != null) {
    if (!recordWithOnly(snapshot.prompt, ["id", "version", "variables"])
      || typeof snapshot.prompt.id !== "string"
      || (snapshot.prompt.version != null && typeof snapshot.prompt.version !== "string")
      || (snapshot.prompt.variables != null && (!isRecord(snapshot.prompt.variables)
        || Object.values(snapshot.prompt.variables).some(value => typeof value !== "string")))) return false;
  }
  if (typeof snapshot.tool_choice === "string" && !["none", "auto", "required"].includes(snapshot.tool_choice)) return false;
  if (snapshot.tool_choice != null && typeof snapshot.tool_choice !== "string") {
    if (!recordWithOnly(snapshot.tool_choice, ["type", "name", "namespace", "function"])
      || typeof snapshot.tool_choice.type !== "string" || !["function", "custom", "tool_search"].includes(snapshot.tool_choice.type)
      || (snapshot.tool_choice.name != null && typeof snapshot.tool_choice.name !== "string")
      || (snapshot.tool_choice.namespace != null && typeof snapshot.tool_choice.namespace !== "string")) return false;
    const selected = snapshot.tool_choice.function;
    if (selected != null && (!recordWithOnly(selected, ["name"]) || typeof selected.name !== "string")) return false;
  }
  if (snapshot.usage != null && !safeSnapshotUsage(snapshot.usage)) return false;
  if (snapshot.metadata != null && (!isRecord(snapshot.metadata)
    || Object.values(snapshot.metadata).some(value => typeof value !== "string"))) return false;
  if (snapshot.reasoning != null) {
    if (!recordWithOnly(snapshot.reasoning, ["effort", "summary", "generate_summary"])
      || Object.values(snapshot.reasoning).some(value => value != null && typeof value !== "string")) return false;
    if (snapshot.reasoning.effort != null
      && !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(snapshot.reasoning.effort))) return false;
    if ([snapshot.reasoning.summary, snapshot.reasoning.generate_summary].some(value => value != null
      && !["auto", "concise", "detailed"].includes(String(value)))) return false;
  }
  if (snapshot.text != null) {
    if (!recordWithOnly(snapshot.text, ["format", "verbosity"])
      || (snapshot.text.verbosity != null && typeof snapshot.text.verbosity !== "string")) return false;
    const format = snapshot.text.format;
    if (format != null && (!recordWithOnly(format, ["type", "name", "description", "schema", "strict"])
      || typeof format.type !== "string" || !["text", "json_object", "json_schema"].includes(format.type)
      || (format.name != null && typeof format.name !== "string")
      || (format.description != null && typeof format.description !== "string")
      || (format.schema != null && !isRecord(format.schema))
      || (format.strict != null && typeof format.strict !== "boolean"))) return false;
  }
  return true;
}

export function emptyComboLifecycle(event: Record<string, unknown>, allowWebSearch = false): boolean {
  const conflictingStatus = (status: unknown) => status != null && status !== "queued" && status !== "in_progress";
  if (Object.keys(event).some(key => !PRE_OUTPUT_EVENT_FIELDS.has(key))) return false;
  if (Object.hasOwn(event, "replayUnsafe") && event.replayUnsafe !== false) return false;
  if (event.sequence_number !== undefined && !(typeof event.sequence_number === "number"
    && Number.isSafeInteger(event.sequence_number) && event.sequence_number >= 0)) return false;
  if (event.error != null || event.last_error != null || event.incomplete_details != null
    || event.item != null || event.delta != null || event.content != null
    || event.message != null || event.code != null || conflictingStatus(event.status)) return false;
  if (event.output !== undefined && (!Array.isArray(event.output) || event.output.length > 0)) return false;
  const response = event.response;
  if (response != null && (typeof response !== "object" || Array.isArray(response))) return false;
  if (response && typeof response === "object" && !Array.isArray(response)) {
    const snapshot = response as Record<string, unknown>;
    if (!snapshotMetadataIsSafe(snapshot, allowWebSearch)) return false;
    if (snapshot.output !== undefined && (!Array.isArray(snapshot.output) || snapshot.output.length > 0)) return false;
    if (Object.hasOwn(snapshot, "replayUnsafe") && snapshot.replayUnsafe !== false) return false;
    if (snapshot.error != null || snapshot.last_error != null || snapshot.incomplete_details != null
      || conflictingStatus(snapshot.status)) return false;
    if (snapshot.completed_at != null || (snapshot.end_turn != null && snapshot.end_turn !== false)
      || (snapshot.background != null && snapshot.background !== false)
      || (snapshot.store != null && snapshot.store !== false) || snapshot.previous_response_id != null) return false;
  }
  return true;
}

export const MAX_COMBO_WS_OBSERVED_FRAMES = 32;
export type ComboWsOpener = "empty_reasoning_item" | "hosted_web_search_declaration";

type FailureTerminal = Extract<CodexWsTerminalEvent, "error" | "response.failed" | "response.incomplete">;
type Prefix = { kind: "prelude" } | { kind: "opener"; opener: ComboWsOpener }
  | { kind: "terminal"; opener: ComboWsOpener; terminal: FailureTerminal } | { kind: "excluded" };

const byStage = new WeakMap<CodexWsStageRecord, NativeComboWsEvidence>();
const selectedByContext = new WeakMap<RequestLogContext, NativeComboWsEvidence>();

function declaresWebSearch(declaration: unknown): boolean {
  return recordWithOnly(declaration, ["type"]) && declaration.type === "web_search";
}

// The client-side observer supplies only a category. The original exchange must prove its shape.
export function comboWsOpener(payload: unknown): ComboWsOpener | undefined {
  if (!isRecord(payload)) return undefined;
  if (payload.type === "response.output_item.added" && isRecord(payload.item) && payload.item.type === "reasoning") {
    return "empty_reasoning_item";
  }
  if (payload.type === "response.in_progress" && isRecord(payload.response) && Array.isArray(payload.response.tools)
    && payload.response.tools.length <= 4096 && payload.response.tools.some(declaresWebSearch)) {
    return "hosted_web_search_declaration";
  }
  return undefined;
}

function emptyArray(candidate: unknown): boolean {
  return Array.isArray(candidate) && candidate.length === 0;
}

function reportsNoOutput(snapshot: Record<string, unknown>): boolean {
  const usage = snapshot.usage;
  if (usage == null) return true;
  return isRecord(usage) && safeSnapshotUsage(usage)
    && (usage.output_tokens == null || usage.output_tokens === 0)
    && (!isRecord(usage.output_tokens_details) || (usage.output_tokens_details.reasoning_tokens ?? 0) === 0)
    && (usage.total_tokens == null || usage.total_tokens === (usage.input_tokens ?? 0));
}

function isEmptyReasoningItem(frame: Record<string, unknown>): boolean {
  const item = frame.item;
  return recordWithOnly(frame, ["type", "item", "output_index", "response_id", "sequence_number"])
    && (frame.output_index === undefined || frame.output_index === 0)
    && recordWithOnly(item, ["type", "id", "status", "summary", "content", "encrypted_content"])
    && item.type === "reasoning" && typeof item.id === "string" && item.id.length > 0
    && (item.status === undefined || item.status === "in_progress") && item.encrypted_content == null
    && (item.summary === undefined || emptyArray(item.summary))
    && (item.content === undefined || emptyArray(item.content));
}

function matchesEmptyFailure(frame: Record<string, unknown>): FailureTerminal | undefined {
  const errorFields = ["type", "code", "message", "param"];
  const safeError = (error: unknown): error is Record<string, unknown> => recordWithOnly(error, errorFields)
    && Object.values(error).every(field => field == null || typeof field === "string");
  if (frame.type === "error") {
    const flat = !Object.hasOwn(frame, "error");
    if (!recordWithOnly(frame, flat
      ? ["type", "code", "message", "param", "status", "status_code", "response_id", "sequence_number"]
      : ["type", "error", "status", "status_code", "response_id", "sequence_number"])
      || ((Object.hasOwn(frame, "status") || Object.hasOwn(frame, "status_code")) && codexWsWrapperStatus(frame) !== 503)) {
      return undefined;
    }
    if (flat) {
      if (![frame.code, frame.message, frame.param].every(field => field == null || typeof field === "string")) return undefined;
      return frame.code === "server_is_overloaded" || frame.code === "overloaded_error" ? "error" : undefined;
    }
    if (!safeError(frame.error)) return undefined;
    const { code, type } = frame.error;
    return code === "server_is_overloaded" || code === "overloaded_error"
      || (code == null && type === "overloaded_error") ? "error" : undefined;
  }
  if (frame.type !== "response.failed" && frame.type !== "response.incomplete") return undefined;
  const snapshot = frame.response;
  if (!recordWithOnly(frame, ["type", "response", "response_id", "sequence_number"])
    || !isRecord(snapshot) || !emptyArray(snapshot.output)
    || !snapshotMetadataIsSafe(snapshot, true) || !reportsNoOutput(snapshot)
    || (snapshot.replayUnsafe != null && snapshot.replayUnsafe !== false)
    || (snapshot.background != null && snapshot.background !== false) || snapshot.last_error != null) return undefined;
  if (frame.type === "response.failed") {
    return snapshot.status === "failed" && safeError(snapshot.error) && snapshot.incomplete_details == null
      ? "response.failed" : undefined;
  }
  const details = snapshot.incomplete_details;
  return snapshot.status === "incomplete" && snapshot.error == null
    && (details == null || (recordWithOnly(details, ["reason", "retryable"])
      && (details.retryable === undefined || typeof details.retryable === "boolean") && details.reason === "max_output_tokens"))
    ? "response.incomplete" : undefined;
}

/** One native exchange; no payload, IDs, sizes or open strings survive an observation. */
export class NativeComboWsEvidence {
  private prefix: Prefix = { kind: "prelude" };
  private semanticCommit: ComboWsOpener | undefined;

  bind(stage: CodexWsStageRecord): void { byStage.set(stage, this); }

  observe(frame: Record<string, unknown>, unchangedControl: boolean, completePrefix: boolean): void {
    if (this.prefix.kind === "excluded" || this.prefix.kind === "terminal") return;
    try { this.inspect(frame, unchangedControl, completePrefix); }
    catch { this.prefix = { kind: "excluded" }; } // Diagnostics must not interrupt WebSocket settlement.
  }

  private inspect(frame: Record<string, unknown>, unchangedControl: boolean, completePrefix: boolean): void {
    if (completePrefix && (frame.sequence_number === undefined || (typeof frame.sequence_number === "number"
      && Number.isSafeInteger(frame.sequence_number) && frame.sequence_number >= 0))) {
      if (unchangedControl) return;
      const snapshot = frame.response;
      if (typeof frame.type === "string" && PRE_OUTPUT_CONTROL_EVENTS.has(frame.type)
        && (snapshot == null || (isRecord(snapshot) && reportsNoOutput(snapshot)))) {
        if (emptyComboLifecycle(frame)) return;
        if (this.prefix.kind === "prelude" && comboWsOpener(frame) === "hosted_web_search_declaration"
          && emptyComboLifecycle(frame, true)) {
          this.prefix = { kind: "opener", opener: "hosted_web_search_declaration" };
          return;
        }
      }
      if (this.prefix.kind === "prelude" && frame.type === "response.output_item.added" && isEmptyReasoningItem(frame)) {
        this.prefix = { kind: "opener", opener: "empty_reasoning_item" };
        return;
      }
      if (this.prefix.kind === "opener") {
        const terminal = matchesEmptyFailure(frame);
        if (terminal) {
          this.prefix = { kind: "terminal", opener: this.prefix.opener, terminal };
          return;
        }
      }
    }
    this.prefix = { kind: "excluded" };
  }

  commit(opener: ComboWsOpener): void { this.semanticCommit ??= opener; }

  warningSuffix(stage: CodexWsStageRecord): string {
    const { prefix } = this;
    // Only successfully enqueued frames reach observe(). Request size is also present on a genuine error terminal.
    if (prefix.kind !== "terminal" || prefix.opener !== this.semanticCommit || prefix.terminal !== stage.terminalEvent) return "";
    const event = prefix.opener === "empty_reasoning_item" ? "response.output_item.added" : "response.in_progress";
    const item = prefix.opener === "empty_reasoning_item" ? "reasoning" : "none";
    return ` ws_commit_event=${event} ws_commit_item=${item} ws_commit_reason=${prefix.opener} ws_terminal_event=${prefix.terminal}`;
  }
}

/** Bind preflight to the stage of the response selected for delivery, not the last response inspected. */
export function selectComboWsEvidence(logCtx: RequestLogContext, stage: CodexWsStageRecord | undefined): void {
  const evidence = stage && stage === logCtx.activeAttempt?.codexWsStage ? byStage.get(stage) : undefined;
  if (evidence) selectedByContext.set(logCtx, evidence);
}

export function selectedComboWsEvidence(logCtx: RequestLogContext): NativeComboWsEvidence | undefined {
  return selectedByContext.get(logCtx);
}

export function comboWsWarningSuffix(stage: CodexWsStageRecord | undefined): string {
  return stage ? byStage.get(stage)?.warningSuffix(stage) ?? "" : "";
}
