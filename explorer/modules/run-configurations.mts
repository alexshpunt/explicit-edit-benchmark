import type {
  Configuration,
  DatasetIndex,
  Filters,
  MetricName,
  MetricState,
  Profile,
  Round,
  RunConfiguration,
  RunRows,
  Snapshot,
  Trial,
  TrialSample,
} from "../types.mts";
import { exactIdentity } from "./identity.mts";
import { matchesFilter, taskFamily, trialMatchesFilters } from "./observation-filters.mts";
import { metricAverage, metricState } from "./observed-metrics.mts";
import { mean } from "./primitives.mts";
import { scoreExactRates } from "./scoring.mts";

interface ConfigurationGroup
  extends ReturnType<typeof exactIdentity>, Record<MetricName, MetricState> {
  runId: string;
  observations: number;
  tasks: Map<string, ReturnType<typeof taskResult>>;
  taskFamilies: Set<string>;
  trialSamples: TrialSample[];
  recoveryRounds: number;
}

const metricNames = ["duration", "cost", "tokens"] as const;
/** Per-trial sample fields for each observed metric. */
const SAMPLE_FIELDS = { duration: "seconds", cost: "costUsd", tokens: "tokens" } as const;

function taskResult() {
  return {
    observations: 0,
    firstExactPasses: 0,
    finalExactPasses: 0,
    duration: metricState(),
  };
}

/**
 * Aggregate accepted observations by run and exact configuration. Unlike the
 * published leaderboard view, repeated accepted runs stay separate so a
 * compact matrix cell can honestly use the last accepted run.
 */
export function aggregateRunConfigurations(
  index: DatasetIndex,
  profiles: readonly Profile[],
  trials: readonly Trial[],
  rounds: readonly Round[],
  filters: Filters = {},
): RunConfiguration[] {
  const runs = new Map(index.runs.map((run) => [run.runId, run]));
  const profileMap = new Map(
    profiles.map((profile) => [`${profile.runId}::${profile.profileId}`, profile]),
  );
  const benchmarkTasks = new Map<string, Set<string>>();
  const roundStats = new Map<string, Record<MetricName, MetricState> & { rounds: number }>();

  for (const trial of trials) {
    const run = runs.get(trial.runId);
    if (!run) continue;
    const family = taskFamily(trial.taskId);
    if (!matchesFilter(family, filters.taskFamily)) continue;
    const definedTasks = run.definitions?.taskSet?.taskIds;
    const tasks =
      benchmarkTasks.get(trial.runId) ??
      new Set(
        Array.isArray(definedTasks)
          ? definedTasks.filter((taskId) => matchesFilter(taskFamily(taskId), filters.taskFamily))
          : [],
      );
    tasks.add(trial.taskId);
    benchmarkTasks.set(trial.runId, tasks);
  }

  for (const round of rounds) {
    const key = `${round.runId}::${round.trialId}`;
    const stats = roundStats.get(key) ?? {
      rounds: 0,
      duration: metricState(),
      cost: metricState(),
      tokens: metricState(),
    };
    stats.rounds += 1;
    for (const [name, field] of [
      ["duration", "seconds"],
      ["cost", "costUsd"],
      ["tokens", "totalTokens"],
    ] as const) {
      const value = round[field];
      if (typeof value === "number" && Number.isFinite(value)) {
        stats[name].total += value;
        stats[name].observations += 1;
      }
    }
    roundStats.set(key, stats);
  }

  const groups = new Map<string, ConfigurationGroup>();
  for (const trial of trials) {
    const run = runs.get(trial.runId);
    const profile = profileMap.get(`${trial.runId}::${trial.profileId}`);
    if (!run || !profile) continue;
    const family = taskFamily(trial.taskId);
    const identity = exactIdentity(profile, run);
    if (!trialMatchesFilters(identity, family, filters)) continue;
    const key = JSON.stringify([trial.runId, identity]);
    const group = groups.get(key) ?? {
      ...identity,
      runId: trial.runId,
      observations: 0,
      tasks: new Map<string, ReturnType<typeof taskResult>>(),
      taskFamilies: new Set<string>(),
      trialSamples: [],
      recoveryRounds: 0,
      duration: metricState(),
      cost: metricState(),
      tokens: metricState(),
    };
    group.observations += 1;
    const task = group.tasks.get(trial.taskId) ?? taskResult();
    task.observations += 1;
    task.firstExactPasses += Number(trial.firstExactPassed === true);
    task.finalExactPasses += Number(trial.finalExactPassed === true);
    group.tasks.set(trial.taskId, task);
    group.taskFamilies.add(family);
    group.recoveryRounds += Math.max(0, trial.rounds - 1);
    const sample: TrialSample = {
      taskId: trial.taskId,
      firstExactPassed: trial.firstExactPassed === true,
      finalExactPassed: trial.finalExactPassed === true,
      seconds: null,
      costUsd: null,
      tokens: null,
    };
    const stats = roundStats.get(`${trial.runId}::${trial.trialId}`);
    if (stats && stats.rounds === trial.rounds) {
      for (const name of metricNames) {
        if (stats[name].observations === stats.rounds) {
          group[name].total += stats[name].total;
          group[name].observations += 1;
          sample[SAMPLE_FIELDS[name]] = stats[name].total;
          if (name === "duration") {
            task.duration.total += stats[name].total;
            task.duration.observations += 1;
          }
        }
      }
    }
    group.trialSamples.push(sample);
    groups.set(key, group);
  }

  return [...groups.values()].map((group) => {
    const taskResults = [...group.tasks.values()];
    const firstExactRate = mean(
      taskResults.map((task) => task.firstExactPasses / task.observations),
    );
    const finalExactRate = mean(
      taskResults.map((task) => task.finalExactPasses / task.observations),
    );
    const taskCount = group.tasks.size;
    const benchmarkTaskCount = benchmarkTasks.get(group.runId)?.size ?? taskCount;
    const coverage = benchmarkTaskCount ? taskCount / benchmarkTaskCount : null;
    const { qualityScore, score } = scoreExactRates(firstExactRate, finalExactRate, coverage);
    return {
      ...group,
      tasks: undefined,
      firstExactRate,
      finalExactRate,
      recoveryGain:
        firstExactRate == null || finalExactRate == null ? null : finalExactRate - firstExactRate,
      qualityScore,
      coverage,
      score,
      taskCount,
      benchmarkTaskCount,
      complete: taskCount === benchmarkTaskCount,
      durationSummary: {
        averageCase: metricAverage(group, "duration"),
        totalObserved: group.duration.observations ? group.duration.total : null,
        coveredTasks: taskResults.filter((task) => task.duration.observations > 0).length,
      },
      taskFamilies: [...group.taskFamilies].sort(),
      runIds: [group.runId],
      configurationHashes: [group.configurationHash],
      submissionIds: runIdToSubmission(index, group.runId),
    };
  });
}

/** Mark run rows against the published whole-benchmark task count, not their local task sets. */
export function markFullBenchmarkRows(
  runRows: RunRows,
  views: { leaderboard: readonly Pick<Configuration, "benchmarkTaskCount">[] },
) {
  const benchmarkTasks = Math.max(0, ...views.leaderboard.map((row) => row.benchmarkTaskCount));
  const full = new Set(
    runRows.all
      .filter((row) => benchmarkTasks > 0 && row.taskCount === benchmarkTasks)
      .map((row) => `${row.runId}\t${row.configurationHash}`),
  );
  for (const rows of Object.values(runRows))
    for (const row of rows) row.fullBenchmark = full.has(`${row.runId}\t${row.configurationHash}`);
  return [...full];
}
/** Filter pre-aggregated run configurations without re-reading benchmark trials. */
export function filterSnapshotRunRows(snapshot: Snapshot, filters: Filters = {}) {
  const families = filters.taskFamily ?? [];
  const rows =
    families.length === 1 && families[0] !== undefined
      ? (snapshot.runRows[families[0]] ?? [])
      : families.length
        ? aggregateRunConfigurations(
            snapshot.index,
            snapshot.profiles,
            snapshot.trials,
            snapshot.rounds,
            { taskFamily: families },
          )
        : snapshot.runRows.all;
  return rows.filter((row) =>
    trialMatchesFilters(row, row.taskFamilies[0], { ...filters, taskFamily: [] }),
  );
}
function runIdToSubmission(index: DatasetIndex, runId: string) {
  const submissionId = index.runs.find((run) => run.runId === runId)?.submissionId;
  return submissionId ? [submissionId] : [];
}
