import type { Configuration, Filters, Snapshot, Views } from "../types.mts";
import { canonicalModelFamily, modelReasoning, modelRouteIdentity } from "./identity.mts";
import { matchesFilter, taskFamily } from "./observation-filters.mts";
import { isRecord, mean } from "./primitives.mts";
import { aggregateGroupScore, fullBenchmarkRun, scoreExactRates } from "./scoring.mts";

function comparableText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

export function precomputedFamilyScore(views: Views | null, row: Configuration, family: string) {
  const candidates = views?.taskFamilies?.[family] ?? [];
  return (
    candidates.find((candidate) =>
      candidate.configurationHashes.some((hash) => row.configurationHashes.includes(hash)),
    ) ??
    candidates.find(
      (candidate) =>
        modelRouteIdentity(candidate) === modelRouteIdentity(row) &&
        candidate.harnessFamily === row.harnessFamily &&
        candidate.harnessVersion === row.harnessVersion,
    ) ??
    null
  );
}
/** Score a family by pooling the per-task evidence of full configurations. */
export function pooledFamilyScore(
  views: Views | null,
  rows: readonly Configuration[],
  family: string,
) {
  return aggregateGroupScore(
    rows
      .filter((row) => row.fullBenchmark)
      .flatMap((row) => precomputedFamilyScore(views, row, family) ?? []),
  );
}

export function rankConfigurations(rows: readonly Configuration[]) {
  return rows.toSorted(
    (left, right) =>
      Number(right.fullBenchmark) - Number(left.fullBenchmark) ||
      (right.score ?? 0) - (left.score ?? 0),
  );
}

function leaderboardRowsForFamilies(rows: readonly Configuration[], families: readonly string[]) {
  const wanted = new Set(families);
  const benchmarkTasks = new Set(
    rows.flatMap((row) =>
      (row.configurationTaskCells ?? [])
        .filter((cell) => wanted.has(taskFamily(cell.taskId)))
        .map((cell) => cell.taskId),
    ),
  );
  return rows.flatMap((row) => {
    const byTask = new Map<string, NonNullable<Configuration["configurationTaskCells"]>>();
    for (const cell of row.configurationTaskCells ?? []) {
      if (!wanted.has(taskFamily(cell.taskId))) continue;
      const values = byTask.get(cell.taskId) ?? [];
      values.push(cell);
      byTask.set(cell.taskId, values);
    }
    if (!byTask.size) return [];
    const tasks = [...byTask.values()].map((cells) => ({
      firstExactRate: mean(cells.map((cell) => cell.firstExactRate)),
      finalExactRate: mean(cells.map((cell) => cell.finalExactRate)),
      observations: cells.reduce((total, cell) => total + (cell.observations ?? 0), 0),
    }));
    const firstExactRate = mean(tasks.flatMap((task) => task.firstExactRate ?? [])) ?? 0;
    const finalExactRate = mean(tasks.flatMap((task) => task.finalExactRate ?? [])) ?? 0;
    const coverage = benchmarkTasks.size ? byTask.size / benchmarkTasks.size : 0;
    const { qualityScore, score } = scoreExactRates(firstExactRate, finalExactRate, coverage);
    return [
      {
        ...row,
        firstExactRate,
        finalExactRate,
        recoveryGain: finalExactRate - firstExactRate,
        qualityScore,
        coverage,
        score,
        observations: tasks.reduce((total, task) => total + task.observations, 0),
        taskCount: byTask.size,
        benchmarkTaskCount: benchmarkTasks.size,
        complete: coverage === 1,
        taskFamilies: [...wanted].sort(),
      },
    ];
  });
}

/**
 * Build a configurable leaderboard. Empty benchmark and reasoning filters mean
 * “All”: exact observations roll up by reasoning, benchmark version and family.
 */
export function aggregateLeaderboard(
  views: Views,
  filters: Filters & { sortBy?: string; sortDirection?: string } = {},
) {
  const families = filters.taskFamily ?? [];
  const rows =
    families.length === 1 && families[0] !== undefined
      ? (views.taskFamilies?.[families[0]] ?? [])
      : families.length > 1
        ? leaderboardRowsForFamilies(views.leaderboard, families)
        : views.leaderboard;
  const full = new Set(
    views.fullRunKeys ??
      views.leaderboard
        .filter(fullBenchmarkRun)
        .flatMap((row) =>
          row.runIds.flatMap((runId) => row.configurationHashes.map((hash) => `${runId}\t${hash}`)),
        ),
  );
  const complete = (row: Configuration) =>
    row.runIds.some((runId) =>
      row.configurationHashes.some((hash) => full.has(`${runId}\t${hash}`)),
    );
  const selected = matchesFilter;
  const filtered = rows.filter(
    (row) =>
      selected(row.provider, filters.provider) &&
      (!filters.model?.length ||
        filters.model.some(
          (model) => canonicalModelFamily(model) === canonicalModelFamily(row.modelFamily),
        )) &&
      selected(modelReasoning(row), filters.reasoning) &&
      selected(row.agentFamily, filters.agent) &&
      selected(`${row.agentFamily}\t${row.agentVersion}`, filters.agentVersion) &&
      selected(row.harnessFamily, filters.harness) &&
      selected(`${row.harnessFamily}\t${row.harnessVersion}`, filters.harnessVersion) &&
      selected(row.runnerFamily, filters.runner),
  );
  const direction = filters.sortDirection === "asc" ? 1 : -1;
  const aliases: Record<string, string> = {
    evidence: "coverage",
    reasoning: "thinking",
    model: "modelFamily",
    agent: "agentFamily",
    harness: "harnessFamily",
    duration: "durationSummary.averageCase",
  };
  const sortBy = filters.sortBy ?? "score";
  const field = aliases[sortBy] ?? sortBy;
  const get = (row: Configuration) =>
    field === "score" && !complete(row)
      ? null
      : field
          .split(".")
          .reduce<unknown>((item, key) => (isRecord(item) ? item[key] : undefined), row);
  return filtered
    .toSorted((left, right) => {
      const a = get(left);
      const b = get(right);
      if (a == null || b == null) return Number(a == null) - Number(b == null);
      if (typeof a === "number" && typeof b === "number") return (a - b) * direction;
      return comparableText(a).localeCompare(comparableText(b)) * direction;
    })
    .map((row) => ({ ...row, fullBenchmark: complete(row) }));
}

export function withAcceptanceDates(rows: Configuration[], snapshot: Snapshot) {
  const dates = new Map(snapshot.acceptedRuns.map((run) => [run.runId, run.acceptedAt]));
  return rows.map((row) => ({
    ...row,
    acceptedAt: row.runIds.reduce<string | null>((latest, runId) => {
      const date = dates.get(runId);
      return date && (latest === null || Date.parse(date) > Date.parse(latest)) ? date : latest;
    }, null),
  }));
}
