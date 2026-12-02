import type { Round, Snapshot, SnapshotManifest, Trial } from "../../types.mts";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  aggregateRunConfigurations,
  markFullBenchmarkRows,
} from "../../modules/run-configurations.mts";

export type RunCase = readonly [
  runId: string,
  harness: string,
  version: string,
  thinking: string | undefined,
  passes: number,
  taskLimit?: number,
  model?: string,
];
interface FixtureOptions {
  taskIds?: string[];
  measureRound?: (trial: Trial) => Pick<Round, "seconds" | "costUsd" | "totalTokens">;
}

/** Build a checked browser snapshot from run tuples; configure can change evidence before hashing. */
export function snapshotFixture(
  cases: readonly RunCase[],
  configure: (snapshot: Snapshot) => void = () => {},
  {
    taskIds = Array.from({ length: 10 }, (_, index) => `edit/task-${index}`),
    measureRound = () => ({ seconds: 30, costUsd: 0.01, totalTokens: 100 }),
  }: FixtureOptions = {},
) {
  const revision = "a".repeat(40);
  const index = {
    schemaVersion: 1,
    runs: cases.map(([runId, _harness, _version, _thinking, _passes, taskLimit = 10]) => ({
      runId,
      counts: { trials: taskLimit, rounds: taskLimit, toolCalls: 0 },
      definitions: { taskSet: { taskIds } },
      benchmark: { id: "explicit-edit", version: "1" },
    })),
  };
  const profiles = cases.map(
    ([runId, harnessFamily, harnessVersion, thinking, _passes, _tasks, modelFamily = "m"]) => ({
      runId,
      profileId: "profile",
      configurationHash: runId,
      modelFamily,
      provider: "p",
      thinking,
      harnessFamily,
      harnessVersion,
      harnessId: harnessFamily,
      agentFamily: "pi",
      agentVersion: "1",
    }),
  );
  const trials = cases.flatMap(([runId, _harness, _version, _thinking, passes, taskLimit = 10]) =>
    taskIds.slice(0, taskLimit).map((taskId, task) => ({
      runId,
      profileId: "profile",
      trialId: `${runId}-${task}`,
      taskId,
      rounds: 1,
      firstExactPassed: task < passes,
      finalExactPassed: task < passes,
    })),
  );
  const rounds = trials.map((trial) => ({
    runId: trial.runId,
    trialId: trial.trialId,
    roundId: trial.trialId,
    ...measureRound(trial),
  }));
  const rows = aggregateRunConfigurations(index, profiles, trials, rounds);
  const views: Snapshot["views"] = {
    schemaVersion: 1,
    scoring: { id: "explicit-edit-score", version: 2 },
    leaderboard: rows,
    taskFamilies: {},
    sources: { models: {}, harnesses: {} },
  };
  const runRows = { all: rows };
  views.fullRunKeys = markFullBenchmarkRows(runRows, views);
  const acceptedRuns = rows.map((row) => ({
    runId: row.runId,
    acceptedAt: "2026-09-30T00:00:00Z",
    score: row.score,
  }));
  const snapshot: Snapshot = {
    schemaVersion: 1,
    revision,
    index,
    views,
    runRows,
    acceptedRuns,
    recentRuns: acceptedRuns.slice(0, 8),
    profiles,
    trials,
    rounds,
    toolCounts: [],
  };
  configure(snapshot);
  const bytes = gzipSync(JSON.stringify(snapshot));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const manifest: SnapshotManifest = {
    schemaVersion: 1,
    revision,
    file: `snapshots/snapshot.${sha256}.json.gz`,
    sha256,
    trials: trials.length,
  };
  return { bytes, manifest };
}
