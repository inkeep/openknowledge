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
