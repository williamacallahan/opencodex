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

const item = { name: "anthropic", label: "Anthropic Claude", authMode: "oauth", adapter: "anthropic" } as WorkspaceItem;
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

function accountsWithGrant(now: number) {
  return [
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
}

function click(element: Element) {
  element.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
}

async function renderPanel(container: HTMLElement): Promise<Root> {
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <ProviderAuthPanel item={item} apiBase="" accounts={accountsWithGrant(Date.now())} authHandlers={handlers} />
      </LanguageProvider>,
    );
  });
  return root;
}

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

  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;
  try {
    root = await renderPanel(container);
    const badges = container.querySelectorAll("button[data-anthropic-reset-badge]");
    expect(badges).toHaveLength(1);
    expect(badges[0]!.getAttribute("data-anthropic-reset-badge")).toBe("2");
    const urlsBeforeClick = [...fetchedUrls];

    await act(async () => { click(badges[0]!); });
    const modal = container.querySelector("dialog.modal-overlay")!;
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain("Claude usage-limit resets");
    expect(modal.textContent).toContain("2 of 3 remaining");
    expect(modal.textContent).toContain("OpenCodex never calls Claude usage or reset endpoints");
    expect(fetchedUrls).toEqual(urlsBeforeClick);
    expect(fetchedUrls.some(url => url.includes("reset-grant") || url.includes("anthropic.com"))).toBe(false);

    await act(async () => { click(modal.querySelector("button.btn-primary")!); });
    expect(container.querySelector("dialog.modal-overlay")).toBeNull();
  } finally {
    await act(async () => { root?.unmount(); });
    container.remove();
    for (const [k, d] of [["fetch", prevFetch], ["localStorage", prevLocalStorage], ["sessionStorage", prevSessionStorage]] as const) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});

test("dismissing the reset modal by Close, Escape, or backdrop closes the dialog and returns focus to the badge", async () => {
  const previous = (["fetch", "localStorage", "sessionStorage"] as const).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperties(globalThis, {
    fetch: { configurable: true, value: async () => Response.json({}) },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  const container = document.createElement("div");
  document.body.append(container);
  let root: Root | undefined;
  const dismissals: Record<string, (dialog: HTMLDialogElement) => void> = {
    close: dialog => click(dialog.querySelector(".modal-head button")!),
    escape: dialog => { dialog.dispatchEvent(new testWindow.Event("cancel", { cancelable: true }) as unknown as Event); },
    backdrop: dialog => click(dialog.querySelector("button.modal-backdrop-dismiss")!),
  };
  try {
    root = await renderPanel(container);
    for (const [name, dismiss] of Object.entries(dismissals)) {
      const badge = container.querySelector<HTMLButtonElement>("button[data-anthropic-reset-badge]")!;
      badge.focus();
      await act(async () => { click(badge); });
      const dialog = container.querySelector<HTMLDialogElement>("dialog.modal-overlay")!;
      expect(dialog).not.toBeNull();
      // A browser moves focus into a modal dialog; the badge must get it back afterwards.
      dialog.querySelector<HTMLButtonElement>(".modal-head button")!.focus();
      await act(async () => { dismiss(dialog); });
      expect(container.querySelector("dialog.modal-overlay"), name).toBeNull();
      expect(dialog.open, name).toBe(false);
      expect(document.activeElement, name).toBe(badge);
    }
  } finally {
    await act(async () => { root?.unmount(); });
    container.remove();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("a reset modal whose grant drops out of a poll closes and stays closed when a grant returns", async () => {
  const previous = (["fetch", "localStorage", "sessionStorage"] as const).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperties(globalThis, {
    fetch: { configurable: true, value: async () => Response.json({}) },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  const withGrant = accountsWithGrant(Date.now());
  const withoutGrant = withGrant.map(account => ({ ...account, quota: { updatedAt: account.quota.updatedAt, weeklyPercent: account.quota.weeklyPercent } }));
  const render = (accounts: typeof withGrant | typeof withoutGrant) => act(async () => {
    root.render(
      <LanguageProvider>
        <ProviderAuthPanel item={item} apiBase="" accounts={accounts} authHandlers={handlers} />
      </LanguageProvider>,
    );
  });
  try {
    await render(withGrant);
    await act(async () => { click(container.querySelector("button[data-anthropic-reset-badge]")!); });
    expect(container.querySelector("dialog.modal-overlay")).not.toBeNull();

    await render(withoutGrant);
    expect(container.querySelector("dialog.modal-overlay")).toBeNull();

    await render(withGrant);
    expect(container.querySelector("dialog.modal-overlay")).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
