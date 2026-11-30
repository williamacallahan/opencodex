import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { UsageIncompleteNotice } from "../src/components/usage-incomplete-notice";
import { LanguageProvider } from "../src/i18n/provider";
import { en } from "../src/i18n/en";
import { interpolate } from "../src/i18n/shared";
import Usage from "../src/pages/Usage";

const retained = { archiveRetentionDays: 31 };
const sentence = interpolate(en["usage.retainedHistory"], { days: 31 });

/** A body shaped like each `/api/usage` answer: fresh, held with a snapshot time, source-filtered, and from a server that predates the field. */
const bodies = {
  fresh: { retainedHistory: retained },
  dated: { retainedHistory: retained, snapshotAt: "2026-09-01T10:00:00.000Z" },
  filtered: { retainedHistory: retained, snapshotWindowStart: 1, snapshotWindowEnd: 2 },
  oldServer: { historyTruncated: false },
} as const;

async function withDom<T>(run: (container: HTMLElement, testWindow: Window) => Promise<T>): Promise<T> {
  const globalKeys = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = Object.fromEntries(globalKeys.map(key => [key, Reflect.get(globalThis, key)]));
  const originalFetch = globalThis.fetch;
  const testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  clearClientResourceStoresForTests();
  const container = document.createElement("div");
  document.body.append(container);
  try {
    return await run(container as unknown as HTMLElement, testWindow);
  } finally {
    container.remove();
    globalThis.fetch = originalFetch;
    clearClientResourceStoresForTests();
    testWindow.close();
    for (const key of globalKeys) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  }
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

test("the notice names the archive retention once per answer that carries the field, and never for an older server", async () => {
  await withDom(async container => {
    const { createRoot } = await import("react-dom/client");
    for (const [name, body] of Object.entries(bodies)) {
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(LanguageProvider, null, createElement(UsageIncompleteNotice, { data: body })));
      });
      const text = container.textContent ?? "";
      expect(occurrences(text, sentence)).toBe(name === "oldServer" ? 0 : 1);
      await act(async () => { root.unmount(); });
    }
  });
});

test("the provider picker keeps the incomplete warning but omits the retention notice", async () => {
  await withDom(async container => {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(container);
    const render = async (data: unknown) => {
      await act(async () => {
        root.render(createElement(LanguageProvider, null, createElement(UsageIncompleteNotice, { data, retention: false })));
      });
      return container.textContent ?? "";
    };
    expect(await render({ retainedHistory: retained })).toBe("");
    const text = await render({ usageIncomplete: true, retainedHistory: retained });
    expect(occurrences(text, en["usage.incomplete"])).toBe(1);
    expect(text).not.toContain(sentence);
    await act(async () => { root.unmount(); });
  });
});

test("a malformed retention is ignored, and the incomplete notice keeps its own wording and condition", async () => {
  await withDom(async container => {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(container);
    const render = async (data: unknown) => {
      await act(async () => {
        root.render(createElement(LanguageProvider, null, createElement(UsageIncompleteNotice, { data })));
      });
      return container.textContent ?? "";
    };
    expect(await render({ retainedHistory: { archiveRetentionDays: "31" } })).toBe("");
    expect(await render({ retainedHistory: { archiveRetentionDays: 0 } })).toBe("");
    const incompleteOnly = await render({ usageIncomplete: true });
    expect(incompleteOnly).toContain(en["usage.incomplete"]);
    expect(incompleteOnly).not.toContain("live ledger");
    const both = await render({ usageIncomplete: true, retainedHistory: retained });
    expect(occurrences(both, en["usage.incomplete"])).toBe(1);
    expect(occurrences(both, sentence)).toBe(1);
    await act(async () => { root.unmount(); });
  });
});

test("Usage shows the retained-history notice beside, not instead of, the older truncation notice", async () => {
  await withDom(async (container, testWindow) => {
    globalThis.fetch = (async () => Response.json({
      range: "30d", surface: "all",
      sourceFilter: { client: "all", device: { kind: "all" } }, legacyUnclassifiedRequests: 0,
      since: null, generatedAt: Date.now(),
      summary: {
        requests: 0, measuredRequests: 0, reportedRequests: 0, unreportedRequests: 0, unsupportedRequests: 0,
        estimatedRequests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0,
        totalTokens: 0, coverageRatio: 1,
      },
      days: [], models: [], providers: [],
      historyTruncated: true, truncatedPrefixBytes: 1, entriesTruncated: false, entriesDropped: 0,
      retainedHistory: retained,
    })) as typeof fetch;
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(LanguageProvider, null, createElement(Usage, { apiBase: "http://usage-retained-history-test" })));
    });
    const deadline = Date.now() + 1_000;
    while (!(container.textContent ?? "").includes(sentence)) {
      if (Date.now() >= deadline) throw new Error("retained-history notice did not render");
      await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 10)); });
    }
    const text = container.textContent ?? "";
    expect(occurrences(text, sentence)).toBe(1);
    expect(text).toContain("Totals cover available history only because older usage was not loaded.");
    await act(async () => { root.unmount(); });
  });
});
