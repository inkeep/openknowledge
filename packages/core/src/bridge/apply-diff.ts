import { diffWordsWithSpace } from 'diff';
import type * as Y from 'yjs';
import { alignTokens } from './align-tokens.ts';
import { type DiffChange, diffLinesFast } from './diff-lines.ts';
import { propertySources } from './frontmatter-region.ts';

export type TextEdits = Pick<Y.Text, 'insert' | 'delete'>;

export const APPLY_FAST_DIFF_MAX_BYTES = 256 * 1024;

const NEWLINE = 10;

export function applyIncrementalDiff(ytext: TextEdits, currentText: string, newText: string): void {
  if (currentText === newText) return;
  applyLineHunks(ytext, diffLinesFast(currentText, newText));
}

export function textAtOffset(text: TextEdits, offset: number): TextEdits {
  return {
    insert: (at, value) => text.insert(offset + at, value),
    delete: (at, count) => text.delete(offset + at, count),
  };
}

function splitAtFences(block: string): { open: string; yaml: string; close: string } {
  const start = block.indexOf('\n') + 1;
  const end = block.lastIndexOf('---');
  return { open: block.slice(0, start), yaml: block.slice(start, end), close: block.slice(end) };
}

export function applyFrontmatterDiff(ytext: TextEdits, before: string, after: string): void {
  if (before === '' || after === '') {
    applyFastDiff(ytext, before, after);
    return;
  }
  const old = splitAtFences(before);
  const next = splitAtFences(after);
  const start = old.open.length;
  applyFastDiff(textAtOffset(ytext, start + old.yaml.length), old.close, next.close);
  applyPropertyDiff(textAtOffset(ytext, start), old.yaml, next.yaml);
  applyFastDiff(ytext, old.open, next.open);
}

function applyPropertyDiff(ytext: TextEdits, before: string, after: string): void {
  if (before === after) return;
  const base = propertySources(before);
  const parts = propertySources(after);
  if (!base?.length || !parts?.length) {
    applyFastDiff(ytext, before, after);
    return;
  }
  let offset = 0;
  let cursor = 0;
  for (const { baseStart, baseEnd, sideStart, sideEnd } of alignTokens(parts, base)) {
    offset += base.slice(cursor, sideStart).join('').length;
    const added = parts.slice(baseStart, baseEnd).join('');
    ytext.insert(offset, added);
    offset += added.length;
    ytext.delete(offset, base.slice(sideStart, sideEnd).join('').length);
    cursor = sideEnd;
  }
}

export function applyFastDiff(ytext: TextEdits, currentText: string, newText: string): void {
  applyDiff(ytext, currentText, newText, replaceKeepingCommonEdges);
}

export function applySourceEdits(ytext: TextEdits, before: string, after: string): void {
  applyDiff(ytext, before, after, replaceInlineEdits);
}

export function applyDiff(
  ytext: TextEdits,
  currentText: string,
  newText: string,
  replace: typeof replaceKeepingCommonEdges,
): void {
  if (currentText === newText) return;
  if (
    currentText.length > APPLY_FAST_DIFF_MAX_BYTES ||
    newText.length > APPLY_FAST_DIFF_MAX_BYTES
  ) {
    applyByPrefixSuffixMiddleReplace(ytext, currentText, newText, replace);
    return;
  }
  applyLineHunks(ytext, diffLinesFast(currentText, newText), replace);
}

function replaceInlineEdits(ytext: TextEdits, offset: number, before: string, after: string): void {
  const endsInBreak = before.endsWith('\n') && after.endsWith('\n');
  const oldLine = endsInBreak ? before.slice(0, -1) : before;
  const newLine = endsInBreak ? after.slice(0, -1) : after;
  if (!oldLine.includes('\n') && !newLine.includes('\n')) {
    const changes = diffWordsWithSpace(oldLine, newLine, {
      maxEditLength: Math.ceil(1_000_000 / Math.max(1, oldLine.length + newLine.length)),
    });
    if (changes !== undefined) {
      let oldStart = 0;
      let newStart = 0;
      let oldPos = 0;
      let newPos = 0;
      const applyThrough = (oldEnd: number, newEnd: number) => {
        if (oldEnd !== oldStart || newEnd !== newStart) {
          replaceKeepingCommonEdges(
            ytext,
            offset + newStart,
            before.slice(oldStart, oldEnd),
            after.slice(newStart, newEnd),
          );
        }
      };
      for (const change of changes) {
        if (!change.added && !change.removed && /[\p{L}\p{N}\p{S}]/u.test(change.value)) {
          applyThrough(oldPos, newPos);
          oldStart = oldPos + change.value.length;
          newStart = newPos + change.value.length;
        }
        if (!change.added) oldPos += change.value.length;
        if (!change.removed) newPos += change.value.length;
      }
      applyThrough(before.length, after.length);
      return;
    }
  }
  replaceKeepingCommonEdges(ytext, offset, before, after);
}

function applyLineHunks(
  ytext: TextEdits,
  changes: readonly DiffChange[],
  replace = replaceKeepingCommonEdges,
): void {
  let offset = 0;
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    const next = changes[i + 1];
    if (change.removed && next?.added) {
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

  replace(
    ytext,
    prefixLen,
    currentText.slice(prefixLen, currentText.length - suffixLen),
    newText.slice(prefixLen, newText.length - suffixLen),
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function replaceKeepingCommonEdges(
  ytext: TextEdits,
  offset: number,
  removed: string,
  added: string,
): void {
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

  const deleteEnd = removed.length - suffixLen;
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
  const middleStart = offset + prefixLen;
  if (prefixLen > 0) {
    if (insertStr.length > 0) ytext.insert(middleStart, insertStr);
    if (deleteLen > 0) ytext.delete(middleStart + insertStr.length, deleteLen);
    return;
  }
  if (deleteLen > 0) ytext.delete(middleStart, deleteLen);
  if (insertStr.length > 0) ytext.insert(middleStart, insertStr);
}
