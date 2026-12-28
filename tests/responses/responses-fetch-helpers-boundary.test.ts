import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { isCallExpression, isStringLiteral, SyntaxKind, type Node } from "typescript/unstable/ast";
import { fetchWithHeaderTimeout, physicalSendCommitInit, physicalSendIntegrityInit, providerFetch, sendWithConnectionPolicy, storedPoolReplayDispatchNotifier } from "../../src/server/responses/fetch-helpers";
import type { OcxProviderConfig } from "../../src/types";
import { ServerShutdownError } from "../../src/lib/abort";
import { resolveMistralTransport } from "../../src/providers/mistral-transport";
import { turnCutResponse } from "../../src/server/responses/core-errors";
import { linkTurnCancellation, tryAdmitTurn } from "../../src/server/lifecycle";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";
import { createPhysicalSendReporter, createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { errorDestinationLabel, SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import { physicalSendAccounting } from "../../src/server/responses/deferred-send-reporter";

const repoRoot = resolveRepoRoot();
const helperPath = resolve(repoRoot, "src/server/responses/fetch-helpers.ts");

test("strict nested dispatch commits only after the final credential check", async () => {
  for (const stale of [true, false]) {
    let checks = 0;
    let commits = 0;
    let sends = 0;
    const execute = (async () => { sends++; return new Response("ok"); }) as typeof fetch;
    const inner = ((input, init) => sendWithConnectionPolicy(execute, input, init)) as typeof fetch;
    const dispatch = () => sendWithConnectionPolicy(inner, "https://fixture.example/v1/messages", {
      ...physicalSendIntegrityInit(() => { if (++checks === 2 && stale) throw new Error("stale credential"); }),
      ...physicalSendCommitInit(() => { commits++; }),
    }, undefined, true);
    if (stale) expect(dispatch).toThrow("stale credential");
    else expect((await dispatch()).status).toBe(200);
    expect(checks).toBe(2);
    expect(commits).toBe(stale ? 0 : 1);
    expect(sends).toBe(stale ? 0 : 1);
  }
});

test("a turn cut after the dispatch override resumes commits no receipt and sends nothing", async () => {
  const lease = tryAdmitTurn()!;
  let sends = 0;
  const execute = (async () => { sends++; return new Response("ok"); }) as unknown as typeof fetch;
  const send = providerFetch({ adapter: "openai-responses", baseUrl: "https://gateway.example/v1", fetch: execute } as OcxProviderConfig, undefined, {
    httpOnly: true,
    dispatchReceipt: lease.dispatchReceipt,
    // A credential or session rebuild awaits here, after pacing granted and the caller last checked.
    dispatchOverride: async (input, init, run) => { await Promise.resolve(); lease.cancel(new ServerShutdownError()); return run(input, init); },
  });
  try {
    await expect(send("https://gateway.example/v1/responses", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(ServerShutdownError);
    expect(sends).toBe(0);
    expect(lease.dispatchReceipt.mayHaveSent).toBe(false);
  } finally { lease.release(); }
});

test("a turn that sent stays possibly executed and refuses any later handoff once cut", async () => {
  const lease = tryAdmitTurn()!;
  let sends = 0;
  const execute = (async () => { sends++; return new Response("ok"); }) as unknown as typeof fetch;
  const send = providerFetch({ adapter: "openai-responses", baseUrl: "https://gateway.example/v1", fetch: execute } as OcxProviderConfig, undefined, {
    httpOnly: true, dispatchReceipt: lease.dispatchReceipt,
  });
  try {
    expect((await send("https://gateway.example/v1/responses", { method: "POST", body: "{}" })).status).toBe(200);
    expect(lease.dispatchReceipt.mayHaveSent).toBe(true);
    lease.cancel(new ServerShutdownError());
    await expect(send("https://gateway.example/v1/responses", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(ServerShutdownError);
    expect(sends).toBe(1);
    expect(lease.dispatchReceipt.mayHaveSent).toBe(true);
  } finally { lease.release(); }
});

test("a Mistral queue commits only at its handoff: the queued turn stays unsent and the sent one is not resendable", async () => {
  const hold = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const sentBodies: string[] = [];
  let primed = false;
  const base = (async () => {
    sentBodies.push("request");
    if (!primed) { primed = true; return new Response("{}", { status: 429, headers: { "retry-after": "1" } }); }
    reached.resolve();
    await hold.promise;
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const resolved = resolveMistralTransport({
    adapter: "openai-chat", baseUrl: "https://api.mistral.ai/v1", authMode: "key", apiKey: "mistral-boundary", fetch: base, retryOn429: { attempts: 0, intervalMs: 1, maxIntervalMs: 5_000 },
  } as OcxProviderConfig & { fetch: typeof fetch });
  const send = (lease: ReturnType<typeof tryAdmitTurn>) => {
    // The turn's upstream controller is what a real dispatch hands the executor as its signal.
    const upstream = new AbortController();
    linkTurnCancellation(upstream, lease!);
    return providerFetch(resolved as OcxProviderConfig, undefined, { dispatchReceipt: lease!.dispatchReceipt })(
      "https://api.mistral.ai/v1/chat/completions",
      { method: "POST", signal: upstream.signal, headers: { authorization: "Bearer mistral-boundary" }, body: JSON.stringify({ model: "mistral-boundary", messages: [] }) },
    );
  };
  const priming = tryAdmitTurn()!, sent = tryAdmitTurn()!, queued = tryAdmitTurn()!;
  try {
    expect((await send(priming)).status).toBe(429);
    // Wait out the server's delay first, so the turn that arrives first takes the single recovery probe
    // and the next one queues behind it in a fixed order.
    await Bun.sleep(1_100);
    const first = send(sent).catch((error: unknown) => error);
    await reached.promise;
    const second = send(queued).catch((error: unknown) => error);
    await Bun.sleep(30);
    expect(sentBodies).toHaveLength(2);
    queued.cancel(new ServerShutdownError());
    expect(await second).toBeInstanceOf(ServerShutdownError);
    expect(queued.dispatchReceipt.mayHaveSent).toBe(false);
    expect(turnCutResponse(new ServerShutdownError(), queued.dispatchReceipt).status).toBe(503);
    sent.cancel(new ServerShutdownError());
    expect(sent.dispatchReceipt.mayHaveSent).toBe(true);
    expect(turnCutResponse(new ServerShutdownError(), sent.dispatchReceipt).status).toBe(429);
    hold.resolve();
    await first;
    expect(sentBodies).toHaveLength(2);
  } finally { hold.resolve(); priming.release(); sent.release(); queued.release(); }
});

test("deferred accounting rejects reuse before counting an already consumed reservation", () => {
  const budget = createRequestExecutionBudget();
  const reservation = budget.reserveDispatch({ sendClass: "initial", targetKey: "fixture", countedExternally: true });
  if (!reservation.allowed) throw new Error("fixture reservation was refused");
  const accounting = physicalSendAccounting(createPhysicalSendReporter(budget, () => ({ poolId: "fixture" }), reservation.permit), {
    permit: reservation.permit, destination: () => errorDestinationLabel("https://fixture.example/v1"),
  });
  try {
    accounting.onPhysicalDispatch!();
    accounting.report(1);
    expect(budget.used).toBe(1);
    expect(() => accounting.onPhysicalDispatch!()).toThrow(SendBudgetExhaustedError);
    accounting.report(1);
    expect(budget.used).toBe(1);
  } finally { accounting.report.close?.(); reservation.permit.release(); }
  expect(budget.used).toBe(1);
});

test("an unpaced physical send does not yield after its caller's credential validation", async () => {
  const order: string[] = [];
  queueMicrotask(() => order.push("credential-change"));
  const executor = (async () => { order.push("send"); return new Response("ok"); }) as typeof fetch;
  const pending = fetchWithHeaderTimeout("https://fixture.example/v1", {}, new AbortController().signal, 0, false, executor);
  expect(order).toEqual(["send"]);
  await pending;
  expect(order).toEqual(["send", "credential-change"]);
});

describe("native Codex HTTP upload representation", () => {
  const endpoint = "https://chatgpt.com/backend-api/codex/responses";

  function captureFetch() {
    const calls: { input: Parameters<typeof fetch>[0]; init?: RequestInit }[] = [];
    const execute = (async (input, init) => {
      calls.push({ input, init });
      return new Response("ok");
    }) as typeof fetch;
    return { calls, execute };
  }

  test("sends large Unicode JSON as identical UTF-8 bytes without changing request metadata", async () => {
    // Fewer than 1 MiB of JS code units, but over 1 MiB on the wire.
    const body = JSON.stringify({ input: "é🦊".repeat(200_000) });
    const signal = new AbortController().signal;
    const headers = { "content-type": "application/json", "x-request-test": "preserved" };
    const init: RequestInit = { method: "POST", body, headers, signal };
    const capture = captureFetch();

    await sendWithConnectionPolicy(capture.execute, endpoint, init);

    expect(capture.calls).toHaveLength(1);
    const sent = capture.calls[0]!;
    expect(sent.input).toBe(endpoint);
    expect(sent.init?.body instanceof Uint8Array).toBe(true);
    expect(Buffer.from(sent.init!.body as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
    expect(sent.init?.method).toBe("POST");
    expect(sent.init?.signal).toBe(signal);
    expect(Object.fromEntries(new Headers(sent.init?.headers))).toEqual(headers);
    expect(sent.init?.redirect).toBe("manual");
    expect(init.body).toBe(body);
  });

  test("covers compact and rebuilt destinations at the final HTTP dispatch", async () => {
    const body = JSON.stringify({ input: "x".repeat(1024 * 1024) });
    const capture = captureFetch();
    const send = providerFetch({ adapter: "openai-responses", baseUrl: "https://gateway.example/v1", fetch: capture.execute }, undefined, {
      httpOnly: true,
      dispatchOverride: (_input, init, execute) => execute(new URL(`${endpoint}/compact`), init),
    });

    await send("https://gateway.example/v1/responses", { method: "POST", body });

    expect(capture.calls).toHaveLength(1);
    expect(String(capture.calls[0]!.input)).toBe(`${endpoint}/compact`);
    const sent = capture.calls[0]!.init?.body;
    expect(sent instanceof Uint8Array).toBe(true);
    expect(Buffer.from(sent as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
  });

  test("preserves small strings and already encoded bodies by identity", async () => {
    const capture = captureFetch();
    const bodies: BodyInit[] = ["{}", Buffer.alloc(1024 * 1024, 120), new Blob(["unchanged"]), new ReadableStream()];
    for (const body of bodies) {
      await sendWithConnectionPolicy(capture.execute, new Request(endpoint), { method: "POST", body });
      expect(capture.calls.at(-1)!.init?.body).toBe(body);
    }
    expect(capture.calls).toHaveLength(bodies.length);
  });

  test("leaves other hosts, schemes, ports and endpoint paths unchanged", async () => {
    const body = "x".repeat(1024 * 1024);
    const capture = captureFetch();
    for (const target of ["https://api.openai.com/v1/responses", "https://gateway.example/v1/responses",
      "http://chatgpt.com/backend-api/codex/responses", "https://chatgpt.com:8443/backend-api/codex/responses",
      "https://chatgpt.com/backend-api/codex/models", "https://chatgpt.com/backend-api/codex/responses/other"]) {
      await sendWithConnectionPolicy(capture.execute, target, { method: "POST", body });
      expect(capture.calls.at(-1)!.init?.body).toBe(body);
    }
  });

  test("nested dispatch preserves the encoded buffer and propagates failure without retry", async () => {
    const body = "x".repeat(1024 * 1024);
    const failure = Object.assign(new TypeError("test connection reset"), { code: "ECONNRESET" });
    let calls = 0;
    let encoded: BodyInit | null | undefined;
    const physical = (async (_input, init) => {
      calls += 1;
      expect(init?.body).toBe(encoded);
      throw failure;
    }) as typeof fetch;
    const nested = ((input, init) => {
      encoded = init?.body;
      expect(encoded instanceof Uint8Array).toBe(true);
      return sendWithConnectionPolicy(physical, input, init);
    }) as typeof fetch;

    await expect(sendWithConnectionPolicy(nested, endpoint, { method: "POST", body })).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  test.each([1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1])("uses the UTF-8 threshold at %i bytes", async size => {
    const body = "x".repeat(size);
    const capture = captureFetch();
    await sendWithConnectionPolicy(capture.execute, endpoint, { method: "POST", body });
    expect(capture.calls).toHaveLength(1);
    const sent = capture.calls[0]!.init?.body;
    if (size < 1024 * 1024) expect(sent).toBe(body);
    else {
      expect(sent instanceof Uint8Array).toBe(true);
      expect(Buffer.from(sent as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
    }
  });

  test("a dispatch rebuilt away from native preserves the original string", async () => {
    const body = "한글🦊".repeat(150_000);
    const capture = captureFetch();
    const send = providerFetch({ adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", fetch: capture.execute }, undefined, {
      httpOnly: true,
      dispatchOverride: (_input, init, execute) => execute("https://gateway.example/v1/responses", init),
    });
    await send(endpoint, { method: "POST", body });
    expect(capture.calls).toHaveLength(1);
    expect(capture.calls[0]!.init?.body).toBe(body);
  });

  test("preserves abort rejection and signal without retrying the executor", async () => {
    const controller = new AbortController();
    const failure = new DOMException("synthetic cancellation", "AbortError");
    controller.abort(failure);
    let calls = 0;
    const physical = (async (_input, init) => {
      calls++;
      expect(init?.signal).toBe(controller.signal);
      expect(init?.body instanceof Uint8Array).toBe(true);
      throw controller.signal.reason;
    }) as typeof fetch;
    await expect(sendWithConnectionPolicy(physical, endpoint, {
      method: "POST", body: "x".repeat(1024 * 1024), signal: controller.signal,
    })).rejects.toBe(failure);
    expect(calls).toBe(1);
  });
});

interface RuntimeImportScan {
  specifiers: string[];
  nonLiteralDynamicImports: string[];
}

const importTranspiler = new Bun.Transpiler({ loader: "ts" });

// Parse only the fixture in a no-lib, no-resolve virtual project. Share one async parser across this suite.
const project = resolve(repoRoot, ".virtual-import-boundary/tsconfig.json").replaceAll("\\", "/");
const fs = createVirtualFileSystem({ [project]: JSON.stringify({ compilerOptions: { noLib: true, noResolve: true, types: [] }, include: ["*.ts"] }) });
let parser: API | undefined, sourceId = 0;
afterAll(async () => { await parser?.close(); });

async function nonLiteralDynamicImports(source: string): Promise<string[]> {
  const file = project.replace(/tsconfig\.json$/, `source-${++sourceId}.ts`);
  fs.writeFile!(file, source);
  parser ??= new API({ cwd: repoRoot, fs });
  const snapshot = await parser.updateSnapshot({ openFiles: [file], fileChanges: { created: [file] } });
  try {
    const owner = await snapshot.getDefaultProjectForFile(file);
    const tree = await owner?.program.getSourceFile(file);
    if (!owner || !tree) throw new Error("Import-boundary fixture was not parsed");
    expect(await owner.program.getSyntacticDiagnostics(file)).toEqual([]);
    const imports: string[] = [];
    const visit = (node: Node): void => {
      if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        if (!argument || !isStringLiteral(argument)) imports.push(argument?.getText(tree) ?? "");
      }
      node.forEachChild(visit);
    };
    visit(tree);
    return imports;
  } finally { await snapshot.dispose(); }
}

async function runtimeImports(source: string): Promise<RuntimeImportScan> {
  return {
    specifiers: [...new Set(importTranspiler.scanImports(source).map(item => item.path))].sort(),
    nonLiteralDynamicImports: await nonLiteralDynamicImports(source),
  };
}

async function expectRuntimeImportBoundary(source: string): Promise<string[]> {
  const scan = await runtimeImports(source);
  expect(scan.nonLiteralDynamicImports).toEqual([]);
  return scan.specifiers;
}

describe("Responses fetch-helper import boundary", () => {
  test("loads only transport-owned runtime dependencies", async () => {
    expect(await expectRuntimeImportBoundary(readFileSync(helperPath, "utf8"))).toEqual([
      // Import-free sent-header registry read by the request log (#6911).
      "../../lib/outbound-credential-registry",
      "../../lib/provider-admission-wait",
      "../../lib/provider-egress",
      "../../lib/provider-tls-profile",
      "../../lib/proxy-env",
      "../../lib/redact",
      "../../lib/upstream-http-version",
      // Import-free plugin rewrite slot (src/plugins/upstream-hooks.ts).
      "../../plugins/upstream-hooks",
      // Import-free in-memory API-key cooldown registry.
      "../../providers/api-key-cooldowns",
      // Pure URL predicate leaf for pooling-relay destination checks.
      "../../providers/quota/codex-lb-url",
      "../../providers/request-pacing",
      // Import-free wire-prefix hashing at physical dispatch, after pacing and adapter rewrites.
      "../../usage/outbound-prefix",
      "../translated-messages-timing",
      // Turn-state handle redemption at the send (src/server/turn-state-handles.ts); node: built-ins only.
      "../turn-state-handles",
      // Runtime-import-free response marker distinguishes a WebSocket send from its HTTP fallback.
      "./codex-ws-response-evidence",
      // Opt-in request-body codec at the final send (#7247); runtime imports are node: built-ins only.
      "./request-compression",
      "./ws-upstream",
    ]);
  });

  test("transport timing does not load the server or request log", async () => {
    const timing = readFileSync(resolve(dirname(helperPath), "../translated-messages-timing.ts"), "utf8");
    expect(await expectRuntimeImportBoundary(timing)).toEqual(["node:async_hooks"]);
  });

  test.each([
    ["../../providers/quota/codex-lb-url.ts", ["../openai-tiers-destination"]],
    ["../../providers/openai-tiers-destination.ts", ["../adapters/openai-responses-url"]],
    ["../../usage/outbound-prefix.ts", ["../responses/completion"]],
  ])("%s loads only its pinned runtime leaf dependencies", async (path, expected) => {
    expect(await expectRuntimeImportBoundary(readFileSync(resolve(dirname(helperPath), path), "utf8"))).toEqual(expected);
  });

  test.each([
    "../../adapters/openai-responses-url.ts",
    "../../responses/completion.ts",
    "./codex-ws-response-evidence.ts",
  ])("%s has no runtime dependencies", async path => {
    expect(await expectRuntimeImportBoundary(readFileSync(resolve(dirname(helperPath), path), "utf8"))).toEqual([]);
  });

  test("regex after a control condition is not code; imports inside template substitutions are", async () => {
    const text = ['if (ready) /import(fake)/.test(label);',
      'const display = `${label}: ${import(actual)}`;', 'import("./" + label);'].join("\n");
    expect(await nonLiteralDynamicImports(text)).toEqual(["actual", '"./" + label']);
  });
  test("the guard recognizes runtime edges and ignores type-only imports", async () => {
    const scan = await runtimeImports([
      'import type { T } from "./types";',
      'import { type T2 } from "./more-types";',
      'export type { U } from "./other-types";',
      'export { type U2 } from "./more-other-types";',
      'import { a } from "./static";',
      'import "./side-effect";',
      'export { b } from "./re-export";',
      'const c = import("./dynamic");',
      'const moduleName = "./hidden";',
      'const d = import(moduleName);',
      'const e = import(`./template`);',
    ].join("\n"));
    expect(scan.specifiers).toEqual([
      "./dynamic",
      "./re-export",
      "./side-effect",
      "./static",
      "./template",
    ]);
    expect(scan.nonLiteralDynamicImports).toEqual([
      "moduleName",
      "`./template`",
    ]);
  });
});

describe("storedPoolReplayDispatchNotifier", () => {
  function pacedExecutor(options: { pacing: () => Promise<void> }) {
    const sends: string[] = [];
    const unpaced = Object.assign(
      async (input: Parameters<typeof globalThis.fetch>[0]) => {
        sends.push(String(input));
        return new Response("ok");
      },
      { preconnect: () => {} },
    );
    const wrapped = Object.assign(
      async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        await options.pacing();
        return unpaced(input, init);
      },
      { preconnect: () => {}, waitForPacing: options.pacing, unpacedFetch: unpaced },
    );
    return { wrapped, sends };
  }

  test("does not signal a dispatch when pacing admission rejects", async () => {
    // The signal bounds later account/model/combo recovery, so it has to describe a send that
    // actually happened. fetchWithHeaderTimeout awaits pacing BEFORE calling the executor, so a
    // caller signalling at its own call site would spend the budget for a request that never
    // reached the network.
    let dispatched = 0;
    const executor = pacedExecutor({ pacing: () => Promise.reject(new Error("pacing closed")) });
    const notifier = storedPoolReplayDispatchNotifier(executor.wrapped, () => { dispatched += 1; });

    await expect(fetchWithHeaderTimeout(
      "https://example.test/v1/responses",
      { method: "POST" },
      new AbortController().signal,
      1_000,
      false,
      notifier,
    )).rejects.toThrow("pacing closed");

    expect(executor.sends).toEqual([]);
    expect(dispatched).toBe(0);
  });

  test("signals after pacing admission, once per notifier, and preserves pacing", async () => {
    let dispatched = 0;
    let paced = 0;
    const order: string[] = [];
    const executor = pacedExecutor({
      pacing: async () => { paced += 1; order.push("pacing"); },
    });
    const notifier = storedPoolReplayDispatchNotifier(executor.wrapped, () => {
      dispatched += 1;
      order.push("dispatch");
    });

    const response = await fetchWithHeaderTimeout(
      "https://example.test/v1/responses",
      { method: "POST" },
      new AbortController().signal,
      1_000,
      false,
      notifier,
    );

    expect(response.status).toBe(200);
    expect(dispatched).toBe(1);
    // Pacing is still applied exactly once — a plain function wrapper would drop waitForPacing
    // and unpacedFetch, which fetchWithHeaderTimeout reads off the executor.
    expect(paced).toBe(1);
    expect(order).toEqual(["pacing", "dispatch"]);

    // A second send through the SAME notifier must not signal again. One replay is one dispatch,
    // and without the internal guard a retry inside the helper would report two.
    await fetchWithHeaderTimeout(
      "https://example.test/v1/responses",
      { method: "POST" },
      new AbortController().signal,
      1_000,
      false,
      notifier,
    );
    expect(dispatched).toBe(1);
    expect(paced).toBe(2);
  });

  test("returns the executor untouched when there is nothing to notify", () => {
    const executor = pacedExecutor({ pacing: async () => {} });
    expect(storedPoolReplayDispatchNotifier(executor.wrapped, undefined)).toBe(executor.wrapped);
  });

  // The header deadline that cut large local-model prompts: resolveConnectTimeoutMs hands a
  // non-positive budget for a local upstream with no explicit connectTimeoutMs, and the helper
  // must then arm no header clock so a slow prefill is bounded only by the caller's abort signal.
  describe("non-positive header budget arms no deadline", () => {
    const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

    async function capturedSignal(timeoutMs: number): Promise<AbortSignal> {
      let seen!: AbortSignal;
      const executor = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen = init!.signal as AbortSignal;
        // Stay open long enough that a positive budget would elapse mid-flight.
        await delay(40);
        return new Response("ok");
      }) as typeof fetch;
      await fetchWithHeaderTimeout("https://local.test/v1/responses", { method: "POST" }, new AbortController().signal, timeoutMs, false, executor);
      return seen;
    }

    test.each([0, -1])("budget %s never aborts the composed signal on its own", async timeoutMs => {
      const signal = await capturedSignal(timeoutMs);
      await delay(30);
      expect(signal.aborted).toBe(false);
    });

    test("a positive budget still arms the header clock", async () => {
      let seen!: AbortSignal;
      const executor = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen = init!.signal as AbortSignal;
        await delay(40);
        return new Response("ok");
      }) as typeof fetch;
      await fetchWithHeaderTimeout("https://public.test/v1/responses", { method: "POST" }, new AbortController().signal, 5, false, executor).catch(() => {});
      await delay(30);
      expect(seen.aborted).toBe(true);
    });
  });
  test.each([false, true])("notification failure releases the slot (pre-acquired=%s)", async preAcquired => {
    let releases = 0, sends = 0;
    const slot = { leased: true, bodyTracked: false, released: false, release() { releases += 1; } };
    const execute = Object.assign(async () => new Response("unexpected"), {
      preconnect() {},
      waitForPacing: async () => slot,
      fetchWithPacingSlot: async () => { sends += 1; return new Response("unexpected"); },
    });
    const notifier = storedPoolReplayDispatchNotifier(execute, () => { throw new Error("notification failed"); });
    await expect((async () => preAcquired
      ? notifier.fetchWithPacingSlot!(slot, "https://example.test")
      : notifier("https://example.test"))()).rejects.toThrow("notification failed");
    expect(releases).toBe(1);
    expect(sends).toBe(0);
  });
});
