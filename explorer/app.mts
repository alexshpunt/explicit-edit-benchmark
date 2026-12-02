import type { ExplorerSelection, ExplorerState, Filters, MatrixCell, Snapshot } from "./types.mts";
import { closeOnOutsideClick, requiredHtml } from "./modules/dom.mts";
import { createCardRoute } from "./views/details/card-route.mts";
import { createLatestAdditions } from "./views/latest-additions/latest-additions.mts";
import { createLeaderboard } from "./views/leaderboard/leaderboard.mts";
import { renderCommunity, installCommunityCards } from "./views/community/community.mts";
import {
  aggregateLeaderboard,
  withAcceptanceDates,
  rankConfigurations,
} from "./modules/published-leaderboard.mts";
import { filterSnapshotRunRows } from "./modules/run-configurations.mts";
import { latestHarnessConfigurations } from "./modules/matrix-data.mts";
import { expandToolCounts } from "./modules/tool-evidence.mts";
import { explorerSearch, parseExplorerControls, parseExplorerState } from "./modules/url-state.mts";
import { DATASET_PAGE } from "./modules/dataset.mts";
import { loadSnapshot } from "./modules/load-snapshot.mts";
import { createRunEvidenceLoader } from "./modules/load-run-evidence.mts";
import { MATRIX_METRIC_KEY, isMatrixMetric, readPreference } from "./modules/preferences.mts";
import { mean } from "./modules/primitives.mts";
import { createFilters } from "./modules/filters.mts";
import { createDetails } from "./views/details/details.mts";
import { createComparison } from "./views/comparison/comparison.mts";
import { createMatrix } from "./views/matrix/matrix.mts";
import { createPareto } from "./views/pareto/pareto.mts";
import { createSummaryLeaderboards } from "./views/summary-leaderboards/summary-leaderboards.mts";
import { baselineHarnessScores } from "./modules/scoring.mts";

const BASELINE_HARNESS = "baseline-agent";
/** Comparison series colours, resolved per theme by styles/base.css. */
const COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"];
const FILTER_LABELS = {
  model: "Model",
  agent: "Agent",
  harness: "Harness",
  harnessVersion: "Harness version",
  reasoning: "Thinking",
  benchmark: "Benchmark",
  taskFamily: "Task family",
};

const initialControls = parseExplorerControls(location.search);
const initialRoute = parseExplorerState(location.search);
const initialParams = new URLSearchParams(location.search);
const storedMatrixMetric = readPreference(MATRIX_METRIC_KEY);
const requestedMatrixMetric = initialParams.has("metric")
  ? initialControls.matrixMetric
  : storedMatrixMetric;
const initialMatrixMetric = isMatrixMetric(requestedMatrixMetric) ? requestedMatrixMetric : "score";
const state: ExplorerState = {
  index: null,
  snapshot: null,
  views: null,
  revision: null,
  profiles: [],
  trials: [],
  rounds: [],
  toolCalls: [],
  filters: new Map(
    Object.entries({
      ...initialControls.filters,
      ...filtersFromRoute(initialRoute),
    }).map(([name, values]) => [name, new Set(values)]),
  ),
  selected: new Set(initialParams.getAll("select")),
  /** Visible leaderboard rows, best score first. */
  rows: [],
  /** Configurations visible under the filters, before table-only range filters. */
  configurations: [],
  /** Every visible configuration, used for filter counts and menus. */
  allRows: [],
  /** Latest accepted run rows used by compact matrix columns. */
  compactConfigurations: [],
  scoringRows: [],
  paretoCells: [],
  /** Matrix cells retained by key so a hidden compact selection keeps its meaning. */
  matrixCellCache: new Map(),
  /** Numeric range filters. They narrow the table only, not the whole page. */
  rangeFilters: new Map(),
  /** Column whose range popover is currently open. */
  rangeColumn: null,
  filterCategory: null,
  /** Matrix value shown at each model-route and harness intersection. */
  matrixMetric: initialMatrixMetric,
  paretoX: initialParams.get("paretoX") === "tokens" ? "tokens" : "cost",
  baselineScores: null,
  matrixBaselineOnly: initialParams.get("matrixRoutes") !== "all",

  /** Harness families whose individual versions are visible in the matrix. */
  expandedHarnesses: new Set(initialControls.expandedHarnesses),
  matrixGroups: new Set(
    ["model", "harness", "extension"].filter(
      (value) => !initialParams.getAll("ungroup").includes(value),
    ),
  ),
  expandedModels: new Set(initialParams.getAll("expandModel")),
  expandedMatrixGroups: new Set(initialParams.getAll("expandGroup")),
  /** Browser-persisted leaderboard column visibility and order. */
  columnLayout: null,
  /** Card currently open in the dialog, mirrored into the URL. */
  card: null,
};
const status = requiredHtml("#load-status");

function setStatus(kind: string, text: string) {
  status.dataset.kind = kind;
  status.textContent = text;
}

/**
 * Move the loading screen forward. The headline stays human; the shard count
 * is useful detail, so it lives on the smaller line below the bar.
 */
function setLoader(headline: string, progress: number, detail?: string) {
  requiredHtml("#loader-text").textContent = headline;
  requiredHtml(".loader-bar").setAttribute("aria-valuenow", String(Math.round(progress)));
  requiredHtml("#loader-progress").style.width = `${Math.max(2, progress)}%`;
  if (detail) requiredHtml("#loader-detail").textContent = detail;
}

function hideLoader() {
  requiredHtml("#loader").hidden = true;
}

function filtersFromRoute(route: ExplorerSelection) {
  return Object.fromEntries(
    ["model", "reasoning", "agent", "harness", "benchmark"].flatMap((key) =>
      typeof route[key] === "string" ? [[key, [route[key]]]] : [],
    ),
  );
}

function selectedValues(name: string) {
  const values = state.filters.get(name) ?? new Set<string>();
  state.filters.set(name, values);
  return values;
}

function activeFilters(): Filters {
  return Object.fromEntries([...state.filters].map(([name, values]) => [name, [...values]]));
}

function currentSearch() {
  const search = explorerSearch(
    {},
    {
      comparison: "all",
      groupBy: ["model"],
      reference: null,
      sortBy: "score",
      sortDirection: "desc",
      matrixMetric: state.matrixMetric,
      expandedHarnesses: [...state.expandedHarnesses],
      filters: Object.fromEntries(
        [...state.filters]
          .filter(([, values]) => values.size > 0)
          .map(([name, values]) => [name, [...values]]),
      ),
    },
  );
  const params = new URLSearchParams(search);
  for (const group of ["model", "harness", "extension"])
    if (!state.matrixGroups.has(group)) params.append("ungroup", group);
  for (const model of [...state.expandedModels].sort()) params.append("expandModel", model);
  for (const group of [...state.expandedMatrixGroups].sort()) params.append("expandGroup", group);
  if (!state.matrixBaselineOnly) params.set("matrixRoutes", "all");

  for (const selection of state.selected) params.append("select", selection);
  if (state.paretoX !== "cost") params.set("paretoX", state.paretoX);
  if (initialParams.get("testRuns") === "50") params.set("testRuns", "50");
  if (state.card) params.set("card", state.card);
  const theme = new URLSearchParams(location.search).get("__theme");
  if (theme) params.set("__theme", theme);
  return params.size ? `?${params.toString()}` : "";
}

function syncUrl(push = false) {
  const search = currentSearch();
  history[push ? "pushState" : "replaceState"](
    null,
    "",
    (search || location.pathname) + location.hash,
  );
  window.parent.postMessage({ queryString: search }, "https://huggingface.co");
}

const {
  matrixCells,
  groupOptions,
  installControls: installMatrixControls,
  renderCells,
  rowsForCell,
  cellKeyFromRow,
  toggleSelection,
} = createMatrix(state, {
  mean,
  COLORS,
  selectedValues,
  syncUrl,
  render,
  renderMatrixState,
  openModelDetails: (...args) => openModelDetails(...args),
  openHarnessDetails: (...args) => openHarnessDetails(...args),
});

const pareto = createPareto(state, toggleSelection, render, syncUrl);

const leaderboard = createLeaderboard(state, {
  mean,
  openModelDetails: (...args) => openModelDetails(...args),
  openHarnessDetails: (...args) => openHarnessDetails(...args),
  openCellDetails: (...args) => openCellDetails(...args),
});

const loadRunEvidence = createRunEvidenceLoader(state);

const details = createDetails(state, {
  DATASET_PAGE,
  mean,
  setCard: (value) => cardRoute.setCard(value),
  selectedValues,
  activeFilters,
  render,
  syncUrl,
  rowsForCell,
  cellKeyFromRow,
  COLUMN_BY_ID: leaderboard.COLUMN_BY_ID,
  loadRunEvidence,
});
const {
  openConfigurationDetails,
  openRunDetails,
  openModelDetails,
  openHarnessDetails,
  openTaskFamilyDetails,
  openToolDetails,
  openCellDetails,
} = details;
const cardRoute = createCardRoute(state, details, syncUrl);
const renderSummaryLeaderboards = createSummaryLeaderboards(openConfigurationDetails);
const { renderComparison, installControls: installComparisonControls } = createComparison(state, {
  mean,
  COLORS,
  rowsForCell,
  cellKeyFromRow,
  render,
  syncUrl,
  activeFilters,
  openConfigurationDetails,
  openTaskFamilyDetails,
  openToolDetails,
});
const filters = createFilters(state, {
  FILTER_LABELS,
  selectedValues,
  render,
  syncUrl,
  renderGroupOptions: groupOptions,
});
const { renderActiveFilters, buildFilterMenus } = filters;
const { matchesRanges, renderRangeFilters } = leaderboard.installControls({
  selectedValues,
  render,
  placeFilterPopover: filters.placeFilterPopover,
  repositionFilterPopover: filters.repositionFilterPopover,
  openFilterCategory: filters.openFilterCategory,
});

function renderMatrixState(cells: MatrixCell[]): void {
  renderCells(cells);
  renderComparison(cells);
}
function render(): void {
  const snapshot = state.snapshot;
  if (!snapshot) return;
  const configurationRows = withAcceptanceDates(
    aggregateLeaderboard(snapshot.views, activeFilters()),
    snapshot,
  );
  const runRows = filterSnapshotRunRows(snapshot, activeFilters());
  state.scoringRows = runRows;
  renderSummaryLeaderboards(runRows, snapshot.runRows.all);
  const compactRows = latestHarnessConfigurations(
    runRows,
    snapshot.index.runs.map((run) => run.runId),
  );
  state.allRows = aggregateLeaderboard(snapshot.views);
  state.configurations = rankConfigurations(configurationRows);
  state.compactConfigurations = compactRows;
  state.paretoCells = matrixCells(state.configurations, state.compactConfigurations, new Set());
  state.matrixCellCache = new Map(state.paretoCells.map((cell) => [cell.key, cell]));
  const cells = matrixCells(
    state.configurations,
    state.compactConfigurations,
    state.expandedHarnesses,
  );
  renderCells(cells);
  pareto.render(state.paretoCells);
  renderComparison(cells);
  leaderboard.renderResultsTable(configurationRows.filter(matchesRanges));
  renderRangeFilters();
  buildFilterMenus(state.allRows);
  renderActiveFilters();
  requiredHtml("#reset-filters").hidden = ![...state.filters.values()].some(
    (values) => values.size,
  );
}

let initialViewRestored = false;

const latestAdditions = createLatestAdditions(currentSearch, (runId) => void openRunDetails(runId));
installCommunityCards();
installComparisonControls();
installMatrixControls();

function installSnapshot(snapshot: Snapshot, freshness: string) {
  state.snapshot = snapshot;
  state.index = snapshot.index;
  state.views = snapshot.views;
  state.revision = snapshot.revision;
  state.profiles = snapshot.profiles;
  state.trials = snapshot.trials;
  state.rounds = snapshot.rounds;
  state.toolCalls = expandToolCounts(snapshot.toolCounts);
  const acceptedRunIds = snapshot.index.runs.map((run) => run.runId);
  state.baselineScores = baselineHarnessScores(
    snapshot.runRows.all,
    acceptedRunIds,
    BASELINE_HARNESS,
  );
  renderCommunity(snapshot, (runId) => void openRunDetails(runId));
  requiredHtml("#header-run-count").textContent = snapshot.index.runs.length.toLocaleString();
  latestAdditions.render(snapshot);
  hideLoader();
  render();
  setStatus("ready", `${freshness} · Dataset ${snapshot.revision.slice(0, 8)}`);
  if (!initialViewRestored) {
    initialViewRestored = true;
    const initialCard = new URLSearchParams(location.search).get("card");
    if (initialCard) cardRoute.restore(initialCard);
    syncUrl();
    if (location.hash === "#matrix-title") requiredHtml("#matrix-title").scrollIntoView();
  }
}

document.querySelectorAll("dialog").forEach(closeOnOutsideClick);

document.addEventListener("pointerdown", (event) => {
  for (const overlay of document.querySelectorAll("details[data-overlay][open]")) {
    if (event.target instanceof Node && !overlay.contains(event.target))
      overlay.removeAttribute("open");
  }
});
requiredHtml("#reset-filters").addEventListener("click", () => {
  for (const values of state.filters.values()) values.clear();
  state.rangeFilters.clear();
  state.selected.clear();
  render();
  syncUrl();
});

/** True when two filter maps describe the same view. */
function sameFilters(
  left: ReadonlyMap<string, Set<string>>,
  right: ReadonlyMap<string, Set<string>>,
) {
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(name) ?? new Set<string>();
    const b = right.get(name) ?? new Set<string>();
    if (a.size !== b.size || [...a].some((value) => !b.has(value))) return false;
  }
  return true;
}

const sameSelection = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((value) => right.has(value));

window.addEventListener("popstate", () => {
  const controls = parseExplorerControls(location.search);
  const params = new URLSearchParams(location.search);
  const filters = new Map(
    Object.entries(controls.filters).map(([name, values]) => [name, new Set(values)]),
  );
  const selected = new Set(params.getAll("select"));
  const expandedHarnesses = new Set(controls.expandedHarnesses);
  const matrixGroups = new Set(
    ["model", "harness", "extension"].filter((value) => !params.getAll("ungroup").includes(value)),
  );
  const expandedModels = new Set(params.getAll("expandModel"));
  const expandedMatrixGroups = new Set(params.getAll("expandGroup"));
  const matrixMetric = isMatrixMetric(controls.matrixMetric) ? controls.matrixMetric : "score";
  const matrixBaselineOnly = params.get("matrixRoutes") !== "all";
  const routesChanged = matrixBaselineOnly !== state.matrixBaselineOnly;
  state.matrixBaselineOnly = matrixBaselineOnly;

  const matrixMetricChanged = matrixMetric !== state.matrixMetric;
  const expansionChanged =
    !sameSelection(expandedHarnesses, state.expandedHarnesses) ||
    !sameSelection(matrixGroups, state.matrixGroups) ||
    !sameSelection(expandedModels, state.expandedModels) ||
    !sameSelection(expandedMatrixGroups, state.expandedMatrixGroups);
  // Back and forward usually move only the card or harness expansion. Rebuild
  // all views only when data-bearing controls changed; expansion redraws just
  // the matrix and its comparison panel.
  const dataChanged =
    matrixMetricChanged ||
    !sameSelection(selected, state.selected) ||
    !sameFilters(filters, state.filters);
  if (dataChanged) {
    state.filters = filters;
    state.selected = selected;
    state.matrixMetric = matrixMetric;
    state.expandedHarnesses = expandedHarnesses;
    state.matrixGroups = matrixGroups;
    state.expandedModels = expandedModels;
    state.expandedMatrixGroups = expandedMatrixGroups;
    render();
  } else if (expansionChanged || routesChanged) {
    state.expandedHarnesses = expandedHarnesses;
    state.matrixGroups = matrixGroups;
    state.expandedModels = expandedModels;
    state.expandedMatrixGroups = expandedMatrixGroups;
    renderMatrixState(
      matrixCells(state.configurations, state.compactConfigurations, state.expandedHarnesses),
    );
    buildFilterMenus(state.allRows);
  }
  // The card is part of the path too, so Back returns to the previous one.
  cardRoute.restore(params.get("card"));
});

void loadSnapshot(installSnapshot, setLoader, (revision) =>
  setStatus("ready", `Published snapshot · Dataset ${revision.slice(0, 8)}`),
).catch((error: unknown) => {
  console.error(error);
  hideLoader();
  setStatus(
    "error",
    `${state.views ? "Run evidence stopped loading; published scores remain available" : "Could not load the public dataset"}. ${error instanceof Error ? error.message : String(error)}`,
  );
  requiredHtml(".status-bar").hidden = false;
  requiredHtml("#error-help").hidden = false;
});
