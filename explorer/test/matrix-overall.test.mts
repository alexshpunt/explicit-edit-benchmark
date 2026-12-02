import { present } from "./support/explorer-fixtures.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { matrixAcrossModels } from "../views/matrix/matrix.mts";

const cell = (model: string, score: number) => ({
  model,
  columnKey: "h",
  harness: "h",
  label: "h",
  score,
  observations: 226,
  sourceRows: [{ modelFamily: model.split("\t")[0] }],
});

void test("other matrix metrics give each model one vote even with multiple providers", () => {
  const cells = [cell("a\tp1", 0.1), cell("a\tp2", 0.3), cell("a\tp3", 0.5), cell("b\tp1", 0.9)];
  const result = matrixAcrossModels(cells, { columnKey: "h", harness: "h", label: "h" });
  assert.ok(result);
  assert.equal(result.score, 0.6);
  assert.equal(result.sourceRows.length, 4);
});

void test("expanded model rows do not count again in non-score harness summaries", () => {
  const cells = [cell("a", 0.3), cell("a\tp1", 0.1), cell("a\tp2", 0.5), cell("b", 0.9)];
  assert.equal(
    present(matrixAcrossModels(cells, { columnKey: "h", harness: "h", label: "h" })).score,
    0.6,
  );
});
