import type { Configuration, ModelIdentity } from "../types.mts";

type ScoredRow = ModelIdentity &
  Pick<Configuration, "runId" | "harnessFamily" | "harnessVersion" | "fullBenchmark" | "score">;

interface HarnessRating<T> {
  score: number;
  delta: number;
  covered: number;
  coverage: number;
  models: string[];
  total: number;
  version: string | null;
  rows: T[];
}

import {
  modelIdentity,
  modelLabel,
  modelRouteIdentity,
  resolveHarnessVersion,
} from "./identity.mts";
import { median, isFiniteNumber } from "./primitives.mts";

/** Median full-run score, with one vote per run and model-provider-reasoning route. */
export function combinationScore(
  rows: readonly (ModelIdentity & Pick<Configuration, "runId" | "fullBenchmark" | "score">)[],
) {
  const runs = new Map<string, number[]>();
  for (const row of rows) {
    if (!row.fullBenchmark || !isFiniteNumber(row.score)) continue;
    const key = JSON.stringify([row.runId, modelRouteIdentity(row)]);
    runs.set(key, [...(runs.get(key) ?? []), row.score]);
  }
  return median([...runs.values()].map(median));
}

/** Display-only grouped score: one median per provider-reasoning route, then one group median. */
export function groupedScore(cells: readonly { model: string; score: number | null }[]) {
  const routes = new Map<string, (number | null)[]>();
  for (const cell of cells) routes.set(cell.model, [...(routes.get(cell.model) ?? []), cell.score]);
  return median([...routes.values()].map(median));
}
/** Model score: one vote per harness, regardless of repeat count. */
export function modelScore(combinations: readonly { score: number | null }[]) {
  return median(combinations.map((item) => item.score));
}

/** Latest complete harness version separately for each model-provider-reasoning route. */
export function scoredCombinations<T extends ScoredRow>(rows: readonly T[]) {
  const pairs = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.fullBenchmark || !isFiniteNumber(row.score)) continue;
    const key = JSON.stringify([row.harnessFamily, modelRouteIdentity(row)]);
    pairs.set(key, [...(pairs.get(key) ?? []), row]);
  }
  return [...pairs.values()].flatMap((members) => {
    const [first] = members;
    if (!first) return [];
    const version = resolveHarnessVersion(members, first.harnessFamily, "latest") ?? "";
    const sourceRows = members.filter((row) => (row.harnessVersion ?? "") === version);
    const score = combinationScore(sourceRows);
    if (score === null) return [];
    return [
      {
        harness: first.harnessFamily,
        route: modelRouteIdentity(first),
        model: modelLabel(first),
        modelKey: modelIdentity(first),
        version,
        score,
        sourceRows,
      },
    ];
  });
}

/** Aggregate a model's latest combinations with one vote per harness. */
export function modelRowsScore(rows: readonly ScoredRow[]) {
  const byHarness = new Map<string | null, ScoredRow[]>();
  for (const item of scoredCombinations(rows))
    byHarness.set(item.harness, [...(byHarness.get(item.harness) ?? []), ...item.sourceRows]);
  return modelScore(
    [...byHarness.values()].map((sourceRows) => ({ score: combinationScore(sourceRows) })),
  );
}
/** Fixed baseline route universe; missing results contribute zero delta, never source data. */
export function baselineHarnessScores<T extends ScoredRow>(
  rows: readonly T[],
  _acceptedRunIds: readonly string[] = [],
  baselineHarness = "baseline-agent",
) {
  const combinations = scoredCombinations(rows);
  const baselines = new Map(
    combinations
      .filter((item) => item.harness === baselineHarness)
      .map((item) => [
        item.route,
        { score: item.score, version: item.version, rows: item.sourceRows },
      ]),
  );
  const models = baselines.size;
  const baselineMean = models
    ? [...baselines.values()].reduce((sum, item) => sum + item.score, 0) / models
    : null;
  const harnesses = new Map<string | null, HarnessRating<T>>();
  if (baselineMean !== null)
    for (const harness of new Set(combinations.map((item) => item.harness))) {
      const matched = combinations.flatMap((item) => {
        const baseline = baselines.get(item.route);
        return item.harness === harness && baseline ? [{ ...item, baseline: baseline.score }] : [];
      });
      const delta = matched.reduce((sum, item) => sum + item.score - item.baseline, 0) / models;
      harnesses.set(harness, {
        score: baselineMean + delta,
        delta,
        covered: matched.length,
        coverage: matched.length / models,
        models: matched.map((item) => item.route),
        total: models,
        version: null,
        rows: matched.flatMap((item) => item.sourceRows),
      });
    }
  return { baselineHarness, baselineMean, models, baselines, harnesses };
}

/** Score points delivered for one dollar of observed average model cost. */
export function qualityPerDollar(
  scorePoints: number | null | undefined,
  averageCost: number | null | undefined,
) {
  return isFiniteNumber(scorePoints) && isFiniteNumber(averageCost) && averageCost > 0
    ? scorePoints / averageCost
    : null;
}

/** True only when a configuration covers the full published benchmark. */
export function fullBenchmarkRun(
  row: Partial<Pick<Configuration, "fullBenchmark" | "complete" | "coverage">>,
) {
  return (
    row.fullBenchmark === true ||
    (row.fullBenchmark == null && row.complete === true && row.coverage === 1)
  );
}

/**
 * Score for the configurations that share one identity: a model, an agent, a
 * harness, or a reasoning mode.
 *
 * Only configurations that cover the full published benchmark contribute to
 * this score. Partial runs stay visible in individual configuration details.
 */
export function aggregateGroupScore(
  rows: readonly (Pick<Configuration, "observations"> &
    Partial<
      Pick<
        Configuration,
        | "fullBenchmark"
        | "firstExactRate"
        | "finalExactRate"
        | "qualityScore"
        | "coverage"
        | "score"
        | "taskCount"
        | "benchmarkTaskCount"
      >
    >)[],
) {
  rows = rows.filter((row) => row.fullBenchmark !== false);
  if (!rows.length) {
    return {
      firstExactRate: null,
      finalExactRate: null,
      qualityScore: null,
      coverage: null,
      score: null,
      taskCount: 0,
      benchmarkTaskCount: 0,
      observations: 0,
    };
  }
  const observations = rows.reduce((sum, row) => sum + row.observations, 0);
  const weighted = (
    field: "firstExactRate" | "finalExactRate" | "qualityScore" | "coverage" | "score",
  ) =>
    observations
      ? rows.reduce((sum, row) => sum + (row[field] ?? 0) * row.observations, 0) / observations
      : null;
  return {
    firstExactRate: weighted("firstExactRate"),
    finalExactRate: weighted("finalExactRate"),
    qualityScore: weighted("qualityScore"),
    coverage: weighted("coverage"),
    score: weighted("score"),
    taskCount: Math.max(...rows.map((row) => row.taskCount ?? 0)),
    benchmarkTaskCount: Math.max(...rows.map((row) => row.benchmarkTaskCount ?? 0)),
    observations,
  };
}

/** Score exact results against the task coverage of the selected benchmark scope. */
export function scoreExactRates(
  firstExactRate: number,
  finalExactRate: number,
  coverage: number,
): { qualityScore: number; score: number };
export function scoreExactRates(
  firstExactRate: number | null,
  finalExactRate: number | null,
  coverage: number | null,
): { qualityScore: number | null; score: number | null };
export function scoreExactRates(
  firstExactRate: number | null,
  finalExactRate: number | null,
  coverage: number | null,
) {
  const qualityScore =
    firstExactRate == null || finalExactRate == null
      ? null
      : 0.75 * firstExactRate + 0.25 * finalExactRate;
  return {
    qualityScore,
    score: qualityScore == null || coverage == null ? null : qualityScore * coverage,
  };
}
