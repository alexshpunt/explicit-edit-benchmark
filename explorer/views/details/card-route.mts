import type { Configuration, ExplorerState, SyncUrl } from "../../types.mts";
import { requiredElement } from "../../modules/dom.mts";
import {
  canonicalModelFamily,
  modelReasoning,
  resolveHarnessVersion,
} from "../../modules/identity.mts";
import type { createDetails } from "./details.mts";

/** Stable identity of one configuration, used in card URLs. */
export function configToken(row: Configuration) {
  return [
    canonicalModelFamily(row.modelFamily),
    row.provider ?? "unknown",
    row.harnessFamily,
    row.harnessVersion ?? "",
    modelReasoning(row),
    row.runId ?? "",
  ].join("|");
}

/**
 * Scope token for a card opened from a set of rows. One row keeps its exact
 * identity; a multi-row scope keeps its reasoning when all evidence agrees.
 */
export function scopeToken(rows: Configuration[]) {
  const [first] = rows;
  if (!first) return "all";
  if (rows.length === 1) return configToken(first);
  // Rows that span several harnesses describe a whole model, not one cell.
  const harness =
    new Set(rows.map((row) => row.harnessFamily)).size > 1 ? "*" : first.harnessFamily;
  const runIds = new Set(rows.map((row) => row.runId).filter(Boolean));
  return [
    new Set(rows.map((row) => canonicalModelFamily(row.modelFamily))).size === 1
      ? canonicalModelFamily(first.modelFamily)
      : "*",
    new Set(rows.map((row) => row.provider ?? "unknown")).size === 1
      ? (first.provider ?? "unknown")
      : "*",
    harness,
    new Set(rows.map((row) => row.harnessVersion ?? "")).size === 1
      ? (first.harnessVersion ?? "")
      : "",
    new Set(rows.map(modelReasoning)).size === 1 ? modelReasoning(first) : "",
    runIds.size === 1 ? [...runIds][0] : "",
  ].join("|");
}

export function createCardRoute(
  state: ExplorerState,
  details: ReturnType<typeof createDetails>,
  syncUrl: SyncUrl,
) {
  const {
    openConfigurationDetails,
    openRunDetails,
    openModelDetails,
    openHarnessDetails,
    openTaskFamilyDetails,
    openTaskDetails,
    openToolDetails,
    openCellDetails,
  } = details;
  const dialog = requiredElement("#cell-details", HTMLDialogElement);

  let restoringCard = false;

  /**
   * Keep the open card in the URL, so the browser Back button walks the
   * drill-down path instead of leaving the explorer.
   */
  function setCard(value: string | null, push = true) {
    const previous = state.card;
    state.card = value;
    if (restoringCard) return;
    if (value) syncUrl(push);
    else if (previous) syncUrl(false);
  }

  /** Rows behind a card scope: "all", one configuration, or every harness. */
  function scopeOf(token: string) {
    if (!token || token === "all") return state.configurations;
    const [model, provider, harness, version = "", thinking = "", runId = ""] = token.split("|");
    const rows = runId ? (state.snapshot?.runRows.all ?? []) : state.configurations;
    return rows.filter(
      (row) =>
        (model === "*" || canonicalModelFamily(row.modelFamily) === model) &&
        (provider === "*" || (row.provider ?? "unknown") === provider) &&
        (harness === "*" || row.harnessFamily === harness) &&
        (version === "" || (row.harnessVersion ?? "") === version) &&
        (thinking === "" || modelReasoning(row) === thinking) &&
        (runId === "" || row.runId === runId),
    );
  }

  /** Reopen whatever card a URL points at. An empty value closes the dialog. */
  function openCard(value: string | null) {
    const separator = value?.indexOf(":") ?? -1;
    if (!value || separator < 0) {
      dialog.close();
      return;
    }
    const kind = value.slice(0, separator);
    const payload = value.slice(separator + 1);
    if (kind === "run") {
      void openRunDetails(payload);
      return;
    }
    if (kind === "config") {
      openConfigurationDetails(scopeOf(payload));
      return;
    }
    if (kind === "metric") {
      const boundary = payload.indexOf("|");
      const columnId = boundary < 0 ? payload : payload.slice(0, boundary);
      const token = boundary < 0 ? "" : payload.slice(boundary + 1);
      const [row] = scopeOf(token);
      const index = row ? state.rows.indexOf(row) : -1;
      if (row && index >= 0) openCellDetails(row, index, columnId);
      else dialog.close();
      return;
    }
    const boundary = payload.indexOf("|");
    const name = boundary < 0 ? payload : payload.slice(0, boundary);
    const scope = boundary < 0 ? "all" : payload.slice(boundary + 1);
    if (kind === "model") openModelDetails(payload);
    else if (kind === "harness") {
      const [family = "", version = ""] = name.split("@");
      const badgeVersion = state.views?.badges?.harnessFamily?.[family]?.harnessVersion;
      const resolvedVersion =
        version === "latest"
          ? badgeVersion
          : resolveHarnessVersion(state.configurations, family, version || null);
      openHarnessDetails(family, resolvedVersion);
    } else if (kind === "family") openTaskFamilyDetails(name, scopeOf(scope));
    else if (kind === "task") openTaskDetails(name, scopeOf(scope));
    else if (kind === "tool") openToolDetails(name, scopeOf(scope), scope !== "all");
    else dialog.close();
  }

  function restore(value: string | null) {
    restoringCard = true;
    try {
      openCard(value);
    } finally {
      restoringCard = false;
    }
  }

  dialog.addEventListener("close", () => setCard(null));
  return { setCard, restore };
}
