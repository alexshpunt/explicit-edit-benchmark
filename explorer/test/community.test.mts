import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { present } from "./support/explorer-fixtures.mts";
import { communityOverview, typicalRange } from "../views/community/community.mts";

const row = (modelFamily: string, runId: string, cost = 1, duration = 600) => ({
  modelFamily,
  provider: "p",
  runId,
  harnessFamily: "h",
  harnessVersion: "1",
  thinking: "low",
  fullBenchmark: true,
  score: 0.9,
  observations: 10,
  cost: { observations: 10, total: cost },
  duration: { observations: 10, total: duration },
});

class CommunityNode extends EventTarget {
  readonly dataset: Record<string, string> = {};
  hidden = true;
  textContent = "";
  title = "";
  replaceChildren() {}
}

class CommunityDialog extends CommunityNode {
  open = false;
  scrollTop = 99;
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
}

function installDocument(
  t: TestContext,
  document: {
    querySelector: (selector: string) => CommunityNode;
    querySelectorAll?: (selector: string) => CommunityNode[];
  },
) {
  const keys = ["document", "HTMLElement", "HTMLDialogElement"] as const;
  const previous = keys.map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: document },
    HTMLElement: { configurable: true, value: CommunityNode },
    HTMLDialogElement: { configurable: true, value: CommunityDialog },
  });
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
}

void test("header card links show one relevant panel without rebuilding contributor evidence", async (t) => {
  const { installCommunityCards } = await import("../views/community/community.mts");
  const keys = ["participate", "contributors", "cost", "time", "method", "news"];
  const panels = ["participate", "contributors", "measurements", "method", "news"].map((key) => {
    const panel = new CommunityNode();
    panel.dataset.communityPanel = key;
    return panel;
  });
  const title = new CommunityNode();
  const dialog = new CommunityDialog();
  const close = new CommunityNode();
  const buttons = keys.map((key) => {
    const button = new CommunityNode();
    button.dataset.communityCard = key;
    return button;
  });
  installDocument(t, {
    querySelector: (selector) =>
      selector === "#community-dialog"
        ? dialog
        : selector === "#community-card-title"
          ? title
          : close,
    querySelectorAll: (selector) => (selector === "[data-community-panel]" ? panels : buttons),
  });
  installCommunityCards();
  for (const [index, key] of keys.entries()) {
    present(buttons[index]).dispatchEvent(new Event("click"));
    assert.equal(dialog.open, true);
    assert.equal(dialog.scrollTop, 0);
    const expected = ["cost", "time"].includes(key) ? "measurements" : key;
    assert.deepEqual(
      panels.filter((panel) => !panel.hidden).map((panel) => panel.dataset.communityPanel),
      [expected],
    );
    close.dispatchEvent(new Event("click"));
    assert.equal(dialog.open, false);
  }
});
void test("time estimate uses concurrency ten and keeps the measured sum and caveat", async (t) => {
  const { renderCommunity } = await import("../views/community/community.mts");
  const nodes = new Map<string, CommunityNode>();
  installDocument(t, {
    querySelector: (selector) => {
      const node = nodes.get(selector) ?? new CommunityNode();
      nodes.set(selector, node);
      return node;
    },
  });
  renderCommunity({ index: { runs: [] }, runRows: { all: [row("r", "m", 1, 5880)] } }, () => {});
  assert.match(present(nodes.get("#community-time")).textContent, /≈10 min typical/);
  assert.match(present(nodes.get("#community-summed-time")).textContent, /98 min median/);
  assert.match(present(nodes.get("#community-samples")).textContent, /concurrency 10/);
  assert.match(present(nodes.get("#community-samples")).textContent, /not measured elapsed time/);
  assert.match(present(nodes.get("#community-cost")).textContent, /\$1.00 typical/);
});
void test("typical ranges exclude invalid and zero totals and use P10–P90, not extremes", () => {
  assert.deepEqual(typicalRange([0, null, NaN, -1, 1, 2, 3, 4, 100]), {
    median: 3,
    low: 1.4,
    high: 61.60000000000001,
    count: 5,
  });
  assert.equal(typicalRange([0, NaN]), null);
});

void test("multi-model batches count separately; duplicates and partial results do not inflate contributions", () => {
  const rows = [
    row("a", "batch"),
    row("b", "batch", 2),
    row("c", "other", 3),
    { ...row("partial", "batch"), fullBenchmark: false },
  ];
  rows.push({ ...present(rows[0]) });
  const snapshot = {
    runRows: { all: rows },
    index: {
      runs: [
        {
          runId: "batch",
          submissionId: "s1",
          submittedBy: { accountId: "alex", profileUrl: "https://github.com/alex" },
        },
        { runId: "other", submissionId: "s2", submittedBy: { accountId: "bea" } },
      ],
    },
  };
  const result = communityOverview(snapshot);
  assert.deepEqual(
    result.contributors.map((person) => [person.name, person.results, person.submissions.size]),
    [
      ["alex", 2, 1],
      ["bea", 1, 1],
    ],
  );
  assert.equal(present(result.cost).count, 3);
  assert.equal(present(result.cost).median, 2);
});

void test("cost and duration require independent complete measurement and keep separate sample counts", () => {
  const incomplete = row("a", "r");
  incomplete.cost.observations = 9;
  const snapshot = {
    runRows: { all: [incomplete, row("b", "r", 0, 0), row("c", "r", 2, 1200)] },
    index: { runs: [{ runId: "r" }] },
  };
  const result = communityOverview(snapshot);
  assert.equal(present(result.cost).count, 1);
  assert.equal(present(result.duration).count, 2);
  assert.deepEqual(result.contributors, []);
});
