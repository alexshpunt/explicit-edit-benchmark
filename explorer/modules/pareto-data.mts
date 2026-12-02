import type { Configuration, MatrixCell } from "../types.mts";

type Axis = "cost" | "tokens";
type EvidenceRow = Parameters<typeof combinationScore>[0][number] &
  Pick<Configuration, "observations" | "harnessVersion"> &
  Record<Axis, { total: number | null; observations: number }>;
type InputCell<T extends EvidenceRow> = Pick<
  MatrixCell,
  "model" | "harness" | "compact" | "grouped" | "overall"
> & { sourceRows?: T[] | null };

import { combinationScore } from "./scoring.mts";
import { isFiniteNumber, median } from "./primitives.mts";
import { modelReasoning, resolveHarnessVersion } from "./identity.mts";

const modelOf = (cell: { model: string }) => cell.model.split("\t")[0] ?? "";
const measured = (row: EvidenceRow, metric: Axis) =>
  row[metric].observations === row.observations &&
  isFiniteNumber(row[metric].total) &&
  row[metric].total > 0;
const varyingSpan = (scores: (number | null)[]) => {
  const values = scores.map((value) => value ?? 0);
  return values.length > 1 && Math.min(...values) < Math.max(...values)
    ? { low: Math.min(...values), high: Math.max(...values) }
    : null;
};

/** Plot only full model-route × harness × reasoning combinations with a measured X value. */
export function paretoPoints<T extends EvidenceRow, C extends InputCell<T>>(
  cells: C[],
  axis: Axis = "cost",
) {
  const metric = axis === "tokens" ? "tokens" : "cost";
  let missingAxis = 0;
  const points = cells
    .filter((cell) => cell.compact && !cell.grouped && !cell.overall)
    .flatMap((original) => {
      const full = (original.sourceRows ?? []).filter(
        (row) => row.fullBenchmark && isFiniteNumber(row.score),
      );
      if (!full.length) return [];
      const version =
        resolveHarnessVersion(
          full.map((row) => ({
            harnessFamily: original.harness,
            harnessVersion: row.harnessVersion,
          })),
          original.harness,
          "latest",
        ) ?? "";
      const variants = new Map<string, NonNullable<C["sourceRows"]>>();
      for (const row of full.filter((entry) => (entry.harnessVersion ?? "") === version)) {
        const reasoning = modelReasoning(row);
        variants.set(reasoning, [...(variants.get(reasoning) ?? []), row]);
      }
      return [...variants].flatMap(([reasoning, selected]) => {
        const byRun = new Map<string, NonNullable<C["sourceRows"]>>();
        for (const row of selected) {
          // Rows without a run ID cannot prove they represent independent runs.
          const id = row.runId ?? "unknown";
          byRun.set(id, [...(byRun.get(id) ?? []), row]);
        }
        const runGroups = [...byRun.values()];
        const scores = runGroups.map(combinationScore);
        const value = selected.every((row) => measured(row, metric))
          ? median(runGroups.map((group) => median(group.map((row) => row[metric].total))))
          : null;
        if (value == null) {
          missingAxis++;
          return [];
        }
        const score = combinationScore(selected);
        if (score === null) return [];
        const key = `pareto:route:${JSON.stringify([original.model, original.harness, version, reasoning])}`;
        const cell = {
          ...original,
          key,
          score,
          version,
          reasoning,
          label: `${original.harness}@${version} · ${reasoning}`,
          sourceRows: selected,
          compact: false,
          runId: null,
          observations: selected.reduce((count, row) => count + row.observations, 0),
        };
        const runRange = varyingSpan(scores);
        return [
          {
            kind: "route" as const,
            key,
            cell,
            version,
            reasoning,
            model: modelOf(cell),
            provider: cell.model.split("\t")[1],
            harness: cell.harness,
            score,
            xValue: value,
            runRange,
            low: runRange?.low ?? score,
            high: runRange?.high ?? score,
            runs: byRun.size,
            observations: cell.observations,
          },
        ];
      });
    });
  return { points, missingAxis };
}

/** Connect measured reasoning modes only within the same model route and harness version. */
export function paretoReasoningLinks<
  T extends {
    kind: string;
    reasoning: string;
    model: string;
    provider?: string;
    harness: string;
    version?: string;
  },
>(points: readonly T[]) {
  const order = ["off", "low", "medium", "high", "xhigh"];
  const groups = new Map<string, T[]>();
  for (const point of points) {
    if (point.kind !== "route" || point.reasoning === "unspecified") continue;
    const key = JSON.stringify([point.model, point.provider, point.harness, point.version]);
    groups.set(key, [...(groups.get(key) ?? []), point]);
  }
  return [...groups.values()]
    .filter((group) => group.length > 1)
    .map((group) =>
      group.toSorted(
        (left, right) =>
          (order.indexOf(left.reasoning) < 0 ? order.length : order.indexOf(left.reasoning)) -
            (order.indexOf(right.reasoning) < 0 ? order.length : order.indexOf(right.reasoning)) ||
          left.reasoning.localeCompare(right.reasoning),
      ),
    );
}

/** Non-dominated measured combinations: cheaper and at least as good wins. */
export function paretoFrontier<
  T extends { kind: string; xValue: number; score: number; key: string },
>(points: readonly T[]) {
  const ordered = points
    .filter((p) => p.kind === "route")
    .sort((a, b) => a.xValue - b.xValue || b.score - a.score || a.key.localeCompare(b.key));
  let best = -Infinity;
  return ordered.filter((point) => {
    if (point.score <= best) return false;
    best = point.score;
    return true;
  });
}
