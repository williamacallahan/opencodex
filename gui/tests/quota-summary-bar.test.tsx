import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { QuotaSummaryChips } from "../src/components/quota-summary-bar/QuotaSummaryBar";
import type { TFn } from "../src/i18n/shared";
import { freshQuotaReportsFromResponse } from "../src/provider-workspace/report";
import { buildQuotaSummary } from "../src/quota-summary";

const globals = ["document", "window", "navigator", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#dashboard" });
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

const now = Date.now();
const t = ((key: string) => key) as unknown as TFn;
const rows = buildQuotaSummary(freshQuotaReportsFromResponse([
  { provider: "openai", label: "OpenAI (Codex login)", updatedAt: now, quota: { weeklyPercent: 69, updatedAt: now } },
  { provider: "xai", label: "xAI Grok", updatedAt: now, quota: { weeklyPercent: 74, updatedAt: now } },
  { provider: "kimi", label: "Kimi", updatedAt: now, quota: { weeklyPercent: 31, updatedAt: now } },
], now), provider => provider);

async function mount(renderRows = rows) {
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(<QuotaSummaryChips rows={renderRows} t={t} locale="en" />);
  });
  const list = container.querySelector("ul")!;
  return {
    container,
    list,
    chip: (label: string) => [...container.querySelectorAll("a.quota-summary-chip")]
      .find(element => element.textContent?.includes(label)) as unknown as HTMLAnchorElement,
    buttons: () => [...container.querySelectorAll("button.quota-summary-scroll")] as unknown as HTMLButtonElement[],
    unmount: () => act(async () => { root.unmount(); }),
  };
}

test("WorkBuddy chip names unavailable credits so frozen funds are not called used", async () => {
  const workbuddy = buildQuotaSummary(freshQuotaReportsFromResponse([
    { provider: "workbuddy-ai", label: "WorkBuddy AI", updatedAt: now, quota: {
      updatedAt: now, workbuddyCredits: { total: 100, used: 0, remaining: 0, frozen: 100, groups: [] },
    } },
  ], now), provider => provider);
  const view = await mount(workbuddy);
  expect(view.chip("WorkBuddy AI").textContent).toContain("quotaSummary.creditsUnavailable");
  expect(view.chip("WorkBuddy AI").textContent).toContain("100%");
  await view.unmount();
});

test("WorkBuddy chip rounds its informational percentage to the nearest whole number", async () => {
  const workbuddy = buildQuotaSummary(freshQuotaReportsFromResponse([
    { provider: "workbuddy-ai", label: "WorkBuddy AI", updatedAt: now, quota: {
      updatedAt: now, workbuddyCredits: { total: 100, used: 89.6, remaining: 10.4, frozen: 0, groups: [] },
    } },
  ], now), provider => provider);
  const view = await mount(workbuddy);
  expect(view.chip("WorkBuddy AI").textContent).toContain("90%");
  await view.unmount();
});

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
  });
}

/** happy-dom does no layout, so the scroll metrics a real browser would report are stubbed. */
async function scrollMetrics(list: HTMLElement, metrics: { scrollWidth: number; clientWidth: number; scrollLeft: number }) {
  for (const [key, value] of Object.entries(metrics)) Object.defineProperty(list, key, { configurable: true, value });
  await act(async () => { list.dispatchEvent(new testWindow.Event("scroll") as unknown as Event); });
}

test("clicking a chip opens its quota modal with calendar timestamp and keeps the accounts href", async () => {
  const view = await mount();
  expect(view.chip("xAI Grok").getAttribute("href")).toBe("#providers?provider=xai&tab=accounts");
  await click(view.chip("xAI Grok"));
  const modal = view.container.querySelector("dialog.quota-summary-modal, dialog.modal-overlay")!;
  expect(modal).not.toBeNull();
  expect(modal.textContent).toContain("xAI Grok");
  expect(modal.textContent).toContain("74%");
  expect(modal.textContent).toContain("quotaSummary.dataAt");
  expect(testWindow.location.hash).toBe("#dashboard");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await click(modal.querySelector(".modal-actions, .quota-summary-modal-actions button")!);
  expect(view.container.querySelector("dialog.modal-overlay")).toBeNull();
  await view.unmount();
});

test("a modal whose provider drops out of a poll closes and stays closed when the provider returns", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  const render = (renderRows: typeof rows) => act(async () => {
    root.render(<QuotaSummaryChips rows={renderRows} t={t} locale="en" />);
  });
  try {
    await render(rows);
    const chip = [...container.querySelectorAll("a.quota-summary-chip")].find(element => element.textContent?.includes("xAI Grok"))!;
    await click(chip);
    const dialog = container.querySelector<HTMLDialogElement>("dialog.modal-overlay")!;
    expect(dialog).not.toBeNull();

    await render(rows.filter(row => row.provider !== "xai"));
    expect(container.querySelector("dialog.modal-overlay")).toBeNull();
    expect(dialog.open).toBe(false);

    await render(rows);
    expect(container.querySelector("dialog.modal-overlay")).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("popover placement shares the rounded gap with its hover bridge and updates on scroll", async () => {
  const view = await mount();
  const chip = view.chip("xAI Grok");
  let bottom = 28.25;
  Object.defineProperty(chip, "getBoundingClientRect", {
    configurable: true,
    value: () => new testWindow.DOMRect(10, bottom - 27, 150, 27),
  });
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerover", {
      bubbles: true, pointerType: "mouse", relatedTarget: document.body,
    } as never) as unknown as Event);
  });
  const popover = view.container.querySelector<HTMLElement>(".quota-summary-popover")!;
  expect(popover.style.getPropertyValue("--qs-pop-top")).toBe("35");
  expect(popover.style.getPropertyValue("--qs-pop-gap")).toBe("6.75");
  bottom = 28.75;
  await act(async () => { window.dispatchEvent(new testWindow.Event("scroll") as unknown as Event); });
  expect(popover.style.getPropertyValue("--qs-pop-top")).toBe("36");
  expect(popover.style.getPropertyValue("--qs-pop-gap")).toBe("7.25");
  await view.unmount();
});

test("the hover bridge spans chip edges beyond a narrower popover and follows resize", async () => {
  const view = await mount();
  const chip = view.chip("xAI Grok");
  Object.defineProperty(chip, "getBoundingClientRect", {
    configurable: true, value: () => new testWindow.DOMRect(10, 1, 400, 27),
  });
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerover", {
      bubbles: true, pointerType: "mouse", relatedTarget: document.body,
    } as never) as unknown as Event);
  });
  const popover = view.container.querySelector<HTMLElement>(".quota-summary-popover")!;
  let left = 20;
  Object.defineProperty(popover, "getBoundingClientRect", {
    configurable: true, value: () => new testWindow.DOMRect(left, 35, 260, 100),
  });
  await act(async () => { window.dispatchEvent(new testWindow.Event("scroll") as unknown as Event); });
  expect(popover.style.getPropertyValue("--qs-bridge-left")).toBe("-10");
  expect(popover.style.getPropertyValue("--qs-bridge-right")).toBe("-130");
  left = 30;
  await act(async () => { window.dispatchEvent(new testWindow.Event("resize") as unknown as Event); });
  expect(popover.style.getPropertyValue("--qs-bridge-left")).toBe("-20");
  expect(popover.style.getPropertyValue("--qs-bridge-right")).toBe("-120");
  await view.unmount();
});

test("following the modal accounts link that is already current re-announces it", async () => {
  const view = await mount();
  const followModalAccounts = async () => {
    await click(view.chip("Kimi"));
    const link = view.container.querySelector("dialog.modal-overlay a[href='#providers?provider=kimi&tab=accounts']")!;
    await click(link);
  };
  // The first navigation's own hashchange may arrive asynchronously; let it land before counting.
  const navigated = new Promise<void>(resolve => testWindow.addEventListener("hashchange", () => resolve(), { once: true }));
  await followModalAccounts();
  await act(async () => { await navigated; });
  let announced = 0;
  testWindow.addEventListener("hashchange", () => { announced += 1; });
  await followModalAccounts();
  expect(testWindow.location.hash).toBe("#providers?provider=kimi&tab=accounts");
  expect(announced).toBe(1);
  expect(view.container.querySelector("dialog.modal-overlay")).toBeNull();
  await view.unmount();
});

test("the popover account link navigates and preserves modified clicks", async () => {
  const view = await mount();
  await act(async () => {
    view.chip("Kimi").dispatchEvent(new testWindow.PointerEvent("pointerover", {
      bubbles: true, pointerType: "mouse", relatedTarget: document.body,
    } as never) as unknown as Event);
  });
  const popover = view.container.querySelector(".quota-summary-popover")!;
  expect(popover.getAttribute("role")).toBe("group");
  expect(popover.getAttribute("aria-label")).toBe("Kimi");
  const link = popover.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("#providers?provider=kimi&tab=accounts");
  await act(async () => {
    const modified = new testWindow.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    link.dispatchEvent(modified as unknown as Event);
    expect(modified.defaultPrevented).toBe(false);
  });
  expect(view.container.querySelector(".quota-summary-popover")).not.toBeNull();
  await click(link);
  expect(testWindow.location.hash).toBe("#providers?provider=kimi&tab=accounts");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await view.unmount();
});

test("keyboard focus reaches the account link, Escape restores the chip, and outside blur dismisses", async () => {
  const view = await mount();
  const chip = view.chip("Kimi");
  // happy-dom has no input modality: emulate :focus-visible for keyboard focus only.
  Object.defineProperty(chip, "matches", { configurable: true, value: () => true });
  await act(async () => { chip.focus(); });
  const link = view.container.querySelector<HTMLAnchorElement>(".quota-summary-popover-link")!;
  Object.defineProperty(link, "matches", { configurable: true, value: () => true });
  await act(async () => { link.focus(); });
  expect(document.activeElement).toBe(link);
  expect(view.container.querySelector(".quota-summary-popover")).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(new testWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
  });
  expect(document.activeElement).toBe(chip);
  expect(chip.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await act(async () => { chip.blur(); chip.focus(); });
  expect(view.container.querySelector(".quota-summary-popover")).not.toBeNull();
  await act(async () => { chip.blur(); });
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await view.unmount();
});

test("a touch user can follow the popover account link with one tap", async () => {
  const view = await mount();
  const chip = view.chip("Kimi");
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" } as never) as unknown as Event);
  });
  await click(chip);
  const link = view.container.querySelector(".quota-summary-popover-link")!;
  await act(async () => {
    link.dispatchEvent(new testWindow.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" } as never) as unknown as Event);
  });
  await click(link);
  expect(testWindow.location.hash).toBe("#providers?provider=kimi&tab=accounts");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await view.unmount();
});

test("the scroll buttons appear only when the chips overflow, and page the one row", async () => {
  const view = await mount();
  await scrollMetrics(view.list, { scrollWidth: 300, clientWidth: 300, scrollLeft: 0 });
  expect(view.buttons()).toHaveLength(0);

  await scrollMetrics(view.list, { scrollWidth: 1000, clientWidth: 300, scrollLeft: 0 });
  const [prev, next] = view.buttons();
  expect(prev?.textContent).toBe("«");
  expect(next?.textContent).toBe("»");
  // aria-disabled keeps a focused button focusable when it reaches its end.
  expect(prev?.getAttribute("aria-disabled")).toBe("true");
  expect(next?.getAttribute("aria-disabled")).toBe("false");

  const calls: ScrollToOptions[] = [];
  (view.list as unknown as { scrollBy: (options: ScrollToOptions) => void }).scrollBy = options => { calls.push(options); };
  await click(prev!);
  expect(calls).toHaveLength(0);
  await click(next!);
  expect(calls[0]?.left).toBe(240);

  await scrollMetrics(view.list, { scrollWidth: 1000, clientWidth: 300, scrollLeft: 700 });
  expect(view.buttons()[0]?.getAttribute("aria-disabled")).toBe("false");
  expect(view.buttons()[1]?.getAttribute("aria-disabled")).toBe("true");
  await click(view.buttons()[0]!);
  expect(calls[1]?.left).toBe(-240);

  // A chip widened without any scroll or list resize (a late web font): the stored edge says
  // "at end", but the live metrics can still scroll, so » must page instead of ignoring the press.
  Object.defineProperty(view.list, "scrollWidth", { configurable: true, value: 2000 });
  await click(view.buttons()[1]!);
  expect(calls[2]?.left).toBe(240);
  await view.unmount();
});

test("on touch the first tap shows the detail, the second opens the modal, and the chip stays usable", async () => {
  const view = await mount();
  const tap = async (label: string) => {
    const chip = view.chip(label);
    await act(async () => {
      chip.dispatchEvent(new testWindow.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" } as never) as unknown as Event);
    });
    await click(chip);
  };
  const tooltip = () => view.container.querySelector(".quota-summary-popover");
  const modal = () => view.container.querySelector("dialog.modal-overlay");
  const closeModal = async () => {
    const closeBtn = modal()?.querySelector(".quota-summary-modal-actions button");
    if (closeBtn) await click(closeBtn);
  };

  await tap("Kimi");
  expect(tooltip()?.textContent).toContain("Kimi");
  expect(testWindow.location.hash).toBe("#dashboard");
  await tap("Kimi");
  expect(tooltip()).toBeNull();
  expect(modal()?.textContent).toContain("Kimi");
  await closeModal();

  // Another round on another chip, and back on the first: nothing is left inert.
  await tap("xAI Grok");
  expect(tooltip()?.textContent).toContain("xAI Grok");
  await tap("Kimi");
  expect(tooltip()?.textContent).toContain("Kimi");
  await tap("Kimi");
  expect(tooltip()).toBeNull();
  expect(modal()?.textContent).toContain("Kimi");
  await closeModal();

  // A keyboard Enter on a chip that was just tapped (detail dismissed with Escape) opens the
  // modal instead of being read as a second tap that only reopens the detail.
  await tap("xAI Grok");
  expect(tooltip()?.textContent).toContain("xAI Grok");
  await act(async () => {
    document.dispatchEvent(new testWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
  });
  expect(tooltip()).toBeNull();
  await click(view.chip("xAI Grok"));
  expect(modal()?.textContent).toContain("xAI Grok");
  await closeModal();
  await view.unmount();
});

test("a clicked chip keeps its detail closed under the resting pointer until the pointer leaves", async () => {
  const view = await mount();
  const item = view.chip("xAI Grok").parentElement!;
  const pointer = async (type: "pointerover" | "pointerout", relatedTarget: Element | null) => {
    await act(async () => {
      item.dispatchEvent(new testWindow.PointerEvent(type, { bubbles: true, pointerType: "mouse", relatedTarget } as never) as unknown as Event);
    });
  };
  const tooltip = () => view.container.querySelector(".quota-summary-popover");

  await pointer("pointerover", document.body);
  expect(tooltip()?.textContent).toContain("xAI Grok");
  expect(view.chip("xAI Grok").getAttribute("aria-controls")).toBe(tooltip()?.id ?? "missing");
  const table = tooltip()?.querySelector("table");
  expect(table?.id).toBe(`${tooltip()?.id}-table`);
  expect(view.chip("xAI Grok").getAttribute("aria-describedby")).toBe(table?.id ?? "missing");
  expect(table?.getAttribute("aria-label")).toBeNull();
  expect(table?.textContent).toContain("74%");

  await click(view.chip("xAI Grok"));
  expect(tooltip()).toBeNull();
  // Focus moving away must not reopen the detail under a pointer that never moved.
  await act(async () => { view.chip("xAI Grok").dispatchEvent(new testWindow.FocusEvent("focusout", { bubbles: true }) as unknown as Event); });
  expect(tooltip()).toBeNull();

  await pointer("pointerout", document.body);
  await pointer("pointerover", document.body);
  expect(tooltip()?.textContent).toContain("xAI Grok");
  await view.unmount();
});

test("skips meta-muse lookup requests when /api/provider-quotas reports museOAuthConfigured is false", async () => {
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const { createRoot } = await import("react-dom/client");
  const { default: QuotaSummaryBar } = await import("../src/components/quota-summary-bar/QuotaSummaryBar");
  const { LanguageProvider } = await import("../src/i18n/provider");
  const { clearClientResourceStoresForTests } = await import("../src/client-resource");
  clearClientResourceStoresForTests();
  const urls: string[] = [];
  Object.defineProperties(globalThis, {
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: string) => {
      urls.push(input);
      if (input.endsWith("/api/provider-quotas")) {
        return new Response(JSON.stringify({ reports: rawReportsForMock(), museOAuthConfigured: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fallback request: ${input}`);
    },
  });
  const container = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(container as never);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<LanguageProvider><QuotaSummaryBar apiBase="" /></LanguageProvider>); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    expect(urls).toEqual(["/api/provider-quotas"]);
    expect(container.textContent).toContain("xAI Grok");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    clearClientResourceStoresForTests();
    for (const [k, d] of [["fetch", prevFetch], ["localStorage", prevLocalStorage], ["sessionStorage", prevSessionStorage]] as const) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});

function rawReportsForMock() {
  return [
    { provider: "openai", label: "OpenAI (Codex login)", updatedAt: now, quota: { weeklyPercent: 69, updatedAt: now } },
    { provider: "xai", label: "xAI Grok", updatedAt: now, quota: { weeklyPercent: 74, updatedAt: now } },
    { provider: "kimi", label: "Kimi", updatedAt: now, quota: { weeklyPercent: 31, updatedAt: now } },
  ];
}

test("Claude and Fable chips open modals listing >10% accounts without extra fetches and display calendar dates", async () => {
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const { createRoot } = await import("react-dom/client");
  const { default: QuotaSummaryBar } = await import("../src/components/quota-summary-bar/QuotaSummaryBar");
  const { LanguageProvider } = await import("../src/i18n/provider");
  const { clearClientResourceStoresForTests } = await import("../src/client-resource");
  const { formatQuotaDateTime } = await import("../src/intl-formatters");
  clearClientResourceStoresForTests();
  const urls: string[] = [];
  const stampedAt = Date.now() - 60_000;
  const expectedStamp = formatQuotaDateTime(stampedAt, "en");
  expect(formatQuotaDateTime(Date.UTC(2025, 11, 8, 19, 52), "en", Date.UTC(2026, 11, 8))).toMatch(/2025/);
  Object.defineProperties(globalThis, {
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: string) => {
      urls.push(input);
      if (input.endsWith("/api/provider-quotas")) {
        return new Response(JSON.stringify({
          museOAuthConfigured: false,
          reports: [
            {
              provider: "anthropic",
              label: "Anthropic Claude",
              updatedAt: stampedAt,
              quota: { weeklyPercent: 60, weeklyResetAt: now + 3_600_000, updatedAt: stampedAt },
              fable: { usedPercent: 95, resetAt: now + 7_200_000 },
              accounts: [
                { label: "alpha@example.test", remainingPercent: 45, fableRemainingPercent: 0 },
                { label: "beta@example.test", remainingPercent: 10, fableRemainingPercent: 0 },
                { label: "gamma@example.test", remainingPercent: 72, fableRemainingPercent: 5 },
              ],
            },
          ],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${input}`);
    },
  });
  const container = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(container as never);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<LanguageProvider><QuotaSummaryBar apiBase="" /></LanguageProvider>); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
    const chips = [...container.querySelectorAll("a.quota-summary-chip")];
    const claudeChip = chips.find(el => el.textContent?.includes("Anthropic Claude"))!;
    const fableChip = chips.find(el => el.textContent?.includes("Fable"))!;
    expect(claudeChip).toBeDefined();
    expect(fableChip).toBeDefined();
    expect(container.querySelector(".quota-summary-updated")?.textContent).toMatch(/[A-Za-z]+\s+\d+|[0-9]{1,2}\s+\p{L}+/u);

    await click(claudeChip);
    const claudeModal = container.querySelector("dialog.modal-overlay")!;
    expect(claudeModal).not.toBeNull();
    expect(claudeModal.textContent).toContain("gamma@example.test");
    expect(claudeModal.textContent).toContain("72% left");
    expect(claudeModal.textContent).toContain("alpha@example.test");
    expect(claudeModal.textContent).toContain("45% left");
    expect(claudeModal.textContent).not.toContain("beta@example.test");
    expect(claudeModal.textContent).toContain(expectedStamp);
    await click(claudeModal.querySelector(".quota-summary-modal-actions button")!);
    expect(container.querySelector("dialog.modal-overlay")).toBeNull();

    await click(fableChip);
    const fableModal = container.querySelector("dialog.modal-overlay")!;
    expect(fableModal).not.toBeNull();
    expect(fableModal.textContent).toContain("Fable");
    expect(fableModal.textContent).toContain("No accounts have more than 10% capacity left.");
    expect(urls).toEqual(["/api/provider-quotas"]);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    clearClientResourceStoresForTests();
    for (const [k, d] of [["fetch", prevFetch], ["localStorage", prevLocalStorage], ["sessionStorage", prevSessionStorage]] as const) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
