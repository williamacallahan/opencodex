import { runClaudeAuthModeMigration } from "../../src/claude/auth-mode-migration";
import { saveConfig } from "../../src/config";
import { reconcileOAuthProviders } from "../../src/oauth";
import type { OcxConfig } from "../../src/types";
import { currentServerFixtureConfig } from "./current-server-fixture-config";

/** Publish a current Messages fixture once, rather than upgrading a legacy config during every listen. */
export function saveMessagesListenerConfig(config: OcxConfig): void {
  const current = currentServerFixtureConfig(config);
  reconcileOAuthProviders(current, false);
  runClaudeAuthModeMigration(current);
  saveConfig(current);
}
