// The subset of the vendored Grid.js 6.2.0 API used by Explorer.
type CellValue = string | number | boolean | null | undefined;

interface VirtualNode {
  type: string;
  props: object;
}

interface Column {
  name: string;
  id: string;
  hidden?: boolean;
  sort?: false | object;
  attributes?: Record<string, string>;
  formatter?: (value: CellValue, row: { cells: { data: CellValue }[] }) => string | VirtualNode;
}

interface GridOptions {
  columns: Column[];
  data: CellValue[][];
  autoWidth: boolean;
  sort: boolean;
  className: Record<string, string>;
}

export function h(
  tag: string,
  attributes: Record<string, string | number | boolean | (() => void)>,
  ...children: CellValue[]
): VirtualNode;

export class Grid {
  constructor(options: GridOptions);
  render(host: HTMLElement): this;
  destroy(): void;
}
