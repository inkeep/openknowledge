/** WYSIWYG paste/drop dispatcher — 5-branch router per precedent #mdast-canonical-clipboard(wysiwyg-clipboard-hooks). */

import { isPicture } from '@inkeep/openknowledge-core/extensions/shared';
import { parseWikiLink } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { asideToCallout, type MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import {
  formulasInLines,
  htmlToMdast,
  joinAcrossBlankLines,
  mdastToMarkdown,
} from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { normalizeReferenceLabel } from '@inkeep/openknowledge-core/markdown/reference-label';
import { t } from '@lingui/core/macro';
import {
  findParentNodeClosestToPos,
  type JSONContent,
  type TiptapEditorHTMLElement,
} from '@tiptap/core';
import {
  Fragment,
  type Mark,
  type NodeType,
  type Node as ProseMirrorNode,
  type ResolvedPos,
  type Schema,
  Slice,
} from '@tiptap/pm/model';
import { type EditorState, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import {
  CellSelection,
  __insertCells as insertCells,
  isInTable,
  __pastedCells as pastedCells,
  handlePaste as pasteIntoTableCells,
  selectedRect,
  TableMap,
  type TableRect,
} from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { getEditorPath } from '../extensions/doc-context';
import { isInHiddenNote } from '../extensions/hidden-note.ts';
import { linkNewWords, styleOfLink, wholeAddressIn } from '../extensions/link-end';
import { TabSelection } from '../extensions/tab-selection';
import { PREVENT_AUTOLINK_META } from '../gfm-autolink-plugin.ts';
import { detectGfmLinkToken, type GfmLinkToken } from '../gfm-link-detector.ts';
import type { PageLink } from '../link-to-listed-page.ts';
import { getPageListCache } from '../page-list-cache';
import { inOneStep, marksWholeLines, withoutNextBlock } from '../selection/marked-lines.ts';
import { placeCaretBehindPastedBlocks } from '../selection/place-caret.ts';
import { dispatchAsOwnUndoStep, undoManagerOf } from '../undo-isolation.ts';
import { getEditorContentMarkdownManager } from '../utils/md-singleton.ts';
import { sliceForCell } from './blocks-for-cell.ts';
import {
  copiedMarkdownWithoutNotes,
  OK_COPY_NAME_MIME,
  OK_INTERNAL_CLIPBOARD_MIME,
  OK_INTERNAL_TEXT_MIME,
  stripClipboardOmittedFromFragment,
} from './comment-scrub.ts';
import type { PlaceOnPage } from './copied-headings.ts';
import { linksForPaste, type Rebase } from './copied-links.ts';
import { type ClipboardSource, detectSource } from './detect-source.ts';
import {
  copiedWebLine,
  hasTextOnLine,
  htmlSayingMoreThanPlainText,
  imageCountOfImageOnlyTree,
  isBeforeFirstWord,
  isCopyOfMarkdownView,
  markdownViewCopyForPage,
  onlyCodeIn,
  singleCodeLine,
  wholePassageFor,
  withoutLineEnd,
} from './html-flavor.ts';
import {
  type ClipboardBranch,
  classifyError,
  logConversionFail,
  logIfSlow,
  logSourceDetected,
} from './instrument.ts';
import { hasEnoughSigns, hasInlineSigns, isMarkdown } from './is-markdown.ts';
import { isPageText } from './is-page-text.ts';
import { lineEndsForPlace, partAtLineEnds, withLineEnds } from './line-ends.ts';
import {
  carriesLocalRenderUrl,
  refuseLocalRenderUrls,
  transferCarriesLocalRenderUrl,
} from './local-render-transfer.ts';
import {
  detectCopiedLink,
  detectCopiedLinkHref,
  detectLoneGfmUrl,
  detectLoneTrustedUrl,
  isOnlyAddress,
  labelSpellsHref,
} from './lone-url.ts';
import {
  copiedCommand,
  isLastCopiedCells,
  isLastCopiedMarkdown,
  isNamedCopy,
  lastCopiedCommand,
  lastEditorCopy,
  lineEndsOfCopy,
  pageOfLastCopy,
  withUnixLineEndings,
} from './own-clipboard-text.ts';
import { markdownWithOwnSources, withOwnSources } from './own-sources.ts';
import { listOfOneItem } from './page-independent-content.ts';
import { notifyPasteDegraded } from './paste-failure-toast.ts';
import { pasteIntoNote, wouldSplitNote } from './paste-into-note.ts';
import { pastedCellsKey, rectOfPastedCells } from './pasted-cells.ts';
import {
  followsAmount,
  isShellVariable,
  keepPastedSigns,
  VALUES_COMPARED,
} from './pasted-signs.ts';
import { isPlainPaste } from './plain-paste-request.ts';
import { codeOfOneBlock } from './serialize.ts';
import { pieceFor, standsAlone } from './touched-headings.ts';
import { readTabbedTable, readTsvRows } from './tsv-fields.ts';
import { textOfBlocks, type VisibleBlock, visibleBlocks } from './visible-text.ts';
import { keepWindowsPaths } from './windows-paths.ts';

export type LinkToOwnPage = (address: string, sourcePath: string) => PageLink | null;

interface PasteDispatcherDeps {
  mdManager: MarkdownManager;
  linkToOwnPage?: LinkToOwnPage;
  takePastedImageFiles?: (view: EditorView, files: readonly File[]) => boolean;
  selectDropPoint?: (view: EditorView, event: DragEvent, href: string | null) => void;
}

type ClipboardMdast = ReturnType<typeof htmlToMdast>;

type ClipboardNode = ClipboardMdast['children'][number];

type DispatchSurface = 'paste' | 'drop';

export function createHandlePaste(deps: PasteDispatcherDeps) {
  return (view: EditorView, event: ClipboardEvent, slice?: Slice): boolean => {
    if (pastedCellsKey.getState(view.state)) undoManagerOf(view.state)?.stopCapturing();
    return handleDropOrPaste(view, event, 'paste', deps, slice);
  };
}

export function createHandleDrop(deps: PasteDispatcherDeps) {
  return (view: EditorView, event: DragEvent, slice?: Slice): boolean => {
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      return false;
    }
    if (view.dragging && slice && wouldSplitNote(view, event, slice)) return true;
    return handleDropOrPaste(view, event, 'drop', deps, slice);
  };
}

function placeOfPaste(state: EditorState): PlaceOnPage {
  const { doc: page, selection } = state.tr.deleteSelection();
  return { page, at: selection.from };
}

function handleDropOrPaste(
  view: EditorView,
  event: ClipboardEvent | DragEvent,
  surface: DispatchSurface,
  deps: PasteDispatcherDeps,
  parsed?: Slice,
): boolean {
  const dt =
    surface === 'paste'
      ? (event as ClipboardEvent).clipboardData
      : (event as DragEvent).dataTransfer;
  if (!dt || (dt.types.length === 0 && !dt.getData('text/plain'))) return false;
  if (transferCarriesLocalRenderUrl(dt)) {
    refuseLocalRenderUrls();
    return true;
  }

  const start = performance.now();
  const source = detectSource(dt);
  const privateMarkdown = dt.getData(OK_INTERNAL_CLIPBOARD_MIME);
  const publicText = withUnixLineEndings(dt.getData('text/plain'));
  const words = publicText || withUnixLineEndings(dt.getData(OK_INTERNAL_TEXT_MIME));
  const plain = privateMarkdown ? publicText : words;
  const html = htmlSayingMoreThanPlainText(dt);

  if (surface === 'drop' && view.dragging) {
    logSourceDetected({ view: 'wysiwyg', branch: 'drag', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'drag', source });
    return false;
  }
  const isFromEditor = /data-pm-slice/i.test(html);
  const command = copiedCommand(html, plain);
  const internal = privateMarkdown || command?.markdown;
  const copy =
    isFromEditor && surface === 'paste'
      ? lastEditorCopy(plain, html, view.state.schema)
      : undefined;
  const mayLink = !internal && (!isFromEditor || isOnlyAddress(plain, copy?.slice ?? parsed));
  const mayLinkWords = mayLink && !view.state.selection.empty;
  const website = mayLinkWords ? detectLoneTrustedUrl(plain, 'website') : null;
  const ownPage = mayLink ? linkToPastedPage(view, plain, deps) : null;
  const href =
    website && (ownPage?.href ?? detectCopiedLinkHref(plain, html) ?? detectLoneTrustedUrl(plain));
  if (surface === 'drop') deps.selectDropPoint?.(view, event as DragEvent, href);
  const marked = withoutNextBlock(view.state);
  const ends = lineEndsForPlace(marked, lineEndsOfCopy(html));
  const slice = surface === 'paste' ? parsed && withLineEnds(parsed, ends) : undefined;
  const copiedSlice = isFromEditor ? (copy?.slice ?? parsed) : undefined;
  const bare = (internal || plain).replace(/^\n+|\n+$/g, '');
  const edges = ends.before + bare + ends.behind;

  if (isPlainPasteForSurface(event, surface)) {
    if (words) {
      pasteUnformatted(
        view,
        words,
        isLastCopiedMarkdown(words) ? visibleBlocksOf(view, words, deps, source) : undefined,
      );
    }
    logSourceDetected({ view: 'wysiwyg', branch: 'shift', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'shift', source });
    return true;
  }

  const inNote = isInHiddenNote(view.state);
  const pastedBefore = surface === 'paste' ? pastedCellsKey.getState(view.state) : null;
  const payload = copy?.slice ?? slice;
  const ownCells =
    isFromEditor && payload && (pastedBefore || isInTable(view.state))
      ? pastedCells(payload)
      : null;
  const webLine = surface === 'paste' ? copiedWebLine(html, plain) : null;
  const lineInText = webLine && !isBeforeFirstWord(view.state.selection.$to) ? webLine : null;
  const pastedHtml = lineInText ?? html;
  const early =
    html && !isFromEditor && (pastedBefore || isInOneTable(view.state))
      ? readClipboardHtml(view, pastedHtml)
      : null;
  const cells = early?.mdast ? copiedCells(early.mdast, html) : null;
  const goesToPastedCells = pastedBefore && (ownCells ?? cells);

  const vscodeData = dt.getData('vscode-editor-data');
  const isInCode = isCursorInCodeBlock(view) && !goesToPastedCells;
  if (isInCode || (vscodeData && inNote)) {
    const branch = isInCode ? 'codeblock' : 'note';
    const lineEnd = command && isLineEndSelected(view.state) ? '\n' : '';
    const code = command ? command.words + lineEnd : words;
    insertPlainText(view, code || dt.getData('text/uri-list'));
    logSourceDetected({ view: 'wysiwyg', branch, source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch, source });
    return true;
  }

  if (plain && mayLink && !goesToPastedCells) {
    const replacesLines =
      marksWholeLines(view.state) &&
      !inNote &&
      !isInInlineCode(view.state) &&
      (ownPage !== null || !detectCopiedLinkHref(plain, html));
    if (!view.state.selection.empty && !replacesLines) {
      if (href && linkifySelection(view, { text: plain.trim(), href }, source)) {
        logSourceDetected({ view: 'wysiwyg', branch: 'url', source });
        logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'url', source });
        return true;
      }
    } else {
      if (ownPage && !isInInlineCode(view.state)) {
        const { href, label } = ownPage;
        const link = { type: 'text', text: label, marks: [{ type: 'link', attrs: { href } }] };
        if (
          readsBackBesideItsOwnWords(link, ownPage, deps.mdManager) &&
          applyJsonSlice(view, lineOf(link), source, 'url', plain)
        ) {
          logSourceDetected({ view: 'wysiwyg', branch: 'url', source });
          logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'url', source });
          return true;
        }
      }
      const mayHideWords = html ? /%%/ : /%%.+%%/;
      const gfmToken = mayHideWords.test(plain) ? null : detectLoneGfmUrl(plain);
      const link = gfmToken && lineOfItsOwnLink(gfmToken, html);
      const address = isFromEditor ? edges : '';
      if (
        gfmToken &&
        (link
          ? applyJsonSlice(view, link, source, 'url', address, undefined, undefined, copiedSlice)
          : tryBranchMarkdown(view, gfmToken, deps, 'url', source, address, undefined, copiedSlice))
      ) {
        logSourceDetected({ view: 'wysiwyg', branch: 'url', source });
        logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'url', source });
        return true;
      }
    }
  }

  const page = copy?.page ?? pageOfLastCopy(dt.getData(OK_COPY_NAME_MIME));
  const editor = page && editorOf(view);
  const rebase =
    page &&
    editor &&
    linksForPaste(
      page,
      { path: getEditorPath(editor), ...placeOfPaste(view.state) },
      getPageListCache(),
    );
  const isFromMarkdownView = !isFromEditor && isCopyOfMarkdownView(html);
  const isLiteralForCells =
    isFromEditor &&
    view.state.selection instanceof CellSelection &&
    copiedMarkdownWithoutNotes(dt) === internal;
  const item = listOfOneItem(copiedSlice);
  const isValueForCells =
    isLiteralForCells || (item && startsInTable(view.state) && wordsOfLoneItem(item));
  const plainIsMarkdown = isFromEditor
    ? !isValueForCells &&
      ((item && LIST_MARKER_RE.test(plain)) ||
        hasEnoughSigns(plain) ||
        (!copy &&
          copiedSlice &&
          isNamedCopy(html) &&
          (startsInTable(view.state)
            ? isMoreThanCellHolds(plain, view, deps)
            : namesMoreBlocks(plain, copiedSlice, deps))))
    : isFromMarkdownView ||
      isMarkdown(
        plain,
        html ? source : 'plaintext',
        startsInTable(view.state) ? 'tableCell' : 'page',
      );
  const copied = isFromMarkdownView ? markdownViewCopyForPage(plain, html) : plain;
  const written = isFromMarkdownView ? withoutOuterIndent(copied) : plain;
  const withNumberInWords = (words: string) =>
    isNumberedLineOfNoList(words, html) && goesOnWithWords(marked)
      ? words.trim().replace(/\d+/, '$&\\')
      : undefined;
  const markdown =
    withNumberInWords(plain) ??
    (lineInText && !LIST_MARKER_RE.test(plain) ? withoutLineEnd(plain) : written);

  if (
    internal &&
    !isLiteralForCells &&
    tryBranchMarkdown(view, internal, deps, 'internal', source, edges, rebase, copiedSlice)
  ) {
    logSourceDetected({ view: 'wysiwyg', branch: 'internal', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'internal', source });
    return true;
  }

  if (
    item &&
    copy?.slice &&
    !startsInTable(view.state) &&
    applyJsonSlice(
      view,
      { type: 'doc', content: [item.toJSON()] },
      source,
      'C',
      plain,
      undefined,
      rebase,
      copiedSlice,
    )
  ) {
    logSourceDetected({ view: 'wysiwyg', branch: 'C', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'C', source });
    return true;
  }

  if (vscodeData && plain && tryBranchA(view, vscodeData, plain, source)) {
    logSourceDetected({ view: 'wysiwyg', branch: 'A', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'A', source });
    return true;
  }

  const gfm = dt.getData('text/x-gfm') || (html ? '' : dt.getData('text/markdown'));
  if (gfm && tryBranchMarkdown(view, gfm, deps, 'B', source, plain)) {
    logSourceDetected({ view: 'wysiwyg', branch: 'B', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'B', source });
    return true;
  }

  const isWholeCellsFromEditor = isFromEditor && slice !== undefined && isWholeCells(slice);

  const passage = isFromMarkdownView && !inNote ? wholePassageFor(plain, html) : undefined;
  if (
    passage !== undefined &&
    pasteWholePassage(
      view,
      { passage, markdown: withNumberInWords(passage) ?? passage },
      plain,
      deps,
      source,
      rebase,
    )
  ) {
    logSourceDetected({ view: 'wysiwyg', branch: 'B', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'B', source });
    return true;
  }

  if (
    plain &&
    html &&
    plainIsMarkdown &&
    !cells &&
    !isWholeCellsFromEditor &&
    (isFromMarkdownView || !isPageText(markdown, html, 'wysiwyg', source)) &&
    tryBranchMarkdown(
      view,
      withCallouts(view, markdown, source),
      deps,
      'B',
      source,
      isFromMarkdownView ? withoutIndent(copied) : isFromEditor ? edges : plain,
      rebase,
      isFromMarkdownView ? 'markdown-view' : isFromEditor ? copiedSlice : 'plain-text',
    )
  ) {
    logSourceDetected({ view: 'wysiwyg', branch: 'B', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'B', source });
    return true;
  }

  if (isFromEditor) {
    logSourceDetected({
      view: 'wysiwyg',
      branch: 'C',
      source,
    });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'C', source });
    if (ownCells && !inNote) {
      const rows = rebase ? ownCells.rows.map(rebase) : ownCells.rows;
      const tr = buildCellsTr(view.state, rows);
      tr.setMeta('paste', true).setMeta('uiEvent', 'paste');
      view.dispatch(tr.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
      return true;
    }
    const content =
      payload && copyKeepingSources(view, rebase?.(payload.content) ?? payload.content);
    if (payload && inNote) {
      const fragment = content ?? payload.content;
      const words =
        ownCells && !plain.trim()
          ? stripClipboardOmittedFromFragment(fragment, view.state.schema)
          : fragment;
      const intoNote = pasteIntoNote(view.state, words);
      if (intoNote) view.dispatch(intoNote);
      return !!intoNote || !!ownCells;
    }
    const rebased =
      payload && content && content !== payload.content
        ? new Slice(content, payload.openStart, payload.openEnd)
        : copy?.slice;
    const inCell = startsInTable(view.state) ? (rebased ?? slice) : undefined;
    const forCell = inCell && sliceForCell(inCell);
    const copied = forCell === inCell ? rebased : forCell;
    const placed = copied && withLineEnds(partAtLineEnds(copied).piece, ends);
    if (placed && pasteSlice(view, event as ClipboardEvent, placed)) return true;
    if (surface === 'drop' && copiedSlice && isPutApart(view.state, copiedSlice))
      return pasteSlice(view, event as ClipboardEvent, copiedSlice);
    if (!slice?.size) return false;
    return (
      joinCopiedCode(view, slice) ||
      pasteWholeBlocks(view, event as ClipboardEvent, slice) ||
      ((marked !== view.state || slice !== parsed) &&
        pasteSlice(view, event as ClipboardEvent, slice))
    );
  }

  const read = early ?? (html ? readClipboardHtml(view, pastedHtml) : null);
  if (read && !read.mdast) reportUnreadableHtml(read.error, html, source);
  const mdast = cells?.page ?? read?.mdast;
  if (mdast && startsInTable(view.state)) formulasInLines(mdast);

  if (mdast && takeRepeatedImageFiles(view, mdast, dt, deps)) {
    logSourceDetected({ view: 'wysiwyg', branch: 'file', source });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'file', source });
    return true;
  }

  const docBefore = view.state.doc;
  if (
    mdast &&
    (insertLineOfCode(view, onlyCodeIn(mdast)) ||
      tryBranchHtml(view, mdast, html, cells?.rows ?? 0, deps, source, plain))
  ) {
    logSourceDetected({
      view: 'wysiwyg',
      branch: 'D',
      source,
    });
    logIfSlow(start, {
      op: surface,
      view: 'wysiwyg',
      branch: 'D',
      source,
      htmlBytes: html.length,
    });
    return Boolean(goesToPastedCells) || plain !== '' || view.state.doc !== docBefore;
  }

  if (inNote && cells && !plain.trim()) return true;

  if (plain) {
    const isForCells = view.state.selection instanceof CellSelection;
    const rows = isForCells ? null : readTabbedTable(plain);
    const isTable = rows && rows.length > 1 && !isMarkdownTable(plain.trimEnd(), deps);
    if (isTable && insertTable(view, rows, plain)) {
      logSourceDetected({ view: 'wysiwyg', branch: 'E', source: 'plaintext' });
      logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'E', source: 'plaintext' });
      return true;
    }
    const link = parseWikiLink(plain);
    const isHeadingLink =
      link?.anchor &&
      link.raw === plain &&
      !/^\[\[\s*(?:"|'[^']*'\s*[,+/\]])|\n/.test(plain) &&
      !isInInlineCode(view.state);
    const readsAsMarkdown = isForCells
      ? plainIsMarkdown && isMarkdownTable(plain, deps)
      : plainIsMarkdown || isHeadingLink;
    if (putNoteBelowLine(view, plain)) {
      logSourceDetected({ view: 'wysiwyg', branch: 'E', source: 'plaintext' });
      logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'E', source: 'plaintext' });
      return true;
    }
    if (readsAsMarkdown && tryBranchMarkdown(view, markdown, deps, 'E', 'markdown-text', plain)) {
      logSourceDetected({ view: 'wysiwyg', branch: 'E', source: 'markdown-text' });
      logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'E', source: 'markdown-text' });
      return true;
    }
    const values = valuesForSelectedCells(view.state, plain);
    if (values) fillCells(view, values, deps);
    else insertPlainText(view, wordsKeepingSources(view, plain));
    logSourceDetected({ view: 'wysiwyg', branch: 'E', source: 'plaintext' });
    logIfSlow(start, { op: surface, view: 'wysiwyg', branch: 'E', source: 'plaintext' });
    return true;
  }

  return false;
}

function takeRepeatedImageFiles(
  view: EditorView,
  mdast: ClipboardMdast,
  dt: DataTransfer,
  deps: PasteDispatcherDeps,
): boolean {
  if (!deps.takePastedImageFiles) return false;
  const imageFiles = Array.from(dt.files ?? []).filter((file) => file.type.startsWith('image/'));
  if (imageFiles.length === 0) return false;
  const images = imageCountOfImageOnlyTree(mdast);
  if (images === null || images === 0 || images > imageFiles.length) return false;
  return deps.takePastedImageFiles(view, imageFiles);
}

function isPlainPasteForSurface(
  event: ClipboardEvent | DragEvent,
  surface: DispatchSurface,
): boolean {
  if (surface === 'paste') {
    return isPlainPaste(event);
  }
  return (event as DragEvent).shiftKey === true;
}

function editorOf(view: EditorView) {
  return (view.dom as TiptapEditorHTMLElement).editor;
}

function linkToPastedPage(
  view: EditorView,
  plain: string,
  { linkToOwnPage }: PasteDispatcherDeps,
): PageLink | null {
  if (!linkToOwnPage) return null;
  const editor = editorOf(view);
  const path = editor ? getEditorPath(editor) : null;
  return path === null ? null : linkToOwnPage(plain.trim(), path);
}

function lineOf(...content: JSONContent[]): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content }] };
}

function lineOfItsOwnLink(token: string, html: string): JSONContent | null {
  const address = detectGfmLinkToken(token);
  if (!address) return null;
  const copied = detectCopiedLink(token, html);
  const leadsElsewhere =
    copied && copied.href !== address.href && !labelSpellsHref(address.href, copied.href);
  const { label, href } = leadsElsewhere ? copied : { label: address.text, href: address.href };
  const linkStyle = styleOfLink(label, href);
  if (linkStyle === 'gfm-autolink') return null;
  const link = { type: 'text', text: label, marks: [{ type: 'link', attrs: { href, linkStyle } }] };
  const behind = token.slice(label.length);
  return behind ? lineOf(link, { type: 'text', text: behind }) : lineOf(link);
}

function readsBackBesideItsOwnWords(
  link: JSONContent,
  { href, label }: PageLink,
  mdManager: MarkdownManager,
): boolean {
  const line = lineOf(link, { type: 'text', text: ` ${label}` });
  const words = mdManager.parse(mdManager.serialize(line)).content?.[0]?.content ?? [];
  const linked = words.filter(({ marks }) =>
    marks?.some(({ type, attrs }) => type === 'link' && attrs?.href === href),
  );
  return linked.map(({ text }) => text).join('') === label;
}

function formatsAtCursor({ selection, storedMarks }: EditorState): readonly Mark[] {
  const { empty, $from, $to } = selection;
  return storedMarks ?? (empty ? $from.marks() : $from.marksAcross($to)) ?? [];
}

function isInInlineCode(state: EditorState): boolean {
  return formatsAtCursor(state).some(({ type }) => type.name === 'code');
}

function isCursorInCodeBlock(view: EditorView): boolean {
  const { $from } = view.state.selection;
  for (let depth = $from.depth; depth >= 0; depth--) {
    if ($from.node(depth).type.name === 'codeBlock') return true;
  }
  return false;
}

function withCallouts(view: EditorView, markdown: string, source: ClipboardSource): string {
  return source === 'notion' && !isInTable(view.state) ? asideToCallout(markdown) : markdown;
}

const ITEM_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;
const CODE_INDENT_RE = /^(?: {4}| {0,3}\t)/;

function withoutIndent(plain: string): string {
  const isIndented = CODE_INDENT_RE.test(plain) || (/^ {2}/.test(plain) && ITEM_RE.test(plain));
  return isIndented ? plain.replace(/^\s+(?=\S)/, '') : plain;
}

function withoutOuterIndent(markdown: string): string {
  const lines = markdown.split('\n');
  const first = lines.find((line) => line.trim()) ?? '';
  let outer = first.slice(0, first.search(/[^ \t]|$/));
  const standsFurtherOut = (line: string) => line.trim() !== '' && !line.startsWith(outer);
  if (!CODE_INDENT_RE.test(outer)) return markdown;
  if (!ITEM_RE.test(first) && lines.some(standsFurtherOut)) return markdown;
  return lines
    .map((line) => {
      if (standsFurtherOut(line)) outer = line.slice(0, line.search(/[^ \t]|$/));
      return line.slice(outer.length);
    })
    .join('\n');
}

function isNumberedLineOfNoList(plain: string, html: string): boolean {
  return /^\d+[.)] .+$/.test(plain.trim()) && !/<li[\s>]|<pre data-pm-slice/i.test(html);
}

export function canLinkSelection({ doc, schema, selection }: EditorState): boolean {
  const { $from, $to, from, to } = selection;
  if (!(selection instanceof TextSelection) || !$from.sameParent($to)) return false;
  const { link, code } = schema.marks;
  if (!link || !$from.parent.type.allowsMarkType(link)) return false;
  return !code || !doc.rangeHasMark(from, to, code);
}

function linkifySelection(
  view: EditorView,
  { text, href }: GfmLinkToken,
  source: ClipboardSource,
): boolean {
  try {
    const { state } = view;
    if (!canLinkSelection(state)) return false;
    const { doc, schema, selection, tr } = state;
    const { from, to } = selection;
    const { link } = schema.marks;
    const address = wholeAddressIn(doc, selection);
    if (address)
      linkNewWords(tr, address, text, link.create({ href, linkStyle: styleOfLink(text, href) }));
    else tr.addMark(from, to, link.create({ href }));
    tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
    view.dispatch(tr.setMeta('paste', true).setMeta(PREVENT_AUTOLINK_META, true));
    return true;
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'linkifySelection',
      source,
      branch: 'url',
      reason: `${(err as Error)?.message ?? 'unknown'} (href=${href})`,
      errorClass: classifyError(err),
    });
    notifyPasteDegraded('wysiwyg', t`Pasted as text. The link couldn't be added.`);
    return false;
  }
}

function visibleBlocksOf(
  view: EditorView,
  markdown: string,
  deps: PasteDispatcherDeps,
  source: ClipboardSource,
): VisibleBlock[] {
  const command = lastCopiedCommand(markdown);
  if (command) return [command];
  let json: JSONContent;
  try {
    json = deps.mdManager.parse(markdown);
  } catch (err) {
    logVisibleTextFail('mdManagerParse', err, source);
    return [markdown];
  }
  try {
    return visibleBlocks(view.state.schema.nodeFromJSON(json));
  } catch (err) {
    logVisibleTextFail('applyJsonSlice', err, source);
    return [markdown];
  }
}

function logVisibleTextFail(
  stage: 'mdManagerParse' | 'applyJsonSlice',
  err: unknown,
  source: ClipboardSource,
): void {
  logConversionFail({
    view: 'wysiwyg',
    stage,
    source,
    branch: 'shift',
    reason: (err as Error)?.message ?? 'unknown',
    errorClass: classifyError(err),
  });
}

function partsBetweenBlankLines(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]+$/gm, '')
    .split(/\n(?=\n)/)
    .map((part, index) => (index === 0 ? part : part.slice(1)));
}

function takesSeveralParagraphs($pos: ResolvedPos): boolean {
  if ($pos.parent.inlineContent && !isParagraphOrHeading($pos.parent)) return false;
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.spec.tableRole) return false;
  }
  return true;
}

const MAX_PASTE_ESCAPES = 2048;
const SIGNS = String.raw`[{\`$]+|%%|==|<(?=!--|br>|[\w.-]+[:/ \t][^<>\n]*>)`;
const SIGNS_IN_BACKTICKS = new RegExp(String.raw`(\[\[|${SIGNS})`);
const SIGNS_OF_CODE = new RegExp(String.raw`(\`[^\`\n]+\`|\[\[[^[\]\r\n]+\]\]|${SIGNS})`);
const LINKS_FORMULAS_AND_NOTES = /(\[\[[^[\]\r\n]+\]\]|(?<!\\)\$(?=\S)[^$\r\n]*[^$\s]\$(?!\d)|%%)/;
const PAIR_OR_LINK = /\$(?=\S)[^$\r\n]*[^$\s]\$(?!\d)|==[\s\S]*==|\[\[/;
const NOTE_EMBED_OR_FORMULA_BLOCK = /%%|<!--|!\[\[|\$\$/;

function hasMark(node: JSONContent | undefined, name: string): boolean {
  return !!node?.marks?.some(({ type }) => type === name);
}

const WORDS: ReadonlySet<string | undefined> = new Set([
  'blockquote',
  'commentBlock',
  'heading',
  'list',
  'listItem',
  'paragraph',
  'text',
  'wikiLink',
  'wikiLinkEmbed',
]);

function holdsCode(nodes: readonly JSONContent[]): boolean {
  return nodes.some((node, at) => {
    if (node.type === 'mathInline')
      return isShellVariable(String(node.attrs?.formula), nodes[at + 1]?.text);
    return !WORDS.has(node.type) || hasMark(node, 'code') || holdsCode(node.content ?? []);
  });
}

function holdsComparison(nodes: readonly JSONContent[]): boolean {
  return nodes.some((node, at) => {
    if (!hasMark(node, 'highlight')) return holdsComparison(node.content ?? []);
    const before = nodes[at - 1];
    return !hasMark(before, 'highlight') && /[\w)\]]["'`]?$/.test(before?.text ?? '');
  });
}

const LINK_OR_ADDRESS = /\[\[|\$\$|:\/\/\S*%%/;
const NOTES: ReadonlySet<string | undefined> = new Set(['comment', 'commentBlock']);
const SHOWN_AT_ONCE: ReadonlySet<string | undefined> = new Set([
  ...NOTES,
  'highlight',
  'mathInline',
]);

function holds(node: JSONContent, names: ReadonlySet<string | undefined>): boolean {
  const { type, marks = [], content = [] } = node;
  return (
    names.has(type) ||
    marks.some((mark) => names.has(mark.type)) ||
    content.some((child) => holds(child, names))
  );
}

function formulasAmong(nodes: readonly JSONContent[]): string[] {
  return nodes.flatMap(({ type, attrs, content = [] }) =>
    type === 'mathInline' ? [`$${attrs?.formula}$`] : formulasAmong(content),
  );
}

const FREE_NOTE_OR_SIGN_ALONE =
  /(?<![\w"'%/\\+=-])%%(?!%|\s*%%)((?:(?!%%)[\s\S])+)%%(?![\w"'%/\\=-])|^[ \t]*%%[ \t]*$/gm;
const SETTINGS_OF_A_DIAGRAM = /^\{(?:config|init|wrap)\b/;

function signsOfNotes(text: string): ReadonlySet<number> {
  const signs = new Set<number>();
  for (const { 0: found, 1: words = '', index } of text.matchAll(FREE_NOTE_OR_SIGN_ALONE)) {
    const divides = /^\s\d/.test(words) && /^\s\d/.test(text.slice(index + found.length));
    if (divides || SETTINGS_OF_A_DIAGRAM.test(words)) continue;
    signs.add(index + found.indexOf('%%')).add(index + found.lastIndexOf('%%'));
  }
  return signs;
}

const isNoteOverLines = (node: JSONContent | undefined) =>
  node?.type === 'commentBlock' && node.attrs?.sourceLayout !== 'inline';

function putNoteBelowLine(view: EditorView, text: string): boolean {
  const { $from, $to } = view.state.selection;
  if ($from.depth !== 1 || !$from.parentOffset || $to.pos === $to.end()) return false;
  if (!/^\s*(?:%%|<!--)/.test(text) || !isInWrittenTextOutsideLists(view.state)) return false;
  if (!isOneLineOfText($from.parent)) return false;
  if (isInInlineCode(view.state) || isInHiddenNote(view.state)) return false;
  const manager = getEditorContentMarkdownManager();
  const [note, ...rest] = manager.parseWithFallback(text.trim()).content ?? [];
  if (!isNoteOverLines(note) || rest.length > 0) return false;
  const tr = view.state.tr.deleteSelection();
  tr.insert(tr.selection.$from.after(), view.state.schema.nodeFromJSON(note));
  view.dispatch(tr.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
  return true;
}

function literalParagraphs(schema: Schema, text: string, parts: readonly string[], limit: number) {
  const { paragraph } = schema.nodes;
  const escaped = [schema.marks.escapeMark.create()];
  const inBackticks = (code: string) =>
    code
      .split(SIGNS_IN_BACKTICKS)
      .flatMap((value, i) => (value ? [schema.text(value, i % 2 ? escaped : [])] : []));
  const manager = getEditorContentMarkdownManager();
  const read = (written: string) => manager.parseWithFallback(written).content ?? [];
  const whole = limit > 0 && /%%|<!--/.test(text) ? read(withoutIndent(text)) : [];
  const keepsNotes = whole.some((node) => holds(node, NOTES));
  const notes = keepsNotes ? signsOfNotes(parts.join('\n\n')) : undefined;
  let left = limit;
  let end = 0;
  const runsOf = (part: string) => {
    let start = end;
    end += part.length + 2;
    const isPlain = left === 0 || !/<\S|[`${]|==/.test(part);
    const isAll = whole.length > 0 && parts.length === 1;
    const nodes = isPlain ? [] : isAll ? whole : read(withoutIndent(part));
    if (nodes[0]?.type === 'paragraph' && nodes[0].content?.[0]?.text === part)
      return [schema.text(part)];
    const formulas = new Set(formulasAmong(nodes));
    const comparesValues =
      holdsComparison(nodes) || (VALUES_COMPARED.test(part) && /&&|\|\|/.test(part));
    const isCode =
      comparesValues || holdsCode(nodes) || /\\\}/.test(part.replace(/\$[^$\n]*[^$\s]\$/g, ''));
    const isSplit = left > 0 && (isCode || notes || formulas.size > 0 || part.includes('[['));
    const runs = isSplit
      ? part.split(isCode ? SIGNS_OF_CODE : LINKS_FORMULAS_AND_NOTES, 2 * left + 3)
      : [part];
    const escapes = (runs.length - 1) / 2;
    if (escapes > left) {
      left = 0;
      return part ? [schema.text(part)] : [];
    }
    left -= escapes;
    const isMeant = (value: string, start: number, next: string) => {
      if (value === '%%') return notes ? notes.has(start) : !isCode;
      if (value === '==') return !comparesValues;
      return !isCode || (keepsNotes && next.startsWith('!--'));
    };
    return runs.flatMap((value, i) => {
      const at = start;
      start += value.length;
      if (!value) return [];
      if (i % 2 === 0) return [schema.text(value)];
      if (formulas.has(value) && followsAmount(runs[i - 1], value)) return inBackticks(value);
      if (value.startsWith('[[') || formulas.has(value))
        return [schema.text(value, [schema.marks.sourceLiteral.create({ sourceRaw: value })])];
      if (isMeant(value, at, runs[i + 1])) return [schema.text(value)];
      return value.startsWith('`') ? inBackticks(value) : [schema.text(value, escaped)];
    });
  };
  const blocks = parts.map((part) => paragraph.create(null, runsOf(part)));
  return { blocks, whole, isWithinLimit: left > 0 };
}

function literalWords(schema: Schema, text: string): readonly ProseMirrorNode[] {
  if (!text) return [];
  const isLeftToThePage = !PAIR_OR_LINK.test(text) || NOTE_EMBED_OR_FORMULA_BLOCK.test(text);
  if (isLeftToThePage) return [schema.text(text)];
  return literalParagraphs(schema, text, [text], MAX_PASTE_ESCAPES).blocks[0].children;
}

const withMarks = (nodes: readonly ProseMirrorNode[], marks: readonly Mark[]) =>
  nodes.map((node) => node.mark(node.marks.reduce((set, mark) => mark.addToSet(set), marks)));

function plainTextSlice(state: EditorState, text: string, asReopened: boolean): Slice {
  const { schema } = state;
  const { paragraph } = schema.nodes;
  const formats = formatsAtCursor(state);
  const paragraphs = partsBetweenBlankLines(text);
  const parts = paragraphs.length > 1 ? paragraphs : [text];
  const limit = isInInlineCode(state) ? 0 : MAX_PASTE_ESCAPES;
  const { whole, isWithinLimit, ...literal } = literalParagraphs(schema, text, parts, limit);
  let { blocks } = literal;
  const manager = getEditorContentMarkdownManager();
  const read = (written: string) => manager.parseWithFallback(written).content ?? [];
  const opensNote = isNoteOverLines(whole[0]);
  const isNested = state.selection.$from.depth > 1 && whole.some(isNoteOverLines);
  const isRead = asReopened && isWithinLimit && !isNested && !isInHiddenNote(state);
  if (isRead && /\[\[|%%|<!--|==|\$/.test(text)) {
    const isBesideWords = leavesText(state) && !opensNote;
    const [first, ...others] = blocks;
    const anchored = paragraph.create(null, [schema.text(' '), ...first.children]);
    const pasted = schema.topNodeType.create(null, [isBesideWords ? anchored : first, ...others]);
    const written = manager.serialize(pasted.toJSON());
    const reopened = { type: 'doc', content: read(written) };
    const isShownAtOnce = LINK_OR_ADDRESS.test(text) || holds(reopened, SHOWN_AT_ONCE);
    const withoutBlanks = (markdown: string) => markdown.replace(/\s+/g, '');
    const savesTheSame = withoutBlanks(manager.serialize(reopened)) === withoutBlanks(written);
    const { $to } = state.selection;
    const isBeforeNote = $to.nodeAfter?.marks.some(({ type }) => NOTES.has(type.name));
    const partsLine = opensNote || parts.length > 1;
    const isWords = reopened.content.every(
      (block) =>
        (partsLine && isNoteOverLines(block)) ||
        (block.content ?? []).every(({ type }) => type === 'text'),
    );
    const fits = $to.pos === $to.end() || (isWords && !isBeforeNote);
    if (isShownAtOnce && savesTheSame && fits) {
      blocks = reopened.content.map((node) => schema.nodeFromJSON(node));
      if (isBesideWords) blocks[0] = blocks[0].cut(1);
      const [blanks] = /[ \t\n]*$/.exec(parts.at(-1) ?? '') ?? [''];
      const last = blocks.at(-1);
      if (blanks && last?.type === paragraph)
        blocks[blocks.length - 1] = last.copy(last.content.addToEnd(schema.text(blanks)));
    }
  }
  blocks = blocks.map((block) =>
    block.type === paragraph
      ? block.copy(Fragment.fromArray(withMarks(block.children, formats)))
      : block,
  );
  if (isNoteOverLines(whole.at(-1)) || blocks.at(-1)?.type !== paragraph)
    blocks.push(paragraph.create());
  if (blocks.length === 1 && !opensNote) return new Slice(blocks[0].content, 0, 0);
  const isOpen = !opensNote && blocks[0].type === paragraph;
  return new Slice(Fragment.fromArray(blocks), isOpen ? 1 : 0, 1);
}

function endHighlight(state: EditorState, tr: Transaction): void {
  const { highlight } = state.schema.marks;
  if (!highlight.isInSet(formatsAtCursor(state))) tr.removeStoredMark(highlight);
}

function insertPlainText(view: EditorView, text: string, asReopened = true): void {
  if (!text) return;
  const state = isCursorInCodeBlock(view) ? view.state : withoutNextBlock(view.state);
  const { schema, selection, tr } = state;
  const isInWordsOfCell = isParagraphOrHeading(selection.$from.parent);
  if (takesSeveralParagraphs(selection.$from)) {
    tr.replaceSelection(plainTextSlice(state, text, asReopened));
    endHighlight(state, tr);
  } else if (isInWordsOfCell && !isInInlineCode(state) && !isInHiddenNote(state)) {
    const words = withMarks(literalWords(schema, text), formatsAtCursor(state));
    tr.replaceSelection(new Slice(Fragment.from(words), 0, 0));
  } else {
    tr.replaceSelectionWith(schema.text(text));
  }
  const paste = inOneStep(view.state, state, tr);
  view.dispatch(paste.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
}

function pasteUnformatted(view: EditorView, plain: string, blocks?: readonly VisibleBlock[]): void {
  if (blocks?.every((block) => block.length === 0)) return;
  const values = valuesForSelectedCells(view.state, plain, blocks);
  if (values) fillCells(view, values);
  else if (blocks) insertPlainText(view, textOfBlocks(blocks), false);
  else if (!putNoteBelowLine(view, plain)) insertPlainText(view, plain);
}

function valuesForSelectedCells(
  state: EditorState,
  plain: string,
  blocks?: readonly VisibleBlock[],
): string[][] | null {
  if (!(state.selection instanceof CellSelection)) return null;
  if (isLastCopiedCells(plain)) return readTsvRows(plain);
  if (!blocks) {
    return readTabbedTable(plain) ?? thatFit(state, readTsvRows(plain.replace(/\n$/, '')));
  }
  const values = blocks.flatMap(rowsOfBlock);
  return blocks.every(Array.isArray) ? values : thatFit(state, values);
}

function thatFit(state: EditorState, rows: string[][]): string[][] | null {
  const { table, map, left, top, right, bottom } = selectedRect(state);
  const filled = rows.findLastIndex((row) => row.some(Boolean)) + 1;
  const values = rows.slice(0, Math.max(filled, bottom - top));
  const end = values.reduce((furthest, row) => Math.max(furthest, left + row.length), left);
  if (end > right) return null;
  const last = Math.min(map.height, top + values.length);
  const below = map.cellsInRect({ left, right: end, top: bottom, bottom: last });
  return below.every((pos) => isBlankCell(table.nodeAt(pos))) ? values : null;
}

function isBlankCell(cell: ProseMirrorNode | null): boolean {
  const block = cell && onlyChildOf(cell);
  return block?.type.name === 'paragraph' && block.content.size === 0;
}

function rowsOfBlock(block: VisibleBlock): string[][] {
  return typeof block === 'string' ? block.split('\n').map((line) => line.split('\t')) : [block];
}

function isMarkdownTable(text: string, { mdManager }: PasteDispatcherDeps): boolean {
  const blocks = mdManager.parseWithFallback(text).content ?? [];
  return blocks.length === 1 && blocks[0].type === 'table';
}

function cellOf(value: string, type: NodeType): ProseMirrorNode {
  const { schema } = type;
  const { paragraph, hardBreak } = schema.nodes;
  const lines = value
    .split('\n')
    .flatMap((line) => [hardBreak.create(), ...literalWords(schema, line)]);
  return type.create(null, paragraph.create(null, lines.slice(1)));
}

function formattedCellOf(
  value: string,
  cellType: NodeType,
  { mdManager }: PasteDispatcherDeps,
): ProseMirrorNode | null {
  if (value.includes('\n') || !(hasInlineSigns(value) || detectLoneGfmUrl(value))) return null;
  const [line, ...others] = mdManager.parseWithFallback(value).content ?? [];
  if (line?.type !== 'paragraph' || others.length > 0) return null;
  const keepsItsWords = line.content?.every(({ type, text = '', marks = [] }) => {
    const kinds = marks.map((mark) => mark.type);
    const isAsPasted = value.includes(text) && !kinds.includes('escapeMark');
    return type === 'text' && (kinds.includes('link') || isAsPasted);
  });
  return keepsItsWords ? cellType.create(null, cellType.schema.nodeFromJSON(line)) : null;
}

function wouldOverwriteCells(state: EditorState, values: readonly string[][]): boolean {
  if (!isInOneTable(state)) return false;
  const { $from, to } = state.selection;
  if (pastedCellsKey.getState(state) || $from.parentOffset > 0 || to !== $from.end()) return true;
  const { table, map, left, top } = selectedRect(state);
  const right = Math.min(map.width, left + values[0].length);
  const bottom = Math.min(map.height, top + values.length);
  return map.cellsInRect({ top, left, right, bottom }).some((pos, index) => {
    const cell = table.nodeAt(pos);
    const block = cell && onlyChildOf(cell);
    if (block?.type.name !== 'paragraph') return true;
    return index === 0 ? block !== $from.parent : block.content.size > 0;
  });
}

function insertTable(view: EditorView, values: readonly string[][], copied: string): boolean {
  if (wouldOverwriteCells(view.state, values)) {
    insertPlainText(view, copied);
    return true;
  }
  const { doc, table, tableRow, tableHeader, tableCell } = view.state.schema.nodes;
  const rows = values.map((row, y) =>
    tableRow.create(
      null,
      row.map((value) => cellOf(value, y === 0 ? tableHeader : tableCell)),
    ),
  );
  const page: JSONContent = doc.create(null, table.create(null, rows)).toJSON();
  return applyJsonSlice(view, page, 'plaintext', 'E', copied, { copiedRows: rows.length });
}

function fillCells(
  view: EditorView,
  values: readonly string[][],
  formatting?: PasteDispatcherDeps,
): void {
  const { tableCell } = view.state.schema.nodes;
  const cell = (value: string) =>
    (formatting && formattedCellOf(value, tableCell, formatting)) ?? cellOf(value, tableCell);
  const rows = values.map((row) => Fragment.from(row.map(cell)));
  const tr = buildCellsTr(view.state, rows).setMeta('paste', true);
  view.dispatch(tr.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
}

function leavesText({ selection }: EditorState): boolean {
  const { $from, $to } = selection;
  return (
    selection instanceof TextSelection &&
    ($from.parentOffset > 0 || $to.parentOffset < $to.parent.content.size)
  );
}

function insertLineOfCode(view: EditorView, line: string): boolean {
  const state = withoutNextBlock(view.state);
  if (!line || !leavesText(state)) return false;
  const { schema, tr, storedMarks, selection } = state;
  const { $from, $to } = selection;
  if (!hasTextOnLine($from, 'before') && !hasTextOnLine($to, 'after')) return false;
  const { code } = schema.marks;
  const isCode = (node: ProseMirrorNode | null) => code.isInSet(node?.marks ?? []) !== undefined;
  const words = [schema.text(line, [code.create()])];
  if (isCode($from.nodeBefore) && !isCode($from.nodeAfter)) words.unshift(schema.text(' '));
  if (isCode($to.nodeAfter) && !isCode($to.nodeBefore)) words.push(schema.text(' '));
  tr.replaceSelection(new Slice(Fragment.fromArray(words), 0, 0)).ensureMarks(
    storedMarks ?? $from.marks(),
  );
  const paste = inOneStep(view.state, state, tr).setMeta('paste', true);
  view.dispatch(paste.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
  return true;
}

const SIGNS_IN_CODE = /([{`$[]+|%%|==|<)/;

function readsAsItself(line: ProseMirrorNode): boolean {
  const mdManager = getEditorContentMarkdownManager();
  const written = mdManager.serialize({ type: 'doc', content: [line.toJSON()] });
  const { content = [] } = mdManager.parseWithFallback(written);
  const words = content.flatMap((block) => block.content ?? []).map(({ text = '' }) => text);
  const onOneLine = (text: string) => text.replaceAll('\n', '');
  return onOneLine(words.join('')) === onOneLine(line.textContent);
}

export function codeAsWords(
  { content, type }: ProseMirrorNode,
  $from: ResolvedPos,
  $to = $from,
): Fragment {
  const before = $from.parent.content.cut(0, $from.parentOffset);
  const after = $to.parent.content.cut($to.parentOffset);
  const line = $from.parent.copy(before.append(content).append(after));
  if (line.type.spec.code || readsAsItself(line)) return content;
  const { schema } = type;
  const escaped = schema.marks.escapeMark.create();
  const words = content.content.flatMap(({ marks, text = '' }) =>
    text
      .split(SIGNS_IN_CODE)
      .flatMap((run, i) =>
        run ? [schema.text(run, i % 2 ? escaped.addToSet(marks) : marks)] : [],
      ),
  );
  return words.length > 2 * MAX_PASTE_ESCAPES ? content : Fragment.fromArray(words);
}

function joinCopiedCode(view: EditorView, slice: Slice): boolean {
  const code = codeOfOneBlock(slice);
  const state = withoutNextBlock(view.state);
  if (!code || !leavesText(state)) return false;
  const { selection, tr } = state;
  const words = codeAsWords(code, selection.$from, selection.$to);
  const paste = inOneStep(view.state, state, tr.replaceSelection(new Slice(words, 0, 0)));
  view.dispatch(paste.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
  return true;
}

const LANG_IDENT = /^[A-Za-z0-9_+-]+$/;

function tryBranchA(
  view: EditorView,
  vscodeData: string,
  text: string,
  source: ClipboardSource,
): boolean {
  try {
    const meta = JSON.parse(vscodeData) as { mode?: string };
    const rawLang = typeof meta.mode === 'string' ? meta.mode : '';
    const lang = LANG_IDENT.test(rawLang) ? rawLang : '';
    const codeBlockType = view.state.schema.nodes.codeBlock;
    if (!codeBlockType) return false;
    if (insertLineOfCode(view, singleCodeLine(text))) return true;
    const codeNode = codeBlockType.create(
      { language: lang },
      text ? view.state.schema.text(text) : null,
    );
    const state = withoutNextBlock(view.state);
    const tr =
      replaceFromHeadingStart(state, new Slice(Fragment.from(codeNode), 0, 0)) ??
      state.tr.replaceSelectionWith(codeNode);
    placeCaretBehindPastedBlocks(tr, state.selection);
    const paste = inOneStep(view.state, state, tr);
    dispatchAsOwnUndoStep(view, paste.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
    return true;
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'branchA',
      source,
      branch: 'A',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
    });
    notifyPasteDegraded('wysiwyg');
    return false;
  }
}

const addressOf = ({ attrs, marks }: JSONContent): string =>
  marks?.find(({ type }) => type === 'link')?.attrs?.href ?? attrs?.src ?? '';

function wordsInTheirParts({ type, attrs, marks, text = '', content = [] }: JSONContent): string {
  const inside = content.map((node, i) => {
    const address = addressOf(node);
    const isNext = i > 0 && addressOf(content[i - 1]) === address;
    return `${isNext ? '' : address}${wordsInTheirParts(node)}`;
  });
  const words = text.replace(/\s+/g, '') + inside.join('');
  const isNote = type === 'commentBlock' || marks?.some((mark) => mark.type === 'comment');
  if (isNote) return `<note ${words}>`;
  const isPart = type === 'jsxComponent' || type === 'rawMdxFallback';
  return isPart ? `<${attrs?.componentName ?? type} ${words}>` : words;
}

function changeBetween(before: string, after: string): string {
  const most = Math.min(before.length, after.length);
  let start = 0;
  while (start < most && before[start] === after[start]) start++;
  let end = 0;
  while (end < most - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const between = (words: string) => words.slice(start, words.length - end);
  return `${between(before)}\n${between(after)}`;
}

function namesDefinedIn(page: ProseMirrorNode): Set<string> {
  const names = new Set<string>();
  page.descendants(({ type, attrs }) => {
    if (type.name === 'linkRefDef') names.add(normalizeReferenceLabel(attrs.label));
    if (type.name === 'footnoteDefinition') names.add(`^${attrs.identifier}`);
  });
  return names;
}

function pasteWholePassage(
  view: EditorView,
  { passage, markdown }: { readonly passage: string; readonly markdown: string },
  plain: string,
  { mdManager }: PasteDispatcherDeps,
  source: ClipboardSource,
  rebase?: Rebase,
): boolean {
  if (carriesLocalRenderUrl(passage)) return false;
  let json: JSONContent;
  try {
    json = mdManager.parse(markdown);
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'mdManagerParse',
      source,
      branch: 'B',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
    });
    return false;
  }
  if (showsNothing(json)) return false;
  const names = namesDefinedIn(view.state.doc);
  const brought = namesDefinedIn(view.state.schema.nodeFromJSON(json));
  if ([...brought].some((name) => names.has(name))) return false;
  const readings = (page: ProseMirrorNode) => {
    const shown: JSONContent = page.toJSON();
    const reopened = mdManager.parseWithFallback(mdManager.serialize(shown));
    return [wordsInTheirParts(shown), wordsInTheirParts(reopened)];
  };
  const [spaceBefore = ''] = /^[ \t\u00a0]+/.exec(withoutIndent(plain)) ?? [];
  const [spaceBehind = ''] = /[ \t\u00a0]+$/.exec(plain) ?? [];
  const copied = spaceBefore + passage.trim() + spaceBehind;
  return applyJsonSlice(view, json, source, 'B', copied, undefined, rebase, undefined, (page) => {
    const [shown, reopened] = readings(page);
    if (shown === reopened) return true;
    const [shownBefore, reopenedBefore] = readings(view.state.doc);
    return changeBetween(shownBefore, shown) === changeBetween(reopenedBefore, reopened);
  });
}

function tryBranchMarkdown(
  view: EditorView,
  markdown: string,
  deps: PasteDispatcherDeps,
  branchLabel: 'B' | 'E' | 'url' | 'internal',
  source: ClipboardSource,
  copied = '',
  rebase?: Rebase,
  from?: Slice | 'markdown-view' | 'plain-text',
): boolean {
  const keepsLoneSigns = from === 'markdown-view';
  let json: JSONContent;
  try {
    json =
      keepsLoneSigns && startsInTable(view.state)
        ? deps.mdManager.parseWithFallback(markdown)
        : deps.mdManager.parse(blocksKeepingSources(view, markdown));
    if ((branchLabel === 'E' || from === 'plain-text') && markdown.includes('\\')) {
      keepWindowsPaths(json);
    }
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'mdManagerParse',
      source,
      branch: branchLabel,
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
    });
    notifyPasteDegraded('wysiwyg');
    return false;
  }
  const mayLeaveToText = copied !== '' && branchLabel !== 'internal' && !keepsLoneSigns;
  if (mayLeaveToText && showsNothing(json) && !hasClosedFence(json)) return false;
  const signs = keepsLoneSigns ? copied.trim() : '';
  if (signs && !signs.includes('\n') && showsNothing(json)) {
    insertPlainText(view, copied.replace(/^\n+|\n+$/g, ''));
    return true;
  }
  if (branchLabel === 'E' && json.content?.at(-1)?.type === 'commentBlock')
    json.content.push({ type: 'paragraph' });
  const slice = typeof from === 'string' ? undefined : from;
  return applyJsonSlice(view, json, source, branchLabel, copied, undefined, rebase, slice);
}

const BLOCKS_OF_TEXT: ReadonlySet<string | undefined> = new Set([
  'doc',
  'paragraph',
  'heading',
  'list',
  'listItem',
  'blockquote',
  'codeBlock',
]);

function showsNothing({ type, attrs, content = [] }: JSONContent): boolean {
  const showsSomething = typeof attrs?.checked === 'boolean' || attrs?.language;
  return BLOCKS_OF_TEXT.has(type) && !showsSomething && content.every(showsNothing);
}

function blocksAroundWords({ type, content = [] }: JSONContent): number {
  const own = type === 'jsxComponent' && content.length > 0 ? 1 : 0;
  return content.reduce((count, child) => count + blocksAroundWords(child), own);
}

function namesMoreBlocks(
  markdown: string,
  { content }: Slice,
  { mdManager }: PasteDispatcherDeps,
): boolean {
  const inHtml = blocksAroundWords({ content: content.toJSON() ?? [] });
  return blocksAroundWords(mdManager.parseWithFallback(markdown)) > inHtml;
}

function hasClosedFence({ attrs, content = [] }: JSONContent): boolean {
  return attrs?.sourceUnclosedFence === false || content.some(hasClosedFence);
}

function isMoreThanCellHolds(
  markdown: string,
  { state: { schema } }: EditorView,
  { mdManager }: PasteDispatcherDeps,
): boolean {
  const { content } = schema.nodeFromJSON(mdManager.parseWithFallback(markdown));
  const copied = new Slice(content, 0, 0);
  return sliceForCell(copied) !== copied;
}

type ReadHtml =
  | { readonly mdast: ClipboardMdast }
  | { readonly mdast?: undefined; readonly error: unknown };

function isInParagraphOfItem({ selection: { $from } }: EditorState): boolean {
  return $from.parent.type.name === 'paragraph' && $from.node(-1).type.name === 'listItem';
}

function readClipboardHtml({ state }: EditorView, html: string): ReadHtml {
  try {
    const inTable = startsInTable(state);
    const mdast = htmlToMdast(html, {
      dropComments: true,
      notionCallouts: !isInTable(state),
      tableCaptions:
        !inTable &&
        !pastedCellsKey.getState(state) &&
        !findParentNodeClosestToPos(state.selection.$from, (node) => node.type.name === 'listItem'),
    });
    if (isInHiddenNote(state) || !(inTable || isInParagraphOfItem(state))) return { mdast };
    const whole = joinAcrossBlankLines(mdast);
    const [only, ...others] = whole.children;
    const isOneMessage = only?.type === 'paragraph' && others.length === 0;
    return { mdast: inTable || isOneMessage ? whole : mdast };
  } catch (error) {
    return { error };
  }
}

function reportUnreadableHtml(error: unknown, html: string, source: ClipboardSource): void {
  logConversionFail({
    view: 'wysiwyg',
    stage: 'htmlToMdast',
    source,
    branch: 'D',
    reason: (error as Error)?.message ?? 'unknown',
    errorClass: classifyError(error),
    htmlBytes: html.length,
  });
  notifyPasteDegraded('wysiwyg');
}

function tryBranchHtml(
  view: EditorView,
  mdast: ClipboardMdast,
  html: string,
  copiedRows: number,
  deps: PasteDispatcherDeps,
  source: ClipboardSource,
  copied: string,
): boolean {
  let markdown: string;
  try {
    markdown = mdastToMarkdown(mdast);
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'mdastToMarkdown',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    notifyPasteDegraded('wysiwyg');
    return false;
  }
  let json: JSONContent;
  try {
    json = deps.mdManager.parse(blocksKeepingSources(view, keepPastedSigns(markdown, mdast)));
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'mdManagerParse',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    notifyPasteDegraded('wysiwyg');
    return false;
  }
  if (copied && showsNothing(json)) return false;
  return applyJsonSlice(view, json, source, 'D', copied, { htmlBytes: html.length, copiedRows });
}

function isParagraphOrHeading(node: ProseMirrorNode): boolean {
  return node.type.name === 'paragraph' || node.type.name === 'heading';
}

function isBlankListItem(item: ProseMirrorNode): boolean {
  if (item.textContent.length > 0) return false;
  let onlyEmptyText = true;
  item.forEach((child) => {
    if (!isParagraphOrHeading(child) || child.content.size > 0) onlyEmptyText = false;
  });
  return onlyEmptyText;
}

function isHeadingOfItem($pos: ResolvedPos, itemDepth: number): boolean {
  const item = $pos.node(itemDepth);
  if (item.type.name !== 'listItem' || $pos.parent.type.name !== 'heading') return false;
  return $pos.index(itemDepth) === 1 && item.firstChild?.content.size === 0;
}

function isInTextOfItem($pos: ResolvedPos, itemDepth: number): boolean {
  if ($pos.depth !== itemDepth + 1) return false;
  if ($pos.parent.type.name === 'paragraph') return true;
  return isHeadingOfItem($pos, itemDepth);
}

function withoutEmptyLastText(item: ProseMirrorNode): ProseMirrorNode {
  const last = item.lastChild;
  if (item.childCount < 2 || !last || !isParagraphOrHeading(last) || last.content.size > 0) {
    return item;
  }
  return item.copy(item.content.cut(0, item.content.size - last.nodeSize));
}

function withItemStartRestored(cutItem: ProseMirrorNode): ProseMirrorNode {
  return cutItem.type.createAndFill(cutItem.attrs, cutItem.content) ?? cutItem;
}

function buildListSiblingSpliceTr(
  state: EditorState,
  docNode: ProseMirrorNode,
): Transaction | null {
  const { $from, $to } = state.selection;

  const pastedItems: ProseMirrorNode[] = [];
  let allLists = docNode.content.childCount > 0;
  docNode.content.forEach((child) => {
    if (child.type.name !== 'list') {
      allLists = false;
      return;
    }
    child.forEach((item) => {
      if (item.type.name === 'listItem') pastedItems.push(item);
    });
  });
  if (!allLists || pastedItems.length === 0) return null;

  let itemDepth = -1;
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type.name === 'listItem') {
      itemDepth = depth;
      break;
    }
  }
  if (itemDepth < 0) return null;
  const listDepth = itemDepth - 1;
  for (const $end of [$from, $to]) {
    if (!isInTextOfItem($end, itemDepth)) return null;
    if ($end.start(listDepth) !== $from.start(listDepth)) return null;
  }

  const itemStart = $from.before(itemDepth);
  const itemEnd = $to.after(itemDepth);
  const beforeItem = withoutEmptyLastText(
    $from.node(itemDepth).cut(0, $from.pos - $from.start(itemDepth)),
  );
  const afterItem = $to.node(itemDepth).cut($to.pos - $to.start(itemDepth));

  const replacement: ProseMirrorNode[] = [];
  const keepBefore = !isBlankListItem(beforeItem);
  if (keepBefore) replacement.push(beforeItem);
  replacement.push(...pastedItems);
  if (!isBlankListItem(afterItem)) {
    const hadText = $from.parent.content.size > 0;
    const isTextGone = afterItem.firstChild?.content.size === 0;
    if (isTextGone && (hadText || afterItem.child(1).type.name === 'list')) {
      const last = pastedItems[pastedItems.length - 1];
      const underWords = afterItem.content.cut(afterItem.firstChild.nodeSize);
      replacement[replacement.length - 1] = last.copy(last.content.append(underWords));
    } else {
      replacement.push(withItemStartRestored(afterItem));
    }
  }

  const tr = state.tr.replaceWith(itemStart, itemEnd, Fragment.fromArray(replacement));
  let caretPos = itemStart + (keepBefore ? beforeItem.nodeSize : 0);
  for (const item of pastedItems) caretPos += item.nodeSize;
  return placeCaretBehindPastedBlocks(tr, state.selection, { from: itemStart, to: caretPos - 1 });
}

function listItemsOf(list: ProseMirrorNode): ProseMirrorNode[] {
  const items: ProseMirrorNode[] = [];
  list.forEach((item) => {
    if (item.type.name === 'listItem') items.push(item);
  });
  return items;
}

function pruneTrailingCutBlanks(node: ProseMirrorNode): ProseMirrorNode | null {
  if (node.type.name === 'list') {
    const items = listItemsOf(node);
    while (items.length > 0) {
      const pruned = pruneTrailingCutBlanks(items[items.length - 1]);
      if (pruned) {
        items[items.length - 1] = pruned;
        break;
      }
      items.pop();
    }
    return items.length > 0 ? node.copy(Fragment.fromArray(items)) : null;
  }
  if (node.type.name === 'listItem') {
    const children: ProseMirrorNode[] = [];
    node.forEach((child) => {
      children.push(child);
    });
    if (children.length > 0 && children[children.length - 1].type.name === 'list') {
      const pruned = pruneTrailingCutBlanks(children[children.length - 1]);
      if (pruned) children[children.length - 1] = pruned;
      else children.pop();
    }
    const rebuilt = withoutEmptyLastText(node.copy(Fragment.fromArray(children)));
    return isBlankListItem(rebuilt) ? null : rebuilt;
  }
  return node;
}

function normalizeLeadingCutItems(items: ProseMirrorNode[]): ProseMirrorNode[] {
  let normalized = items;
  while (normalized.length > 0) {
    const first = normalized[0];
    if (isBlankListItem(first)) {
      normalized = normalized.slice(1);
      continue;
    }
    const lifted = liftBlankWrapperItem(first);
    if (lifted) {
      normalized = [...lifted, ...normalized.slice(1)];
      continue;
    }
    break;
  }
  return normalized;
}

function liftBlankWrapperItem(item: ProseMirrorNode): ProseMirrorNode[] | null {
  if (item.childCount === 0) return null;
  const last = item.child(item.childCount - 1);
  if (last.type.name !== 'list') return null;
  for (let i = 0; i < item.childCount - 1; i++) {
    const child = item.child(i);
    if (!isParagraphOrHeading(child) || child.content.size > 0) return null;
  }
  return listItemsOf(last);
}

function buildTableInListTr(state: EditorState, docNode: ProseMirrorNode): Transaction | null {
  const table = onlyChildOf(docNode);
  const { empty, $from } = state.selection;
  if (!empty || table?.type.name !== 'table' || !$from.parent.isTextblock) return null;
  const itemDepth = $from.depth - 1;
  const listDepth = itemDepth - 1;
  if (listDepth < 1 || $from.node(itemDepth).type.name !== 'listItem') return null;

  const item = $from.node(itemDepth);
  const list = $from.node(listDepth);
  const blank = isBlankListItem(item);
  const isOnFreeLine = $from.parent.content.size === 0 && $from.index(itemDepth) > 0;
  if (isOnFreeLine && !blank) return replaceSelectionWithBlocks(state, docNode);
  const atStart =
    $from.parentOffset === 0 && ($from.index(itemDepth) === 0 || isHeadingOfItem($from, itemDepth));
  const atEnd = $from.pos === $from.end() && $from.indexAfter(itemDepth) === item.childCount;
  const afterList = $from.indexAfter(listDepth) === list.childCount && (blank || atEnd);
  if (!blank && !atStart && !afterList) return replaceSelectionWithBlocks(state, docNode);

  const tr = state.tr;
  let from: number;
  if (blank && list.childCount === 1) {
    from = $from.before(listDepth);
    tr.replaceWith(from, $from.after(listDepth), table);
  } else {
    if (blank) tr.delete($from.before(itemDepth), $from.after(itemDepth));
    if (afterList) from = tr.mapping.map($from.after(listDepth));
    else if ($from.index(listDepth) === 0) from = $from.before(listDepth);
    else from = $from.before(itemDepth) - 1;
    tr.insert(from, table);
  }
  return placeCaretBehindPastedBlocks(tr, state.selection, { from, to: from + table.nodeSize });
}

function buildMixedSiblingSpliceTr(
  state: EditorState,
  docNode: ProseMirrorNode,
): Transaction | null {
  const { selection } = state;
  if (!selection.empty) return null;
  if (docNode.children.every(isPicture)) return null;

  let hasNonList = false;
  docNode.content.forEach((child) => {
    if (child.type.name !== 'list') hasNonList = true;
  });
  if (!hasNonList) return null;

  const { $from } = selection;
  if (!$from.parent.isTextblock) return null;

  let listDepth = -1;
  for (let depth = 1; depth <= $from.depth; depth++) {
    if ($from.node(depth).type.name === 'list') {
      listDepth = depth;
      break;
    }
  }
  if (listDepth < 0) return null;
  for (let depth = listDepth; depth < $from.depth; depth++) {
    const name = $from.node(depth).type.name;
    if (name !== 'list' && name !== 'listItem') return null;
  }
  if ($from.node($from.depth - 1)?.type.name !== 'listItem') return null;

  const listNode = $from.node(listDepth);
  const listStart = $from.before(listDepth);
  const listEnd = $from.after(listDepth);
  const offset = $from.pos - $from.start(listDepth);
  const beforeHalf = pruneTrailingCutBlanks(listNode.cut(0, offset));
  const beforeItems = beforeHalf ? listItemsOf(beforeHalf) : [];
  const cutItems = normalizeLeadingCutItems(listItemsOf(listNode.cut(offset)));
  const afterItems = cutItems.map(withItemStartRestored);

  const children: ProseMirrorNode[] = [];
  docNode.content.forEach((child) => {
    children.push(child);
  });
  let lead = 0;
  while (lead < children.length && children[lead].type.name === 'list') lead++;
  let trail = children.length;
  while (trail > lead && children[trail - 1].type.name === 'list') trail--;
  const leadingLists = children.slice(0, lead);
  const middle = children.slice(lead, trail);
  const trailingLists = children.slice(trail);

  const out: ProseMirrorNode[] = [];
  if (beforeItems.length > 0) {
    out.push(
      listNode.copy(Fragment.fromArray([...beforeItems, ...leadingLists.flatMap(listItemsOf)])),
    );
  } else {
    out.push(...leadingLists);
  }
  out.push(...middle);
  if (afterItems.length > 0) {
    out.push(
      listNode.copy(Fragment.fromArray([...trailingLists.flatMap(listItemsOf), ...afterItems])),
    );
  } else {
    out.push(...trailingLists);
  }

  for (const block of out) block.check();
  const tr = state.tr.replaceWith(listStart, listEnd, Fragment.fromArray(out));

  let caretPos = listStart;
  if (trailingLists.length > 0 && afterItems.length > 0) {
    for (let i = 0; i < out.length - 1; i++) caretPos += out[i].nodeSize;
    caretPos += 1;
    for (const list of trailingLists) {
      for (const item of listItemsOf(list)) caretPos += item.nodeSize;
    }
  } else {
    const lastPayloadIndex = out.length - 1 - (afterItems.length > 0 ? 1 : 0);
    for (let i = 0; i <= lastPayloadIndex; i++) caretPos += out[i].nodeSize;
  }
  return placeCaretBehindPastedBlocks(tr, state.selection, { from: listStart, to: caretPos });
}

function isInWrittenTextOutsideLists({ selection }: EditorState): boolean {
  const { $from, $to } = selection;
  if (!$from.sameParent($to) || !isParagraphOrHeading($from.parent)) return false;
  if ($from.parent.content.size === 0) return false;
  for (let depth = $from.depth; depth > 0; depth--) {
    if ($from.node(depth).type.name === 'listItem') return false;
  }
  return true;
}

function goesOnWithASentence({ selection }: EditorState): boolean {
  const { $from, empty } = selection;
  if (!empty || !isParagraphOrHeading($from.parent) || $from.pos !== $from.end()) return false;
  return /\S\s$/.test($from.parent.textBetween(0, $from.parentOffset, '', '\ufffc'));
}

function goesOnWithWords(state: EditorState): boolean {
  return isInWrittenTextOutsideLists(state) || goesOnWithASentence(state);
}

function onlyChildOf(node: ProseMirrorNode): ProseMirrorNode | null {
  return node.childCount === 1 ? node.child(0) : null;
}

function isOneLineOfText(paragraph: ProseMirrorNode): boolean {
  let oneLine = paragraph.content.size > 0;
  paragraph.forEach((child) => {
    if (child.type.name === 'hardBreak' || child.text?.includes('\n')) oneLine = false;
  });
  return oneLine;
}

function wordsOfLoneItem(block: ProseMirrorNode): ProseMirrorNode | null {
  const item = block.type.name === 'list' ? onlyChildOf(block) : null;
  const words = item && onlyChildOf(item);
  return words && isOneLineOfText(words) ? words : null;
}

function inlineParagraphPayload(
  state: EditorState,
  docNode: ProseMirrorNode,
): ProseMirrorNode | null {
  const { $from, $to } = state.selection;
  const block = onlyChildOf(docNode);
  if (!block || !$from.sameParent($to) || !$from.parent.isTextblock) return null;
  if (block.type.name === 'paragraph') return block;
  const words = wordsOfLoneItem(block);
  if (!words) return null;
  const isTask = typeof block.firstChild?.attrs.checked === 'boolean';
  const goesOn = isInWrittenTextOutsideLists(state) || (!isTask && goesOnWithASentence(state));
  return goesOn ? words : null;
}

function buildSiblingSpliceTr(state: EditorState, docNode: ProseMirrorNode): Transaction | null {
  try {
    return buildListSiblingSpliceTr(state, docNode) ?? buildMixedSiblingSpliceTr(state, docNode);
  } catch {
    return null;
  }
}

function withFormatsAtCursor(state: EditorState, words: ProseMirrorNode): ProseMirrorNode {
  const [link, ...others] = words.children;
  if (link?.type.name !== 'wikiLink' || others.length > 0) return words;
  const marks = formatsAtCursor(state)
    .filter(({ type }) => type.name !== 'link')
    .reduce((set, mark) => mark.addToSet(set), link.marks);
  return words.copy(Fragment.from(link.mark(marks)));
}

function withSpacesAround(
  { schema, selection }: EditorState,
  words: ProseMirrorNode,
  copied: string,
): ProseMirrorNode {
  const text = words.textBetween(0, words.content.size, '', '\ufffc');
  if (!text) return words;
  const { sourceLiteral } = schema.marks;
  const startsLine = selection.$from.parentOffset === 0;
  const before = startsLine || /^\s/.test(text) ? undefined : /^[ \t\u00a0]+/.exec(copied)?.[0];
  const after = /\s$/.test(text) ? undefined : /[ \t\u00a0]+$/.exec(copied)?.[0];
  const inPlainText = (spaces?: string) => (spaces ? [schema.text(spaces)] : []);
  const spelledPlainly = words.children.map((child, at) => {
    const isAtEdge = at === words.childCount - 1 || (at === 0 && !startsLine);
    return isAtEdge && /^[ \t]+$/.test(child.text ?? '')
      ? child.mark(sourceLiteral.removeFromSet(child.marks))
      : child;
  });
  return words.copy(
    Fragment.from([...inPlainText(before), ...spelledPlainly, ...inPlainText(after)]),
  );
}

function withLineEndsAround(words: ProseMirrorNode, copied: string): ProseMirrorNode {
  const before = copied.startsWith('\n') ? '\n' : '';
  const behind = copied.endsWith('\n') ? '\n' : '';
  return words.copy(withLineEnds(new Slice(words.content, 0, 0), { before, behind }).content);
}

function replaceSelectionWithContent(state: EditorState, node: ProseMirrorNode): Transaction {
  return state.tr.replaceSelection(node.slice(0, node.content.size));
}

function replaceFromHeadingStart(
  { selection, tr }: EditorState,
  blocks: Slice,
): Transaction | null {
  const { $from } = selection;
  const isAtHeadingStart = $from.parent.type.name === 'heading' && $from.parentOffset === 0;
  if (!isAtHeadingStart || blocks.openStart > 0) return null;
  const start = isHeadingOfItem($from, $from.depth - 1) ? $from.start(-1) : $from.before();
  const [first, ...rest] = selection.ranges;
  tr.replace(start, rest.length ? $from.after() : first.$to.pos, blocks);
  for (const range of rest) {
    tr.deleteRange(tr.mapping.map(range.$from.pos), tr.mapping.map(range.$to.pos));
  }
  if (selection instanceof TabSelection) selection.giveEmptiedTabsALine(tr);
  return tr;
}

function replaceSelectionWithBlocks(state: EditorState, docNode: ProseMirrorNode): Transaction {
  const tr =
    replaceFromHeadingStart(state, new Slice(docNode.content, 0, 0)) ??
    replaceSelectionWithContent(state, docNode);
  placeCaretBehindPastedBlocks(tr, state.selection);
  return tr;
}

function pasteWholeBlocks(view: EditorView, event: ClipboardEvent, slice: Slice): boolean {
  if (slice.openEnd > 0 || !slice.content.lastChild?.isBlock) return false;
  pasteSlice(view, event, slice);
  return true;
}

function pasteSlice(view: EditorView, event: ClipboardEvent, copied: Slice): boolean {
  const { doc } = view.state;
  const state = withoutNextBlock(view.state);
  const slice = state.selection.empty ? pieceFor(state.selection.$from, copied) : copied;
  const { content, openStart, openEnd } = slice;
  if (!pasteIntoTableCells(view, event, slice)) {
    const isWholeBlocks = openEnd === 0 && content.lastChild?.isBlock === true;
    const only =
      openStart === 0 && openEnd === 0 && content.childCount === 1 ? content.firstChild : null;
    const tr =
      (isWholeBlocks ? replaceFromHeadingStart(state, slice) : null) ??
      (only ? state.tr.replaceSelectionWith(only, false) : state.tr.replaceSelection(slice));
    if (isWholeBlocks) placeCaretBehindPastedBlocks(tr, state.selection);
    const paste = inOneStep(view.state, state, tr).scrollIntoView();
    paste.setMeta('paste', true).setMeta('uiEvent', 'paste');
    if (isWholeBlocks) dispatchAsOwnUndoStep(view, paste);
    else view.dispatch(paste);
  }
  return view.state.doc !== doc;
}

function isInOneTable({ selection: { $from, $to } }: EditorState): boolean {
  return hasTableAround($from, $from.sharedDepth($to.pos));
}

function startsInTable({ selection: { $from } }: EditorState): boolean {
  return hasTableAround($from, $from.depth);
}

function isPutApart({ selection: { empty, $from } }: EditorState, copied?: Slice): boolean {
  return copied !== undefined && empty && standsAlone(copied, $from);
}

const LIST_MARKER_RE = /^\s*(?:[-*+]|\d+[.)]) /;

function isLineEndSelected({ doc, selection: { from, to } }: EditorState): boolean {
  return doc.textBetween(from, to, '\n').endsWith('\n');
}

function hasTableAround(position: ResolvedPos, innermost: number): boolean {
  for (let depth = innermost; depth > 0; depth--) {
    if (position.node(depth).type.spec.tableRole === 'table') return true;
  }
  return false;
}

const BLOCK_TYPES: ReadonlySet<string> = new Set([
  'blockquote',
  'code',
  'heading',
  'list',
  'paragraph',
  'thematicBreak',
]);

function laysOutBlocks({ children }: { children: readonly ClipboardNode[] }): boolean {
  if (children.length === 1 && children[0].type === 'paragraph') return false;
  return children.some(
    (child) => BLOCK_TYPES.has(child.type) || ('children' in child && laysOutBlocks(child)),
  );
}

function isBlank(node: ClipboardNode): boolean {
  if (node.type === 'text') return node.value.trim() === '';
  return node.type === 'break' || (node.type === 'paragraph' && node.children.every(isBlank));
}

interface CopiedCells {
  readonly page: ClipboardMdast;
  readonly rows: number;
}

function isWholeCells(slice: Slice): boolean {
  return slice.openStart === 1 && slice.openEnd === 1 && pastedCells(slice) !== null;
}

function copiedCells(page: ClipboardMdast, html: string): CopiedCells | null {
  const [table, ...others] = page.children.filter((child) => !isBlank(child));
  if (table?.type !== 'table' || others.length > 0) return null;
  const holdsTables = (html.match(/<table[\s>]/gi)?.length ?? 0) > 1;
  if (holdsTables || table.children.some((row) => row.children.some(laysOutBlocks))) return null;
  const isInTheHtml = (node: ClipboardNode) => node.position !== undefined;
  const width = Math.max(
    ...table.children.map((row) => row.children.findLastIndex(isInTheHtml) + 1),
  );
  const rows = table.children.map((row) => ({ ...row, children: row.children.slice(0, width) }));
  return {
    page: {
      ...page,
      children: [{ ...table, align: table.align?.slice(0, width), children: rows }],
    },
    rows: rows.filter(isInTheHtml).length,
  };
}

function isBlankRow(row: ProseMirrorNode): boolean {
  return row.children.every((cell) => onlyChildOf(cell)?.content.size === 0);
}

function copiedRowsOf(docNode: ProseMirrorNode, count?: number): readonly ProseMirrorNode[] {
  const table = onlyChildOf(docNode);
  if (table?.type.name !== 'table') return [];
  const { children: rows } = table;
  if (count !== undefined) return rows.slice(rows.length - count);
  const [heading, row] = rows;
  return row && rows.length === 2 && isBlankRow(heading) ? [row] : rows;
}

function pasteTableValues(
  state: EditorState,
  docNode: ProseMirrorNode,
  copiedRows: number | undefined,
  isOwnCopy: boolean,
): Transaction | null {
  const line = onlyChildOf(docNode);
  if (
    state.selection instanceof CellSelection &&
    line &&
    isParagraphOrHeading(line) &&
    isOneLineOfText(line)
  ) {
    const { tableCell, paragraph } = state.schema.nodes;
    const cell = tableCell.create(null, paragraph.create(null, line.content));
    return buildCellsTr(state, [Fragment.from(cell)]);
  }
  const rows = copiedRowsOf(docNode, copiedRows);
  if (rows.length === 0) return null;
  if (!isInOneTable(state)) return pastedCellsKey.getState(state) ? state.tr : null;
  const takesPlaceOfCells =
    isOwnCopy || state.selection instanceof CellSelection || pastedCellsKey.getState(state);
  const loneCell = rows.length === 1 && !takesPlaceOfCells ? onlyChildOf(rows[0]) : null;
  const loneValue = loneCell && onlyChildOf(loneCell);
  if (loneValue) {
    const lines = withoutNextBlock(state);
    return inOneStep(state, lines, replaceSelectionWithContent(lines, loneValue));
  }
  return buildCellsTr(
    state,
    rows.map((row) => row.content),
  );
}

function valuesByColumn(rows: readonly Fragment[], { table, tableRow }: Schema['nodes']) {
  const { map, width } = TableMap.get(
    table.create(
      null,
      rows.map((cells) => tableRow.create(null, cells)),
    ),
  );
  return rows.map((cells, y) => {
    let next = 0;
    return Array.from({ length: width }, (_column, x) => {
      const at = y * width + x;
      const beginsHere = map[at] > 0 && map[at] !== map[at - 1] && map[at] !== map[at - width];
      return beginsHere ? cells.child(next++).content : undefined;
    });
  });
}

function lookOfCell(
  { table, map }: TableRect,
  x: number,
  y: number,
  { tableCell }: Schema['nodes'],
) {
  const row = Math.min(y, map.height - 1);
  const pos = map.map[row * map.width + Math.min(x, map.width - 1)];
  const cell = pos > 0 ? table.nodeAt(pos) : null;
  if (!cell) return { type: tableCell, attrs: null };
  const { align, colspan, colwidth } = cell.attrs;
  const isFirstBelowHeading = row === 0 && y > row;
  return {
    type: isFirstBelowHeading ? tableCell : cell.type,
    attrs: x < map.width ? { align, colwidth: colspan === 1 ? colwidth : null } : null,
  };
}

function buildCellsTr(state: EditorState, rows: readonly Fragment[]): Transaction {
  const pastedBefore = pastedCellsKey.getState(state);
  const again = pastedBefore && rectOfPastedCells(state, pastedBefore);
  if (pastedBefore && !again) return state.tr;
  const { nodes } = state.schema;
  const rect = again ?? selectedRect(state);
  const values = valuesByColumn(rows, nodes);
  const columns = values[0].length;
  const [selectedWidth, selectedHeight] = [rect.right - rect.left, rect.bottom - rect.top];
  const isRange = again || state.selection instanceof CellSelection;
  const fills = isRange && columns <= selectedWidth && rows.length <= selectedHeight;
  const width = fills ? selectedWidth : columns;
  const height = fills ? selectedHeight : rows.length;
  const filled = Array.from({ length: height }, (_row, y) =>
    Fragment.from(
      Array.from({ length: width }, (_cell, x) => {
        const { type, attrs } = lookOfCell(rect, rect.left + x, rect.top + y, nodes);
        return type.create(attrs, values[y % rows.length][x % columns] ?? nodes.paragraph.create());
      }),
    ),
  );
  const built: Transaction[] = [];
  const cells = { width, height, rows: filled };
  insertCells(state, (tr) => built.push(tr), rect.tableStart, rect, cells);
  const [tr] = built;
  tr.setMeta(pastedCellsKey, filled);
  const { $from, $to } = tr.selection;
  const lastText = Selection.findFrom($to, -1, true);
  const isInLastCell = lastText !== null && lastText.from > $from.pos;
  return tr.setSelection(isInLastCell ? lastText : Selection.near($to, -1));
}

function pageForSources(state: EditorState): string | null {
  if (startsInTable(state) || isInHiddenNote(state)) return null;
  const { doc } = state.tr.deleteSelection();
  return getEditorContentMarkdownManager().serialize(doc.toJSON());
}

function copyKeepingSources({ state }: EditorView, copied: Fragment): Fragment {
  return withOwnSources(copied, () => pageForSources(state));
}

function blocksKeepingSources({ state }: EditorView, pasted: string): string {
  return markdownWithOwnSources(pasted, () => {
    const page = pageForSources(state);
    return page === null ? null : { page, before: '', after: '' };
  });
}

function wordsKeepingSources({ state }: EditorView, pasted: string): string {
  return markdownWithOwnSources(pasted, () => {
    const page = isInInlineCode(state) ? null : pageForSources(state);
    if (page === null) return null;
    const { $from, $to } = state.selection;
    const start = $from.parent.inlineContent ? $from.start() : $from.pos;
    const end = $to.parent.inlineContent ? $to.end() : $to.pos;
    const before = state.doc.textBetween(start, $from.pos, '\n', '\n');
    const after = state.doc.textBetween($to.pos, end, '\n', '\n');
    return { page, before, after };
  });
}

function applyJsonSlice(
  view: EditorView,
  json: JSONContent,
  source: ClipboardSource,
  branchLabel: ClipboardBranch,
  copied: string,
  size?: { htmlBytes?: number; copiedRows: number },
  rebase?: Rebase,
  copiedSlice?: Slice,
  accepts?: (page: ProseMirrorNode) => boolean,
): boolean {
  try {
    const doc = view.state.schema.nodeFromJSON(json);
    const content = rebase?.(doc.content) ?? doc.content;
    const pasted = content === doc.content ? doc : doc.copy(copyKeepingSources(view, content));
    const node = startsInTable(view.state)
      ? pasted.copy(sliceForCell(new Slice(pasted.content, 0, 0)).content)
      : pasted;
    if (isInHiddenNote(view.state)) {
      const only = onlyChildOf(node);
      const words = only?.type.name === 'paragraph' && withSpacesAround(view.state, only, copied);
      const intoNote = pasteIntoNote(view.state, words ? Fragment.from(words) : node.content);
      if (intoNote) view.dispatch(intoNote);
      return intoNote !== null;
    }
    const state = withoutNextBlock(view.state);
    const isApart = isPutApart(state, copiedSlice);
    const isBlock = isApart || listOfOneItem(copiedSlice) !== null;
    const inlineParagraph = isBlock ? null : inlineParagraphPayload(state, node);
    const piece =
      inlineParagraph &&
      withFormatsAtCursor(state, withSpacesAround(state, inlineParagraph, copied));
    const words =
      piece &&
      replaceSelectionWithContent(state, copiedSlice ? withLineEndsAround(piece, copied) : piece);
    const cells = words
      ? null
      : pasteTableValues(view.state, node, size?.copiedRows, branchLabel === 'internal');
    const onMarkedLines = () =>
      words ??
      buildTableInListTr(state, node) ??
      (isApart ? null : buildSiblingSpliceTr(state, node)) ??
      replaceSelectionWithBlocks(state, node);
    const tr = cells ?? inOneStep(view.state, state, onMarkedLines());
    endHighlight(state, tr);
    tr.setMeta('paste', true).setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView();
    if (accepts && !accepts(tr.doc)) return false;
    const isValue = inlineParagraph ? isOneLineOfText(inlineParagraph) : cells;
    if (isValue && node === pasted && !accepts) view.dispatch(tr);
    else dispatchAsOwnUndoStep(view, tr);
    return true;
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'applyJsonSlice',
      source,
      branch: branchLabel,
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: size?.htmlBytes,
    });
    notifyPasteDegraded('wysiwyg');
    return false;
  }
}
