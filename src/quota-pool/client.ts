import type { OcxConfig } from "../types";
import type { DataPlaneAdmission } from "../server/auth-cors";
import { resolveAdmissionModelScope, routeAllowedByScope, scopeNamesProvider, type AdmissionModelScope } from "../server/admission-model-scope";
import { readQuotaPool } from "./assemble";
import type { QuotaPoolWindow } from "./contract";

/** Every part of the scope is unrestricted or carries an explicit `allowedProviders` grant. */
function grantsProvidersExplicitly(scope: AdmissionModelScope): boolean {
  return (scope.providers.length > 0 || scope.models.length === 0)
    && (scope.allOf?.every(grantsProvidersExplicitly) ?? true);
}

/** A client can see provider quota windows, never account identity or another client's usage. */
export async function readClientCapacity(config: OcxConfig, admission: DataPlaneAdmission) {
  const scope = resolveAdmissionModelScope(config, admission);
  // A model name alone does not prove that a provider serves it, `<provider>/<model>` included.
  // A model-restricted client needs an explicit `allowedProviders` in every part of its scope
  // before its pool is exposed; the rows are then filtered by `scopeNamesProvider`.
  if (scope && !grantsProvidersExplicitly(scope)) {
    return { available: false as const, reason: "provider_scope_required" as const };
  }
  const result = await readQuotaPool(config);
  if (!result.ok) return { available: false as const, reason: result.error };
  return {
    available: true as const,
    generatedAt: result.pool.generatedAt,
    // Never sum gateways or providers: a delegated route may consume the same account pool.
    aggregation: "per-provider" as const,
    providers: result.pool.providers
      .filter(row => scopeNamesProvider(scope, row.provider))
      .map(row => ({
        provider: row.provider,
        windows: row.pooled.windows
          .filter(window => !window.scopeModel || routeAllowedByScope(scope, {
            providerName: row.provider, modelId: window.scopeModel,
          }))
          .map(({ id, kind, usedPercent, used, limit, unit, resetsAt, windowSeconds, scopeModel, source, observedAt, exhausted }) => ({
            id, kind, usedPercent, used, limit, unit, resetsAt, windowSeconds, scopeModel, source, observedAt, exhausted,
          } satisfies Omit<QuotaPoolWindow, "label">)),
      })),
  };
}
