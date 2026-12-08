import { describe, expect, test } from "bun:test";
import { cachedWarmModelsResponse, warmModelsResponse } from "../../src/server/management/shared";
import type { OcxConfig } from "../../src/types";

function makeConfig(): OcxConfig {
  const providers = Object.freeze({});
  return Object.freeze({
    port: 8317,
    providers,
  } as OcxConfig);
}

describe("warm /v1/models ETag, 304, gzip, and variant normalization", () => {
  test("emits scoped weak ETag, private Cache-Control, merged Vary, and honors If-None-Match 304", async () => {
    const config = makeConfig();
    const payload = {
      object: "list",
      data: Array.from({ length: 40 }, (_, i) => ({
        id: `provider/model-${i}`,
        object: "model",
        owned_by: "provider",
      })),
    };
    const keyA = "v1-models\00\0\0?limit=050&flavor=openai\0configured\0key-alpha";
    const keyB = "v1-models\00\0\0?flavor=openai&limit=50\0configured\0key-alpha";
    const keyOther = "v1-models\00\0\0?flavor=openai&limit=50\0configured\0key-beta";

    const reqIdentity = new Request("http://127.0.0.1/v1/models?limit=050&flavor=openai");
    const res1 = warmModelsResponse(config, keyA, { Vary: "Origin" }, payload, reqIdentity);
    expect(res1.status).toBe(200);
    const etagA = res1.headers.get("etag");
    expect(etagA).toMatch(/^W\/"[a-f0-9]{24}"$/);
    expect(res1.headers.get("cache-control")).toBe("private, no-cache");
    const vary = (res1.headers.get("vary") ?? "").toLowerCase();
    expect(vary).toContain("origin");
    expect(vary).toContain("authorization");
    expect(vary).toContain("x-api-key");
    expect(vary).toContain("x-opencodex-api-key");
    expect(vary).toContain("anthropic-version");
    expect(vary).toContain("user-agent");
    expect(vary).toContain("accept-encoding");
    const identityJson = await res1.text();
    expect(JSON.parse(identityJson)).toEqual(payload);

    // Normalized query parameters (?limit=050&flavor=openai vs ?flavor=openai&limit=50) hit the same entry.
    const req304 = new Request("http://127.0.0.1/v1/models?flavor=openai&limit=50", {
      headers: { "If-None-Match": etagA! },
    });
    const res304 = cachedWarmModelsResponse(config, keyB, { Vary: "Origin" }, req304);
    expect(res304).not.toBeNull();
    expect(res304!.status).toBe(304);
    expect(await res304!.text()).toBe("");
    expect(res304!.headers.get("etag")).toBe(etagA);

    // Gzip request serves pre-compressed bytes; gzip;q=0 declines gzip and gets identity.
    const reqGzip = new Request("http://127.0.0.1/v1/models?flavor=openai&limit=50", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    const resGzip = cachedWarmModelsResponse(config, keyB, {}, reqGzip);
    expect(resGzip).not.toBeNull();
    expect(resGzip!.status).toBe(200);
    expect(resGzip!.headers.get("content-encoding")).toBe("gzip");
    const unzipped = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await resGzip!.arrayBuffer())));
    expect(unzipped).toBe(identityJson);

    const reqNoGzip = new Request("http://127.0.0.1/v1/models?flavor=openai&limit=50", {
      headers: { "Accept-Encoding": "gzip;q=0" },
    });
    const resNoGzip = cachedWarmModelsResponse(config, keyB, {}, reqNoGzip);
    expect(resNoGzip).not.toBeNull();
    expect(resNoGzip!.headers.get("content-encoding")).toBeNull();
    expect(await resNoGzip!.text()).toBe(identityJson);

    // Different credential identity produces a distinct ETag even for identical JSON bytes.
    const resOther = warmModelsResponse(config, keyOther, {}, payload, reqIdentity);
    expect(resOther.headers.get("etag")).not.toBe(etagA);
  });
});
