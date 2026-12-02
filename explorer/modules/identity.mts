import type { Configuration, DatasetRun, ModelIdentity, Profile } from "../types.mts";

/** Resolve the dynamic latest alias to the highest accepted semantic version. */
export function resolveHarnessVersion(
  configurations: readonly Pick<Configuration, "harnessFamily" | "harnessVersion">[],
  harness: string | null,
  requestedVersion: string | null,
) {
  if (requestedVersion !== "latest") return requestedVersion;
  const versions = configurations.flatMap((row) =>
    row.harnessFamily === harness && row.harnessVersion ? [row.harnessVersion] : [],
  );
  return versions.reduce<string | null>(
    (latest, version) =>
      latest == null || compareHarnessVersions(version, latest) >= 0 ? version : latest,
    null,
  );
}

/** Compare semantic harness versions, with a numeric fallback for non-semver labels. */
export function compareHarnessVersions(left: string, right: string) {
  const parse = (version: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
    return match
      ? ([Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? null] as const)
      : null;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return left.localeCompare(right, undefined, { numeric: true });
  for (const index of [0, 1, 2] as const) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  if (a[3] === b[3]) return 0;
  if (a[3] === null) return 1;
  if (b[3] === null) return -1;
  return a[3].localeCompare(b[3], undefined, { numeric: true });
}

/** Return one stable model identity whether its provider prefix was recorded or omitted. */
export function canonicalModelFamily(value: string | null | undefined) {
  const label = String(value);
  return label.slice(label.lastIndexOf("/") + 1);
}

/** Keep missing reasoning explicit; it is not the same configuration as off. */
export function modelReasoning(row: Pick<ModelIdentity, "thinking">) {
  return row.thinking == null || row.thinking === "" ? "unspecified" : row.thinking;
}

/** Rated model identity: model family and its recorded reasoning mode, without provider. */
export function modelIdentity(row: ModelIdentity) {
  return `${canonicalModelFamily(row.modelFamily)}\t${modelReasoning(row)}`;
}

/** Format model names; include the provider for exact routes, omit it for ratings. */
export function modelLabel(row: ModelIdentity, { includeProvider = false } = {}) {
  const model = canonicalModelFamily(row.modelFamily ?? row.modelId ?? "Model");
  const prefix = includeProvider ? `${row.provider ?? "unknown"} / ` : "";
  return `${prefix}${model} · ${modelReasoning(row)}`;
}

/** Exact comparison route: model family, provider, and recorded reasoning mode. */
export function modelRouteIdentity(row: ModelIdentity) {
  return `${canonicalModelFamily(row.modelFamily)}\t${row.provider ?? "unknown"}\t${modelReasoning(row)}`;
}

/** Model route label shown in the matrix and drill-downs. */
export function modelRouteLabel(row: ModelIdentity) {
  return modelLabel(row, { includeProvider: true });
}

/** Format a serialized exact route, or keep a collapsed family-only group label. */
export function modelRouteLabelFromIdentity(identity: string) {
  const [modelFamily = "", provider, thinking] = identity.split("\t");
  return provider ? modelRouteLabel({ modelFamily, provider, thinking }) : modelFamily;
}

export function exactIdentity(profile: Profile, run: DatasetRun) {
  const benchmark = run.definitions?.benchmark;
  const agentHarness = {
    agentFamily: profile.agentFamily ?? null,
    agentVersion: profile.agentVersion ?? null,
    harnessFamily: profile.harnessFamily ?? profile.harnessId ?? null,
    harnessVersion: profile.harnessVersion ?? null,
  };
  return {
    benchmarkId: benchmark?.id ?? run.contract,
    benchmarkVersion: benchmark?.version ?? null,
    contract: run.contract,
    runnerFamily: run.definitions?.runner?.id ?? null,
    runnerVersion: run.definitions?.runner?.version ?? null,
    modelFamily: profile.modelFamily ?? profile.modelId ?? profile.model,
    modelVersion: profile.modelVersion ?? profile.model ?? null,
    ...agentHarness,
    provider: profile.provider ?? null,
    configurationHash: profile.configurationHash ?? `${profile.runId}/${profile.profileId}`,
    transport: profile.transport ?? null,
    harnessKind: profile.harnessKind ?? null,
    adapterVersion: profile.adapterVersion ?? null,
    configurationLabels: profile.configurationLabels ?? [],
    thinking: profile.thinking ?? null,
  };
}

/** Compact version marker, e.g. "codex-cli 0.153.4" becomes "0.153.4". */
export function compactVersion(version: string | null | undefined) {
  return version?.match(/[\d][\w.-]*$/u)?.[0] ?? version ?? "unknown";
}
