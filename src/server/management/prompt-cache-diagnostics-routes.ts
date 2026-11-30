import { jsonResponse } from "../auth-cors";
import { promptCacheBreakSnapshot } from "../prompt-cache-breaks";
import type { ManagementContext } from "./context";

export function handlePromptCacheDiagnosticsRoutes({ req, url, config }: ManagementContext): Response | null {
  if (req.method !== "GET" || url.pathname !== "/api/diagnostics/prompt-cache") return null;
  return jsonResponse(promptCacheBreakSnapshot(Date.now()), 200, req, config);
}
