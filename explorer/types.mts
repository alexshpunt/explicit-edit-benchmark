import type { baselineHarnessScores } from "./modules/scoring.mts";

export interface PublishedFile {
  path: string;
  sha256: string;
  bytes?: number;
}

export interface Contributor {
  accountId: string;
  profileUrl?: string;
}

interface Definition {
  id: string;
  version?: string;
}

export interface DatasetRun {
  runId: string;
  contract?: string;
  counts?: { trials: number; rounds: number; toolCalls: number };
  definitions?: {
    benchmark?: Definition;
    runner?: Definition;
    taskSet?: { taskIds: string[] };
  };
  submissionId?: string;
  submittedBy?: Contributor;
  verification?: string;
  official?: { executionId?: string; proofPath?: string };
  files?: { trials?: Pick<PublishedFile, "path"> };
}

export interface DatasetIndex {
  schemaVersion: number;
  runs: DatasetRun[];
  explorerSummary?: PublishedFile;
  explorerDetails?: Record<string, PublishedFile>;
}

export interface ModelIdentity {
  modelFamily?: string | null;
  modelId?: string | null;
  provider?: string | null;
  thinking?: string | null;
}

export interface Profile extends ModelIdentity {
  runId: string;
  profileId: string;
  model?: string | null;
  modelVersion?: string | null;
  agentFamily?: string | null;
  agentVersion?: string | null;
  harnessId?: string | null;
  harnessFamily?: string | null;
  harnessVersion?: string | null;
  configurationHash?: string;
  transport?: string | null;
  harnessKind?: string | null;
  adapterVersion?: string | null;
  configurationLabels?: string[];
}

export interface Trial {
  runId: string;
  trialId: string;
  profileId: string;
  taskId: string;
  rounds: number;
  firstExactPassed?: boolean;
  finalExactPassed?: boolean;
  firstScore?: number | null;
  finalScore?: number | null;
}

export interface Round {
  runId: string;
  roundId: string;
  trialId: string;
  seconds?: number | null;
  costUsd?: number | null;
  totalTokens?: number | null;
}

export interface ToolCall {
  runId: string;
  roundId: string;
  tool: string;
}

export interface ToolCount extends ToolCall {
  calls: number;
}

export interface Evidence {
  profiles: Profile[];
  trials: Trial[];
  rounds: Round[];
}

export interface RunEvidence extends Evidence {
  schemaVersion: 1;
  runId: string;
  toolCalls: ToolCall[];
}

export type MetricName = "duration" | "cost" | "tokens";

export interface MetricState {
  total: number;
  observations: number;
}

export interface TrialSample {
  taskId: string;
  firstExactPassed: boolean;
  finalExactPassed: boolean;
  seconds: number | null;
  costUsd: number | null;
  tokens: number | null;
}

interface ConfigurationTaskCell {
  taskId: string;
  firstExactRate: number;
  finalExactRate: number;
  observations?: number;
}

export interface Configuration extends ModelIdentity, Record<MetricName, MetricState> {
  benchmarkId?: string;
  benchmarkVersion?: string | null;
  contract?: string;
  runnerFamily?: string | null;
  runnerVersion?: string | null;
  modelVersion?: string | null;
  agentFamily?: string | null;
  agentVersion?: string | null;
  harnessFamily: string | null;
  harnessVersion?: string | null;
  configurationHash: string;
  configurationHashes: string[];
  configurationLabels?: string[];
  transport?: string | null;
  harnessKind?: string | null;
  adapterVersion?: string | null;
  runId?: string;
  runIds: string[];
  submissionIds: string[];
  acceptedAt?: string | null;
  fullBenchmark?: boolean;
  reasoningModeCount?: number;
  complete: boolean;
  score: number | null;
  firstExactRate: number | null;
  finalExactRate: number | null;
  qualityScore: number | null;
  coverage: number | null;
  recoveryGain: number | null;
  observations: number;
  recoveryRounds: number;
  taskCount: number;
  benchmarkTaskCount: number;
  taskFamilies: string[];
  trialSamples?: TrialSample[];
  configurationTaskCells?: ConfigurationTaskCell[];
  durationSummary: {
    averageCase: number | null;
    totalObserved: number | null;
    coveredTasks: number;
  };
}

export interface RunConfiguration extends Configuration {
  runId: string;
  trialSamples: TrialSample[];
}

export interface Views {
  schemaVersion: number;
  scoring?: { id: string; version: number };
  exclusions?: { policyId: string; policyRevision: string };
  leaderboard: Configuration[];
  taskFamilies?: Record<string, Configuration[]>;
  fullRunKeys?: string[];
  sources?: {
    models?: Record<string, { officialPageUrl?: string }>;
    harnesses?: Record<
      string,
      { repositoryUrl?: string; packageUrl?: string; officialPageUrl?: string }
    >;
  };
  badges?: { harnessFamily?: Record<string, { harnessVersion?: string; score?: number }> };
}

export interface AcceptedRun {
  runId: string;
  acceptedAt: string | null;
  score: number | null;
  submittedBy?: Contributor;
}

export interface RunRows extends Record<string, RunConfiguration[]> {
  all: RunConfiguration[];
}

export interface Snapshot extends Evidence {
  schemaVersion: 1;
  revision: string;
  index: DatasetIndex;
  views: Views;
  runRows: RunRows;
  acceptedRuns: AcceptedRun[];
  recentRuns: AcceptedRun[];
  toolCounts: ToolCount[];
}

export interface SnapshotManifest {
  schemaVersion: 1;
  revision: string;
  file: string;
  sha256: string;
  bytes?: number;
  trials: number;
}

export type ExplorerSelection = Partial<Record<string, string>>;
export type Filters = Partial<
  Record<
    | "provider"
    | "model"
    | "reasoning"
    | "agent"
    | "agentVersion"
    | "harness"
    | "harnessVersion"
    | "benchmark"
    | "benchmarkVersion"
    | "taskFamily"
    | "runner",
    string[]
  >
>;

export interface Controls {
  comparison?: string;
  groupBy?: string[];
  reference?: string | null;
  sortBy?: string;
  sortDirection?: string;
  matrixMetric?: string | null;
  expandedHarnesses?: string[];
  filters?: Filters;
}

export interface ColumnLayout {
  version: 1;
  order: string[];
  hidden: string[];
}

export type MatrixMetric = "score" | "firstExact" | "avgCost" | "avgTokens" | "qualityPerDollar";

export interface Range {
  min: number | null;
  max: number | null;
}

export interface MatrixCell {
  key: string;
  columnKey: string;
  model: string;
  harness: string;
  label: string;
  version?: string | null;
  runId?: string | null;
  sourceRows?: Configuration[] | null;
  compact: boolean;
  grouped?: boolean;
  groupedHarness?: boolean;
  reasoning?: string;
  overall?: boolean;
  unrated?: boolean;
  baseline?: { score: number; delta: number; covered: number; total: number };
  score: number | null;
  firstExactRate: number | null;
  finalExactRate: number | null;
  recoveryGain: number | null;
  duration: number | null;
  averageCost: number | null;
  averageTokens: number | null;
  qualityPerDollar: number | null;
  observations: number;
  costObservations: number;
  tokenObservations: number;
}

export type BaselineScores = ReturnType<typeof baselineHarnessScores<RunConfiguration>>;

export interface ExplorerState {
  index: DatasetIndex | null;
  snapshot: Snapshot | null;
  views: Views | null;
  revision: string | null;
  profiles: Profile[];
  trials: Trial[];
  rounds: Round[];
  toolCalls: ToolCall[];
  filters: Map<string, Set<string>>;
  selected: Set<string>;
  rows: Configuration[];
  configurations: Configuration[];
  allRows: Configuration[];
  compactConfigurations: RunConfiguration[];
  scoringRows: RunConfiguration[];
  paretoCells: MatrixCell[];
  matrixCellCache: Map<string, MatrixCell>;
  rangeFilters: Map<string, Range>;
  rangeColumn: string | null;
  filterCategory: string | null;
  matrixMetric: MatrixMetric;
  paretoX: "cost" | "tokens";
  baselineScores: BaselineScores | null;
  matrixBaselineOnly: boolean;
  expandedHarnesses: Set<string>;
  matrixGroups: Set<string>;
  expandedModels: Set<string>;
  expandedMatrixGroups: Set<string>;
  columnLayout: ColumnLayout | null;
  card: string | null;
}

export type Mean = (values: readonly (number | null | undefined)[]) => number | null;
export type SelectedValues = (name: string) => Set<string>;
export type SyncUrl = (push?: boolean) => void;
export type OpenRun = (runId: string) => void;
export type OpenHarness = (harness: string, version?: string | null) => void;
export type RowsForCell = (cell: {
  sourceRows?: Configuration[] | null;
  model: string;
  harness: string | null;
  version?: string | null;
}) => Configuration[];
