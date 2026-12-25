interface CodeFence {
  readonly char: string;
  readonly len: number;
  readonly hasInfo: boolean;
}

interface LineStart {
  readonly column: number;
  readonly itemColumns: readonly number[];
  readonly length: number;
}

interface QuoteLevel {
  readonly items: readonly number[];
  readonly atEmptyItem: boolean;
}

const TAB_COLUMNS = 4;
const QUOTE_MARKER = '>';
const DIVIDER_OF_LIST_MARKERS = /^\s*([-*])(?:[ \t]*\1){2,}\s*$/;
const NO_ITEMS: QuoteLevel = { items: [], atEmptyItem: false };

export function createCodeFenceTracker(): (line: string) => boolean {
  let open: CodeFence | null = null;
  const levels: QuoteLevel[] = [NO_ITEMS];

  const endBlocksIn = (depth: number) => {
    levels.length = depth + 1;
    open = null;
  };

  return (line: string): boolean => {
    let text = line;
    for (let depth = 0; ; depth++) {
      const { items, atEmptyItem } = levels[depth] ?? NO_ITEMS;
      const start = readLineStart(text, depth === 0 ? 0 : QUOTE_MARKER.length);
      const startsItem = start.itemColumns.length > 0;
      const quoted = text[start.length] === QUOTE_MARKER;
      if (depth < levels.length - 1 && (startsItem || !quoted)) endBlocksIn(depth);

      if (start.length === text.length && !startsItem) {
        levels[depth] = { items: atEmptyItem ? items.slice(0, -1) : items, atEmptyItem: false };
        return open !== null;
      }
      const inItems = items.filter((column) => column <= start.column);
      if (inItems.length < items.length) endBlocksIn(depth);
      if (open && depth === levels.length - 1) {
        const fence = startsItem ? null : parseCodeFence(text.slice(start.length));
        if (fence && fence.char === open.char && fence.len >= open.len && !fence.hasInfo)
          open = null;
        return true;
      }
      levels[depth] = {
        items: [...inItems, ...start.itemColumns],
        atEmptyItem: start.length === text.length,
      };
      if (!quoted) {
        open = parseCodeFence(text.slice(start.length));
        return open !== null;
      }
      if (depth === levels.length - 1) levels.push(NO_ITEMS);
      text = text.slice(start.length + QUOTE_MARKER.length);
    }
  };
}

function readLineStart(line: string, from: number): LineStart {
  const listMarker = /(?:[-+*]|\d{1,9}[.)])[ \t]+/y;
  let length = line.length - line.trimStart().length;
  const column = columnAfter(line.slice(0, length), from);
  const itemColumns: number[] = [];
  if (DIVIDER_OF_LIST_MARKERS.test(line)) return { column, itemColumns, length };
  listMarker.lastIndex = length;
  for (let marker = listMarker.exec(line); marker; marker = listMarker.exec(line)) {
    itemColumns.push(columnAfter(marker[0], itemColumns.at(-1) ?? column));
    length = listMarker.lastIndex;
  }
  return { column, itemColumns, length };
}

function columnAfter(text: string, from: number): number {
  let column = from;
  for (const char of text) column += char === '\t' ? TAB_COLUMNS - (column % TAB_COLUMNS) : 1;
  return column;
}

function parseCodeFence(text: string): CodeFence | null {
  const stripped = text.endsWith('\r') ? text.slice(0, -1) : text;
  const m = stripped.match(/^([`~])(\1{2,})/);
  if (!m) return null;
  const info = stripped.slice(m[0].length);
  if (/[\n\r\u2028\u2029]/.test(info)) return null;
  if (m[1] === '`' && info.includes('`')) return null;
  return {
    char: m[1] as string,
    len: m[0].length,
    hasInfo: info.trim() !== '',
  };
}
