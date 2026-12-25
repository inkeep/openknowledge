import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { headingAnchorTargets } from './extensions/heading-anchors';
import { getSharedMarkdownManager } from './utils/md-singleton';

export interface EditorOutlineRow extends HeadingEntry {
  readonly pos: number;
}

export interface EditorOutline {
  readonly rows: readonly EditorOutlineRow[];
  readonly rowIndexesBySlug: ReadonlyMap<string, readonly number[]>;
}

export interface OutlineRowRef {
  readonly slug: string;
  readonly occurrence: number;
}

let headingTexts = new WeakMap<PmNode, string>();
let outlines = new WeakMap<PmNode, EditorOutline>();

registerBrainScopeReset(() => {
  headingTexts = new WeakMap();
  outlines = new WeakMap();
});

function headingText(heading: PmNode): string {
  const cached = headingTexts.get(heading);
  if (cached !== undefined) return cached;
  const markdown = getSharedMarkdownManager().serialize({
    type: 'doc',
    content: [heading.toJSON()],
  });
  const text = extractHeadings(markdown)[0]?.text ?? '';
  headingTexts.set(heading, text);
  return text;
}

export function editorOutline(doc: PmNode): EditorOutline {
  const cached = outlines.get(doc);
  if (cached) return cached;
  const rowIndexesBySlug = new Map<string, number[]>();
  const rows = headingAnchorTargets(doc).map(({ pos, node, id }, index): EditorOutlineRow => {
    const indexes = rowIndexesBySlug.get(id);
    if (indexes) indexes.push(index);
    else rowIndexesBySlug.set(id, [index]);
    return { level: node.attrs.level, text: headingText(node), slug: id, pos };
  });
  const outline = { rows, rowIndexesBySlug };
  outlines.set(doc, outline);
  return outline;
}

function isSameHeading(a: HeadingEntry, b: HeadingEntry): boolean {
  return a.text === b.text && a.level === b.level;
}

export function sameHeadings(a: readonly HeadingEntry[], b: readonly HeadingEntry[]): boolean {
  return (
    a === b || (a.length === b.length && a.every((row, index) => isSameHeading(row, b[index])))
  );
}

export function alignOutlineRows(
  published: readonly HeadingEntry[],
  live: readonly HeadingEntry[],
  reader: { published: number; live: number },
): number[] {
  const shared = Math.min(published.length, live.length);
  const shift = live.length - published.length;
  let prefix = 0;
  while (prefix < shared && isSameHeading(published[prefix], live[prefix])) prefix++;
  let suffix = 0;
  while (
    suffix < shared &&
    isSameHeading(published[published.length - 1 - suffix], live[live.length - 1 - suffix])
  ) {
    suffix++;
  }

  if (prefix + suffix > shared) {
    if (reader.published >= 0 && reader.published + shift === reader.live) prefix = shared - suffix;
    else suffix = shared - prefix;
  }

  const middle = new Map<string, number>();
  for (let row = prefix; row < live.length - suffix; row++) middle.set(live[row].slug, row);
  let last = prefix - 1;
  return published.map((heading, row) => {
    if (row < prefix) return row;
    if (row >= published.length - suffix) return row + shift;
    const candidate = middle.get(heading.slug);
    if (candidate === undefined || candidate <= last) return -1;
    last = candidate;
    return candidate;
  });
}

export function withSlugOccurrences<Row extends Pick<HeadingEntry, 'slug'>>(
  rows: readonly Row[],
): (Row & OutlineRowRef)[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const occurrence = seen.get(row.slug) ?? 0;
    seen.set(row.slug, occurrence + 1);
    return { ...row, occurrence };
  });
}

export function editorRowIndex(outline: EditorOutline, ref: OutlineRowRef): number {
  return outline.rowIndexesBySlug.get(ref.slug)?.[ref.occurrence] ?? -1;
}

export function outlineRowHeadings(
  view: EditorView,
  refs: readonly OutlineRowRef[],
): (HTMLElement | undefined)[] {
  const outline = editorOutline(view.state.doc);
  return refs.map((ref) => headingElement(view, outline.rows[editorRowIndex(outline, ref)]));
}

export function headingElement(
  view: EditorView,
  row: EditorOutlineRow | undefined,
): HTMLElement | undefined {
  const element = row === undefined ? null : view.nodeDOM(row.pos);
  return element instanceof HTMLElement ? element : undefined;
}
