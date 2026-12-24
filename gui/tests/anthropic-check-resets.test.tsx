/**
 * "Check resets" on the Claude accounts tab: a runner asks Claude Code, the tab reads the outcome.
 * Nothing here can spend a reset.
 */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Map<string, PropertyDescriptor | undefined>;
let browser: Window;
let root: Root | undefined;
let host: HTMLElement;
let requests: string[];
let posted: string[];
let reloads: string[];
let online: boolean;
let feedState: string | null;
let resets: Record<string, { status: string; checkedAt: number }>;

const job = (state: string) => ({ id: "job-1", kind: "check-resets", state, createdAt: 1 });
const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeEach(() => {
  previous = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  browser = new Window({ url: "http://localhost/#providers" });
  requests = [];
  posted = [];
  reloads = [];
  online = true;
  feedState = null;
  resets = {};
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: browser.document },
    window: { configurable: true, value: browser },
    navigator: { configurable: true, value: browser.navigator },
    localStorage: { configurable: true, value: browser.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    fetch: {
      configurable: true,
      writable: true,
      value: async (input: string, init?: RequestInit) => {
        const url = String(input);
        if (!url.includes("/api/harness-jobs")) return answer({});
        requests.push(`${init?.method ?? "GET"} ${url}`);
        if (init?.method === "POST") {
          posted.push(String(init.body));
          return answer({ job: job("queued") });
        }
        return answer({ runners: { "check-resets": { online, lastSeenAt: 1 } }, jobs: feedState ? { "check-resets": job(feedState) } : {}, resets });
      },
    },
  });
  jest.useFakeTimers();
  host = browser.document.createElement("div") as unknown as HTMLElement;
  browser.document.body.append(host as never);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  jest.useRealTimers();
  browser.close();
  for (const key of globals) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function settle(advanceMs = 0): Promise<void> {
  await act(async () => {
    if (advanceMs) jest.advanceTimersByTime(advanceMs);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

const account = (id: string, quota: Record<string, unknown> = {}) => ({
  id, accountLabel: `${id}@example.test`, active: false, quotaMode: "passive" as const,
  quota: { updatedAt: Date.now(), weeklyPercent: 100, ...quota },
});

const handlers = {
  onLogin: () => {},
  onLogout: () => {},
  onReauth: () => {},
  onSwitchAccount: () => {},
  onRemoveAccount: () => {},
  onPauseAccount: () => {},
  onEditAlias: () => {},
  onSwitchApiKey: () => {},
  onRemoveApiKey: () => {},
  onAddApiKey: async () => true,
  onRetryAccounts: (provider: string) => { reloads.push(provider); },
};

async function mount(name = "anthropic"): Promise<void> {
  const item = { name, label: name, authMode: "oauth", adapter: name, baseUrl: "" } as WorkspaceItem;
  const accounts = [
    account("available", { resetGrant: { eligible: true, remainingCount: 1, observedAt: Date.now() } }),
    account("none"),
    account("signin"),
    account("unknown"),
    account("unchecked"),
    account("badgeless"),
    account("zero", { resetGrant: { eligible: false, remainingCount: 0, observedAt: Date.now() } }),
  ];
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <ProviderAuthPanel item={item} apiBase="" oauth={{ loggedIn: true }} accounts={accounts} authHandlers={handlers} />
      </LanguageProvider>,
    );
  });
  await settle();
}

const checkButton = () =>
  [...host.querySelectorAll("button")].find(candidate => candidate.textContent?.trim() === "Check for unused resets") as HTMLButtonElement | undefined;
const summary = () => [...host.querySelector(".pwi-auth-reset-summary")!.children].map(part => part.textContent);
const lines = () => [...host.querySelectorAll(".pwi-auth-acct")].map(row => row.querySelector(".pwi-auth-reset-line")?.textContent ?? "");

test("each account shows what the last check found once: a reset badge or a line", async () => {
  resets = {
    available: { status: "available", checkedAt: 1 },
    none: { status: "none", checkedAt: 1 },
    signin: { status: "sign_in_needed", checkedAt: 1 },
    unknown: { status: "unknown", checkedAt: 1 },
    badgeless: { status: "available", checkedAt: 1 },
    zero: { status: "none", checkedAt: 1 },
  };
  await mount();

  expect(lines()).toEqual(["", "No unused reset", "Sign in to this account in Claude Code to see unused resets", "Could not tell whether there is an unused reset", "", "1 reset(s)", ""]);
  expect([...host.querySelectorAll("[data-anthropic-reset-badge]")].map(badge => badge.textContent)).toEqual(["1", "0"]);
  expect(summary()).toEqual(["Unused reset: available@example.test, badgeless@example.test", "Sign-in needed: signin@example.test", "No answer: unknown@example.test", expect.stringContaining("Checked ")]);
  await settle(60_000);
  expect(requests).toEqual(["GET /api/harness-jobs"]);
});

test("Check resets waits for the job, then reloads the accounts once", async () => {
  await mount();
  expect(summary()).toEqual([]);
  await act(async () => { checkButton()!.click(); });
  await settle();

  expect(posted).toEqual([JSON.stringify({ kind: "check-resets" })]);
  expect(checkButton()!.disabled).toBe(true);
  expect(host.textContent).toContain("Checking for unused resets");

  feedState = "done";
  resets = { none: { status: "none", checkedAt: 2 } };
  await settle(3_000);
  expect(lines()[1]).toBe("No unused reset");
  expect(checkButton()!.disabled).toBe(false);
  expect(summary()).toEqual(["No unused reset found", expect.stringContaining("Checked ")]);
  expect(reloads).toEqual(["anthropic"]);
  await settle(60_000);
  expect(requests).toHaveLength(3);
});

test("leaving the accounts tab stops the job reads", async () => {
  feedState = "running";
  await mount();
  await settle(3_000);
  expect(requests).toHaveLength(2);

  await act(async () => { root?.unmount(); });
  root = undefined;
  await settle(60_000);
  expect(requests).toHaveLength(2);
});

test("an offline runner is named, and Check resets still asks again", async () => {
  online = false;
  await mount();
  expect(host.textContent).toContain("The computer that checks for unused resets is offline.");

  // A request nobody picks up is not reported as progress.
  await act(async () => { checkButton()!.click(); });
  await settle();
  feedState = "queued";
  await settle(3_000);
  expect(host.textContent).not.toContain("Checking for unused resets");
  expect(host.textContent).toContain("The computer that checks for unused resets is offline.");

  // It may be back by now, so the button is the way to find out.
  online = true;
  await act(async () => { checkButton()!.click(); });
  await settle();
  expect(posted).toHaveLength(2);
  feedState = "done";
  await settle(3_000);
  expect(host.textContent).not.toContain("offline");
});

test("a hidden page stops the job reads and catches up when it is shown", async () => {
  feedState = "running";
  await mount();
  const show = (state: string) => {
    Object.defineProperty(browser.document, "visibilityState", { configurable: true, value: state });
    browser.document.dispatchEvent(new browser.Event("visibilitychange"));
  };
  show("hidden");
  await settle(3_000);
  await settle(60_000);
  expect(requests).toHaveLength(1);

  feedState = "done";
  show("visible");
  await settle();
  expect(requests).toHaveLength(2);
  expect(checkButton()!.disabled).toBe(false);
  expect(reloads).toEqual(["anthropic"]);
});

test("a failed check says so and can be asked again", async () => {
  feedState = "failed";
  await mount();

  expect(host.textContent).toContain("Could not check for unused resets.");
  expect(checkButton()!.disabled).toBe(false);
  expect(reloads).toEqual([]);
});

test("other providers have no reset check and read nothing for it", async () => {
  await mount("xai");

  expect(checkButton()).toBeUndefined();
  expect(requests).toEqual([]);
});
