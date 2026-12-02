import type { Configuration, Filters, ModelIdentity } from "../types.mts";
import { canonicalModelFamily, modelReasoning } from "./identity.mts";

/** Return a stable, human-readable family for a benchmark task id. */
export function taskFamily(taskId: string) {
  if (taskId.startsWith("language-")) return "Language edits";
  if (taskId.startsWith("unicode-fix-")) return "Unicode fixes";
  if (taskId.startsWith("literal-")) return "Literal edge cases";
  if (/^(replace|delete|move|copy|insert)-block-/u.test(taskId)) return "Block edits";
  if (/^(copy-within|move-between|insert-payload)-/u.test(taskId)) return "Cross-file edits";
  if (/^(select|delete|insert)-subset-/u.test(taskId)) return "Subset edits";
  if (taskId.startsWith("replace-all-")) return "Replace all";
  if (taskId.startsWith("select-one-")) return "Select one";
  if (taskId.startsWith("multi-file-")) return "Multi-file edits";
  if (taskId.startsWith("distinct-edits-")) return "Distinct edits";
  if (taskId.startsWith("unique-")) return "Unique match";
  return "Other";
}

function matchesModelFilter(value: string | null | undefined, selected: string[] | undefined) {
  if (!selected || selected.length === 0) return true;
  const canonical = canonicalModelFamily(value);
  return selected.some((candidate) => canonicalModelFamily(candidate) === canonical);
}
export function matchesFilter(value: string | null | undefined, selected: string[] | undefined) {
  if (!selected || selected.length === 0) return true;
  return value != null && selected.includes(value);
}

export function trialMatchesFilters(
  identity: ModelIdentity &
    Pick<
      Configuration,
      | "benchmarkId"
      | "benchmarkVersion"
      | "runnerFamily"
      | "agentFamily"
      | "agentVersion"
      | "harnessFamily"
      | "harnessVersion"
    >,
  family: string | undefined,
  filters: Filters,
) {
  return (
    matchesFilter(identity.benchmarkId, filters.benchmark) &&
    matchesFilter(
      `${identity.benchmarkId}\t${identity.benchmarkVersion}`,
      filters.benchmarkVersion,
    ) &&
    matchesFilter(identity.runnerFamily, filters.runner) &&
    matchesFilter(identity.provider, filters.provider) &&
    matchesModelFilter(identity.modelFamily, filters.model) &&
    matchesFilter(identity.agentFamily, filters.agent) &&
    matchesFilter(`${identity.agentFamily}\t${identity.agentVersion}`, filters.agentVersion) &&
    matchesFilter(identity.harnessFamily, filters.harness) &&
    matchesFilter(
      `${identity.harnessFamily}\t${identity.harnessVersion}`,
      filters.harnessVersion,
    ) &&
    matchesFilter(modelReasoning(identity), filters.reasoning) &&
    matchesFilter(family, filters.taskFamily)
  );
}
