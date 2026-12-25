export const CONFIG_LEFT_UNCHANGED = "Couldn't safely edit the config — it was left unchanged";

export function splitBom(raw: string): { bom: string; body: string } {
  return raw.charCodeAt(0) === 0xfeff
    ? { bom: '\uFEFF', body: raw.slice(1) }
    : { bom: '', body: raw };
}

export function isCrlfDominant(text: string): boolean {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  if (crlf === 0) return false;
  const bareLf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf >= bareLf;
}

export function dominantEol(text: string): '\r\n' | '\n' {
  return isCrlfDominant(text) ? '\r\n' : '\n';
}

export function lineStartAt(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

export function nextLineAt(text: string, offset: number): number {
  const newline = text.indexOf('\n', offset);
  return newline === -1 ? text.length : newline + 1;
}

export function splice(text: string, start: number, end: number, replacement = ''): string {
  return `${text.slice(0, start)}${replacement}${text.slice(end)}`;
}

export function inlineJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inlineJson).join(', ')}]`;
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value).map(
      ([key, member]) => `${JSON.stringify(key)}: ${inlineJson(member)}`,
    );
    return `{${members.join(', ')}}`;
  }
  return JSON.stringify(value);
}

const BLANK = /^\s*$/;
const TRIVIA_THEN_COMMA = /^(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n]*[\r\n]|#[^\n]*\n)*,/;

export function commaAfter(text: string, offset: number): number | undefined {
  const match = TRIVIA_THEN_COMMA.exec(text.slice(offset));
  return match ? offset + match[0].length - 1 : undefined;
}

export function appendListLine(
  text: string,
  lastEnd: number,
  at: number,
  member: string,
  eol: string,
): string {
  const comma = commaAfter(text, lastEnd);
  const inserted = splice(text, at, at, `${member}${comma === undefined ? '' : ','}${eol}`);
  return comma === undefined ? splice(inserted, lastEnd, lastEnd, ',') : inserted;
}

export function removeListItem(
  text: string,
  list: { open: number; close: number },
  item: { start: number; end: number; previousEnd?: number },
): string {
  const { start, end, previousEnd } = item;
  const separator = previousEnd === undefined ? undefined : commaAfter(text, previousEnd);
  if (separator !== undefined && BLANK.test(text.slice(separator + 1, start))) {
    return splice(text, separator, end);
  }
  const following = commaAfter(text, end);
  if (following !== undefined && !BLANK.test(text.slice(end, following))) {
    return splice(splice(text, following, following + 1), start, end);
  }
  const cutEnd = following === undefined ? end : following + 1;
  const lineStart = lineStartAt(text, start);
  const ownsItsLines =
    BLANK.test(text.slice(lineStart, start)) &&
    BLANK.test(text.slice(cutEnd, nextLineAt(text, cutEnd)));
  const interior = `${text.slice(list.open + 1, start)}${text.slice(cutEnd, list.close)}`;
  if (interior.includes('\n') && BLANK.test(interior)) {
    return splice(text, list.open + 1, list.close);
  }
  const withoutItem = ownsItsLines
    ? splice(text, lineStart, nextLineAt(text, cutEnd))
    : splice(text, start, cutEnd + (/^[ \t]*(?![ \t#])/.exec(text.slice(cutEnd))?.[0].length ?? 0));
  return following !== undefined || separator === undefined
    ? withoutItem
    : splice(withoutItem, separator, separator + 1);
}

function withFinalNewlineOf(source: string, edited: string): string {
  if (source.trim() !== '' && !source.endsWith('\n')) return edited.replace(/\n+$/, '');
  return edited.endsWith('\n') ? edited : `${edited}\n`;
}

export function keepLineEndings(source: string, edited: string): string {
  const before = source.split('\n');
  const after = withFinalNewlineOf(source, edited.replaceAll('\r\n', '\n')).split('\n');
  const isLineOf = (index: number, line: string | undefined) =>
    before[index]?.replace(/\r$/, '') === line;

  const shortest = Math.min(before.length, after.length);
  let tail = 0;
  while (tail < shortest && isLineOf(before.length - 1 - tail, after[after.length - 1 - tail])) {
    tail += 1;
  }
  const changedEnd = before.length - Math.max(tail, 1);
  const newLineEnd = isCrlfDominant(source) ? '\r' : '';
  let next = 0;
  return after
    .map((line, index) => {
      if (index >= after.length - tail) return before[before.length - after.length + index];
      if (index === after.length - 1) return line;
      let match = next;
      while (match < changedEnd && !isLineOf(match, line)) match += 1;
      if (match === changedEnd) return `${line}${newLineEnd}`;
      next = match + 1;
      return before[match];
    })
    .join('\n');
}
