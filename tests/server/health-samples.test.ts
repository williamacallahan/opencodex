import { describe, expect, test } from "bun:test";
import { projectHealthSamples, type HealthSourceRow } from "../../src/routing/history/health-samples";

const TOP = { provider: "a", model: "x" };

function sent(provider: string, model: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { provider, model, status: 200, durationMs: 10, ...extra };
}

function project(row: Partial<HealthSourceRow>) {
  return projectHealthSamples({ ...TOP, ...row });
}

describe("projectHealthSamples", () => {
  test("an absent roster makes the row its own sample, an empty one makes no sample", () => {
    expect(project({})).toEqual({ topMode: 1, attempts: [] });
    expect(project({ attempts: [] })).toEqual({ topMode: 0, attempts: [] });
    expect(project({ attempts: "nope" })).toEqual({ topMode: 1, attempts: [] });
  });

  test("a local refusal without a roster, or a roster with no physical send, gives no sample", () => {
    expect(project({ failureCause: "local-refusal" })).toEqual({ topMode: 0, attempts: [] });
    expect(project({ attempts: [sent("a", "x", { locallyAnswered: true }), sent("b", "y", { sendCount: 0 })] }))
      .toEqual({ topMode: 0, attempts: [] });
  });

  test("a single physical attempt leaves the parent as the sample and projects no attempt rows", () => {
    expect(project({ attempts: [sent("a", "x")] })).toEqual({ topMode: 1, attempts: [] });
    expect(project({ attempts: [null, "x", sent("b", "y")] })).toEqual({ topMode: 1, attempts: [] });
  });

  test("a multi-attempt roster that never names the top target keeps the parent sample and projects the others", () => {
    const projection = project({ attempts: [sent("b", "y"), sent("c", "z")] });
    expect(projection.topMode).toBe(1);
    expect(projection.attempts.map(attempt => [attempt.provider, attempt.model, attempt.pos, attempt.topTarget]))
      .toEqual([["b", "y", 0, false], ["c", "z", 1, false]]);
  });

  test("a multi-attempt roster naming the top target expands its attempts in array order", () => {
    const projection = project({ attempts: [sent("b", "y", { status: 503 }), sent("a", "x")] });
    expect(projection.topMode).toBe(2);
    expect(projection.attempts.map(attempt => [attempt.provider, attempt.pos, attempt.topTarget, attempt.status]))
      .toEqual([["b", 0, false, 503], ["a", 1, true, 200]]);
  });

  test("the parent's terminal facts go only on the last physical send, not a trailing local attempt", () => {
    const projection = project({
      closeReason: "stream_error",
      terminalStatus: "incomplete",
      attempts: [sent("a", "x"), sent("b", "y"), sent("c", "z", { locallyAnswered: true })],
    });
    expect(projection.attempts.map(attempt => [attempt.provider, attempt.closeReason, attempt.terminalStatus]))
      .toEqual([["a", null, null], ["b", "stream_error", "incomplete"]]);
  });

  test("an attempt without numeric status or duration, or with a non-string target, emits no row", () => {
    const projection = project({
      attempts: [
        sent("a", "x", { status: "200" }),
        sent("a", "x", { durationMs: undefined }),
        { provider: 1, model: "x", status: 200, durationMs: 1 },
        sent("a", "x", { errorCode: "boom" }),
      ],
    });
    expect(projection.topMode).toBe(2);
    expect(projection.attempts).toEqual([
      expect.objectContaining({ pos: 3, errorCode: "boom", topTarget: true }),
    ]);
  });

  test("repeated sends to one target stay distinct and positions ignore the stored ordinal", () => {
    const projection = project({
      attempts: [sent("a", "x", { ordinal: 9, status: 503 }), sent("a", "x", { ordinal: 2 })],
    });
    expect(projection.attempts.map(attempt => [attempt.pos, attempt.status])).toEqual([[0, 503], [1, 200]]);
  });

  test("a non-object entry still occupies its array position", () => {
    const projection = project({ attempts: [null, sent("a", "x"), sent("b", "y")] });
    expect(projection.attempts.map(attempt => attempt.pos)).toEqual([1, 2]);
  });
});
