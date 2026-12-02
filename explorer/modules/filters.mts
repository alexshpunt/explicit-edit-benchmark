import type { Configuration, ExplorerState, SelectedValues, SyncUrl } from "../types.mts";
import { popoverPosition, requiredHtml } from "./dom.mts";

interface Option {
  value: string;
  label: string;
  count: number;
}
interface OptionEntry {
  value?: string | null;
  label?: string | null;
  configuration?: string;
}
interface FilterActions {
  FILTER_LABELS: Readonly<Record<string, string>>;
  selectedValues: SelectedValues;
  render: () => void;
  syncUrl: SyncUrl;
  renderGroupOptions: () => HTMLElement;
}

import { canonicalModelFamily, modelReasoning } from "./identity.mts";
import { taskFamily } from "./observation-filters.mts";

/** Create the global filter menu and position filter popovers. */
export function createFilters(
  state: ExplorerState,
  { FILTER_LABELS, selectedValues, render, syncUrl, renderGroupOptions }: FilterActions,
) {
  function renderActiveFilters() {
    const host = requiredHtml("#active-filters");
    host.replaceChildren();
    for (const [name, values] of state.filters) {
      for (const value of values) {
        const chip = document.createElement("span");
        chip.className = "active-filter";
        const key = document.createElement("b");
        key.textContent = FILTER_LABELS[name] ?? name;
        const label = document.createElement("span");
        label.textContent = value;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "×";
        remove.setAttribute("aria-label", "Remove " + name + " filter " + value);
        remove.addEventListener("click", () => {
          selectedValues(name).delete(value);
          state.selected.clear();
          render();
          syncUrl();
        });
        chip.append(key, label, remove);
        host.append(chip);
      }
    }
  }
  function filterOption(parent: HTMLElement, filterName: string, item: Option) {
    const selected = selectedValues(filterName);
    const option = document.createElement("label");
    option.className = "filter-value";
    const check = document.createElement("input");
    check.className = "filter-value-check";
    check.type = "checkbox";
    check.checked = selected.has(item.value);
    check.setAttribute("aria-label", item.label);
    const label = document.createElement("span");
    label.className = "filter-value-label";
    label.textContent = item.label;
    const count = document.createElement("span");
    count.className = "filter-value-count";
    count.textContent = String(item.count);
    option.append(check, label, count);
    check.addEventListener("change", () => {
      if (check.checked) selected.add(item.value);
      else selected.delete(item.value);
      state.selected.clear();
      render();
      syncUrl();
    });
    parent.append(option);
  }
  function uniqueOptions(entries: OptionEntry[]): Option[] {
    const options = new Map<
      string,
      { value: string; label: string; configurations: Set<string | undefined> }
    >();
    for (const entry of entries) {
      const { value, label, configuration } = entry;
      if (value == null || label == null) continue;
      const current = options.get(value);
      if (current) current.configurations.add(configuration);
      else options.set(value, { value, label, configurations: new Set([configuration]) });
    }
    return [...options.values()]
      .map(({ value, label, configurations }) => ({ value, label, count: configurations.size }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }
  function buildFilterMenus(rows: Configuration[]) {
    const allowedConfigurations = new Set(rows.flatMap((row) => row.configurationHashes));
    const allowedRuns = new Set(rows.flatMap((row) => row.runIds));
    const profiles = state.profiles.filter(
      (profile) =>
        profile.configurationHash !== undefined &&
        allowedConfigurations.has(profile.configurationHash),
    );
    const runs = (state.index?.runs ?? []).filter((run) => allowedRuns.has(run.runId));
    const categories = [
      {
        key: "model",
        label: "Model",
        options: uniqueOptions(
          profiles.map((profile) => ({
            value: canonicalModelFamily(profile.modelFamily),
            label: canonicalModelFamily(profile.modelFamily),
            configuration: profile.configurationHash,
          })),
        ),
      },
      {
        key: "agent",
        label: "Agent",
        options: uniqueOptions(
          profiles.map((profile) => ({
            value: profile.agentFamily,
            label: profile.agentFamily,
            configuration: profile.configurationHash,
          })),
        ),
      },
      {
        key: "harness",
        label: "Harness",
        options: uniqueOptions(
          profiles.map((profile) => ({
            value: profile.harnessFamily,
            label: profile.harnessFamily,
            configuration: profile.configurationHash,
          })),
        ),
      },
      {
        key: "harnessVersion",
        label: "Harness version",
        options: uniqueOptions(
          profiles.flatMap((profile) =>
            profile.harnessVersion
              ? [
                  {
                    value: `${profile.harnessFamily}\t${profile.harnessVersion}`,
                    label: `${profile.harnessFamily} · ${profile.harnessVersion}`,
                    configuration: profile.configurationHash,
                  },
                ]
              : [],
          ),
        ),
      },
      {
        key: "reasoning",
        label: "Thinking",
        options: uniqueOptions(
          profiles.map((profile) => ({
            value: modelReasoning(profile),
            label: modelReasoning(profile),
            configuration: profile.configurationHash,
          })),
        ),
      },
      {
        key: "benchmark",
        label: "Benchmark",
        options: uniqueOptions(
          runs.map((run) => {
            const value = run.definitions?.benchmark?.id ?? run.contract;
            return { value, label: value, configuration: run.runId };
          }),
        ),
      },
      {
        key: "taskFamily",
        label: "Task family",
        options: uniqueOptions(
          state.trials
            .filter((trial) => allowedRuns.has(trial.runId))
            .map((trial) => ({
              value: taskFamily(trial.taskId),
              label: taskFamily(trial.taskId),
              configuration: trial.taskId,
            })),
        ),
      },
    ];
    const panel = requiredHtml("#filter-all");
    panel.replaceChildren();
    const active = categories.find((category) => category.key === state.filterCategory);
    // One panel at a time: the value list replaces the category list, so the
    // popover never needs to grow wider than the viewport.
    if (active) {
      const back = document.createElement("button");
      back.type = "button";
      back.className = "filter-back";
      back.textContent = `‹ ${active.label}`;
      back.addEventListener("click", () => {
        state.filterCategory = null;
        buildFilterMenus(rows);
      });
      const submenu = document.createElement("div");
      submenu.className = "filter-submenu";
      submenu.setAttribute("role", "menu");
      for (const item of active.options) filterOption(submenu, active.key, item);
      panel.append(back, submenu);
    } else {
      const categoryMenu = document.createElement("div");
      categoryMenu.className = "filter-categories";
      for (const category of categories) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "filter-category";
        const count = selectedValues(category.key).size;
        const label = document.createElement("span");
        label.textContent = category.label;
        const detail = document.createElement("span");
        detail.textContent = count ? `${count}  ›` : "›";
        button.append(label, detail);
        button.addEventListener("click", () => {
          state.filterCategory = category.key;
          buildFilterMenus(rows);
        });
        categoryMenu.append(button);
      }
      panel.append(categoryMenu);
    }
    panel.prepend(renderGroupOptions());
    repositionFilterPopover();
  }
  let filterPopoverTrigger: HTMLElement | null = null;
  let filterPopoverMenu: HTMLElement | null = null;
  let filterPopoverColumn: string | null = null;

  /**
   * Grid.js recreates header buttons on every table render, so the anchor is
   * resolved from the column id again instead of a stale element.
   */
  function popoverAnchor() {
    if (!filterPopoverColumn) return filterPopoverTrigger;
    return document.querySelector<HTMLElement>(
      `.gridjs-th[data-column-id="${filterPopoverColumn}"] .column-filter`,
    );
  }

  /** Anchor the open popover under its trigger, kept inside the viewport. */
  function repositionFilterPopover() {
    const menu = filterPopoverMenu;
    if (!menu?.matches(":popover-open")) return;
    const anchor = popoverAnchor();
    // A detached anchor has a zero rect, which would throw the menu into a corner.
    if (!anchor?.isConnected) return;
    menu.style.maxHeight = `${Math.max(120, Math.min(560, innerHeight - 24))}px`;
    const box = menu.getBoundingClientRect();
    const position = popoverPosition(
      anchor.getBoundingClientRect(),
      { width: innerWidth, height: innerHeight },
      { width: box.width, height: box.height },
    );
    menu.style.left = `${position.left}px`;
    menu.style.top = `${position.top}px`;
  }

  function placeFilterPopover(
    button: HTMLElement,
    menu: HTMLElement,
    column: string | null = null,
  ) {
    filterPopoverTrigger = button;
    filterPopoverMenu = menu;
    filterPopoverColumn = column;
  }

  for (const button of document.querySelectorAll<HTMLButtonElement>(".filter-button")) {
    button.addEventListener("click", () => {
      placeFilterPopover(button, requiredHtml("#filter-all"));
      state.filterCategory = null;
      buildFilterMenus(state.allRows);
      requestAnimationFrame(repositionFilterPopover);
    });
  }

  function openFilterCategory(name: string | null, menu: HTMLElement) {
    state.filterCategory = name;
    buildFilterMenus(state.allRows);
    menu.showPopover();
    repositionFilterPopover();
  }

  return {
    openFilterCategory,
    renderActiveFilters,
    buildFilterMenus,
    repositionFilterPopover,
    placeFilterPopover,
  };
}
