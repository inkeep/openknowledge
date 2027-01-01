import { documentBodyLineEnding, spellLineEndings } from '@inkeep/openknowledge-core';
import { withOpenEnd } from './changed-lines.ts';
import {
  type ChangedLines,
  carriedOver,
  changedLines,
  linesOf,
  type NewForm,
  rowByRow,
} from './line-forms.ts';

function tagsLeftOpen(lines: readonly string[]): number {
  const tags = lines.join('').match(/<\/?mark>/g) ?? [];
  return tags.reduce((open, tag) => open + (tag === '<mark>' ? 1 : -1), 0);
}

function highlightsInTags(signed: readonly string[], tagged: readonly string[]): NewForm[] {
  const highlights: NewForm[] = [];
  let first: ChangedLines | undefined;
  let open = 0;
  for (const change of (changedLines(signed, tagged) ?? []).flatMap(rowByRow)) {
    first ??= change;
    open += tagsLeftOpen(tagged.slice(change.nowFrom, change.nowTo));
    open -= tagsLeftOpen(signed.slice(change.from, change.to));
    if (open > 0) continue;
    const now = tagged.slice(first.nowFrom, change.nowTo);
    highlights.push({ from: first.from, to: change.to, now });
    first = undefined;
  }
  return highlights;
}

const LIST_NUMBER = /^([\s>]*)\d{1,9}(?=[.)]\s)/;

const withoutNumber = (line: string): string => line.replace(LIST_NUMBER, '$1');

function numberedAs(own: readonly string[], lines: readonly string[]): string[] {
  const numbers = own.flatMap((line) => LIST_NUMBER.exec(line)?.[0] ?? []);
  return lines.map((line) => line.replace(LIST_NUMBER, (number) => numbers.shift() ?? number));
}

function withSigns(
  lines: readonly string[],
  highlights: readonly NewForm[],
  signed: readonly string[],
): string[] {
  const signedLineOf = new Map(
    highlights
      .filter(({ from, to, now }) => now.length === to - from)
      .flatMap(({ from, now }) =>
        now.map((line, row) => [withoutNumber(line), withoutNumber(signed[from + row])]),
      ),
  );
  return lines.map(withoutNumber).map((line) => signedLineOf.get(line) ?? line);
}

export function highlightTagsFor(
  text: string,
  printedWithSigns: string,
  printed: string,
): readonly NewForm[] {
  const lineEnd = documentBodyLineEnding(text);
  const [signed, tagged] = [printedWithSigns, printed].map((page) =>
    linesOf(spellLineEndings(page, lineEnd)),
  );
  const highlights = highlightsInTags(signed, tagged);
  const isOpenAtEnd = !text.endsWith('\n');
  const lines = linesOf(isOpenAtEnd ? text + lineEnd : text);
  const inSigns = withSigns(lines, highlights, signed).join('');
  const printedLines = signed.map(withoutNumber).join('');
  const standing = carriedOver(highlights, printedLines, inSigns)?.standing ?? [];
  const tags = standing
    .map(({ from, to, now }) => ({ from, to, now: numberedAs(lines.slice(from, to), now) }))
    .filter(({ from, to, now }) => lines.slice(from, to).join('') !== now.join(''));
  return isOpenAtEnd ? withOpenEnd(tags, lines) : tags;
}
