import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { isRepresentationAttribute } from '@inkeep/openknowledge-core/markdown/representation-attributes';
import { type Attrs, Fragment, type Mark, type Node, Slice } from '@tiptap/pm/model';
import { AllSelection, type EditorState } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { resolveImageReference } from '../extensions/image-reference-definition.ts';

const LEFT_OUT_OF_HTML = new Set([
  'footnoteDefinition',
  'hardBreak',
  'imageReference',
  'jsxComponent',
  'jsxInline',
  'link',
  'linkRefDef',
  'tag',
]);

const CONTENT_ATTRIBUTES = new Set([
  'comment.sourceForm',
  'commentBlock.sourceForm',
  'image.sourceUrl',
  'link.sourceForm',
  'mathInline.sourceDelimiter',
]);

const SPECIAL_LINK_ATTRIBUTES = new Set([
  'linkStyle',
  'refLabel',
  'sourceForm',
  'target',
  'anchor',
  'alias',
]);

const COMPONENT_SOURCE_ATTRIBUTES = new Set(['sourceRaw', 'sourceDirty']);

const AUTOLINK_STYLES = new Set(['autolink', 'gfm-autolink']);

export function contentHtmlWouldChange(
  copied: Slice,
  { doc, selection }: EditorState,
): Slice | undefined {
  const slice = withoutEmptyEdges(copied);
  const isPageOrCells = selection instanceof AllSelection || selection instanceof CellSelection;
  const isKnownToChange = isPageOrCells || listOfOneItem(slice) !== null;
  if (!isKnownToChange && !holdsWhatHtmlLeavesOut(slice.content)) return undefined;
  const content = independentFragment(slice.content, doc);
  return new Slice(content.size > 0 ? content : slice.content, slice.openStart, slice.openEnd);
}

export function listOfOneItem({ content, openStart, openEnd } = Slice.empty): Node | null {
  const isWhole = content.childCount === 1 && openStart + openEnd === 0;
  const list = isWhole ? content.child(0) : null;
  return list?.type.name === 'list' && list.childCount === 1 ? list : null;
}

function holdsWhatHtmlLeavesOut(content: Fragment): boolean {
  let isFound = false;
  content.descendants((node, _pos, parent) => {
    isFound ||=
      isWrappedText(node, parent) ||
      [node, ...node.marks].some(({ type }) => LEFT_OUT_OF_HTML.has(type.name));
    return !isFound;
  });
  return isFound;
}

function isWrappedText({ text }: Node, parent: Node | null): boolean {
  return text !== undefined && /[\r\n]/.test(text) && !parent?.type.spec.code;
}

type Edge = 'firstChild' | 'lastChild';

interface OpenContent {
  readonly content: Fragment;
  readonly open: number;
}

function withoutEmptyEdges(slice: Slice): Slice {
  const start = withoutEmptyEdge({ content: slice.content, open: slice.openStart }, 'firstChild');
  const end = withoutEmptyEdge({ content: start.content, open: slice.openEnd }, 'lastChild');
  return new Slice(end.content, start.open, end.open);
}

function withoutEmptyEdge({ content, open }: OpenContent, edge: Edge): OpenContent {
  const node = content[edge];
  if (!node || open === 0) return { content, open };
  const index = edge === 'firstChild' ? 0 : content.childCount - 1;
  if (node.type.name === 'paragraph') {
    if (node.content.size > 0) return { content, open };
    const rest = Fragment.fromArray(content.content.toSpliced(index, 1));
    return { content: rest, open: canBeOpen(rest[edge]) ? 1 : 0 };
  }
  const inner = withoutEmptyEdge({ content: node.content, open: open - 1 }, edge);
  return { content: content.replaceChild(index, node.copy(inner.content)), open: inner.open + 1 };
}

function canBeOpen(node: Node | null): boolean {
  return node !== null && !node.isLeaf && !node.type.spec.isolating && !node.type.spec.code;
}

function showsPictureByLabel(node: Node): boolean {
  let isFound = false;
  node.descendants(({ type }) => {
    isFound ||= type.name === 'imageReference';
    return !isFound;
  });
  return isFound;
}

export function withoutTiesTo(page: Node, content: Fragment): Fragment {
  return Fragment.fromArray(
    content.content.map((node) => {
      const marks = node.marks.filter(({ type }) => type.name !== COMMENT_THREAD_MARK_NAME);
      if (node.type.name === 'imageReference') return pictureFromLabel(node, page).mark(marks);
      if (node.isText) return node.mark(marks);
      const attrs =
        node.type.name === 'jsxComponent' && showsPictureByLabel(node)
          ? { ...node.attrs, sourceDirty: true }
          : node.attrs;
      return node.type.create(attrs, withoutTiesTo(page, node.content), marks);
    }),
  );
}

function independentFragment(content: Fragment, page: Node): Fragment {
  return Fragment.fromArray(content.content.flatMap((node) => independentNode(node, page) ?? []));
}

function independentNode(node: Node, page: Node): Node | undefined {
  if (node.type.name === 'linkRefDef') return undefined;
  const marks = node.marks
    .filter((mark) => mark.type.name !== COMMENT_THREAD_MARK_NAME)
    .map((mark) => independentMark(mark, node));
  if (node.isText) return withoutLineEndsInCode(node).mark(marks);
  if (node.type.name === 'imageReference') return pictureFromLabel(node, page).mark(marks);
  const content = independentFragment(node.content, page);
  if (content.size === 0 && node.content.size > 0) return undefined;
  const isComponent = node.type.name === 'jsxComponent' && node.attrs.kind === 'element';
  return node.type.create(
    attributesWithout(node, isComponent ? COMPONENT_SOURCE_ATTRIBUTES : undefined),
    content,
    marks,
  );
}

function withoutLineEndsInCode(node: Node): Node {
  const text = node.text ?? '';
  const isWrappedCode = /[\r\n]/.test(text) && node.marks.some((mark) => mark.type.spec.code);
  return isWrappedCode ? node.type.schema.text(text.replace(/\r\n?|\n/g, ' ')) : node;
}

function independentMark(mark: Mark, node: Node): Mark {
  const isOrdinaryLink = mark.type.name === 'link' && !isWholeAddress(mark, node);
  return mark.type.create(
    attributesWithout(mark, isOrdinaryLink ? SPECIAL_LINK_ATTRIBUTES : undefined),
  );
}

function isWholeAddress({ attrs }: Mark, { text }: Node): boolean {
  const { target, anchor, alias } = attrs;
  if (attrs.sourceForm === 'wikiembed') {
    return text === getWikiLinkText({ target, anchor, alias });
  }
  return (
    AUTOLINK_STYLES.has(attrs.linkStyle) &&
    ['', 'http://', 'mailto:'].some((scheme) => `${scheme}${text}` === attrs.href)
  );
}

function attributesWithout({ type, attrs }: Node | Mark, source?: ReadonlySet<string>): Attrs {
  return Object.fromEntries(
    Object.entries(attrs).filter(
      ([name]) =>
        !source?.has(name) &&
        (CONTENT_ATTRIBUTES.has(`${type.name}.${name}`) ||
          !isRepresentationAttribute(type.name, name)),
    ),
  );
}

function pictureFromLabel(reference: Node, page: Node): Node {
  const { href, title } = resolveImageReference(page, String(reference.attrs.identifier));
  if (href === undefined) return reference;
  const { alt } = reference.attrs;
  return reference.type.schema.nodes.image.create({ src: href, alt, title: title || null });
}
