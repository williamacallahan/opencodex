import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import * as assetDeadline from "../src/asset-deadline";
import { LanguageProvider, useI18n } from "../src/i18n";
import { mountDashboard } from "../src/i18n/bootstrap";
import { loadLocale } from "../src/i18n/catalogs";
import { getActiveLocale, LOCALES, localeDisplayName } from "../src/i18n/shared";
import { Select } from "../src/ui";

// lidge-jun's review asked for a rendered language-switch smoke test demonstrating the
// Traditional Chinese UI in the actual application surface. Two independent SSR renders (en,
// then zh-TW) can pass even if the language selector itself is broken. This test mounts a real
// GUI surface — the sidebar nav rows plus the language <Select> from the sidebar footer — into
// one live root, starts in English, selects 繁體中文 through the actual selector UI, and asserts
// the *same* DOM flips to Traditional Chinese, that the choice persists to localStorage, and
// that document.documentElement.lang tracks the locale.

const NAV_TKEYS = [
  "nav.dashboard",
  "nav.connect",
  "nav.codexSet",
  "nav.providers",
  "nav.models",
  "nav.subagents",
  "nav.usageLogs",
  "nav.remote",
] as const;

function NavRows() {
  const t = useI18n().t;
  return (
    <nav>
      {NAV_TKEYS.map((k) => (
        <span key={k} data-nav={k} className="nav-row">
          {t(k)}
        </span>
      ))}
    </nav>
  );
}

/** Mirror App.tsx's sidebar footer: nav rows + language <Select> wiring to setLocale. */
function LanguageSurface() {
  const { locale, setLocale, t } = useI18n();
  return (
    <div className="sidebar-foot">
      <NavRows />
      <Select
        value={locale}
        options={LOCALES.map((l) => ({ value: l.code, label: localeDisplayName(l.code) }))}
        onChange={(v) => setLocale(v as typeof locale)}
        label={t("lang.label")}
        placement="right"
        portal={false}
      />
    </div>
  );
}

const domGlobals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
type DomGlobal = (typeof domGlobals)[number];
let previousDom: Record<DomGlobal, PropertyDescriptor | undefined>;
let previousNavigator: object | undefined;
let previousLanguageDescriptor: PropertyDescriptor | undefined;
let testWindowLanguageDescriptor: PropertyDescriptor | undefined;
let testWindow: Window;
let mountedRoot: Root | null;
let domIsSetup = false;

function restoreOwnProperty(target: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else Reflect.deleteProperty(target, key);
}

function setupDom(): void {
  previousDom = Object.fromEntries(
    domGlobals.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  ) as typeof previousDom;

  const navigatorValue = Reflect.get(globalThis, "navigator");
  previousNavigator = typeof navigatorValue === "object" && navigatorValue !== null ? navigatorValue : undefined;
  previousLanguageDescriptor = previousNavigator
    ? Object.getOwnPropertyDescriptor(previousNavigator, "language")
    : undefined;

  testWindow = new Window({ url: "http://localhost/" });
  testWindowLanguageDescriptor = Object.getOwnPropertyDescriptor(testWindow.navigator, "language");
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mountedRoot = null;
  domIsSetup = true;
}

async function teardownDom(): Promise<void> {
  if (!domIsSetup) return;

  if (mountedRoot) {
    await act(async () => mountedRoot?.unmount());
    mountedRoot = null;
  }

  restoreOwnProperty(testWindow.navigator, "language", testWindowLanguageDescriptor);
  for (const k of domGlobals) restoreOwnProperty(globalThis, k, previousDom[k]);
  if (previousNavigator) restoreOwnProperty(previousNavigator, "language", previousLanguageDescriptor);

  domIsSetup = false;
  await testWindow.happyDOM?.close?.();
}

beforeEach(() => {
  setupDom();
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
});

afterEach(async () => {
  await teardownDom();
});

async function createDashboardRoot(): Promise<Root> {
  const host = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(host);
  const { createRoot } = await import("react-dom/client");
  mountedRoot = createRoot(host);
  return mountedRoot;
}

async function mountSurface(Surface = LanguageSurface): Promise<void> {
  const root = await createDashboardRoot();
  await act(async () => {
    root.render(<LanguageProvider><Surface /></LanguageProvider>);
  });
}

function navLabels(): string[] {
  return [...testWindow.document.querySelectorAll<HTMLElement>("[data-nav]")].map((n) => n.textContent ?? "");
}

async function openSelect(): Promise<void> {
  const trigger = testWindow.document.querySelector<HTMLButtonElement>('[aria-haspopup]');
  if (!trigger) throw new Error("language select trigger missing");
  await act(async () => trigger.click());
}

function optionLabels(): string[] {
  return [...testWindow.document.querySelectorAll<HTMLElement>('[role="option"]')].map((o) => o.textContent ?? "");
}

async function choose(labels: string[]): Promise<void> {
  await openSelect();
  const option = [...testWindow.document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((o) => labels.includes(o.textContent ?? ""));
  if (!option) throw new Error(`option ${labels.join("/")} missing; got ${optionLabels().join(",")}`);
  const chosen = LOCALES.find(({ code }) => labels.includes(localeDisplayName(code)));
  if (!chosen) throw new Error(`Unknown language: ${labels.join("/")}`);
  await act(async () => {
    option.click();
    await loadLocale(chosen.code);
  });
}

test("the saved language renders on boot without overwriting a newer stored choice", async () => {
  localStorage.setItem("ocx-lang", "ja");
  const root = await createDashboardRoot();
  let releaseScreen!: (screen: { default: typeof LanguageSurface }) => void;
  const screen = new Promise<{ default: typeof LanguageSurface }>(resolve => { releaseScreen = resolve; });
  let screenRequested = false;
  await act(async () => {
    const boot = mountDashboard(root, () => { screenRequested = true; return screen; });
    expect(screenRequested).toBe(true);
    await loadLocale("ja");
    expect(navLabels()).toEqual([]);
    localStorage.setItem("ocx-lang", "de");
    releaseScreen({ default: LanguageSurface });
    await boot;
  });
  expect(navLabels()).toContain("ダッシュボード");
  expect(navLabels()).not.toContain("Dashboard");
  expect(getActiveLocale()).toBe("ja");
  expect(testWindow.document.documentElement.lang).toBe("ja");
  expect(localStorage.getItem("ocx-lang")).toBe("de");
});

test("a stalled screen shows localized startup status and then offers reload", async () => {
  localStorage.setItem("ocx-lang", "ja");
  await loadLocale("ja");
  const root = await createDashboardRoot();
  const error = spyOn(console, "error").mockImplementation(() => {});
  const reload = spyOn(testWindow.location, "reload").mockImplementation(() => {});
  let finishScreen!: (screen: { default: typeof LanguageSurface }) => void;
  const screen = new Promise<{ default: typeof LanguageSurface }>(resolve => { finishScreen = resolve; });
  let boot!: Promise<void>;
  jest.useFakeTimers();
  try {
    await act(async () => { boot = mountDashboard(root, () => screen, { screenMs: 10 }); });
    const status = document.querySelector('[role="status"]');
    expect(status?.textContent).toBe("読み込み中…");
    expect(status?.getAttribute("lang")).toBe("ja");
    expect(navLabels()).toEqual([]);
    await act(async () => {
      jest.advanceTimersByTime(10);
      await boot;
    });
    expect(error).toHaveBeenCalledWith("Could not load the dashboard screen.", expect.any(Error));
    expect(document.querySelector('[role="status"]')).toBeNull();
    const alert = document.querySelector('[role="alert"]');
    const button = alert?.querySelector("button");
    expect(button?.textContent).toBe("再読み込み");
    await act(async () => {
      finishScreen({ default: LanguageSurface });
      button?.click();
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alert"]')).toBe(alert);
    expect(localStorage.getItem("ocx-lang")).toBe("ja");
  } finally {
    jest.useRealTimers();
    reload.mockRestore();
    error.mockRestore();
  }
});

test("a stalled saved catalog settles in English without changing the preference", async () => {
  localStorage.setItem("ocx-lang", "pt");
  const root = await createDashboardRoot();
  const localeMs = 10;
  const stalled = new Promise<never>(() => {});
  const withDeadline = assetDeadline.withAssetDeadline;
  const asset = spyOn(assetDeadline, "withAssetDeadline").mockImplementation(
    <T,>(request: Promise<T>, deadlineMs?: number) => withDeadline(deadlineMs === localeMs ? stalled : request, deadlineMs),
  );
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let boot!: Promise<void>;
  jest.useFakeTimers();
  try {
    await act(async () => {
      boot = mountDashboard(root, async () => ({ default: LanguageSurface }), { localeMs, screenMs: 50 });
    });
    const status = document.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Carregando…");
    expect(status?.getAttribute("lang")).toBe("pt-BR");
    expect(navLabels()).toEqual([]);
    await act(async () => {
      jest.advanceTimersByTime(localeMs);
      await boot;
    });
    expect(warn).toHaveBeenCalledWith("Could not load the dashboard language; using English.", expect.any(Error));
    expect(navLabels()).toContain("Dashboard");
    expect(getActiveLocale()).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("ocx-lang")).toBe("pt");
  } finally {
    jest.useRealTimers();
    asset.mockRestore();
    warn.mockRestore();
  }
});

test("a rejected language selection leaves the visible and saved language unchanged", async () => {
  localStorage.setItem("ocx-lang", "en");
  await mountSurface();
  await openSelect();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find(entry => entry.textContent === "Türkçe");
  if (!option) throw new Error("Turkish language option is missing");
  const failure = new Error("Catalog unavailable");
  const asset = spyOn(assetDeadline, "withAssetDeadline").mockImplementationOnce(async () => { throw failure; });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await act(async () => option.click());
    expect(warn).toHaveBeenCalledWith("Could not load the dashboard language.", failure);
    expect(navLabels()).toContain("Dashboard");
    expect(getActiveLocale()).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("ocx-lang")).toBe("en");
    const reload = spyOn(testWindow.location, "reload").mockImplementation(() => {});
    try {
      expect(document.querySelector('.toast-notice[role="status"]')?.textContent).toContain("Türkçe");
      const retry = document.querySelector<HTMLButtonElement>(".toast-notice-copy button");
      expect(retry?.textContent).toBe("Reload");
      await act(async () => { retry?.click(); });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem("ocx-lang")).toBe("en");
    } finally { reload.mockRestore(); }
  } finally {
    asset.mockRestore();
    warn.mockRestore();
  }
});

test("reselecting the visible language supersedes a pending selection", async () => {
  localStorage.setItem("ocx-lang", "en");
  function LanguageChoices() {
    const { setLocale } = useI18n();
    return <><NavRows /><button type="button" onClick={() => setLocale("vi")}>Tiếng Việt</button>
      <button type="button" onClick={() => setLocale("en")}>English</button></>;
  }
  await mountSurface(LanguageChoices);
  const [vietnamese, english] = testWindow.document.querySelectorAll("button");
  await act(async () => {
    vietnamese!.click();
    expect(localStorage.getItem("ocx-lang")).toBe("en");
    english!.click();
    await loadLocale("vi");
  });
  expect(navLabels()).toContain("Dashboard");
  expect(getActiveLocale()).toBe("en");
  expect(testWindow.document.documentElement.lang).toBe("en");
  expect(localStorage.getItem("ocx-lang")).toBe("en");
});

test("French Advanced search still finds a card by its English term", async () => {
  localStorage.setItem("ocx-lang", "fr");
  await loadLocale("fr");
  const { default: AdvancedHub } = await import("../src/pages/AdvancedHub");
  await mountSurface(() => <AdvancedHub navigate={() => {}} />);
  const input = testWindow.document.querySelector<HTMLInputElement>('input[type="search"]');
  if (!input) throw new Error("Advanced search input is missing");
  await act(async () => {
    Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")?.set?.call(input, "Debug");
    input.dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
    input.dispatchEvent(new testWindow.Event("change", { bubbles: true }) as unknown as Event);
  });
  expect(testWindow.document.querySelector('[role="status"]')).not.toBeNull();
  expect(testWindow.document.body.textContent).toContain("Débogage");
});

describe("zh-TW language switch on the real GUI surface", () => {
  test("same mounted root starts English and flips to Traditional Chinese", async () => {
    await mountSurface();
    expect(navLabels()).toContain("Dashboard");
    expect(navLabels()).toContain("Providers");
    expect(navLabels()).toContain("Subagents");
    expect(navLabels()).toContain("Usage & Logs");
    expect(navLabels()).toContain("Route");
    expect(navLabels()).toContain("Remote Link");

    await choose(["繁體中文"]);

    expect(navLabels()).toContain("儀表板");
    expect(navLabels()).toContain("供應商");
    expect(navLabels()).toContain("子代理");
    expect(navLabels()).toContain("用量與日誌");
    expect(navLabels()).toContain("路由");
    expect(navLabels()).not.toContain("Providers");
    expect(navLabels()).not.toContain("Subagents");
    expect(navLabels()).not.toContain("Route");

    expect(localStorage.getItem("ocx-lang")).toBe("zh-TW");
    expect(testWindow.document.documentElement.lang).toBe("zh-TW");
  });

  test("switching to Simplified Chinese afterwards keeps the picker functional", async () => {
    await mountSurface();
    await choose(["繁體中文"]);
    await choose(["中文"]);
    expect(navLabels()).toContain("仪表盘");
    expect(navLabels()).toContain("子代理");
    expect(localStorage.getItem("ocx-lang")).toBe("zh");
  });

  test("teardown restores the original global property descriptors", async () => {
    const expectedDom = Object.fromEntries(domGlobals.map((k) => [k, previousDom[k]])) as typeof previousDom;
    const originalNavigator = previousNavigator;
    const expectedLanguageDescriptor = previousLanguageDescriptor;
    const smokeNavigator = testWindow.navigator;
    const expectedSmokeLanguageDescriptor = testWindowLanguageDescriptor;

    await teardownDom();

    for (const k of domGlobals) {
      expect(Object.getOwnPropertyDescriptor(globalThis, k)).toEqual(expectedDom[k]);
    }
    if (originalNavigator) {
      expect(Object.getOwnPropertyDescriptor(originalNavigator, "language")).toEqual(expectedLanguageDescriptor);
    }
    expect(Object.getOwnPropertyDescriptor(smokeNavigator, "language")).toEqual(expectedSmokeLanguageDescriptor);
  });
});

describe("French language switch on the real GUI surface", () => {
  test("switches to French, persists it, switches back, and restores globals", async () => {
    const expectedDom = Object.fromEntries(domGlobals.map((k) => [k, previousDom[k]])) as typeof previousDom;
    const originalNavigator = previousNavigator;
    const expectedLanguageDescriptor = previousLanguageDescriptor;
    const smokeNavigator = testWindow.navigator;
    const expectedSmokeLanguageDescriptor = testWindowLanguageDescriptor;

    await mountSurface();
    expect(navLabels()).toContain("Dashboard");

    await choose(["Français"]);

    expect(navLabels()).toEqual([
      "Tableau de bord",
      "Routage",
      "Codex",
      "Fournisseurs",
      "Modèles",
      "Sous-agents",
      "Utilisation et journaux",
      "Lien distant",
    ]);
    expect(localStorage.getItem("ocx-lang")).toBe("fr");
    expect(testWindow.document.documentElement.lang).toBe("fr");

    await choose(["English"]);

    expect(navLabels()).toContain("Dashboard");
    expect(navLabels()).toContain("Providers");
    expect(localStorage.getItem("ocx-lang")).toBe("en");
    expect(testWindow.document.documentElement.lang).toBe("en");

    await teardownDom();

    for (const k of domGlobals) {
      expect(Object.getOwnPropertyDescriptor(globalThis, k)).toEqual(expectedDom[k]);
    }
    if (originalNavigator) {
      expect(Object.getOwnPropertyDescriptor(originalNavigator, "language")).toEqual(expectedLanguageDescriptor);
    }
    expect(Object.getOwnPropertyDescriptor(smokeNavigator, "language")).toEqual(expectedSmokeLanguageDescriptor);
  });
});
