import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { type MarkdownManager, withoutMarkdownComments } from '@inkeep/openknowledge-core/markdown';
import { markdownToHtml } from '@inkeep/openknowledge-core/markdown/mdast-to-html';
import { findParentNodeClosestToPos, type JSONContent } from '@tiptap/core';
import type { Mark, Node, ResolvedPos, Schema, Slice } from '@tiptap/pm/model';
import { DOMSerializer, Fragment, Slice as SliceCtor } from '@tiptap/pm/model';
import type { EditorState, Selection } from '@tiptap/pm/state';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { normalizeListNode } from '../extensions/list-editing-helpers.ts';
import { detectGfmLinkToken } from '../gfm-link-detector.ts';
import { isCodeTextblock } from '../literal-text-context.ts';
import { offPageDocument } from '../utils/page-serializer.ts';
import {
  type SerializeResult,
  type WalkerEnv,
  walkLiveDomToInlineStyledFragment,
} from './clipboard-walker.ts';
import {
  sliceContainsClipboardOmitted,
  standsInOmitted,
  stripClipboardOmitted,
  stripClipboardOmittedFromFragment,
  stripClipboardOmittedFromNode,
} from './comment-scrub.ts';
import { componentsAsWords } from './components-as-words.ts';
import { singleCodeLine } from './html-flavor.ts';
import { copiedFormulaMdast, delimiterOf } from './inline-math-clipboard.ts';
import { classifyError, logSerializeFail } from './instrument.ts';
import { hasEnoughSigns } from './is-markdown.ts';
import { partAtLineEnds } from './line-ends.ts';
import { detectLoneTrustedUrl } from './lone-url.ts';
import {
  type CopiedCommand,
  commandBehind,
  offerCopiedCells,
  offerCopiedMarkdown,
  offerCopiedPlainText,
} from './own-clipboard-text.ts';
import { withoutTouchedHeadings } from './touched-headings.ts';
import { encodeTsvField } from './tsv-fields.ts';
import {
  labelUserMentionSpans,
  replaceUserMentionsWithText,
  type UserMentionNameResolver,
} from './user-mention-clipboard.ts';

interface WysiwygSerializerDeps {
  mdManager: MarkdownManager;
  resolveUserMentionName?: UserMentionNameResolver;
}

interface WysiwygHtmlSerializerDeps extends WysiwygSerializerDeps {
  prepareLinks?: (copied: ParentNode, view: EditorView | null) => void;
  getProjectedCopySlice?: (view: EditorView) => Slice | undefined;
}

export interface ClipboardHtmlSerializerHandle {
  serializer: DOMSerializer;
  setView: (view: EditorView) => void;
}

export function textOfParagraphs(lines: readonly string[]): string {
  const last = lines.length - 1;
  return lines.map((line, i) => (i > 0 && (line || i === last) ? `\n${line}` : line)).join('\n');
}

const UNSEEN_MARKS = ['escapeMark', 'sourceLiteral', COMMENT_THREAD_MARK_NAME];

function looksPlain({ marks }: Node): boolean {
  return marks.every(({ type }) => UNSEEN_MARKS.includes(type.name));
}

function readsAsWritten(text: string, mdManager: MarkdownManager): boolean {
  const [block] = mdManager.parseWithFallback(text).content ?? [];
  return block?.content?.map((piece) => piece.text).join('') === text;
}

function lineIn({ content }: Slice): Fragment {
  const [block] = content.childCount === 1 ? content.content : [];
  return block?.type.name === 'paragraph' ? block.content : content;
}

function wordsAtCutAddress(selected: Slice, mdManager: MarkdownManager): string | undefined {
  const pieces = lineIn(selected).content;
  const isPlain = pieces.every(
    ({ isText, marks }) =>
      isText && marks.every((mark) => isBareAddress(mark) || UNSEEN_MARKS.includes(mark.type.name)),
  );
  const text = pieces.map((piece) => piece.text).join('');
  if (!isPlain || /[\t\n]/.test(text)) return undefined;
  const [line, ...lines] = mdManager.parseWithFallback(text).content ?? [];
  const [words, ...others] = (line?.type === 'paragraph' && line.content) || [];
  const readsAsWords = words?.text === text.trim() && !words.marks?.length;
  return readsAsWords && lines.length + others.length === 0 ? text : undefined;
}

function selectedCommand(
  selected: Slice,
  markdown: string,
  mdManager: MarkdownManager,
): string | CopiedCommand | undefined {
  const line = lineIn(selected);
  const pieces = line.content.filter(
    (piece) =>
      (piece !== line.firstChild && piece !== line.lastChild) ||
      !looksPlain(piece) ||
      !/^\p{Zs}+$/u.test(piece.text ?? ''),
  );
  const isCommand = pieces.every(
    ({ isText, marks }) =>
      isText &&
      marks.some(({ type }) => type.name === 'code') &&
      marks.every(({ type }) => type.name === 'code' || UNSEEN_MARKS.includes(type.name)),
  );
  if (pieces.length === 0 || !isCommand) return undefined;
  const text = pieces.map((piece) => piece.text).join('');
  const isTakenForMore =
    / {2}|[\t\n]|<[a-z/!?]|&#?\w+;/i.test(text) ||
    hasEnoughSigns(text) ||
    detectLoneTrustedUrl(text);
  const blanks = pieces[0] === line.firstChild ? '' : (line.firstChild?.text ?? '');
  const command = commandBehind(blanks, text);
  if (!isTakenForMore && readsAsWritten(text, mdManager)) return command.words;
  return blanks ? command : markdown.trimEnd();
}

function plainParagraphText({ content, openEnd }: Slice): string | undefined {
  const plain = (node: Node) => node.isText && looksPlain(node);
  if (content.content.every(plain)) return content.textBetween(0, content.size);
  const lines: string[] = [];
  for (const block of content.content) {
    if (block.type.name !== 'paragraph' || !block.children.every(plain)) return;
    lines.push(block.textContent);
  }
  const endsAtStartOfLine = openEnd > 0 && lines.at(-1) === '';
  return textOfParagraphs(lines).slice(0, endsAtStartOfLine ? -1 : undefined);
}

export function createClipboardTextSerializer(deps: WysiwygSerializerDeps) {
  const resolveName = deps.resolveUserMentionName;
  return (rawSlice: Slice, view: EditorView): string => {
    if (standsInOmitted(view.state.selection.$from, view.state.selection.$to)) {
      return offerCopiedMarkdown('', SliceCtor.empty, view.state);
    }
    const code = codeOfOneBlock(rawSlice);
    if (code) return code.textContent;
    const scrubbed = stripClipboardOmitted(rawSlice, view.state.schema);
    const slice = resolveName
      ? replaceUserMentionsWithText(scrubbed, view.state.schema, resolveName)
      : scrubbed;
    if (view.state.selection instanceof CellSelection) {
      try {
        return serializeCellSelectionAsText(view.state.selection, resolveName);
      } catch (err) {
        logSerializeFail({
          view: 'wysiwyg',
          kind: 'text',
          reason: `cellselection:${(err as Error)?.message ?? 'unknown'}`,
        });
      }
    }
    const marked = partAtLineEnds(rawSlice).ends;
    const offer = (selected: Slice, retained: Slice) => {
      const { piece, ends } = partAtLineEnds(selected);
      const markdown = sliceToMarkdown(piece, view.state.schema, deps.mdManager);
      const { selection } = view.state;
      const isWithinLine =
        selection instanceof TextSelection && selection.$from.sameParent(selection.$to);
      const plain =
        rawSlice === slice &&
        ((isWithinLine && piece === selected && selectedCommand(piece, markdown, deps.mdManager)) ||
          (isWithinLine && cutsAddress(selection) && wordsAtCutAddress(selected, deps.mdManager)) ||
          plainParagraphText(selected));
      if (typeof plain === 'string' && plain) {
        const endsWithEmptyLine = selected.openEnd === 0 && plain.endsWith('\n\n');
        const body = endsWithEmptyLine ? markdown : markdown.replace(/\n$/, '');
        if (body !== plain || /[ \t]$/.test(plain)) {
          return offerCopiedPlainText(plain, withLastBlanksOf(plain, body), marked);
        }
      }
      const written = ends.behind ? markdown.replace(/\n$/, '') : markdown;
      const text = plain || ends.before + written + ends.behind;
      return offerCopiedMarkdown(text, retained, view.state, marked);
    };
    if (view.state.selection instanceof TextSelection && !view.state.selection.empty) {
      if (isPartOfGfmAutolink(view.state.selection)) {
        return slice.content.textBetween(0, slice.content.size);
      }
      try {
        const stripped = stripEnclosingMarkerWrappers(slice, view.state);
        if (stripped !== slice) {
          return offer(stripped, withoutPartialMarkers(slice, stripped, view.state.schema));
        }
      } catch (err) {
        logSerializeFail({
          view: 'wysiwyg',
          kind: 'text',
          reason: `interior:${(err as Error)?.message ?? 'unknown'}`,
        });
      }
    }
    try {
      const isWhole = slice.openStart === 0 && slice.openEnd === 0;
      const retained = isWhole
        ? new SliceCtor(liftUnfittableChildren(slice.content, view.state.schema), 0, 0)
        : slice;
      return offer(slice, retained);
    } catch (err) {
      logSerializeFail({
        view: 'wysiwyg',
        kind: 'text',
        reason: (err as Error)?.message ?? 'unknown',
      });
      return slice.content.textBetween(0, slice.content.size, '\n\n');
    }
  };
}

function writeOutFormulas(copied: ParentNode, cells: Fragment): void {
  const formulas: Node[] = [];
  cells.descendants((node) => {
    if (node.type.name === 'mathInline') formulas.push(node);
  });
  for (const [index, drawn] of copied.querySelectorAll('[data-math-inline]').entries()) {
    const { formula, sourceDelimiter } = formulas[index].attrs;
    const delimiter = delimiterOf(sourceDelimiter);
    drawn.setAttribute('data-source-delimiter', delimiter);
    drawn.textContent = `${delimiter}${formula}${delimiter}`;
  }
}

function serializeCellSelectionAsText(
  selection: CellSelection,
  resolveName?: UserMentionNameResolver,
): string {
  const rows: string[] = [];
  let offPage: Document | undefined;
  const drawnText = (leaf: Node): string => {
    offPage ??= offPageDocument();
    const serializer = DOMSerializer.fromSchema(leaf.type.schema);
    return serializer.serializeNode(leaf, { document: offPage }).textContent ?? '';
  };
  selection.content().content.descendants((node) => {
    if (node.type.spec.tableRole !== 'row') return true;
    rows.push(
      node.children
        .map((cell) => encodeTsvField(cellText(cell, drawnText, resolveName)))
        .join('\t'),
    );
    return false;
  });
  return rows.join('\n');
}

function cellText(
  cell: Node,
  drawnText: (leaf: Node) => string,
  resolveName?: UserMentionNameResolver,
): string {
  const scrubbed = stripClipboardOmittedFromNode(cell, cell.type.schema);
  return scrubbed.textBetween(0, scrubbed.content.size, '\n', (leaf) => {
    if (leaf.type.name === 'hardBreak') return '\n';
    if (leaf.type.name === 'userMention')
      return resolveName?.(String(leaf.attrs.userId ?? '')) ?? '';
    if (leaf.type.name === 'mathInline') {
      const delimiter = delimiterOf(leaf.attrs.sourceDelimiter);
      return `${delimiter}${leaf.attrs.formula}${delimiter}`;
    }
    return drawnText(leaf);
  });
}

const TABLE_WRAPPER_TYPES = new Set(['table', 'tableRow', 'tableCell', 'tableHeader']);

const STRIPPABLE_WRAPPER_TYPES = new Set(['blockquote', 'listItem', 'footnoteDefinition']);

const GFM_AUTOLINK_STYLE = 'gfm-autolink' satisfies LinkStyle;

export function codeOfOneBlock(slice: Slice): Node | undefined {
  const { content, openStart, openEnd } = slice;
  const { firstChild } = content;
  if (openStart === 0 || openEnd === 0 || content.childCount !== 1 || !firstChild) return undefined;
  if (sliceContainsClipboardOmitted(slice, firstChild.type.schema)) return undefined;
  if (isCodeTextblock(firstChild)) return firstChild;
  return codeOfOneBlock(new SliceCtor(firstChild.content, openStart - 1, openEnd - 1));
}

function drawCodeWithoutBlocksAround(block: Node): DocumentFragment {
  const pre = document.createElement('pre');
  const code = pre.appendChild(document.createElement('code'));
  if (block.attrs.language) code.className = `language-${block.attrs.language}`;
  code.textContent = block.textContent;
  const drawn = document.createDocumentFragment();
  drawn.append(pre);
  markAsPartOfLine(drawn);
  return drawn;
}

function markAsPartOfLine(copied: HTMLElement | DocumentFragment): void {
  const { firstElementChild: block, childElementCount } = copied;
  if (childElementCount !== 1 || !block?.matches('p, pre')) return;
  block.setAttribute('data-pm-slice', '1 1 []');
  // UPSTREAM(prosemirror-view@1.44.3): a first child that is an element gets data-pm-slice with every block around the selection
  copied.prepend('');
}

function isBlockJsxComponent(node: Node): boolean {
  return node.type.name === 'jsxComponent';
}

function isBareAddress({ type, attrs }: Mark): boolean {
  return type.name === 'link' && attrs.linkStyle === GFM_AUTOLINK_STYLE;
}

function cutsThroughGfmAutolink($pos: ResolvedPos): boolean {
  const { nodeBefore, nodeAfter } = $pos;
  return (
    nodeBefore !== null &&
    nodeAfter !== null &&
    nodeBefore.marks.some((mark) => isBareAddress(mark) && mark.isInSet(nodeAfter.marks))
  );
}

function cutsAddress({ $from, $to }: Selection): boolean {
  return cutsThroughGfmAutolink($from) || cutsThroughGfmAutolink($to);
}

function isPartOfGfmAutolink(selection: TextSelection): boolean {
  const { $from, $to } = selection;
  const isInOneText = $from.sameParent($to) && $from.index() === $to.indexAfter() - 1;
  return isInOneText && cutsAddress(selection);
}

export function projectComponentCopySlice(selection: Selection): Slice | undefined {
  if (!(selection instanceof TextSelection) || selection.empty) return undefined;

  const { $from, $to } = selection;
  const component = findParentNodeClosestToPos($from, isBlockJsxComponent);
  if (!component || component.start !== findParentNodeClosestToPos($to, isBlockJsxComponent)?.start)
    return undefined;
  if (isCodeTextblock($from.parent) || isCodeTextblock($to.parent) || cutsAddress(selection))
    return undefined;

  const slice = component.node.slice($from.pos - component.start, $to.pos - component.start, true);
  let requiresOriginalSlice = false;
  slice.content.descendants((node) => {
    requiresOriginalSlice ||= isBlockJsxComponent(node) || TABLE_WRAPPER_TYPES.has(node.type.name);
    return !requiresOriginalSlice;
  });
  return requiresOriginalSlice ? undefined : slice;
}

function hasContentBetween(doc: Node, from: number, to: number): boolean {
  return doc.textBetween(from, to, '\n', '￼') !== '';
}

function selectionCoversAllTextOf($from: ResolvedPos, $to: ResolvedPos, depth: number): boolean {
  const { doc } = $from;
  return (
    !hasContentBetween(doc, $from.start(depth), $from.pos) &&
    !hasContentBetween(doc, $to.pos, $to.end(depth))
  );
}

function wholeItemsSelected(
  list: Node,
  $from: ResolvedPos,
  $to: ResolvedPos,
  depth: number,
): Node | null {
  const { doc } = $from;
  const item = depth + 1;
  const startsAfterText = hasContentBetween(doc, $from.start(item), $from.pos);
  const endsBeforeText = hasContentBetween(doc, $to.pos, $to.end(item));
  if (startsAfterText && hasContentBetween(doc, $from.pos, $from.end(item))) return null;
  if (endsBeforeText && hasContentBetween(doc, $to.start(item), $to.pos)) return null;

  const items = list.children.slice(startsAfterText ? 1 : 0, endsBeforeText ? -1 : undefined);
  if (items.length === 0) return null;
  return numberedAsOnPage(
    list.copy(Fragment.from(items)),
    $from.index(depth) + (startsAfterText ? 1 : 0),
  );
}

export function numberedAsOnPage(list: Node, itemsAbove: number): Node {
  if (itemsAbove === 0 || !list.attrs.ordered) return list;
  const start = Number(list.attrs.start) + itemsAbove;
  return normalizeListNode(list.type.create({ ...list.attrs, start }, list.content));
}

function withFirstListsNumbered(content: Fragment, $from: ResolvedPos, depth: number): Fragment {
  const { firstChild } = content;
  if (!firstChild || depth > $from.depth || $from.node(depth).type !== firstChild.type) {
    return content;
  }
  const first = firstChild.copy(withFirstListsNumbered(firstChild.content, $from, depth + 1));
  const isList = first.type.name === 'list';
  return content.replaceChild(0, isList ? numberedAsOnPage(first, $from.index(depth)) : first);
}

function isPieceOfNote(note: Node, $from: ResolvedPos, $to: ResolvedPos, depth: number): boolean {
  const { doc } = $from;
  const left =
    doc.textBetween($from.start(depth), $from.pos) + doc.textBetween($to.pos, $to.end(depth));
  let holdsComponent = false;
  note.descendants((node) => {
    holdsComponent ||= isBlockJsxComponent(node);
    return !holdsComponent;
  });
  return /[\p{L}\p{N}]/u.test(left) && !holdsComponent;
}

export function stripEnclosingMarkerWrappers(slice: Slice, state: EditorState): Slice {
  const selection = state.selection;
  if (!(selection instanceof TextSelection) || selection.empty) return slice;
  const { $from, $to } = selection;
  let content = slice.content;
  let openStart = slice.openStart;
  let openEnd = slice.openEnd;
  let depth = $from.depth - slice.openStart + 1;
  while (openStart > 0 && openEnd > 0) {
    const first = content.firstChild;
    if (content.childCount !== 1 || first === null) break;
    if (depth < 1 || depth > $from.depth || $from.node(depth).type !== first.type) break;
    if (first.type.name === 'list') {
      const items = wholeItemsSelected(first, $from, $to, depth);
      if (items) return SliceCtor.maxOpen(Fragment.from(items));
    } else if (first.type.name === 'commentBlock') {
      if (!isPieceOfNote(first, $from, $to, depth)) break;
    } else if (first.type.name === 'codeBlock') {
      if (!singleCodeLine(first.textContent)) {
        const { language } = first.attrs;
        content = Fragment.from(first.type.create({ language }, first.content));
        break;
      }
    } else if (STRIPPABLE_WRAPPER_TYPES.has(first.type.name)) {
      if (selectionCoversAllTextOf($from, $to, depth)) break;
    } else if (!TABLE_WRAPPER_TYPES.has(first.type.name) && !first.isTextblock) {
      break;
    }
    content = first.content;
    openStart -= 1;
    openEnd -= 1;
    depth += 1;
  }
  content = withFirstListsNumbered(content, $from, depth);
  if (content === slice.content) return slice;
  return new SliceCtor(content, openStart, openEnd);
}

function withoutPartialMarkers(slice: Slice, stripped: Slice, schema: Schema): Slice {
  const { content, openStart, openEnd } = stripped;
  if (openStart === 0) return slice.openStart > 1 ? slice : stripped;
  const lifted = liftUnfittableChildren(content, schema);
  return lifted === content ? stripped : new SliceCtor(lifted, openStart - 1, openEnd - 1);
}

class MdastClipboardSerializer extends DOMSerializer {
  private readonly mdManager: MarkdownManager;
  private readonly resolveUserMentionName: UserMentionNameResolver | undefined;
  private readonly prepareLinks: WysiwygHtmlSerializerDeps['prepareLinks'];
  private readonly getProjectedCopySlice: WysiwygHtmlSerializerDeps['getProjectedCopySlice'];
  private view: EditorView | null = null;

  constructor({
    mdManager,
    resolveUserMentionName,
    prepareLinks,
    getProjectedCopySlice,
  }: WysiwygHtmlSerializerDeps) {
    super({}, {});
    this.mdManager = mdManager;
    this.resolveUserMentionName = resolveUserMentionName;
    this.prepareLinks = prepareLinks;
    this.getProjectedCopySlice = getProjectedCopySlice;
  }

  setView(view: EditorView): void {
    this.view = view;
  }

  override serializeFragment(
    fragment: Fragment,
    options?: { document?: Document },
    target?: HTMLElement | DocumentFragment,
  ): HTMLElement | DocumentFragment {
    const serialized = this.serializeByRoute(fragment, options, target);
    const selection = this.view?.state.selection;
    if (selection instanceof NodeSelection && selection.node.isInline) markAsPartOfLine(serialized);
    for (const element of serialized.querySelectorAll(
      ':is(li, blockquote, .callout, .accordion-summary)[dir="auto"]',
    )) {
      if (!element.matches(':is(:dir(rtl), [dir="auto"] *)')) element.removeAttribute('dir');
    }
    if (this.resolveUserMentionName) labelUserMentionSpans(serialized, this.resolveUserMentionName);
    this.prepareLinks?.(serialized, this.view);
    return serialized;
  }

  private serializeByRoute(
    fragment: Fragment,
    _options?: { document?: Document },
    target?: HTMLElement | DocumentFragment,
  ): HTMLElement | DocumentFragment {
    const selection = this.view?.state.selection;
    if (selection && standsInOmitted(selection.$from, selection.$to)) {
      return target ?? document.createDocumentFragment();
    }
    const code = selection instanceof TextSelection && codeOfOneBlock(selection.content());
    const isOtherBlockDragged = code && !fragment.firstChild?.eq(code);
    const view = isOtherBlockDragged ? null : this.view;
    if (code && view) {
      const drawn = drawCodeWithoutBlocksAround(code);
      target?.appendChild(drawn);
      return target ?? drawn;
    }
    if (view && view.state.selection instanceof CellSelection) {
      try {
        const schema = fragment.firstChild?.type.schema ?? view.state.schema;
        const defaultSerializer = DOMSerializer.fromSchema(schema);
        const wrapped = wrapAsTableFragment(
          stripClipboardOmittedFromFragment(fragment, schema),
          schema,
        );
        const copied = defaultSerializer.serializeFragment(wrapped, { document }, target);
        writeOutFormulas(copied, wrapped);
        const cells = new SliceCtor(wrapAsTableFragment(fragment, schema), 1, 1);
        offerCopiedCells(cells, view.state);
        return copied;
      } catch (err) {
        logSerializeFail({
          view: 'wysiwyg',
          kind: 'html',
          reason: `cellselection:${(err as Error)?.message ?? 'unknown'}`,
        });
      }
    }
    if (view && view.state.selection.from !== view.state.selection.to) {
      try {
        const slice = view.state.selection.content();
        const env = buildWalkerEnv(view, this.mdManager);
        const walked = walkLiveDomToInlineStyledFragment(slice, view, env);
        if (walked.childNodes.length > 0) {
          if (target) {
            for (const child of Array.from(walked.childNodes)) target.appendChild(child);
            return target;
          }
          return walked;
        }
      } catch (err) {
        logSerializeFail({
          view: 'wysiwyg',
          kind: 'html',
          reason: `walker:${(err as Error)?.message ?? 'unknown'}`,
        });
      }
    }
    try {
      const schema = fragment.firstChild?.type.schema;
      if (!schema) return target ?? document.createDocumentFragment();
      let slice = new SliceCtor(fragment, 0, 0);
      if (view && view.state.selection instanceof TextSelection && !view.state.selection.empty) {
        try {
          const selectedSlice = withoutTouchedHeadings(
            this.getProjectedCopySlice?.(view) ?? view.state.selection.content(),
          );
          slice = stripEnclosingMarkerWrappers(selectedSlice, view.state);
        } catch (err) {
          logSerializeFail({
            view: 'wysiwyg',
            kind: 'html',
            reason: `interior:${(err as Error)?.message ?? 'unknown'}`,
          });
          slice = new SliceCtor(fragment, 0, 0);
        }
      }
      const html = sliceToFallbackHtml(
        stripClipboardOmitted(componentsAsWords(slice, view), schema),
        schema,
        this.mdManager,
      );
      const frag = parseHtmlToDocumentFragment(html);
      if (target) {
        for (const child of Array.from(frag.childNodes)) target.appendChild(child);
        return target;
      }
      return frag;
    } catch (err) {
      logSerializeFail({
        view: 'wysiwyg',
        kind: 'html',
        reason: `markdown:${(err as Error)?.message ?? 'unknown'}`,
      });
      return target ?? document.createDocumentFragment();
    }
  }
}

export function createClipboardHtmlSerializer(
  deps: WysiwygHtmlSerializerDeps,
): ClipboardHtmlSerializerHandle {
  const serializer = new MdastClipboardSerializer(deps);
  return {
    serializer,
    setView: (view) => serializer.setView(view),
  };
}

function withLastBlanksOf(text: string, markdown: string): string {
  const [, blanks = ''] = /\S([ \t]+)$/.exec(text) ?? [];
  const written = markdown.replace(/&#(?:x20|x9|32|9);/gi, ' ');
  return markdown + blanks.slice(written.length - written.trimEnd().length);
}

export function sliceToMarkdown(slice: Slice, schema: Schema, mdManager: MarkdownManager): string {
  const only = slice.content.childCount === 1 ? slice.content.firstChild : null;
  const word = only?.type.name === 'paragraph' && only.childCount === 1 ? only.firstChild : only;
  const words = (word?.marks.length === 0 && word.text) || '';
  const address = detectGfmLinkToken(words)?.text;
  if (address && !address.includes('<') && /^[&?!.,:;'")]*$/.test(words.slice(address.length)))
    return words;
  const markdown = mdManager.serialize(sliceToDocJson(slice, schema));
  const { content } = slice;
  const last = content.lastChild;
  if (!last?.isInline || last.type.name === 'hardBreak') return markdown;
  const piece = markdown.replace(/\n$/, '');
  if (!looksPlain(last)) return piece;
  return withLastBlanksOf(content.textBetween(0, content.size, '', '\ufffc'), piece);
}

export function sliceToFallbackHtml(
  slice: Slice,
  schema: Schema,
  mdManager: MarkdownManager,
): string {
  const copied = schema.nodeFromJSON(sliceToDocJson(slice, schema));
  const markdown = withoutMarkdownComments(mdManager.serialize(copied.toJSON()));
  return markdownToHtml(markdown, {
    singleDollarMathFrom: copiedFormulaMdast(copied, markdown, mdManager),
  });
}

function findDescriptorRoot(live: Element): Element | null {
  let descriptorRoot: Element | null = null;
  let cur: Element | null = live;
  while (cur && !cur.classList.contains('ProseMirror')) {
    if (cur.hasAttribute('data-node-view-content-react')) break;
    if (
      cur.classList.contains('react-renderer') ||
      cur.hasAttribute('data-node-view-wrapper') ||
      cur.hasAttribute('data-jsx-component')
    ) {
      descriptorRoot = cur;
    }
    cur = cur.parentElement;
  }
  return descriptorRoot;
}

function buildWalkerEnv(view: EditorView, mdManager: MarkdownManager): WalkerEnv {
  return {
    getComputedStyle: (el) => window.getComputedStyle(el),
    serializeElementMarkdown: (live): SerializeResult => {
      const descriptorRoot = findDescriptorRoot(live);
      let pos: number;
      try {
        const parent = descriptorRoot?.parentElement;
        if (parent && descriptorRoot) {
          const idx = Array.prototype.indexOf.call(parent.childNodes, descriptorRoot);
          pos = view.posAtDOM(parent, idx, -1);
        } else {
          pos = view.posAtDOM(live, 0);
        }
      } catch (err) {
        return { kind: 'failed', errorClass: classifyError(err) };
      }
      if (pos < 0) return { kind: 'no-correspondence' };
      const node = view.state.doc.nodeAt(pos);
      if (!node) return { kind: 'no-correspondence' };
      const slice = view.state.doc.slice(pos, pos + node.nodeSize);
      try {
        return { kind: 'ok', markdown: sliceToMarkdown(slice, view.state.schema, mdManager) };
      } catch (err) {
        return { kind: 'failed', errorClass: classifyError(err) };
      }
    },
  };
}

export function sliceToDocJson(slice: Slice, schema: Schema): JSONContent {
  let content = slice.content;
  const first = content.firstChild;
  if (first?.isInline) {
    const paragraph = schema.nodes.paragraph;
    if (paragraph) {
      const wrapped = paragraph.createAndFill(null, content);
      if (wrapped) content = Fragment.from(wrapped);
    }
  }
  let docNode = schema.topNodeType.createAndFill(null, content);
  if (!docNode) {
    const lifted = liftUnfittableChildren(content, schema);
    if (lifted !== content) docNode = schema.topNodeType.createAndFill(null, lifted);
  }
  if (!docNode) {
    const empty = schema.topNodeType.createAndFill();
    if (!empty) throw new Error('[clipboard] schema cannot fill topNodeType');
    return empty.toJSON() as JSONContent;
  }
  return docNode.toJSON() as JSONContent;
}

function liftUnfittableChildren(content: Fragment, schema: Schema): Fragment {
  const match = schema.topNodeType.contentMatch;
  const out: Node[] = [];
  let changed = false;
  content.forEach((child) => {
    if (!match.matchType(child.type) && child.childCount > 0) {
      child.content.forEach((grandchild) => {
        out.push(grandchild);
      });
      changed = true;
    } else {
      out.push(child);
    }
  });
  return changed ? Fragment.fromArray(out) : content;
}

export function wrapAsTableFragment(fragment: Fragment, schema: Schema): Fragment {
  const tableType = schema.nodes.table;
  const rowType = schema.nodes.tableRow;
  if (!tableType || !rowType) return fragment;
  const first = fragment.firstChild;
  if (!first) return fragment;
  if (first.type === tableType) return fragment;
  const rows: Node[] = [];
  fragment.forEach((child) => {
    if (child.type === rowType) {
      rows.push(child);
    } else {
      const row = rowType.createAndFill(null, child);
      if (row) rows.push(row);
    }
  });
  const table = tableType.createAndFill(null, Fragment.fromArray(rows));
  return table ? Fragment.from(table) : fragment;
}

function parseHtmlToDocumentFragment(html: string): DocumentFragment {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const frag = document.createDocumentFragment();
  for (const child of Array.from(doc.body.childNodes)) {
    frag.appendChild(child);
  }
  return frag;
}
