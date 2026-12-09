import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const globals = ["document", "window", "navigator", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#providers" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    requestAnimationFrame: { configurable: true, value: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) },
    cancelAnimationFrame: { configurable: true, value: (id: number) => clearTimeout(id) },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
});

test("Anthropic account row shows read-only resetGrant badge and opens detail modal with no fetches", async () => {
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperties(globalThis, {
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  const fetchedUrls: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: string) => {
      fetchedUrls.push(String(input));
      return Response.json({});
    },
  });

  const now = Date.now();
  const item = { name: "anthropic", label: "Anthropic Claude", authMode: "oauth", adapter: "anthropic" } as WorkspaceItem;
  const accounts = [
    {
      id: "seat-a",
      accountLabel: "seat-a@example.test",
      active: true,
      quotaMode: "passive" as const,
      quota: {
        updatedAt: now - 30_000,
        weeklyPercent: 25,
        resetGrant: {
          eligible: true,
          remainingCount: 2,
          totalCount: 3,
          observedAt: now - 30_000,
          validUntil: now + 3_600_000,
          source: "intercept" as const,
        },
      },
    },
    {
      id: "seat-b",
      accountLabel: "seat-b@example.test",
      active: false,
      quotaMode: "passive" as const,
      quota: { updatedAt: now - 30_000, weeklyPercent: 10 },
    },
  ];
  const handlers = {
    onLogin: () => {},
    onLogout: () => {},
    onReauth: () => {},
    onSwitchAccount: () => {},
    onPauseAccount: () => {},
    onRemoveAccount: () => {},
    onAddApiKey: async () => true,
    onSwitchApiKey: () => {},
    onRemoveApiKey: () => {},
    onEditAlias: () => {},
  };

  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ProviderAuthPanel item={item} apiBase="" accounts={accounts} authHandlers={handlers} />
        </LanguageProvider>,
      );
    });
    const badges = container.querySelectorAll("button[data-anthropic-reset-badge]");
    expect(badges).toHaveLength(1);
    expect(badges[0]!.getAttribute("data-anthropic-reset-badge")).toBe("2");
    const urlsBeforeClick = [...fetchedUrls];

    await act(async () => {
      badges[0]!.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
    });
    const modal = container.querySelector("dialog.modal-overlay")!;
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain("Claude usage-limit resets");
    expect(modal.textContent).toContain("2 of 3 remaining");
    expect(modal.textContent).toContain("OpenCodex never calls Claude usage or reset endpoints");
    expect(fetchedUrls).toEqual(urlsBeforeClick);
    expect(fetchedUrls.some(url => url.includes("reset-grant") || url.includes("anthropic.com"))).toBe(false);

    await act(async () => {
      modal.querySelector("button.btn-primary")!
        .dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
    });
    expect(container.querySelector("dialog.modal-overlay")).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    for (const [k, d] of [["fetch", prevFetch], ["localStorage", prevLocalStorage], ["sessionStorage", prevSessionStorage]] as const) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
