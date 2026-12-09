/**
 * The Models page is split across a page shell, hooks, and domain components. Source-scan tests
 * that used to read one file read this concatenation instead, so each assertion still holds
 * wherever the markup now lives.
 */
const FILES = [
  "src/pages/ModelsPageHead.tsx",
  "src/pages/Models.tsx",
  "src/pages/ModelsCatalogTab.tsx",
  "src/pages/ModelsSecondaryPanels.tsx",
  "src/pages/ModelsRowDialogs.tsx",
  "src/components/ModelsSettingsControls.tsx",
  "src/components/ModelsV2ThreadsRow.tsx",
  "src/components/ModelsContextCapRow.tsx",
  "src/components/ModelsPickerOrderRow.tsx",
  "src/components/ModelsAliasesCard.tsx",
  "src/components/ModelProviderCard.tsx",
  "src/components/ModelProviderHead.tsx",
  "src/components/ModelProviderCapCluster.tsx",
  "src/components/ModelPresetControl.tsx",
  "src/components/ModelProviderBody.tsx",
  "src/components/ModelRowItem.tsx",
  "src/components/ModelContextSettingsDialog.tsx",
  "src/components/ModelCustomFormDialog.tsx",
  "src/components/ModelsV2HelpDialog.tsx",
  "src/pages/use-models-app-server-state.ts",
  "src/pages/use-models-tabs.ts",
  "src/pages/use-models-feedback.ts",
  "src/pages/use-model-picker-order.ts",
  "src/pages/use-models-catalog.ts",
  "src/pages/use-models-visibility-control.ts",
  "src/pages/use-model-aliases.ts",
  "src/pages/use-model-discovery-presets.ts",
  "src/pages/use-model-v2-settings.ts",
  "src/pages/use-model-context-caps.ts",
  "src/pages/use-model-display-name-edit.ts",
  "src/pages/use-models-provider-list.ts",
  "src/pages/use-models-row-dialogs.ts",
  "src/pages/use-models-control-options.ts",
  "src/pages/use-models-tab-loads.ts",
];

export async function readModelsPageSource(): Promise<string> {
  const parts = await Promise.all(FILES.map(path => Bun.file(new URL(`../../${path}`, import.meta.url)).text()));
  return parts.join("\n");
}
