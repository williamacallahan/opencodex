export interface AdvisorModelRow {
  namespaced: string;
  disabled?: boolean;
  initialSelectionPending?: boolean;
}

/** Keep routing selectors opaque: labels and model display names are not model IDs. */
export function advisorModelValues(rows: readonly AdvisorModelRow[]): string[] {
  const values = new Set<string>();
  for (const row of rows) if (!row.disabled && !row.initialSelectionPending) values.add(row.namespaced);
  return [...values];
}
