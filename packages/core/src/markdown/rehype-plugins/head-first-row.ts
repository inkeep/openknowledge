import type { Element, Root } from 'hast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';
import { isLeftOutOfTables } from '../bounded-html-fragment.ts';

const ROW_GROUPS: ReadonlySet<string> = new Set(['tbody', 'tfoot', 'thead']);
const CELLS: ReadonlySet<string> = new Set(['td', 'th']);
const COPY_BEGINS_AFTER_A_BLOCK = 'Apple-interchange-newline';

export const rehypeHeadFirstRow: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, 'element', (el) => {
      if (el.tagName !== 'table') return;
      const [first, second] = rowsOf(el);
      if (!first || !second) return;
      if (dropBreakBeforeCopy(first)) {
        const missing = widthOf(second) - widthOf(first);
        for (let cell = 0; cell < missing; cell++) {
          first.children.unshift({ type: 'element', tagName: 'th', properties: {}, children: [] });
        }
      }
      for (const cell of first.children) {
        if (cell.type === 'element' && cell.tagName === 'td') cell.tagName = 'th';
      }
    });
  };
};

function cellsOf(row: Element): Element[] {
  return row.children.filter(
    (child): child is Element =>
      child.type === 'element' && CELLS.has(child.tagName) && !isLeftOutOfTables(child),
  );
}

function widthOf(row: Element): number {
  return cellsOf(row).reduce(
    (width, { properties }) =>
      width + Math.max(1, Number.parseInt(String(properties.colSpan), 10) || 1),
    0,
  );
}

function dropBreakBeforeCopy(row: Element): boolean {
  let parent = cellsOf(row)[0];
  let first = parent?.children[0];
  while (first?.type === 'element' && first.tagName !== 'br') {
    parent = first;
    first = parent.children[0];
  }
  if (first?.type !== 'element' || !isCopyBreak(first)) return false;
  parent.children.shift();
  return true;
}

function isCopyBreak({ properties: { className } }: Element): boolean {
  return Array.isArray(className) && className.includes(COPY_BEGINS_AFTER_A_BLOCK);
}

function rowsOf(parent: Element): Element[] {
  return parent.children.flatMap((child) => {
    if (child.type !== 'element' || isLeftOutOfTables(child)) return [];
    if (child.tagName === 'tr') return [child];
    return ROW_GROUPS.has(child.tagName) ? rowsOf(child) : [];
  });
}
