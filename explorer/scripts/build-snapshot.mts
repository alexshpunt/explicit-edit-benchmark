import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  aggregateRunConfigurations,
  markFullBenchmarkRows,
} from "../modules/run-configurations.mts";
import { isRecord, median } from "../modules/primitives.mts";
import { compactToolCalls } from "../modules/tool-evidence.mts";
import {
  datasetRevision,
  pinnedDatasetRoot,
  validateDatasetSnapshot,
  verifyPublishedBytes,
} from "../modules/dataset.mts";
import { taskFamily } from "../modules/observation-filters.mts";

import type {
  AcceptedRun,
  DatasetIndex,
  DatasetRun,
  Evidence,
  PublishedFile,
  RunConfiguration,
  RunRows,
  Snapshot,
  SnapshotManifest,
  ToolCall,
  ToolCount,
  Views,
} from "../types.mts";

interface DatasetCommit {
  id: string;
  date: string;
  title?: string;
}

type DatasetSummary = Evidence & { views: Views } & (
    | { schemaVersion: 1; toolCalls: ToolCall[] }
    | { schemaVersion: 2; toolCounts: ToolCount[] }
  );

interface SnapshotOptions {
  dataset?: string;
  output?: string;
  revision?: string | null;
  fetcher?: typeof fetch;
}

const acceptPrefix = "Accept benchmark observation ";
function explicitAcceptance(commit: Pick<DatasetCommit, "title">) {
  return commit.title?.startsWith(acceptPrefix) ? commit.title.slice(acceptPrefix.length) : null;
}

function readIndex(value: unknown): DatasetIndex {
  if (!isRecord(value) || !Array.isArray(value.runs)) throw Error("Invalid Dataset index");
  return value as Partial<DatasetIndex> & Pick<DatasetIndex, "runs" | "schemaVersion">;
}

/** Find a batched run's acceptance commit by comparing adjacent pinned Dataset indexes. */
export async function batchedRunDates(
  runIds: readonly string[],
  commits: readonly DatasetCommit[],
  dataset: string,
  fetcher = fetch,
) {
  const missing = new Set(runIds);
  const dates = new Map<string, string>();
  const indexes = new Map<string, Set<string>>();
  const at = async (commit: DatasetCommit) => {
    const cached = indexes.get(commit.id);
    if (cached) return cached;
    const response = await fetcher(`${dataset}/resolve/${commit.id}/dataset-index.json`);
    if (!response.ok) throw Error(`Dataset index at ${commit.id}: HTTP ${response.status}`);
    const index = readIndex(await response.json());
    const runs = new Set(index.runs.map((run) => run.runId));
    indexes.set(commit.id, runs);
    return runs;
  };
  for (let index = 0; index < commits.length - 1 && missing.size; index++) {
    const commit = commits[index];
    const previousCommit = commits[index + 1];
    if (!commit || !previousCommit) break;
    const current = await at(commit);
    if (![...missing].some((id) => current.has(id))) continue;
    const previous = await at(previousCommit);
    for (const id of missing)
      if (current.has(id) && !previous.has(id)) {
        dates.set(id, commit.date);
        missing.delete(id);
      }
  }
  return dates;
}

/** Give accepted runs their Dataset acceptance dates and full-run median scores. */
export function acceptedRunHighlights(
  runs: readonly Pick<DatasetRun, "runId" | "submittedBy">[],
  rows: readonly Pick<RunConfiguration, "runId" | "score" | "fullBenchmark">[],
  commits: readonly Pick<DatasetCommit, "title" | "date">[],
  batchedDates: ReadonlyMap<string, string> = new Map(),
) {
  const dates = new Map(
    commits.flatMap((commit) => {
      const runId = explicitAcceptance(commit);
      return runId ? [[runId, commit.date] as const] : [];
    }),
  );
  return runs
    .map(({ runId, submittedBy }) => {
      const acceptedAt = dates.get(runId) ?? batchedDates.get(runId);
      if (!acceptedAt || !Number.isFinite(Date.parse(acceptedAt)))
        throw Error(`Missing Dataset acceptance date for ${runId}`);
      return {
        ...(submittedBy ? { submittedBy } : {}),
        runId,
        acceptedAt,
        score: median(
          rows.filter((row) => row.runId === runId && row.fullBenchmark).map((row) => row.score),
        ),
      };
    })
    .sort((left, right) => Date.parse(right.acceptedAt) - Date.parse(left.acceptedAt));
}

/** Give up to eight newest accepted runs their commit dates and full-run median scores. */
export function recentRunHighlights(...args: Parameters<typeof acceptedRunHighlights>) {
  return acceptedRunHighlights(...args).slice(0, 8);
}
/** Build one revision-pinned, checked Explorer artifact from accepted Dataset files. */
export async function buildSnapshot({
  dataset = "https://huggingface.co/datasets/alexshpunt/explicit-edit-benchmark",
  output = "dist",
  revision: requestedRevision = null,
  fetcher = fetch,
}: SnapshotOptions = {}) {
  const indexResponse = await fetcher(
    `${dataset}/resolve/${requestedRevision ?? "main"}/dataset-index.json`,
  );
  if (!indexResponse.ok) throw Error(`Dataset index: HTTP ${indexResponse.status}`);
  const revision = datasetRevision(indexResponse.headers);
  if (requestedRevision && requestedRevision !== revision)
    throw Error(`Requested Dataset revision ${requestedRevision} resolved to ${revision}`);
  const root = pinnedDatasetRoot(dataset, revision);
  const index = readIndex(await indexResponse.json());
  const checked = async (file: PublishedFile) => {
    const response = await fetcher(new URL(file.path, root));
    if (!response.ok) throw Error(`${file.path}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await verifyPublishedBytes(bytes, file.sha256);
    return bytes;
  };
  if (!index.explorerSummary) throw Error("Dataset does not publish an Explorer summary");
  const value: unknown = JSON.parse(
    gunzipSync(await checked(index.explorerSummary)).toString("utf8"),
  );
  if (!isRecord(value)) throw Error("Unsupported Dataset Explorer summary");
  const validTools =
    (value.schemaVersion === 1 && Array.isArray(value.toolCalls)) ||
    (value.schemaVersion === 2 && Array.isArray(value.toolCounts));
  if (
    !validTools ||
    !Array.isArray(value.profiles) ||
    !Array.isArray(value.trials) ||
    !Array.isArray(value.rounds)
  ) {
    throw Error("Unsupported Dataset Explorer summary");
  }
  // The checked publication supplies the versioned row shapes within these arrays.
  const summary = { ...value, schemaVersion: value.schemaVersion } as DatasetSummary;
  const views = summary.views;
  validateDatasetSnapshot(index, views);
  const evidence = {
    profiles: summary.profiles,
    trials: summary.trials,
    rounds: summary.rounds,
    toolCounts:
      summary.schemaVersion === 2 ? summary.toolCounts : compactToolCalls(summary.toolCalls),
  };
  const families = [...new Set(evidence.trials.map((trial) => taskFamily(trial.taskId)))];
  const runRows: RunRows = {
    all: aggregateRunConfigurations(index, evidence.profiles, evidence.trials, evidence.rounds),
  };
  for (const family of families)
    runRows[family] = aggregateRunConfigurations(
      index,
      evidence.profiles,
      evidence.trials,
      evidence.rounds,
      { taskFamily: [family] },
    );
  views.fullRunKeys = markFullBenchmarkRows(runRows, views);
  let acceptedRuns: AcceptedRun[] = [];
  let recentRuns: AcceptedRun[] = [];
  if (index.runs.length) {
    const datasetUrl = new URL(dataset);
    const repository = datasetUrl.pathname.replace(/^\/datasets\//, "").replace(/\/$/, "");
    const commitsUrl = `${datasetUrl.origin}/api/datasets/${repository}/commits/${revision}?limit=1000`;
    const commitsResponse = await fetcher(commitsUrl);
    if (!commitsResponse.ok) throw Error(`Dataset commit history: HTTP ${commitsResponse.status}`);
    const history: unknown = await commitsResponse.json();
    if (!Array.isArray(history)) throw Error("Invalid Dataset commit history");
    const commits = history.filter(
      (commit: unknown): commit is DatasetCommit =>
        isRecord(commit) && typeof commit.id === "string" && typeof commit.date === "string",
    );
    const runIds = index.runs.map((run) => run.runId);
    const explicit = new Set(commits.map(explicitAcceptance));
    const missing = runIds.filter((id) => !explicit.has(id));
    const batched = missing.length
      ? await batchedRunDates(missing, commits, dataset, fetcher)
      : new Map();
    acceptedRuns = acceptedRunHighlights(index.runs, runRows.all, commits, batched);
    recentRuns = acceptedRuns.slice(0, 8);
  }
  const snapshot: Snapshot = {
    schemaVersion: 1,
    revision,
    index,
    views,
    runRows,
    acceptedRuns,
    recentRuns,
    ...evidence,
  };
  const bytes = gzipSync(JSON.stringify(snapshot), { level: 9 });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = `snapshots/snapshot.${sha256}.json.gz`;
  await mkdir(resolve(output, "snapshots"), { recursive: true });
  await writeFile(resolve(output, file), bytes);
  const manifest: SnapshotManifest = {
    schemaVersion: 1,
    revision,
    file,
    sha256,
    bytes: bytes.length,
    trials: evidence.trials.length,
  };
  await writeFile(resolve(output, "snapshot-manifest.json"), JSON.stringify(manifest) + "\n");
  return { revision, trials: evidence.trials.length, bytes: bytes.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void buildSnapshot({
    output: process.argv[2] ?? "dist",
    revision: process.env.DATASET_REVISION || null,
  })
    .then(console.log)
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
