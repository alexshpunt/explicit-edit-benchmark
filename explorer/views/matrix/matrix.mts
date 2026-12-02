import type {
  Configuration,
  ExplorerState,
  MatrixCell,
  MatrixMetric,
  Mean,
  OpenHarness,
  RowsForCell,
  RunConfiguration,
  SelectedValues,
  SyncUrl,
} from "../../types.mts";
import { requiredElement, requiredHtml } from "../../modules/dom.mts";
import { isFiniteNumber } from "../../modules/primitives.mts";
import { isMatrixMetric, MATRIX_METRIC_KEY, writePreference } from "../../modules/preferences.mts";

interface MatrixActions {
  mean: Mean;
  COLORS: readonly string[];
  selectedValues: SelectedValues;
  syncUrl: SyncUrl;
  render: () => void;
  renderMatrixState: (cells: MatrixCell[]) => void;
  openModelDetails: (route: string) => void;
  openHarnessDetails: OpenHarness;
}

type CellValues = Pick<
  MatrixCell,
  | "score"
  | "firstExactRate"
  | "finalExactRate"
  | "recoveryGain"
  | "duration"
  | "averageCost"
  | "averageTokens"
  | "qualityPerDollar"
>;
type AcrossModelCell<T> = Pick<MatrixCell, "model" | "columnKey" | "score" | "observations"> &
  Partial<CellValues & Pick<MatrixCell, "costObservations" | "tokenObservations">> & {
    sourceRows?: T[] | null;
  };
interface MatrixMetricDisplay {
  label: string;
  higherIsBetter: boolean;
  value: (cell: MatrixCell) => number | null;
  format: (value: number) => string;
  detail: (cell: MatrixCell) => string;
}

const modelFamilyOf = (model: string) => model.split("\t")[0] ?? "";
const cellFields = [
  "score",
  "firstExactRate",
  "finalExactRate",
  "recoveryGain",
  "duration",
  "averageCost",
  "averageTokens",
  "qualityPerDollar",
] as const;

import { installMatrixScrollbar } from "./matrix-scrollbar.mts";
import { combinationScore, groupedScore } from "../../modules/scoring.mts";
import { aggregateGroupScore, qualityPerDollar } from "../../modules/scoring.mts";
import {
  compareHarnessVersions,
  modelRouteIdentity,
  modelRouteLabelFromIdentity,
} from "../../modules/identity.mts";
import {
  matrixHarnessGroup,
  matrixHarnessRunCounts,
  providerMedian,
  relativeQualityPosition,
} from "../../modules/matrix-data.mts";
import { median } from "../../modules/primitives.mts";
import { observedMetricAverage } from "../../modules/observed-metrics.mts";

/**
 * Score scale stops, worst first. Worst reads red, best reads green with an
 * amber midpoint, so the colour carries the same judgement a reader expects.
 * renderMatrix uses these stops for both the per-cell bar and the legend.
 */
const SCORE_RAMP = [
  { hue: 27.3, lightness: 57.7, chroma: 0.245 },
  { hue: 84.4, lightness: 82.8, chroma: 0.189 },
  { hue: 163.2, lightness: 59.6, chroma: 0.145 },
] as const;

/** Colour for a place on the score scale, where 0 is worst and 1 is best. */
function scoreColor(position: number) {
  const scaled = Math.min(1, Math.max(0, position)) * (SCORE_RAMP.length - 1);
  const index = Math.floor(scaled);
  const lower = SCORE_RAMP[index] ?? SCORE_RAMP[0];
  const upper = SCORE_RAMP[Math.min(SCORE_RAMP.length - 1, index + 1)] ?? lower;
  const mix = scaled - index;
  const at = (key: keyof typeof lower) => lower[key] + (upper[key] - lower[key]) * mix;
  return `oklch(${at("lightness").toFixed(1)}% ${at("chroma").toFixed(3)} ${at("hue").toFixed(1)})`;
}

const SCORE_RAMP_GRADIENT = `linear-gradient(90deg, ${SCORE_RAMP.map((_stop, index) =>
  scoreColor(index / (SCORE_RAMP.length - 1)),
).join(", ")})`;
const REVERSED_SCORE_RAMP_GRADIENT = `linear-gradient(90deg, ${[...SCORE_RAMP]
  .map((_stop, index) => scoreColor(1 - index / (SCORE_RAMP.length - 1)))
  .join(", ")})`;

/**
 * Ramp bounds from the visible scores, taken at the 5th and 95th percentile.
 * A single failed run scoring near zero would otherwise stretch the scale over
 * the whole 0-100 range and flatten every real difference into one green.
 */
function rampBounds(scores: readonly number[]) {
  const sorted = [...scores].sort((left, right) => left - right);
  const at = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))))] ??
    0;
  const low = at(0.05);
  const high = at(0.95);
  return low < high ? { low, high } : { low: sorted[0] ?? 0, high: sorted.at(-1) ?? 0 };
}

/** Median for a column across model families, with providers sharing one model vote. */
export function matrixAcrossModels<
  T,
  C extends AcrossModelCell<T>,
  H extends Pick<MatrixCell, "columnKey" | "label" | "harness">,
>(cells: C[], column: H, rowsOf: (cell: C) => T[] = (cell) => cell.sourceRows ?? []) {
  const matches = cells.filter((cell) => cell.columnKey === column.columnKey);
  if (!matches.length) return null;
  const families = new Map<string, C[]>();
  for (const cell of matches) {
    const family = modelFamilyOf(cell.model);
    families.set(family, [...(families.get(family) ?? []), cell]);
  }
  const representatives = [...families.values()].flatMap((members) => {
    const parent = members.find((cell) => !cell.model.includes("\t"));
    const [first] = members;
    return first ? [{ members: parent ? [parent] : members, first: parent ?? first }] : [];
  });
  const values = Object.fromEntries(
    cellFields.map((field) => [
      field,
      field === "score"
        ? groupedScore(
            representatives.map(({ members, first }) => ({
              model: modelFamilyOf(first.model),
              score: groupedScore(members),
            })),
          )
        : median(representatives.map(({ members }) => median(members.map((cell) => cell[field])))),
    ]),
  ) as CellValues;
  return {
    ...column,
    ...values,
    key: `across-models:${column.columnKey}`,
    model: "Overall",
    label: `Across ${families.size} models · ${column.label}`,
    compact: true,
    sourceRows: [...new Set(matches.flatMap(rowsOf))],
    observations: representatives.reduce((sum, group) => sum + group.first.observations, 0),
    costObservations: representatives.reduce(
      (sum, group) => sum + (group.first.costObservations ?? 0),
      0,
    ),
    tokenObservations: representatives.reduce(
      (sum, group) => sum + (group.first.tokenObservations ?? 0),
      0,
    ),
  };
}
/** Best single incomplete run in a cell, measured against the published task set. */
export function matrixPartialCoverage(
  rows: readonly Partial<Pick<Configuration, "fullBenchmark" | "taskCount">>[],
  total: number,
) {
  if (!total || rows.some((row) => row.fullBenchmark)) return null;
  const count = Math.max(0, ...rows.map((row) => row.taskCount ?? 0));
  return count ? { count: Math.min(count, total), total } : null;
}
/** Restrict display routes before provider grouping, without changing baseline ratings. */
export function matrixDisplayCells<T extends Pick<MatrixCell, "model">>(
  cells: T[],
  baselineScores: { baselines: ReadonlyMap<string, unknown> } | null,
  baselineOnly = true,
) {
  return baselineOnly ? cells.filter((cell) => baselineScores?.baselines.has(cell.model)) : cells;
}
/** Pin the baseline first, then rank harness blocks and their members by score. */
export function matrixHarnessOrder(
  harnesses: readonly string[],
  baselineScores: {
    baselineHarness?: string;
    harnesses: ReadonlyMap<string | null, { score: number }>;
  } | null,
  groupOf: (harness: string) => string,
) {
  const baseline = baselineScores?.baselineHarness ?? "baseline-agent";
  const score = (harness: string) => baselineScores?.harnesses.get(harness)?.score ?? -Infinity;
  const ranked = (left: string, right: string) =>
    score(right) - score(left) || left.localeCompare(right);
  return [...harnesses].sort((left, right) => {
    if (left === right) return 0;
    if (left === baseline) return -1;
    if (right === baseline) return 1;
    const a = groupOf(left);
    const b = groupOf(right);
    if (a !== b) return ranked(a, b);
    if (left === a) return -1;
    if (right === b) return 1;
    return ranked(left, right);
  });
}
/** Create the matrix with shared state and actions supplied by the entry point. */
export function createMatrix(
  state: ExplorerState,
  {
    mean,
    COLORS,
    selectedValues,
    syncUrl,
    render,
    renderMatrixState,
    openModelDetails,
    openHarnessDetails,
  }: MatrixActions,
) {
  let groupingSnapshot: ExplorerState["snapshot"] | undefined;
  let harnessRunCounts: ReturnType<typeof matrixHarnessRunCounts> | undefined;
  let refreshScrollbar: (() => void) | undefined;
  function harnessGroup(harness: string) {
    if (groupingSnapshot !== state.snapshot || !harnessRunCounts) {
      groupingSnapshot = state.snapshot;
      harnessRunCounts = matrixHarnessRunCounts(state.snapshot?.runRows.all ?? []);
    }
    return matrixHarnessGroup(harness, harnessRunCounts);
  }
  function cellKey(model: string, harness: string | null, version: string | null | undefined) {
    return JSON.stringify([model, harness, version ?? null]);
  }

  function matrixMetricSummary(rows: Configuration[], score: number | null) {
    const averageCost = observedMetricAverage(rows, "cost");
    return {
      averageCost,
      averageTokens: observedMetricAverage(rows, "tokens"),
      costObservations: rows.reduce((sum, row) => sum + row.cost.observations, 0),
      tokenObservations: rows.reduce((sum, row) => sum + row.tokens.observations, 0),
      qualityPerDollar: qualityPerDollar(score == null ? null : score * 100, averageCost),
    };
  }

  function matrixCell(
    model: string,
    harness: string,
    version: string | null,
    rows: Configuration[],
    options: Partial<
      Pick<MatrixCell, "key" | "columnKey" | "runId" | "sourceRows" | "compact">
    > = {},
  ): MatrixCell {
    const full = rows.filter((row) => row.fullBenchmark);
    const score = combinationScore(full);
    return {
      key: options.key ?? cellKey(model, harness, version),
      columnKey: options.columnKey ?? `${harness}@${version ?? "unknown"}`,
      model,
      harness,
      version,
      runId: options.runId ?? null,
      sourceRows: options.sourceRows ?? null,
      compact: options.compact === true,
      label: `${harness}@${version ?? "unknown"}`,
      score,
      firstExactRate: aggregateGroupScore(full).firstExactRate,
      finalExactRate: mean(full.map((row) => row.finalExactRate).filter((value) => value != null)),
      recoveryGain: mean(full.map((row) => row.recoveryGain).filter((value) => value != null)),
      duration: mean(
        full.map((row) => row.durationSummary.averageCase).filter((value) => value != null),
      ),
      observations: full.reduce((sum, row) => sum + row.observations, 0),
      ...matrixMetricSummary(full, score),
    };
  }

  function matrixCells(
    configurationRows: Configuration[],
    compactRows: RunConfiguration[],
    expandedHarnesses: ReadonlySet<string>,
  ) {
    const visible = [];
    const exactGroups = new Map<
      string,
      { model: string; harness: string; version: string | null; rows: Configuration[] }
    >();
    for (const row of configurationRows) {
      if (row.harnessFamily === null || !expandedHarnesses.has(row.harnessFamily)) continue;
      const model = modelRouteIdentity(row);
      const key = cellKey(model, row.harnessFamily, row.harnessVersion);
      const group = exactGroups.get(key) ?? {
        model,
        harness: row.harnessFamily,
        version: row.harnessVersion ?? null,
        rows: [],
      };
      group.rows.push(row);
      exactGroups.set(key, group);
    }
    for (const { model, harness, version, rows } of exactGroups.values()) {
      visible.push(matrixCell(model, harness, version, rows));
    }
    const compactGroups = new Map<
      string,
      { model: string; harness: string; rows: RunConfiguration[] }
    >();
    for (const row of compactRows) {
      if (row.harnessFamily === null) continue;
      const model = modelRouteIdentity(row);
      const key = JSON.stringify([model, row.harnessFamily]);
      const group = compactGroups.get(key) ?? { model, harness: row.harnessFamily, rows: [] };
      group.rows.push(row);
      compactGroups.set(key, group);
    }
    for (const { model, harness, rows } of compactGroups.values()) {
      const version = rows[0]?.harnessVersion ?? null;
      const runId = rows[0]?.runId ?? null;
      const versions = configurationRows.filter(
        (row) => modelRouteIdentity(row) === model && row.harnessFamily === harness,
      );
      const summary = matrixCell(model, harness, version, rows, {
        columnKey: harness,
        compact: true,
        key: JSON.stringify([model, harness, version, runId]),
        runId: null,
        sourceRows: rows,
      });
      if (versions.length) {
        const full = versions.filter((row) => row.fullBenchmark);
        const accepted = state.scoringRows.filter(
          (row) =>
            modelRouteIdentity(row) === model &&
            row.harnessFamily === harness &&
            (row.harnessVersion ?? "") === (version ?? ""),
        );
        summary.score = combinationScore(accepted);
        summary.firstExactRate = aggregateGroupScore(full).firstExactRate;
        summary.finalExactRate = mean(full.map((row) => row.finalExactRate));
        summary.recoveryGain = mean(full.map((row) => row.recoveryGain));
        summary.duration = mean(full.map((row) => row.durationSummary.averageCase));
        summary.sourceRows = accepted.length ? accepted : versions;
        summary.observations = full.reduce((total, row) => total + row.observations, 0);
        Object.assign(summary, matrixMetricSummary(full, summary.score));
      }
      visible.push(summary);
    }
    return visible;
  }

  const MATRIX_METRICS: Record<MatrixMetric, MatrixMetricDisplay> = {
    score: {
      label: "Score",
      higherIsBetter: true,
      value: (cell) => (cell.score == null ? null : cell.score * 100),
      format: (value) => value.toFixed(1),
      detail: (cell) => `Score from ${cell.observations.toLocaleString()} observations`,
    },
    firstExact: {
      label: "First exact",
      higherIsBetter: true,
      value: (cell) => (cell.firstExactRate == null ? null : cell.firstExactRate * 100),
      format: (value) => `${value.toFixed(1)}%`,
      detail: (cell) =>
        `First-attempt exact rate from ${cell.observations.toLocaleString()} observations`,
    },
    avgCost: {
      label: "Average cost",
      higherIsBetter: false,
      value: (cell) => cell.averageCost,
      format: (value) => `$${value.toFixed(4)}`,
      detail: (cell) =>
        `Average reported cost across ${cell.costObservations.toLocaleString()} trials`,
    },
    avgTokens: {
      label: "Average tokens",
      higherIsBetter: false,
      value: (cell) => cell.averageTokens,
      format: (value) => Math.round(value).toLocaleString(),
      detail: (cell) =>
        `Average reported tokens across ${cell.tokenObservations.toLocaleString()} trials`,
    },
    qualityPerDollar: {
      label: "Quality per dollar",
      higherIsBetter: true,
      value: (cell) => cell.qualityPerDollar,
      format: (value) => value.toLocaleString(undefined, { maximumFractionDigits: 1 }),
      detail: (cell) =>
        `Score points ÷ $${cell.averageCost?.toFixed(4) ?? "—"} average cost across ${cell.costObservations.toLocaleString()} reported trials`,
    },
  };

  /** Filter-visible rows behind one matrix cell. */
  function rowsForCell(cell: Parameters<RowsForCell>[0]) {
    if (cell.sourceRows) return cell.sourceRows;
    return state.configurations.filter(
      (row) =>
        modelRouteIdentity(row) === cell.model &&
        row.harnessFamily === cell.harness &&
        row.harnessVersion === cell.version,
    );
  }

  /** Tool-usage key for one configuration row, matching the aggregation key. */
  function cellKeyFromRow(row: Configuration) {
    return cellKey(modelRouteIdentity(row), row.harnessFamily, row.harnessVersion);
  }

  function toggleSelection(key: string) {
    if (state.selected.has(key)) state.selected.delete(key);
    else {
      const first = state.selected.values().next().value;
      if (state.selected.size === 4 && first !== undefined) state.selected.delete(first);
      state.selected.add(key);
    }
    render();
    syncUrl(true);
  }

  function toggleOnlyFilter(name: string, value: string) {
    const values = selectedValues(name);
    const alreadyExclusive = values.size === 1 && values.has(value);
    values.clear();
    if (!alreadyExclusive) values.add(value);
    state.selected.clear();
    render();
    syncUrl();
  }

  function matrixFilterButton(name: string, value: string, label: string) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "matrix-quick-filter";
    const active = selectedValues(name).size === 1 && selectedValues(name).has(value);
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-label", (active ? "Clear " : "Filter to ") + label);
    button.title = (active ? "Clear " : "Filter to ") + label;
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M4 6h16M7 12h10M10 18h4");
    icon.append(path);
    button.append(icon);
    button.addEventListener("click", () => toggleOnlyFilter(name, value));
    return button;
  }

  function matrixGroupFilterButton(group: string) {
    const harnesses = new Set(
      (state.snapshot?.runRows.all ?? [])
        .map((row) => row.harnessFamily)
        .filter(
          (harness): harness is string => harness !== null && harnessGroup(harness) === group,
        ),
    );
    const selected = selectedValues("harness");
    const active =
      selected.size === harnesses.size && [...harnesses].every((value) => selected.has(value));
    const button = matrixFilterButton("harness", group, group).cloneNode(true) as HTMLButtonElement;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-label", `${active ? "Clear" : "Filter to"} ${group} harnesses`);
    button.title = button.getAttribute("aria-label") ?? "";
    button.addEventListener("click", () => {
      selected.clear();
      if (!active) for (const harness of harnesses) selected.add(harness);
      state.selected.clear();
      render();
      syncUrl();
    });
    return button;
  }
  function toggleHarnessExpansion(harness: string) {
    if (state.expandedHarnesses.has(harness)) state.expandedHarnesses.delete(harness);
    else state.expandedHarnesses.add(harness);
    renderMatrixState(
      matrixCells(state.configurations, state.compactConfigurations, state.expandedHarnesses),
    );
    const nextToggle = [
      ...document.querySelectorAll<HTMLButtonElement>(".matrix-expand-toggle"),
    ].find((button) => button.dataset.harness === harness);
    nextToggle?.focus();
    syncUrl(true);
  }

  function matrixExpansionButton(harness: string) {
    const expanded = state.expandedHarnesses.has(harness);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "matrix-expand-toggle";
    button.dataset.harness = harness;
    button.textContent = expanded ? "‹" : "›";
    button.setAttribute("aria-expanded", String(expanded));
    button.setAttribute("aria-label", `${expanded ? "Collapse" : "Expand"} ${harness} versions`);
    button.title = `${expanded ? "Collapse" : "Expand"} ${harness} versions`;
    button.addEventListener("click", () => toggleHarnessExpansion(harness));
    return button;
  }
  /** Build collapsed columns and model rows from the route-level matrix cells. */
  function groupedMatrixCells(cells: MatrixCell[]) {
    cells = matrixDisplayCells(cells, state.baselineScores, state.matrixBaselineOnly);
    const models = state.matrixGroups.has("model");
    const harnesses = state.matrixGroups.has("harness");
    const extensions = state.matrixGroups.has("extension");
    const routes = new Map<string, Set<string>>();
    const groupedHarnesses = new Map<string, Set<string>>();
    for (const cell of cells) {
      const family = modelFamilyOf(cell.model);
      const members = routes.get(family) ?? new Set<string>();
      members.add(cell.model);
      routes.set(family, members);
      const group = harnessGroup(cell.harness);
      const labels = groupedHarnesses.get(group) ?? new Set<string>();
      labels.add(cell.harness);
      groupedHarnesses.set(group, labels);
    }
    const hasModelGroup = (family: string) => models && (routes.get(family)?.size ?? 0) > 1;
    const hasHarnessGroup = (label: string) =>
      (groupedHarnesses.get(label)?.size ?? 0) > 1 &&
      ((label === "Others" && harnesses) || (label === "pi-extensions" && extensions));
    const groups = new Map<string, MatrixCell>();
    const add = (cell: MatrixCell) =>
      groups.set(JSON.stringify([cell.model, cell.columnKey]), cell);
    for (const cell of cells) add(cell);
    const columnGroups = new Map<string, { model: string; label: string; members: MatrixCell[] }>();
    for (const cell of cells) {
      if (!cell.compact) continue;
      const label = harnessGroup(cell.harness);
      if (hasHarnessGroup(label)) {
        const key = JSON.stringify([cell.model, label]);
        const group = columnGroups.get(key) ?? { model: cell.model, label, members: [] };
        group.members.push(cell);
        columnGroups.set(key, group);
      }
    }
    const collapse = (
      first: MatrixCell,
      members: MatrixCell[],
      model: string,
      columnKey: string,
      harness: string,
      groupedHarness = false,
    ): MatrixCell => {
      const values = Object.fromEntries(
        cellFields.map((field) => [
          field,
          field === "score" ? groupedScore(members) : providerMedian(members, field),
        ]),
      ) as CellValues;
      return {
        ...first,
        ...values,
        key: "group:" + JSON.stringify([model, columnKey]),
        model,
        columnKey,
        harness,
        label: harness,
        compact: first.compact,
        grouped: true,
        groupedHarness,
        sourceRows: [...new Set(members.flatMap(rowsForCell))],
        observations: members.reduce((sum, cell) => sum + cell.observations, 0),
        costObservations: members.reduce((sum, cell) => sum + cell.costObservations, 0),
        tokenObservations: members.reduce((sum, cell) => sum + cell.tokenObservations, 0),
      };
    };
    for (const { model, label, members } of columnGroups.values()) {
      const [first] = members;
      if (first) add(collapse(first, members, model, label, label, true));
    }
    if (models) {
      const familyGroups = new Map<
        string,
        { family: string; columnKey: string; members: MatrixCell[] }
      >();
      for (const cell of groups.values()) {
        const family = modelFamilyOf(cell.model);
        if (!hasModelGroup(family)) continue;
        const key = JSON.stringify([family, cell.columnKey]);
        const group = familyGroups.get(key) ?? { family, columnKey: cell.columnKey, members: [] };
        group.members.push(cell);
        familyGroups.set(key, group);
      }
      for (const { family, columnKey, members } of familyGroups.values()) {
        const [first] = members;
        if (first)
          add(collapse(first, members, family, columnKey, first.harness, first.groupedHarness));
      }
    }
    return [...groups.values()].filter((cell) => {
      if (
        hasModelGroup(modelFamilyOf(cell.model)) &&
        cell.model.includes("\t") &&
        !state.expandedModels.has(modelFamilyOf(cell.model))
      )
        return false;
      const group = harnessGroup(cell.harness);
      if (
        cell.columnKey !== group &&
        hasHarnessGroup(group) &&
        !state.expandedMatrixGroups.has(group)
      )
        return false;
      return true;
    });
  }

  function renderMatrix(cells: MatrixCell[]) {
    const root = requiredHtml("#matrix-view");
    root.replaceChildren();
    const metric = MATRIX_METRICS[state.matrixMetric];
    requiredElement("#matrix-metric", HTMLSelectElement).value = state.matrixMetric;
    const models = [...new Set(cells.map((cell) => cell.model))].sort((left, right) => {
      const leftFamily = left.split("\t")[0];
      const rightFamily = right.split("\t")[0];
      if (state.matrixGroups.has("model") && leftFamily === rightFamily)
        return (
          Number(left.includes("\t")) - Number(right.includes("\t")) || left.localeCompare(right)
        );
      return left.localeCompare(right);
    });
    const byHarness = new Map<string, MatrixCell[]>();
    for (const cell of cells) {
      byHarness.set(cell.harness, [...(byHarness.get(cell.harness) ?? []), cell]);
    }
    const orderingScores = {
      ...state.baselineScores,
      harnesses: new Map(state.baselineScores?.harnesses ?? []),
    };
    for (const [harness, members] of byHarness) {
      if (!members.some((cell) => cell.groupedHarness)) continue;
      const families = [...new Set(members.flatMap(rowsForCell).map((row) => row.harnessFamily))];
      const [family] = families;
      const rating = family === undefined ? undefined : orderingScores.harnesses.get(family);
      if (families.length === 1 && rating) orderingScores.harnesses.set(harness, rating);
    }
    const harnessOrder = matrixHarnessOrder([...byHarness.keys()], orderingScores, harnessGroup);
    const visibleRoutes = new Set(
      cells.flatMap((cell) => rowsForCell(cell).map(modelRouteIdentity)),
    );
    const versionsByHarness = new Map<string, Set<string>>();
    for (const row of state.configurations) {
      if (!visibleRoutes.has(modelRouteIdentity(row))) continue;
      if (row.harnessFamily === null) continue;
      const versions = versionsByHarness.get(row.harnessFamily) ?? new Set<string>();
      versions.add(row.harnessVersion ?? "");
      versionsByHarness.set(row.harnessFamily, versions);
    }
    const canExpandHarness = (harness: string) => (versionsByHarness.get(harness)?.size ?? 0) > 1;
    const harnesses = harnessOrder.flatMap((harness) => {
      const unique = [
        ...new Map((byHarness.get(harness) ?? []).map((cell) => [cell.columnKey, cell])).values(),
      ];
      return state.expandedHarnesses.has(harness) && canExpandHarness(harness)
        ? unique.sort(
            (left, right) =>
              Number(right.compact) - Number(left.compact) ||
              compareHarnessVersions(right.version ?? "", left.version ?? ""),
          )
        : unique.filter((cell) => cell.compact).slice(0, 1);
    });
    const series = harnesses;
    const byPosition = new Map(cells.map((cell) => [`${cell.model}\0${cell.columnKey}`, cell]));
    // Selected cells take the colour of their series, in selection order, so a
    // cell and the chip that stands for it read as one thing.
    const selectionOrder = new Map([...state.selected].map((key, index) => [key, index]));
    // The ramp spans observed values for the selected metric. Missing values stay missing.
    const metricValues = cells.map(metric.value).filter(isFiniteNumber);
    const { low, high } = metricValues.length ? rampBounds(metricValues) : { low: 0, high: 0 };
    const table = document.createElement("table");
    table.className = "matrix-table";
    table.style.minWidth = `${10 + series.length * 8}rem`;
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    const modelHead = document.createElement("th");
    modelHead.className = "matrix-model-column";
    headRow.append(modelHead);
    for (const seriesCell of series) {
      const th = document.createElement("th");
      th.scope = "col";
      const expanded =
        state.expandedHarnesses.has(seriesCell.harness) && canExpandHarness(seriesCell.harness);
      const group = harnessGroup(seriesCell.harness);
      const inExpandedGroup =
        byHarness.has(group) &&
        (group === "Others" || group === "pi-extensions") &&
        state.expandedMatrixGroups.has(group) &&
        state.matrixGroups.has(group === "Others" ? "harness" : "extension");
      th.classList.toggle(
        "matrix-expanded-head",
        Boolean(
          expanded ||
          inExpandedGroup ||
          (seriesCell.grouped && state.expandedMatrixGroups.has(seriesCell.harness)),
        ),
      );
      th.title = ["Others", "pi-extensions"].includes(seriesCell.harness)
        ? `${seriesCell.harness}\nMedian across the group's harnesses per provider route`
        : seriesCell.compact
          ? `${seriesCell.harness}\nMedian score across available versions for each model route`
          : seriesCell.label;
      const columnButton = document.createElement("button");
      columnButton.type = "button";
      columnButton.className = "matrix-header";
      const columnLabel = document.createElement("span");
      columnLabel.className = "matrix-header-label";
      columnLabel.textContent =
        seriesCell.harness === "dsh-code"
          ? "DeepSeek codemode"
          : seriesCell.harness === "dsh-standard"
            ? "DeepSeek standard"
            : seriesCell.compact
              ? seriesCell.harness
              : `${seriesCell.harness} ${seriesCell.version ?? "unknown"}`;
      columnButton.append(columnLabel);
      const detailsVersion = seriesCell.compact ? null : seriesCell.version;
      columnButton.title = `Open ${seriesCell.compact ? seriesCell.harness : seriesCell.label}`;
      if (!seriesCell.grouped || !["Others", "pi-extensions"].includes(seriesCell.harness))
        columnButton.addEventListener("click", () =>
          openHarnessDetails(seriesCell.harness, detailsVersion),
        );
      th.append(columnButton);
      const actions = document.createElement("span");
      actions.className = "matrix-header-actions";
      if (seriesCell.grouped && ["Others", "pi-extensions"].includes(seriesCell.harness)) {
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "matrix-expand-toggle";
        const expandedGroup = state.expandedMatrixGroups.has(seriesCell.harness);
        toggle.textContent = expandedGroup ? "‹" : "›";
        toggle.setAttribute("aria-expanded", String(expandedGroup));
        toggle.setAttribute(
          "aria-label",
          (expandedGroup ? "Collapse " : "Expand ") + seriesCell.harness + " harnesses",
        );
        toggle.addEventListener("click", () => {
          if (expandedGroup) state.expandedMatrixGroups.delete(seriesCell.harness);
          else state.expandedMatrixGroups.add(seriesCell.harness);
          renderMatrixState(
            matrixCells(state.configurations, state.compactConfigurations, state.expandedHarnesses),
          );
          syncUrl(true);
        });
        actions.append(toggle, matrixGroupFilterButton(seriesCell.harness));
        columnButton.title = toggle.getAttribute("aria-label") ?? "";
        columnButton.addEventListener("click", () => toggle.click());
      } else if (seriesCell.compact && canExpandHarness(seriesCell.harness)) {
        actions.append(matrixExpansionButton(seriesCell.harness));
      }
      const filterName = seriesCell.compact ? "harness" : "harnessVersion";
      const filterValue = seriesCell.compact
        ? seriesCell.harness
        : seriesCell.harness + "\t" + seriesCell.version;
      if (!seriesCell.grouped || !["Others", "pi-extensions"].includes(seriesCell.harness))
        actions.append(
          matrixFilterButton(
            filterName,
            filterValue,
            seriesCell.compact ? seriesCell.harness : seriesCell.label,
          ),
        );
      th.append(actions);
      headRow.append(th);
    }
    head.append(headRow);
    const benchmarkTasks = Math.max(
      0,
      ...(state.snapshot?.views.leaderboard ?? []).map((row) => row.benchmarkTaskCount),
    );
    const allRuns = new Map(
      (state.snapshot?.runRows.all ?? []).map((row) => [
        `${row.runId}\t${row.configurationHash}`,
        row,
      ]),
    );
    const coverageFor = (cell: MatrixCell) =>
      matrixPartialCoverage(
        rowsForCell(cell).map(
          (row) => allRuns.get(`${row.runId}\t${row.configurationHash}`) ?? row,
        ),
        benchmarkTasks,
      );
    function renderValue(cell: MatrixCell | null | undefined, modelLabel: string) {
      const td = document.createElement("td");
      if (!cell) {
        td.className = "matrix-missing";
        td.textContent = "—";
        return td;
      }
      const button = document.createElement("button");
      button.className = "matrix-cell";
      const position = selectionOrder.get(cell.key);
      const chosen = position != null;
      td.classList.toggle("selected", chosen);
      if (chosen) td.style.setProperty("--selection-color", COLORS[position % COLORS.length] ?? "");
      const currentVersion = state.baselineScores?.harnesses.get(cell.harness)?.version;
      const outdated =
        state.matrixMetric === "score" &&
        cell.compact &&
        !cell.groupedHarness &&
        cell.harness !== state.baselineScores?.baselineHarness &&
        currentVersion &&
        cell.version !== currentVersion;
      const value = cell.baseline
        ? cell.baseline.score * 100
        : cell.unrated || outdated
          ? null
          : metric.value(cell);
      const source = cell.runId ? `${cell.label}\nRun: ${cell.runId}` : cell.label;
      const note =
        !cell.compact && rowsForCell(cell).every((row) => !row.fullBenchmark)
          ? "\nPartial benchmark run; excluded from summary scores"
          : "";
      if (value == null) {
        button.textContent = "—";
        button.classList.add("matrix-value-missing");
        const coverage =
          !cell.unrated && !outdated && state.matrixMetric === "score" ? coverageFor(cell) : null;
        if (coverage) {
          button.classList.add("matrix-partial-coverage");
          const count = document.createElement("small");
          count.textContent = `${coverage.count}/${coverage.total}`;
          button.append(count);
        }
        button.title =
          `${modelLabel}\n${source}${note}\n${
            cell.unrated
              ? "No baseline-adjusted score for this grouped or older harness version"
              : outdated
                ? `No full run of latest harness version ${currentVersion} on this route`
                : `${metric.label}: not reported`
          }` +
          (coverage
            ? `\nMost complete single run: ${coverage.count}/${coverage.total} tasks`
            : "") +
          `\n${chosen ? "Selected — click to remove" : "Click to compare"}`;
      } else {
        button.style.setProperty(
          "--score-color",
          scoreColor(relativeQualityPosition(value, low, high, metric.higherIsBetter)),
        );
        if (cell.baseline) {
          const { delta, covered, total } = cell.baseline;
          button.textContent = value.toFixed(1);
          button.classList.add("matrix-paired");
          const count = document.createElement("small");
          const points = Math.abs(delta * 100) < 0.05 ? 0 : delta * 100;
          count.textContent = `${points >= 0 ? "+" : ""}${points.toFixed(1)} pp · ${covered}/${total} routes`;
          button.append(count);
          button.title = `${modelLabel}\n${source}\n${value.toFixed(1)} baseline-adjusted mean · ${count.textContent} versus ${state.baselineScores?.baselineHarness}\nMissing routes use their own baseline score; click to compare measured routes`;
        } else {
          button.textContent = metric.format(value);
          button.title = `${modelLabel}\n${source}${note}\n${metric.label}: ${metric.format(value)}\n${metric.detail(cell)}\n${chosen ? "Selected — click to remove" : "Click to compare"}`;
        }
      }
      button.setAttribute("aria-label", button.title.replaceAll("\n", ". "));
      button.addEventListener("click", () => toggleSelection(cell.key));
      td.append(button);
      return td;
    }
    const body = document.createElement("tbody");
    const summaryRow = document.createElement("tr");
    summaryRow.className = "matrix-across-models";
    const summaryLabel = document.createElement("th");
    summaryLabel.scope = "row";
    summaryLabel.className = "matrix-model-column";
    summaryLabel.textContent = "Across all models";
    summaryLabel.title =
      state.matrixMetric === "score"
        ? `Baseline-adjusted mean across all full ${state.baselineScores?.baselineHarness ?? "baseline-agent"} model-provider routes; missing results use their route baseline`
        : "Median across model families, with one vote per model";
    summaryRow.append(summaryLabel);
    for (const column of series) {
      const summary: MatrixCell | null = matrixAcrossModels<Configuration, MatrixCell, MatrixCell>(
        cells,
        column,
        rowsForCell,
      );
      if (summary && state.matrixMetric === "score") {
        const members = [...new Set(rowsForCell(summary).map((row) => row.harnessFamily))];
        const harness =
          column.groupedHarness && members.length === 1
            ? (members[0] ?? column.harness)
            : column.harness;
        const rating = state.baselineScores?.harnesses.get(harness);
        const rated =
          rating &&
          (!column.groupedHarness || members.length === 1) &&
          column.compact &&
          (harness === state.baselineScores?.baselineHarness ? column.compact : true);
        summary.unrated = !rated;
        if (rated) {
          summary.baseline = rating;
          summary.harness = harness;
          summary.score = rating.score;
          summary.label = `Across ${rating.total} ${state.baselineScores?.baselineHarness} routes · ${harness}`;
          summary.sourceRows = rating.rows;
          summary.observations = rating.rows.reduce((count, row) => count + row.observations, 0);
        }
      }
      if (summary) state.matrixCellCache.set(summary.key, summary);
      summaryRow.append(renderValue(summary, "Across all models"));
    }
    body.append(summaryRow);
    for (const model of models) {
      const row = document.createElement("tr");
      const heading = document.createElement("th");
      heading.className = "matrix-model-column";
      heading.scope = "row";
      const [modelFamily = "", provider] = model.split("\t");
      const modelLabel = modelRouteLabelFromIdentity(model);
      heading.classList.toggle(
        "matrix-expanded-model",
        state.matrixGroups.has("model") &&
          models.includes(modelFamily) &&
          state.expandedModels.has(modelFamily),
      );
      heading.title = `Open ${modelLabel}`;
      const rowButton = document.createElement("button");
      rowButton.type = "button";
      rowButton.className = "matrix-header";
      const rowLabel = document.createElement("span");
      rowLabel.className = "matrix-header-label";
      rowLabel.textContent = modelLabel;
      rowButton.append(rowLabel);
      rowButton.addEventListener("click", () => provider && openModelDetails(model));
      heading.append(rowButton);
      const rowActions = document.createElement("span");
      rowActions.className = "matrix-header-actions";
      if (state.matrixGroups.has("model") && !provider) {
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "matrix-expand-toggle matrix-model-toggle";
        const expanded = state.expandedModels.has(modelFamily);
        const chevron = document.createElement("span");
        chevron.textContent = "›";
        toggle.append(chevron);
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.setAttribute(
          "aria-label",
          (expanded ? "Collapse " : "Expand ") + modelFamily + " provider × reasoning variants",
        );
        toggle.addEventListener("click", () => {
          if (expanded) state.expandedModels.delete(modelFamily);
          else state.expandedModels.add(modelFamily);
          renderMatrixState(
            matrixCells(state.configurations, state.compactConfigurations, state.expandedHarnesses),
          );
          syncUrl(true);
        });
        rowActions.append(toggle);
      }
      rowActions.append(matrixFilterButton("model", modelFamily, modelFamily));
      if (provider) rowActions.append(matrixFilterButton("provider", provider, provider));
      heading.append(rowActions);
      row.append(heading);
      for (const seriesCell of series) {
        const td = renderValue(byPosition.get(`${model}\0${seriesCell.columnKey}`), modelLabel);
        row.append(td);
      }
      body.append(row);
    }
    table.append(head, body);
    root.append(table);

    const updateScrollEdges = () => {
      root.classList.toggle("can-scroll-left", root.scrollLeft > 1);
      root.classList.toggle(
        "can-scroll-right",
        root.scrollLeft + root.clientWidth < root.scrollWidth - 1,
      );
    };
    if (!refreshScrollbar) {
      refreshScrollbar = installMatrixScrollbar(root);
      root.addEventListener("scroll", updateScrollEdges);
    }
    refreshScrollbar();
    requestAnimationFrame(updateScrollEdges);
    const min = requiredHtml("#matrix-scale-min");
    const max = requiredHtml("#matrix-scale-max");
    const observed = metricValues.length > 0;
    min.textContent = observed ? metric.format(low) : "—";
    max.textContent = observed ? metric.format(high) : "—";
    const lowMeaning = metric.higherIsBetter ? "worst" : "best";
    const highMeaning = metric.higherIsBetter ? "best" : "worst";
    min.title = `${metric.label}: ${lowMeaning} visible value`;
    max.title = `${metric.label}: ${highMeaning} visible value`;
    requiredHtml("#matrix-scale-label").textContent = metric.label;
    const ramp = requiredHtml(".matrix-legend-ramp");
    ramp.style.background = metric.higherIsBetter
      ? SCORE_RAMP_GRADIENT
      : REVERSED_SCORE_RAMP_GRADIENT;
    ramp.title = `${metric.label}: lower visible values are ${lowMeaning}, higher values are ${highMeaning}`;
  }

  function renderCells(cells: MatrixCell[]) {
    requiredElement("#matrix-baseline-only", HTMLInputElement).checked = state.matrixBaselineOnly;

    for (const cell of cells) state.matrixCellCache.set(cell.key, cell);
    const visible = groupedMatrixCells(cells);
    const modelRoutes = new Set(
      visible.map((cell) =>
        state.matrixGroups.has("model") ? cell.model.split("\t")[0] : cell.model,
      ),
    ).size;
    const harnessColumns = new Set(
      visible.filter((cell) => !cell.overall).map((cell) => cell.columnKey),
    ).size;
    requiredHtml("#summary-context").textContent =
      `${modelRoutes} ${state.matrixGroups.has("model") ? "model families" : "model routes"} · ${harnessColumns} harness columns`;
    for (const cell of visible) state.matrixCellCache.set(cell.key, cell);
    renderMatrix(visible);
  }

  function groupOptions() {
    const grouping = document.createElement("div");
    grouping.className = "matrix-group-options";
    for (const [value, label] of [
      ["model", "Group models by family"],
      ["harness", "Group rare harnesses"],
      ["extension", "Group pi-extensions"],
    ] as const) {
      const option = document.createElement("label");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = state.matrixGroups.has(value);
      check.addEventListener("change", () => {
        if (check.checked) state.matrixGroups.add(value);
        else state.matrixGroups.delete(value);
        renderMatrixState(
          matrixCells(state.configurations, state.compactConfigurations, state.expandedHarnesses),
        );
        syncUrl(true);
      });
      option.append(check, document.createTextNode(label));
      grouping.append(option);
    }
    return grouping;
  }

  function installControls() {
    const matrixBaselineToggle = requiredElement("#matrix-baseline-only", HTMLInputElement);
    matrixBaselineToggle.addEventListener("change", () => {
      state.matrixBaselineOnly = matrixBaselineToggle.checked;
      renderMatrixState(
        matrixCells(state.configurations, state.compactConfigurations, state.expandedHarnesses),
      );
      syncUrl();
    });

    const matrixMetricSelect = requiredElement("#matrix-metric", HTMLSelectElement);
    matrixMetricSelect.addEventListener("change", () => {
      state.matrixMetric = isMatrixMetric(matrixMetricSelect.value)
        ? matrixMetricSelect.value
        : "score";
      writePreference(MATRIX_METRIC_KEY, state.matrixMetric);
      render();
      syncUrl();
    });
  }

  return {
    matrixCells,
    groupedMatrixCells,
    groupOptions,
    installControls,
    renderCells,
    rowsForCell,
    cellKeyFromRow,
    toggleSelection,
  };
}
