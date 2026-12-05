import { migrateSubagentModels } from "../../src/config/subagent-models";
import { projectOpenAiTierMigration } from "../../src/providers/openai-tiers";
import type { OcxConfig } from "../../src/types";

/** Seed a current installation without replaying unrelated upgrade writes at startup. */
export function currentServerFixtureConfig(config: OcxConfig): OcxConfig {
  // Use the production projections, not hand-maintained version flags. The caller
  // still publishes once through saveConfig with real file/directory ACL hardening.
  const current = projectOpenAiTierMigration(config).config;
  migrateSubagentModels(current);
  return current;
}
