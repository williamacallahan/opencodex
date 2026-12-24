/**
 * The Prices page. The hub stores the fits and does arithmetic, so the cost to protect is requests:
 * one report per opening, a job read only while a job is open, and one report after it ends.
 */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { resolveAppHashChange } from "../src/app-routing";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import { groupForPage } from "../src/nav-groups";
import Prices, { type CapacityResponse } from "../src/pages/Prices";

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT", "IntersectionObserver", "__APP_VERSION__"] as const;
let previous: Map<string, PropertyDescriptor | undefined>;
let browser: Window;
let root: Root | undefined;
let host: HTMLElement;
let requests: string[];
let report: CapacityResponse;
let reportStatus: number;
let feedJob: { state: string; error?: string };
let posted: string[];

const job = (state: string, extra: Record<string, unknown> = {}) =>
  ({ id: "job-1", kind: "recalculate-prices" as const, state: state as "queued", createdAt: 1, ...extra });

function row(provider: CapacityResponse["rows"][number]["provider"], plan: string, planLabel: string, label: string, total: number, relativeError: number | null = 0.02) {
  return {
    provider, plan, planLabel, model: label.toLowerCase().replaceAll(" ", "-"), label,
    effectivePrice: { uncachedInput: 0.03, cacheWrite: plan === "max_20x" ? 0.0375 : 0.03, cacheRead: 0.0015, output: 0.15 },
    week: { total, newInput: total * 0.022, cachedInput: total * 0.9755, output: total * 0.0025 }, uncachedWeekTotal: total / 10,
    relativeError, note: null as string | null, method: null as string | null,
  };
}

const update = (calculatedAt: string, extra: Partial<CapacityResponse["updates"]["openai"]> = {}) =>
  ({ calculatedAt, source: "recalculated" as const, stale: false, ...extra });

function baseReport(): CapacityResponse {
  const at = "2026-12-23T20:00:00.000Z";
  return {
    updates: { openai: update(at), anthropic: update(at), antigravity: update(at) },
    period: "ordinary",
    promotion: null,
    job: null,
    runner: { online: true, lastSeenAt: 1 },
    mix: { newInput: 0.022, cachedInput: 0.9755, output: 0.0025 },
    providerMethods: { anthropic: "How Claude was measured." },
    rows: [
      { ...row("anthropic", "max_20x", "Claude Max", "Claude Opus", 7_900_000_000), note: "A note on Opus.", method: "How Opus was measured." },
      { ...row("anthropic", "max_20x", "Claude Max", "Claude Fable", 1_100_000_000), note: "A note on Fable." },
      row("openai", "pro", "ChatGPT Pro", "GPT Sol", 12_300_000_000),
      row("openai", "pro", "ChatGPT Pro", "GPT Terra", 24_600_000_000, null),
      row("openai", "pro", "ChatGPT Pro", "GPT Luna", 52_700_000_000, 0.15),
      row("openai", "promax", "ChatGPT Pro Large", "GPT Sol", 30_700_000_000),
      row("openai", "promax", "ChatGPT Pro Large", "GPT Terra", 61_400_000_000, null),
      row("antigravity", "ultra_20x", "Google AI", "Gemini Neon", 9_400_000_000),
      row("antigravity", "ultra_20x", "Google AI", "Claude Opus", 136_000_000),
    ],
  };
}

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

beforeEach(() => {
  previous = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  browser = new Window({ url: "http://localhost/#prices" });
  requests = [];
  posted = [];
  report = baseReport();
  reportStatus = 200;
  feedJob = { state: "running" };
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: browser.document },
    window: { configurable: true, value: browser },
    navigator: { configurable: true, value: browser.navigator },
    localStorage: { configurable: true, value: browser.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    __APP_VERSION__: { configurable: true, value: "test" },
    IntersectionObserver: { configurable: true, value: class { observe() {} disconnect() {} unobserve() {} takeRecords() { return []; } } },
    fetch: {
      configurable: true,
      writable: true,
      value: async (input: string, init?: RequestInit) => {
        const url = String(input);
        requests.push(`${init?.method ?? "GET"} ${url.replace("http://hub", "")}`);
        if (url.includes("/api/subscription-capacity")) {
          const period = url.endsWith("period=now") ? "now" as const : "ordinary" as const;
          return answer({ ...report, period }, reportStatus);
        }
        if (url.endsWith("/api/harness-jobs") && init?.method === "POST") {
          posted.push(String(init.body));
          return answer({ job: job("queued") });
        }
        if (url.endsWith("/api/harness-jobs")) {
          return answer({ runners: { "recalculate-prices": report.runner }, jobs: { "recalculate-prices": job(feedJob.state, { error: feedJob.error }) }, resets: {} });
        }
        return answer({}, 503);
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
  clearClientResourceStoresForTests();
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

async function mount(): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><Prices apiBase="http://hub" /></LanguageProvider>);
  });
  await settle();
}

const button = (text: string) =>
  [...host.querySelectorAll("button")].find(candidate => candidate.textContent?.trim() === text) as HTMLButtonElement;
const press = async (text: string) => { await act(async () => { button(text).click(); }); await settle(); };
const reports = () => requests.filter(request => request.includes("/api/subscription-capacity")).length;
const jobReads = () => requests.filter(request => request === "GET /api/harness-jobs").length;
/** The cells of the first row for this model. */
const cells = (model: string) =>
  [...[...host.querySelectorAll("tbody tr")].find(line => line.firstElementChild?.textContent?.startsWith(model))!.children].map(cell => cell.textContent);

test("one table groups every plan and splits a week's tokens and prices by kind", async () => {
  await mount();

  expect(host.querySelectorAll("table")).toHaveLength(1);
  // The larger ChatGPT plan is a sentence, not rows.
  expect([...host.querySelectorAll(".prices-plan")].map(line => line.textContent)).toEqual([
    "Claude MaxIn cached requests, new input is billed at the cache write price.",
    "ChatGPT ProChatGPT Pro Large gets 2.5 times the tokens of ChatGPT Pro, at about the same price per token.",
    "Google AI",
  ]);
  expect([...host.querySelectorAll("thead tr")[1]!.children].map(cell => cell.textContent))
    .toEqual(["Total", "New input", "Cache reads", "Output", "New input", "Cache writes", "Cache reads", "Output"]);
  // One unit per column, so a longer number is a larger one.
  expect(cells("Claude Opus")).toEqual(["Claude Opus", "7.90B", "173.8M", "7.71B", "19.75M", "$0.030", "$0.038", "$0.0015", "$0.15"]);
  expect([...host.querySelectorAll("tbody .prices-total")].map(cell => cell.textContent))
    .toEqual(["7.90B", "1.10B", "12.30B", "24.60B", "52.70B", "9.40B", "0.14B"]);
  // What sets a row apart is on the row.
  expect(cells("GPT Terra")[0]).toBe("GPT TerraNot measured yet");
  expect(cells("GPT Luna")[0]).toBe("GPT LunaAccurate to ±15%");
  expect([...host.querySelectorAll(".prices-note-row")].map(line => [line.previousElementSibling?.firstElementChild?.textContent, line.textContent]))
    .toEqual([["Claude Opus", "A note on Opus."], ["Claude Fable", "A note on Fable."]]);
  // How it was measured is one click away.
  expect([...host.querySelectorAll("details")].map(details => [details.open, details.textContent]))
    .toEqual([[false, "How these were measuredHow Claude was measured.How Opus was measured."]]);
  expect(host.textContent).toContain("Updates daily");

  await settle(60_000);
  expect(requests).toEqual(["GET /api/subscription-capacity?period=ordinary"]);
});

test("uncached requests show what a week buys with nothing read from the cache", async () => {
  await mount();
  expect(host.textContent).toContain("at 97.55% cache reads, 2.2% new input and 0.25% output.");
  // Claude bills it as cache writes, so the price nobody pays in this view is quieter.
  expect([...host.querySelectorAll(".prices-unused")].map(cell => cell.textContent)).toEqual(["$0.030", "$0.030"]);
  await press("Uncached requests");

  expect(cells("GPT Sol").slice(1, 5)).toEqual(["1,230M", "1,227M", "0", "3.075M"]);
  expect(host.textContent).not.toContain("billed at the cache write price");
  expect(cells("GPT Sol")[5]).toBe("$0.030");
  expect(host.textContent).toContain("99.75% new input and 0.25% output");
  expect(requests).toHaveLength(1);
});

test("a running promotion is explained and can be priced in", async () => {
  report.promotion = { provider: "anthropic", name: "Promotion", endsAt: "2027-01-04T00:00:00Z", usageMultiplier: 0.5 };
  await mount();

  expect(host.textContent).toContain("a week of Claude buys 2 times the tokens shown here");
  expect(host.textContent).toContain("Tokens per week");
  await press("With promotion");
  expect([...host.querySelectorAll(".prices-group")].map(cell => cell.textContent)).toEqual(["Tokens in the next 7 days", "Price per 1M tokens, next 30 days"]);
  expect(host.textContent).toContain("buys 2 times its usual tokens, counted here");
  expect(host.querySelector(".prices-figures")?.textContent).toContain("prices average the next 30 days");
  expect(requests.at(-1)).toBe("GET /api/subscription-capacity?period=now");
});

test("numbers that missed an update say whose they are and how old", async () => {
  report.updates.openai = update("2026-12-20T20:00:00.000Z", { stale: true });
  await mount();
  expect(host.textContent).toContain(", except ChatGPT");
  expect([...host.querySelectorAll(".prices-old")].map(line => [line.parentElement?.textContent?.startsWith("ChatGPT Pro"), line.textContent?.startsWith("Numbers from Dec 20")]))
    .toEqual([[true, true]]);
  expect(host.textContent).toContain("Updates daily");
});

test("a refresh that stopped running is not described as daily", async () => {
  for (const provider of ["openai", "anthropic"] as const) report.updates[provider] = update("2026-12-20T20:00:00.000Z", { stale: true });
  report.updates.antigravity = update("2026-12-04T20:00:00.000Z", { stale: true });
  await mount();
  expect(host.textContent).toContain("Updated Dec 20");
  expect(host.textContent).toContain("Daily updates have brought no newer prices.");
  expect([...host.querySelectorAll(".prices-old")].map(line => line.textContent?.slice(0, 18))).toEqual(["Numbers from Dec 4"]);
  expect(host.textContent).not.toContain("Updates daily");
});

test("recalculating reads the job every 3 s, stops when it ends and refetches prices once", async () => {
  await mount();
  await press("Recalculate");

  expect(posted).toEqual([JSON.stringify({ kind: "recalculate-prices" })]);
  expect(button("Recalculate").disabled).toBe(true);
  expect(host.textContent).toContain("Recalculating, about a minute");
  await settle(2_999);
  expect(jobReads()).toBe(0);
  await settle(1);
  expect(jobReads()).toBe(1);

  feedJob = { state: "done" };
  report.job = job("done");
  await settle(3_000);
  expect(jobReads()).toBe(2);
  expect(reports()).toBe(2);
  expect(button("Recalculate").disabled).toBe(false);
  await settle(60_000);
  expect(jobReads()).toBe(2);
  expect(reports()).toBe(2);
});

test("leaving the page stops the job reads", async () => {
  report.job = job("running");
  await mount();
  await settle(3_000);
  expect(jobReads()).toBe(1);

  await act(async () => { root?.unmount(); });
  root = undefined;
  await settle(60_000);
  expect(jobReads()).toBe(1);
  expect(reports()).toBe(1);
});

test("an offline runner is named, and Recalculate still asks again", async () => {
  report.runner = { online: false, lastSeenAt: null };
  await mount();

  expect(host.textContent).toContain("Daily updates are paused: the computer that recalculates is offline.");
  await press("Recalculate");
  expect(posted).toHaveLength(1);
  expect(host.textContent).toContain("Requested. It starts if the computer that recalculates comes online within 2 minutes.");
  expect(button("Recalculate").disabled).toBe(true);
  // Still away: the request runs out, and prices nothing changed are not read again.
  feedJob = { state: "expired", error: "runner_offline" };
  await settle(3_000);
  expect(host.textContent).toContain("Not recalculated: the computer that does it stayed offline.");
  expect(button("Recalculate").disabled).toBe(false);
  expect(reports()).toBe(1);
});

test("a failed recalculation keeps the old numbers and says so", async () => {
  report.job = job("failed", { error: "fit_rejected" });
  await mount();

  expect(host.textContent).toContain("Recalculation failed, so these are the previous numbers.");
  expect(host.textContent).toContain("12.30B");
  expect(button("Recalculate").disabled).toBe(false);
});

test("a report that cannot be read offers Retry", async () => {
  reportStatus = 500;
  await mount();

  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Prices could not be loaded.");
  reportStatus = 200;
  await press("Retry");
  expect(host.querySelectorAll("table")).toHaveLength(1);
});

test("#prices is a page with its own sidebar row", () => {
  expect(resolveAppHashChange("prices")).toEqual({ page: "prices", replaceTo: null });
  expect(groupForPage("prices")?.pages).toEqual(["prices"]);
});
