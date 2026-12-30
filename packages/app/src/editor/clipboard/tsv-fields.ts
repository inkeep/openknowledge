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

const LIST_SIGN = /^(?:[-*+•◦▪‣–·●○■§o]|\(?(?:\d+(?:\.\d+)*|[a-z]|[ivxlcdm]+)[.)])(?:\s|$)/i;
const DOTTED_DATE =
  /^(?:0?[1-9]|[12]\d|3[01])\.\p{Zs}*(?:0?[1-9]|1[0-2])\.\p{Zs}*(?:\d{2}|\d{4})\.?$/u;
const CODE_INDENT = /^ {4}/;

export function readTabbedTable(text: string): string[][] | null {
  const rows = readTsvRows(text.replace(/\n+$/, ''));
  const [{ length: columns }] = rows;
  if (columns < 2) return null;
  const firstFields = rows.map(([first]) => first.trim());
  const listSignsAreDates = firstFields.every(
    (value) => !LIST_SIGN.test(value) || DOTTED_DATE.test(value),
  );
  const isTable =
    rows.every((row) => row.length === columns) &&
    rows.some(([first], index) => {
      const value = firstFields[index];
      return (
        value !== '' && !CODE_INDENT.test(first) && (listSignsAreDates || !LIST_SIGN.test(value))
      );
    });
  return isTable ? rows : null;
}
