import { codexAccountNamespaceEntries } from "../codex/account-namespaces";
import { CODEX_ACCOUNT_BOUND_CATALOG_KIND } from "../codex/catalog/account-models";
import { getStaleCached } from "../codex/model-cache";
import { COMBO_NAMESPACE } from "../combos/identifiers";
import { catalogEtag } from "../lib/catalog-etag";
import { decodeRoutedModelId } from "../providers/slug-codec";
import { knownModelIdsForProvider, routeConcreteModel } from "../router";
import type { OcxConfig } from "../types";
import { scopedModelListing } from "./admission-model-scope";
import type { DataPlaneAdmission } from "./auth-cors";
import type { SerializedCatalog } from "./catalog-download";
import type { HubStateScopeView } from "./hub-state";

type Listing = ReturnType<typeof scopedModelListing>;

/** The listing `/v1/models` applies, resolved once from the admission. */
export function scopedListingFor(config: OcxConfig, admission: DataPlaneAdmission | undefined): Listing {
  return scopedModelListing(config, admission, selector => routeConcreteModel(config, selector));
}

/**
 * Whether a key's scope admits the destination each catalog slug names. The persisted catalog and
 * the hub's featured roster carry slugs, not routes, so a slug is mapped back to the destination
 * dispatch would choose, in the router's order: a combo alias (a request for it routes to the
 * combo), a bare slug as native OpenAI, `<codex account selector>/<model>` as native OpenAI, then
 * `<provider>/<model>` as that provider's model, decoded against the ids the router decodes with.
 * Combo aliases and account selectors are read once here, not per slug.
 */
export function slugScopeResolver(config: OcxConfig, listing: Listing): (slug: string, kind?: unknown) => boolean {
  const comboByAlias = new Map<string, string>();
  for (const [id, entry] of Object.entries(config.combos ?? {})) {
    if (entry.alias !== undefined && !comboByAlias.has(entry.alias)) comboByAlias.set(entry.alias, id);
  }
  const accountSelectors = new Set(codexAccountNamespaceEntries(config).map(([selector]) => selector));
  return (slug, kind) => {
    if (kind === CODEX_ACCOUNT_BOUND_CATALOG_KIND) return listing.native(slug);
    const comboId = comboByAlias.get(slug);
    if (comboId !== undefined) return listing.routed({ provider: COMBO_NAMESPACE, id: comboId });
    const slash = slug.indexOf("/");
    if (slash < 0) return listing.native(slug);
    const provider = slug.slice(0, slash);
    if (accountSelectors.has(provider)) return listing.native(slug);
    const configured = config.providers?.[provider];
    const known = new Set(configured ? knownModelIdsForProvider(provider, configured, config) : []);
    for (const cached of getStaleCached(provider) ?? []) known.add(cached.id);
    return listing.routed({ provider, id: decodeRoutedModelId(slug.slice(slash + 1), known) });
  };
}

/** The persisted catalog with every row the key's scope cannot reach removed; an unscoped key gets it unchanged. */
function scopeSerializedCatalog(serialized: SerializedCatalog, config: OcxConfig, listing: Listing): SerializedCatalog {
  if (!listing.desktopAdmit || serialized.body === null) return serialized;
  const catalog = JSON.parse(serialized.body) as { models: Array<{ slug?: unknown; opencodex_catalog_kind?: unknown }> };
  const listed = slugScopeResolver(config, listing);
  catalog.models = catalog.models.filter(row => typeof row.slug === "string" && listed(row.slug, row.opencodex_catalog_kind));
  const body = JSON.stringify(catalog);
  return { body, etag: catalogEtag(body), bytes: Buffer.byteLength(body, "utf8") };
}

/**
 * The `/v1/catalog` payload for one admission. The scope is resolved before this function's first
 * await, so a key revoked while the catalog loads cannot widen its list; call it before any await.
 */
export async function scopedCatalogFor(config: OcxConfig, admission: DataPlaneAdmission | undefined) {
  const listing = scopedListingFor(config, admission);
  const { serializePersistedCatalog, persistedCodexVersion, MAX_REMOTE_CATALOG_BYTES } = await import("./catalog-download");
  return {
    serialized: scopeSerializedCatalog(await serializePersistedCatalog(), config, listing),
    persistedCodexVersion,
    MAX_REMOTE_CATALOG_BYTES,
  };
}

/**
 * The `/v1/hub-state` body for one admission. A scoped key learns only the providers its scope
 * names (`scopeNamesProvider`) and the roster slugs it may use. The scope is resolved before this
 * function's first await; call it before any await.
 */
export async function scopedHubStateFor(config: OcxConfig, admission: DataPlaneAdmission | undefined, version: string) {
  const listing = scopedListingFor(config, admission);
  const listed = slugScopeResolver(config, listing);
  const { buildHubState } = await import("./hub-state");
  const { MAX_HUB_STATE_BYTES } = await import("../remote/hub-state");
  const { oauthLoginSummary } = await import("../oauth");
  const scope: HubStateScopeView | undefined = listing.desktopAdmit ? { provider: listing.providerReachable, slug: listed } : undefined;
  // `true` masks emails, but the projection drops the field entirely; passing the mask
  // anyway means a future refactor that starts copying fields cannot leak a raw address.
  return { body: JSON.stringify(buildHubState(config, oauthLoginSummary(true), version, scope)), MAX_HUB_STATE_BYTES };
}
