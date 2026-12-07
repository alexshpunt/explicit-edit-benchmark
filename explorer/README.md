# Benchmark Explorer

[Open Benchmark Explorer](https://huggingface.co/spaces/alexshpunt/benchmark-explorer) to compare models and agent harnesses on precise text-editing tasks from the [Explicit Edit Benchmark](https://github.com/alexshpunt/explicit-edit-benchmark).

The Explorer presents accepted results from the public [benchmark Dataset](https://huggingface.co/datasets/alexshpunt/explicit-edit-benchmark). Browse model and harness rankings, compare score, cost and token use, filter the matrix, or open a run to inspect its published evidence. Partial runs remain available in the run details but do not contribute to the complete-run summaries. See [the scoring contract](docs/scoring.md) for the definitions and aggregation rules.

## Data and updates

Each deployment uses a snapshot pinned to a Dataset revision. The build downloads the published Explorer summary, verifies its SHA-256 digest and creates a content-addressed snapshot. The browser uses that snapshot for ordinary navigation. When you open a run, it fetches only that run's evidence from the same Dataset revision and verifies the published checksums.

[Deploy Explorer Space](../.github/workflows/deploy-explorer.yml) builds from
this directory and publishes to the Hugging Face Space. It runs after a push to
`main` that changes `explorer/`, after a successful Dataset update, and on
manual dispatch. It also checks for missed changes every 15 minutes. A scheduled
run skips the build if the live Dataset revision and Explorer source tree already
match. Accepted data and exclusions are maintained in the Dataset, not edited by
the Explorer.

Before publishing, the workflow runs the Explorer's unit, browser, and visual
tests. It stages a checked snapshot and verifies that the Space serves both the
expected Dataset revision in `snapshot-manifest.json` and the run ID, attempt,
and Explorer tree in `deployment.json`.

The upload makes the Space mirror the staged folder: a file the deploy no longer
produces is deleted in the same commit. Snapshots are content-addressed, so each
deploy would otherwise leave its predecessor behind. The deploy copies the
snapshot that the live Space currently serves into the staged folder first,
because a browser that loaded the old `snapshot-manifest.json` just before the
switch may still request that file. The Space therefore holds the current
snapshot and at most one earlier one. Hugging Face keeps deleted files in the
Space's Git history, so this stops growth in the served files, not in the stored
history.

The uploader uses a short-lived Hugging Face token scoped to
`spaces/alexshpunt/benchmark-explorer`. In the Space's settings, add a
[Trusted Publisher](https://huggingface.co/docs/hub/trusted-publishers) for
GitHub Actions with repository `alexshpunt/explicit-edit-benchmark`, branch
`main`, and workflow `deploy-explorer.yml`. Leave **Read-only** unchecked so
the workflow can publish to the Space.

## Run locally

From the benchmark checkout, run `cd explorer` before using the commands below. Previewing published results requires Node.js 24 and npm, and network access to the public Dataset.

```sh
npm --prefix .. ci
npm ci
npm run build:static
npm run build:snapshot
npm run preview
```

Open http://127.0.0.1:8768/. The preview server logs a periodic request to its root page. Both build commands write to `dist/`, the static web root served by the preview. Neither TypeScript sources nor tests are shipped.

## Checks

```sh
npm --prefix .. ci
npm ci
npm run check
npx playwright install chromium
npm run test:e2e
```

`npm run check` type-checks Explorer source and tests, stages the static artifact, and runs the Node.js tests. The browser tests use a small checksum-verified snapshot fixture; their artifacts are written to `.tmp/e2e-results/`. The [benchmark CI workflow](../.github/workflows/ci.yml) runs both checks.

## Visual checks

Install the locked dependencies in both packages as shown above, then run this from `explorer/` on a machine with Docker:

```sh
node scripts/browser-in-container.mts npm run test:visual
```

Set `CONTAINER_ENGINE=podman` to use rootless Podman instead. CI uses the same
digest-pinned Linux x86-64 Playwright image for Chromium and its system fonts.
The suite uses a fixed local fixture with no network access. Its Chromium
profile uses software rendering without CPU-specific Skia paths or subpixel
text. These settings apply only to visual tests. The suite checks light and
dark at both desktop and mobile widths, and writes screenshot diffs to
`.tmp/visual-results/`. Desktop screenshots of the shared details dialog permit
up to twelve changed pixels for corner antialiasing across CPUs. All other
screenshots allow zero pixels beyond the existing per-pixel color threshold.
Leaderboard screenshots use in-flow headers to avoid Chromium's alternate
sticky-header paint. A separate assertion checks that the real headers stay
in place as the rows scroll.

For an intended visual change, review the diffs first. Update just the affected
scenarios by passing a test name filter, then rerun the comparison without the
update flag and commit the reviewed PNGs in `test/visual/baselines/`.

```sh
node scripts/browser-in-container.mts npm run test:visual -- --grep 'all three leaderboard tabs' --update-snapshots=changed
```

## Project structure

- `app.mts` composes the views, holds page-wide state, and coordinates snapshot loading, filters, selection, and browser history.
- `index.html` sets page and stylesheet order. `scripts/build-static.mts` inlines view fragments; the browser loads no HTML fragments.
- `views/<view>/` contains the view's controller, markup, and styles: summary leaderboards, runs leaderboard, matrix, Pareto, comparison, community, latest additions, and details. Run history has its own controller and styles; it builds its markup inside the details dialog.
- `modules/` contains shared code. Snapshot and run evidence loading, data aggregation, and scoring do not depend on views. Use `modules/scoring.mts` for scores and `modules/data-table.mts` for shared Grid.js rendering. `styles/` holds shared styles.
- `scripts/build-snapshot.mts` builds the revision-pinned Dataset snapshot.

Results should lead to their details, a useful filtered view or published evidence. Keep the Explorer tied to the checked Dataset snapshot and fetch a run's files only when that run is opened.
