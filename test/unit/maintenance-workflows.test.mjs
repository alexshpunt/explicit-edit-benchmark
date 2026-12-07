import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflow = (name) =>
  readFile(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8");

test("production Dataset writers use a scoped main-branch identity, not a stored Hub secret", async () => {
  for (const name of [
    "auto-accept-official.yml",
    "accept-huggingface-observation.yml",
    "correct-huggingface-usage.yml",
  ]) {
    const source = await workflow(name);
    assert.match(source, /github\.repository == 'alexshpunt\/explicit-edit-benchmark'/u, name);
    assert.match(source, /github\.ref == 'refs\/heads\/main'/u, name);
    assert.match(source, /id-token: write/u, name);
    assert.match(source, /node scripts\/huggingface-dataset-oidc\.mjs/u, name);
    assert.match(source, /HF_TOKEN: \$\{\{ steps\.publisher\.outputs\.token \}\}/u, name);
    assert.doesNotMatch(source, /secrets\.|HF_DISCUSSION_TOKEN:/u, name);
  }
});

test("the release caller submits a community candidate without accepting it", async () => {
  const source = await workflow("release-observation.yml");
  assert.match(source, /HF_TOKEN: \$\{\{ secrets\.hf_token \}\}/u);
  assert.match(source, /npm run benchmark:submit/u);
  assert.doesNotMatch(source, /npm run benchmark -- accept|id-token: write/u);
});

test("usage corrections are owner-only manual jobs serialized with Dataset acceptance", async () => {
  const source = await workflow("correct-huggingface-usage.yml");
  assert.match(source, /workflow_dispatch:/u);
  assert.doesNotMatch(source, /schedule:|pull_request:/u);
  assert.match(source, /github.actor == github.repository_owner/u);
  assert.match(source, /github.ref == 'refs\/heads\/main'/u);
  assert.match(source, /group: huggingface-dataset-alexshpunt-explicit-edit-benchmark/u);
  assert.match(source, /default: true/u);
  assert.match(source, /EXPECTED_DATASET_REVISION:/u);
});

test("Dataset rebuilds retain the previous public snapshot for 30 days", async () => {
  const source = await workflow("auto-accept-official.yml");

  assert.match(source, /BACKUP_DIRECTORY:/u);
  assert.match(source, /actions\/upload-artifact@[0-9a-f]{40}/u);
  assert.match(source, /retention-days: 30/u);
});

test("README sync opens a new pull request after the previous one was merged", async () => {
  const source = await workflow("sync-community-readme.yml");

  assert.match(source, /gh pr list .*--state open/u);
  assert.doesNotMatch(source, /gh pr view "\$branch"/u);
});

test("README sync merges itself without a manual approval", async () => {
  const sync = await workflow("sync-community-readme.yml");
  const ci = await workflow("ci.yml");

  assert.match(ci, /workflow_dispatch:/u);
  assert.match(sync, /actions: write/u);
  assert.match(sync, /gh workflow run ci\.yml --ref "\$branch"/u);
  assert.match(sync, /gh pr merge "\$branch" --auto/u);
  assert.doesNotMatch(sync, /secrets\./u);
});

test("every Dataset writer refreshes the README after a Dataset change", async () => {
  for (const name of [
    "auto-accept-official.yml",
    "accept-huggingface-observation.yml",
    "correct-huggingface-usage.yml",
  ]) {
    const source = await workflow(name);
    assert.match(source, /gh workflow run sync-community-readme\.yml/u, name);
    assert.match(source, /actions: write/u, name);
  }
});
