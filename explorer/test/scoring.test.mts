import { present } from "./support/explorer-fixtures.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { baselineHarnessScores, combinationScore, modelRowsScore } from "../modules/scoring.mts";
import { summaryLeaderboards } from "../views/summary-leaderboards/summary-leaderboards.mts";

const row = (
  modelFamily: string,
  harnessFamily: string,
  score: number,
  runId: string,
  harnessVersion = "1",
) => ({
  modelFamily,
  harnessFamily,
  score,
  runId,
  harnessVersion,
  provider: "p",
  fullBenchmark: true,
});

void test("repeating the best harness cannot increase its vote in the model rating", () => {
  const rows = [row("m", "good", 1, "g"), row("m", "bad", 0.2, "b"), row("m", "mid", 0.4, "c")];
  assert.equal(modelRowsScore(rows), 0.4);
  for (let i = 0; i < 20; i++) rows.push(row("m", "good", 1, `g${i}`));
  assert.equal(modelRowsScore(rows), 0.4);
  assert.equal(present(summaryLeaderboards(rows).models[0]).score, 0.4);
});

void test("leaderboard harness scores match the matrix rating API with per-route versions", () => {
  const rows = [
    row("a", "baseline-agent", 0.9, "b1"),
    row("b", "baseline-agent", 0.7, "b2"),
    row("a", "h", 0.95, "h1", "2"),
    row("b", "h", 0.6, "h2", "1"),
    row("outside", "h", 1, "out"),
  ];
  const rating = present(baselineHarnessScores(rows).harnesses.get("h"));
  const summary = present(summaryLeaderboards(rows).harnesses.find((item) => item.name === "h"));
  assert.equal(summary.score, rating.score);
  assert.equal(summary.coverage, 1);
  assert.equal(summary.combinations, 2);
  assert.ok(Math.abs(rating.score - 0.775) < 1e-10);
});

void test("zero scores stay real and repeated configuration rows do not add run votes", () => {
  const rows = [row("m", "h", 0, "a"), row("m", "h", 1, "b")];
  rows.push({ ...present(rows[0]) });
  assert.equal(combinationScore(rows), 0.5);
});
