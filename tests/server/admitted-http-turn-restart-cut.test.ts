import { afterEach, expect, spyOn, test } from "bun:test";
import { ServerShutdownError } from "../../src/lib/abort";
import { createAdmittedHttpTurn } from "../../src/server/admitted-http-turn";
import { resetLifecycleDrainStateForTests, type ActiveTurnLease } from "../../src/server/lifecycle";
import { addFinalRequestLog, clearRequestLogsForTests, getRequestLogEntries, hasFinalRequestLog, interceptFinalRequestLog } from "../../src/server/request-log";

/**
 * The edge backstop: any route run through the admitted-turn wrapper that throws the forced-restart
 * exception (or the very reason its lease recorded for the cut) answers by the turn's receipt in the
 * route's envelope, never an unhandled 500. An unrelated exception is rethrown unchanged.
 */
afterEach(() => resetLifecycleDrainStateForTests());

const run = createAdmittedHttpTurn(() => undefined, () => new Response("busy", { status: 503 }));
const policy = {} as never;
const request = (path: string) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
/** The route names its own envelope, as the dispatcher does for every /v1/messages spelling. */
const answer = async (path: string, work: (lease: ActiveTurnLease) => Promise<Response>) => {
  const response = await run(request(path), policy, work, undefined, { envelope: path.includes("/messages") ? "anthropic" : "openai" });
  return { response, text: await response.text() };
};

test("a restart thrown after a recorded send is the no-retry refusal in the route's envelope", async () => {
  const sent = await answer("/v1/responses", async lease => { lease.dispatchReceipt.commit(); throw new ServerShutdownError(); });
  expect(sent.response.status).toBe(429);
  expect(sent.response.headers.get("x-should-retry")).toBe("false");
  expect(sent.response.headers.has("retry-after")).toBe(false);
  expect(sent.text).toContain("upstream_reset_replay_refused");
  const messages = await answer("/v1/messages", async lease => { lease.dispatchReceipt.commit(); throw new ServerShutdownError(); });
  expect(messages.response.status).toBe(429);
  expect(messages.response.headers.get("x-should-retry")).toBe("false");
  expect(messages.text).toContain('"type":"error"');
  expect(messages.text).toContain("OpenCodex was restarting");
});

test("the lease's own recorded cut reason, thrown by the route, answers the same way", async () => {
  const reason = new ServerShutdownError();
  const { response } = await answer("/v1/chat/completions", async lease => { lease.dispatchReceipt.commit(); lease.cancel(reason); throw reason; });
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBe("false");
});

test("a restart thrown before any send is the retryable shutdown answer", async () => {
  const openai = await answer("/v1/responses", async () => { throw new ServerShutdownError(); });
  expect(openai.response.status).toBe(503);
  expect(openai.response.headers.get("retry-after")).toBe("5");
  const anthropic = await answer("/v1/messages", async () => { throw new ServerShutdownError(); });
  expect(anthropic.response.status).toBe(529);
  expect(anthropic.response.headers.get("retry-after")).toBe("5");
});

test("an unrelated exception is rethrown unchanged for the server's 500", async () => {
  const failure = new Error("fixture defect");
  await expect(run(request("/v1/responses"), policy, async () => { throw failure; })).rejects.toBe(failure);
});

test("an unrelated exception thrown after a real cut is still rethrown for the server's 500", async () => {
  const failure = new Error("fixture defect after the cut");
  await expect(run(request("/v1/responses"), policy, async lease => {
    lease.dispatchReceipt.commit();
    lease.cancel(new ServerShutdownError());
    throw failure;
  })).rejects.toBe(failure);
});

test("the final-row marker is keyed by request ID, and an intercepted row is not a written one", () => {
  const info = spyOn(console, "info").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  clearRequestLogsForTests();
  const shared = { model: "m", provider: "p" };
  addFinalRequestLog("req-a", Date.now(), shared, 200);
  expect(hasFinalRequestLog(shared, "req-a")).toBe(true);
  // Another request that shares the context is not suppressed by the first one's row.
  expect(hasFinalRequestLog(shared, "req-b")).toBe(false);
  addFinalRequestLog("req-b", Date.now(), shared, 200);
  expect(getRequestLogEntries()).toHaveLength(2);
  // A context whose rows an outer owner intercepts (Ollama's single outer row) writes nothing of its own.
  const outer = { model: "m", provider: "p" };
  const intercepted: number[] = [];
  interceptFinalRequestLog(outer, status => { intercepted.push(status); });
  addFinalRequestLog("req-c", Date.now(), outer, 200);
  expect(intercepted).toEqual([200]);
  expect(hasFinalRequestLog(outer, "req-c")).toBe(false);
  info.mockRestore(); warn.mockRestore();
});
