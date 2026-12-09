import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import ErrorBoundary from "../src/components/ErrorBoundary";

const globals = ["document", "window", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map((key) => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

/** React reports a render error once through console.error; the test induces it, so it asserts it instead of letting it print. */
let reactErrorLog: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(() => { reactErrorLog = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { reactErrorLog.mockRestore(); });

function expectReactRenderErrorLogged(thrownMessage: string, componentName: string): void {
  expect(reactErrorLog).toHaveBeenCalledTimes(1);
  const [, thrown, componentLine, boundaryLine] = reactErrorLog.mock.calls[0]!;
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toBe(thrownMessage);
  expect(componentLine).toBe(`The above error occurred in the <${componentName}> component.`);
  expect(boundaryLine).toContain("using the error boundary you provided, ErrorBoundary.");
}

test("shows the failed page and recovers when Reload resets the boundary", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root: Root;
  let shouldThrow = true;

  function Page() {
    if (shouldThrow) throw new Error("render exploded");
    return <p>Recovered page</p>;
  }

  await act(async () => {
    root = createRoot(container);
    root.render(
      <ErrorBoundary
        pageName="Providers"
        title="Page failed to load"
        message="Try again."
        detailsLabel="Error"
        reloadLabel="Reload"
      >
        <Page />
      </ErrorBoundary>,
    );
  });

  expectReactRenderErrorLogged("render exploded", "Page");
  expect(container.textContent).toContain("Providers: Page failed to load");
  expect(container.textContent).toContain("render exploded");

  shouldThrow = false;
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")!.click();
  });

  expect(container.textContent).toContain("Recovered page");
  expect(container.textContent).not.toContain("render exploded");

  await act(async () => {
    root.unmount();
  });
});

test("reloading a failed deferred page reloads the document", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const reload = spyOn(testWindow.location, "reload").mockImplementation(() => {});
  function FailedPage(): never { throw new Error("fixture deferred page failed"); }
  try {
    await act(async () => {
      root.render(
        <ErrorBoundary pageName="Storage" title="Page failed to load" message="Try again."
          detailsLabel="Error" reloadLabel="Reload" reloadDocument>
          <FailedPage />
        </ErrorBoundary>,
      );
    });
    expectReactRenderErrorLogged("fixture deferred page failed", "FailedPage");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("fixture deferred page failed");
    await act(async () => { container.querySelector("button")?.click(); });
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => { root.unmount(); });
    reload.mockRestore();
    container.remove();
  }
});
