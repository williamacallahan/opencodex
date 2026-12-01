import { CODEX_ACCOUNT_BOUND_CATALOG_KIND } from "../codex/catalog/account-models";
import { COMBO_NAMESPACE } from "../combos/identifiers";
import { catalogEtag } from "../lib/catalog-etag";
import { decodeRoutedModelId } from "../providers/slug-codec";
import type { OcxConfig } from "../types";
import type { scopedModelListing } from "./admission-model-scope";
import type { SerializedCatalog } from "./catalog-download";

type Listing = ReturnType<typeof scopedModelListing>;

/**
 * Whether a key's scope admits the destination a catalog slug names. The persisted catalog and the
 * hub's featured roster carry slugs, not routes, so each slug is mapped back to the destination
 * dispatch would choose: a combo alias first (a request for it routes to the combo), then an
 * account-bound or bare native slug as OpenAI, then `provider/model` as that provider's model.
 */
export function slugListedForScope(config: OcxConfig, listing: Listing, slug: string, kind?: unknown): boolean {
  if (kind === CODEX_ACCOUNT_BOUND_CATALOG_KIND) return listing.native(slug);
  const combo = Object.entries(config.combos ?? {}).find(([, entry]) => entry.alias === slug);
  if (combo) return listing.routed({ provider: COMBO_NAMESPACE, id: combo[0] });
  const slash = slug.indexOf("/");
  if (slash < 0) return listing.native(slug);
  const provider = slug.slice(0, slash);
  const known = config.providers?.[provider]?.models ?? [];
  return listing.routed({ provider, id: decodeRoutedModelId(slug.slice(slash + 1), known) });
}

/** The persisted catalog with every row the key's scope cannot reach removed; an unscoped key gets it unchanged. */
export function scopeSerializedCatalog(
  serialized: SerializedCatalog,
  config: OcxConfig,
  listing: Listing,
): SerializedCatalog {
  if (!listing.desktopAdmit || serialized.body === null) return serialized;
  let parsed: { models?: unknown } & Record<string, unknown>;
  try { parsed = JSON.parse(serialized.body); } catch { return { body: null }; }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.models)) return { body: null };
  parsed.models = parsed.models.filter((row: unknown) => {
    const entry = row as { slug?: unknown; opencodex_catalog_kind?: unknown } | null;
    return typeof entry?.slug === "string" && slugListedForScope(config, listing, entry.slug, entry.opencodex_catalog_kind);
  });
  const body = JSON.stringify(parsed);
  return { body, etag: catalogEtag(body), bytes: Buffer.byteLength(body, "utf8") };
}
