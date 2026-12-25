import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection, TableMap } from '@tiptap/pm/tables';
import { expect, test } from 'vitest';
import { buildAxisSelection, handleAnchorCellPos } from './table-axis-selection';

const schema = getSchema(sharedExtensions);

function makeTableDoc(rows: number, cols: number): PmNode {
  const cell = (r: number, c: number) =>
    (r === 0 ? schema.nodes.tableHeader : schema.nodes.tableCell).createChecked(
      null,
      schema.nodes.paragraph.create(null, schema.text(`R${r}C${c}`)),
    );
  const tableRows: PmNode[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: PmNode[] = [];
    for (let c = 0; c < cols; c++) cells.push(cell(r, c));
    tableRows.push(schema.nodes.tableRow.createChecked(null, cells));
  }
  return schema.nodes.doc.create(null, schema.nodes.table.createChecked(null, tableRows));
}

function posInsideCell(doc: PmNode, row: number, col: number): number {
  const table = doc.nodeAt(0);
  if (!table) throw new Error('no table at pos 0');
  return 1 + TableMap.get(table).positionAt(row, col, table) + 1;
}

function cellNodePos(doc: PmNode, row: number, col: number): number {
  return posInsideCell(doc, row, col) - 1;
}

function selectedLabels(selection: CellSelection | null): string[] {
  if (!selection) throw new Error('expected a CellSelection');
  const labels: string[] = [];
  selection.forEachCell((cell) => labels.push(cell.textContent));
  return labels;
}

test('a handle selects its own row or column, header cells included', () => {
  const doc = makeTableDoc(3, 3);
  const select = (row: number, col: number, axis: 'row' | 'column') =>
    selectedLabels(buildAxisSelection(doc, posInsideCell(doc, row, col), axis));
  expect(select(0, 0, 'row')).toEqual(['R0C0', 'R0C1', 'R0C2']);
  expect(select(2, 1, 'row')).toEqual(['R2C0', 'R2C1', 'R2C2']);
  expect(select(0, 2, 'column')).toEqual(['R0C2', 'R1C2', 'R2C2']);
});

test('a handle whose cell is gone selects nothing', () => {
  const doc = schema.nodes.doc.create(null, schema.nodes.paragraph.create(null));
  expect(buildAxisSelection(doc, 1, 'row')).toBeNull();
  expect(buildAxisSelection(doc, 10_000, 'column')).toBeNull();
});

test('the handles sit at the start of what is selected', () => {
  const doc = makeTableDoc(3, 3);
  const startOf = (selection: Selection | null) => {
    const position = selection && handleAnchorCellPos(selection);
    return position === null ? null : doc.nodeAt(position)?.textContent;
  };
  expect(startOf(buildAxisSelection(doc, posInsideCell(doc, 1, 0), 'row'))).toBe('R1C0');
  expect(startOf(buildAxisSelection(doc, posInsideCell(doc, 0, 2), 'column'))).toBe('R0C2');
  expect(startOf(CellSelection.create(doc, cellNodePos(doc, 2, 2), cellNodePos(doc, 1, 1)))).toBe(
    'R1C1',
  );
  expect(startOf(TextSelection.near(doc.resolve(posInsideCell(doc, 1, 1))))).toBeNull();
});
