import { isAllowedToolChoice, toolChoiceToolPredicate, type OcxParsedRequest } from "../types";
import { rejectsForcedToolChoice } from "./anthropic-model-contract";

/** The named choice a model that rejects forced tool use turns into a narrowed catalog instead. */
function narrowingToolName(parsed: OcxParsedRequest): string | undefined {
  const choice = parsed.options.toolChoice;
  return rejectsForcedToolChoice(parsed.modelId) && typeof choice === "object" && choice !== null && "name" in choice
    ? choice.name : undefined;
}

/** The catalog actually advertised on the wire, independently of whether calling it is enabled. */
export function anthropicDeclaredTools(parsed: OcxParsedRequest) {
  const tools = parsed.context.tools ?? [];
  const choice = parsed.options.toolChoice;
  return isAllowedToolChoice(choice) || narrowingToolName(parsed) !== undefined
    ? tools.filter(toolChoiceToolPredicate(choice, tools)) : tools;
}

/** The Claude client's hosted tools under the same narrowing, so none rides beside a named choice. */
export function anthropicDeclaredServerTools(parsed: OcxParsedRequest): readonly Record<string, unknown>[] | undefined {
  const name = narrowingToolName(parsed);
  return name === undefined ? parsed._anthropicServerTools : parsed._anthropicServerTools?.filter(tool => tool.name === name);
}
