import type {
  AcceptedRun,
  Configuration,
  ExplorerSelection,
  ExplorerState,
  Filters,
  MatrixCell,
  MatrixMetric,
  RunEvidence,
  Snapshot,
  SnapshotManifest,
} from "./types.mts";
import { requiredElement, requiredHtml } from "./modules/dom.mts";
import { isRecord } from "./core.mts";
import type { TableColumn } from "./modules/leaderboard.mts";
import type { Grid } from "./vendor/gridjs-6.2.0.mjs";

import { renderCommunity, installCommunityCards } from "./modules/community.mts";
import {
  aggregateLeaderboard,
  filterSnapshotRunRows,
  canonicalModelFamily,
  modelRouteLabel,
  modelReasoning,
  normalizeColumnLayout,
  latestHarnessConfigurations,
  expandToolCounts,
  explorerSearch,
  parseExplorerControls,
  parseExplorerState,
  resolveHarnessVersion,
  setViewsData,
  validateDatasetSnapshot,
  verifyPublishedBytes,
} from "./core.mts";
import { createFilters } from "./modules/filters.mts";
import { createLeaderboard, renderDataTable } from "./modules/leaderboard.mts";
import { h } from "./vendor/gridjs-6.2.0.mjs";
import { createDetails } from "./modules/details.mts";
import { createComparison } from "./modules/comparison.mts";
import { createMatrix } from "./modules/matrix.mts";
import { createPareto } from "./modules/pareto.mts";
import { createSummaryLeaderboards } from "./modules/summary-leaderboards.mts";
import { baselineHarnessScores } from "./modules/scoring.mts";

/** Public home of the accepted data, and the base for every provenance link. */
const DATASET_PAGE = "https://huggingface.co/datasets/alexshpunt/explicit-edit-benchmark";
const BASELINE_HARNESS = "baseline-agent";
/** Comparison series colours, resolved per theme by styles/comparison.css. */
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
const LEADERBOARD_LAYOUT_KEY = "benchmark-explorer:leaderboard-layout:v1";
const MATRIX_METRIC_KEY = "benchmark-explorer:matrix-metric:v1";
const MATRIX_METRIC_IDS: ReadonlySet<unknown> = new Set([
  "score",
  "firstExact",
  "avgCost",
  "avgTokens",
  "qualityPerDollar",
]);

function isMatrixMetric(value: unknown): value is MatrixMetric {
  return MATRIX_METRIC_IDS.has(value);
}

function readPreference(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
  } catch {
    return null;
  }
}

function writePreference(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The Explorer still works when storage is disabled or unavailable.
  }
}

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

let restoringCard = false;

/**
 * Keep the open card in the URL, so the browser Back button walks the
 * drill-down path instead of leaving the explorer.
 */
function setCard(value: string | null, push = true) {
  const previous = state.card;
  state.card = value;
  if (restoringCard) return;
  if (value) syncUrl(push);
  else if (previous) syncUrl(false);
}

/** Stable identity of one configuration, used in card URLs. */
function configToken(row: Configuration) {
  return [
    canonicalModelFamily(row.modelFamily),
    row.provider ?? "unknown",
    row.harnessFamily,
    row.harnessVersion ?? "",
    modelReasoning(row),
    row.runId ?? "",
  ].join("|");
}

/** Rows behind a card scope: "all", one configuration, or every harness. */
function scopeOf(token: string) {
  if (!token || token === "all") return state.configurations;
  const [model, provider, harness, version = "", thinking = "", runId = ""] = token.split("|");
  const rows = runId ? (state.snapshot?.runRows.all ?? []) : state.configurations;
  return rows.filter(
    (row) =>
      (model === "*" || canonicalModelFamily(row.modelFamily) === model) &&
      (provider === "*" || (row.provider ?? "unknown") === provider) &&
      (harness === "*" || row.harnessFamily === harness) &&
      (version === "" || (row.harnessVersion ?? "") === version) &&
      (thinking === "" || modelReasoning(row) === thinking) &&
      (runId === "" || row.runId === runId),
  );
}

/**
 * Scope token for a card opened from a set of rows. One row keeps its exact
 * identity; a multi-row scope keeps its reasoning when all evidence agrees.
 */
function scopeToken(rows: Configuration[]) {
  const [first] = rows;
  if (!first) return "all";
  if (rows.length === 1) return configToken(first);
  // Rows that span several harnesses describe a whole model, not one cell.
  const harness =
    new Set(rows.map((row) => row.harnessFamily)).size > 1 ? "*" : first.harnessFamily;
  const runIds = new Set(rows.map((row) => row.runId).filter(Boolean));
  return [
    new Set(rows.map((row) => canonicalModelFamily(row.modelFamily))).size === 1
      ? canonicalModelFamily(first.modelFamily)
      : "*",
    new Set(rows.map((row) => row.provider ?? "unknown")).size === 1
      ? (first.provider ?? "unknown")
      : "*",
    harness,
    new Set(rows.map((row) => row.harnessVersion ?? "")).size === 1
      ? (first.harnessVersion ?? "")
      : "",
    new Set(rows.map(modelReasoning)).size === 1 ? modelReasoning(first) : "",
    runIds.size === 1 ? [...runIds][0] : "",
  ].join("|");
}

/** Reopen whatever card a URL points at. An empty value closes the dialog. */
function openCard(value: string | null) {
  const dialog = requiredElement("#cell-details", HTMLDialogElement);
  const separator = value?.indexOf(":") ?? -1;
  if (!value || separator < 0) {
    dialog.close();
    return;
  }
  const kind = value.slice(0, separator);
  const payload = value.slice(separator + 1);
  if (kind === "run") {
    void openRunDetails(payload);
    return;
  }
  if (kind === "config") {
    openConfigurationDetails(scopeOf(payload));
    return;
  }
  if (kind === "metric") {
    const boundary = payload.indexOf("|");
    const columnId = boundary < 0 ? payload : payload.slice(0, boundary);
    const token = boundary < 0 ? "" : payload.slice(boundary + 1);
    const [row] = scopeOf(token);
    const index = row ? state.rows.indexOf(row) : -1;
    if (row && index >= 0) openCellDetails(row, index, columnId);
    else dialog.close();
    return;
  }
  const boundary = payload.indexOf("|");
  const name = boundary < 0 ? payload : payload.slice(0, boundary);
  const scope = boundary < 0 ? "all" : payload.slice(boundary + 1);
  if (kind === "model") openModelDetails(payload);
  else if (kind === "harness") {
    const [family = "", version = ""] = name.split("@");
    const badgeVersion = state.views?.badges?.harnessFamily?.[family]?.harnessVersion;
    const resolvedVersion =
      version === "latest"
        ? badgeVersion
        : resolveHarnessVersion(state.configurations, family, version || null);
    openHarnessDetails(family, resolvedVersion);
  } else if (kind === "family") openTaskFamilyDetails(name, scopeOf(scope));
  else if (kind === "task") openTaskDetails(name, scopeOf(scope));
  else if (kind === "tool") openToolDetails(name, scopeOf(scope), scope !== "all");
  else dialog.close();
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

function mean(values: readonly (number | null | undefined)[]) {
  return values.length
    ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) / values.length
    : null;
}

const {
  matrixCells,
  groupedMatrixCells,
  renderMatrix,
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

/** Percentage text with one decimal place, e.g. 0.9967 becomes "99.7%". */
function percentText(value: number | null | undefined) {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

const pareto = createPareto(state, toggleSelection, render, syncUrl);
const {
  COLUMN_BY_ID,
  DEFAULT_COLUMN_IDS,
  DEFAULT_COLUMN_LAYOUT,
  REQUIRED_COLUMN_IDS,
  saveColumnLayout,
  clearColumnDropIndicators,
  showColumnDropIndicator,
  moveLeaderboardColumn,
  applyLeaderboardColumnLayout,
  renderColumnSettings,
  renderResultsTable,
  addOverflowTitles,
} = createLeaderboard(state, {
  mean,
  percentText,
  readPreference,
  writePreference,
  LEADERBOARD_LAYOUT_KEY,
  openModelDetails: (...args) => openModelDetails(...args),
  openHarnessDetails: (...args) => openHarnessDetails(...args),
  openCellDetails: (...args) => openCellDetails(...args),
  ensureLeaderboardTable: (...args) => ensureLeaderboardTable(...args),
  getLeaderboardTableObserver: () => getLeaderboardTableObserver(),
});

const runEvidenceCache = new Map<string, Promise<RunEvidence>>();

/** Load and verify the immutable detail package for one opened run. */
async function loadRunEvidence(runId: string): Promise<RunEvidence> {
  const cached = runEvidenceCache.get(runId);
  if (cached) return cached;
  const pending = (async () => {
    const file = state.index?.explorerDetails?.[runId];
    if (!file || !state.revision) throw Error(`Unknown run ${runId}`);
    const url = `${DATASET_PAGE}/resolve/${state.revision}/${file.path}`;
    const response = await fetch(url);
    if (!response.ok) throw Error(`${file.path}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await verifyPublishedBytes(bytes, file.sha256);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    const evidence: unknown = JSON.parse(await new Response(stream).text());
    if (
      !isRecord(evidence) ||
      evidence.schemaVersion !== 1 ||
      evidence.runId !== runId ||
      !Array.isArray(evidence.profiles) ||
      !Array.isArray(evidence.trials) ||
      !Array.isArray(evidence.rounds) ||
      !Array.isArray(evidence.toolCalls)
    ) {
      throw Error(`Invalid run detail ${runId}`);
    }
    // The pinned, checksum-verified file supplies the row schemas.
    return { ...evidence, runId } as RunEvidence;
  })();
  runEvidenceCache.set(runId, pending);
  try {
    return await pending;
  } catch (error) {
    runEvidenceCache.delete(runId);
    throw error;
  }
}

const {
  openConfigurationDetails,
  openRunDetails,
  openModelDetails,
  openHarnessDetails,
  openTaskFamilyDetails,
  openTaskDetails,
  openToolDetails,
  openCellDetails,
  familyScore,
  formatNumber,
  closeOnOutsideClick,
} = createDetails(state, {
  DATASET_PAGE,
  percentText,
  mean,
  scopeToken,
  configToken,
  setCard,
  selectedValues,
  activeFilters,
  render,
  syncUrl,
  rowsForCell,
  cellKeyFromRow,
  COLUMN_BY_ID,
  loadRunEvidence,
  pooledFamilyScore: (...args) => pooledFamilyScore(...args),
});

const renderSummaryLeaderboards = createSummaryLeaderboards(openConfigurationDetails);

const { renderComparison, pooledFamilyScore } = createComparison(state, {
  mean,
  COLORS,
  rowsForCell,
  cellKeyFromRow,
  familyScore,
  activeFilters,
  openConfigurationDetails,
  openTaskFamilyDetails,
  openToolDetails,
});

const {
  renderActiveFilters,
  buildFilterMenus,
  ensureLeaderboardTable,
  getLeaderboardTableObserver,
  matchesRanges,
  renderRangeFilters,
} = createFilters(state, {
  FILTER_LABELS,
  selectedValues,
  render,
  syncUrl,
  renderMatrixState,
  matrixCells,
  COLUMN_BY_ID,
  clearColumnDropIndicators,
  showColumnDropIndicator,
  moveLeaderboardColumn,
  applyLeaderboardColumnLayout,
  addOverflowTitles,
  formatNumber,
});

function renderMatrixState(cells: MatrixCell[]): void {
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
  renderComparison(cells);
}
function withAcceptanceDates(rows: Configuration[], snapshot: Snapshot) {
  const dates = new Map(snapshot.acceptedRuns.map((run) => [run.runId, run.acceptedAt]));
  return rows.map((row) => ({
    ...row,
    acceptedAt: row.runIds.reduce<string | null>((latest, runId) => {
      const date = dates.get(runId);
      return date && (latest === null || Date.parse(date) > Date.parse(latest)) ? date : latest;
    }, null),
  }));
}
function render(): void {
  const snapshot = state.snapshot;
  if (!snapshot) return;
  const configurationRows = withAcceptanceDates(
    aggregateLeaderboard(state.index, state.profiles, state.trials, state.rounds, activeFilters()),
    snapshot,
  );
  const runRows = filterSnapshotRunRows(snapshot, activeFilters());
  state.scoringRows = runRows;
  renderSummaryLeaderboards(runRows, snapshot.runRows.all);
  const compactRows = latestHarnessConfigurations(
    runRows,
    snapshot.index.runs.map((run) => run.runId),
  );
  state.allRows = aggregateLeaderboard(state.index, state.profiles, state.trials, state.rounds, {});
  state.configurations = configurationRows.toSorted(
    (left, right) =>
      Number(right.fullBenchmark) - Number(left.fullBenchmark) ||
      (right.score ?? 0) - (left.score ?? 0),
  );
  state.compactConfigurations = compactRows;
  state.paretoCells = matrixCells(state.configurations, state.compactConfigurations, new Set());
  state.matrixCellCache = new Map(state.paretoCells.map((cell) => [cell.key, cell]));
  const cells = matrixCells(
    state.configurations,
    state.compactConfigurations,
    state.expandedHarnesses,
  );
  renderMatrixState(cells);
  pareto.render(state.paretoCells);
  renderComparison(cells);
  renderResultsTable(configurationRows.filter(matchesRanges));
  renderRangeFilters();
  buildFilterMenus(state.allRows);
  renderActiveFilters();
  requiredHtml("#reset-filters").hidden = ![...state.filters.values()].some(
    (values) => values.size,
  );
}

/** Show five to eight additions, fitting the desktop intro without padding out the header. */
function fitRecentRuns() {
  const items = [...requiredHtml("#recent-runs").querySelectorAll<HTMLLIElement>(":scope > li")];
  items.forEach((item) => {
    item.hidden = false;
  });
  let count = Math.min(5, items.length);
  const last = items.at(-1);
  if (window.matchMedia("(min-width: 901px)").matches && last) {
    const card = requiredHtml(".editorial-data");
    const budget = requiredHtml(".editorial-intro").getBoundingClientRect().height;
    const bottomPadding = card.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
    for (let index = 5; index < items.length; index++) {
      const item = items[index];
      if (
        !item ||
        item.getBoundingClientRect().bottom - card.getBoundingClientRect().top + bottomPadding >
          budget
      )
        break;
      count = index + 1;
    }
  }
  items.forEach((item, index) => {
    item.hidden = index >= count;
  });
}
const recentRunsObserver = new ResizeObserver(fitRecentRuns);
recentRunsObserver.observe(requiredHtml(".editorial-intro"));
window.addEventListener("resize", fitRecentRuns);
void document.fonts.ready.then(fitRecentRuns);

function renderRecentRuns(snapshot: Snapshot) {
  requiredHtml("#header-run-count").textContent = snapshot.index.runs.length.toLocaleString();
  const list = requiredHtml("#recent-runs");
  const profiles = new Map<string, Snapshot["profiles"][number]>();
  for (const profile of state.profiles) {
    if (!profiles.has(profile.runId)) profiles.set(profile.runId, profile);
  }
  list.replaceChildren(
    ...snapshot.recentRuns.map((run) => {
      const profile = profiles.get(run.runId);
      const item = document.createElement("li");
      const link = document.createElement("a");
      const url = new URL(currentSearch() || location.pathname, location.href);
      url.searchParams.set("card", `run:${run.runId}`);
      link.href = url.href;
      const score = document.createElement("strong");
      score.className = "recent-score";
      score.textContent = run.score == null ? "—" : (run.score * 100).toFixed(1);
      score.title = run.score == null ? "No full-run score" : "Median score of full configurations";
      const firstDivider = document.createElement("span");
      firstDivider.className = "recent-divider";
      firstDivider.setAttribute("aria-hidden", "true");
      const date = document.createElement("time");
      date.dateTime = run.acceptedAt ?? "";
      date.textContent = new Intl.DateTimeFormat("en", {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }).format(new Date(run.acceptedAt ?? 0));
      date.title = `Added to the dataset ${run.acceptedAt}`;
      const secondDivider = firstDivider.cloneNode();
      const label = document.createElement("span");
      const name = document.createElement("strong");
      name.textContent = profile
        ? `${modelRouteLabel(profile)} · ${profile.harnessFamily ?? profile.harnessId ?? "Harness"}`
        : run.runId;
      const id = document.createElement("small");
      id.textContent = run.runId;
      if (run.submittedBy?.accountId) id.textContent += ` · by @${run.submittedBy.accountId}`;
      link.title = `${name.textContent} · ${run.runId}`;
      label.className = "recent-identity";
      label.append(name, id);
      const arrow = document.createElement("span");
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "↗";
      link.append(score, firstDivider, date, secondDivider, label, arrow);
      link.addEventListener("click", (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        void openRunDetails(run.runId);
      });
      item.append(link);
      return item;
    }),
  );
  fitRecentRuns();
}
let additionsGrid: Grid | undefined;
function renderAllAdditions() {
  const snapshot = state.snapshot;
  if (!snapshot) return;
  const profiles = new Map<string, Snapshot["profiles"][number]>();
  for (const profile of state.profiles)
    if (!profiles.has(profile.runId)) profiles.set(profile.runId, profile);
  const rows = snapshot.acceptedRuns.map((run) => ({
    ...run,
    profile: profiles.get(run.runId),
  }));
  const columns: TableColumn<AcceptedRun & { profile?: Snapshot["profiles"][number] }>[] = [
    {
      id: "dateAdded",
      name: "Date added",
      sort: false,
      cell: (row) =>
        new Intl.DateTimeFormat("en", {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone: "UTC",
        }).format(new Date(row.acceptedAt ?? 0)),
    },
    {
      id: "score",
      name: "Score",
      sort: false,
      cell: (row) => (row.score == null ? "—" : Number((row.score * 100).toFixed(1))),
    },
    {
      id: "model",
      name: "Provider / model",
      sort: false,
      cell: (row) => modelRouteLabel(row.profile ?? {}),
    },
    {
      id: "agent",
      name: "Agent / harness",
      sort: false,
      cell: (row) =>
        `${row.profile?.agentFamily ?? "Agent"} / ${row.profile?.harnessFamily ?? row.profile?.harnessId ?? "Harness"}`,
    },
    { id: "run", name: "Run", sort: false, cell: (row) => row.runId },
  ];
  additionsGrid?.destroy();
  const host = requiredHtml("#additions-grid");
  host.replaceChildren();
  additionsGrid = renderDataTable(host, rows, columns, {
    className: "results-table",
    onCell: ({ cell, row }) =>
      h(
        "button",
        {
          type: "button",
          className: "cell-detail",
          title: `Open ${row.runId}`,
          onClick: () => {
            requiredElement("#additions-dialog", HTMLDialogElement).close();
            void openRunDetails(row.runId);
          },
        },
        String(cell),
      ),
  });
}

const SNAPSHOT_CACHE = "benchmark-explorer:snapshots:v1";
const SNAPSHOT_MANIFEST_KEY = "benchmark-explorer:snapshot-manifest:v1";
let initialViewRestored = false;

installCommunityCards();

requiredHtml("#view-all-additions").addEventListener("click", () => {
  renderAllAdditions();
  requiredElement("#additions-dialog", HTMLDialogElement).showModal();
});
requiredHtml("#close-additions").addEventListener("click", () =>
  requiredElement("#additions-dialog", HTMLDialogElement).close(),
);

function validSnapshotManifest(manifest: unknown): manifest is SnapshotManifest {
  return (
    isRecord(manifest) &&
    manifest.schemaVersion === 1 &&
    typeof manifest.revision === "string" &&
    typeof manifest.file === "string" &&
    typeof manifest.sha256 === "string" &&
    /^[a-f0-9]{40}$/.test(manifest.revision) &&
    /^snapshots\/snapshot\.[a-f0-9]{64}\.json\.gz$/.test(manifest.file) &&
    manifest.file === `snapshots/snapshot.${manifest.sha256}.json.gz`
  );
}

async function parseSnapshot(manifest: SnapshotManifest, bytes: ArrayBuffer): Promise<Snapshot> {
  await verifyPublishedBytes(bytes, manifest.sha256);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const value: unknown = JSON.parse(await new Response(stream).text());
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.revision !== manifest.revision ||
    !isRecord(value.runRows) ||
    !Array.isArray(value.runRows.all) ||
    !Array.isArray(value.acceptedRuns) ||
    !Array.isArray(value.recentRuns) ||
    !Array.isArray(value.trials) ||
    value.trials.length !== manifest.trials ||
    !Array.isArray(value.toolCounts)
  )
    throw Error("Snapshot contents do not match the manifest");
  // The manifest checksum binds the complete published row schemas.
  const snapshot = { ...value, schemaVersion: 1, revision: manifest.revision } as Snapshot;
  validateDatasetSnapshot(snapshot.index, snapshot.views);
  return snapshot;
}

function installSnapshot(snapshot: Snapshot, freshness: string) {
  setViewsData(snapshot.views);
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
  renderRecentRuns(snapshot);
  hideLoader();
  render();
  setStatus("ready", `${freshness} · Dataset ${snapshot.revision.slice(0, 8)}`);
  if (!initialViewRestored) {
    initialViewRestored = true;
    const initialCard = new URLSearchParams(location.search).get("card");
    if (initialCard) {
      restoringCard = true;
      try {
        openCard(initialCard);
      } finally {
        restoringCard = false;
      }
    }
    syncUrl();
    if (location.hash === "#matrix-title") requiredHtml("#matrix-title").scrollIntoView();
  }
}

async function cachedSnapshot() {
  if (!("caches" in globalThis)) return null;
  const manifest = readPreference(SNAPSHOT_MANIFEST_KEY);
  if (!validSnapshotManifest(manifest)) return null;
  const response = await (await caches.open(SNAPSHOT_CACHE)).match(`./${manifest.file}`);
  if (!response) return null;
  return { manifest, snapshot: await parseSnapshot(manifest, await response.arrayBuffer()) };
}

async function load() {
  if (typeof DecompressionStream === "undefined")
    throw new Error("This browser does not support gzip streams. Use a current browser.");
  setLoader("Loading benchmark results…", 5, "Checking the saved snapshot");
  const saved = await cachedSnapshot().catch(() => null);
  if (saved) installSnapshot(saved.snapshot, "Saved snapshot; checking freshness");

  const manifestResponse = await fetch("./snapshot-manifest.json", { cache: "no-store" });
  if (!manifestResponse.ok) throw Error(`Snapshot manifest: HTTP ${manifestResponse.status}`);
  const manifest: unknown = await manifestResponse.json();
  if (!validSnapshotManifest(manifest)) throw Error("Unsupported snapshot manifest");
  if (saved?.manifest.sha256 === manifest.sha256) {
    setStatus("ready", `Published snapshot · Dataset ${manifest.revision.slice(0, 8)}`);
    return;
  }

  setLoader("Loading benchmark results…", 35, "Downloading the current snapshot");
  const response = await fetch(`./${manifest.file}`);
  if (!response.ok) throw Error(`Snapshot: HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  const snapshot = await parseSnapshot(manifest, bytes);
  if ("caches" in globalThis) {
    const cache = await caches.open(SNAPSHOT_CACHE);
    await cache.put(`./${manifest.file}`, new Response(bytes));
    writePreference(SNAPSHOT_MANIFEST_KEY, manifest);
  }
  installSnapshot(snapshot, "Published snapshot");
}

document.querySelectorAll("dialog").forEach(closeOnOutsideClick);

document.addEventListener("pointerdown", (event) => {
  for (const overlay of document.querySelectorAll("details[data-overlay][open]")) {
    if (event.target instanceof Node && !overlay.contains(event.target))
      overlay.removeAttribute("open");
  }
});
requiredElement("#cell-details", HTMLDialogElement).addEventListener("close", () => setCard(null));

requiredHtml("#clear-selection").addEventListener("click", () => {
  state.selected.clear();
  render();
  syncUrl(true);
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
  restoringCard = true;
  try {
    openCard(params.get("card"));
  } finally {
    restoringCard = false;
  }
});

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

requiredHtml("#reset-columns").addEventListener("click", () => {
  state.columnLayout = normalizeColumnLayout(
    DEFAULT_COLUMN_IDS,
    DEFAULT_COLUMN_LAYOUT,
    REQUIRED_COLUMN_IDS,
  );
  saveColumnLayout();
  renderColumnSettings();
  applyLeaderboardColumnLayout();
});

renderColumnSettings();

void load().catch((error: unknown) => {
  console.error(error);
  hideLoader();
  setStatus(
    "error",
    `${state.views ? "Run evidence stopped loading; published scores remain available" : "Could not load the public dataset"}. ${error instanceof Error ? error.message : String(error)}`,
  );
  requiredHtml(".status-bar").hidden = false;
  requiredHtml("#error-help").hidden = false;
});
