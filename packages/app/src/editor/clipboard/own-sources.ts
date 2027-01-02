import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core/frontmatter/record';
import { type MdastNode, parseMarkdownToMdast } from '@inkeep/openknowledge-core/markdown';
import {
  maskMarkdownCode,
  singleDollarFormulas,
} from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import { replaceHtmlTags } from '@inkeep/openknowledge-core/markdown/raw-html';
import { normalizeReferenceLabel as normalized } from '@inkeep/openknowledge-core/markdown/reference-label';
import { Fragment, type Node } from '@tiptap/pm/model';
import { getSharedMarkdownManager, getSharedSchema } from '../utils/md-singleton.ts';

const ADDRESS_RE = /^<?(?:[#/]|\.\.?\/|www\.|[a-z][\w+.-]+:\S|\S+\.[a-z][a-z\d]{1,5}(?![\w.]))/i;

const PATH_OR_FILE_RE = /\/|\.[a-z][a-z\d]{1,5}$/i;

type Labels = ReadonlyMap<string, string>;

function nameOf({ type, attrs }: Node): string | null {
  switch (type.name) {
    case 'linkRefDef':
      return normalized(attrs.label);
    case 'imageReference':
      return normalized(attrs.identifier);
    case 'footnoteDefinition':
    case 'footnoteReference':
      return `^${normalized(String(attrs.identifier))}`;
    default:
      return null;
  }
}

function sourcesIn(content: Fragment): Map<string, Node> {
  const sources = new Map<string, Node>();
  content.descendants((node) => {
    if (node.type.name !== 'linkRefDef' && node.type.name !== 'footnoteDefinition') return;
    const name = nameOf(node);
    if (name && !sources.has(name)) sources.set(name, node);
  });
  return sources;
}

function read(markdown: string): Map<string, Node> {
  const page = getSharedMarkdownManager().parseWithFallback(markdown);
  return sourcesIn(getSharedSchema().nodeFromJSON(page).content);
}

function write(content: Fragment): string {
  return getSharedMarkdownManager().serialize({ type: 'doc', content: content.toJSON() });
}

function saysOf({ type, attrs, content }: Node): string {
  return type.name === 'linkRefDef' ? `${attrs.href}\n${attrs.title ?? ''}` : write(content);
}

const namesOfSources = (markdown: string) =>
  Array.from(markdown.matchAll(/\[([^\]\n]+)\]:/g), ([, label]) => normalized(label));

const LABEL_RE = /\[([^[\]\n]+)\]/g;

const namesIn = (markdown: string) =>
  Array.from(markdown.matchAll(LABEL_RE), ([, label]) => normalized(label));

interface Spot {
  readonly name: string;
  readonly start: number;
  readonly from: number;
  readonly to: number;
  readonly words: string;
  readonly address: string;
  readonly isSource: boolean;
  readonly isLink: boolean;
  readonly isClear: boolean;
  readonly isNamedByItsWords: boolean;
}

const LONGEST_KEY = 100;
const BEHIND_WORD_RE =
  /(?:(?:(?![\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}])[\p{L}\p{M}\d]|\))_*|\?\.|(?:=|["']:)\s?)(?:\[[^[\]\n]*\])*$/u;
const BEHIND_LETTER_RE = /\p{L}_*(?:\[[^[\]\n]*\])*$/u;
const NUMBER_OR_LETTER_RE = /^(?:\P{L}+|\p{L})$/u;

function mayBeIndex(shown: string, before: string): boolean {
  return (
    BEHIND_WORD_RE.test(before) ||
    (BEHIND_LETTER_RE.test(before) && NUMBER_OR_LETTER_RE.test(shown))
  );
}

function spotsIn(markdown: string, node: MdastNode, pastedAt: number): Spot[] {
  const spots =
    'children' in node ? node.children.flatMap((child) => spotsIn(markdown, child, pastedAt)) : [];
  if (!('identifier' in node)) return spots;
  const isNote = node.type.startsWith('footnote');
  const name = (isNote ? '^' : '') + normalized(node.label ?? node.identifier);
  const start = Number(node.position?.start.offset);
  const end = Number(node.position?.end.offset);
  const isSource = node.type === 'definition' || node.type === 'footnoteDefinition';
  const kind = 'referenceType' in node ? node.referenceType : 'full';
  const isNamedByItsWords = kind === 'shortcut';
  const from = isSource || isNamedByItsWords ? start : markdown.lastIndexOf('[', end - 1);
  const to = isSource ? markdown.indexOf(']', start) + 1 : end;
  const words = markdown.slice(from, to);
  const [, said] = /^!?\[(.*)\]$/s.exec(words) ?? [];
  const isAsRead = said !== undefined && normalized(said) === (kind === 'collapsed' ? '' : name);
  const shown = normalized(markdown.slice(start, from).replace(/^!?\[|\]$/g, ''));
  const before = markdown.slice(Math.max(pastedAt, start - LONGEST_KEY), start);
  const isClear = isAsRead && (isSource || isNote || !mayBeIndex(shown, before));
  const isLink = !isSource && (node.type !== 'linkReference' || shown !== '');
  const address = node.type === 'definition' ? node.url : '';
  const own = { name, start, from, to, words, address, isSource, isLink, isClear };
  return [...spots, { ...own, isNamedByItsWords }];
}

const EXAMPLE_OR_ADDRESS_RE = /<(pre|code)\b[^>]*>[\s\S]*?<\/\1\s*>|<[a-z][\w+.-]*:[^\s<>]*>/gi;

function proseIn(pasted: string): (at: number) => boolean {
  const letters = pasted.replaceAll('[', '(').replaceAll(']', ')');
  const blank = (text: string) => ' '.repeat(text.length);
  const withoutExamples = maskMarkdownCode(letters).replace(EXAMPLE_OR_ADDRESS_RE, blank);
  const prose = replaceHtmlTags(withoutExamples, blank);
  return (at) => prose[at] === letters[at];
}

interface Lines {
  readonly markdown: string;
  readonly start: number;
  readonly end: number;
  readonly spots: readonly Spot[];
}

function readPasted(before: string, pasted: string, after: string): Lines | null {
  const markdown = before + pasted + after;
  const start = before.length;
  const end = start + pasted.length;
  const isSetIn = ({ position }: MdastNode) => {
    const at = Number(position?.start.offset);
    return /^(?: {4}|\t)/.test(markdown.slice(markdown.lastIndexOf('\n', at - 1) + 1, at));
  };
  try {
    const { children } = parseMarkdownToMdast(markdown);
    const isProse = proseIn(pasted);
    const formulas = singleDollarFormulas(pasted);
    const spots = children
      .flatMap((block) => {
        const own = spotsIn(markdown, block, start);
        return isSetIn(block) ? own.map((spot) => ({ ...spot, isClear: false })) : own;
      })
      .filter(({ from, to }) => from >= start && to <= end && isProse(from - start))
      .map((spot) => {
        const at = spot.from - start;
        const isInFormula = formulas.some((formula) => formula.start <= at && at < formula.end);
        return isInFormula ? { ...spot, isClear: false } : spot;
      });
    return { markdown, start, end, spots: withoutUnclearNames(spots, pasted, start, isProse) };
  } catch {
    return null;
  }
}

function withoutUnclearNames(
  spots: readonly Spot[],
  pasted: string,
  pastedAt: number,
  isProse: (at: number) => boolean,
): Spot[] {
  const clear = spots.filter(({ isClear }) => isClear);
  const cited = new Set(clear.filter(({ isSource }) => !isSource).map(({ name }) => name));
  const unclear = new Set(spots.filter(({ isClear }) => !isClear).map(({ name }) => name));
  for (const { index, 1: label } of pasted.matchAll(LABEL_RE)) {
    const at = pastedAt + index;
    const name = normalized(label);
    const isInMark = clear.some(({ start, to }) => start <= at && at < to);
    if (!isInMark && (isProse(index) || !cited.has(name))) unclear.add(name);
  }
  return clear.filter(({ name }) => !unclear.has(name));
}

function sourcesWithTheirMarks(spots: readonly Spot[]): Spot[] {
  const isListOfAddresses = spots.every(({ isSource, name }) => isSource && !name.startsWith('^'));
  if (isListOfAddresses) return [];
  return Array.from(Map.groupBy(spots, ({ name }) => name).values())
    .filter((own) => {
      const source = own.find(({ isSource }) => isSource);
      if (!source || source.name.startsWith('^')) return source !== undefined;
      const isLinked = own.some(({ isLink }) => isLink) && PATH_OR_FILE_RE.test(source.address);
      return isLinked || ADDRESS_RE.test(source.address);
    })
    .flat()
    .sort((a, b) => a.from - b.from);
}

const BLANK_LINE_RE = /\n[ \t]*\n/;

const markOf = (name: string) => (name.startsWith('^') ? '^' : '');

function freeLabel({ name, words }: Spot, taken: ReadonlySet<string>): string {
  const label = words.replace(/^\[\^?|\]$/g, '');
  const isNumber = /^\d+$/.test(label);
  for (let n = isNumber ? 1 : 2; ; n++) {
    const free = isNumber ? `${n}` : `${label}-${n}`;
    if (!taken.has(markOf(name) + normalized(free))) return free;
  }
}

interface PlaceOfPaste {
  readonly page: string;
  readonly before: string;
  readonly after: string;
}

interface Named {
  readonly markdown: string;
  readonly labels: Labels;
}

function withFreeNames(
  pasted: string,
  { page, before, after }: PlaceOfPaste,
  properties = '',
): Named | null {
  const namesThere = new Set(namesOfSources(page));
  if (!namesOfSources(pasted).some((name) => namesThere.has(name))) return null;
  const above = before.split(BLANK_LINE_RE).at(-1) ?? '';
  const [below] = after.split(BLANK_LINE_RE, 1);
  const lines = readPasted(before, pasted, after) ?? readPasted(above, pasted, below);
  if (!lines) return null;
  const inProperties = new Set(namesIn(properties));
  const spots = sourcesWithTheirMarks(lines.spots.filter(({ name }) => !inProperties.has(name)));
  const labels = new Map<string, string>();
  const renamed = () => {
    let markdown = '';
    let at = lines.start;
    for (const { name, from, to, words, isNamedByItsWords } of spots) {
      const label = labels.get(name);
      if (!label) continue;
      markdown += lines.markdown.slice(at, from) + (isNamedByItsWords ? words : '');
      markdown += `[${markOf(name)}${label}]`;
      at = to;
    }
    return markdown + lines.markdown.slice(at, lines.end);
  };
  const there = read(page);
  const taken = new Set([...namesIn(page), ...namesIn(pasted)]);
  let waiting = spots.filter(({ name, isSource }) => isSource && there.has(name));
  for (let count = -1; count !== labels.size; ) {
    count = labels.size;
    const own = read(renamed());
    waiting = waiting.filter((spot) => {
      const [source, other] = [own.get(spot.name), there.get(spot.name)];
      const saysThere = other && saysOf(other).trim();
      if (labels.has(spot.name) || !source || !saysThere) return false;
      if (saysOf(source).trim() === saysThere) return true;
      const label = freeLabel(spot, taken);
      taken.add(markOf(spot.name) + normalized(label));
      labels.set(spot.name, label);
      return false;
    });
  }
  return labels.size > 0 ? { markdown: renamed(), labels } : null;
}

export function markdownWithOwnSources(pasted: string, place: () => PlaceOfPaste | null): string {
  const at = namesOfSources(pasted).length > 0 ? place() : null;
  if (!at) return pasted;
  const { frontmatter, body } = parseFrontmatterRecord(pasted)
    ? stripFrontmatter(pasted)
    : { frontmatter: '', body: pasted };
  const named = withFreeNames(body, { ...at, before: at.before + frontmatter }, frontmatter);
  return named ? frontmatter + named.markdown : pasted;
}

function relabelled(content: Fragment, labels: Labels): Fragment {
  const nodes = content.content.map((node) => {
    const marks = node.marks.map((mark) => {
      const refLabel = labels.get(normalized(mark.attrs.refLabel ?? ''));
      return refLabel ? mark.type.create({ ...mark.attrs, refLabel }) : mark;
    });
    if (node.isText) return node.mark(marks);
    const inside = relabelled(node.content, labels);
    const label = labels.get(nameOf(node) ?? '');
    const attrs = { ...node.attrs };
    if (label) attrs.label = label;
    if (label && 'identifier' in attrs) attrs.identifier = label;
    if (inside !== node.content && 'sourceDirty' in attrs) attrs.sourceDirty = true;
    return node.type.create(attrs, inside, marks);
  });
  return nodes.every((node, i) => node.eq(content.child(i))) ? content : Fragment.fromArray(nodes);
}

export function withOwnSources(pasted: Fragment, page: () => string | null): Fragment {
  const markdown = sourcesIn(pasted).size > 0 ? page() : null;
  const named = markdown && withFreeNames(write(pasted), { page: markdown, before: '', after: '' });
  if (!named) return pasted;
  const content = relabelled(pasted, named.labels);
  const letters = (text: string) => text.replace(/\s+/g, '');
  return letters(write(content)) === letters(named.markdown) ? content : pasted;
}
