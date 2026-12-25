import type { Node as PmNode } from '@tiptap/pm/model';
import type { AlignType, Table, TableRow } from 'mdast';

const MAX_HTML_COLSPAN = 1000;
const MAX_PLACES_ADDED = 16_384;
const MAX_PLACES_ADDED_PER_CELL = 100;

interface CellPlaces {
  readonly align: AlignType[];
  readonly columns: number[][];
}

function alignOf({ attrs: { align } }: PmNode): AlignType {
  return align === 'left' || align === 'right' || align === 'center' ? align : null;
}

function placesAsStored(table: PmNode): CellPlaces {
  return {
    align: table.firstChild?.children.map(alignOf) ?? [],
    columns: table.children.map((row) => row.children.map((_cell, index) => index)),
  };
}

function placesBesideMergedCells(table: PmNode): CellPlaces | undefined {
  const cellsPerRow = table.children.map((row) => row.childCount);
  const cells = cellsPerRow.reduce((sum, count) => sum + count, 0);
  const widestStored = cellsPerRow.reduce((most, count) => Math.max(most, count), 0);
  const mayAdd = Math.min(MAX_PLACES_ADDED, MAX_PLACES_ADDED_PER_CELL * cells);
  const maxWidth = widestStored + mayAdd / table.childCount;
  const align: AlignType[] = [];
  const rowsStillCovered: number[] = [];
  let width = 0;
  const columns: number[][] = [];
  for (const [rowIndex, row] of table.children.entries()) {
    const starts: number[] = [];
    let column = 0;
    for (const cell of row.children) {
      const { colspan, rowspan } = cell.attrs;
      while (rowsStillCovered[column] > 0) rowsStillCovered[column++]--;
      starts.push(column);
      width = Math.max(width, column + 1);
      if (width > maxWidth) return undefined;
      const end = column + (colspan > 1 ? Math.min(colspan, MAX_HTML_COLSPAN) : 1);
      for (; column < end; column++) {
        rowsStillCovered[column] = Math.max((rowsStillCovered[column] ?? 0) - 1, rowspan - 1);
        if (rowIndex === 0) align.push(alignOf(cell));
      }
    }
    for (; column < rowsStillCovered.length; column++) rowsStillCovered[column]--;
    columns.push(starts);
  }
  return { align: align.slice(0, width), columns };
}

export function withCellsUnderTheirHeadings(
  table: PmNode,
  rows: TableRow[],
): Pick<Table, 'align' | 'children'> {
  const { align, columns } = placesBesideMergedCells(table) ?? placesAsStored(table);
  const children = rows.map((row, rowIndex) => ({
    ...row,
    children: row.children.map((cell, cellIndex) => {
      const column = columns[rowIndex][cellIndex];
      return column === cellIndex ? cell : { ...cell, data: { ...cell.data, column } };
    }),
  }));
  return { align, children };
}
