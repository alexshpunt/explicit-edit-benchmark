import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import test from "node:test";

void test("browser loads one run detail package only through the opened-run path", async () => {
  const app = await readFile(new URL("../dist/app.mjs", import.meta.url), "utf8");
  const details = await readFile(
    new URL("../dist/views/details/details.mjs", import.meta.url),
    "utf8",
  );
  const snapshot = await readFile(
    new URL("../dist/modules/load-snapshot.mjs", import.meta.url),
    "utf8",
  );
  const evidence = await readFile(
    new URL("../dist/modules/load-run-evidence.mjs", import.meta.url),
    "utf8",
  );
  assert.match(app, /createRunEvidenceLoader\(state\)/);
  assert.match(snapshot, /fetch\("\.\/snapshot-manifest\.json"/);
  assert.match(evidence, /async function loadRunEvidence\(runId\)/);
  assert.match(evidence, /state\.index\?\.explorerDetails\?\.\[runId\]/);
  assert.match(evidence, /pinnedDatasetRoot\(DATASET_PAGE, state\.revision\) \+ file\.path/);
  assert.match(evidence, /verifyPublishedBytes\(bytes, file\.sha256\)/);
  assert.match(details, /async function openRunDetails\(runId\)/);
  assert.match(details, /await loadRunEvidence\(runId\)/);
});

void test("static artifact contains the complete browser module and asset graph, not sources", async () => {
  const root = new URL("../dist/", import.meta.url);
  const html = await readFile(new URL("index.html", root), "utf8");
  const styles = [...html.matchAll(/href="\.\/((?:styles|views)\/[^"]+\.css)"/gu)].flatMap(
    (match) => match[1] ?? [],
  );
  assert.ok(styles.some((path) => path.startsWith("views/")));
  assert.doesNotMatch(html, /<!-- include /u);
  assert.match(html, /<script type="module" src="\.\/app\.mjs"/u);
  const theme = html.indexOf('<script src="./theme.js"></script>');
  assert.ok(theme >= 0 && theme < html.indexOf('<link rel="stylesheet"'));
  const bootstrap = await readFile(new URL("theme.js", root), "utf8");
  assert.doesNotMatch(bootstrap, /^\s*(?:import|export)\b/mu);
  await Promise.all(styles.map((path) => access(new URL(path, root))));

  const modules = new Set([new URL("app.mjs", root).href]);
  for (const address of modules) {
    const source = await readFile(new URL(address), "utf8");
    for (const match of source.matchAll(/from "([^"]+)"/gu)) {
      const path = match[1];
      assert.ok(
        typeof path === "string" && (path.startsWith("./") || path.startsWith("../")),
        `Unresolved browser import: ${path}`,
      );
      assert.match(path, /\.mjs$/u);
      const dependency = new URL(path, address);
      assert.ok(dependency.href.startsWith(root.href));
      modules.add(dependency.href);
    }
  }
  for (const module of ["dataset", "load-snapshot", "load-run-evidence", "scoring"])
    assert.ok(modules.has(new URL(`modules/${module}.mjs`, root).href));
  for (const view of [
    "community",
    "comparison",
    "details",
    "latest-additions",
    "leaderboard",
    "matrix",
    "pareto",
    "run-history",
    "summary-leaderboards",
  ]) {
    assert.ok(modules.has(new URL(`views/${view}/${view}.mjs`, root).href));
  }
  assert.ok(modules.has(new URL("vendor/gridjs-6.2.0.mjs", root).href));
  assert.match(await readFile(new URL("README.md", root), "utf8"), /^sdk: static$/mu);
  const files = await readdir(root, { recursive: true });
  assert.deepEqual(
    files.filter((path) =>
      /(?:\.mts|\.ts)$|^(?:scripts|test|node_modules)\/|^views\/.*\.html$/u.test(path),
    ),
    [],
  );
});

void test("summary and run tables keep their intended page order", async () => {
  const html = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
  const toolbar = html.indexOf('class="explorer-toolbar"');
  const summary = html.indexOf('class="summary-leaderboards"');
  const combinations = html.indexOf('data-summary-tab="combinations"');
  const models = html.indexOf('data-summary-tab="models"');
  const matrix = html.indexOf('class="summary-row"');
  const pareto = html.indexOf('class="pareto-panel"');
  const runs = html.indexOf('id="results-view"');
  assert.ok(toolbar >= 0 && toolbar < summary);
  assert.ok(combinations >= 0 && combinations < models);
  assert.match(html, /data-summary-tab="combinations"[^>]*aria-selected="true"/);
  assert.ok(matrix >= 0 && matrix < pareto && pareto < runs);
});

void test("every custom overlay supports light dismiss", async () => {
  const html = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../dist/app.mjs", import.meta.url), "utf8");
  assert.match(app, /querySelectorAll\("dialog"\)\.forEach\(closeOnOutsideClick\)/);
  assert.match(app, /details\[data-overlay\]\[open\]/);
  assert.match(html, /<details id="column-settings"[^>]*data-overlay/);
});
