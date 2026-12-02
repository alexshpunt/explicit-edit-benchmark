import assert from "node:assert/strict";
import type { Snapshot, SnapshotManifest } from "../types.mts";
import {
  configuration,
  present,
  runConfiguration,
  snapshot as snapshotFixture,
} from "./support/explorer-fixtures.mts";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptedRunHighlights,
  buildSnapshot,
  recentRunHighlights,
} from "../scripts/build-snapshot.mts";
import { aggregateLeaderboard } from "../modules/published-leaderboard.mts";
import { compactToolCalls, expandToolCounts } from "../modules/tool-evidence.mts";
import { filterSnapshotRunRows } from "../modules/run-configurations.mts";

function requestedUrl(input: Parameters<typeof fetch>[0]) {
  return input instanceof Request ? input.url : input.toString();
}

const revision = "a".repeat(40);
const views = {
  schemaVersion: 1,
  scoring: { id: "explicit-edit-score", version: 2 },
  leaderboard: [],
  taskFamilies: {},
};
const summary = {
  schemaVersion: 2,
  views,
  profiles: [],
  trials: [],
  rounds: [],
  toolCounts: [{ runId: "run", roundId: "round", tool: "read", calls: 2 }],
};
const bytes = Buffer.from(JSON.stringify(summary));
const compressedSummary = gzipSync(bytes, { level: 6 });
const digest = createHash("sha256").update(compressedSummary).digest("hex");
const index = {
  schemaVersion: 1,
  runs: [],
  views: { path: "views.json", sha256: "b".repeat(64) },
  explorerSummary: { path: "data/explorer-summary.json.gz", sha256: digest },
};

void test("snapshot pins and verifies dataset files before publishing an artifact", async () => {
  const output = await mkdtemp(join(tmpdir(), "explorer-snapshot-"));
  const requests: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    const path = requestedUrl(url);
    requests.push(path);
    if (path.endsWith("dataset-index.json"))
      return new Response(JSON.stringify(index), { headers: { "x-repo-commit": revision } });
    return new Response(compressedSummary);
  };
  try {
    await buildSnapshot({ dataset: "https://example.org/dataset", output, fetcher });
    const manifest = JSON.parse(
      await readFile(join(output, "snapshot-manifest.json"), "utf8"),
    ) as SnapshotManifest;
    const compressed = await readFile(join(output, manifest.file));
    assert.equal(manifest.revision, revision);
    assert.match(manifest.file, /^snapshots\/snapshot\.[a-f0-9]{64}\.json\.gz$/);
    assert.equal(manifest.file, `snapshots/snapshot.${manifest.sha256}.json.gz`);
    assert.equal(createHash("sha256").update(compressed).digest("hex"), manifest.sha256);
    const snapshot = JSON.parse(gunzipSync(compressed).toString("utf8")) as Snapshot & {
      toolCalls?: unknown[];
    };
    assert.equal(snapshot.revision, revision);
    assert.deepEqual(snapshot.toolCounts, summary.toolCounts);
    assert.equal(snapshot.toolCalls, undefined);
    assert.deepEqual(requests, [
      "https://example.org/dataset/resolve/main/dataset-index.json",
      `https://example.org/dataset/resolve/${revision}/data/explorer-summary.json.gz`,
    ]);
    await assert.rejects(
      buildSnapshot({
        dataset: "https://example.org/dataset",
        output,
        fetcher: async (url) =>
          requestedUrl(url).endsWith("dataset-index.json")
            ? new Response(
                JSON.stringify({
                  ...index,
                  explorerSummary: { ...index.explorerSummary, sha256: "0".repeat(64) },
                }),
                { headers: { "x-repo-commit": revision } },
              )
            : new Response(compressedSummary),
      }),
      /checksum/,
    );
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

void test("compact tool counts preserve normalized tool events", () => {
  const calls = [
    { runId: "run", roundId: "round", tool: "read" },
    { runId: "run", roundId: "round", tool: "read" },
  ];
  assert.deepEqual(compactToolCalls(calls), [
    { runId: "run", roundId: "round", tool: "read", calls: 2 },
  ]);
  assert.deepEqual(expandToolCounts([{ runId: "run", roundId: "round", tool: "read", calls: 2 }]), [
    { runId: "run", roundId: "round", tool: "read" },
    { runId: "run", roundId: "round", tool: "read" },
  ]);
  assert.throws(
    () => expandToolCounts([{ runId: "run", roundId: "round", tool: "read", calls: -1 }]),
    /Invalid compact tool count/,
  );
});

void test("all accepted runs are sorted newest first with their full-run score", () => {
  const submittedBy = {
    platform: "huggingface",
    accountId: "alice",
    profileUrl: "https://huggingface.co/alice",
  };
  const runs = [{ runId: "older" }, { runId: "newer", submittedBy }];
  const rows = [
    { runId: "older", score: 0.7, fullBenchmark: true },
    { runId: "newer", score: 0.9, fullBenchmark: true },
  ];
  const commits = [
    { title: "Accept benchmark observation newer", date: "2026-09-28T12:00:00.000Z" },
    { title: "Accept benchmark observation older", date: "2026-09-27T12:00:00.000Z" },
  ];
  assert.deepEqual(acceptedRunHighlights(runs, rows, commits), [
    { runId: "newer", acceptedAt: present(commits[0]).date, score: 0.9, submittedBy },
    { runId: "older", acceptedAt: present(commits[1]).date, score: 0.7 },
  ]);
});

void test("recent highlights keep the newest eight by acceptance date, not index order", () => {
  const runs = Array.from({ length: 10 }, (_, index) => ({ runId: `r${index}` })).reverse();
  const commits = runs.map(({ runId }) => ({
    title: `Accept benchmark observation ${runId}`,
    date: `2026-09-${String(10 + Number(runId.slice(1))).padStart(2, "0")}T12:00:00.000Z`,
  }));
  assert.deepEqual(
    recentRunHighlights(runs, [], commits).map((run) => run.runId),
    ["r9", "r8", "r7", "r6", "r5", "r4", "r3", "r2"],
  );
});

void test("recent runs use their dataset acceptance date and median of full scores", () => {
  const runs = ["older", "multi", "partial", "newest"].map((runId) => ({ runId }));
  const rows = [
    { runId: "multi", score: 0.8, fullBenchmark: true },
    { runId: "multi", score: 1, fullBenchmark: true },
    { runId: "multi", score: 0.1, fullBenchmark: false },
    { runId: "partial", score: 0.2, fullBenchmark: false },
    { runId: "newest", score: 0.95, fullBenchmark: true },
  ];
  const commits = [
    { title: "Accept benchmark observation newest", date: "2026-09-27T12:00:00.000Z" },
    { title: "Accept benchmark observation partial", date: "2026-09-26T12:00:00.000Z" },
    { title: "Accept benchmark observation multi", date: "2026-09-25T12:00:00.000Z" },
    { title: "Accept benchmark observation older", date: "2026-09-24T12:00:00.000Z" },
  ];
  assert.deepEqual(recentRunHighlights(runs, rows, commits), [
    { runId: "newest", acceptedAt: present(commits[0]).date, score: 0.95 },
    { runId: "partial", acceptedAt: present(commits[1]).date, score: null },
    { runId: "multi", acceptedAt: present(commits[2]).date, score: 0.9 },
    { runId: "older", acceptedAt: present(commits[3]).date, score: null },
  ]);
  assert.throws(() => recentRunHighlights(runs, rows, commits.slice(0, 2)), /acceptance date/);
});

void test("batched acceptance dates come from the commit that first contains a run", async () => {
  const { batchedRunDates } = await import("../scripts/build-snapshot.mts");
  const commits = [
    { id: "new", title: "Accept 1 verified benchmark execution(s)", date: "2026-09-28T13:48:26Z" },
    { id: "old", title: "Accept 1 verified benchmark execution(s)", date: "2026-09-28T13:27:45Z" },
    { id: "before", title: "Other change", date: "2026-09-28T13:00:00Z" },
  ];
  const indexes: Record<string, string[]> = {
    new: ["first", "second"],
    old: ["first"],
    before: [],
  };
  const fetcher: typeof fetch = async (url) => {
    const commit = requestedUrl(url).split("/").at(-2);
    return new Response(
      JSON.stringify({ runs: (indexes[commit ?? ""] ?? []).map((runId) => ({ runId })) }),
    );
  };
  const dates = await batchedRunDates(
    ["first", "second"],
    commits,
    "https://example.org/dataset",
    fetcher,
  );
  assert.equal(dates.get("first"), present(commits[1]).date);
  assert.equal(dates.get("second"), present(commits[0]).date);
});

void test("multiple task families recompute leaderboard scores from the selected tasks", () => {
  const row = configuration({
    modelFamily: "model",
    provider: "provider",
    harnessFamily: "harness",
    runIds: ["run"],
    configurationHashes: ["configuration"],
    configurationTaskCells: [
      { taskId: "language-a", observations: 1, firstExactRate: 1, finalExactRate: 1 },
      { taskId: "unicode-fix-a", observations: 1, firstExactRate: 0, finalExactRate: 0 },
      { taskId: "replace-block-a", observations: 1, firstExactRate: 0, finalExactRate: 0 },
    ],
    firstExactRate: 1 / 3,
    finalExactRate: 1 / 3,
    qualityScore: 1 / 3,
    coverage: 1,
    score: 1 / 3,
  });
  const [selected] = aggregateLeaderboard(
    { schemaVersion: 1, leaderboard: [row], taskFamilies: {}, fullRunKeys: [] },
    {
      taskFamily: ["Language edits", "Unicode fixes"],
    },
  );
  assert.ok(selected);
  assert.equal(selected.firstExactRate, 0.5);
  assert.equal(selected.finalExactRate, 0.5);
  assert.equal(selected.score, 0.5);
  assert.deepEqual(selected.taskFamilies, ["Language edits", "Unicode fixes"]);
});

void test("snapshot filters pre-aggregated configurations without dropping selected identities", () => {
  const row = runConfiguration("run", {
    modelFamily: "model",
    provider: "provider",
    harnessFamily: "harness",
    harnessVersion: "1",
    taskFamilies: ["Language edits"],
    score: 0.8,
  });
  const snapshot = snapshotFixture({ runRows: { all: [row], "Language edits": [row] } });
  assert.deepEqual(filterSnapshotRunRows(snapshot, { harness: ["harness"] }), [row]);
  assert.deepEqual(filterSnapshotRunRows(snapshot, { harness: ["other"] }), []);
  assert.deepEqual(filterSnapshotRunRows(snapshot, { taskFamily: ["Language edits"] }), [row]);
});
