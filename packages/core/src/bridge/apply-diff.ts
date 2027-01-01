import { diffWordsWithSpace } from 'diff';
import type * as Y from 'yjs';
import { type DiffChange, diffLinesFast } from './diff-lines.ts';

export type TextEdits = Pick<Y.Text, 'insert' | 'delete'> & Partial<Pick<Y.Text, 'doc' | '_start'>>;

const NOBODY: ReadonlySet<number> = new Set();

export const APPLY_FAST_DIFF_MAX_BYTES = 256 * 1024;

const MOST_SEPARATE_EDITS = 256;

const NEWLINE = 10;

export function applyIncrementalDiff(
  ytext: TextEdits,
  currentText: string,
  newText: string,
  writers = NOBODY,
): void {
  if (currentText === newText) return;
  const changes = diffLinesFast(currentText, newText);
  applyLineHunks(ytext, changes, replaceKeepingLetters, writers);
}

export function applyFastDiff(ytext: TextEdits, currentText: string, newText: string): void {
  applyDiff(ytext, currentText, newText, replaceKeepingCommonEdges);
}

export function applyLiveDiff(
  ytext: TextEdits,
  currentText: string,
  newText: string,
  writers: ReadonlySet<number>,
): void {
  applyDiff(ytext, currentText, newText, replaceKeepingCommonEdges, writers);
}

export function applySourceEdits(ytext: TextEdits, before: string, after: string): void {
  applyDiff(ytext, before, after, replaceInlineEdits);
}

export function applyDiff(
  ytext: TextEdits,
  currentText: string,
  newText: string,
  replace: typeof replaceKeepingCommonEdges,
  writers = NOBODY,
): void {
  if (currentText === newText) return;
  if (
    currentText.length > APPLY_FAST_DIFF_MAX_BYTES ||
    newText.length > APPLY_FAST_DIFF_MAX_BYTES
  ) {
    applyByPrefixSuffixMiddleReplace(ytext, currentText, newText, replace, writers);
    return;
  }
  applyLineHunks(ytext, diffLinesFast(currentText, newText), replace, writers);
}

function replaceInlineEdits(ytext: TextEdits, offset: number, before: string, after: string): void {
  const crossesLines = (text: string) => text.slice(0, -1).includes('\n');
  const replace =
    crossesLines(before) || crossesLines(after) ? replaceKeepingCommonEdges : replaceChangedWords;
  replace(ytext, offset, before, after);
}

export function replaceChangedWords(
  ytext: TextEdits,
  offset: number,
  before: string,
  after: string,
  writers = NOBODY,
): void {
  const changes = diffWordsWithSpace(before, after, {
    maxEditLength: Math.ceil(1_000_000 / Math.max(1, before.length + after.length)),
  });
  if (changes === undefined) {
    replaceKeepingCommonEdges(ytext, offset, before, after);
    return;
  }
  let oldStart = 0;
  let newStart = 0;
  let oldPos = 0;
  let newPos = 0;
  const applyThrough = (oldEnd: number, newEnd: number) => {
    if (oldEnd === oldStart && newEnd === newStart) return;
    const removed = before.slice(oldStart, oldEnd);
    const added = after.slice(newStart, newEnd);
    if (newStart === 0 || removed.includes('\n')) {
      const line = { left: after.slice(0, newStart), removed, added, right: before.slice(oldEnd) };
      if (tryDeleteLines(ytext, offset + newStart, line, writers)) return;
      replaceKeepingCommonEdges(ytext, offset + newStart, removed, added);
      return;
    }
    const { prefixLen, suffixLen } = commonEdges(removed, added);
    insertThenDelete(
      ytext,
      offset + newStart + prefixLen,
      added.slice(prefixLen, added.length - suffixLen),
      removed.length - prefixLen - suffixLen,
    );
  };
  for (const change of changes) {
    if (!change.added && !change.removed && /[\p{L}\p{N}\p{S}\n]/u.test(change.value)) {
      applyThrough(oldPos, newPos);
      oldStart = oldPos + change.value.length;
      newStart = newPos + change.value.length;
    }
    if (!change.added) oldPos += change.value.length;
    if (!change.removed) newPos += change.value.length;
  }
  applyThrough(before.length, after.length);
}

const FIXED_LINE =
  /^(?:<(?:[^>]*|.*>)$|!\[.*\)$|`{3}|~{3}|\$\$|>(?:$|\s*\[!)|[-*_]{3,}$|\[[^\]]+\]:)/;
const NEEDS_BREAK_BELOW = /^(?:<\/?[a-z]|!\[.*\)$)/;
const NEEDS_BREAK_ABOVE = /^(?:<[a-z]|!\[.*\)$|-{3,}$|\[[^\]]+\]:|(?!1[.)])\d+[.)]\s)/;
const NEEDS_BREAK_BETWEEN = /^(?:>.*\n>|(?:[>|]|(?:[-+*]|\d+[.)])\s).*\n\|)/;
const STARTS_WITH_SIGN = /^[ \t]*(?:[>|]|(?:[-+*]|#{1,6}|\d+[.)])[ \t])/;

export function tryDeleteLines(
  ytext: TextEdits,
  offset: number,
  { left, removed, added, right }: { left: string; removed: string; added: string; right: string },
  writers: ReadonlySet<number>,
): boolean {
  if (!writers.size || removed.length <= added.length || !removed.includes('\n')) return false;
  const indent = /^[ \t]+$/.test(added) && right.startsWith('</') ? added : '';
  if (indent) added = '';
  const { prefixLen, suffixLen } = commonEdges(removed, added);
  if (prefixLen + suffixLen !== added.length) return false;
  left += added.slice(0, prefixLen);
  right = added.slice(prefixLen) + right;
  removed = removed.slice(prefixLen, removed.length - suffixLen);
  if (!removed.includes('\n')) return false;

  const shared = left.slice(left.lastIndexOf('\n') + 1);
  if (!removed.endsWith(shared) || (indent && shared)) return false;
  offset += prefixLen - shared.length;
  removed = shared + removed.slice(0, removed.length - shared.length);
  left = left.slice(0, left.length - shared.length);
  right = shared + right;
  if (/^>[ \t]*\r?$/m.test(removed)) return false;
  const isOnlyEmptied = /^\r?\n/.test(right);
  if (isOnlyEmptied ? !indent : !removed.endsWith('\n')) return false;

  let shift = 0;
  while (left.at(-shift - 1) === '\n' && removed.at(-shift - 1) === '\n') {
    const cr = left.at(-shift - 2) === '\r';
    if (cr !== (removed.at(-shift - 2) === '\r')) break;
    shift += cr ? 2 : 1;
  }
  const text = left + right;
  const lastBreak = shift && (left.endsWith('\r\n') ? 2 : 1);
  const place = [0, -shift, -lastBreak].find((from) => {
    const at = left.length + from;
    return !spoilsLine(text.slice(0, at), text.slice(at), removed);
  });
  if (place === undefined || (place === 0 && !indent)) return false;
  const start = offset + (removed.trim() ? shared.length : left.trimEnd().length - left.length);
  const below = offset + removed.length;
  const end = removed.endsWith('\n') ? below - 1 : below;
  if (!isSomebodyWritingIn(ytext, start, end, writers)) return false;
  const [next] = clientsBetween(ytext, below, below + 1);
  for (const client of clientsBetween(ytext, below + place, below))
    if (writers.has(client) && client !== next) return false;
  ytext.delete(offset + place, removed.length);
  if (indent) ytext.insert(offset, indent);
  return true;
}

export function isSomebodyWritingIn(
  { doc, _start }: TextEdits,
  from: number,
  to: number,
  writers: ReadonlySet<number>,
): boolean {
  if (!writers.size) return false;
  let end = 0;
  for (let item = _start; item && end <= to; item = item.right) {
    if (!item.deleted) end += item.length;
    const at = item.deleted ? end : end - 1;
    if (at < from || end > to || !writers.has(item.id.client)) continue;
    if (doc?.store.clients.get(item.id.client)?.at(-1) === item) return true;
  }
  return false;
}

function clientsBetween({ _start }: TextEdits, from: number, to: number): Set<number> {
  const clients = new Set<number>();
  let end = 0;
  for (let item = _start; item && end < to; item = item.right) {
    if (item.deleted) continue;
    end += item.length;
    if (end > from) clients.add(item.id.client);
  }
  return clients;
}

function spoilsLine(before: string, after: string, removed: string): boolean {
  const start = before.lastIndexOf('\n') + 1;
  const head = before.slice(start);
  const [tail, below = ''] = after.split('\n', 2);
  if (tail.trim()) {
    if (FIXED_LINE.test(tail.trim())) return true;
    if (head.trim()) return false;
    return STARTS_WITH_SIGN.test(tail) || isHeldByIndent(tail, before);
  }
  if (head.trim()) {
    const isOtherCode = /^ {0,3}\S/.test(removed) && isIndentedCode(head, before.slice(0, start));
    const isRow = head.replace(/\[\[[^[\]]*\]\]/g, '').includes('|');
    return isRow || FIXED_LINE.test(head.trim()) || isOtherCode;
  }
  if (below.trim().startsWith('</')) return false;
  const upper = before.slice(0, Math.max(0, start - 1));
  const above = upper.slice(upper.lastIndexOf('\n') + 1);
  return (
    NEEDS_BREAK_BELOW.test(above.trim()) ||
    NEEDS_BREAK_ABOVE.test(below.trim()) ||
    NEEDS_BREAK_BETWEEN.test(`${above.trim()}\n${below.trim()}`) ||
    isHeldByIndent(below, before) ||
    isIndentedCode(above, upper)
  );
}

function holderOf(line: string, before: string): string {
  const width = line.search(/\S|$/);
  const lines = before.split('\n');
  return lines.findLast((other) => other.trim() && other.search(/\S/) < width)?.trim() ?? '';
}

function isHeldByIndent(line: string, before: string): boolean {
  return /^[ \t]+\S/.test(line) && !/^(?:<|$)/.test(holderOf(line, before));
}

function isIndentedCode(line: string, before: string): boolean {
  if (!/^(?: {4}|\t)[ \t]*\S/.test(line)) return false;
  return !/^(?:<|[-+*]\s|\d+[.)]\s)/.test(holderOf(line, before));
}

function applyLineHunks(
  ytext: TextEdits,
  changes: readonly DiffChange[],
  replace: typeof replaceKeepingCommonEdges,
  writers: ReadonlySet<number>,
): void {
  let offset = 0;
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    const next = changes[i + 1];
    const added = next?.added ? next.value : '';
    const left = changes[i - 1]?.value ?? '';
    const right = changes[added ? i + 2 : i + 1]?.value ?? '';
    const line = { left, removed: change.value, added, right };
    if (change.removed && tryDeleteLines(ytext, offset, line, writers)) {
      offset += added.length;
      if (added) i++;
    } else if (change.removed && next?.added) {
      replace(ytext, offset, change.value, next.value);
      offset += next.value.length;
      i++;
    } else if (change.removed) {
      ytext.delete(offset, change.value.length);
    } else if (change.added) {
      ytext.insert(offset, change.value);
      offset += change.value.length;
    } else {
      offset += change.value.length;
    }
  }
}

function applyByPrefixSuffixMiddleReplace(
  ytext: TextEdits,
  currentText: string,
  newText: string,
  replace: typeof replaceKeepingCommonEdges,
  writers: ReadonlySet<number>,
): void {
  let prefixLen = 0;
  const minLen = Math.min(currentText.length, newText.length);
  while (
    prefixLen < minLen &&
    currentText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)
  ) {
    prefixLen++;
  }
  if (prefixLen > 0) {
    prefixLen = currentText.lastIndexOf('\n', prefixLen - 1) + 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    currentText.charCodeAt(currentText.length - 1 - suffixLen) ===
      newText.charCodeAt(newText.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }
  if (suffixLen > 0) {
    const curStart = currentText.length - suffixLen;
    const newStart = newText.length - suffixLen;
    const curAligned = curStart === 0 || currentText.charCodeAt(curStart - 1) === 10;
    const newAligned = newStart === 0 || newText.charCodeAt(newStart - 1) === 10;
    if (!(curAligned && newAligned)) {
      const firstNewline = currentText.indexOf('\n', curStart);
      suffixLen = firstNewline === -1 ? 0 : currentText.length - (firstNewline + 1);
    }
  }

  const removed = currentText.slice(prefixLen, currentText.length - suffixLen);
  const added = newText.slice(prefixLen, newText.length - suffixLen);
  const left = currentText.slice(0, prefixLen);
  const right = currentText.slice(currentText.length - suffixLen);
  if (tryDeleteLines(ytext, prefixLen, { left, removed, added, right }, writers)) return;
  replace(ytext, prefixLen, removed, added);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function commonEdges(removed: string, added: string): { prefixLen: number; suffixLen: number } {
  const shared = Math.min(removed.length, added.length);
  let prefixLen = 0;
  while (prefixLen < shared && removed.charCodeAt(prefixLen) === added.charCodeAt(prefixLen)) {
    prefixLen++;
  }
  if (prefixLen > 0 && isHighSurrogate(removed.charCodeAt(prefixLen - 1))) prefixLen--;

  let suffixLen = 0;
  while (
    suffixLen < shared - prefixLen &&
    removed.charCodeAt(removed.length - 1 - suffixLen) ===
      added.charCodeAt(added.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }
  if (suffixLen > 0 && isLowSurrogate(removed.charCodeAt(removed.length - suffixLen))) suffixLen--;
  return { prefixLen, suffixLen };
}

function insertThenDelete(
  ytext: TextEdits,
  offset: number,
  inserted: string,
  deleteLen: number,
): void {
  if (inserted.length > 0) ytext.insert(offset, inserted);
  if (deleteLen > 0) ytext.delete(offset + inserted.length, deleteLen);
}

function deleteThenInsert(
  ytext: TextEdits,
  offset: number,
  inserted: string,
  deleteLen: number,
): void {
  if (deleteLen > 0) ytext.delete(offset, deleteLen);
  if (inserted.length > 0) ytext.insert(offset, inserted);
}

function replaceWhitespace(
  ytext: TextEdits,
  offset: number,
  before: string,
  after: string,
): boolean {
  const edits: { at: number; insert: string; count: number }[] = [];
  let changedRuns = 0;
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    const start = i;
    const at = j;
    while (/\s/.test(before.charAt(i))) i++;
    while (/\s/.test(after.charAt(j))) j++;
    if (before[i] !== after[j]) return false;
    if (i !== start || j !== at) {
      const old = before.slice(start, i);
      const next = after.slice(at, j);
      const { prefixLen, suffixLen } = commonEdges(old, next);
      const removed = old.slice(prefixLen, old.length - suffixLen);
      const insert = next.slice(prefixLen, next.length - suffixLen);
      if (removed || insert) changedRuns++;
      if (changedRuns > MOST_SEPARATE_EDITS) return false;
      if (removed.includes('\n')) {
        const lineEnd = /^[ \t]*\r?\n(?=[ \t]*$)/.exec(old)?.[0].length;
        if (lineEnd === undefined || !/^[ \t]+$/.test(next)) return false;
        const first = lineEnd === old.length ? old.search(/\r?\n/) : lineEnd;
        edits.push({ at: at + first, insert: next, count: old.length - first });
        edits.push({ at, insert: '', count: first });
      } else if (removed || insert)
        edits.push({ at: at + prefixLen, insert, count: removed.length });
    }
    i++;
    j++;
  }
  for (const edit of edits) insertThenDelete(ytext, offset + edit.at, edit.insert, edit.count);
  return true;
}

function takenOutInOnePiece(removed: string, added: string): { letters: number; end: number } {
  let letters = 0;
  let end = 0;
  let shift = 0;
  const counter: TextEdits = {
    insert(_index, text) {
      shift += text.length;
    },
    delete(index, length) {
      letters += length;
      end = index - shift + length;
      shift -= length;
    },
  };
  replaceKeepingCommonEdges(counter, 0, removed, added);
  return { letters, end };
}

function escapedSigns(text: string): ReadonlySet<number> {
  const pairs = Array.from(text.matchAll(/\\[!-/:-@[-`{-~]/g));
  return new Set(pairs.filter(([pair]) => pair !== '\\\\').map(({ index }) => index + 1));
}

export function replaceKeepingLetters(
  ytext: TextEdits,
  offset: number,
  removed: string,
  added: string,
): void {
  const wasEscaped = escapedSigns(removed);
  const isEscaped = escapedSigns(added);
  const inFront: { at: number; adds: boolean }[] = [];
  let oldStart = 0;
  let newStart = 0;
  while (oldStart < removed.length && newStart < added.length) {
    const was = wasEscaped.has(oldStart + 1);
    const is = isEscaped.has(newStart + 1);
    if (removed[oldStart + Number(was)] !== added[newStart + Number(is)]) break;
    if (was !== is) inFront.push({ at: oldStart, adds: is });
    oldStart += was ? 2 : 1;
    newStart += is ? 2 : 1;
  }
  const behind: typeof inFront = [];
  let oldEnd = removed.length;
  let newEnd = added.length;
  while (oldEnd > oldStart && newEnd > newStart && removed[oldEnd - 1] === added[newEnd - 1]) {
    const was = wasEscaped.has(oldEnd - 1);
    const is = isEscaped.has(newEnd - 1);
    oldEnd -= was ? 2 : 1;
    newEnd -= is ? 2 : 1;
    if (was !== is) behind.push({ at: oldEnd, adds: is });
  }
  const backslashes = [...behind, ...inFront.reverse()];
  const spelled = added.slice(0, newStart) + removed.slice(oldStart, oldEnd) + added.slice(newEnd);
  const onePiece = takenOutInOnePiece(removed, added);
  const steps = backslashes.map(({ at, adds }) => {
    if (!adds) return { at, inserted: '', deleteLen: 1 };
    const signStays = at >= onePiece.end;
    return signStays
      ? { at, inserted: '\\', deleteLen: 0 }
      : { at, inserted: `\\${removed[at]}`, deleteLen: 1 };
  });
  const inSteps = steps.reduce(
    (letters, { deleteLen }) => letters + deleteLen,
    takenOutInOnePiece(spelled, added).letters,
  );
  if (steps.length > MOST_SEPARATE_EDITS || onePiece.letters <= inSteps) {
    replaceKeepingCommonEdges(ytext, offset, removed, added);
    return;
  }
  for (const { at, inserted, deleteLen } of steps) {
    const startsLine = at === 0 || removed[at - 1] === '\n';
    const replace = startsLine ? deleteThenInsert : insertThenDelete;
    replace(ytext, offset + at, inserted, deleteLen);
  }
  if (spelled !== added) replaceKeepingCommonEdges(ytext, offset, spelled, added);
}

export function replaceKeepingCommonEdges(
  ytext: TextEdits,
  offset: number,
  removed: string,
  added: string,
): void {
  let { prefixLen, suffixLen } = commonEdges(removed, added);
  const deleteEnd = removed.length - suffixLen;
  const start = removed.slice(0, prefixLen).trimEnd().length;
  const tail = removed.slice(deleteEnd).trimStart().length;
  const before = removed.slice(start, removed.length - tail);
  const after = added.slice(start, added.length - tail);
  if (before && after && replaceWhitespace(ytext, offset + start, before, after)) return;
  const anchorsMidLine =
    deleteEnd > 0 &&
    removed.charCodeAt(deleteEnd - 1) !== NEWLINE &&
    removed.lastIndexOf('\n', deleteEnd - 1) < prefixLen;
  if (!anchorsMidLine) {
    prefixLen = 0;
    suffixLen = 0;
  }

  const deleteLen = removed.length - prefixLen - suffixLen;
  const insertStr = added.slice(prefixLen, added.length - suffixLen);
  const replace = prefixLen > 0 ? insertThenDelete : deleteThenInsert;
  replace(ytext, offset + prefixLen, insertStr, deleteLen);
}
