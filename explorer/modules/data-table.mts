import type { CellValue, Column as GridColumn, VirtualNode } from "../vendor/gridjs-6.2.0.mjs";
import { Grid } from "../vendor/gridjs-6.2.0.mjs";

export interface TableColumn<T> {
  id: string;
  name: string;
  sort?: boolean;
  range?: { value: (row: T) => number | null; decimals: number; unit: string };
  cell: (row: T, index: number) => CellValue;
}

interface DataTableOptions<T, C extends TableColumn<T>> {
  className?: string;
  onCell?: (entry: { cell: CellValue; column: C; index: number; row: T }) => string | VirtualNode;
}

/** Render the shared Explorer data-table shell with caller-defined rows and columns. */
export function renderDataTable<T, C extends TableColumn<T>>(
  host: HTMLElement,
  rows: T[],
  columns: C[],
  { className = "results-table", onCell }: DataTableOptions<T, C> = {},
) {
  const data = rows.map((row, index) => [
    ...columns.map((column) => column.cell(row, index)),
    index,
  ]);
  const gridColumns: GridColumn[] = columns.map((column) => ({
    name: column.name,
    id: column.id,
    sort: column.sort === false ? false : {},
    attributes: {
      "data-column-id": column.id,
      "data-value-kind": column.range || column.id === "#" ? "number" : "text",
    },
    formatter: (cell, gridRow) => {
      const index = gridRow.cells.at(-1)?.data;
      if (typeof index !== "number") return cell == null ? "—" : String(cell);
      const row = rows[index];
      if (!row || !onCell) return cell == null ? "—" : String(cell);
      return onCell({ cell, column, index, row });
    },
  }));
  gridColumns.push({ name: "row", id: "row", hidden: true, sort: false });
  return new Grid({
    columns: gridColumns,
    data,
    autoWidth: false,
    sort: true,
    className: { container: className, table: `${className}-table`, search: `${className}-search` },
  }).render(host);
}
