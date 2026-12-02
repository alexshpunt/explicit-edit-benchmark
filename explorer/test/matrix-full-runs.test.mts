import type { RunConfiguration } from "../types.mts";
import { matrixActions, matrixState, runConfiguration } from "./support/explorer-fixtures.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { createMatrix, matrixPartialCoverage } from "../views/matrix/matrix.mts";

const row = (
  score: number,
  fullBenchmark: boolean,
  taskCount: number,
  runId: string,
  version = "1.0.0",
) =>
  runConfiguration(runId, {
    modelFamily: "model",
    provider: "provider",
    harnessFamily: "harness",
    harnessVersion: version,
    runId,
    configurationHash: runId,
    score,
    firstExactRate: score,
    finalExactRate: score,
    fullBenchmark,
    taskCount,
    observations: taskCount,
    cost: { total: taskCount, observations: taskCount },
    tokens: { total: taskCount * 10, observations: taskCount },
    durationSummary: { averageCase: 1, totalObserved: null, coveredTasks: 0 },
  });
const matrix = (rows: RunConfiguration[]) =>
  createMatrix(matrixState({ configurations: rows, scoringRows: rows }), matrixActions);

void test("partial runs do not give a cell a score or any measured aggregate", () => {
  const partial = row(0.1, false, 60, "partial");
  const cells = matrix([partial]).matrixCells([partial], [partial], new Set(["harness"]));
  for (const cell of cells) {
    assert.equal(cell.score, null);
    assert.equal(cell.firstExactRate, null);
    assert.equal(cell.finalExactRate, null);
    assert.equal(cell.averageCost, null);
    assert.equal(cell.averageTokens, null);
    assert.equal(cell.qualityPerDollar, null);
  }
});

void test("a partial run cannot lower a full cell's score, price, or coverage count", () => {
  const full = row(0.9, true, 226, "complete");
  const partial = row(0.1, false, 60, "partial");
  const cells = matrix([full, partial]).matrixCells([full, partial], [full], new Set(["harness"]));
  for (const cell of cells) {
    assert.equal(cell.score, 0.9);
    assert.equal(cell.firstExactRate, 0.9);
    assert.equal(cell.averageCost, 1);
    assert.equal(cell.observations, 226);
  }
});

void test("a missing score shows the most complete single run, not the sum of partial runs", () => {
  const partials = [row(0.1, false, 60, "one"), row(0.2, false, 120, "two")];
  assert.deepEqual(matrixPartialCoverage(partials, 226), { count: 120, total: 226 });
  assert.equal(matrixPartialCoverage([row(0.9, true, 226, "full"), ...partials], 226), null);
});
