import type { Node as PmNode } from '@tiptap/pm/model';
import { commentLeafText } from '../comments/leaf-text.ts';
import { decodeEntityRefs } from '../markdown/entity-ref-guard.ts';
import type { MarkdownManager } from '../markdown/index.ts';
import { withoutMarkdownComments } from '../markdown/without-comments.ts';
import {
  appHeadingName,
  headingEntry,
  headingFinder,
  pageAnchorText,
  publishedHeadingText,
} from './heading-scan.ts';
import { disambiguateSlug, type HeadingEntry, toWikiLinkSlug } from './slug.ts';

export interface HeadingToLink extends HeadingEntry {
  readonly alias?: string;
}

interface HeadingReadings {
  readonly letters: string;
  readonly lettersOfLabels: string;
  readonly id: string;
  readonly idOfWordsAlone: string;
  readonly words: string;
  readonly wordsAlone: string;
}

export interface ShownHeading {
  readonly words: string;
  readonly readings: HeadingReadings;
  readonly label: string | undefined;
  readonly names: readonly string[];
  readonly certainName: string | null;
}

const NOTE_RE = /%%|<!--/;
const NOTE_IN_PAGE_RE = /%%|<!--|"type":"comment"/;
const HEADING_MARK_RE = /^#{1,6}(?:[ \t]+|$)/;
const NOT_WORDS_RE =
  /!\[\[[^\]]*\]\]|!\[(?:[^[\]]|\[[^[\]]*\])*\](?:\((?:[^()]|\([^()]*\))*\)|\[[^[\]]*\])?|<\/?[A-Za-z@][^<>]*>|\{[^{}]*\}|\[\^[^[\]]*\]|\$(?=\S)[^$]*[^\s$]\$(?!\d)/g;
const LINK_TARGET_RE = /(?<=\])\((?:[^()]|\([^()]*\))*\)|(?<=\[\[)[^[\]|]*\|/g;
const LINK_WITHOUT_WORDS_RE = /\[\s*\](?:\((?:[^()]|\([^()]*\))*\)|\[[^[\]]*\])?/g;
const NOT_IN_LABEL_RE = /[[\]|<>{}\\%_]/;
const PUBLISHED_CONTENT_ID = 'content';

function onOneLine(words: string): string {
  return words.trim().replace(/\s+/g, ' ');
}

function wordsAlone(heading: string): string {
  return heading.replace(NOT_WORDS_RE, '').replace(LINK_WITHOUT_WORDS_RE, '');
}

function wordsIn(heading: string): string {
  return onOneLine(decodeEntityRefs(pageAnchorText(heading, () => true, true)));
}

function nameOf(heading: string, isDefined?: () => boolean): string {
  return headingEntry(1, heading, new Map(), isDefined)?.slug ?? '';
}

function readingsOf(heading: string): HeadingReadings {
  const alone = wordsAlone(heading);
  return {
    letters: heading,
    lettersOfLabels: heading.replace(LINK_TARGET_RE, ''),
    id: nameOf(heading),
    idOfWordsAlone: nameOf(alone),
    words: wordsIn(heading),
    wordsAlone: wordsIn(alone),
  };
}

function withoutNotes(text: string): ShownHeading | null {
  if (!NOTE_RE.test(text)) return null;
  const shown = withoutMarkdownComments(`# ${text}`).replace(HEADING_MARK_RE, '');
  if (shown === text) return null;
  const readings = readingsOf(shown);
  const { id, words } = readings;
  const names = [id, nameOf(shown, () => true)];
  const isWordsAlone = wordsAlone(shown) === shown;
  const isCertain =
    isWordsAlone &&
    id !== PUBLISHED_CONTENT_ID &&
    [...names, ...Object.values(readings).map(toWikiLinkSlug)].every((name) => name === id);
  return {
    words,
    readings,
    label: isWordsAlone && !NOT_IN_LABEL_RE.test(words) ? words : undefined,
    names: [...new Set(names)].filter((name) => name !== ''),
    certainName: (isCertain && id) || null,
  };
}

export function shownHeadingIn(
  heading: PmNode,
  manager: Pick<MarkdownManager, 'serialize'>,
): ShownHeading | null {
  const json = heading.toJSON();
  if (!NOTE_IN_PAGE_RE.test(JSON.stringify(json))) return null;
  const markdown = manager.serialize({ type: 'doc', content: [json] });
  return withoutNotes(markdown.trim().replace(HEADING_MARK_RE, ''));
}

export function headingReadingsIn(heading: PmNode): HeadingReadings {
  const letters = publishedHeadingText(heading);
  const words = heading.textBetween(0, heading.content.size, null, (leaf) => commentLeafText(leaf));
  return {
    letters,
    lettersOfLabels: letters,
    id: appHeadingName(heading, new Map()),
    idOfWordsAlone: heading.textContent || words,
    words,
    wordsAlone: wordsAlone(letters),
  };
}

function readLinkTargets<T extends HeadingEntry>(headings: readonly T[], markdown: string) {
  const findNamed = headingFinder(headings, markdown);
  let shown: (ShownHeading | null)[] | undefined;
  const readShown = () => {
    shown ??= headings.map(({ text }) => withoutNotes(text));
    return shown;
  };
  const find = (anchor: string): T | undefined => {
    const named = findNamed(anchor);
    const name = toWikiLinkSlug(anchor);
    if (named || name === '') return named;
    return headings[readShown().findIndex((heading) => heading?.names.includes(name))];
  };
  return { readShown, find };
}

export function findMarkdownHeading<T extends HeadingEntry>(
  headings: readonly T[],
  anchor: string,
  markdown: string,
): T | undefined {
  return readLinkTargets(headings, markdown).find(anchor);
}

function lettersIn(name: string): string {
  return name.replaceAll('-', '');
}

export function namesNoOtherHeadingHas(
  headings: readonly (ShownHeading | null)[],
  readingsAt: (index: number) => HeadingReadings,
): (string | null)[] {
  const certain = headings.map((shown) => shown?.certainName ?? null);
  if (certain.every((name) => name === null)) return certain;
  const counted = new Map<string, Map<string, number>>();
  const holders = new Map<string, number>();
  headings.forEach((shown, at) => {
    const taken = new Set(shown?.names.map(lettersIn));
    for (const [reading, text] of Object.entries(shown?.readings ?? readingsAt(at))) {
      const counts = counted.get(reading) ?? new Map<string, number>();
      counted.set(reading, counts);
      const letters = lettersIn(toWikiLinkSlug(text));
      taken.add(letters).add(lettersIn(disambiguateSlug(letters, counts)));
    }
    for (const letters of taken) holders.set(letters, (holders.get(letters) ?? 0) + 1);
  });
  return certain.map((name) => (name !== null && holders.get(lettersIn(name)) === 1 ? name : null));
}

function namedByShownWords(headings: readonly HeadingEntry[]) {
  const { readShown, find } = readLinkTargets(headings, '');
  const all = readShown();
  const names = namesNoOtherHeadingHas(all, (at) => readingsOf(headings[at].text));
  return all.map((shown, at) => {
    const heading = headings[at];
    const name = names[at];
    return { heading, shown, name: name !== null && find(name) === heading ? name : null };
  });
}

export function shownLinkNames(headings: readonly HeadingEntry[]): (string | null)[] {
  return namedByShownWords(headings).map(({ name }) => name);
}

export function linkByShownWords(
  heading: HeadingEntry,
  { words, label: alias }: ShownHeading,
  name: string | null,
): HeadingToLink[] {
  if (words === '') return [];
  return [name === null ? { ...heading, alias } : { ...heading, text: words, slug: name }];
}

export function headingsToLink(headings: readonly HeadingEntry[]): HeadingToLink[] {
  return namedByShownWords(headings).flatMap(({ heading, shown, name }) =>
    shown === null ? [heading] : linkByShownWords(heading, shown, name),
  );
}
