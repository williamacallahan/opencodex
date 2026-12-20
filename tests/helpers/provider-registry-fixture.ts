import { spyOn } from "bun:test";
import * as registry from "../../src/providers/registry";

/** Route resolution reads both the ordered registry and its startup index. */
export function installProviderRegistryFixture(entry: registry.ProviderRegistryEntry): () => void {
  const lookup = registry.getProviderRegistryEntry;
  if (lookup(entry.id)) throw new Error(`Provider fixture would replace ${entry.id}`);
  const entries = registry.PROVIDER_REGISTRY as registry.ProviderRegistryEntry[];
  const indexed = spyOn(registry, "getProviderRegistryEntry")
    .mockImplementation(id => id === entry.id ? entry : lookup(id));
  entries.push(entry);
  return () => {
    indexed.mockRestore();
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
  };
}
