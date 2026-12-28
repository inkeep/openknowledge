import type { Nodes, Paragraph, Root, RootContent, Text } from 'mdast';
import type { MdxJsxAttribute, MdxJsxFlowElement } from 'mdast-util-mdx';
import type { Point } from 'unist';
import type { VFile } from 'vfile';
import { decodeEntityRefs } from './entity-ref-guard.ts';
import type { NoteMarks } from './note-line-micromark.ts';
import { sliceTextWithProvenance } from './promoter-position.ts';

const OPENER_RE = /^<details(\s[^>]*)?>\s*(?:<summary>([\s\S]*?)<\/summary>\s*)?/;
const SUMMARY_OPENS_RE = /^<details(?:\s[^>]*)?>\s*<summary>/;
const SUMMARY_RE = /^<summary>([\s\S]*?)<\/summary>\s*/;
const SUMMARY_CLOSE = '</summary>';
const DETAILS_CLOSE = '</details>';
const NOTE_MARK_RE = /%%|<!--/;
const READ_AS_WRITTEN_IN_TITLE: ReadonlySet<string> = new Set([
  'inlineCode',
  'emphasis',
  'strong',
  'delete',
]);

interface Opener {
  readonly start: Point;
  readonly attributes: MdxJsxAttribute[];
  readonly hasSummary: boolean;
  readonly ownBlocks: number;
  readonly textBehind: Paragraph | null;
}

function parseDetailsAttrs(rawAttrs: string | undefined): {
  defaultOpen: boolean;
  name: string | null;
  id: string | null;
} {
  let defaultOpen = false;
  let name: string | null = null;
  let id: string | null = null;
  if (!rawAttrs) return { defaultOpen, name, id };

  const attrRe = /(\w+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;
  let m = attrRe.exec(rawAttrs);
  while (m !== null) {
    const attrName = m[1].toLowerCase();
    const attrValue = m[2] ?? m[3] ?? m[4] ?? null;
    if (attrName === 'open') defaultOpen = true;
    else if (attrName === 'name') name = attrValue;
    else if (attrName === 'id') id = attrValue;
    m = attrRe.exec(rawAttrs);
  }
  return { defaultOpen, name, id };
}

function buildAccordionAttrs(opts: {
  title: string | null;
  defaultOpen: boolean;
  name: string | null;
  id: string | null;
}): MdxJsxAttribute[] {
  const attrs: MdxJsxAttribute[] = [];
  if (opts.title !== null) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'title', value: opts.title });
  }
  if (opts.defaultOpen) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'defaultOpen', value: null });
  }
  if (opts.name !== null) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'name', value: opts.name });
  }
  if (opts.id !== null) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'id', value: opts.id });
  }
  return attrs;
}

function writtenAs(node: Nodes, source: string): string {
  return source.slice(node.position?.start.offset, node.position?.end.offset);
}

function readsAsWritten(node: Nodes, source: string): boolean {
  if (node.type === 'text') return true;
  if (!READ_AS_WRITTEN_IN_TITLE.has(node.type) || writtenAs(node, source).includes('<')) {
    return false;
  }
  return !('children' in node) || node.children.every((child) => readsAsWritten(child, source));
}

function titleText(children: readonly Nodes[], source: string): string | null {
  if (!children.every((child) => readsAsWritten(child, source))) return null;
  return children
    .map((child) => (child.type === 'text' ? child.value : writtenAs(child, source)))
    .join('');
}

const readTitle = (written = ''): string | null => decodeEntityRefs(written).trim() || null;

type NoteFinders = Pick<NoteMarks, 'noteAt' | 'noteInWordsAt'> | undefined;

function closesTitleInNote(node: Nodes, source: string, notes: NoteFinders): boolean {
  const close = source.indexOf(SUMMARY_CLOSE, node.position?.start.offset);
  return notes?.noteInWordsAt(close) !== undefined;
}

function readOpener(node: Nodes, source: string, notes: NoteFinders): Opener | null {
  if (node.type !== 'paragraph' || !node.position) return null;
  const [first] = node.children;
  if (first?.type !== 'text' || !first.value.startsWith('<details')) return null;
  if (!writtenAs(first, source).startsWith('<details')) return null;

  const opensAlone = node.children.length === 1 && /<summary>\s*$/.test(first.value);
  const at =
    SUMMARY_OPENS_RE.test(first.value) && !opensAlone
      ? node.children.findIndex(
          (child) => child.type === 'text' && child.value.includes(SUMMARY_CLOSE),
        )
      : 0;
  const last = node.children[at];
  if (last?.type !== 'text') return null;
  const before = titleText(node.children.slice(0, at), source);
  if (before === null) return null;
  const match = OPENER_RE.exec(before + last.value);
  if (!match) return null;
  const title = match[2];
  if (at > 0 && NOTE_MARK_RE.test(title ?? '')) return null;
  if (title !== undefined && closesTitleInNote(node, source, notes)) return null;

  return {
    start: node.position.start,
    attributes: buildAccordionAttrs({
      ...parseDetailsAttrs(match[1]),
      title: readTitle(match[2]),
    }),
    hasSummary: match[2] !== undefined,
    ownBlocks: 1,
    textBehind: textBehindOpener(node, at, match[0].length - before.length, source),
  };
}

function withTitleBelow(
  opener: Opener | null,
  below: Nodes | undefined,
  source: string,
  notes: NoteFinders,
): Opener | null {
  if (!opener || opener.hasSummary || opener.textBehind || below?.type !== 'paragraph') {
    return opener;
  }
  if (!writtenAs(below, source).startsWith('<summary>')) return opener;
  const at = below.children.findIndex(
    (child) => child.type === 'text' && child.value.includes(SUMMARY_CLOSE),
  );
  const last = below.children[at];
  if (last?.type !== 'text') return opener;
  const before = titleText(below.children.slice(0, at), source);
  if (before === null) return opener;
  const match = SUMMARY_RE.exec(before + last.value);
  if (!match) return opener;
  if (closesTitleInNote(below, source, notes)) return opener;
  if (at > 0 && NOTE_MARK_RE.test(match[1])) return opener;
  const title = readTitle(match[1]);
  const attributes = [...opener.attributes];
  if (title !== null) attributes.unshift({ type: 'mdxJsxAttribute', name: 'title', value: title });
  const textBehind = textBehindOpener(below, at, match[0].length - before.length, source);
  return { ...opener, attributes, hasSummary: true, ownBlocks: 2, textBehind };
}

function textBehindOpener(
  opener: Paragraph,
  at: number,
  from: number,
  source: string,
): Paragraph | null {
  const text = opener.children[at] as Text;
  const children = opener.children.slice(at + 1);
  if (from < text.value.length) {
    children.unshift(sliceTextWithProvenance(source, text, from, text.value.length));
  } else if (children[0]?.type === 'break') children.shift();
  const start = children[0]?.position?.start;
  if (!start || !opener.position) return null;
  return { ...opener, children, position: { start, end: opener.position.end } };
}

function endsInCloser(text: Text, source: string): boolean {
  const written = writtenAs(text, source).trimEnd();
  return (
    text.value.trimEnd().endsWith(DETAILS_CLOSE) &&
    written.endsWith(DETAILS_CLOSE) &&
    !written.endsWith(`\\${DETAILS_CLOSE}`)
  );
}

function isCloser(node: Nodes, source: string): boolean {
  if (node.type !== 'paragraph' || node.children.length !== 1) return false;
  const [text] = node.children;
  return text.type === 'text' && text.value.trim() === DETAILS_CLOSE && endsInCloser(text, source);
}

function bodyOfOneParagraph(opener: Opener, source: string): RootContent[] | null {
  const { hasSummary, textBehind } = opener;
  const last = textBehind?.children.at(-1);
  if (!hasSummary || !textBehind || last?.type !== 'text' || !endsInCloser(last, source)) {
    return null;
  }
  const children = textBehind.children.slice(0, -1);
  const length = last.value.slice(0, last.value.lastIndexOf(DETAILS_CLOSE)).trimEnd().length;
  if (length > 0) children.push(sliceTextWithProvenance(source, last, 0, length));
  const start = children[0]?.position?.start;
  const end = children.at(-1)?.position?.end;
  return start && end ? [{ ...textBehind, children, position: { start, end } }] : [];
}

function takeCloserAtEnd(container: Nodes, source: string): Point | undefined {
  if (
    container.type !== 'list' &&
    container.type !== 'listItem' &&
    container.type !== 'blockquote'
  ) {
    return undefined;
  }
  const last = container.children.at(-1);
  if (last === undefined) return undefined;
  let end: Point | undefined;
  if (container.children.length > 1 && isCloser(last, source)) {
    container.children.pop();
    end = last.position?.end;
  } else end = takeCloserAtEnd(last, source);
  const newEnd = container.children.at(-1)?.position?.end;
  if (end && newEnd && container.position) {
    container.position = { ...container.position, end: newEnd };
  }
  return end;
}

function sectionOf(opener: Opener, body: RootContent[], end: Point | undefined): MdxJsxFlowElement {
  return {
    type: 'mdxJsxFlowElement',
    name: 'HtmlDetailsAccordion',
    attributes: opener.attributes,
    children: body as MdxJsxFlowElement['children'],
    ...(end && { position: { start: opener.start, end } }),
  };
}

function offsetOfTag({ position }: Nodes, source: string): number | undefined {
  const start = position?.start.offset;
  const end = position?.end.offset;
  const endsWithCloser = source.slice(start, end).trimEnd().endsWith(DETAILS_CLOSE);
  return endsWithCloser && end !== undefined ? end - 1 : start;
}

function promoteIn(
  blocks: readonly RootContent[],
  source: string,
  notes: NoteFinders,
): RootContent[] {
  const read: RootContent[] = [];
  const outsideNotes: { readonly at: number; readonly opener: Opener }[] = [];
  let openers = outsideNotes;
  let note: ReturnType<NoteMarks['noteAt']>;
  const close = (end: Point | undefined) => {
    const innermost = openers.pop();
    if (!innermost) return;
    const { at, opener } = innermost;
    const body = read.splice(at).slice(opener.ownBlocks);
    if (opener.textBehind) body.unshift(opener.textBehind);
    read.push(sectionOf(opener, body, end));
  };

  for (const [index, block] of blocks.entries()) {
    const noteHere = notes?.noteAt(offsetOfTag(block, source));
    if (noteHere !== note) openers = noteHere ? [] : outsideNotes;
    note = noteHere;
    const opener = withTitleBelow(
      readOpener(block, source, notes),
      blocks[index + 1],
      source,
      notes,
    );
    const body = opener?.ownBlocks === 1 && bodyOfOneParagraph(opener, source);
    if (opener && body) {
      read.push(sectionOf(opener, body, block.position?.end));
      continue;
    }
    if (opener) openers.push({ at: read.length, opener });
    if (openers.length > 0 && isCloser(block, source)) {
      close(block.position?.end);
      continue;
    }
    read.push(block);
    const ends: Point[] = [];
    while (ends.length < openers.length) {
      const end = takeCloserAtEnd(block, source);
      if (!end) break;
      ends.push(end);
    }
    for (const end of ends.reverse()) close(end);
  }
  return read;
}

function promoteSections(node: Nodes, source: string, notes: NoteFinders): void {
  if (node.type === 'paragraph' || !('children' in node)) return;
  for (const child of node.children) promoteSections(child, source, notes);
  node.children = promoteIn(node.children as RootContent[], source, notes) as typeof node.children;
}

export function detailsAccordionPromoterPlugin() {
  return (tree: Root, file: VFile) => {
    const source = file.toString();
    if (source.includes('<details')) promoteSections(tree, source, file.data.noteMarks);
  };
}
