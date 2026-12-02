import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import Usage from "../src/pages/Usage";
import { LanguageProvider } from "../src/i18n/provider";
import { LOCALES } from "../src/i18n/shared";
import { usageV2Copy } from "../src/i18n/v2-pages/usage-copy";
import { canonicalizeClientIp, isUsageReport } from "../src/components/v2-usage/usage-validation";
import { CLIENT_ADDRESS_OVERFLOW_KEY, type UsageClientAddress } from "../src/components/v2-usage/usage-model";
import { OVERFLOW_KEY } from "../../src/usage/attribution-breakdown";
import { resetApiAuthFetchForTests } from "../src/api";
import { clearClientResourceStoresForTests } from "../src/client-resource";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;
const originalFetch = globalThis.fetch;
let previous: Map<string, PropertyDescriptor | undefined>;
let win: Window;
let root: Root | undefined;
let host: HTMLElement;
let calls: string[];
let serial = 0;

function ipRow(key: string, overrides: Partial<UsageClientAddress> = {}): UsageClientAddress {
  return {
    key,
    requests: 2,
    measuredRequests: 2,
    inputTokens: 80,
    outputTokens: 20,
    cacheReadInputTokens: 10,
    cacheCreationInputTokens: 5,
    cacheCreationReported: true,
    totalTokens: 100,
    estimatedCostUsd: 0.25,
    pricedRequests: 2,
    unpricedRequests: 0,
    shareRatio: 0.5,
    ...overrides,
  };
}

function report(url = "http://usage/api/usage?client=all&device=all&range=30d") {
  const q = new URL(url).searchParams;
  const clientAddress = q.get("clientAddress");
  return {
    sourceFilter: {
      client: q.get("client") ?? "all",
      device: q.get("device") === "key" && q.get("apiKeyId")
        ? { kind: "key", id: q.get("apiKeyId") }
        : { kind: q.get("device") ?? "all" },
    },
    legacyUnclassifiedRequests: 0,
    range: q.get("range") ?? "30d",
    surface: "all",
    since: null,
    generatedAt: Date.now(),
    summary: {
      requests: clientAddress ? 2 : 5,
      measuredRequests: clientAddress ? 2 : 4,
      reportedRequests: clientAddress ? 2 : 4,
      unreportedRequests: clientAddress ? 0 : 1,
      unsupportedRequests: 0,
      estimatedRequests: 0,
      inputTokens: clientAddress ? 80 : 160,
      outputTokens: clientAddress ? 20 : 40,
      cachedInputTokens: clientAddress ? 10 : 20,
      reasoningOutputTokens: 0,
      totalTokens: clientAddress ? 100 : 200,
      estimatedCostUsd: clientAddress ? 0.25 : 0.5,
      pricedRequests: clientAddress ? 2 : 4,
      unpricedRequests: clientAddress ? 0 : 1,
      coverageRatio: clientAddress ? 1 : 0.8,
    },
    days: [],
    models: [],
    providers: [],
    historyTruncated: false,
    truncatedPrefixBytes: 0,
    entriesTruncated: false,
    entriesDropped: 0,
    ...(clientAddress ? { filter: { clientAddress } } : {}),
  };
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 25));

beforeEach(() => {
  previous = new Map(globals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  win = new Window({ url: "http://localhost/" });
  for (const name of globals) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win : (win as unknown as Record<string, unknown>)[name],
    });
  }
  win.localStorage.setItem("ocx-lang", "en");
  resetApiAuthFetchForTests();
  clearClientResourceStoresForTests();
  calls = [];
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = originalFetch;
  resetApiAuthFetchForTests();
  clearClientResourceStoresForTests();
  win.close();
  for (const name of globals) {
    const descriptor = previous.get(name);
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

async function renderUsage(props: { connected?: boolean; apiKeyId?: string; topology?: "local" | "hub" } = {}, apiBase = `http://usage-ip-${++serial}`) {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    root = createRoot(host);
  }
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <Usage apiBase={apiBase} {...props} />
      </LanguageProvider>,
    );
  });
  await act(flush);
}

const clientIpSection = () => host.querySelector("#usage-section-client-ips");

test("usageV2Copy defines non-empty Client IP translations across all locales", () => {
  const keys = [
    "clientIps", "clientIp", "searchClientIps", "clientIpsUnavailable", "clientIpsEmpty",
    "clientIpsNoMatch", "otherClientIps", "clientIpUnrecorded", "clientIpUnrecordedOne",
    "filterByClientIp", "clearClientIp", "clientIpApplied",
  ] as const;
  for (const locale of LOCALES) {
    const copy = usageV2Copy(locale.code) as Record<string, string>;
    for (const key of keys) {
      const text = copy[`usageV2.${key}`];
      expect(typeof text).toBe("string");
      expect(text.trim().length).toBeGreaterThan(0);
    }
  }
});

test("renders enriched Client IPs, pins (other) at bottom without button, and displays unrecorded-IP caveat", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("source-facets")) return new Response(null, { status: 503 });
    return Response.json({
      ...report(url),
      attribution: {
        byClientAddress: [
          ipRow(CLIENT_ADDRESS_OVERFLOW_KEY, { requests: 1, measuredRequests: 0, totalTokens: 500, pricedRequests: 0, unpricedRequests: 1, estimatedCostUsd: undefined, shareRatio: 0.5 }),
          ipRow("2001:db8::1", { requests: 2, measuredRequests: 2, totalTokens: 60, shareRatio: 0.3 }),
          ipRow("198.51.100.4", { requests: 3, measuredRequests: 3, totalTokens: 140, shareRatio: 0.7 }),
        ],
        unattributedClientAddressRequests: 3,
      },
    });
  }) as typeof fetch;

  await renderUsage();
  const sec = clientIpSection();
  expect(sec).not.toBeNull();
  expect(sec!.querySelector("h3")?.textContent).toBe("Client IPs");
  const rows = [...sec!.querySelectorAll("tbody tr")];
  expect(rows).toHaveLength(3);
  // Real IPs sorted by tokens desc, with (other) pinned last and not interactive.
  expect(rows[0]!.querySelector("button")?.textContent).toBe("198.51.100.4");
  expect(rows[0]!.querySelector("button")?.className).toContain("mono");
  expect(rows[1]!.querySelector("button")?.textContent).toBe("2001:db8::1");
  expect(rows[2]!.querySelector("button")).toBeNull();
  expect(rows[2]!.textContent).toContain("Other client IPs");
  expect(sec!.textContent).toContain("3 requests did not record a client IP");

  // Search filters real IPs, keeps input mounted when nothing matches, and matches localized overflow label.
  const search = sec!.querySelector('input[type="search"]') as HTMLInputElement;
  expect(search).not.toBeNull();
  const inputSetter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    inputSetter?.call(search, "2001:db8");
    search.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  expect(sec!.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(sec!.querySelector("tbody tr button")?.textContent).toBe("2001:db8::1");

  await act(async () => {
    inputSetter?.call(search, "203.0.113");
    search.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  expect(sec!.querySelector("table")).toBeNull();
  expect(sec!.querySelector('input[type="search"]')).not.toBeNull();
  expect(sec!.querySelector('[role="status"]')?.textContent).toBe("No matching client IPs");

  await act(async () => {
    inputSetter?.call(search, "Other client");
    search.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  expect(sec!.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(sec!.textContent).toContain("Other client IPs");
});

test("clicking a client IP filters requests, persists across preset ranges, clears cleanly, and resets on hub scope switch", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("source-facets")) return new Response(null, { status: 503 });
    if (url.includes("/api/devices")) return Response.json({ devices: [] });
    return Response.json({
      ...report(url),
      attribution: {
        byClientAddress: [ipRow("198.51.100.4"), ipRow("203.0.113.9")],
        unattributedClientAddressRequests: 1,
      },
    });
  }) as typeof fetch;

  await renderUsage({ connected: true, apiKeyId: "linked-key", topology: "hub" });
  const sec = clientIpSection()!;
  expect(sec.textContent).toContain("1 request did not record a client IP");
  const ipButton = [...sec.querySelectorAll("tbody button")].find(btn => btn.textContent === "198.51.100.4") as HTMLButtonElement;
  expect(ipButton.getAttribute("aria-pressed")).toBe("false");

  await act(async () => {
    ipButton.click();
    await flush();
  });
  expect(calls.some(url => url.includes("clientAddress=198.51.100.4"))).toBe(true);
  const applied = host.querySelector(".usage-range-bar .usage-client-ip-applied");
  expect(applied).not.toBeNull();
  expect(applied!.getAttribute("role")).toBeNull();
  expect(applied!.textContent).toContain("Client IP: 198.51.100.4");
  expect(host.querySelectorAll('.usage-range-bar [role="status"]')).toHaveLength(0);
  const pressedButton = [...clientIpSection()!.querySelectorAll("tbody button")].find(btn => btn.textContent === "198.51.100.4");
  expect(pressedButton?.getAttribute("aria-pressed")).toBe("true");

  // Switching preset range preserves active clientAddress.
  calls = [];
  const rangeBtn = [...host.querySelectorAll('.usage-range-bar .usage-segmented button')].find(el => el.textContent?.trim() === "7d") as HTMLButtonElement;
  await act(async () => {
    rangeBtn.click();
    await flush();
  });
  expect(calls.some(url => url.includes("range=7d") && url.includes("clientAddress=198.51.100.4"))).toBe(true);
  expect(host.querySelector(".usage-client-ip-applied")).not.toBeNull();

  // Clicking Clear removes clientAddress filter.
  const clearBtn = host.querySelector(".usage-client-ip-applied button") as HTMLButtonElement;
  await act(async () => {
    clearBtn.click();
    await flush();
  });
  expect(host.querySelector(".usage-client-ip-applied")).toBeNull();

  // Re-select then toggle by clicking the same IP button again.
  const ipAgain = [...clientIpSection()!.querySelectorAll("tbody button")].find(btn => btn.textContent === "198.51.100.4") as HTMLButtonElement;
  await act(async () => {
    ipAgain.click();
    await flush();
  });
  expect(host.querySelector(".usage-client-ip-applied")).not.toBeNull();
  const activeIp = [...clientIpSection()!.querySelectorAll("tbody button")].find(btn => btn.textContent === "198.51.100.4") as HTMLButtonElement;
  await act(async () => {
    activeIp.click();
    await flush();
  });
  expect(host.querySelector(".usage-client-ip-applied")).toBeNull();

  // Re-select then toggle hub scope (machine <-> cluster) resets clientAddress.
  const ipBeforeScope = [...clientIpSection()!.querySelectorAll("tbody button")].find(btn => btn.textContent === "198.51.100.4") as HTMLButtonElement;
  await act(async () => {
    ipBeforeScope.click();
    await flush();
  });
  expect(host.querySelector(".usage-client-ip-applied")).not.toBeNull();
  calls = [];
  const otherScopeRadio = host.querySelector('.usage-scope-control button[aria-pressed="false"]') as HTMLButtonElement;
  await act(async () => {
    otherScopeRadio.click();
    await flush();
  });
  expect(host.querySelector(".usage-client-ip-applied")).toBeNull();
  expect(calls.every(url => !url.includes("clientAddress="))).toBe(true);
});

test("handles older-proxy unavailable, empty list, and minimal legacy row shapes cleanly", async () => {
  // 1. Unavailable (attribution omitted)
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) return new Response(null, { status: 503 });
    return Response.json(report(url));
  }) as typeof fetch;
  await renderUsage();
  expect(clientIpSection()!.querySelector("table")).toBeNull();
  expect(clientIpSection()!.querySelector('[role="status"]')?.textContent).toBe("Client IP breakdown is unavailable from this proxy version.");

  // 2. Empty byClientAddress with unattributed caveat
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) return new Response(null, { status: 503 });
    return Response.json({ ...report(url), attribution: { byClientAddress: [], unattributedClientAddressRequests: 2 } });
  }) as typeof fetch;
  await renderUsage();
  expect(clientIpSection()!.querySelector("table")).toBeNull();
  expect(clientIpSection()!.querySelector('[role="status"]')?.textContent).toBe("No client IPs recorded in this range.");
  expect(clientIpSection()!.textContent).toContain("2 requests did not record a client IP");

  // 3. Minimal legacy rows (no measuredRequests, pricedRequests, cache/token detail, or shareRatio)
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) return new Response(null, { status: 503 });
    return Response.json({
      ...report(url),
      attribution: {
        byClientAddress: [{ key: "198.51.100.4", requests: 4, totalTokens: 80 }],
      },
    });
  }) as typeof fetch;
  await renderUsage();
  const row = clientIpSection()!.querySelector("tbody tr")!;
  expect(row.querySelector("button")?.textContent).toBe("198.51.100.4");
  expect([...row.querySelectorAll("td")].map(td => td.textContent)).toContain("—");
});

test("fails closed when server omits or mismatches filter.clientAddress on filtered fetch", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("source-facets")) return new Response(null, { status: 503 });
    const base = report(url);
    // Deliberately drop filter.clientAddress even when requested, simulating an older proxy ignoring the param.
    delete (base as Record<string, unknown>).filter;
    return Response.json({
      ...base,
      attribution: { byClientAddress: [ipRow("198.51.100.4")] },
    });
  }) as typeof fetch;

  await renderUsage();
  const ipBtn = clientIpSection()!.querySelector("tbody button") as HTMLButtonElement;
  await act(async () => {
    ipBtn.click();
    await flush();
  });
  expect(clientIpSection()).toBeNull();
});

test("isUsageReport rejects invalid attribution, duplicate or over-limit IPs, and invalid filter.clientAddress", () => {
  expect(CLIENT_ADDRESS_OVERFLOW_KEY).toBe(OVERFLOW_KEY);
  expect(canonicalizeClientIp("::ffff:198.51.100.4")).toBe("198.51.100.4");
  expect(canonicalizeClientIp("2001:0DB8::1")).toBe("2001:db8::1");
  expect(canonicalizeClientIp(" 198.51.100.4")).toBeNull();
  const base = report();
  expect(isUsageReport({ ...base, attribution: { byHarness: [{ key: "codex", requests: 1, totalTokens: 12.5 }], byClientAddress: [ipRow("198.51.100.4"), ipRow("2001:db8::1")] }, filter: { clientAddress: "198.51.100.4" } })).toBe(true);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [{ key: "198.51.100.4", requests: 1, totalTokens: 10 }] } })).toBe(true);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow(CLIENT_ADDRESS_OVERFLOW_KEY)] } })).toBe(true);

  expect(isUsageReport({ ...base, attribution: "bad" })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("not-an-ip")] } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("999.0.0.1")] } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("198.51.100.4"), ipRow("198.51.100.4")] } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("198.51.100.4"), ipRow("::ffff:198.51.100.4")] } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("2001:db8::1"), ipRow("2001:0DB8::1")] } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: Array.from({ length: 51 }, (_, i) => ipRow(`192.0.2.${i + 1}`)) } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("198.51.100.4", { shareRatio: 1.5 })] } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("198.51.100.4", { pricedRequests: 1, estimatedCostUsd: undefined })] } })).toBe(false);
  expect(isUsageReport({ ...base, attribution: { byClientAddress: [ipRow("198.51.100.4", { estimatedCostUsd: -0.1 })] } })).toBe(false);
  expect(isUsageReport({ ...base, filter: { clientAddress: CLIENT_ADDRESS_OVERFLOW_KEY } })).toBe(false);
  expect(isUsageReport({ ...base, filter: { clientAddress: "not-an-ip" } })).toBe(false);
  expect(isUsageReport({ ...base, filter: { clientAddress: "" } })).toBe(false);
  expect(isUsageReport({ ...base, filter: "bad" })).toBe(false);
});
