import type { MetricName, MetricState } from "../types.mts";

export function metricAverage(row: Record<MetricName, MetricState>, metric: MetricName) {
  return row[metric].observations ? row[metric].total / row[metric].observations : null;
}
export function metricState() {
  return { total: 0, observations: 0 };
}

/** Average one reported metric across rows without treating missing trials as zero. */
export function observedMetricAverage(
  rows: readonly Partial<Record<MetricName, MetricState>>[],
  metricName: MetricName,
) {
  const observed = rows.reduce(
    (summary, row) => ({
      total: summary.total + (row[metricName]?.total ?? 0),
      observations: summary.observations + (row[metricName]?.observations ?? 0),
    }),
    metricState(),
  );
  return observed.observations ? observed.total / observed.observations : null;
}
