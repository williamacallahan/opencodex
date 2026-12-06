import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests, hasPollTimerForTests } from "../src/client-resource";
import { DesktopStarOnboarding, STAR_ONBOARDING_KEY } from "../src/components/desktop-star-onboarding";
import { SidebarGithubRow } from "../src/components/sidebar-github-row";
import { LanguageProvider } from "../src/i18n/provider";
import { STAR_STALE_AFTER_MS_STARRED, writeStarSessionCache } from "../src/lib/github-star";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) OpenCodexDesktop/2.64.0";
const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let originalFetch: typeof globalThis.fetch;
let starState: "starred" | "not-starred" | "unauthenticated";
let nextStarGet: Promise<Response> | undefined;
let hidden: boolean;
let calls: string[];

function setup(userAgent = DESKTOP_UA) {
  win = new Window({ url: "http://127.0.0.1:10100/", settings: { navigator: { userAgent } } });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperty(win.document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
  });
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
}

beforeEach(() => {
  clearClientResourceStoresForTests();
  previous = Object.fromEntries(globals.map((k) => [k, Reflect.get(globalThis, k)])) as typeof previous;
  originalFetch = globalThis.fetch;
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  starState = "not-starred";
  nextStarGet = undefined;
  hidden = false;
  calls = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const pathname = new URL(String(input), "http://127.0.0.1").pathname;
      calls.push(`${method} ${pathname}`);
      if (pathname === "/api/update/badge") {
        return Response.json({ updateAvailable: false, unknown: true });
      }
      if (method === "POST") {
        starState = "starred";
        return Response.json({ ok: true, state: "starred", url: "https://github.com/lidge-jun/opencodex" });
      }
      if (pathname === "/api/github/star" && nextStarGet) {
        const response = nextStarGet;
        nextStarGet = undefined;
        return response;
      }
      return Response.json({ state: starState, url: "https://github.com/lidge-jun/opencodex" });
    },
  });
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  clearClientResourceStoresForTests();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  }
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: originalFetch });
  await win.happyDOM?.close?.();
});

async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

async function renderApp(enabled: boolean) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    if (!root) root = createRoot(host);
    root.render(
      <LanguageProvider>
        <DesktopStarOnboarding apiBase="" enabled={enabled} />
        <SidebarGithubRow
          apiBase=""
          enabled={enabled}
          onOpenUpdate={() => {}}
          onOpenTerminalCommand={() => {}}
        />
      </LanguageProvider>,
    );
  });
}

test("defers star checks while enabled is false and coalesces onboarding with the sidebar row", async () => {
  setup();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: undefined });
  await renderApp(false);
  await flush();
  expect(calls.filter((c) => c.endsWith("/api/github/star"))).toEqual([]);

  await renderApp(true);
  await flush(1400);
  expect(calls.filter((c) => c === "GET /api/github/star")).toHaveLength(1);
  expect(host.querySelector("dialog[open] .star-onboarding-link")).not.toBeNull();
});

test("a failed sidebar refresh cannot dismiss onboarding with an expired starred seed", async () => {
  setup();
  const expiredAt = Date.now() - STAR_STALE_AFTER_MS_STARRED - 60_000;
  const clock = spyOn(Date, "now").mockReturnValue(expiredAt);
  try {
    writeStarSessionCache("", { state: "starred" });
  } finally {
    clock.mockRestore();
  }
  let finishSidebarGet!: (response: Response) => void;
  nextStarGet = new Promise<Response>((resolve) => { finishSidebarGet = resolve; });
  await renderApp(true);
  await flush(1400);
  expect(calls.filter((c) => c === "GET /api/github/star")).toHaveLength(1);
  await act(async () => { finishSidebarGet(new Response(null, { status: 502 })); });

  expect(win.localStorage.getItem(STAR_ONBOARDING_KEY)).toBeNull();
  // The signed-in action comes from the standalone GET's not-starred response.
  expect(host.querySelector("dialog[open] .star-onboarding-link")).not.toBeNull();
  expect(host.querySelector(".sidebar-github-actions button")?.getAttribute("aria-pressed")).toBe("true");
});

test("stops polling once starred and skips visibility refetches while unstarred", async () => {
  setup();
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SidebarGithubRow
          apiBase=""
          onOpenUpdate={() => {}}
          onOpenTerminalCommand={() => {}}
        />
      </LanguageProvider>,
    );
  });
  await flush();

  expect(calls.filter((c) => c === "GET /api/github/star")).toHaveLength(1);
  expect(hasPollTimerForTests("sidebar-star:")).toBe(true);

  // Returning to visibility must not refetch `/api/github/star`.
  hidden = true;
  win.document.dispatchEvent(new win.Event("visibilitychange") as unknown as Event);
  hidden = false;
  win.document.dispatchEvent(new win.Event("visibilitychange") as unknown as Event);
  await flush();
  expect(calls.filter((c) => c === "GET /api/github/star")).toHaveLength(1);

  // Clicking star runs one POST with no trailing redundant GET and drops the poll timer.
  const starButton = host.querySelector(".sidebar-github-actions button");
  expect(starButton).toBeTruthy();
  await act(async () => {
    starButton!.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await new Promise((r) => setTimeout(r, 30));
  });
  expect(calls.filter((c) => c.endsWith("/api/github/star"))).toEqual([
    "GET /api/github/star",
    "POST /api/github/star",
  ]);
  expect(hasPollTimerForTests("sidebar-star:")).toBe(false);
});

test("reuses fresh sessionStorage cache across remounts without fetching GitHub again", async () => {
  setup();
  starState = "starred";
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SidebarGithubRow apiBase="" onOpenUpdate={() => {}} onOpenTerminalCommand={() => {}} />
      </LanguageProvider>,
    );
  });
  await flush();
  expect(calls.filter((c) => c === "GET /api/github/star")).toHaveLength(1);

  await act(async () => { root?.unmount(); root = null; });
  clearClientResourceStoresForTests();

  await renderApp(true);
  await flush(1400);
  expect(calls.filter((c) => c === "GET /api/github/star")).toHaveLength(1);
  expect(hasPollTimerForTests("sidebar-star:")).toBe(false);
  expect(host.querySelector("dialog[open]")).toBeNull();
  expect(win.localStorage.getItem(STAR_ONBOARDING_KEY)).toBe("seen");
});
