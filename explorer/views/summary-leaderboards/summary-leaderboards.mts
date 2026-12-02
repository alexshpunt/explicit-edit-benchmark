import type { Configuration } from "../../types.mts";
import type { Grid } from "../../vendor/gridjs-6.2.0.mjs";
import { requiredHtml } from "../../modules/dom.mts";

type ScoreInput = Parameters<typeof scoredCombinations>[0][number];
type Rankings = ReturnType<typeof summaryLeaderboards<Configuration>>;
type TableColumns = { [K in keyof Rankings]: TableColumn<Rankings[K][number]>[] };

import {
  baselineHarnessScores,
  combinationScore,
  modelScore,
  scoredCombinations,
} from "../../modules/scoring.mts";

import { renderDataTable, type TableColumn } from "../../modules/data-table.mts";
import { h } from "../../vendor/gridjs-6.2.0.mjs";

function group<T, K>(items: readonly T[], key: (item: T) => K) {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const id = key(item);
    groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  return groups;
}

const runCount = (rows: readonly Pick<Configuration, "runId">[]) =>
  new Set(rows.map((row) => row.runId)).size;
function rank<T extends { score: number | null }>(rows: T[], label: (row: T) => string) {
  rows.sort(
    (left, right) =>
      (right.score ?? 0) - (left.score ?? 0) || label(left).localeCompare(label(right)),
  );
}

/** Build rankings through the shared combination, model, and baseline scoring contract. */
export function summaryLeaderboards<T extends ScoreInput>(rows: readonly T[], baselineRows = rows) {
  const combinations = [
    ...group(scoredCombinations(rows), (item) => JSON.stringify([item.modelKey, item.harness])),
  ].flatMap(([_key, items]) => {
    const [first] = items;
    if (!first) return [];
    const sourceRows = items.flatMap((item) => item.sourceRows);
    return [
      {
        model: first.model,
        harness: first.harness,
        version: [...new Set(items.map((item) => item.version))].join(" / "),
        score: combinationScore(sourceRows),
        runs: runCount(sourceRows),
        sourceRows,
      },
    ];
  });
  rank(combinations, (row) => `${row.model}\t${row.harness}`);

  type Combination = (typeof combinations)[number];
  const summarize = (
    key: (row: Combination) => string,
    peer: (row: Combination) => string | null,
  ) =>
    [...group(combinations, key)].map(([name, items]) => {
      const sourceRows = items.flatMap((item) => item.sourceRows);
      return {
        name,
        score: modelScore(items),
        combinations: new Set(items.map(peer)).size,
        runs: runCount(sourceRows),
        sourceRows,
      };
    });
  const models = summarize(
    (item) => item.model,
    (item) => item.harness,
  );
  const ratings = baselineHarnessScores(baselineRows);
  const visibleHarnesses = new Set(rows.map((row) => row.harnessFamily));
  const harnesses = [...ratings.harnesses]
    .filter(([name]) => visibleHarnesses.has(name))
    .map(([name, rating]) => ({
      name,
      score: rating.score,
      delta: rating.delta,
      coverage: rating.coverage,
      combinations: rating.covered,
      runs: runCount(rating.rows),
      sourceRows: rating.rows,
    }));
  rank(models, (row) => row.name);
  rank(harnesses, (row) => row.name ?? "");
  return { models, harnesses, combinations };
}

const score = (value: number | null) => Number(((value ?? 0) * 100).toFixed(1));

/** Render the tabbed model, harness and combination rankings. */
export function createSummaryLeaderboards(
  openConfigurationDetails: (rows: Configuration[]) => void,
) {
  let grids: Grid[] = [];
  const tables: TableColumns = {
    models: [
      { id: "#", name: "#", sort: false, cell: (_row, index) => index + 1 },
      { id: "model", name: "Model", cell: (row) => row.name },
      { id: "score", name: "Score", cell: (row) => score(row.score) },
      { id: "combinations", name: "Harnesses", cell: (row) => row.combinations },
      { id: "runs", name: "Runs", cell: (row) => row.runs },
    ],
    harnesses: [
      { id: "#", name: "#", sort: false, cell: (_row, index) => index + 1 },
      { id: "harness", name: "Harness", cell: (row) => row.name },
      { id: "score", name: "Score", cell: (row) => score(row.score) },
      { id: "combinations", name: "Routes", cell: (row) => row.combinations },
      { id: "runs", name: "Runs", cell: (row) => row.runs },
    ],
    combinations: [
      { id: "#", name: "#", sort: false, cell: (_row, index) => index + 1 },
      { id: "model", name: "Model", cell: (row) => row.model },
      { id: "harness", name: "Harness", cell: (row) => row.harness },
      { id: "version", name: "Version", cell: (row) => row.version },
      { id: "score", name: "Score", cell: (row) => score(row.score) },
      { id: "runs", name: "Runs", cell: (row) => row.runs },
    ],
  };

  function select(name: string | undefined) {
    document.querySelectorAll<HTMLButtonElement>("[data-summary-tab]").forEach((button) => {
      const active = button.dataset.summaryTab === name;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
    });
    document.querySelectorAll<HTMLElement>("[data-summary-panel]").forEach((panel) => {
      panel.hidden = panel.dataset.summaryPanel !== name;
    });
  }

  document.querySelectorAll<HTMLButtonElement>("[data-summary-tab]").forEach((button) => {
    button.addEventListener("click", () => select(button.dataset.summaryTab));
  });

  return (rows: Configuration[], baselineRows = rows) => {
    grids.forEach((grid) => grid.destroy());
    grids = [];
    const rankings = summaryLeaderboards(rows, baselineRows);
    function renderRanking<T extends { sourceRows: Configuration[] }>(
      name: string,
      ranking: T[],
      columns: TableColumn<T>[],
    ) {
      const host = requiredHtml(`[data-summary-grid="${name}"]`);
      host.replaceChildren();
      grids.push(
        renderDataTable(host, ranking, columns, {
          className: "results-table summary-results-table",
          onCell: ({ cell, row }) =>
            h(
              "button",
              {
                type: "button",
                className: "cell-detail",
                title: "Open the full evidence behind this ranking",
                onClick: () => openConfigurationDetails(row.sourceRows),
              },
              String(cell),
            ),
        }),
      );
    }
    renderRanking("models", rankings.models, tables.models);
    renderRanking("harnesses", rankings.harnesses, tables.harnesses);
    renderRanking("combinations", rankings.combinations, tables.combinations);
    select(
      document.querySelector<HTMLButtonElement>('[data-summary-tab][aria-selected="true"]')?.dataset
        .summaryTab ?? "combinations",
    );
  };
}
