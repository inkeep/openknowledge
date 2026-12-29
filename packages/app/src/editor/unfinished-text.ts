import type { JSONContent } from '@tiptap/core';

const NEXT_LETTER = '\uE000';

function withoutNextLetter(node: JSONContent): JSONContent {
  const last = node.content?.at(-1);
  if (!last) return node;
  const rest = node.content?.slice(0, -1) ?? [];
  if (last.type !== 'text') return { ...node, content: [...rest, withoutNextLetter(last)] };
  if (!last.text?.endsWith(NEXT_LETTER)) return node;
  const text = last.text.slice(0, -NEXT_LETTER.length);
  return { ...node, content: text ? [...rest, { ...last, text }] : rest };
}

function countNextLetters(page: JSONContent): number {
  return JSON.stringify(page).split(NEXT_LETTER).length;
}

function shownText({ text, content = [] }: JSONContent): string {
  return text ?? content.map(shownText).join('');
}

function findAtEnd(node: JSONContent | undefined, type: string): JSONContent | undefined {
  return !node || node.type === type ? node : findAtEnd(node.content?.at(-1), type);
}

function hasCellTooMany(page: JSONContent): boolean {
  const rows = findAtEnd(page, 'table')?.content ?? [];
  const columns = rows.at(0)?.content?.length ?? 0;
  return (rows.at(-1)?.content?.length ?? 0) > columns;
}

export function parseUnfinishedText(
  text: string,
  parse: (markdown: string) => JSONContent,
): JSONContent {
  const finished = parse(text);
  if (!/\s$/.test(text)) return finished;
  const unfinished = withoutNextLetter(parse(text + NEXT_LETTER));
  const goesOn =
    !findAtEnd(finished, 'thematicBreak') &&
    !hasCellTooMany(unfinished) &&
    shownText(unfinished).trimEnd().length <= shownText(finished).trimEnd().length &&
    countNextLetters(unfinished) === countNextLetters(finished);
  const isOnNewLine = /\n\s*$/.test(text) && !(goesOn && findAtEnd(finished, 'codeBlock'));
  if (!isOnNewLine) return goesOn ? unfinished : finished;
  const blocks = finished.content ?? [];
  const last = blocks.at(-1);
  const hasEmptyLine = last?.type === 'paragraph' && !last.content?.length;
  return hasEmptyLine ? finished : { ...finished, content: [...blocks, { type: 'paragraph' }] };
}
