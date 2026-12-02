import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import type { RunEvidence, Trial } from "../../types.mts";
import type { RunCase } from "../e2e/snapshot-fixture.mts";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { aggregateRunConfigurations } from "../../modules/run-configurations.mts";
import { compactToolCalls } from "../../modules/tool-evidence.mts";
import { taskFamily } from "../../modules/observation-filters.mts";
import { snapshotFixture } from "../e2e/snapshot-fixture.mts";

export const exampleRun = "atlas-studio-repeat";
const taskIds = ["replace-all", "insert-block", "move-between"].flatMap((prefix, index) =>
  Array.from({ length: index === 0 ? 4 : 3 }, (_, task) => `${prefix}-task-${task + 1}`),
);
const families = new Set(taskIds.map(taskFamily));
const models = [
  "atlas",
  "harbor",
  "muse-spark-1.3-contributor",
  "ridge",
  ...Array.from({ length: 20 }, (_, index) => `summit-${String(index + 1).padStart(2, "0")}`),
];
const harnesses = [
  "studio",
  "anchor",
  "canvas",
  "forge",
  "lens",
  "orbit",
  "relay",
  "scribe",
  "weave",
];

const examples: RunCase[] = [
  [exampleRun, "studio", "2", "high", 10, 10, "atlas"],
  ["atlas-studio-current", "studio", "2", "high", 8, 10, "atlas"],
  ["atlas-studio-early", "studio", "1", "high", 5, 10, "atlas"],
  ["atlas-studio-undated", "studio", "2", "high", 8, 10, "atlas"],
  ["atlas-baseline-low", "baseline-agent", "1", "low", 4, 10, "atlas"],
  ["atlas-studio-low", "studio", "2", "low", 6, 10, "atlas"],
  ["atlas-terminal", "terminal", "1", "high", 8, 10, "atlas"],
  ["atlas-workbench", "workbench", "1", "low", 6, 10, "atlas"],
  ["atlas-pi-swap", "pi-swap", "1", "low", 5, 10, "atlas"],
  ["atlas-pi-proof", "pi-proof", "1", "high", 7, 10, "atlas"],
  ["harbor-partial", "terminal", "1", "high", 2, 3, "harbor"],
  ["unmatched", "studio", "2", "xhigh", 8, 10, "ridge"],
];

// The matrix has enough rows and established columns to scroll at both sizes.
const cases: RunCase[] = [
  ...examples,
  ...models.map((model, index): RunCase => [
    `${model}-baseline`,
    "baseline-agent",
    "1",
    "high",
    3 + (index % 6),
    10,
    model,
  ]),
  ...harnesses.flatMap((harness, column) =>
    models
      .slice(1, 5)
      .map((model, row): RunCase => [
        `${model}-${harness}`,
        harness,
        "1",
        "high",
        (4 + column + row) % 10,
        10,
        model,
      ]),
  ),
];
const caseIndex = new Map(cases.map(([id], index) => [id, index]));

function measureRound({ runId }: Trial) {
  const index = caseIndex.get(runId);
  assert.ok(index !== undefined);
  // Repeats of studio v2 vary in score while keeping the same measured price.
  const band = runId.startsWith("atlas-studio-") ? 1 : index % 12;
  return { seconds: 16 + index * 2, costUsd: (band + 1) / 100, totalTokens: 110 + band * 45 };
}

let runEvidence: Buffer | undefined;
const { bytes, manifest } = snapshotFixture(
  cases,
  (snapshot) => {
    snapshot.acceptedRuns = snapshot.acceptedRuns.map((run, index) => ({
      ...run,
      acceptedAt: run.runId.endsWith("-undated")
        ? null
        : new Date(Date.UTC(2026, 8, 30 - index)).toISOString(),
    }));
    snapshot.recentRuns = snapshot.acceptedRuns.filter((run) => run.acceptedAt).slice(0, 7);
    const toolCalls = snapshot.rounds.flatMap(({ runId, roundId }, index) =>
      (index % 3 === 0 ? ["read", "replace"] : ["read"]).map((tool) => ({ runId, roundId, tool })),
    );
    snapshot.toolCounts = compactToolCalls(toolCalls);
    for (const family of families) {
      const rows = aggregateRunConfigurations(
        snapshot.index,
        snapshot.profiles,
        snapshot.trials,
        snapshot.rounds,
        {
          taskFamily: [family],
        },
      );
      (snapshot.views.taskFamilies ??= {})[family] = rows;
      snapshot.runRows[family] = rows;
    }
    for (const [index, run] of snapshot.index.runs.entries()) {
      run.submissionId = `submission-${run.runId}`;
      run.submittedBy = { accountId: index % 2 ? "sample-editor" : "sample-author" };
      run.verification = "verified";
      run.files = { trials: { path: `data/trials/${run.runId}.jsonl.gz` } };
      assert.ok(run.counts);
      run.counts.toolCalls = toolCalls.filter(({ runId }) => runId === run.runId).length;
    }

    const forRun = (entry: { runId: string }) => entry.runId === exampleRun;
    const evidence: RunEvidence = {
      schemaVersion: 1,
      runId: exampleRun,
      profiles: snapshot.profiles.filter(forRun),
      trials: snapshot.trials.filter(forRun),
      rounds: snapshot.rounds.filter(forRun),
      toolCalls: toolCalls.filter(forRun),
    };
    runEvidence = gzipSync(JSON.stringify(evidence));
    snapshot.index.explorerDetails = {
      [exampleRun]: {
        path: `explorer-details/${exampleRun}.json.gz`,
        sha256: createHash("sha256").update(runEvidence).digest("hex"),
      },
    };
  },
  { taskIds, measureRound },
);

const gzip = { contentType: "application/gzip" };
const evidenceURL = `https://huggingface.co/datasets/alexshpunt/explicit-edit-benchmark/resolve/${manifest.revision}/explorer-details/${exampleRun}.json.gz`;

export async function routeFixture(page: Page, baseURL: string | undefined) {
  assert.ok(baseURL);
  assert.ok(runEvidence);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.href === evidenceURL) {
      return route.fulfill({
        ...gzip,
        body: runEvidence,
        headers: { "Access-Control-Allow-Origin": baseURL },
      });
    }
    if (url.origin !== baseURL) return route.abort();
    if (url.pathname === "/snapshot-manifest.json") return route.fulfill({ json: manifest });
    if (url.pathname === `/${manifest.file}`) return route.fulfill({ ...gzip, body: bytes });
    return route.continue();
  });
}
