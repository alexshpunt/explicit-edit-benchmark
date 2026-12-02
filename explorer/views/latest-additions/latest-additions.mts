import type { AcceptedRun, OpenRun, Snapshot } from "../../types.mts";
import { renderDataTable, type TableColumn } from "../../modules/data-table.mts";
import { modelRouteLabel } from "../../modules/identity.mts";
import { requiredElement, requiredHtml } from "../../modules/dom.mts";
import { h, type Grid } from "../../vendor/gridjs-6.2.0.mjs";

type Profile = Snapshot["profiles"][number];
const addedDate = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

export function createLatestAdditions(currentSearch: () => string, openRun: OpenRun) {
  let snapshot: Snapshot | null = null;
  let profiles = new Map<string, Profile>();
  const dialog = requiredElement("#additions-dialog", HTMLDialogElement);

  /** Show five to eight additions, fitting the desktop intro without padding out the header. */
  function fitRecentRuns() {
    const items = [...requiredHtml("#recent-runs").querySelectorAll<HTMLLIElement>(":scope > li")];
    items.forEach((item) => {
      item.hidden = false;
    });
    let count = Math.min(5, items.length);
    const last = items.at(-1);
    if (window.matchMedia("(min-width: 901px)").matches && last) {
      const card = requiredHtml(".editorial-data");
      const budget = requiredHtml(".editorial-intro").getBoundingClientRect().height;
      const bottomPadding =
        card.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
      for (let index = 5; index < items.length; index++) {
        const item = items[index];
        if (
          !item ||
          item.getBoundingClientRect().bottom - card.getBoundingClientRect().top + bottomPadding >
            budget
        )
          break;
        count = index + 1;
      }
    }
    items.forEach((item, index) => {
      item.hidden = index >= count;
    });
  }
  const recentRunsObserver = new ResizeObserver(fitRecentRuns);
  recentRunsObserver.observe(requiredHtml(".editorial-intro"));
  window.addEventListener("resize", fitRecentRuns);
  void document.fonts.ready.then(fitRecentRuns);

  function render(next: Snapshot) {
    snapshot = next;
    profiles = new Map();
    for (const profile of next.profiles) {
      if (!profiles.has(profile.runId)) profiles.set(profile.runId, profile);
    }
    const list = requiredHtml("#recent-runs");
    list.replaceChildren(
      ...next.recentRuns.map((run) => {
        const profile = profiles.get(run.runId);
        const item = document.createElement("li");
        const link = document.createElement("a");
        const url = new URL(currentSearch() || location.pathname, location.href);
        url.searchParams.set("card", `run:${run.runId}`);
        link.href = url.href;
        const score = document.createElement("strong");
        score.className = "recent-score";
        score.textContent = run.score == null ? "—" : (run.score * 100).toFixed(1);
        score.title =
          run.score == null ? "No full-run score" : "Median score of full configurations";
        const firstDivider = document.createElement("span");
        firstDivider.className = "recent-divider";
        firstDivider.setAttribute("aria-hidden", "true");
        const date = document.createElement("time");
        date.dateTime = run.acceptedAt ?? "";
        date.textContent = addedDate.format(new Date(run.acceptedAt ?? 0));
        date.title = `Added to the dataset ${run.acceptedAt}`;
        const secondDivider = firstDivider.cloneNode();
        const label = document.createElement("span");
        const name = document.createElement("strong");
        name.textContent = profile
          ? `${modelRouteLabel(profile)} · ${profile.harnessFamily ?? profile.harnessId ?? "Harness"}`
          : run.runId;
        const id = document.createElement("small");
        id.textContent = run.runId;
        if (run.submittedBy?.accountId) id.textContent += ` · by @${run.submittedBy.accountId}`;
        link.title = `${name.textContent} · ${run.runId}`;
        label.className = "recent-identity";
        label.append(name, id);
        const arrow = document.createElement("span");
        arrow.setAttribute("aria-hidden", "true");
        arrow.textContent = "↗";
        link.append(score, firstDivider, date, secondDivider, label, arrow);
        link.addEventListener("click", (event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          openRun(run.runId);
        });
        item.append(link);
        return item;
      }),
    );
    fitRecentRuns();
  }

  let additionsGrid: Grid | undefined;
  function renderAllAdditions() {
    if (!snapshot) return;
    const rows = snapshot.acceptedRuns.map((run) => ({
      ...run,
      profile: profiles.get(run.runId),
    }));
    const columns: TableColumn<AcceptedRun & { profile?: Profile }>[] = [
      {
        id: "dateAdded",
        name: "Date added",
        sort: false,
        cell: (row) => addedDate.format(new Date(row.acceptedAt ?? 0)),
      },
      {
        id: "score",
        name: "Score",
        sort: false,
        cell: (row) => (row.score == null ? "—" : Number((row.score * 100).toFixed(1))),
      },
      {
        id: "model",
        name: "Provider / model",
        sort: false,
        cell: (row) => modelRouteLabel(row.profile ?? {}),
      },
      {
        id: "agent",
        name: "Agent / harness",
        sort: false,
        cell: (row) =>
          `${row.profile?.agentFamily ?? "Agent"} / ${row.profile?.harnessFamily ?? row.profile?.harnessId ?? "Harness"}`,
      },
      { id: "run", name: "Run", sort: false, cell: (row) => row.runId },
    ];
    additionsGrid?.destroy();
    const host = requiredHtml("#additions-grid");
    host.replaceChildren();
    additionsGrid = renderDataTable(host, rows, columns, {
      className: "results-table",
      onCell: ({ cell, row }) =>
        h(
          "button",
          {
            type: "button",
            className: "cell-detail",
            title: `Open ${row.runId}`,
            onClick: () => {
              dialog.close();
              openRun(row.runId);
            },
          },
          String(cell),
        ),
    });
  }

  requiredHtml("#view-all-additions").addEventListener("click", () => {
    renderAllAdditions();
    dialog.showModal();
  });
  requiredHtml("#close-additions").addEventListener("click", () => dialog.close());

  return { render };
}
