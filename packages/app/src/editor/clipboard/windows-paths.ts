import type { JSONContent } from '@tiptap/core';

const SHORTCUT = String.raw`%[\w()]+%|\$\{?[a-z_][\w:]*\}?|~|\.{1,2}|\\\\[\p{L}\p{N}_.$-]+`;
const START = String.raw`(?<![\w.:\\])(?:[a-z]:\\|(?:${SHORTCUT})\\(?=[.<\p{L}\p{N}]))`;
const WORD = new RegExp(
  String.raw`"${START}[^"\n]*"|'${START}[^'\n]*'|(?:<[^<>"\n]*>|[^\s"])+`,
  'giu',
);
const PATH = new RegExp(START, 'iu');
const LITERAL_BACKSLASH = /(?<!\\)(?:\\\\)*\\[\p{L}\p{N}]/u;
const LOST = /(?<![\\w])\\(?=[.%])|(?<=^["'(]*|[;,=']|\w\w:)\\(?=\\[\p{L}\p{N}_.$-]+\\[^\\\s])/giu;
const LOST_BEFORE_PLACEHOLDER = /(?<=[\p{L}\p{N}%>):])\\(?=<[^<>\\]+>(?:[\\"').,;:]|$))/gu;

export function keepWindowsPaths({ content = [] }: JSONContent): void {
  let source = '';
  const escapes = new Map<number, JSONContent>();
  for (const child of content) {
    keepWindowsPaths(child);
    const marks = child.marks?.map(({ type }) => type) ?? [];
    if (!child.text || marks.includes('code')) {
      source += '\n';
    } else if (marks.includes('escapeMark')) {
      escapes.set(source.length, child);
      source += child.text.replace(/./g, '\\$&');
    } else {
      source += child.text;
    }
  }

  const lost = new Set<number>();
  for (const { 0: word, index } of source.matchAll(WORD)) {
    const isPath = PATH.test(word);
    if (!isPath && !LITERAL_BACKSLASH.test(word)) continue;
    for (const backslash of word.matchAll(LOST)) lost.add(index + backslash.index);
    if (!isPath) continue;
    for (const backslash of word.matchAll(LOST_BEFORE_PLACEHOLDER))
      lost.add(index + backslash.index);
  }
  for (const [start, run] of escapes) {
    run.text = run.text?.replace(/./g, (sign, at: number) =>
      lost.has(start + 2 * at) ? `\\${sign}` : sign,
    );
  }
}
