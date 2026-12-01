#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createAggregateState, materializeAggregateState } from "./aggregate-state.mjs";
import { componentSources } from "./component-sources.mjs";
import { validateNormalizedRun } from "./validate-normalized-run.mjs";
import { canonicalModelRow, loadModelRegistry } from "./model-registry.mjs";
import { applyExclusions, exclusionPolicyRevision, loadExclusionRegistry } from "./exclusions.mjs";
import {
  aggregateFamilyScore,
  aggregateLeaderboard,
  aggregateToolUsage,
  taskFamily,
} from "./result-aggregation.mjs";
import { RESTORING_MULTI_AGENT_PROTOCOL } from "../src/suites/explicit-edit-multi-agent/restoring-results.mjs";
const TABLES = ["profiles", "configurations", "trials", "rounds", "tool-calls"];
const DEFAULT_EXCLUSIONS = fileURLToPath(
  new URL("../policies/exclusions/v1.json", import.meta.url),
);
const DEFAULT_HISTORICAL_CONTRIBUTORS = fileURLToPath(
  new URL("../policies/historical-contributors.json", import.meta.url),
);

function withRunId(content, runId) {
  return (
    content
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.stringify({ runId, ...JSON.parse(line) }))
      .join("\n") + "\n"
  );
}

/** Canonicalize public model identities and reconnect configuration hashes, preserving source rows. */
export function canonicalizeModelProviderRows(profiles, configurations, registry) {
  const hashMap = new Map();
  const canonicalConfigurations = configurations.map((configuration) => {
    const projected = canonicalModelRow(registry, configuration);
    if (
      projected.provider === configuration.provider &&
      projected.modelFamily === configuration.modelFamily &&
      projected.modelVersion === configuration.modelVersion
    )
      return configuration;
    const previousHash = configuration.configurationHash;
    const { configurationHash: _configurationHash, ...recipe } = projected;
    const configurationHash = createHash("sha256").update(JSON.stringify(recipe)).digest("hex");
    hashMap.set(previousHash, configurationHash);
    return { ...recipe, configurationHash };
  });
  const canonicalProfiles = profiles.map((profile) => ({
    ...canonicalModelRow(registry, profile),
    configurationHash: hashMap.get(profile.configurationHash) ?? profile.configurationHash,
  }));
  return { profiles: canonicalProfiles, configurations: canonicalConfigurations };
}

/**
 * One row per model route (model family plus provider), built from the same aggregates the
 * Explorer shows. Provider-agnostic model-family summaries remain in views.json.
 */
/** Percent for the card, or a dash when a value was never observed. */
function formatScore(value) {
  return value == null ? "-" : `${(value * 100).toFixed(1)}%`;
}

export function modelLeaderboard(groups = {}, leaderboardRows = []) {
  const harnesses = new Map();
  for (const row of leaderboardRows.filter((row) => row.rankingEligible !== false)) {
    const route = `${row.modelFamily}\t${row.provider ?? "unknown"}`;
    const families = harnesses.get(route) ?? new Set();
    families.add(row.harnessFamily);
    harnesses.set(route, families);
  }
  return Object.entries(groups)
    .map(([modelRoute, group]) => {
      const [modelFamily, provider = "unknown"] = modelRoute.split("\t");
      return {
        modelRoute,
        modelFamily,
        provider,
        score: group.score ?? null,
        ...(group.firstScore !== undefined
          ? { firstScore: group.firstScore, finalScore: group.finalScore }
          : {}),
        qualityScore: group.qualityScore ?? null,
        coverage: group.coverage ?? null,
        firstExactRate: group.firstExactRate ?? null,
        finalExactRate: group.finalExactRate ?? null,
        taskCount: group.taskCount ?? null,
        benchmarkTaskCount: group.benchmarkTaskCount ?? null,
        observations: group.observations ?? null,
        harnessFamilies: [...(harnesses.get(modelRoute) ?? [])].sort(),
      };
    })
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

/** Add submitters that are confirmed by historical Hugging Face Dataset pull requests. */
export function applyHistoricalContributorAttribution(runs, registry = {}) {
  return runs.map((run) => {
    if (run.submittedBy) return run;
    const historical = registry[run.runId];
    if (!historical) return run;
    const { submissionUrl, ...submittedBy } = historical;
    return { ...run, submittedBy, submissionUrl };
  });
}

async function loadHistoricalContributorAttribution(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

/** Build stable contributor and harness tables from accepted run evidence. */
export function datasetCommunityProjection(runs = [], profiles = []) {
  const runProfiles = new Map();
  for (const profile of profiles) {
    const items = runProfiles.get(profile.runId) ?? [];
    items.push(profile);
    runProfiles.set(profile.runId, items);
  }
  const contributors = new Map();
  const harnesses = new Map();
  for (const run of runs) {
    for (const profile of runProfiles.get(run.runId) ?? []) {
      const harness = harnesses.get(profile.harnessFamily) ?? {
        harnessFamily: profile.harnessFamily,
        runs: new Set(),
        configurations: new Set(),
      };
      harness.runs.add(run.runId);
      harness.configurations.add(profile.configurationHash);
      harnesses.set(profile.harnessFamily, harness);
    }
    const identity = run.submittedBy;
    if (!identity?.accountId || !identity.profileUrl) continue;
    const key = `${identity.platform}	${identity.accountId}`;
    const contributor = contributors.get(key) ?? {
      ...identity,
      runs: new Set(),
      configurations: new Set(),
    };
    contributor.runs.add(run.runId);
    for (const profile of runProfiles.get(run.runId) ?? [])
      contributor.configurations.add(profile.configurationHash);
    contributors.set(key, contributor);
  }
  return {
    contributors: [...contributors.values()]
      .map(({ runs, configurations, ...identity }) => ({
        ...identity,
        acceptedRuns: runs.size,
        configurations: configurations.size,
      }))
      .sort((a, b) => a.accountId.localeCompare(b.accountId)),
    harnesses: [...harnesses.values()]
      .map(({ runs, configurations, ...identity }) => ({
        ...identity,
        acceptedRuns: runs.size,
        configurations: configurations.size,
      }))
      .sort((a, b) => a.harnessFamily.localeCompare(b.harnessFamily)),
  };
}

/** Count published data separately for each benchmark identity, including team task membership. */
export function datasetBenchmarkCounts(runs, profiles, trials, rounds) {
  const groups = new Map();
  for (const run of runs) {
    const id = run.definitions?.benchmark?.id ?? run.contract;
    const group = groups.get(id) ?? [];
    group.push(run);
    groups.set(id, group);
  }
  return Object.fromEntries(
    [...groups].map(([id, items]) => {
      const runIds = new Set(items.map((run) => run.runId));
      const members = (rows) => rows.filter((row) => runIds.has(row.runId));
      const memberProfiles = members(profiles);
      const memberTrials = members(trials);
      const community = datasetCommunityProjection(items, memberProfiles);
      const rows = aggregateLeaderboard(
        { runs: items },
        memberProfiles,
        memberTrials,
        members(rounds),
      );
      return [
        id,
        {
          suites: new Set(items.map((run) => run.definitions?.benchmark?.version ?? run.contract))
            .size,
          runs: items.length,
          contributors: community.contributors.length,
          observations: memberTrials.reduce((sum, trial) => sum + (trial.taskIds?.length ?? 1), 0),
          models: new Set(rows.map((row) => `${row.modelFamily}\t${row.provider ?? "unknown"}`))
            .size,
          configurations: rows.length,
          harnesses: community.harnesses.length,
        },
      ];
    }),
  );
}
function communityCardSections(community) {
  const lines = [];
  if (community.contributors.length) {
    lines.push(
      "## Data contributors",
      "",
      "Thank you to everyone who has shared benchmark observations. Your work makes this public comparison possible.",
      "",
      "| Contributor | Accepted runs | Configurations |",
      "| --- | ---: | ---: |",
      ...community.contributors.map(
        (row) =>
          `| [@${row.accountId}](${row.profileUrl}) | ${row.acceptedRuns} | ${row.configurations} |`,
      ),
      "",
    );
  }
  if (community.harnesses.length) {
    lines.push(
      "## Accepted harnesses",
      "",
      "| Harness | Accepted runs | Configurations |",
      "| --- | ---: | ---: |",
      ...community.harnesses.map(
        (row) =>
          `| [\`${row.harnessFamily}\`](https://huggingface.co/spaces/alexshpunt/benchmark-explorer?card=harness%3A${encodeURIComponent(row.harnessFamily)}%40latest) | ${row.acceptedRuns} | ${row.configurations} |`,
      ),
      "",
    );
  }
  return lines;
}

// Keep viewer types stable when an early shard has only nulls or empty lists.
const CONFIGURATION_FEATURES = [
  ...[
    "runId",
    "configurationId",
    "configurationHash",
    "agentFamily",
    "agentVersion",
    "modelFamily",
    "modelVersion",
    "provider",
    "harnessFamily",
    "harnessVersion",
    "adapterVersion",
    "model",
    "thinking",
    "transport",
    "harnessKind",
  ].map((name) => ({ name, dtype: "string" })),
  ...["tools", "extensions", "rules", "runtimeFlags", "environment", "configurationLabels"].map(
    (name) => ({ name, list: "string" }),
  ),
];

function datasetCard({
  includeSubmissions = false,
  models = [],
  community = { contributors: [], harnesses: [] },
} = {}) {
  const tables = [
    ["profiles", "data/profiles/*.jsonl.gz"],
    ["configurations", "data/configurations/*.jsonl.gz"],
    ["trials", "data/trials/*.jsonl.gz"],
    ["rounds", "data/rounds/*.jsonl.gz"],
    ["tool-calls", "data/tool-calls/*.jsonl.gz"],
    ...(models.length ? [["models", "data/models.jsonl.gz"]] : []),
    ...(includeSubmissions ? [["submissions", "data/submissions.jsonl.gz"]] : []),
  ];
  const configs = tables
    .map(([name, file]) =>
      [
        `  - config_name: ${name}`,
        "    data_files:",
        "      - split: train",
        `        path: ${file}`,
      ].join("\n"),
    )
    .join("\n");
  return [
    "---",

    "pretty_name: Explicit Edit Benchmark",
    "language:",
    "- en",
    "license: cc-by-4.0",
    "size_categories:",
    "- 10K<n<100K",
    "task_categories:",
    "- text-generation",
    "tags:",
    "- benchmark",
    "- evaluation",
    "- coding-agents",
    "- software-engineering",
    "- text",
    "dataset_info:",
    "  - config_name: configurations",
    `    features: ${JSON.stringify(CONFIGURATION_FEATURES)}`,
    "configs:",
    configs,
    "---",
    "",
    "# Explicit Edit Benchmark",
    "",
    "226 deterministic exact-edit tasks, run by different agents, harnesses, models and configurations. Every observation records what the harness did and whether the resulting files matched byte for byte.",
    "",
    "**Source code and benchmark runner:** [GitHub — Explicit Edit Benchmark](https://github.com/alexshpunt/explicit-edit-benchmark)",
    "",
    "**[Open the interactive Explorer](https://huggingface.co/spaces/alexshpunt/benchmark-explorer)** to compare agents, harnesses, models, versions, reasoning modes, correctness, recovery, time, cost and tokens.",
    "The [Explorer source](https://github.com/alexshpunt/explicit-edit-benchmark/tree/main/explorer) lives in the benchmark repository.",
    "",
    ...(models.length
      ? [
          "## Leaderboard by model route",
          "",
          "Score v2 = coverage × quality, where quality is 75% first exact and 25% final exact.",
          "Repeated runs are averaged inside each configuration and task; configurations then have",
          "equal weight inside each task, and tasks have equal weight. The same numbers are in",
          "`views.json`, and the",
          "[Explorer](https://huggingface.co/spaces/alexshpunt/benchmark-explorer) breaks them down by",
          "harness, version and reasoning mode.",
          "",
          "| Model | Provider | Score | Coverage | Tasks | Observations | Harnesses |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          ...models.map(
            (row) =>
              `| \`${row.modelFamily}\` | \`${row.provider}\` | ${formatScore(row.score)} | ${formatScore(row.coverage)} | ${row.taskCount ?? "-"} | ${row.observations ?? "-"} | ${row.harnessFamilies.length} |`,
          ),
          "",
          "The harness list behind each row is in `data/models.jsonl.gz`, and `views.json` holds the same",
          "aggregates for the other groupings: by harness, by agent and by reasoning mode.",
          "",
        ]
      : []),
    ...communityCardSections(community),
    "## Tables",
    "",
    "| Config | One row per |",
    "| --- | --- |",
    "| `profiles` | configuration that was run, with its agent, harness, model and exact versions |",
    "| `configurations` | recipe behind a configuration, safe to publish |",
    "| `trials` | task and attempt, with the first and final exact result |",
    "| `rounds` | attempt, with timing, tokens, cost and timeout state |",
    "| `tool-calls` | tool the agent used, with its category and outcome |",
    "| `submissions` | accepted run, with its owner, purpose and definitions |",
    "",
    "The Dataset Viewer shows every config. `dataset-index.json` holds the source hashes, contracts, task sets, completeness and counts, and `views.json`, `leaderboard.json` and `summary.json` hold the aggregated rankings.",
    "",
    "## Source and contribution",
    "",
    "Source code, run instructions and the contribution guide live at [alexshpunt/explicit-edit-benchmark](https://github.com/alexshpunt/explicit-edit-benchmark). Accepted bundles are kept under `source/`, the shards and summaries are views rebuilt from them, and each accepted harness family has a README badge under `badges/`.",
    "",
    "Observations hold no prompts, arguments, commands, output, sessions, workspaces or credentials.",
    "",
  ].join("\n");
}
/** Map a 0..1 group score to a shields.io color name. */
function badgeColor(score) {
  if (score == null) return "lightgrey";
  if (score >= 0.9) return "brightgreen";
  if (score >= 0.75) return "green";
  if (score >= 0.5) return "yellow";
  if (score >= 0.25) return "orange";
  return "red";
}

function familyConfigurationKey(row) {
  return JSON.stringify([
    ...(row.restoringComparisonKey ? [row.restoringComparisonKey] : []),
    row.benchmarkId,
    row.benchmarkVersion,
    row.contract,
    row.verifierSha256,
    row.runnerFamily,
    row.modelFamily,
    row.modelVersion,
    row.agentFamily,
    row.agentVersion,
    row.harnessFamily,
    row.harnessVersion,
    row.provider,
    row.transport,
    row.harnessKind,
    row.adapterVersion,
    row.configurationLabels ? [...row.configurationLabels].sort() : [],
    row.thinking,
  ]);
}

/** Build median family scores from configurations that have complete benchmark evidence. */
export function familyGroupScores(rows, eligibleRows = rows, scoreField = "score") {
  const eligible = new Set(
    eligibleRows
      .filter((row) => row.complete === true && row.rankingEligible !== false)
      .map(familyConfigurationKey),
  );
  const dimensions = {
    modelRoute: (row) => `${row.modelFamily}\t${row.provider ?? "unknown"}`,
    modelFamily: (row) => row.modelFamily,
    agentFamily: (row) => row.agentFamily,
    harnessFamily: (row) => row.harnessFamily,
    thinking: (row) => row.thinking,
  };
  return Object.fromEntries(
    Object.entries(dimensions).map(([dimension, select]) => [
      dimension,
      Object.fromEntries(
        [...Map.groupBy(rows, select)].map(([name, members]) => [
          name,
          aggregateFamilyScore(
            members.map((row) => ({
              ...row,
              complete: eligible.has(familyConfigurationKey(row)),
            })),
            scoreField,
          ),
        ]),
      ),
    ]),
  );
}
/** Score the highest accepted harness version that has a complete benchmark run. */
export function latestHarnessGroups(rows) {
  const families = Map.groupBy(rows, (row) => row.harnessFamily);
  return Object.fromEntries(
    [...families].map(([family, members]) => {
      const latest = members
        .map((row) => row.harnessVersion)
        .filter(Boolean)
        .reduce(
          (current, version) =>
            current == null || compareVersions(current, version) < 0 ? version : current,
          null,
        );
      const group = aggregateFamilyScore(
        members
          .filter((row) => row.harnessVersion === latest)
          .map((row) => ({ ...row, complete: row.complete && row.rankingEligible !== false })),
      );
      return [family, { ...group, harnessVersion: latest }];
    }),
  );
}

function compareVersions(left, right) {
  const values = (version) =>
    version.split(/[.-]/u).map((part) => (/^\d+$/u.test(part) ? Number(part) : part));
  const a = values(left);
  const b = values(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index] === b[index]) continue;
    if (a[index] == null) return 1;
    if (b[index] == null) return -1;
    if (typeof a[index] === "number" && typeof b[index] === "number") return a[index] - b[index];
    return String(a[index]).localeCompare(String(b[index]), undefined, { numeric: true });
  }
  return 0;
}

/** Keep complete benchmark runs for badges while leaving partial evidence in public views. */
export function completeRunEvidence(index, profiles, trials, rounds) {
  const canonicalTaskCount = Math.max(
    0,
    ...index.runs
      .filter((run) => run.suite?.protocol !== RESTORING_MULTI_AGENT_PROTOCOL)
      .map((run) => run.definitions?.taskSet?.taskIds?.length ?? 0),
  );
  const profilesByRun = Map.groupBy(profiles, (profile) => profile.runId);
  const taskIdsByProfile = new Map();
  for (const trial of trials) {
    const key = `${trial.runId}::${trial.profileId}`;
    const taskIds = taskIdsByProfile.get(key) ?? new Set();
    taskIds.add(trial.taskId);
    taskIdsByProfile.set(key, taskIds);
  }
  const completeRunIds = new Set(
    index.runs
      .filter((run) => {
        const runProfiles = profilesByRun.get(run.runId) ?? [];
        const expected =
          run.suite?.protocol === RESTORING_MULTI_AGENT_PROTOCOL
            ? run.suite.schedule.length
            : canonicalTaskCount;
        return (
          expected > 0 &&
          runProfiles.length > 0 &&
          runProfiles.every(
            (profile) =>
              taskIdsByProfile.get(`${run.runId}::${profile.profileId}`)?.size === expected,
          )
        );
      })
      .map((run) => run.runId),
  );
  return {
    index: { runs: index.runs.filter((run) => completeRunIds.has(run.runId)) },
    profiles: profiles.filter((profile) => completeRunIds.has(profile.runId)),
    trials: trials.filter((trial) => completeRunIds.has(trial.runId)),
    rounds: rounds.filter((round) => completeRunIds.has(round.runId)),
  };
}

function completeHarnessGroups(index, profiles, trials, rounds) {
  const complete = completeRunEvidence(index, profiles, trials, rounds);
  const rows = aggregateLeaderboard(
    complete.index,
    complete.profiles,
    complete.trials,
    complete.rounds,
  );
  const groups = latestHarnessGroups(rows);
  for (const family of new Set(profiles.map((profile) => profile.harnessFamily))) {
    groups[family] ??= { score: null, harnessVersion: null };
  }
  return groups;
}
/** Build one README badge per accepted harness family, in the shields.io endpoint format. */
async function writeHarnessBadges(outputDirectory, groups) {
  const files = {};
  for (const [harness, group] of Object.entries(groups ?? {})) {
    if (!/^[a-z0-9][a-z0-9._-]*$/u.test(harness)) continue;
    const score = group.score ?? null;
    files[`${harness}.json`] =
      JSON.stringify({
        schemaVersion: 1,
        label: "Explicit Edit Benchmark",
        message: score == null ? "no data" : `${(score * 100).toFixed(1)}%`,
        color: badgeColor(score),
        cacheSeconds: 300,
      }) + "\n";
  }
  if (!Object.keys(files).length) return null;
  await mkdir(path.join(outputDirectory, "badges"), { recursive: true });
  await Promise.all(
    Object.entries(files).map(([name, content]) =>
      writeFile(path.join(outputDirectory, "badges", name), content),
    ),
  );
  return {
    directory: "badges",
    files: Object.fromEntries(
      Object.entries(files).map(([name, content]) => [
        name,
        {
          bytes: Buffer.byteLength(content),
          sha256: createHash("sha256").update(content).digest("hex"),
        },
      ]),
    ),
  };
}

/** Build gzip JSONL shards ready for review and upload to a Hugging Face Dataset. */
export async function buildPublicDataset(outputDirectory, bundleDirectories) {
  if (!bundleDirectories.length) throw Error("At least one normalized bundle is required");
  const output = path.resolve(outputDirectory);
  const runs = [];
  const seen = new Set();
  for (const directory of bundleDirectories) {
    const manifest = await validateNormalizedRun(directory);
    if (seen.has(manifest.runId)) throw Error(`Duplicate runId: ${manifest.runId}`);
    seen.add(manifest.runId);
    const manifestContent = await readFile(path.join(directory, "manifest.json"));
    const modelRegistry = await loadModelRegistry();
    const sources = Object.fromEntries(
      await Promise.all(
        TABLES.map(async (table) => [
          table,
          await readFile(path.join(directory, `${table}.jsonl`), "utf8"),
        ]),
      ),
    );
    const parse = (content) => content.split("\n").filter(Boolean).map(JSON.parse);
    const canonical = canonicalizeModelProviderRows(
      parse(sources.profiles),
      parse(sources.configurations),
      modelRegistry,
    );
    sources.profiles = canonical.profiles.map(JSON.stringify).join("\n") + "\n";
    sources.configurations = canonical.configurations.map(JSON.stringify).join("\n") + "\n";
    const files = {};
    for (const table of TABLES) {
      const compressed = gzipSync(withRunId(sources[table], manifest.runId), {
        level: 6,
        mtime: 0,
      });
      const relative = path.join("data", table, `${manifest.runId}.jsonl.gz`);
      await mkdir(path.join(output, "data", table), { recursive: true });
      await writeFile(path.join(output, relative), compressed, { flag: "wx" });
      files[table] = {
        path: relative,
        bytes: compressed.byteLength,
        sha256: createHash("sha256").update(compressed).digest("hex"),
      };
    }
    runs.push({
      runId: manifest.runId,
      bundleSchemaVersion: manifest.schemaVersion,
      contract: manifest.contract,
      taskSetSha256: manifest.taskSetSha256,
      verifierSha256: manifest.verifierSha256 ?? null,
      policy: manifest.policy,
      ...(manifest.suite ? { suite: manifest.suite } : {}),
      ...(manifest.sourceRuns ? { sourceRuns: manifest.sourceRuns } : {}),
      counts: manifest.counts,
      completeness: manifest.completeness,
      manifestSha256: createHash("sha256").update(manifestContent).digest("hex"),
      files,
    });
  }
  const index = { schemaVersion: 1, runs };
  await mkdir(output, { recursive: true });
  await Promise.all([
    writeFile(path.join(output, "dataset-index.json"), JSON.stringify(index, null, 2) + "\n", {
      flag: "wx",
    }),
    writeFile(path.join(output, "README.md"), datasetCard(), { flag: "wx" }),
  ]);
  return index;
}

function summarizeTrials(trials, runs = []) {
  const restoringRuns = new Set(
    runs
      .filter((run) => run.suite?.protocol === RESTORING_MULTI_AGENT_PROTOCOL)
      .map((run) => run.runId),
  );
  const restoring = runs
    .filter((run) => restoringRuns.has(run.runId))
    .flatMap((run) =>
      run.suite.observations.map(({ profileId, result }) => ({
        runId: run.runId,
        profileId,
        comparisonKey: result.comparisonKey,
        firstScore: result.score.first.score / 100,
        finalScore: result.score.final.score / 100,
        observedRounds: result.progress.observedRounds,
        totalRounds: result.progress.totalRounds,
      })),
    );
  trials = trials.filter((trial) => !restoringRuns.has(trial.runId));
  const byTask = new Map();
  const byProfile = new Map();
  for (const trial of trials)
    for (const taskId of trial.taskIds ?? [trial.taskId]) {
      for (const [map, key] of [
        [byTask, taskId],
        [byProfile, trial.profileId],
      ]) {
        const item = map.get(key) ?? { id: key, observations: 0, exactPasses: 0 };
        item.observations += 1;
        item.exactPasses += Number(trial.finalExactPassed);
        map.set(key, item);
      }
    }
  const tasks = [...byTask.values()].map((item) => ({
    ...item,
    exactRate: item.observations ? item.exactPasses / item.observations : null,
  }));
  const profiles = [...byProfile.values()].map((item) => ({
    ...item,
    exactRate: item.observations ? item.exactPasses / item.observations : null,
  }));
  return {
    observations: trials.reduce((sum, trial) => sum + (trial.taskIds?.length ?? 1), 0),
    ...(restoring.length ? { restoring } : {}),
    tasks,
    profiles,
    macroTaskExactRate: tasks.length
      ? tasks.reduce((sum, item) => sum + item.exactRate, 0) / tasks.length
      : null,
  };
}
function summarizeEfficiency(trials, rounds, runs) {
  function emptyProfile(runId, profileId) {
    return {
      runId,
      profileId,
      rounds: 0,
      durationSeconds: 0,
      durationObservedRounds: 0,
      costUsd: 0,
      costObservedRounds: 0,
      totalTokens: 0,
      tokenObservedRounds: 0,
      toolCalls: 0,
      toolCallObservedRounds: 0,
      eventErrors: 0,
      eventErrorObservedRounds: 0,
      failedToolCalls: 0,
      failedToolCallObservedRounds: 0,
      invalidToolCalls: 0,
      invalidToolCallObservedRounds: 0,
    };
  }
  const profileByTrial = new Map(
    trials.map((trial) => [
      `${trial.runId}::${trial.trialId}`,
      { runId: trial.runId, profileId: trial.profileId },
    ]),
  );
  const profiles = new Map();
  // An observed startup failure still has team wall time, but no native usage.
  for (const run of runs)
    for (const observation of run.suite?.observations ?? [])
      profiles.set(
        `${run.runId}::${observation.profileId}`,
        emptyProfile(run.runId, observation.profileId),
      );
  for (const round of rounds) {
    const identity = profileByTrial.get(`${round.runId}::${round.trialId}`);
    if (!identity) continue;
    const key = `${identity.runId}::${identity.profileId}`;
    const item = profiles.get(key) ?? emptyProfile(identity.runId, identity.profileId);
    item.rounds += 1;
    for (const [field, total, coverage] of [
      ["seconds", "durationSeconds", "durationObservedRounds"],
      ["costUsd", "costUsd", "costObservedRounds"],
      ["totalTokens", "totalTokens", "tokenObservedRounds"],
      ["toolCallCount", "toolCalls", "toolCallObservedRounds"],
      ["eventErrors", "eventErrors", "eventErrorObservedRounds"],
      ["failedToolCalls", "failedToolCalls", "failedToolCallObservedRounds"],
      ["invalidToolCalls", "invalidToolCalls", "invalidToolCallObservedRounds"],
    ]) {
      if (round[field] !== null && round[field] !== undefined) {
        item[total] += round[field];
        item[coverage] += 1;
      }
    }
    profiles.set(key, item);
  }
  return [...profiles.values()].map((item) => {
    const run = runs.find((run) => run.runId === item.runId);
    const observation = run?.suite?.observations.find((row) => row.profileId === item.profileId);
    if (observation) {
      item.durationSeconds =
        (run.suite.protocol === RESTORING_MULTI_AGENT_PROTOCOL
          ? observation.result.execution.elapsedMs
          : observation.elapsedMs) / 1000;
      item.durationBasis = "team-wall-clock";
    }
    for (const [total, coverage] of [
      ["durationSeconds", "durationObservedRounds"],
      ["costUsd", "costObservedRounds"],
      ["totalTokens", "tokenObservedRounds"],
      ["toolCalls", "toolCallObservedRounds"],
      ["eventErrors", "eventErrorObservedRounds"],
      ["failedToolCalls", "failedToolCallObservedRounds"],
      ["invalidToolCalls", "invalidToolCallObservedRounds"],
    ])
      if (!item[coverage] && !(observation && total === "durationSeconds")) item[total] = null;
    return item;
  });
}

/** Read durable official provenance for one accepted run without inventing it for historical data. */
export async function officialRunMetadata(storeDirectory, runId) {
  const officialRoot = path.join(storeDirectory, "official");
  let executionIds;
  try {
    executionIds = await readdir(officialRoot);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  for (const executionId of executionIds.sort()) {
    const directory = path.join(officialRoot, executionId);
    const [acceptance, transport] = await Promise.all([
      readFile(path.join(directory, "acceptance.json"), "utf8").then(JSON.parse),
      readFile(path.join(directory, "transport.json"), "utf8").then(JSON.parse),
    ]);
    const normalizedRunId =
      acceptance.normalizedRunId ??
      `official-${transport.producer.runId}-${transport.producer.producerAttempt}`;
    if (normalizedRunId !== runId) continue;
    if (acceptance.executionId !== executionId || transport.executionId !== executionId)
      throw Error("Official proof identity mismatch for " + executionId);
    return {
      executionId,
      proofPath: path.posix.join("source", "official", executionId),
      artifactSha256: acceptance.artifactSha256,
      workflow: {
        repository: transport.producer.repository,
        runId: transport.producer.runId,
        attempt: transport.producer.producerAttempt,
        signerSha: acceptance.signerWorkflowSha,
      },
      policyId: acceptance.policyId,
      acceptedCandidateCommit: acceptance.candidateCommit,
    };
  }
  return null;
}

const EXPLORER_FIELDS = {
  profiles: [
    "runId",
    "profileId",
    "agentFamily",
    "agentVersion",
    "harnessFamily",
    "harnessId",
    "harnessVersion",
    "modelFamily",
    "modelId",
    "model",
    "modelVersion",
    "provider",
    "configurationHash",
    "transport",
    "harnessKind",
    "adapterVersion",
    "configurationLabels",
    "thinking",
  ],
  trials: [
    "runId",
    "trialId",
    "profileId",
    "taskId",
    "rounds",
    "firstExactPassed",
    "finalExactPassed",
    "firstScore",
    "finalScore",
  ],
  rounds: ["runId", "roundId", "trialId", "seconds", "costUsd", "totalTokens"],
  toolCalls: ["runId", "roundId", "tool"],
};

function selectExplorerRow(kind, row) {
  return Object.fromEntries(
    EXPLORER_FIELDS[kind]
      .filter((field) => row[field] !== undefined)
      .map((field) => [field, row[field]]),
  );
}

/** Build the public, UI-only evidence package consumed by Benchmark Explorer. */
export function compactExplorerSummary(views, evidence) {
  const toolCounts = new Map();
  for (const call of evidence.toolCalls) {
    if (!call.runId || !call.roundId || !call.tool) continue;
    const key = JSON.stringify([call.runId, call.roundId, call.tool]);
    const current = toolCounts.get(key) ?? {
      runId: call.runId,
      roundId: call.roundId,
      tool: call.tool,
      calls: 0,
    };
    current.calls += 1;
    toolCounts.set(key, current);
  }
  return {
    schemaVersion: 2,
    views,
    profiles: evidence.profiles.map((row) => selectExplorerRow("profiles", row)),
    trials: evidence.trials.map((row) => selectExplorerRow("trials", row)),
    rounds: evidence.rounds.map((row) => selectExplorerRow("rounds", row)),
    toolCounts: [...toolCounts.values()],
  };
}

/** Build the verified detail payload fetched only when one run is opened. */
export function compactExplorerRunDetail(runId, evidence) {
  const forRun = (rows) => rows.filter((row) => row.runId === runId);
  return {
    schemaVersion: 1,
    runId,
    profiles: forRun(evidence.profiles).map((row) => selectExplorerRow("profiles", row)),
    trials: forRun(evidence.trials).map((row) => selectExplorerRow("trials", row)),
    rounds: forRun(evidence.rounds).map((row) => selectExplorerRow("rounds", row)),
    toolCalls: forRun(evidence.toolCalls).map((row) => selectExplorerRow("toolCalls", row)),
  };
}

async function writeExplorerData(outputDirectory, index, views, evidence) {
  const explorerSummaryCompressed = gzipSync(
    JSON.stringify(compactExplorerSummary(views, evidence)),
    { level: 9, mtime: 0 },
  );
  await writeFile(
    path.join(outputDirectory, "data", "explorer-summary.json.gz"),
    explorerSummaryCompressed,
  );
  index.explorerSummary = fileRecord("data/explorer-summary.json.gz", explorerSummaryCompressed);

  await mkdir(path.join(outputDirectory, "data", "explorer-details"), { recursive: true });
  index.explorerDetails = {};
  for (const run of index.runs) {
    const detail = compactExplorerRunDetail(run.runId, evidence);
    const compressed = gzipSync(JSON.stringify(detail), { level: 9, mtime: 0 });
    const sha256 = createHash("sha256").update(compressed).digest("hex");
    const detailPath = `data/explorer-details/${sha256}.json.gz`;
    await writeFile(path.join(outputDirectory, detailPath), compressed);
    index.explorerDetails[run.runId] = fileRecord(detailPath, compressed);
  }
}

function scoringMetadata(runs) {
  const legacy = {
    id: "explicit-edit-score",
    version: 2,
    formula: "coverage * (0.75 * taskBalancedFirstExactRate + 0.25 * taskBalancedFinalExactRate)",
    repetitionUnit: "mean within user configuration × task",
    rollup: "equal configurations within task; equal tasks",
    familyRollup: "median of complete eligible configuration scores",
    primaryModelIdentity: "model family + provider",
    providerQuarantine: "at least 50 trials and at least 20% confirmed provider failures",
    source: "scripts/result-aggregation.mjs",
  };
  if (!runs.some((run) => run.suite?.protocol === RESTORING_MULTI_AGENT_PROTOCOL)) return legacy;
  return {
    ...legacy,
    formula: "Selected by observation protocol",
    repetitionUnit: "Selected by observation protocol",
    rollup: "Selected by observation protocol",
    protocols: {
      default: legacy,
      [RESTORING_MULTI_AGENT_PROTOCOL]: {
        range: [0, 1],
        primary: "final",
        firstRetained: true,
        formula:
          "Mean final atom fraction times independent build, repeated-pixel and integrity factors across all planned rounds",
        repetitionUnit: "mean of repeated full-planned-denominator observation scores",
        comparison: "restoringComparisonKey",
        coveragePenalty: false,
      },
    },
  };
}
/** Rebuild only compact derived files from an already verified aggregate state. */
export async function buildDerivedDatasetFromAggregateState(
  outputDirectory,
  index,
  aggregateState,
  { exclusionRegistryFile = DEFAULT_EXCLUSIONS } = {},
) {
  await mkdir(path.join(outputDirectory, "data"), { recursive: true });
  const aggregateStateContent = JSON.stringify(aggregateState) + "\n";
  await writeFile(path.join(outputDirectory, "aggregate-state.json"), aggregateStateContent);
  index.aggregateState = {
    path: "aggregate-state.json",
    bytes: Buffer.byteLength(aggregateStateContent),
    sha256: createHash("sha256").update(aggregateStateContent).digest("hex"),
    schemaVersion: aggregateState.schemaVersion,
    aggregationVersion: aggregateState.aggregationVersion,
  };
  const exclusionRegistry = await loadExclusionRegistry(exclusionRegistryFile);
  const restored = materializeAggregateState(aggregateState);
  const modelRegistry = await loadModelRegistry();
  restored.profiles = restored.profiles.map((profile) => canonicalModelRow(modelRegistry, profile));
  const evidence = applyExclusions(exclusionRegistry, restored);
  const exclusions = {
    policyId: exclusionRegistry.policyId,
    policyRevision: exclusionPolicyRevision(exclusionRegistry),
    decisions: exclusionRegistry.decisions,
    applied: evidence.applied,
  };
  const publicIndex = { runs: index.runs };
  const serializeLeaderboard = (rows) =>
    rows.map(
      ({
        trialSamples: _trialSamples,
        configurationTaskCells: _configurationTaskCells,
        configurationLabels,
        ...row
      }) => ({ ...row, configurationLabels: [...configurationLabels] }),
    );
  const scoring = scoringMetadata(index.runs);
  const leaderboardRows = aggregateLeaderboard(
    publicIndex,
    evidence.profiles,
    evidence.trials,
    evidence.rounds,
  );
  const leaderboard = {
    schemaVersion: 1,
    exclusions,
    scoring,
    rows: serializeLeaderboard(leaderboardRows),
  };
  const taskFamilies = [
    ...new Set(evidence.trials.map((trial) => taskFamily(trial.taskId))),
  ].sort();
  const familyRows = Object.fromEntries(
    taskFamilies.map((family) => [
      family,
      aggregateLeaderboard(publicIndex, evidence.profiles, evidence.trials, evidence.rounds, {
        taskFamily: [family],
      }),
    ]),
  );
  const badgeGroups = completeHarnessGroups(
    publicIndex,
    evidence.profiles,
    evidence.trials,
    evidence.rounds,
  );
  const views = {
    schemaVersion: 1,
    sources: componentSources(leaderboardRows.map((row) => row.harnessFamily)),
    scoring,
    exclusions,
    leaderboard: leaderboardRows,
    groups: familyGroupScores(leaderboardRows),
    badges: { harnessFamily: badgeGroups },
    taskFamilies: familyRows,
    taskFamilyGroups: Object.fromEntries(
      Object.entries(familyRows).map(([family, rows]) => [
        family,
        familyGroupScores(rows, leaderboardRows, "qualityScore"),
      ]),
    ),
    toolUsage: aggregateToolUsage(
      publicIndex,
      evidence.profiles,
      evidence.trials,
      evidence.rounds,
      evidence.toolCalls,
    ),
  };
  const models = modelLeaderboard(views.groups.modelRoute, leaderboardRows);
  const modelsContent =
    models.map((row) => JSON.stringify(row)).join("\n") + (models.length ? "\n" : "");
  const modelsCompressed = gzipSync(modelsContent, { level: 6, mtime: 0 });
  await writeFile(path.join(outputDirectory, "data", "models.jsonl.gz"), modelsCompressed);
  index.models = fileRecord("data/models.jsonl.gz", modelsCompressed);
  const viewsContent = JSON.stringify(views) + "\n";
  await writeFile(path.join(outputDirectory, "views.json"), viewsContent);
  index.views = fileRecord("views.json", viewsContent);
  await writeExplorerData(outputDirectory, index, views, evidence);
  const badges = await writeHarnessBadges(outputDirectory, badgeGroups);
  if (badges) index.badges = badges;
  const leaderboardContent = JSON.stringify(leaderboard, null, 2) + "\n";
  await writeFile(path.join(outputDirectory, "leaderboard.json"), leaderboardContent);
  index.leaderboard = fileRecord("leaderboard.json", leaderboardContent);
  const community = {
    ...datasetCommunityProjection(index.runs, evidence.profiles),
    benchmarks: datasetBenchmarkCounts(
      index.runs,
      evidence.profiles,
      evidence.trials,
      evidence.rounds,
    ),
  };
  const communityContent = JSON.stringify({ schemaVersion: 1, ...community }, null, 2) + "\n";
  await writeFile(path.join(outputDirectory, "community.json"), communityContent);
  index.community = fileRecord("community.json", communityContent);
  const summary = {
    schemaVersion: 1,
    exclusions,
    contributors: community.contributors.length,
    harnesses: community.harnesses.length,
    ...summarizeTrials(evidence.trials, index.runs),
    models: models.length,
    configurations: leaderboardRows.length,
    efficiency: summarizeEfficiency(evidence.trials, evidence.rounds, index.runs),
  };
  const summaryContent = JSON.stringify(summary, null, 2) + "\n";
  await writeFile(path.join(outputDirectory, "summary.json"), summaryContent);
  index.summary = fileRecord("summary.json", summaryContent);
  const submissions =
    index.runs.map((run) => JSON.stringify(run)).join("\n") + (index.runs.length ? "\n" : "");
  const submissionsCompressed = gzipSync(submissions, { level: 6, mtime: 0 });
  await writeFile(
    path.join(outputDirectory, "data", "submissions.jsonl.gz"),
    submissionsCompressed,
  );
  index.submissions = fileRecord("data/submissions.jsonl.gz", submissionsCompressed);
  await writeFile(
    path.join(outputDirectory, "dataset-index.json"),
    JSON.stringify(index, null, 2) + "\n",
  );
  await writeFile(
    path.join(outputDirectory, "README.md"),
    datasetCard({ includeSubmissions: true, models, community }),
  );
  return index;
}

function fileRecord(filePath, content) {
  return {
    path: filePath,
    bytes: Buffer.byteLength(content),
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}
/** Build a public dataset from every accepted observation in an ingestion store. */
export async function buildPublicDatasetFromStore(
  outputDirectory,
  storeDirectory,
  {
    exclusionRegistryFile = DEFAULT_EXCLUSIONS,
    historicalContributorsFile = DEFAULT_HISTORICAL_CONTRIBUTORS,
  } = {},
) {
  const store = path.resolve(storeDirectory);
  const sourceIndex = JSON.parse(await readFile(path.join(store, "index.json"), "utf8"));
  if (sourceIndex.schemaVersion !== 1 || !Array.isArray(sourceIndex.submissions))
    throw Error("Invalid ingestion store index");
  const bundles = sourceIndex.submissions.map((item) =>
    path.join(store, "accepted", item.submissionId),
  );
  const index = await buildPublicDataset(outputDirectory, bundles);
  const sourceDirectory = path.join(outputDirectory, "source");
  await mkdir(sourceDirectory, { recursive: true });
  await cp(path.join(store, "index.json"), path.join(sourceDirectory, "index.json"), {
    errorOnExist: true,
    force: false,
  });
  await cp(path.join(store, "accepted"), path.join(sourceDirectory, "accepted"), {
    recursive: true,
    errorOnExist: true,
    force: false,
  });
  try {
    await cp(path.join(store, "official"), path.join(sourceDirectory, "official"), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const sourceIndexContent = await readFile(path.join(sourceDirectory, "index.json"));
  const metadataByRun = new Map(sourceIndex.submissions.map((item) => [item.runId, item]));
  index.schemaVersion = 1;
  index.source = {
    path: "source/index.json",
    bytes: sourceIndexContent.byteLength,
    sha256: createHash("sha256").update(sourceIndexContent).digest("hex"),
  };
  index.runs = await Promise.all(
    index.runs.map(async (run) => {
      const metadata = metadataByRun.get(run.runId);
      if (!metadata) throw Error(`Missing submission metadata for ${run.runId}`);
      const official = await officialRunMetadata(store, run.runId);
      return {
        ...run,
        submissionId: metadata.submissionId,
        ownerId: metadata.ownerId,
        ...(metadata.submittedBy ? { submittedBy: metadata.submittedBy } : {}),
        ...(metadata.sourceRepository ? { sourceRepository: metadata.sourceRepository } : {}),
        ...(metadata.submissionUrl ? { submissionUrl: metadata.submissionUrl } : {}),
        purpose: metadata.purpose,
        // Bundles accepted before source verification existed are the trusted initial corpus.
        verification: metadata.verification ?? "verified",
        definitions: metadata.definitions,
        ...(official ? { official } : {}),
      };
    }),
  );
  index.runs = applyHistoricalContributorAttribution(
    index.runs,
    await loadHistoricalContributorAttribution(historicalContributorsFile),
  );
  const trialGroups = await Promise.all(
    index.runs.map(async (run) => ({
      runId: run.runId,
      profiles: (
        await readFile(path.join(store, "accepted", run.submissionId, "profiles.jsonl"), "utf8")
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ runId: run.runId, ...JSON.parse(line) })),
      configurations: (
        await readFile(
          path.join(store, "accepted", run.submissionId, "configurations.jsonl"),
          "utf8",
        )
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
      trials: (
        await readFile(path.join(store, "accepted", run.submissionId, "trials.jsonl"), "utf8")
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ runId: run.runId, ...JSON.parse(line) })),
      rounds: (
        await readFile(path.join(store, "accepted", run.submissionId, "rounds.jsonl"), "utf8")
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ runId: run.runId, ...JSON.parse(line) })),
      toolCalls: (
        await readFile(path.join(store, "accepted", run.submissionId, "tool-calls.jsonl"), "utf8")
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ runId: run.runId, ...JSON.parse(line) })),
    })),
  );
  const modelRegistry = await loadModelRegistry();
  for (const group of trialGroups) {
    const canonical = canonicalizeModelProviderRows(
      group.profiles,
      group.configurations,
      modelRegistry,
    );
    group.profiles = canonical.profiles;
  }
  const rawEvidence = {
    trials: trialGroups.flatMap((group) => group.trials),
    rounds: trialGroups.flatMap((group) => group.rounds),
    profiles: trialGroups.flatMap((group) => group.profiles),
    toolCalls: trialGroups.flatMap((group) => group.toolCalls),
  };
  const aggregateState = createAggregateState({
    sourceIndex,
    run: index.runs,
    ...rawEvidence,
  });
  const aggregateStateContent = JSON.stringify(aggregateState) + "\n";
  await writeFile(path.join(outputDirectory, "aggregate-state.json"), aggregateStateContent);
  index.aggregateState = {
    path: "aggregate-state.json",
    bytes: Buffer.byteLength(aggregateStateContent),
    sha256: createHash("sha256").update(aggregateStateContent).digest("hex"),
    schemaVersion: aggregateState.schemaVersion,
    aggregationVersion: aggregateState.aggregationVersion,
  };
  const exclusionRegistry = await loadExclusionRegistry(exclusionRegistryFile);
  const restoredEvidence = materializeAggregateState(aggregateState);
  const derivedEvidence = applyExclusions(exclusionRegistry, restoredEvidence);
  const allTrials = derivedEvidence.trials;
  const allRounds = derivedEvidence.rounds;
  const allProfiles = derivedEvidence.profiles;
  const allToolCalls = derivedEvidence.toolCalls;
  const exclusions = {
    policyId: exclusionRegistry.policyId,
    policyRevision: exclusionPolicyRevision(exclusionRegistry),
    decisions: exclusionRegistry.decisions,
    applied: derivedEvidence.applied,
  };
  const publicIndex = { runs: index.runs };
  const serializeLeaderboard = (rows) =>
    rows.map(
      ({
        trialSamples: _trialSamples,
        configurationTaskCells: _configurationTaskCells,
        configurationLabels,
        ...row
      }) => ({
        ...row,
        configurationLabels: [...configurationLabels],
      }),
    );
  const leaderboard = {
    schemaVersion: 1,
    exclusions,
    scoring: scoringMetadata(index.runs),
    rows: serializeLeaderboard(
      aggregateLeaderboard(publicIndex, allProfiles, allTrials, allRounds),
    ),
  };
  const taskFamilies = [...new Set(allTrials.map((trial) => taskFamily(trial.taskId)))].sort();
  const leaderboardRows = aggregateLeaderboard(publicIndex, allProfiles, allTrials, allRounds);
  const familyRows = Object.fromEntries(
    taskFamilies.map((family) => [
      family,
      aggregateLeaderboard(publicIndex, allProfiles, allTrials, allRounds, {
        taskFamily: [family],
      }),
    ]),
  );
  const badgeGroups = completeHarnessGroups(publicIndex, allProfiles, allTrials, allRounds);
  const views = {
    schemaVersion: 1,
    sources: componentSources(leaderboardRows.map((row) => row.harnessFamily)),
    scoring: leaderboard.scoring,
    exclusions,
    leaderboard: leaderboardRows,
    groups: familyGroupScores(leaderboardRows),
    badges: { harnessFamily: badgeGroups },
    taskFamilies: familyRows,
    taskFamilyGroups: Object.fromEntries(
      Object.entries(familyRows).map(([family, rows]) => [
        family,
        familyGroupScores(rows, leaderboardRows, "qualityScore"),
      ]),
    ),
    toolUsage: aggregateToolUsage(publicIndex, allProfiles, allTrials, allRounds, allToolCalls),
  };
  const models = modelLeaderboard(views.groups.modelRoute, leaderboardRows);
  const modelsContent =
    models.map((row) => JSON.stringify(row)).join("\n") + (models.length ? "\n" : "");
  const modelsCompressed = gzipSync(modelsContent, { level: 6, mtime: 0 });
  await writeFile(path.join(outputDirectory, "data", "models.jsonl.gz"), modelsCompressed);
  index.models = {
    path: "data/models.jsonl.gz",
    bytes: modelsCompressed.byteLength,
    sha256: createHash("sha256").update(modelsCompressed).digest("hex"),
  };
  const viewsContent = JSON.stringify(views) + "\n";
  await writeFile(path.join(outputDirectory, "views.json"), viewsContent);
  index.views = {
    path: "views.json",
    bytes: Buffer.byteLength(viewsContent),
    sha256: createHash("sha256").update(viewsContent).digest("hex"),
  };
  await writeExplorerData(outputDirectory, index, views, derivedEvidence);
  const badges = await writeHarnessBadges(outputDirectory, badgeGroups);
  if (badges) index.badges = badges;
  const leaderboardContent = JSON.stringify(leaderboard, null, 2) + "\n";
  await writeFile(path.join(outputDirectory, "leaderboard.json"), leaderboardContent);
  index.leaderboard = {
    path: "leaderboard.json",
    bytes: Buffer.byteLength(leaderboardContent),
    sha256: createHash("sha256").update(leaderboardContent).digest("hex"),
  };
  const community = {
    ...datasetCommunityProjection(index.runs, allProfiles),
    benchmarks: datasetBenchmarkCounts(index.runs, allProfiles, allTrials, allRounds),
  };
  const communityContent = JSON.stringify({ schemaVersion: 1, ...community }, null, 2) + "\n";
  await writeFile(path.join(outputDirectory, "community.json"), communityContent);
  index.community = {
    path: "community.json",
    bytes: Buffer.byteLength(communityContent),
    sha256: createHash("sha256").update(communityContent).digest("hex"),
  };
  const summary = {
    schemaVersion: 1,
    exclusions,
    contributors: community.contributors.length,
    harnesses: community.harnesses.length,
    ...summarizeTrials(allTrials, index.runs),
    models: models.length,
    configurations: leaderboardRows.length,
    efficiency: summarizeEfficiency(allTrials, allRounds, index.runs),
  };
  const summaryContent = JSON.stringify(summary, null, 2) + "\n";
  await writeFile(path.join(outputDirectory, "summary.json"), summaryContent);
  index.summary = {
    path: "summary.json",
    bytes: Buffer.byteLength(summaryContent),
    sha256: createHash("sha256").update(summaryContent).digest("hex"),
  };
  const submissions =
    index.runs.map((run) => JSON.stringify(run)).join("\n") + (index.runs.length ? "\n" : "");
  const compressed = gzipSync(submissions, { level: 6, mtime: 0 });
  await writeFile(path.join(outputDirectory, "data", "submissions.jsonl.gz"), compressed);
  index.submissions = {
    path: "data/submissions.jsonl.gz",
    bytes: compressed.byteLength,
    sha256: createHash("sha256").update(compressed).digest("hex"),
  };
  await writeFile(
    path.join(outputDirectory, "dataset-index.json"),
    JSON.stringify(index, null, 2) + "\n",
  );
  await writeFile(
    path.join(outputDirectory, "README.md"),
    datasetCard({ includeSubmissions: true, models, community }),
  );
  return index;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [output, ...bundles] = process.argv.slice(2);
  if (!output || !bundles.length)
    throw Error("Usage: build-public-dataset.mjs OUTPUT NORMALIZED_BUNDLE [...]");
  console.log(JSON.stringify(await buildPublicDataset(output, bundles)));
}
