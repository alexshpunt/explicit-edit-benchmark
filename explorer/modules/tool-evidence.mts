import type {
  DatasetIndex,
  Filters,
  Profile,
  Round,
  ToolCall,
  ToolCount,
  Trial,
} from "../types.mts";
import { exactIdentity, modelRouteIdentity } from "./identity.mts";
import { taskFamily, trialMatchesFilters } from "./observation-filters.mts";

interface TrialToolCount {
  key: string;
  runId: string;
  trialId: string;
  taskId: string;
  calls: number;
}
interface ToolUsageGroup {
  key: string;
  runId: string;
  model: string;
  harness: string | null;
  harnessVersion: string | null;
  trials: number;
  calls: number;
  toolCounts: Map<string, number>;
}

/** Collapse normalized tool events for transfer without changing their counts. */
export function compactToolCalls(toolCalls: readonly ToolCall[]) {
  const counts = new Map<string, ToolCount>();
  for (const call of toolCalls) {
    if (!call.runId || !call.roundId || !call.tool) continue;
    const key = JSON.stringify([call.runId, call.roundId, call.tool]);
    const current = counts.get(key) ?? {
      runId: call.runId,
      roundId: call.roundId,
      tool: call.tool,
      calls: 0,
    };
    current.calls += 1;
    counts.set(key, current);
  }
  return [...counts.values()];
}

/** Expand compact tool counters into the normalized events used by interactive calculations. */
export function expandToolCounts(toolCounts: readonly ToolCount[]) {
  return toolCounts.flatMap((entry) => {
    if (
      typeof entry.runId !== "string" ||
      typeof entry.roundId !== "string" ||
      typeof entry.tool !== "string" ||
      !Number.isSafeInteger(entry.calls) ||
      entry.calls < 0
    ) {
      throw Error("Invalid compact tool count");
    }
    return Array.from({ length: entry.calls }, () => ({
      runId: entry.runId,
      roundId: entry.roundId,
      tool: entry.tool,
    }));
  });
}

/**
 * Aggregate observed tool names by visible model and harness configuration.
 * Calls are joined through round and trial ids; active filters also define the
 * trial denominator used for calls-per-trial values.
 */
export function aggregateToolUsage(
  index: DatasetIndex,
  profiles: readonly Profile[],
  trials: readonly Trial[],
  rounds: readonly Round[],
  toolCalls: readonly ToolCall[],
  filters: Filters = {},
) {
  const runs = new Map(index.runs.map((run) => [run.runId, run]));
  const profileMap = new Map(
    profiles.map((profile) => [`${profile.runId}::${profile.profileId}`, profile]),
  );
  const selectedTrials = new Map<string, string>();
  const groups = new Map<string, ToolUsageGroup>();

  for (const trial of trials) {
    const run = runs.get(trial.runId);
    const profile = profileMap.get(`${trial.runId}::${trial.profileId}`);
    if (!run || !profile) continue;
    const identity = exactIdentity(profile, run);
    if (!trialMatchesFilters(identity, taskFamily(trial.taskId), filters)) continue;
    const model = modelRouteIdentity(identity);
    const key = JSON.stringify([model, identity.harnessFamily, identity.harnessVersion]);
    const runKey = JSON.stringify([
      trial.runId,
      model,
      identity.harnessFamily,
      identity.harnessVersion,
    ]);
    const group = groups.get(runKey) ?? {
      key,
      runId: trial.runId,
      model,
      harness: identity.harnessFamily,
      harnessVersion: identity.harnessVersion,
      trials: 0,
      calls: 0,
      toolCounts: new Map<string, number>(),
    };
    group.trials += 1;
    groups.set(runKey, group);
    selectedTrials.set(`${trial.runId}::${trial.trialId}`, runKey);
  }

  const groupByRound = new Map<string, string>();
  for (const round of rounds) {
    const key = selectedTrials.get(`${round.runId}::${round.trialId}`);
    if (key) groupByRound.set(`${round.runId}::${round.roundId}`, key);
  }
  for (const call of toolCalls) {
    const key = groupByRound.get(`${call.runId}::${call.roundId}`);
    const group = key === undefined ? undefined : groups.get(key);
    if (!group || !call.tool) continue;
    group.calls += 1;
    group.toolCounts.set(call.tool, (group.toolCounts.get(call.tool) ?? 0) + 1);
  }

  return [...groups.values()]
    .map((group) => ({
      key: group.key,
      model: group.model,
      runId: group.runId,
      harness: group.harness,
      harnessVersion: group.harnessVersion,
      trials: group.trials,
      calls: group.calls,
      callsPerTrial: group.calls / group.trials,
      tools: [...group.toolCounts]
        .map(([tool, calls]) => ({
          tool,
          calls,
          share: group.calls ? calls / group.calls : 0,
          callsPerTrial: calls / group.trials,
        }))
        .sort((left, right) => right.calls - left.calls || left.tool.localeCompare(right.tool)),
    }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

/**
 * Count one tool per benchmark trial, including trials that never called it.
 * Trials are the honest denominator for "how often is this tool used".
 */
export function toolTrialCounts(
  index: DatasetIndex,
  profiles: readonly Profile[],
  trials: readonly Trial[],
  rounds: readonly Round[],
  toolCalls: readonly ToolCall[],
  tool: string,
  filters: Filters = {},
) {
  const runs = new Map(index.runs.map((run) => [run.runId, run]));
  const profileMap = new Map(
    profiles.map((profile) => [`${profile.runId}::${profile.profileId}`, profile]),
  );
  const selected = new Map<string, TrialToolCount>();
  const result = [];

  for (const trial of trials) {
    const run = runs.get(trial.runId);
    const profile = profileMap.get(`${trial.runId}::${trial.profileId}`);
    if (!run || !profile) continue;
    const identity = exactIdentity(profile, run);
    if (!trialMatchesFilters(identity, taskFamily(trial.taskId), filters)) continue;
    const key = JSON.stringify([
      modelRouteIdentity(identity),
      identity.harnessFamily,
      identity.harnessVersion,
    ]);
    const entry = {
      key,
      runId: trial.runId,
      trialId: trial.trialId,
      taskId: trial.taskId,
      calls: 0,
    };
    selected.set(`${trial.runId}::${trial.trialId}`, entry);
    result.push(entry);
  }

  const entryByRound = new Map<string, TrialToolCount>();
  for (const round of rounds) {
    const entry = selected.get(`${round.runId}::${round.trialId}`);
    if (entry) entryByRound.set(`${round.runId}::${round.roundId}`, entry);
  }
  for (const call of toolCalls) {
    if (call.tool !== tool) continue;
    const entry = entryByRound.get(`${call.runId}::${call.roundId}`);
    if (entry) entry.calls += 1;
  }
  return result;
}
