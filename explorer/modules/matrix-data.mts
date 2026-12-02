import type { ModelIdentity, RunConfiguration } from "../types.mts";
import { compareHarnessVersions, modelRouteIdentity } from "./identity.mts";
import { median } from "./primitives.mts";

/** One median per provider route, then the median of those route values. */
export function providerMedian<K extends string>(
  cells: readonly ({ model: string } & Partial<Record<K, unknown>>)[],
  field: K,
) {
  const routes = new Map<string, unknown[]>();
  for (const cell of cells)
    routes.set(cell.model, [...(routes.get(cell.model) ?? []), cell[field]]);
  return median([...routes.values()].map(median));
}
/** Count full model-route results per accepted run and harness, including batched runs. */
export function matrixHarnessRunCounts(
  rows: readonly (ModelIdentity & {
    runId: string;
    harnessFamily: string | null;
    fullBenchmark?: boolean;
    score: number | null;
  })[],
) {
  const runs = new Map<string | null, Set<string>>();
  for (const row of rows) {
    if (row.fullBenchmark !== true || !Number.isFinite(row.score)) continue;
    const ids = runs.get(row.harnessFamily) ?? new Set();
    ids.add(JSON.stringify([row.runId, modelRouteIdentity(row)]));
    runs.set(row.harnessFamily, ids);
  }
  return new Map([...runs].map(([harness, ids]) => [harness, ids.size]));
}

/** Keep established harnesses separate and collapse rare ones into expandable groups. */
export function matrixHarnessGroup(harness: string, counts: ReadonlyMap<string | null, number>) {
  if (["pi-extensions", "Others"].includes(harness)) return harness;
  if ((counts.get(harness) ?? 0) > 3) return harness;
  if (
    /pi-(?:extensions|hashline-edit)/i.test(harness) ||
    (harness.startsWith("pi-") && !["pi-default", "pi-agent-ide"].includes(harness))
  )
    return "pi-extensions";
  return "Others";
}

/**
 * Pick each exact route’s newest complete harness version, then its last accepted run.
 * Partial-only routes retain their newest evidence. Run order comes from the pinned
 * Dataset index; exact configurations from the selected run remain available.
 */
export function latestHarnessConfigurations<
  T extends ModelIdentity &
    Pick<RunConfiguration, "harnessFamily" | "harnessVersion" | "runId" | "fullBenchmark"> & {
      score?: number | null;
    },
>(rows: readonly T[], acceptedRunIds: readonly string[]) {
  const runOrder = new Map(acceptedRunIds.map((runId, index) => [runId, index]));
  const latest = new Map<string, { version: string | null | undefined; runId: string }>();
  const pairKey = (row: T) => JSON.stringify([modelRouteIdentity(row), row.harnessFamily]);
  const completePairs = new Set(
    rows.filter((row) => row.fullBenchmark && Number.isFinite(row.score)).map(pairKey),
  );
  for (const row of rows) {
    const key = pairKey(row);
    if (completePairs.has(key) && (!row.fullBenchmark || !Number.isFinite(row.score))) continue;
    const current = latest.get(key);
    const versionOrder = current
      ? compareHarnessVersions(row.harnessVersion ?? "", current.version ?? "")
      : 1;
    const rowRun = runOrder.get(row.runId) ?? -1;
    const currentRun = current ? (runOrder.get(current.runId) ?? -1) : -1;
    if (!current || versionOrder > 0 || (versionOrder === 0 && rowRun > currentRun)) {
      latest.set(key, { version: row.harnessVersion, runId: row.runId });
    }
  }
  return rows.filter((row) => {
    const key = pairKey(row);
    if (completePairs.has(key) && (!row.fullBenchmark || !Number.isFinite(row.score))) return false;
    const selected = latest.get(key);
    return selected?.runId === row.runId && selected.version === row.harnessVersion;
  });
}

/** Map a visible metric value to the shared worst-to-best colour scale. */
export function relativeQualityPosition(
  value: number,
  low: number,
  high: number,
  higherIsBetter: boolean,
) {
  const relative = high === low ? 0.5 : (value - low) / (high - low);
  return higherIsBetter ? relative : 1 - relative;
}
