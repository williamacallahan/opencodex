import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import ProviderDetailHeader from "../src/components/provider-workspace/ProviderDetailHeader";
import { comboQuotaState } from "../src/combo-workspace-data";
import { en } from "../src/i18n/en";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let root: Root | undefined;
let host: HTMLDivElement;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true, writable: true },
  });
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  try {
    if (root) await act(async () => { root!.unmount(); });
  } finally {
    root = undefined;
    testWindow.close();
    for (const key of globals) {
      const descriptor = previousGlobals[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

async function mount(element: ReactNode) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider>{element}</LanguageProvider>);
  });
}

function makeItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    name: "openai-apikey",
    adapter: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    hasApiKey: true,
    disabled: true,
    autoRollover: false,
    ...overrides,
  };
}

test("ProviderDetailHeader renders separate Auto rollover and Enabled switches", async () => {
  const disabledCalls: Array<[string, boolean]> = [];
  const rolloverCalls: Array<[string, boolean]> = [];
  await mount(
    <ProviderDetailHeader
      item={makeItem({ disabled: true, autoRollover: false })}
      isDefault={false}
      onBack={() => {}}
      onSetDisabled={(name, disabled) => disabledCalls.push([name, disabled])}
      onSetAutoRollover={(name, autoRollover) => rolloverCalls.push([name, autoRollover])}
    />,
  );

  const rolloverSwitch = host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${en["pws.autoRolloverLabel"]}"]`);
  const enabledSwitch = host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${en["pws.enabledLabel"]}"]`);
  expect(rolloverSwitch).toBeTruthy();
  expect(enabledSwitch).toBeTruthy();
  expect(rolloverSwitch!.getAttribute("aria-checked")).toBe("false");
  expect(enabledSwitch!.getAttribute("aria-checked")).toBe("false");
  expect(rolloverSwitch!.disabled).toBe(false);

  await act(async () => { rolloverSwitch!.click(); });
  expect(rolloverCalls).toEqual([["openai-apikey", true]]);
  expect(disabledCalls).toEqual([]);

  await act(async () => { enabledSwitch!.click(); });
  expect(disabledCalls).toEqual([["openai-apikey", false]]);
});

test("ProviderDetailHeader keeps Auto rollover interactive when isDefault is true and comboQuotaState skips autoRollover=false targets", async () => {
  const rolloverCalls: Array<[string, boolean]> = [];
  await mount(
    <ProviderDetailHeader
      item={makeItem({ disabled: false, autoRollover: false })}
      isDefault={true}
      onBack={() => {}}
      onSetDisabled={() => {}}
      onSetAutoRollover={(name, autoRollover) => rolloverCalls.push([name, autoRollover])}
    />,
  );

  const rolloverSwitch = host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${en["pws.autoRolloverLabel"]}"]`);
  const enabledSwitch = host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${en["pws.enabledLabel"]}"]`);
  expect(enabledSwitch!.disabled).toBe(true);
  expect(rolloverSwitch!.disabled).toBe(false);
  expect(rolloverSwitch!.getAttribute("aria-checked")).toBe("false");
  await act(async () => { rolloverSwitch!.click(); });
  expect(rolloverCalls).toEqual([["openai-apikey", true]]);

  expect(comboQuotaState(
    [
      { provider: "openai", model: "gpt-6.1-terra", weight: 1 },
      { provider: "openai-apikey", model: "gpt-6.1-terra", weight: 1 },
    ],
    { openai: "exhausted", "openai-apikey": "available" },
    { openai: { disabled: false }, "openai-apikey": { disabled: false, autoRollover: false } },
  )).toBe("exhausted");
});
