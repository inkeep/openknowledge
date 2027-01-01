import { createCodeFenceTracker, documentBodyLineEnding } from '@inkeep/openknowledge-core';
import type * as Y from 'yjs';
import { carriedOver, inNewSpelling, linesOf, type NewForm, placesIn } from './line-forms.ts';
import type { MarkdownParseEmbedResolver } from './markdown-parse.ts';
import { keepStoredPage } from './server-observer-extension.ts';
import type { TextAuthorship } from './storage/providers.ts';
import { waitingSteps } from './waiting-spelling.ts';

interface FileVersions {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

function signsIn(lines: readonly string[]): string {
  const signs = lines
    .join('')
    .replace(/&#x20;|[\s\\]/g, '')
    .replaceAll('"', "'");
  const letters = signs.replace(/[^\p{L}\p{M}\p{N}]/gu, '');
  const others = signs.replace(/[\p{L}\p{M}\p{N}]/gu, '');
  return letters + Array.from(others).sort().join('');
}

const isThere = (places: readonly (number | undefined)[]): boolean =>
  places.every((place) => place !== undefined);

export function inTodaysSpelling(
  { base, ours, theirs }: FileVersions,
  synced: { readonly page: Y.Doc; readonly authorship: TextAuthorship },
  embeds: MarkdownParseEmbedResolver | undefined,
): Pick<FileVersions, 'base' | 'theirs'> | undefined {
  const { page, authorship } = synced;
  if (
    authorship.textInStep !== base ||
    documentBodyLineEnding(theirs) !== documentBodyLineEnding(base)
  )
    return undefined;
  keepStoredPage(page, embeds, () => authorship);
  const waiting = waitingSteps(page);
  if (waiting?.lines.source !== base) return undefined;
  const { highlights } = waiting;
  const [lines, linesToday] = [base, highlights.source].map(linesOf);
  const theirLines = linesOf(theirs);
  const oldInOurs = placesIn(linesOf(ours), lines);
  const newInOurs = placesIn(linesOf(ours), linesToday);
  const oldInTheirs = placesIn(theirLines, lines);
  const newInTheirs = placesIn(theirLines, linesToday);
  if (!oldInOurs || !newInOurs || !oldInTheirs || !newInTheirs) return undefined;
  let added = 0;
  const losesNothing = waiting.lines.forms.filter(({ from, to, now }) => {
    const [start, end] = [from + added, from + added + now.length];
    added += now.length - (to - from);
    const isOldHere = isThere(oldInOurs.slice(from, to)) && !isThere(newInOurs.slice(start, end));
    const isNewThere = isThere(newInTheirs.slice(start, end));
    return !isOldHere && (isNewThere || signsIn(now) === signsIn(lines.slice(from, to)));
  });
  const inTags = carriedOver(highlights.forms, highlights.source, ours)?.ended;
  const tags = highlights.forms.filter((form) => inTags?.has(form));
  if (losesNothing.length === 0 && tags.length === 0) return undefined;
  const respell = (version: string, forms: readonly NewForm[]): string => {
    const steps = [
      { source: base, forms },
      { ...highlights, forms: tags },
    ];
    return inNewSpelling(version, steps)?.text ?? version;
  };
  const isFenced = createCodeFenceTracker();
  const isCode = theirLines.map((line) => isFenced(line.trimEnd()));
  const inTheirs = losesNothing.filter(({ from }) => !isCode[oldInTheirs[from] ?? -1]);
  return { base: respell(base, losesNothing), theirs: respell(theirs, inTheirs) };
}
