import {
  matrixActions,
  matrixCell,
  matrixState,
  present,
  snapshot,
} from "./support/explorer-fixtures.mts";
import { baselineHarnessScores } from "../modules/scoring.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { matrixHarnessGroup, providerMedian } from "../modules/matrix-data.mts";
import { median } from "../modules/primitives.mts";
import { runBatches } from "../modules/run-history-data.mts";

void test("matrix groups only multiple visible routes or harnesses, including after baseline restriction", async () => {
  const { createMatrix } = await import("../views/matrix/matrix.mts");
  const state = matrixState({
    snapshot: snapshot(),
    matrixGroups: new Set(["model", "harness", "extension"]),
    expandedModels: new Set(["m"]),
    expandedMatrixGroups: new Set(["Others"]),
    configurations: [],
    matrixBaselineOnly: false,
  });
  const { groupedMatrixCells } = createMatrix(state, matrixActions);
  const cell = (model: string, harness: string) => matrixCell(model, harness, { score: 0.8 });
  const single = cell("m\tp", "rare");
  assert.deepEqual(groupedMatrixCells([single]), [single]);
  // Multiple columns do not make a single provider a model group.
  const other = cell("m\tp", "rare-two");
  const harnessGrouped = groupedMatrixCells([single, other]);
  assert.ok(harnessGrouped.some((row) => row.harness === "Others"));
  assert.ok(harnessGrouped.every((row) => row.model === "m\tp"));
  const secondRoute = cell("m\tq", "rare");
  assert.ok(groupedMatrixCells([single, secondRoute]).some((row) => row.model === "m"));
  state.expandedModels.clear();
  assert.deepEqual(
    groupedMatrixCells([single, secondRoute]).map((row) => row.model),
    ["m"],
  );
  state.matrixBaselineOnly = true;
  state.baselineScores = baselineHarnessScores([]);
  state.baselineScores.baselines.set("m\tp", { score: 0.8, version: "1", rows: [] });
  assert.deepEqual(groupedMatrixCells([single, secondRoute]), [single]);
  state.matrixBaselineOnly = false;
  state.matrixGroups.clear();
  assert.deepEqual(groupedMatrixCells([single, secondRoute]), [single, secondRoute]);
});
void test("matrix pins baseline first and ranks remaining harnesses best to worst", async () => {
  const { matrixHarnessOrder } = await import("../views/matrix/matrix.mts");
  const scores = {
    baselineHarness: "baseline-agent",
    harnesses: new Map([
      ["baseline-agent", { score: 0.9 }],
      ["best", { score: 0.99 }],
      ["worst", { score: 0.7 }],
      ["middle", { score: 0.95 }],
      ["rare-best", { score: 0.98 }],
      ["rare-worst", { score: 0.6 }],
    ]),
  };
  const groupOf = (harness: string) => (harness.startsWith("rare-") ? "Others" : harness);
  assert.deepEqual(
    matrixHarnessOrder(
      ["worst", "rare-worst", "middle", "Others", "best", "rare-best", "baseline-agent"],
      scores,
      groupOf,
    ),
    ["baseline-agent", "best", "middle", "worst", "Others", "rare-best", "rare-worst"],
  );
  assert.deepEqual(matrixHarnessOrder(["worst", "best", "middle"], scores, groupOf), [
    "best",
    "middle",
    "worst",
  ]);
});
void test("preview loads the newest 50 runs in bounded batches", () => {
  const runs = Array.from({ length: 75 }, (_, index) => index);
  const batches = runBatches(runs, 50);
  assert.equal(batches.length, 10);
  assert.deepEqual(batches[0], [25, 26, 27, 28, 29]);
  assert.deepEqual(batches.at(-1), [70, 71, 72, 73, 74]);
  assert.equal(runBatches(runs).flat().length, 75);
});
void test("provider median ignores missing values and does not weight by trial count", () => {
  assert.equal(median([0.2, 0.9, 0.4]), 0.4);
  assert.equal(median([null, 0.2, 0.8]), 0.5);
  assert.equal(median([null, NaN]), null);
});

void test("collapsed cells give each provider one vote even with multiple harness columns", () => {
  const cells = [
    { model: "m\ta", score: 0.1 },
    { model: "m\ta", score: 0.3 },
    { model: "m\ta", score: 0.5 },
    { model: "m\tb", score: 0.9 },
    { model: "m\tc", score: null },
  ];
  assert.equal(providerMedian(cells, "score"), 0.6);
});
void test("batched runs with four or five model results stay outside Others", async () => {
  const { matrixHarnessRunCounts } = await import("../modules/matrix-data.mts");
  const rows: {
    harnessFamily: string;
    runId: string;
    modelFamily: string;
    provider: string;
    fullBenchmark: boolean;
    score: number;
    reasoning?: string;
  }[] = [3, 4, 5].flatMap((count) =>
    Array.from({ length: count }, (_, index) => ({
      harnessFamily: `batch-harness-${count}`,
      runId: `batch-${count}`,
      modelFamily: `model-${index}`,
      provider: "provider",
      fullBenchmark: true,
      score: 0.9,
    })),
  );
  // Duplicate configurations and reasoning variants cannot inflate the count.
  rows.push({ ...present(rows[0]) }, { ...present(rows[0]), reasoning: "high" });
  rows.push({ ...present(rows[0]), modelFamily: "partial-model", fullBenchmark: false });
  const counts = matrixHarnessRunCounts(rows);
  for (const count of [3, 4, 5]) {
    const harness = `batch-harness-${count}`;
    assert.equal(counts.get(harness), count);
    assert.equal(matrixHarnessGroup(harness, counts), count > 3 ? harness : "Others");
  }
});
void test("rare harness groups count unique full runs with a strict >3 threshold", async () => {
  const { matrixHarnessRunCounts } = await import("../modules/matrix-data.mts");
  const rows = [
    "dsh-code",
    "dsh-standard",
    "pi-hashline-edit",
    "pi-better-edit",
    "codex-cli-default",
  ].flatMap((harnessFamily, index) =>
    Array.from({ length: index === 3 ? 4 : 3 }, (_, runId) => ({
      harnessFamily,
      runId: harnessFamily + runId,
      fullBenchmark: true,
      score: 0.9,
    })),
  );
  rows.push(
    { ...present(rows[0]) },
    { ...present(rows[0]), runId: "partial", fullBenchmark: false },
  );
  const counts = matrixHarnessRunCounts(rows);
  assert.equal(counts.get("dsh-code"), 3);
  assert.equal(matrixHarnessGroup("dsh-code", counts), "Others");
  assert.equal(matrixHarnessGroup("dsh-standard", counts), "Others");
  assert.equal(matrixHarnessGroup("pi-hashline-edit", counts), "pi-extensions");
  assert.equal(matrixHarnessGroup("pi-better-edit", counts), "pi-better-edit");
  assert.equal(matrixHarnessGroup("codex-cli-default", counts), "Others");
  counts.set("dsh-code", 4);
  assert.equal(matrixHarnessGroup("dsh-code", counts), "dsh-code");
});
