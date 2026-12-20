import type { OcxConfig } from "../types";
import {
  NATIVE_GPT6_ASTRA_MODEL,
  NATIVE_GPT6_LUNA_MODEL,
  NATIVE_GPT6_SOL_MODEL,
  NATIVE_GPT61_SOL_MODEL,
} from "../codex/catalog/native-models";

export const SUBAGENT_MODELS_VERSION = 4;

// Roster choices, not built-in catalog entries: discovery supplies their native metadata.
const GPT63_ASTRA = "gpt-6.3-astra";
const GPT62_SOL = "gpt-6.2-sol";
export const DEFAULT_SUBAGENT_MODELS = [GPT63_ASTRA, GPT62_SOL, NATIVE_GPT6_LUNA_MODEL];

/** Bare native families the version-2 upgrade removes from a roster. */
const RETIRED_ROSTER_FAMILY = /^gpt-5\.[56](?:-|$)/;
/** Retired rows whose GPT-6 successor takes their place. */
const ROSTER_SUCCESSORS: ReadonlyMap<string, string> = new Map([
  ["gpt-5.6-sol", NATIVE_GPT6_SOL_MODEL],
  ["gpt-5.6-luna", NATIVE_GPT6_LUNA_MODEL],
]);
const SUCCESSOR_IDS = new Set(ROSTER_SUCCESSORS.values());

/**
 * Replace Sol/Luna with their GPT-6 rows and drop every other bare 5.5/5.6 id, in place order.
 * Ids with a "/" name a routed or account-qualified target and keep their exact spelling.
 * A list that only held retired rows receives the defaults instead of becoming empty.
 */
function upgradeRetiredRosterRows(models: readonly string[]): string[] {
  const upgraded: string[] = [];
  for (const model of models) {
    const next = model.includes("/")
      ? model
      : ROSTER_SUCCESSORS.get(model) ?? (RETIRED_ROSTER_FAMILY.test(model) ? null : model);
    if (next === null || (SUCCESSOR_IDS.has(next) && upgraded.includes(next))) continue;
    upgraded.push(next);
  }
  return upgraded.length === 0 && models.length > 0 ? [...DEFAULT_SUBAGENT_MODELS] : upgraded;
}

// Version 4 supersedes the version-3 Sol upgrade. Exact matches leave qualified ids alone.
const ROSTER_V4_REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  [NATIVE_GPT6_ASTRA_MODEL, GPT63_ASTRA],
  [NATIVE_GPT6_SOL_MODEL, GPT62_SOL],
  [NATIVE_GPT61_SOL_MODEL, GPT62_SOL],
]);

/** One-time upgrades; later user edits (including removing Astra) remain authoritative. */
export function migrateSubagentModels(config: OcxConfig): boolean {
  const version = config.subagentModelsVersion ?? 0;
  if (version >= SUBAGENT_MODELS_VERSION) return false;
  if (version < 1) {
    if (config.subagentModels === undefined) {
      config.subagentModels = [...DEFAULT_SUBAGENT_MODELS];
    } else {
      const withoutOldAstra = config.subagentModels.filter(model => model !== NATIVE_GPT6_ASTRA_MODEL);
      const retained = [...new Set([GPT63_ASTRA, ...withoutOldAstra])].slice(0, 5);
      // Cap first: do not rescue a fifth old choice. Retained 5.5 belongs at the bottom.
      config.subagentModels = retained.filter(model => model !== "gpt-5.5");
      if (retained.includes("gpt-5.5")) config.subagentModels.push("gpt-5.5");
    }
  }
  if (version < 2 && config.subagentModels !== undefined) {
    config.subagentModels = upgradeRetiredRosterRows(config.subagentModels);
  }
  if (config.subagentModels !== undefined) {
    const upgraded: string[] = [];
    const seen = new Set<string>();
    for (const model of config.subagentModels) {
      const next = ROSTER_V4_REPLACEMENTS.get(model) ?? model;
      // Preserve version 3's broader deduplication only for rosters that haven't run it.
      if (version < 3 || next === GPT63_ASTRA || next === GPT62_SOL) {
        if (seen.has(next)) continue;
        seen.add(next);
      }
      upgraded.push(next);
    }
    config.subagentModels = upgraded;
  }
  config.subagentModelsVersion = SUBAGENT_MODELS_VERSION;
  return true;
}

export const SAFE_AGENT_MODEL_ID = /^[a-z0-9][a-z0-9._:/@+\[\]~-]*$/i;

export function isSubagentModelEntry(value: unknown): value is string {
  return typeof value === "string" && SAFE_AGENT_MODEL_ID.test(value);
}

export function rawSubagentModelForce(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const cc = (value as Record<string, unknown>).claudeCode;
  return cc && typeof cc === "object" && !Array.isArray(cc) ? (cc as Record<string, unknown>).subagentModelForce : undefined;
}
