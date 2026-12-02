import type { Controls, ExplorerSelection } from "../types.mts";
import { isMatrixMetric } from "./preferences.mts";

const explorerKeys = ["model", "reasoning", "agent", "harness", "benchmark", "config", "run"];
const explorerFilterKeys = [
  "provider",
  "model",
  "reasoning",
  "agent",
  "agentVersion",
  "harness",
  "harnessVersion",
  "benchmark",
  "benchmarkVersion",
  "taskFamily",
  "runner",
] as const;

/** Parse the shareable entity selection from a URL query string. */
export function parseExplorerState(search: string): ExplorerSelection {
  const params = new URLSearchParams(search);
  return Object.fromEntries(
    explorerKeys.flatMap((key) => {
      const value = params.get(key)?.trim();
      return value ? [[key, value]] : [];
    }),
  );
}

/** Parse shareable filters, sorting, and comparison state from a URL query string. */
export function parseExplorerControls(search: string) {
  const params = new URLSearchParams(search);
  const filters = Object.fromEntries(
    explorerFilterKeys.flatMap((key) => {
      const values = params
        .getAll(`filter.${key}`)
        .map((value) => value.trim())
        .filter(Boolean);
      return values.length ? [[key, values]] : [];
    }),
  );
  const groupBy = params
    .getAll("group")
    .map((value) => value.trim())
    .filter((value) => ["model", "agent", "harness", "config"].includes(value));
  const metric = params.get("metric");
  return {
    comparison: params.get("comparison")?.trim() || "all",
    groupBy: groupBy.length ? groupBy : ["model"],
    reference: params.get("reference")?.trim() || null,
    sortBy: params.get("sort")?.trim() || "score",
    sortDirection: params.get("direction") === "asc" ? "asc" : "desc",
    matrixMetric: isMatrixMetric(metric) ? metric : "score",
    expandedHarnesses: params
      .getAll("expandHarness")
      .map((value) => value.trim())
      .filter(Boolean),
    filters,
  };
}

/**
 * Build a stable query string for a shareable explorer state.
 * @param {Record<string, string | undefined>} selection
 * @param {{comparison?: string, groupBy?: string[], reference?: string | null, sortBy?: string, sortDirection?: string, matrixMetric?: string, expandedHarnesses?: string[], filters?: Record<string, string[]>} | null} [controls]
 */
export function explorerSearch(selection: ExplorerSelection, controls: Controls | null = null) {
  const params = new URLSearchParams();
  for (const key of explorerKeys) {
    const value = selection[key];
    if (value) params.set(key, value);
  }
  if (controls) {
    if (controls.comparison && controls.comparison !== "all")
      params.set("comparison", controls.comparison);
    if (controls.groupBy && !(controls.groupBy.length === 1 && controls.groupBy[0] === "model")) {
      for (const dimension of controls.groupBy) params.append("group", dimension);
    }
    if (controls.reference) params.set("reference", controls.reference);
    if (controls.matrixMetric) params.set("metric", controls.matrixMetric);
    for (const harness of [...new Set(controls.expandedHarnesses ?? [])].sort()) {
      params.append("expandHarness", harness);
    }
    if (controls.sortBy && controls.sortBy !== "score") params.set("sort", controls.sortBy);
    if (controls.sortDirection && controls.sortDirection !== "desc")
      params.set("direction", controls.sortDirection);
    for (const key of explorerFilterKeys) {
      for (const value of controls.filters?.[key] ?? []) params.append(`filter.${key}`, value);
    }
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}
