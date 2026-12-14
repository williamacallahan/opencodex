/**
 * `nativeHarnessOnly`: subscription accounts serve only their vendor's own harness.
 *
 * When on, Antigravity accounts serve only `agy` through the `/agy` pass-through lane, and
 * Anthropic subscription (OAuth) accounts serve only Claude Code through the strict
 * byte-preserving Messages lane. Every request the hub would build itself while presenting an
 * Antigravity client identity, or a Claude Code identity on a subscription account, refuses at
 * its send site: translated Codex/Chat/Claude routes, images, quota probes, model discovery and
 * project discovery. Token refresh at Google's or Anthropic's standard OAuth endpoint remains,
 * because a pool cannot serve without it.
 *
 * The live server claims its config object once at startup (`setLiveStateStoreConfig`), so a
 * management write that changes the field takes effect without a restart.
 */
import type { OcxConfig } from "../types";
import { markProxyError } from "./client-error-body";

type HarnessPolicy = Pick<OcxConfig, "nativeHarnessOnly">;

let bound: HarnessPolicy | null = null;

export function bindNativeHarnessConfig(config: HarnessPolicy | null): void {
  bound = config;
}

/**
 * Bind a starting server's policy and return its release, which puts back what was bound before only while this
 * policy is still the bound one. A failed start releases at once, so an embedded server that never listened leaves
 * the running server's policy in place; a stopped server releases after its listeners drain.
 */
export function claimNativeHarnessPolicy(config: HarnessPolicy): () => void {
  const previous = bound;
  bound = config;
  return () => {
    if (bound === config) bound = previous;
  };
}

export function nativeHarnessOnly(): boolean {
  return bound?.nativeHarnessOnly === true;
}

export const VIBE_PROVIDER_ID = "mistral-vibe";
export const MUSE_PROVIDER_ID = "meta-muse";

export type NativeHarnessVendor = "antigravity" | "anthropic" | "mistral-vibe" | "meta-muse";

export class NativeHarnessRefusal extends Error {
  constructor(readonly vendor: NativeHarnessVendor) {
    super(vendor === "antigravity"
      ? "Antigravity accounts serve only the agy harness through /agy (nativeHarnessOnly is on)"
      : vendor === "mistral-vibe"
        ? "Mistral Vibe accounts serve only the native Vibe harness through /vibe (nativeHarnessOnly is on)"
        : vendor === "meta-muse"
          ? "Meta Muse accounts serve only the native Muse Code harness through /muse (nativeHarnessOnly is on)"
          : "Anthropic subscription accounts serve only Claude Code through the strict Messages lane (nativeHarnessOnly is on)");
    this.name = "NativeHarnessRefusal";
    // The sentence is the proxy's own, so every client protocol may show it verbatim.
    markProxyError(this);
  }
}

/** The only client a provider's subscription accounts serve while the switch is on. */
export type NativeHarness = "agy" | "claude-code" | "vibe" | "muse";

/**
 * Which client a provider is reserved to, or undefined when it is not (switch off, or not a
 * subscription row). `googleMode` is the caller's resolved Google mode, so this module stays free of
 * the provider registry that the adapters importing it also load.
 */
export function nativeHarnessFor(
  provider: { adapter?: string; authMode?: string },
  googleMode: string | null | undefined,
  providerName?: string,
): NativeHarness | undefined {
  if (!nativeHarnessOnly()) return undefined;
  if (providerName === VIBE_PROVIDER_ID) return "vibe";
  if (providerName === MUSE_PROVIDER_ID) return "muse";
  if (provider.authMode !== "oauth") return undefined;
  if (googleMode === "cloud-code-assist") return "agy";
  return provider.adapter === "anthropic" ? "claude-code" : undefined;
}

/** Map a reserved provider id to its native-harness vendor, or undefined for other providers. */
export function nativeHarnessVendorForName(providerName: string | undefined): NativeHarnessVendor | undefined {
  if (providerName === VIBE_PROVIDER_ID) return "mistral-vibe";
  if (providerName === MUSE_PROVIDER_ID) return "meta-muse";
  return undefined;
}

/** Refuse a hub-built send that would present `vendor`'s harness identity on a subscription account. */
export function assertNativeHarnessSend(vendor: NativeHarnessVendor): void {
  if (nativeHarnessOnly()) throw new NativeHarnessRefusal(vendor);
}
