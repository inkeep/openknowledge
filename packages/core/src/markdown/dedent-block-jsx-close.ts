import type { Root } from 'mdast';
import type { Point } from 'unist';
import { findFencedRegions, isInsideFence } from './fence-regions.ts';
import { visitMdastNodes } from './mdast-visit.ts';
import { firstIndexNotBefore } from './promoter-position.ts';

const INDENTED_BLOCK_JSX_CLOSE_RE = /^([ ]{1,3})(<\/[A-Z][A-Za-z0-9_]*\s*>)([ \t]*)$/gm;

const LIST_ITEM_LINE_RE = /^[ ]{0,3}([-*+]|\d{1,9}[.)])([ \t]|$)/;

function isPrecededByListItem(source: string, closeLineStart: number): boolean {
  if (closeLineStart === 0) return false;
  let scan = closeLineStart - 1;
  while (scan >= 0) {
    let lineStart = scan;
    while (lineStart > 0 && source[lineStart - 1] !== '\n') lineStart--;
    const line = source.slice(lineStart, scan === closeLineStart - 1 ? scan : scan + 1);
    if (line.trim().length === 0) {
      scan = lineStart - 2;
      continue;
    }
    return LIST_ITEM_LINE_RE.test(line);
  }
  return false;
}

export interface RemovedIndent {
  readonly at: number;
  readonly width: number;
  readonly widthSoFar: number;
}

export function dedentBlockJsxClose(source: string, removed: RemovedIndent[] = []): string {
  if (!source.includes('</')) return source;

  const fences = findFencedRegions(source);

  let mutated = false;
  const result = source.replace(INDENTED_BLOCK_JSX_CLOSE_RE, (match, lead, tag, trail, offset) => {
    if (isInsideFence(offset, fences)) return match;
    if (!isPrecededByListItem(source, offset)) return match;
    mutated = true;
    const before = removed.at(-1)?.widthSoFar ?? 0;
    const width = lead.length;
    removed.push({ at: offset - before, width, widthSoFar: before + width });
    return `${tag}${trail}`;
  });
  return mutated ? result : source;
}

export function restoreIndentedPositions(tree: Root, removed: readonly RemovedIndent[]): void {
  if (removed.length === 0) return;
  const indented = (point: Point): Point => {
    const { line, column, offset } = point;
    if (offset === undefined) return point;
    const last = removed[firstIndexNotBefore(removed.length, (i) => removed[i].at <= offset) - 1];
    if (!last) return point;
    const onTagLine = offset - last.at === column - 1;
    return {
      line,
      column: column + (onTagLine ? last.width : 0),
      offset: offset + last.widthSoFar,
    };
  };
  visitMdastNodes(tree, (node) => {
    for (const placed of 'attributes' in node ? [node, ...node.attributes] : [node]) {
      if (!placed.position) continue;
      const { start, end } = placed.position;
      placed.position = { start: indented(start), end: indented(end) };
    }
  });
}
