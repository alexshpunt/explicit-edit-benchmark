import type { Locator, Page, TestInfo } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { exampleRun, routeFixture } from "./visual-fixture.mts";

const matrix = (page: Page) => page.getByRole("region", { name: "Model route × harness" });
const details = (page: Page) => page.locator("#cell-details");
const results = (page: Page) => page.getByRole("region", { name: "Runs", exact: true });
const filters = (page: Page) => page.locator("#filter-all:popover-open");
const plot = (page: Page) => page.locator(".pareto-panel");
const leaderboardScreenshotStyle = fileURLToPath(
  new URL("./leaderboard-screenshot.css", import.meta.url),
);

async function expectDetailsScreenshot(dialog: Locator, name: string, testInfo: TestInfo) {
  // Hosted x64 CPUs disagree by up to ten pixels at the desktop dialog corners.
  const maxDiffPixels = testInfo.project.name.startsWith("desktop-") ? 12 : 0;
  await expect(dialog).toHaveScreenshot(name, { maxDiffPixels });
}

async function waitForStableScroll(target: Locator) {
  await expect
    .poll(
      () =>
        target.evaluate(async (element) => {
          const containers: Element[] = [];
          for (let node: Element | null = element; node; node = node.parentElement)
            containers.push(node);
          const offsets = () => [
            scrollX,
            scrollY,
            ...containers.flatMap((node) => [node.scrollLeft, node.scrollTop]),
          ];
          const before = offsets();
          const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
          await nextFrame();
          const first = offsets();
          await nextFrame();
          return offsets().every(
            (value, index) => value === before[index] && value === first[index],
          );
        }),
      { message: "Scroll offsets should remain unchanged for two frames" },
    )
    .toBe(true);
}

async function framePareto(page: Page, panel: Locator) {
  // Wait for the leaderboard above the chart to acquire its final height.
  const rankings = page.locator(".summary-leaderboards").getByRole("tabpanel");
  await expect(rankings.locator("tbody button").first()).toBeVisible();
  const toolbar = page.locator(".explorer-toolbar");
  const gap = 48; // Keep the sticky toolbar and its shadow above the chart crop.
  const top =
    (await toolbar.evaluate((element) => {
      if (!(element instanceof HTMLElement)) throw Error("Expected an HTML toolbar");
      return element.offsetHeight;
    })) + gap;
  await panel.evaluate((element, offset) => {
    window.scrollTo({
      top: scrollY + element.getBoundingClientRect().top - offset,
      behavior: "instant",
    });
  }, top);
  await waitForStableScroll(panel);
  await expect
    .poll(() => panel.evaluate((element) => Math.round(element.getBoundingClientRect().top)))
    .toBe(top);
}

async function expectParetoScreenshot(page: Page, panel: Locator, name: string) {
  // A mobile chart is taller than the viewport. An element screenshot scrolls it
  // again; a document-coordinate crop keeps the chosen scroll and focus state.
  await waitForStableScroll(panel);
  const clip = await panel.evaluate((element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const x = Math.floor(left + scrollX);
    const y = Math.floor(top + scrollY);
    return { x, y, width: Math.ceil(right + scrollX) - x, height: Math.ceil(bottom + scrollY) - y };
  });
  await expect(page).toHaveScreenshot(name, { fullPage: true, clip });
}

async function frameMatrix(page: Page, panel: Locator) {
  // Grid.js fills the table above the matrix asynchronously, after the snapshot is ready.
  const rankings = page.locator(".summary-leaderboards").getByRole("tabpanel");
  await expect(rankings.locator("tbody button").first()).toBeVisible();
  await page.mouse.move(0, 0);
  const offset = 72; // Leave the fixed navigation above the matrix title.
  await panel.evaluate((element, top) => {
    window.scrollTo({
      top: scrollY + element.getBoundingClientRect().top - top,
      behavior: "instant",
    });
  }, offset);
  await waitForStableScroll(panel);
  await expect
    .poll(() => panel.evaluate((element) => Math.round(element.getBoundingClientRect().top)))
    .toBe(offset);
  await expect(page.locator("#matrix-scrollbar")).toHaveClass(/is-pinned/);
}

async function openExplorer(page: Page, path = "/") {
  await page.goto(path);
  await page.addStyleTag({ content: ":root, * { scroll-behavior: auto !important; }" });
  await expect(page.locator("#loader")).toBeHidden();
  await expect(page.locator("#load-status")).toHaveAttribute("data-kind", "ready");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

test.beforeEach(async ({ page, baseURL }) => {
  await routeFixture(page, baseURL);
});

test("header, latest additions and footer", async ({ page }) => {
  await openExplorer(page);
  await expect(page.locator("#recent-runs")).toContainText(exampleRun);
  await expect(page.locator(".editorial-header")).toHaveScreenshot("header.png");
  await page.getByRole("button", { name: "View all", exact: true }).click();
  const additions = page.getByRole("dialog", { name: "All additions" });
  await expect(additions.getByRole("button", { name: exampleRun, exact: true })).toBeVisible();
  await expect(additions).toHaveScreenshot("additions-dialog.png");
  await additions.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("footer")).toHaveScreenshot("footer.png");
});

test("all three leaderboard tabs", async ({ page }) => {
  await openExplorer(page);
  const board = page.locator(".summary-leaderboards");
  const tabs: [string, string, string[]][] = [
    ["Model + harness", "combinations", ["#", "Model", "Harness", "Version", "Score", "Runs"]],
    ["Models", "models", ["#", "Model", "Score", "Harnesses", "Runs"]],
    ["Harnesses", "harnesses", ["#", "Harness", "Score", "Routes", "Runs"]],
  ];
  for (const [tab, file, labels] of tabs) {
    const button = board.getByRole("tab", { name: tab, exact: true });
    if (tab !== "Model + harness") await button.click();
    await expect(button).toHaveAttribute("aria-selected", "true");
    const panel = board.getByRole("tabpanel");
    await expect(panel.getByRole("gridcell").first()).toBeVisible();
    await expect(panel.locator(".gridjs-th-content")).toHaveText(labels);
    await expect(board).toHaveScreenshot(`leaderboard-${file}.png`, {
      stylePath: leaderboardScreenshotStyle,
    });

    // The screenshot style is gone. Check the real sticky headers while the rows scroll.
    const { before, after, rowMovement, scrollTop } = await panel.evaluate((element) => {
      const headers = [...element.querySelectorAll("th")];
      const row = element.querySelector("tbody tr");
      if (!row) throw Error("Expected a ranked row");
      const positions = () =>
        headers.map((header) => {
          const { left, top } = header.getBoundingClientRect();
          return { left, top, position: getComputedStyle(header).position };
        });
      const before = positions();
      const rowTop = row.getBoundingClientRect().top;
      element.scrollTop = element.clientHeight;
      const after = positions();
      const rowMovement = rowTop - row.getBoundingClientRect().top;
      const { scrollTop } = element;
      element.scrollTop = 0;
      return { before, after, rowMovement, scrollTop };
    });
    expect(scrollTop).toBeGreaterThan(0);
    expect(rowMovement).toBe(scrollTop);
    expect(before.map(({ position }) => position)).toEqual(labels.map(() => "sticky"));
    const leftEdges = before.map(({ left }) => left);
    expect(leftEdges).toEqual(leftEdges.toSorted((a, b) => a - b));
    expect(after).toEqual(before);
  }
});

test("matrix in ranked order, horizontally scrolled with its pinned scrollbar", async ({
  page,
}) => {
  await openExplorer(page);
  const region = matrix(page);
  await expect(region.locator("thead th").nth(1)).toContainText("baseline-agent");
  await frameMatrix(page, page.locator(".matrix-panel"));
  await expect(page).toHaveScreenshot("matrix-ranked.png");

  await region.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    window.scrollTo({
      top: scrollY + rect.top + rect.height / 2 - innerHeight / 2,
      behavior: "instant",
    });
  });
  const scrollbar = page.locator("#matrix-scrollbar");
  await expect(scrollbar).toHaveClass(/is-pinned/);
  const slider = page.getByRole("slider", { name: "Scroll matrix horizontally" });
  await waitForStableScroll(region);
  await slider.evaluate((input) => input.focus({ preventScroll: true }));
  await page.keyboard.press("End");
  await expect.poll(() => region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await expect(slider).toBeFocused();
  await waitForStableScroll(region);
  await expect(page).toHaveScreenshot("matrix-scrolled.png");
});

test("matrix disclosures, alternate metric and baseline filter", async ({ page }) => {
  await openExplorer(page);
  const panel = page.locator(".matrix-panel");
  await panel.getByText("How to read this matrix", { exact: true }).click();
  const guide = panel.locator("details");
  await expect(guide).toHaveAttribute("open", "");
  await guide.evaluate((element) =>
    element.scrollIntoView({ block: "center", behavior: "instant" }),
  );
  await waitForStableScroll(guide);
  await expect(guide).toHaveScreenshot("matrix-guide-open.png");
  await panel.getByText("How to read this matrix", { exact: true }).click();

  const atlas = panel.getByRole("button", {
    name: "Expand atlas provider × reasoning variants",
    exact: true,
  });
  await atlas.click();
  await expect(
    panel.getByRole("button", {
      name: "Collapse atlas provider × reasoning variants",
      exact: true,
    }),
  ).toBeVisible();
  await frameMatrix(page, panel);
  await expect(page).toHaveScreenshot("matrix-model-expanded.png");

  await panel.getByRole("button", { name: "Expand Others harnesses", exact: true }).click();
  await expect(
    panel.getByRole("button", { name: "Collapse Others harnesses", exact: true }),
  ).toBeVisible();
  const harnessTarget = panel.getByRole("button", { name: "Filter to terminal", exact: true });
  await harnessTarget.scrollIntoViewIfNeeded();
  await waitForStableScroll(harnessTarget);
  await expect(page).toHaveScreenshot("matrix-harness-group-expanded.png");

  await panel.getByRole("button", { name: "Expand pi-extensions harnesses", exact: true }).click();
  const extensionsTarget = panel.getByRole("button", { name: "Filter to pi-proof", exact: true });
  await extensionsTarget.scrollIntoViewIfNeeded();
  await waitForStableScroll(extensionsTarget);
  await expect(page).toHaveScreenshot("matrix-extensions-expanded.png");

  await panel.getByRole("button", { name: "Expand studio versions", exact: true }).click();
  await expect(
    panel.getByRole("button", { name: "Collapse studio versions", exact: true }),
  ).toBeVisible();
  const versionsTarget = panel.getByRole("button", { name: "studio 1", exact: true });
  await versionsTarget.scrollIntoViewIfNeeded();
  await waitForStableScroll(versionsTarget);
  await expect(page).toHaveScreenshot("matrix-versions-expanded.png");

  await panel.getByRole("checkbox", { name: "Baseline routes only" }).uncheck();
  await panel
    .getByRole("button", { name: "Expand ridge provider × reasoning variants", exact: true })
    .click();
  await expect(panel.getByRole("button", { name: "p / ridge · xhigh", exact: true })).toBeVisible();
  await panel.getByRole("combobox", { name: "Matrix metric" }).selectOption("avgCost");
  await expect(panel.locator("#matrix-scale-label")).toHaveText("Average cost");
  await frameMatrix(page, panel);
  await expect(page).toHaveScreenshot("matrix-all-routes-cost.png");
});

test("Pareto axes, hover and keyboard focus", async ({ page }) => {
  await openExplorer(page);
  const panel = plot(page);
  await expect(panel.locator(".pareto-frontier-point").first()).toBeVisible();
  await framePareto(page, panel);
  await expectParetoScreenshot(page, panel, "pareto-price.png");
  const point = panel.getByRole("button", {
    name: /^p \/ atlas · high · studio.*Repeated full runs/,
  });
  const tooltip = panel.locator("#pareto-tip");
  await point.hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("studio");
  await expectParetoScreenshot(page, panel, "pareto-hover.png");

  await page.mouse.move(0, 0);
  await panel.getByRole("combobox", { name: "Pareto horizontal axis" }).selectOption("tokens");
  await expect(point).toHaveAccessibleName(/full-run tokens/);
  await framePareto(page, panel);
  await point.evaluate((mark) => mark.focus({ preventScroll: true }));
  await expect(point).toBeFocused();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("tokens");
  await expectParetoScreenshot(page, panel, "pareto-tokens-focus.png");
});

test("comparison selection, task families and tools", async ({ page }, testInfo) => {
  await openExplorer(page, "/?reasoning=high");
  const region = matrix(page);
  await region.getByRole("button", { name: /^p \/ atlas · high\. baseline-agent@1\./ }).click();
  await region.getByRole("button", { name: /^p \/ atlas · high\. studio@2\./ }).click();
  const selection = page.getByRole("region", { name: "Selected comparison" });
  await expect(selection.locator("#task-families .selection-model")).toHaveCount(2);
  await expect(selection.locator("#tool-usage tbody")).toContainText("read");
  await page.mouse.move(0, 0);
  await expect(selection).toHaveScreenshot("comparison.png");
  const dialog = details(page);
  await selection.getByRole("button", { name: "Replace all", exact: true }).click();
  await expect(
    dialog.getByRole("heading", { name: "Task family: Replace all", exact: true }),
  ).toBeVisible();
  await expectDetailsScreenshot(dialog, "task-family-details.png", testInfo);
  await dialog.getByRole("button", { name: "replace-all-task-1", exact: true }).click();
  await expect(
    dialog.getByRole("heading", { name: "Task: replace-all-task-1", exact: true }),
  ).toBeVisible();
  await expectDetailsScreenshot(dialog, "task-details.png", testInfo);
  await dialog.getByRole("button", { name: "Close details" }).click();

  await selection.getByRole("button", { name: "read", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Tool: read", exact: true })).toBeVisible();
  await expectDetailsScreenshot(dialog, "tool-details.png", testInfo);
});

test("filter categories, applied chip and filtered matrix", async ({ page }) => {
  await openExplorer(page);
  const button = page.getByRole("button", { name: "Filter results" });
  await button.click();
  const menu = filters(page);
  await expect(menu).toBeVisible();
  await expect(menu).toHaveScreenshot("filters-open.png");
  await menu.getByRole("button", { name: /^Thinking/ }).click();
  const low = menu.getByRole("checkbox", { name: "low", exact: true });
  await low.check();
  await expect(low).toBeChecked();
  await expect(menu).toHaveScreenshot("filters-selected.png");
  await page.keyboard.press("Escape");
  const active = page.locator(".explorer-toolbar");
  await expect(active).toContainText("low");
  await expect(active).toHaveScreenshot("filters-applied.png");
  await expect(
    matrix(page).locator(".matrix-header-label", { hasText: "p / atlas · low" }),
  ).toBeVisible();
  await expect(page.locator(".matrix-panel")).toHaveScreenshot("matrix-filtered.png");
});

test("runs table, column settings, sorting and numeric range filter", async ({ page }) => {
  await openExplorer(page);
  const runs = results(page);
  const scoreColumn = runs.locator('thead th[data-column-id="score"]');
  const scoreValues = runs.locator('tbody td[data-column-id="score"]');
  await expect(scoreValues.first()).toBeVisible();
  await expect(runs).toHaveScreenshot("runs.png");
  await runs.getByText("Columns", { exact: true }).click();
  await expect(runs.locator("#column-settings")).toHaveAttribute("open", "");
  await expect(page).toHaveScreenshot("run-columns-open.png");
  await runs.getByText("Columns", { exact: true }).click();

  await scoreColumn.press("Enter");
  await expect(scoreColumn.locator(".gridjs-sort-asc")).toBeVisible();
  await expect(scoreValues.first()).toHaveText("0");
  await expect(runs).toHaveScreenshot("runs-sorted.png");
  await runs.getByRole("button", { name: "Filter by Score range" }).click();
  const range = page.locator("#range-filter:popover-open");
  await range.getByLabel("Minimum", { exact: true }).fill("70");
  await range.getByLabel("Maximum", { exact: true }).fill("90");
  await expect(range.getByLabel("Maximum", { exact: true })).toBeFocused();
  await waitForStableScroll(range);
  await expect(page).toHaveScreenshot("range-filter-open.png");
  await range.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(range).toBeHidden();
  await expect(runs.getByRole("button", { name: "Remove Score range filter" })).toBeVisible();
  await expect(runs).toHaveScreenshot("range-filter-applied.png");
  await runs.getByText("How to read this table", { exact: true }).click();
  await expect(runs.locator(".table-guide")).toHaveAttribute("open", "");
  await expect(runs.locator(".table-guide")).toHaveScreenshot("runs-guide-open.png");
});

test("community cards and contributor evidence", async ({ page }) => {
  await openExplorer(page);
  const community = page.locator("#community-dialog");
  for (const card of ["participate", "method", "news", "cost", "time", "contributors"]) {
    await page.locator(`[data-community-card="${card}"]`).click();
    await expect(community).toBeVisible();
    await expect(community.locator("[data-community-panel]:visible")).toHaveCount(1);
    await expect(community).toHaveScreenshot(`community-${card}.png`);
    if (card !== "contributors")
      await community.getByRole("button", { name: "Close", exact: true }).click();
  }
  await community
    .locator("#community-contributors li", { hasText: "@sample-author" })
    .getByRole("button")
    .click();
  const contributed = page
    .getByRole("dialog")
    .filter({ has: page.getByRole("heading", { name: "Runs contributed by @sample-author" }) });
  await expect(contributed.getByRole("button", { name: exampleRun, exact: true })).toBeVisible();
  await expect(contributed).toHaveScreenshot("community-contributor-runs.png");
});

test("model run history, expanded series and verified run details", async ({ page }, testInfo) => {
  await openExplorer(page, "/?reasoning=high");
  await page.getByRole("tab", { name: "Models", exact: true }).click();
  await page
    .getByRole("tabpanel")
    .getByRole("button", { name: "atlas · high", exact: true })
    .click();
  const dialog = details(page);
  const history = dialog.locator(".configuration-history");
  await expect(history.getByRole("group", { name: "Published score history" })).toBeVisible();
  await expectDetailsScreenshot(dialog, "model-details.png", testInfo);

  const studio = history.locator('.history-runs[data-series-label="p / atlas · high · studio"]');
  await history.getByRole("button", { name: "p / atlas · high · studio", exact: true }).click();
  await expect(studio).toHaveAttribute("open", "");
  const run = studio.getByRole("button", { name: new RegExp(`${exampleRun}$`) });
  await run.scrollIntoViewIfNeeded();
  await waitForStableScroll(run);
  await expectDetailsScreenshot(dialog, "run-history-expanded.png", testInfo);
  await run.click();
  await expect(
    dialog.getByRole("heading", { name: `Run: ${exampleRun}`, exact: true }),
  ).toBeVisible();
  const evidence = dialog.getByRole("heading", { name: "Verified run evidence", exact: true });
  await expect(evidence).toBeVisible();
  await expectDetailsScreenshot(dialog, "run-details.png", testInfo);
  const tools = dialog.getByText("read (10), replace (4)", { exact: true });
  await tools.evaluate((label) => label.scrollIntoView({ block: "end", behavior: "instant" }));
  await expect(tools).toBeInViewport();
  await waitForStableScroll(tools);
  await expectDetailsScreenshot(dialog, "run-details-evidence.png", testInfo);
});

test("run table metric details and distribution", async ({ page }, testInfo) => {
  await openExplorer(page, "/?reasoning=high");
  await results(page).locator('tbody td[data-column-id="totalCost($)"] button').first().click();
  const dialog = details(page);
  await expect(dialog.locator(".distribution-track")).toBeVisible();
  await expectDetailsScreenshot(dialog, "metric-details.png", testInfo);
});

test("no matching configurations", async ({ page }) => {
  await openExplorer(page, "/?filter.model=no-matching-model");
  await expect(plot(page).locator(".pareto-point")).toHaveCount(0);
  await expect(plot(page)).toHaveScreenshot("pareto-empty.png");
  await expect(results(page).getByRole("alert")).toBeVisible();
  await expect(results(page)).toHaveScreenshot("runs-empty.png");
});

test("initial loading and failed snapshot", async ({ page }) => {
  let release: () => void = () => {
    throw Error("Snapshot route was not initialized");
  };
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/snapshot-manifest.json", async (route) => {
    await pending;
    await route.fulfill({ status: 503 });
  });
  await page.goto("/");
  try {
    await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "5");
    await expect(page).toHaveScreenshot("snapshot-loading.png");
  } finally {
    release();
  }
  const error = page.getByRole("region", { name: "Dataset error" });
  await expect(error).toBeVisible();
  await expect(error).toHaveScreenshot("snapshot-error.png");
});
