import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import allowlist from "../fixtures/operator-log-allowlist.json";
import { judgeOperatorLine, operatorLogFamilyOf, productCallerFamily } from "../helpers/operator-log-families";
import { repoPath } from "../helpers/repo-root";

describe("operator-log families", () => {
  test.each([
    ["[anthropic-pool] usage limit (429) on pa1; held 60s", "anthropic-pool"],
    ["[opencodex] level=info event=prompt_cache.outcome provider_name=x", "opencodex/info/prompt_cache.outcome"],
    ["[opencodex] level=warn upstream failure request=r1 caller=unknown", "opencodex/warn/upstream failure"],
    ["[opencodex] OAuth refresh started provider=kiro account=account-…01", "opencodex/OAuth refresh"],
    ["⚠️  config.json apiKeys: repaired metadata on 1 entry", "config.json"],
    ["🔐 Claude intercept proxy active on http://127.0.0.1:1", "banner:claude-intercept"],
  ])("%s names its subsystem, never its ids or counts", (line, family) => {
    expect(operatorLogFamilyOf(line)).toBe(family);
  });

  test("debugging output and record dumps name no family", () => {
    for (const line of ['{"protocol":"messages"}', "inj:5", "Usage:", "data: {}", "  type: \"output_text\","]) {
      expect(operatorLogFamilyOf(line)).toBeUndefined();
    }
  });
});

describe("operator-log default verdicts", () => {
  const allowlistOf = { "tests/a.test.ts": ["anthropic-pool"] };
  const inCase = (file: string) => ({ inCase: true, file, allowlist: allowlistOf });

  test("a family the running file is listed for stays out of the run output", () => {
    expect(judgeOperatorLine("[anthropic-pool] x", inCase("tests/a.test.ts"))).toEqual({ kind: "quiet" });
  });

  test("a family another file owns prints and fails the case", () => {
    const verdict = judgeOperatorLine("[anthropic-pool] x", inCase("tests/b.test.ts"));
    expect(verdict.kind).toBe("print");
    expect(verdict.kind === "print" && verdict.refusal).toContain("anthropic-pool is not listed for tests/b.test.ts");
  });

  test("a line no family names prints and fails the case", () => {
    const verdict = judgeOperatorLine("inj:5", inCase("tests/a.test.ts"));
    expect(verdict.kind === "print" && verdict.refusal).toContain("no operator-log family names this line");
  });

  test("a tagless line is named by the product file that printed it, never by a test file", () => {
    expect(productCallerFamily("src/cli/claude.ts")).toBe("source:src/cli/claude.ts");
    expect(productCallerFamily("tests/helpers/anything.ts")).toBeUndefined();
    expect(judgeOperatorLine("Claude Code settings updated.", inCase("tests/b.test.ts"), "src/cli/claude.ts")).toMatchObject({ kind: "print" });
    expect(judgeOperatorLine("Claude Code settings updated.", { ...inCase("tests/a.test.ts"), allowlist: { "tests/a.test.ts": ["source:src/cli/claude.ts"] } }, "src/cli/claude.ts")).toEqual({ kind: "quiet" });
    expect(judgeOperatorLine("{", inCase("tests/a.test.ts"), "tests/a.test.ts")).toMatchObject({ kind: "print", refusal: expect.stringContaining("no operator-log family") });
  });

  test("a line outside any case cannot fail one: a known family is quiet and anything else prints", () => {
    const outside = { inCase: false, file: undefined, allowlist: allowlistOf };
    expect(judgeOperatorLine("[combo] x", outside)).toEqual({ kind: "quiet" });
    expect(judgeOperatorLine("inj:5", outside)).toEqual({ kind: "print", refusal: undefined });
  });

  test("the deliberate CI timing record always reaches the job log", () => {
    expect(judgeOperatorLine("[test-phase] case=x", inCase("tests/a.test.ts"))).toEqual({ kind: "print", refusal: undefined });
  });

  test("load-dependent event-loop stall warnings stay quiet even when a file has no allow-list entry", () => {
    expect(judgeOperatorLine(
      "[opencodex] level=warn event=event_loop.stall stall_ms=1120 max_ms=1120",
      inCase("tests/b.test.ts"),
    )).toEqual({ kind: "quiet" });
  });
});

describe("operator-log allow-list fixture", () => {
  test("every entry names a test file that exists and lists sorted unique families", () => {
    for (const [file, families] of Object.entries(allowlist as Record<string, string[]>)) {
      expect(existsSync(repoPath(file)), `${file} no longer exists; drop its entry`).toBe(true);
      expect(families, file).toEqual([...new Set(families)].sort());
    }
  });
});
