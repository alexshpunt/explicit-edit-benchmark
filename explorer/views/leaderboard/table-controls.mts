import type { Configuration, ExplorerState, SelectedValues } from "../../types.mts";
import type { LeaderboardColumn } from "./leaderboard.mts";
import { requiredElement, requiredHtml } from "../../modules/dom.mts";
import { formatNumber } from "../../modules/display-format.mts";

interface TableActions {
  selectedValues: SelectedValues;
  render: () => void;
  COLUMN_BY_ID: ReadonlyMap<string, LeaderboardColumn>;
  clearColumnDropIndicators: () => void;
  showColumnDropIndicator: (element: Element, after: boolean) => void;
  moveLeaderboardColumn: (source: string, target: string, after: boolean) => void;
  applyLeaderboardColumnLayout: () => void;
  addOverflowTitles: (host: HTMLElement) => void;
  placeFilterPopover: (button: HTMLElement, menu: HTMLElement, column: string) => void;
  repositionFilterPopover: () => void;
  openFilterCategory: (name: string | null, menu: HTMLElement) => void;
}

export function installTableControls(
  state: ExplorerState,
  {
    selectedValues,
    render,
    COLUMN_BY_ID,
    clearColumnDropIndicators,
    showColumnDropIndicator,
    moveLeaderboardColumn,
    applyLeaderboardColumnLayout,
    addOverflowTitles,
    placeFilterPopover,
    repositionFilterPopover,
    openFilterCategory,
  }: TableActions,
) {
  /**
   * Add the filter button Grid.js does not render. Grid.js builds headers
   * asynchronously, so a mutation observer re-checks whenever they change.
   */
  let leaderboardTableFrame: number | null = null;
  function ensureLeaderboardTable() {
    if (leaderboardTableFrame != null) return;
    leaderboardTableFrame = requestAnimationFrame(() => {
      leaderboardTableFrame = null;
      const host = document.querySelector<HTMLElement>("#results-grid");
      if (!host) return;
      if (host.querySelector(".gridjs-th:not([data-header-controls])")) addHeaderControls(host);
      applyLeaderboardColumnLayout();
      addOverflowTitles(host);
    });
  }

  function addHeaderDrag(th: HTMLTableCellElement, column: LeaderboardColumn) {
    if (th.dataset.columnDrag) return;
    th.dataset.columnDrag = "true";
    th.draggable = true;
    th.addEventListener("dragstart", (event) => {
      clearColumnDropIndicators();
      th.classList.add("column-dragging");
      if (!event.dataTransfer) return;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", column.id);
    });
    th.addEventListener("dragend", () => {
      th.classList.remove("column-dragging");
      clearColumnDropIndicators();
    });
    th.addEventListener("dragover", (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      const source = document.querySelector<HTMLTableCellElement>(".gridjs-th.column-dragging")
        ?.dataset.columnId;
      if (source === column.id) {
        clearColumnDropIndicators();
        return;
      }
      const after = event.clientX > th.getBoundingClientRect().left + th.offsetWidth / 2;
      showColumnDropIndicator(th, after);
    });
    th.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const after = th.classList.contains("column-drop-after");
      const sourceId = event.dataTransfer?.getData("text/plain") ?? "";
      clearColumnDropIndicators();
      moveLeaderboardColumn(sourceId, column.id, after);
    });
  }

  function addHeaderControls(host: HTMLElement) {
    for (const th of host.querySelectorAll<HTMLTableCellElement>(".gridjs-th")) {
      const column = COLUMN_BY_ID.get(th.dataset.columnId ?? "");
      if (!column) continue;
      th.dataset.headerControls = "true";
      th.title = column.tooltip;
      addHeaderDrag(th, column);
      if (!column.range && !column.detail.filter) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "column-filter";
      button.title = column.range ? `Filter by ${column.name} range` : `Filter by ${column.name}`;
      button.setAttribute("aria-label", button.title);
      button.classList.toggle("column-filter-active", isColumnFiltered(column));
      const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      icon.setAttribute("viewBox", "0 0 24 24");
      icon.setAttribute("aria-hidden", "true");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", "M4 6h16M7 12h10M10 18h4");
      icon.append(path);
      button.append(icon);
      button.addEventListener("click", (event) => {
        // The header itself toggles sorting, so the button stops the event.
        event.stopPropagation();
        event.preventDefault();
        openColumnFilter(button, column);
      });
      button.addEventListener("keydown", (event) => event.stopPropagation());
      th.append(button);
    }
  }

  function isColumnFiltered(column: LeaderboardColumn) {
    if (column.range) return state.rangeFilters.has(column.id);
    const name = column.detail.filter?.name;
    return name !== undefined && selectedValues(name).size > 0;
  }

  /** Open the shared filter menu drilled into one column, or its range popover. */
  function openColumnFilter(button: HTMLButtonElement, column: LeaderboardColumn) {
    const menu = requiredHtml(column.range ? "#range-filter" : "#filter-all");
    // The anchor is registered before anything renders, so every later
    // reposition already knows which header to follow.
    placeFilterPopover(button, menu, column.id);
    if (!column.range) {
      openFilterCategory(column.detail.filter?.name ?? null, menu);
      return;
    }
    state.rangeColumn = column.id;
    const current = state.rangeFilters.get(column.id);
    requiredHtml("#range-filter-title").textContent = `Filter by ${column.name}`;
    requiredElement("#range-filter-min", HTMLInputElement).value = String(current?.min ?? "");
    requiredElement("#range-filter-max", HTMLInputElement).value = String(current?.max ?? "");
    menu.showPopover();
    repositionFilterPopover();
  }

  /** Read a numeric input, treating an empty field as no bound. */
  function rangeBound(selector: string) {
    const raw = requiredElement(selector, HTMLInputElement).value.trim();
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  /** Numeric range filters narrow the table only, as chosen for this view. */
  function matchesRanges(row: Configuration) {
    for (const [id, range] of state.rangeFilters) {
      const column = COLUMN_BY_ID.get(id);
      const value = column?.range?.value(row);
      if (value == null) return false;
      if (range.min != null && value < range.min) return false;
      if (range.max != null && value > range.max) return false;
    }
    return true;
  }

  /** Chips that show and clear the active numeric range filters. */
  function renderRangeFilters() {
    const host = requiredHtml("#range-filters");
    host.replaceChildren();
    for (const [id, range] of state.rangeFilters) {
      const column = COLUMN_BY_ID.get(id);
      if (!column?.range) continue;
      const unit = column.range.unit;
      const chip = document.createElement("span");
      chip.className = "active-filter";
      const key = document.createElement("b");
      key.textContent = column.name;
      const label = document.createElement("span");
      const lower =
        range.min == null ? "−∞" : `${formatNumber(range.min, column.range.decimals)}${unit}`;
      const upper =
        range.max == null ? "∞" : `${formatNumber(range.max, column.range.decimals)}${unit}`;
      label.textContent = `${lower} – ${upper}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Remove ${column.name} range filter`);
      remove.addEventListener("click", () => {
        state.rangeFilters.delete(id);
        render();
      });
      chip.append(key, label, remove);
      host.append(chip);
    }
  }

  requiredHtml("#range-filter-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const column = state.rangeColumn;
    if (column) {
      const min = rangeBound("#range-filter-min");
      const max = rangeBound("#range-filter-max");
      if (min == null && max == null) state.rangeFilters.delete(column);
      else state.rangeFilters.set(column, { min, max });
    }
    requiredHtml("#range-filter").hidePopover();
    render();
  });

  requiredHtml("#range-filter-clear").addEventListener("click", () => {
    if (state.rangeColumn) state.rangeFilters.delete(state.rangeColumn);
    requiredHtml("#range-filter").hidePopover();
    render();
  });

  const leaderboardTableObserver = new MutationObserver(ensureLeaderboardTable);
  leaderboardTableObserver.observe(requiredHtml("#results-grid"), {
    childList: true,
    subtree: true,
  });

  return {
    ensureLeaderboardTable,
    drainObserver: () => leaderboardTableObserver.takeRecords(),
    matchesRanges,
    renderRangeFilters,
  };
}
