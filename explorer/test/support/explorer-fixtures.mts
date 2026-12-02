import assert from "node:assert/strict";
import type {
  Configuration,
  ExplorerState,
  MatrixCell,
  RunConfiguration,
  Snapshot,
} from "../../types.mts";
import type { createMatrix } from "../../views/matrix/matrix.mts";

export function present<T>(value: T | null | undefined): T {
  assert.ok(value != null, "Expected fixture evidence to be present");
  return value;
}

export function configuration(overrides: Partial<Configuration> = {}): Configuration {
  return {
    harnessFamily: "harness",
    configurationHash: "configuration",
    configurationHashes: [],
    runIds: [],
    submissionIds: [],
    complete: true,
    score: null,
    firstExactRate: null,
    finalExactRate: null,
    qualityScore: null,
    coverage: null,
    recoveryGain: null,
    observations: 0,
    recoveryRounds: 0,
    taskCount: 0,
    benchmarkTaskCount: 0,
    taskFamilies: [],
    duration: { total: 0, observations: 0 },
    cost: { total: 0, observations: 0 },
    tokens: { total: 0, observations: 0 },
    durationSummary: { averageCase: null, totalObserved: null, coveredTasks: 0 },
    ...overrides,
  };
}

export function runConfiguration(
  runId: string,
  overrides: Partial<Configuration> = {},
): RunConfiguration {
  return { ...configuration(overrides), runId, trialSamples: overrides.trialSamples ?? [] };
}

export function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    schemaVersion: 1,
    revision: "a".repeat(40),
    index: { schemaVersion: 1, runs: [] },
    views: { schemaVersion: 1, leaderboard: [] },
    runRows: { all: [] },
    acceptedRuns: [],
    recentRuns: [],
    profiles: [],
    trials: [],
    rounds: [],
    toolCounts: [],
    ...overrides,
  };
}

export function matrixState(overrides: Partial<ExplorerState> = {}): ExplorerState {
  return {
    index: null,
    snapshot: null,
    views: null,
    revision: null,
    profiles: [],
    trials: [],
    rounds: [],
    toolCalls: [],
    filters: new Map(),
    selected: new Set(),
    rows: [],
    configurations: [],
    allRows: [],
    compactConfigurations: [],
    scoringRows: [],
    paretoCells: [],
    matrixCellCache: new Map(),
    rangeFilters: new Map(),
    rangeColumn: null,
    filterCategory: null,
    matrixMetric: "score",
    paretoX: "cost",
    baselineScores: null,
    matrixBaselineOnly: false,
    expandedHarnesses: new Set(),
    matrixGroups: new Set(),
    expandedModels: new Set(),
    expandedMatrixGroups: new Set(),
    columnLayout: null,
    card: null,
    ...overrides,
  };
}

export function matrixCell(
  model: string,
  harness: string,
  overrides: Partial<MatrixCell> = {},
): MatrixCell {
  return {
    key: model + harness,
    model,
    harness,
    label: harness,
    columnKey: harness,
    compact: true,
    score: null,
    firstExactRate: null,
    finalExactRate: null,
    recoveryGain: null,
    duration: null,
    averageCost: null,
    averageTokens: null,
    qualityPerDollar: null,
    observations: 1,
    costObservations: 0,
    tokenObservations: 0,
    sourceRows: [],
    ...overrides,
  };
}

export const matrixActions: Parameters<typeof createMatrix>[1] = {
  mean: (values) =>
    values.length
      ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) / values.length
      : null,
  COLORS: [],
  selectedValues: () => new Set<string>(),
  syncUrl: () => {},
  render: () => {},
  renderMatrixState: () => {},
  openModelDetails: () => {},
  openHarnessDetails: () => {},
};
