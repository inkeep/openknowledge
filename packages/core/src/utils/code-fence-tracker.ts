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

const TAB_COLUMNS = 4;
const DIVIDER_OF_LIST_MARKERS = /^\s*([-*])(?:[ \t]*\1){2,}\s*$/;

export function createCodeFenceTracker(): (line: string) => boolean {
  let open: CodeFence | null = null;
  let items: number[] = [];
  let atEmptyItem = false;

  return (line: string): boolean => {
    if (line.trim() === '') {
      if (atEmptyItem) items.pop();
      atEmptyItem = false;
      return open !== null;
    }
    const start = readLineStart(line);
    const inItems = items.filter((column) => column <= start.column);
    if (open && inItems.length < items.length) open = null;
    const fence = parseCodeFence(line.slice(start.length));
    if (open) {
      if (
        fence &&
        start.itemColumns.length === 0 &&
        fence.char === open.char &&
        fence.len >= open.len &&
        !fence.hasInfo
      )
        open = null;
      return true;
    }
    items = [...inItems, ...start.itemColumns];
    atEmptyItem = start.length === line.length;
    open = fence;
    return fence !== null;
  };
}

function readLineStart(line: string): LineStart {
  const listMarker = /(?:[-+*]|\d{1,9}[.)])[ \t]+/y;
  let length = line.length - line.trimStart().length;
  const column = columnAfter(line.slice(0, length), 0);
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
