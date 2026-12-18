import { describe, expect, test } from "bun:test";
import {
  estimateAttemptCost,
  estimateComboCost,
  estimateRequestCost,
  resolveMatchedPrice,
} from "../../src/usage/cost";
import type { ExpectedPriceOverlay } from "../../src/usage/expected-prices";

describe("aggregator vendor-prefixed model ids (#3136)", () => {
  test("restricted resolution partitions memoization and only removes vendor fallback", () => {
    const model = "anthropic/claude-3-haiku-20240307";
    const restricted = { allowModelLevelFallback: false };
    expect(resolveMatchedPrice("kimi", model)).not.toBeNull();
    expect(resolveMatchedPrice("kimi", model, undefined, undefined, restricted)).toBeNull();
    expect(resolveMatchedPrice("kimi", model)).not.toBeNull();
    // Reverse the order with another provider to catch a cached restricted miss.
    expect(resolveMatchedPrice("fixture-aggregator", model, undefined, undefined, restricted)).toBeNull();
    expect(resolveMatchedPrice("fixture-aggregator", model)).not.toBeNull();
    expect(resolveMatchedPrice("openrouter", "anthropic/claude-3.5-sonnet", undefined, undefined, restricted)?.source).toBe("jawcode");
    const overlay: ExpectedPriceOverlay = {
      provider: "kimi", modelId: model, cost4: { input: 3, output: 7, cacheRead: 0, cacheWrite: 0 },
      source: "fixture", verifiedAt: "2026-09-05", status: "verified",
    };
    expect(resolveMatchedPrice("kimi", model, [overlay], [], restricted)).toMatchObject({ source: "expected", cost4: overlay.cost4 });
    expect(resolveMatchedPrice("kimi", model, [], [overlay], restricted)).toMatchObject({ source: "user", cost4: overlay.cost4 });
    const input = { provider: "kimi", model, usageStatus: "reported" as const, usage: { inputTokens: 100, outputTokens: 10 }, ...restricted };
    expect(estimateRequestCost(input)).toBeNull();
    expect(estimateAttemptCost({ ...input, ordinal: 1 })).toBeNull();
    expect(estimateComboCost([{ ...input, ordinal: 1 }])).toBeNull();
    expect(estimateRequestCost(input, [], [overlay])?.price?.source).toBe("user");
  });
  // CommandCode serves "deepseek/deepseek-v4-flash"; the cost catalog stores the bare id.
  // The exact lookup missed a price that is present, so every request through such a
  // provider reported no cost at all.
  test("a vendor-prefixed id resolves to the same price as its bare id", () => {
    const bare = resolveMatchedPrice("deepseek", "deepseek-v4-flash");
    const prefixed = resolveMatchedPrice("commandcode-api", "deepseek/deepseek-v4-flash");
    expect(bare?.cost4).toBeDefined();
    expect(prefixed?.cost4).toEqual(bare!.cost4);
    // Derived, not claimed as an exact catalog row for that provider.
    expect(prefixed?.status).toBe("verified-derived");
    expect(prefixed?.jawcodeProvider).toBe("deepseek");
  });

  test("the vendor prefix is compared after normalization, so x-ai matches xai", () => {
    // The same vendor is spelled differently across catalogs. Dashes and case are the
    // only variance this normalizes; anything further stays a miss.
    expect(resolveMatchedPrice("openrouter", "x-ai/grok-4.6")?.cost4).toBeDefined();
  });

  test("a prefix that disagrees with the matched vendor stays unpriced", () => {
    // This is the assertion that keeps the fix from becoming a mispricing.
    // findVendorCostByModelId returns whichever vendor COST_VENDOR_PRIORITY reaches
    // first, so an unchecked strip would price a Claude model from Anthropic's row while
    // the caller named OpenAI - a number that looks authoritative and is wrong.
    expect(resolveMatchedPrice("openrouter", "openai/claude-opus-4-6")).toBeNull();
  });

  test("an unknown tail is still unpriced rather than guessed", () => {
    expect(resolveMatchedPrice("openrouter", "google/gemini-3.6-pro")).toBeNull();
  });

  test("unprefixed ids are unchanged", () => {
    expect(resolveMatchedPrice("deepseek", "deepseek-v4-flash")?.cost4).toBeDefined();
    expect(resolveMatchedPrice("deepseek", "not-a-real-model-xyz")).toBeNull();
  });

  test("a doubly-slashed id is not treated as a vendor prefix", () => {
    // Only one prefix segment is understood; deeper paths are left alone rather than
    // being peeled until something matches.
    expect(resolveMatchedPrice("openrouter", "a/deepseek/deepseek-v4-flash")).toBeNull();
  });
});
