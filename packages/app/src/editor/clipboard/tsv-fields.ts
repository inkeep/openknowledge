const FIELD = /(?:"((?:[^"]|"")*)"(?=[\t\n]|$)|([^\t\n]*))([\t\n]|$)/g;

export function encodeTsvField(value: string): string {
  if (!/["\t\n]/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

function decodeTsvField(quoted: string): string {
  const field = `"${quoted}"`;
  const value = quoted.replaceAll('""', '"');
  return encodeTsvField(value) === field ? value : field;
}

export function readTsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  for (const [, quoted, plain = '', end] of text.matchAll(FIELD)) {
    row.push(quoted === undefined ? plain : decodeTsvField(quoted));
    if (end === '\t') continue;
    rows.push(row);
    row = [];
    if (!end) break;
  }
  return rows;
}

const LIST_SIGN = /^(?:[-*+•◦▪‣–·●○■§o]|\(?(?:\d+|[a-z]|[ivxlcdm]+)[.)])(?:\s|$)/i;
const CODE_INDENT = /^ {4}/;

export function readTabbedTable(text: string): string[][] | null {
  const rows = readTsvRows(text.replace(/\n+$/, ''));
  const [{ length: columns }] = rows;
  if (rows.length < 2 || columns < 2) return null;
  const isTable =
    rows.every((row) => row.length === columns) &&
    rows.some(([first]) => {
      const value = first.trim();
      return value !== '' && !CODE_INDENT.test(first) && !LIST_SIGN.test(value);
    });
  return isTable ? rows : null;
}
