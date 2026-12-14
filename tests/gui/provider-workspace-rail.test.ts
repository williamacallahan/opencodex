import { describe, expect, test } from "bun:test";
import { loadCatalogFixtures } from "../../gui/tests/helpers/locale-catalogs";
import { createElement } from "../../gui/node_modules/react";
import { renderToStaticMarkup } from "../../gui/node_modules/react-dom/server";
import { I18nContext } from "../../gui/src/i18n/shared";
import ProviderRailList from "../../gui/src/components/provider-workspace/ProviderRailList";
import type { WorkspaceItem } from "../../gui/src/provider-workspace/catalog";
import type { TFn } from "../../gui/src/i18n";

const en = (await loadCatalogFixtures("en")).en;
const t: TFn = (key, vars) => Object.entries(vars ?? {}).reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), en[key]);

function item(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    name: "example",
    adapter: "openai-chat",
    baseUrl: "https://api.example.com/v1",
    authMode: "key",
    hasApiKey: true,
    ...overrides,
  };
}

function renderRail(providers: WorkspaceItem[]): string {
  return renderToStaticMarkup(createElement(I18nContext.Provider, { value: { locale: "en", setLocale: () => {}, t } },
    createElement(ProviderRailList, {
      providers, emptyMessage: null, selectedName: null, railTabbableName: null, modelCounts: {}, modelCountsReady: false,
      defaultProvider: "", duplicateDisplayNames: new Set<string>(), onSelect: () => {}, onFocusName: () => {},
    })));
}
const visibleText = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

// 16587f74a dropped the rail's status dot and group headings: a row names its status in its second line only when the
// provider is not ready, and the rows form one flat list of options.
describe("the rendered provider rail", () => {
  const rows = [
    item({ name: "alpha" }),
    item({ name: "bravo", hasApiKey: false }),
    item({ name: "charlie", disabled: true }),
    item({ name: "delta", authMode: "oauth", activeNeedsReauth: true }),
  ];
  const markup = renderRail(rows);

  // Each option's own text, keyed by the provider name it shows, so a status printed on the wrong row fails.
  const optionTexts = () => [...markup.matchAll(/<button\b[^>]*role="option"[^>]*>([\s\S]*?)<\/button>/g)].map(match => visibleText(match[1]!));
  const optionFor = (name: string) => optionTexts().find(text => text.includes(name))!;

  test("shows each non-ready status inside that provider's own option", () => {
    expect(optionFor("Bravo")).toContain(en["pws.status.needsSetup"]!);
    expect(optionFor("Charlie")).toContain(en["prov.disabledBadge"]!);
    expect(optionFor("Delta")).toContain(en["pws.status.needsAttention"]!);
    for (const [name, other] of [["Bravo", en["prov.disabledBadge"]!], ["Charlie", en["pws.status.needsSetup"]!], ["Delta", en["pws.status.needsSetup"]!]] as const) {
      expect(optionFor(name)).not.toContain(other);
    }
  });

  test("shows no visible Ready label for a ready provider", () => {
    expect(optionFor("Alpha")).not.toContain(en["pws.status.ready"]!);
    expect(visibleText(markup)).not.toContain(en["pws.status.ready"]!);
  });

  test("is one flat list of options, with no group headings or status dots", () => {
    expect(markup.match(/role="listbox"/g)).toHaveLength(1);
    expect(markup.match(/role="option"/g)).toHaveLength(rows.length);
    expect(markup).not.toMatch(/<h[1-6]\b/);
    expect(markup).not.toContain('role="group"');
    expect(markup).not.toContain('role="heading"');
    expect(markup).not.toContain("group-label");
    expect(markup).not.toContain("rail-status");
  });
});

describe("provider rail source contract", () => {
  test("has one page-owned action surface and one option focus model", async () => {
    // The shell composes the rail list, which owns the group labels and option focus handlers.
    const shell = await Bun.file("gui/src/components/provider-workspace/ProviderWorkspaceShell.tsx").text()
      + await Bun.file("gui/src/components/provider-workspace/ProviderRailList.tsx").text();
    expect(shell).not.toContain('className="pws-rail-header"');
    expect(shell).not.toContain('className="pws-rail-title"');
    expect(shell).not.toMatch(/className="pws-rail-list"[\s\S]{0,160}tabIndex=\{0\}/);
    expect(shell).toContain('className="pws-shell-container"');
    expect(shell).toContain("railTabbableName");
    expect(shell).toContain("onFocus={() => onFocusName(item.name)}");
    expect(shell).toContain("onFocusName={setRailFocusName}");
  });

  test("uses icon, two-line copy, and trail without a chevron sibling", async () => {
    const rail = await Bun.file("gui/src/components/provider-workspace/ProviderRail.tsx").text();
    expect(rail).toContain('className="providers-workspace-rail-copy"');
    expect(rail).toContain('className="providers-workspace-rail-primary"');
    expect(rail).toContain('className="providers-workspace-rail-secondary"');
    expect(rail).not.toContain("providers-workspace-rail-chevron");
    expect(rail).not.toContain("<IconChevron");
    expect(rail).toContain('title={nameTitle}');
  });

  test("pins no-wrap, token, container, and overflow protections", async () => {
    const css = await Bun.file("gui/src/styles/provider-workspace-shell.css").text();
    expect(css).not.toContain("var(--fg");
    expect(css).toContain("container-name: provider-workspace");
    expect(css).toContain(".main-inner:has(.pws-shell-container)");
    expect(css).toMatch(/\.providers-workspace-rail-name-label\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/s);
    expect(css).toMatch(/\.providers-workspace-rail-secondary\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/s);
    expect((css.match(/\.providers-workspace-rail-row\s*\{/g) ?? []).length).toBe(1);
  });

  test("redirects the legacy workspace subroute and normalizes unknown suffixes", async () => {
    const { hashBelongsToPage, resolveAppHashChange } = await import("../../gui/src/app-routing");
    // WP5 (Q1): the dual-layout hash is no longer a Providers route. It must not belong,
    // and it must be passively replaced so an old bookmark still lands somewhere real.
    expect(hashBelongsToPage("providers/workspace", "providers")).toBe(false);
    expect(hashBelongsToPage("providers", "providers")).toBe(true);
    expect(hashBelongsToPage("providers/other", "providers")).toBe(false);
    expect(hashBelongsToPage("providers/workspace/extra", "providers")).toBe(false);

    const legacy = resolveAppHashChange("providers/workspace");
    expect(legacy.page).toBe("providers");
    expect(legacy.replaceTo).toBe("providers");
    // Unknown suffixes collapse to the bare page rather than 404.
    expect(resolveAppHashChange("providers/other").replaceTo).toBe("providers");

    const routing = await Bun.file("gui/src/app-routing.ts").text();
    const routeState = await Bun.file("gui/src/use-app-route-state.ts").text();
    const app = await Bun.file("gui/src/App.tsx").text();
    expect(routing).toContain('rawHash === "providers/workspace"');
    expect(routing).toContain("hashBelongsToPage(rawHash, nextPage)");
    /*
     * The hook used to re-implement this redirect with its own literal, which
     * is what these assertions pinned. It now delegates to the one resolver,
     * so requiring the duplicate back would require the bug it caused: a
     * mapping added in only one of the two places, making first load disagree
     * with every later hash change. Assert the delegation instead.
     */
    expect(routeState).toContain("resolveAppHashChange");
    expect(routeState).not.toContain('rawHash === "debug"');
    expect(app).toContain("useAppRouteState");
    expect(`${routing}\n${routeState}\n${app}`).not.toContain("window.location.hash !== nextHash");
  });
});
