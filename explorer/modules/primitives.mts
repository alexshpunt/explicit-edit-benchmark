export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Median of reported values; each provider route can contribute one value. */
export function median(values: readonly unknown[]) {
  const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  return upper === undefined || lower === undefined ? null : (upper + lower) / 2;
}

/**
 * Summarize one numeric sample with quartiles, so a reader can judge spread
 * instead of trusting a single average. Non-finite values are ignored.
 */
export function describeDistribution(values: readonly unknown[]) {
  const sorted = values.filter(isFiniteNumber).toSorted((left, right) => left - right);
  const min = sorted[0];
  const max = sorted.at(-1);
  if (min === undefined || max === undefined) return null;
  const quantile = (fraction: number) => {
    if (sorted.length === 1) return min;
    const position = (sorted.length - 1) * fraction;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    const lowerValue = sorted[lower] ?? min;
    return lowerValue + ((sorted[upper] ?? max) - lowerValue) * (position - lower);
  };
  return {
    count: sorted.length,
    min,
    p25: quantile(0.25),
    median: quantile(0.5),
    p75: quantile(0.75),
    max,
    mean: sorted.reduce((total, value) => total + value, 0) / sorted.length,
  };
}

export function mean(values: readonly (number | null | undefined)[]) {
  return values.length
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0) / values.length
    : null;
}
