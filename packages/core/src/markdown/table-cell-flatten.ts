import type {
  Delete,
  Emphasis,
  Html,
  Link,
  List,
  Nodes,
  PhrasingContent,
  Root,
  Strong,
  TableCell,
} from 'mdast';
import { visit } from 'unist-util-visit';
import type { MarkMdast } from './mdast-augmentation.ts';
import { escapeDecodedTableCellPipes } from './wiki-escape.ts';

const CELL_PHRASING_TYPES: ReadonlySet<string> = new Set([
  'break',
  'delete',
  'emphasis',
  'footnoteReference',
  'html',
  'image',
  'imageReference',
  'inlineCode',
  'inlineMath',
  'link',
  'linkReference',
  'mark',
  'strong',
  'text',
]);

const MARK_TYPES: ReadonlySet<string> = new Set(['delete', 'emphasis', 'link', 'mark', 'strong']);

function substituteBreaksWithBrHtml(node: { children?: Nodes[] }): void {
  const children = node.children;
  if (!Array.isArray(children)) return;
  children.forEach((child, i) => {
    if (child.type === 'break') {
      children[i] = { type: 'html', value: '<br />' } satisfies Html;
      return;
    }
    substituteBreaksWithBrHtml(child as { children?: Nodes[] });
  });
}

function normalizeCellValueNodes(node: { children?: Nodes[] }): void {
  const children = node.children;
  if (!Array.isArray(children)) return;
  for (const child of children) {
    if (child.type === 'inlineCode' || child.type === 'html') {
      if (child.value.includes('\n')) {
        child.value = child.value.replace(/\n[ \t]+/g, '\n').replace(/(?<![ \t])[ \t]*\n/g, ' ');
      }
      if (child.type === 'html' && child.value.includes('|')) {
        child.value = escapeDecodedTableCellPipes(child.value);
      }
    }
    normalizeCellValueNodes(child as { children?: Nodes[] });
  }
}

function isInline(node: Nodes): node is PhrasingContent {
  return (
    CELL_PHRASING_TYPES.has(node.type) && (!('children' in node) || node.children.every(isInline))
  );
}

function isMarkAroundBlocks(node: Nodes): node is Delete | Emphasis | Link | MarkMdast | Strong {
  return MARK_TYPES.has(node.type) && !isInline(node);
}

function flattenBlocksInMarks(node: { children?: Nodes[] }): void {
  for (const child of node.children ?? []) {
    flattenBlocksInMarks(child as { children?: Nodes[] });
    if (isMarkAroundBlocks(child)) {
      child.children = flattenCellBlocks(inlineRunsAsParagraphs(child.children));
    }
  }
}

function inlineRunsAsParagraphs(children: readonly Nodes[]): Nodes[] {
  const blocks: Nodes[] = [];
  let run: PhrasingContent[] = [];
  const endRun = (): void => {
    if (run.at(-1)?.type === 'break') run.pop();
    if (run.length > 0) blocks.push({ type: 'paragraph', children: run });
    run = [];
  };
  for (const child of children) {
    if (isInline(child)) {
      run.push(child);
    } else {
      endRun();
      blocks.push(child);
    }
  }
  endRun();
  return blocks;
}

export function flattenTableCellsInTree(tree: Root): void {
  visit(tree, 'tableCell', (cell: TableCell) => {
    flattenBlocksInMarks(cell);
    const hasBlockChild = cell.children.some((child) => !CELL_PHRASING_TYPES.has(child.type));
    if (hasBlockChild) {
      cell.children = flattenCellBlocks(inlineRunsAsParagraphs(cell.children));
    }
    substituteBreaksWithBrHtml(cell);
    normalizeCellValueNodes(cell);
  });
}

export function flattenCellBlocks(children: readonly Nodes[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  let pendingBreaks = 0;

  const pushBreak = (): void => {
    if (out.length > 0) pendingBreaks += 1;
  };

  const emit = (node: PhrasingContent): void => {
    while (pendingBreaks > 0) {
      out.push({ type: 'break' });
      pendingBreaks -= 1;
    }
    out.push(node);
  };

  const pushLines = (value: string): void => {
    value.split('\n').forEach((line, i) => {
      if (i > 0) pushBreak();
      if (line.length > 0) emit({ type: 'text', value: line });
    });
  };

  const pushList = (list: List): void => {
    const ordered = list.ordered === true;
    const start = typeof list.start === 'number' ? list.start : 1;
    const data = list.data as { bulletMarker?: string; listMarkerDelimiter?: string } | undefined;
    const bullet = typeof data?.bulletMarker === 'string' ? data.bulletMarker : '-';
    const delimiter =
      typeof data?.listMarkerDelimiter === 'string' ? data.listMarkerDelimiter : '.';
    list.children.forEach((item, i) => {
      if (i > 0) pushBreak();
      const marker = ordered ? `${start + i}${delimiter} ` : `${bullet} `;
      emit({ type: 'text', value: marker });
      item.children.forEach((block, j) => {
        if (j > 0) pushBreak();
        pushBlock(block);
      });
    });
  };

  const pushBlock = (node: Nodes): void => {
    switch (node.type) {
      case 'paragraph':
      case 'heading':
      case 'tableCell':
        node.children.forEach(emit);
        return;
      case 'list':
        pushList(node);
        return;
      case 'code':
      case 'html':
        pushLines(node.value);
        return;
      case 'inlineMath':
        emit(node);
        return;
      case 'thematicBreak':
        emit({ type: 'text', value: node.data?.sourceRaw ?? '---' });
        return;
      default: {
        const withChildren = node as { children?: Nodes[] };
        if (Array.isArray(withChildren.children) && withChildren.children.length > 0) {
          withChildren.children.forEach((child, i) => {
            if (i > 0) pushBreak();
            pushBlock(child);
          });
          return;
        }
        const withValue = node as { value?: unknown };
        if (typeof withValue.value === 'string') {
          pushLines(withValue.value);
          return;
        }
        console.warn(
          JSON.stringify({ event: 'table-cell-flatten-dropped-block', nodeType: node.type }),
        );
      }
    }
  };

  children.forEach((child, i) => {
    if (i > 0) pushBreak();
    pushBlock(child);
  });

  return out;
}
