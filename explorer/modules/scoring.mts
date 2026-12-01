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
  median,
  modelRouteIdentity,
  isFiniteNumber,
  resolveHarnessVersion,
} from "../core.mts";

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
