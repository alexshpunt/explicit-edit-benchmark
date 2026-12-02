import type { ColumnLayout, MatrixMetric } from "../types.mts";

export const MATRIX_METRIC_KEY = "benchmark-explorer:matrix-metric:v1";
const MATRIX_METRIC_IDS: ReadonlySet<unknown> = new Set([
  "score",
  "firstExact",
  "avgCost",
  "avgTokens",
  "qualityPerDollar",
]);

export function isMatrixMetric(value: unknown): value is MatrixMetric {
  return MATRIX_METRIC_IDS.has(value);
}

export function readPreference(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
  } catch {
    return null;
  }
}

export function writePreference(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The Explorer still works when storage is disabled or unavailable.
  }
}

/** Return a complete, safe leaderboard layout from browser-provided preferences. */
export function normalizeColumnLayout(
  columnIds: readonly string[],
  saved: unknown,
  requiredIds: readonly string[] = [],
): ColumnLayout {
  const defaults = [...new Set(columnIds)];
  if (
    !saved ||
    typeof saved !== "object" ||
    !("version" in saved) ||
    !("order" in saved) ||
    !("hidden" in saved) ||
    saved.version !== 1 ||
    !Array.isArray(saved.order) ||
    !Array.isArray(saved.hidden)
  ) {
    return { version: 1, order: defaults, hidden: [] };
  }
  const savedOrder: unknown[] = saved.order;
  const savedHidden: unknown[] = saved.hidden;
  const known = new Set(defaults);
  const required = new Set(requiredIds);
  const order = [
    ...new Set(savedOrder.filter((id): id is string => typeof id === "string" && known.has(id))),
  ];
  for (const id of defaults) {
    if (!order.includes(id)) order.push(id);
  }
  const hidden = [
    ...new Set(
      savedHidden.filter(
        (id): id is string => typeof id === "string" && known.has(id) && !required.has(id),
      ),
    ),
  ];
  return { version: 1, order, hidden };
}

/** Move one column before or after another without losing any column ids. */
export function moveColumn(
  order: readonly string[],
  sourceId: string,
  targetId: string,
  after = false,
) {
  if (sourceId === targetId || !order.includes(sourceId) || !order.includes(targetId)) {
    return [...order];
  }
  const moved = order.filter((id) => id !== sourceId);
  const targetIndex = moved.indexOf(targetId);
  moved.splice(targetIndex + Number(after), 0, sourceId);
  return moved;
}
