import { describe, expect, test } from "bun:test";
import { CodexWsMetadata, CODEX_WS_METADATA_MAX_BYTES, CODEX_WS_METADATA_MAX_VALUE_BYTES } from "../../src/server/responses/codex-ws-metadata";
import { quotaFamilyHeaders } from "../helpers/ws-upstream-fixtures";

describe("native WS metadata boundaries", () => {
  test("unknown tertiary and label-only metadata families are dropped without spending the budget", () => {
    for (const suffix of ["tertiary-used-percent", "limit-name"]) {
      const owner = new CodexWsMetadata();
      owner.commit();
      const headers = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`x-codex-family-${i}-${suffix}`, "1"]));
      expect(owner.consume({ type: "codex.response.metadata", headers }, 2000)).toBe('{"type":"codex.response.metadata","headers":{}}');
      expect([...owner.snapshot()]).toHaveLength(0);
    }
  });
  test("new valid windows replace missing optional fields instead of inheriting old resets", () => {
    const owner = new CodexWsMetadata();
    owner.consume({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 8, window_minutes: 300, reset_at: 1900000000 } } }, 100);
    owner.consume({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 9 } } }, 100);
    expect(owner.snapshot().get("x-codex-primary-used-percent")).toBe("9");
    expect(owner.snapshot().has("x-codex-primary-window-minutes")).toBe(false);
    expect(owner.snapshot().has("x-codex-primary-reset-at")).toBe(false);
  });

  test("etag and extra-family events do not republish accumulated ordinary quota", () => {
    const observed: string[] = [];
    const owner = new CodexWsMetadata(headers => observed.push(headers.get("x-codex-primary-used-percent")!));
    owner.commit();
    owner.consume({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 10 } } }, 100);
    owner.consume({ type: "codex.response.metadata", headers: { "x-models-etag": "new" } }, 100);
    owner.consume({ type: "codex.rate_limits", metered_limit_name: "codex_bengalfox", rate_limits: { primary: { used_percent: 20 } } }, 100);
    expect(observed).toEqual(["10"]);
  });

  test("metered families never overwrite the ordinary Codex quota", () => {
    const owner = new CodexWsMetadata();
    const ingest = (payload: Record<string, unknown>) => owner.consume(payload, Buffer.byteLength(JSON.stringify(payload)));
    ingest({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 8, window_minutes: 10080 } } });
    ingest({ type: "codex.rate_limits", metered_limit_name: "codex_bengalfox", limit_name: "codex", rate_limits: { primary: { used_percent: 17, window_minutes: 300 } } });
    for (const metered_limit_name of ["invalid;codex", "gpt-reserve", 4, ""]) {
      ingest({ type: "codex.rate_limits", metered_limit_name, rate_limits: { primary: { used_percent: 100 } } });
    }
    expect(owner.snapshot().get("x-codex-primary-used-percent")).toBe("8");
    expect(owner.snapshot().get("x-codex-bengalfox-primary-used-percent")).toBe("17");
    expect(owner.snapshot().has("x-gpt-reserve-primary-used-percent")).toBe(false);
  });

  test("invalid numeric values remain missing, explicit zero remains known", () => {
    const owner = new CodexWsMetadata();
    for (const used_percent of [null, "0", -1, Infinity, NaN]) {
      owner.consume({ type: "codex.rate_limits", rate_limits: { primary: { used_percent } } }, 100);
    }
    expect(owner.snapshot().has("x-codex-primary-used-percent")).toBe(false);
    owner.consume({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 0, reset_at: 0, window_minutes: 0 } } }, 100);
    expect(owner.snapshot().get("x-codex-primary-used-percent")).toBe("0");
    expect(owner.snapshot().get("x-codex-primary-reset-at")).toBe("0");
  });

  test("metadata value and cumulative prelude bounds cannot be bypassed by small frames", () => {
    const owner = new CodexWsMetadata();
    owner.consume({ type: "codex.response.metadata", headers: { "x-codex-turn-state": "x".repeat(CODEX_WS_METADATA_MAX_VALUE_BYTES) } }, CODEX_WS_METADATA_MAX_VALUE_BYTES);
    expect(() => owner.consume({ type: "codex.response.metadata", headers: { "x-codex-turn-state": "x".repeat(CODEX_WS_METADATA_MAX_VALUE_BYTES + 1) } }, CODEX_WS_METADATA_MAX_VALUE_BYTES + 1)).toThrow("value");
    const prelude = new CodexWsMetadata();
    prelude.consume({ type: "codex.rate_limits" }, CODEX_WS_METADATA_MAX_BYTES);
    expect(() => prelude.consume({ type: "codex.rate_limits" }, 1)).toThrow("prelude");
  });

  test("late observations detach on terminal and response metadata strips unknown authority", () => {
    let calls = 0;
    const owner = new CodexWsMetadata(() => { calls++; });
    owner.commit();
    const text = owner.consume({ type: "codex.response.metadata", headers: { "x-models-etag": "good", authorization: "secret", "set-cookie": "secret", "x-codex-turn-state": "bad\r\nvalue" } }, 100);
    expect(text).toBe('{"type":"codex.response.metadata","headers":{}}');
    owner.finish();
    const endedCalls = calls;
    owner.consume({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 40 } } }, 100);
    expect(calls).toBe(endedCalls);
    expect(owner.snapshot().has("x-codex-primary-used-percent")).toBe(false);
  });

  test("only known quota families are relayed, so unknown family names never reach the budget", () => {
    const families = new CodexWsMetadata();
    families.commit();
    for (let i = 0; i < 17; i++) {
      families.consume({ type: "codex.rate_limits", metered_limit_name: `codex-family-${i}`, rate_limits: { primary: { used_percent: i } } }, 100);
    }
    families.consume({ type: "codex.response.metadata", headers: quotaFamilyHeaders(129) }, 4000);
    expect([...families.snapshot()]).toHaveLength(0);
    families.consume({ type: "codex.rate_limits", metered_limit_name: "codex_bengalfox", rate_limits: { primary: { used_percent: 3 } } }, 100);
    expect([...families.snapshot()]).toEqual([["x-codex-bengalfox-primary-used-percent", "3"]]);
  });
});
