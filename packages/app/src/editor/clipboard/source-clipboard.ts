/**
 * Source-view clipboard extension — `EditorView.domEventHandlers` for copy, cut, and paste per
 * precedent #mdast-canonical-clipboard(source-dom-event-handlers).
 */

import { isolateHistory } from '@codemirror/commands';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  type SelectionRange,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import {
  asideToCallout,
  type PlaceReading,
  readingsAt,
  wholePassage,
} from '@inkeep/openknowledge-core/markdown';
import {
  formulasInLines,
  htmlToMdast,
  mdastToMarkdown,
} from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { buildAbsoluteMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { frontmatterFenceLines } from '../frontmatter-fence-lines.ts';
import { sourceUploads, type WebPicture } from '../image-upload/source-upload';
import { refuseUntilPageOpens } from '../image-upload/upload-failure.ts';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { LINE_START_RE } from './address-over-words.ts';
import { isSafeWalkerUrl } from './clipboard-sanitize.ts';
import { OK_INTERNAL_CLIPBOARD_MIME, OK_INTERNAL_TEXT_MIME } from './comment-scrub.ts';
import { type ClipboardSource, detectSource } from './detect-source.ts';
import { privateWordsOf } from './hidden-fields.ts';
import {
  copiedPartOfLine,
  copiedWebLine,
  htmlSayingMoreThanPlainText,
  imageCountOfImageOnlyTree,
  isCopyOfMarkdownView,
  onlyCodeIn,
  WHOLE_PAGE_ATTR,
  WHOLE_PASSAGE_ATTR,
  withoutLineEnd,
} from './html-flavor.ts';
import {
  classifyError,
  logConversionFail,
  logIfSlow,
  logSerializeFail,
  logSourceDetected,
} from './instrument.ts';
import { isMarkdown } from './is-markdown.ts';
import { isPageText } from './is-page-text.ts';
import { refuseLocalRenderUrls, transferCarriesLocalRenderUrl } from './local-render-transfer.ts';
import {
  copiedCommand,
  isLastCopiedMarkdown,
  lineEndsOfCopy,
  watchClipboardCopies,
} from './own-clipboard-text.ts';
import { markdownWithOwnSources } from './own-sources.ts';
import { isPlainPaste } from './plain-paste-request';
import { installShiftTracker } from './shift-tracker.ts';

export function createSourceClipboardExtension(): Extension {
  installShiftTracker();
  watchClipboardCopies();
  return [
    behindPastedLine,
    Prec.high(
      EditorView.domEventHandlers({
        paste: (event: ClipboardEvent, view: EditorView) => pasteIntoCodeBlock(event, view),
      }),
    ),
    EditorView.domEventHandlers({
      copy: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'copy'),
      cut: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'cut'),
      paste: (event: ClipboardEvent, view: EditorView) =>
        handlePaste(event, view) || pasteOverLineEnd(event, view),
      drop: handleDrop,
    }),
  ];
}

const setBehindPastedLine = StateEffect.define<null>();

const behindPastedLine = StateField.define<boolean>({
  create: () => false,
  update(isBehind, transaction) {
    if (transaction.effects.some((effect) => effect.is(setBehindPastedLine))) return true;
    const isOwn = transaction.selection || transaction.annotation(Transaction.userEvent);
    return isBehind && !isOwn;
  },
});

const CODE_NODES: ReadonlySet<string> = new Set(['FencedCode', 'CodeBlock', 'InlineCode']);

function isInsideCode(state: EditorState, { from, to }: SelectionRange): boolean {
  const selected = state.sliceDoc(from, to);
  const words = selected.trim() || selected;
  const start = from + selected.indexOf(words);
  const end = start + words.length;
  const tree = ensureSyntaxTree(state, to, 50) ?? syntaxTree(state);
  const innermost = tree.resolveInner(start, 1);
  for (let node: typeof innermost | null = innermost; node; node = node.parent) {
    if (!CODE_NODES.has(node.name)) continue;
    const [opening = { to: node.from }, closing = { from: node.to }] = node.getChildren('CodeMark');
    const code = node.name === 'FencedCode' ? state.doc.lineAt(node.from).to + 1 : opening.to;
    if (start >= code && end <= closing.from) return true;
  }
  return false;
}

function buildSourceModeHtml(
  markdown: string,
  isCode: boolean,
  wholePage: boolean,
  passage: string | undefined,
): string {
  const pre = document.createElement('pre');
  if (isCode) pre.setAttribute('data-pm-slice', '1 1 []');
  if (wholePage) pre.setAttribute(WHOLE_PAGE_ATTR, '');
  if (passage !== undefined)
    pre.setAttribute(WHOLE_PASSAGE_ATTR, `${fnv1aDigest(markdown)} ${encodeURIComponent(passage)}`);
  pre.className = 'mdx-component';
  const code = document.createElement('code');
  code.textContent = isCode ? markdown.replace(/\n$/, '') : markdown;
  pre.appendChild(code);
  return pre.outerHTML;
}

function handleCopyOrCut(event: ClipboardEvent, view: EditorView, kind: 'copy' | 'cut'): boolean {
  const { state } = view;
  const ranges = state.selection.ranges.filter((range) => !range.empty);
  if (!ranges.length) {
    event.preventDefault();
    return true;
  }

  const dt = event.clipboardData;
  if (!dt) return false;

  const start = performance.now();
  try {
    const markdown = ranges
      .map(({ from, to }) => state.sliceDoc(from, to))
      .reduce((text, piece) => text + (text.endsWith('\n') ? '' : state.lineBreak) + piece);
    dt.setData('text/plain', markdown);
    try {
      const isCode = ranges.every((range) => isInsideCode(state, range));
      const wholePage =
        kind === 'copy' &&
        ranges.length === 1 &&
        ranges[0].from === 0 &&
        ranges[0].to === state.doc.length;
      const [{ from, to }] = ranges;
      const readPage = (text: string) => getSharedMarkdownManager().parseToMdast(text);
      const passage =
        ranges.length > 1 || isCode
          ? undefined
          : wholePassage(state.doc.toString(), from, to, readPage);
      dt.setData('text/html', buildSourceModeHtml(markdown, isCode, wholePage, passage));
    } catch (err) {
      logSerializeFail({
        view: 'source',
        kind: 'html',
        reason: (err as Error)?.message ?? 'unknown',
      });
    }
    event.preventDefault();
    if (kind === 'cut') {
      view.dispatch({
        changes: ranges,
        userEvent: 'delete.cut',
        annotations: isolateHistory.of('full'),
      });
    }
    logIfSlow(start, { op: kind, view: 'source', branch: 'serialize', source: 'local' });
    return true;
  } catch (err) {
    logSerializeFail({
      view: 'source',
      kind: 'text',
      reason: (err as Error)?.message ?? 'unknown',
    });
    return false;
  }
}

type PasteTarget = EditorView | { state: EditorState; field: HTMLTextAreaElement };

export function pasteIntoMarkdownDraft(event: ClipboardEvent, field: HTMLTextAreaElement): void {
  const state = EditorState.create({
    doc: field.value,
    selection: { anchor: field.selectionStart, head: field.selectionEnd },
    extensions: markdownLanguage,
  });
  const target = { state, field };
  if (
    pasteIntoCodeBlock(event, target) ||
    handlePaste(event, target) ||
    pasteOverLineEnd(event, target)
  )
    event.preventDefault();
}

type Block = 'FencedCode' | 'CodeBlock';

function isWithin({ state }: PasteTarget, block: Block, side: -1 | 1): boolean {
  const { from } = state.selection.main;
  const tree = ensureSyntaxTree(state, from, 50) ?? syntaxTree(state);
  let node = tree.resolveInner(from, side);
  while (node.parent && node.name !== block) node = node.parent;
  return node.name === block;
}

function isInCodeBlock(view: PasteTarget): boolean {
  return (
    isWithin(view, 'FencedCode', -1) ||
    isWithin(view, 'CodeBlock', -1) ||
    isWithin(view, 'CodeBlock', 1)
  );
}

function isInCell(
  state: EditorState,
  { from, to }: { from: number; to: number } = state.selection.main,
): boolean {
  const line = state.doc.lineAt(from);
  if (to > line.to) return false;
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state);
  let row = tree.resolveInner(line.to, -1);
  while (row.parent && row.parent.name !== 'Table') row = row.parent;
  const ruler = row.parent?.getChild('TableDelimiter');
  if (!ruler || !/^Table(?:Header|Row)$/.test(row.name)) return false;
  const columns = state.sliceDoc(ruler.from, ruler.to).match(/-+/g) ?? [];
  const barsBefore = row.getChildren('TableDelimiter').filter((bar) => bar.to <= from).length;
  const cell = barsBefore - (row.firstChild?.name === 'TableDelimiter' ? 1 : 0);
  return cell >= 0 && cell < columns.length;
}

function pasteIntoCodeBlock(event: ClipboardEvent, view: PasteTarget): boolean {
  const dt = event.clipboardData;
  const words = dt?.getData('text/plain') || dt?.getData(OK_INTERNAL_TEXT_MIME);
  if (!dt) return false;
  const command = copiedCommand(dt.getData('text/html'), words ?? '');
  const isOwnCopy = dt.types.includes(OK_INTERNAL_CLIPBOARD_MIME) || command !== undefined;
  if (!(words || isOwnCopy)) return false;
  const { state } = view;
  if (!isInCodeBlock(view) && !(isOwnCopy && isInsideCode(state, state.selection.main)))
    return false;
  const isOneForEachCursor = !!words && state.selection.ranges.length > 1 && !words.endsWith('\n');
  if (isOneForEachCursor && isCopyOfMarkdownView(dt.getData('text/html'))) return false;
  if (refusedForLocalRenderUrl(event, dt)) return true;
  event.preventDefault();
  const isAllCode = state.selection.ranges.every((range) => isInsideCode(state, range));
  const code = (isAllCode && command?.words) || words;
  if (code) insertMarkdown(view, spelledForEachPlace(state, code));
  logSourceDetected({ view: 'source', branch: 'codeblock', source: detectSource(dt) });
  return true;
}

function keepingSources(state: EditorState, pasted: string, range: SelectionRange): string {
  return markdownWithOwnSources(pasted, () => {
    const { doc, selection } = state;
    const properties = frontmatterFenceLines(doc)?.close.to;
    const isInProperties = properties !== undefined && range.to <= properties;
    if (selection.ranges.length > 1 || isInProperties || isInsideCode(state, range)) return null;
    const body = properties ?? 0;
    const before = doc.sliceString(body, range.from);
    const after = doc.sliceString(range.to);
    return { page: `${before}\n\n${after}`, before, after };
  });
}

function handlePaste(event: ClipboardEvent, view: PasteTarget): boolean {
  const dt = event.clipboardData;
  if (!dt || dt.types.length === 0) return false;
  if (refusedForLocalRenderUrl(event, dt)) return true;

  const start = performance.now();
  const source = detectSource(dt);
  const plain = dt.getData('text/plain');
  const html = htmlSayingMoreThanPlainText(dt);
  const vscodeData = dt.getData('vscode-editor-data');

  const command = apartFromCode(view, copiedCommand(html, plain)?.markdown);
  const written = command || dt.getData(OK_INTERNAL_CLIPBOARD_MIME);
  const literal = written ? '' : dt.getData(OK_INTERNAL_TEXT_MIME) || markedLine(html, plain);
  const internal =
    written ||
    literal ||
    ('field' in view && /data-pm-slice/i.test(html) && isLastCopiedMarkdown(plain) ? plain : '');
  const isOnlyOurs = internal !== '' && plain === '';
  if (isPlainPaste(event) && !isOnlyOurs) {
    logSourceDetected({ view: 'source', branch: 'shift', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'shift', source });
    return false;
  }
  const insertUnlessAsCopied = (markdown: string) => {
    const { state } = view;
    if (keepingSources(state, markdown, state.selection.main) === plain) return false;
    event.preventDefault();
    insertMarkdown(view, markdown);
    return true;
  };

  if (internal) {
    event.preventDefault();
    const fitted = literal || fittedToLine(view, internal);
    const line = withLineEndsAround(view, fitted, html);
    if (command) insertMarkdown(view, spelledForEachPlace(view.state, fitted));
    else insertMarkdown(view, line, line === fitted ? 'fitted' : undefined);
    logSourceDetected({ view: 'source', branch: 'internal', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'internal', source });
    return true;
  }

  if (vscodeData && plain) {
    logSourceDetected({ view: 'source', branch: 'A', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'A', source });
    return false;
  }

  const markdown = html ? '' : dt.getData('text/markdown');
  if (markdown) {
    event.preventDefault();
    insertMarkdown(view, markdown);
    logSourceDetected({ view: 'source', branch: 'B', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B', source });
    return true;
  }

  const pictures = !plain && !dt.getData('text/uri-list') && dt.files?.length ? dt : null;
  if (pictures && !html && pastePictures(view, pictures)) {
    logSourceDetected({ view: 'source', branch: 'file', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'file', source });
    return true;
  }

  if (plain && html && isCopyOfMarkdownView(html)) {
    logSourceDetected({ view: 'source', branch: 'B-wrapper', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B-wrapper', source });
    return insertUnlessAsCopied(plain);
  }

  const part = copiedPartOfLine(html, plain);
  const line = keepsLineEnd(view.state, part !== null)
    ? null
    : (part ?? copiedWebLine(html, plain));
  if (plain && html && isMarkdown(plain, source) && !isPageText(plain, html, 'source', source)) {
    const words = line ? withoutLineEnd(plain) : plain;
    logSourceDetected({ view: 'source', branch: 'B', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B', source });
    return insertUnlessAsCopied(source === 'notion' ? asideToCallout(words) : words);
  }

  if (html && /data-pm-slice/i.test(html)) {
    logSourceDetected({
      view: 'source',
      branch: 'C',
      source,
    });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'C', source });
    return insertUnlessAsCopied(plain);
  }

  if (html) {
    const placeOfLine = !isBehindWords(view.state)
      ? 'line'
      : view.state.field(behindPastedLine, false)
        ? 'next line'
        : 'words';
    const place = part === null ? placeOfLine : 'words';
    const handled = tryBranchDHtml(view, html, plain, source, line, pictures, place);
    if (handled) {
      event.preventDefault();
      logSourceDetected({
        view: 'source',
        branch: 'D',
        source,
      });
      logIfSlow(start, {
        op: 'paste',
        view: 'source',
        branch: 'D',
        source,
        htmlBytes: html.length,
      });
      return true;
    }
  }

  const address = 'field' in view && !plain ? dt.getData('text/uri-list').trim() : '';
  if (address) insertMarkdown(view, address);
  logSourceDetected({ view: 'source', branch: 'E', source });
  logIfSlow(start, { op: 'paste', view: 'source', branch: 'E', source });
  return address !== '' || insertUnlessAsCopied(plain);
}

type TextAt = (range: SelectionRange) => string;

function readingsWith(state: EditorState, textAt: TextAt): PlaceReading[] {
  const { ranges } = state.selection;
  const pasted = state.changes(
    ranges.map((range) => ({ from: range.from, to: range.to, insert: textAt(range) })),
  );
  const places = ranges.map(({ from, to }) => ({
    start: pasted.mapPos(from, -1),
    end: pasted.mapPos(to, 1),
  }));
  return readingsAt(pasted.apply(state.doc).toString(), places);
}

function needsBackslashes(plain: PlaceReading, escaped: PlaceReading): boolean {
  if (escaped.showsBackslashes) return false;
  if (plain.around !== escaped.around) return plain.around < escaped.around;
  return plain.within !== escaped.within;
}

function withNeededBackslashes(state: EditorState, escaped: string, bare: string): Pasted {
  const { ranges } = state.selection;
  const allEscaped = readingsWith(state, () => escaped);
  const escapedPlaces = new Set<SelectionRange>();
  const textAt: TextAt = (range) => (escapedPlaces.has(range) ? escaped : bare);
  while (escapedPlaces.size < ranges.length) {
    const readings = readingsWith(state, textAt);
    const misread = ranges.filter(
      (range, nth) => !escapedPlaces.has(range) && needsBackslashes(readings[nth], allEscaped[nth]),
    );
    if (misread.length === 0) return textAt;
    for (const range of misread) escapedPlaces.add(range);
  }
  return escaped;
}

const onOneLine = (words: string | null | undefined) => words?.replace(/\s*[\r\n]\s*/g, ' ');

function copiedPicture(tree: Mdast, cell: boolean): WebPicture | undefined {
  for (const node of wordsForCell(tree) ?? []) {
    const image =
      node.type === 'link' ? node.children.find((child) => child.type === 'image') : node;
    if (image?.type !== 'image') continue;
    const href =
      node.type === 'link' && URL.canParse(node.url) && isSafeWalkerUrl(node.url)
        ? new URL(node.url).href
        : undefined;
    const alt = onOneLine(image.alt);
    const title = onOneLine(image.title)?.replaceAll('"', "'");
    if (!alt && !title && !href) return {};
    const details = (path: string) => {
      const picture = {
        type: 'image',
        attrs: { src: buildAbsoluteMarkdownHref(path), alt, title },
        marks: href ? [{ type: 'link', attrs: { href } }] : [],
      };
      const page = { type: 'doc', content: [{ type: 'paragraph', content: [picture] }] };
      const written = getSharedMarkdownManager()
        .serialize(page)
        .trimEnd()
        .replace(/(?:\\?\$){2,}/g, (run) => '\\$'.repeat(run.split('$').length - 1));
      return cell ? withEscapedBars(written) : written;
    };
    return { details };
  }
}

function pastePictures(view: PasteTarget, data: DataTransfer, tree?: Mdast): boolean {
  if ('field' in view) {
    refuseUntilPageOpens(data.files);
    return true;
  }
  const cell = isInCell(view.state);
  const { from } = view.state.selection.main;
  const web = tree && data.files.length === 1 ? copiedPicture(tree, cell) : undefined;
  return view.plugin(sourceUploads)?.take(data, 'paste', from, cell, web) ?? false;
}

function handleDrop(event: DragEvent, view: EditorView): boolean {
  const data = event.dataTransfer;
  if (!data) return false;
  if (refusedForLocalRenderUrl(event, data)) return true;
  const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  const internal =
    event.shiftKey || isInsideCode(view.state, EditorSelection.cursor(pos))
      ? privateWordsOf(event)
      : data.getData(OK_INTERNAL_CLIPBOARD_MIME) || data.getData(OK_INTERNAL_TEXT_MIME);
  if (internal && !data.files.length && !view.state.readOnly) {
    const changes = view.state.changes({ from: pos, insert: internal });
    view.focus();
    view.dispatch({
      changes,
      selection: { anchor: pos, head: changes.mapPos(pos, 1) },
      userEvent: 'input.drop',
    });
    return true;
  }
  if (
    !data.files?.length ||
    data.getData('text/plain') ||
    data.getData('text/html') ||
    data.getData('text/uri-list')
  )
    return false;
  const isTaken = view
    .plugin(sourceUploads)
    ?.take(data, 'drop', pos, isInCell(view.state, { from: pos, to: pos }));
  if (isTaken) view.focus();
  return isTaken ?? false;
}

function refusedForLocalRenderUrl(event: Event, transfer: DataTransfer): boolean {
  if (!transferCarriesLocalRenderUrl(transfer)) return false;
  event.preventDefault();
  refuseLocalRenderUrls();
  return true;
}

function tryBranchDHtml(
  view: PasteTarget,
  html: string,
  plain: string,
  source: ClipboardSource,
  line: string | null,
  pictures: DataTransfer | null,
  place: 'line' | 'next line' | 'words',
): boolean {
  let mdast: Mdast;
  try {
    mdast = htmlToMdast(line ?? html, { dropComments: true });
  } catch (err) {
    logConversionFail({
      view: 'source',
      stage: 'htmlToMdast',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    return false;
  }
  if (pictures) {
    const images = imageCountOfImageOnlyTree(mdast);
    if (images !== null && images <= pictures.files.length && pastePictures(view, pictures, mdast))
      return true;
  }
  const inCell = isInCell(view.state);
  const code = onlyCodeIn(mdast);
  if (code && (inCell || (place !== 'next line' && isBehindWords(view.state)))) {
    insertMarkdown(view, inCell ? withEscapedBars(code) : code);
    return true;
  }
  const cell = inCell ? wordsForCell(mdast) : null;
  const write = (signs: 'escaped' | 'bare') => {
    let markdown = cell ? cellMarkdown(cell, signs) : mdastToMarkdown(mdast, undefined, signs);
    if (line) markdown = markdown.trim();
    else if ('field' in view) markdown = withRoomForNextWords(view.state, markdown, mdast);
    const pasted = cell ? markdown : fittedToLine(view, markdown, place === 'next line');
    if (!pasted.trim()) return '';
    const spaced = withOuterSpacesOf(view.state, plain, pasted);
    return apartFromFormulas(view, spaced, startsWithFormula(mdast));
  };
  let pasted: Pasted;
  try {
    const escaped = write('escaped');
    const bare = write('bare');
    pasted = bare === escaped ? escaped : withNeededBackslashes(view.state, escaped, bare);
  } catch (err) {
    logConversionFail({
      view: 'source',
      stage: 'mdastToMarkdown',
      source,
      branch: 'D',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    return false;
  }
  if (!pasted) return false;
  insertMarkdown(view, pasted, cell || place === 'words' ? 'fitted' : 'line');
  return true;
}

type Mdast = ReturnType<typeof htmlToMdast>;

function withOuterSpacesOf({ doc, selection }: EditorState, copied: string, pasted: string) {
  const { from } = selection.main;
  const onLine = doc.sliceString(doc.lineAt(from).from, from).replace(LINE_START_RE, '');
  const before = /\S/.test(onLine) && !/^\s/.test(pasted) ? /^[ \t\u00a0]/.exec(copied)?.[0] : '';
  const after = /\s$/.test(pasted) ? '' : /[ \t\u00a0]$/.exec(copied)?.[0];
  return `${before ?? ''}${pasted}${after ?? ''}`;
}

function withRoomForNextWords(state: EditorState, markdown: string, { children }: Mdast): string {
  const last = children.at(-1)?.type;
  if (last === 'code') return `${markdown}\n`;
  return keepsLineEnd(state) ? markdown : markdown.replace(/\n$/, '');
}

type Paragraph = Extract<Mdast['children'][number], { type: 'paragraph' }>;

function isEmptyLine(block: Mdast['children'][number]): boolean {
  return (
    block.type === 'paragraph' &&
    block.children.every((child) => child.type === 'text' && !child.value.trim())
  );
}

function wordsForCell(mdast: Mdast): Paragraph['children'] | null {
  const [first, ...others] = mdast.children;
  const loneFormula = first?.type === 'math' && others.every(isEmptyLine);
  if (!loneFormula && !mdast.children.every((block) => block.type === 'paragraph')) return null;
  formulasInLines(mdast);
  const words: Paragraph['children'] = [];
  for (const block of mdast.children) {
    if (block.type !== 'paragraph' || isEmptyLine(block)) continue;
    if (words.length) words.push({ type: 'break' }, { type: 'break' });
    for (const child of block.children) words.push(child);
  }
  return words;
}

function cellMarkdown(children: Paragraph['children'], signs: 'escaped' | 'bare'): string {
  const page: Mdast = {
    type: 'root',
    children: [
      {
        type: 'table',
        children: [{ type: 'tableRow', children: [{ type: 'tableCell', children }] }],
      },
    ],
  };
  const table = mdastToMarkdown(page, undefined, signs);
  const [row = ''] = table.split('\n');
  return row.slice(1, -1).trim();
}

function startsWithFormula({ children: [block] }: Mdast): boolean {
  return (
    block?.type === 'math' ||
    (block?.type === 'paragraph' && block.children[0]?.type === 'inlineMath')
  );
}

function apartFromFormulas({ state }: PasteTarget, words: string, isFormula: boolean): string {
  const { from, to } = state.selection.main;
  const before = state.sliceDoc(state.doc.lineAt(from).from, from);
  const isBehindFormula = words.startsWith('$') && (isFormula ? /[$\\]$/ : /\$$/).test(before);
  const isBeforeFormula = words.endsWith('$') && /[\d$]/.test(state.sliceDoc(to, to + 1));
  return `${isBehindFormula ? ' ' : ''}${words}${isBeforeFormula ? ' ' : ''}`;
}

const CONTAINER_RE = /^\s*(?:(?:[-*+>]|\d{1,9}[.)])\s+)+/;
const LINE_ROOM_RE = /^\s*(?:>\s*|(?:[-*+]|\d{1,9}[.)])\s+)*/;
const ITEM_OR_HEADING_RE = /^(?:(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)*(?:#{1,6}\s+)?/;
const FENCE_RE = /^\s*(?:`{3}|~{3}|\${2,}$)/m;
const BLOCK_LINE_RE =
  /^ {0,3}(?:(?:[-*+>]|#{1,6}|\d{1,9}[.)])\s|[|<]|`{3}|~{3}|\${2,}(?:\n|$)|%%[ \t]*(?:\n|$))/;
const DIVIDER_OR_QUOTE_RE = /^(?:([-*_])(?:[ \t]*\1){2,}[ \t]*$|>)/;

function apartFromCode({ state }: PasteTarget, command = ''): string {
  const { from, to } = state.selection.main;
  const before = from > 0 && state.sliceDoc(from - 1, from) === '`' ? ' ' : '';
  const after = state.sliceDoc(to, to + 1) === '`' ? ' ' : '';
  return command && before + command + after;
}

function withEscapedBars(code: string): string {
  return code.replace(/(\\*)\|/g, (bar, slashes) => (slashes.length % 2 === 0 ? `\\${bar}` : bar));
}

type Pasted = string | TextAt;

function spelledForEachPlace(state: EditorState, code: string): Pasted {
  return (range) => (isInCell(state, range) ? withEscapedBars(code) : code);
}

function pasteOverLineEnd({ clipboardData }: ClipboardEvent, view: PasteTarget): boolean {
  const { state } = view;
  const { ranges } = state.selection;
  const plain = clipboardData?.getData('text/plain');
  if (!plain || /[\r\n]$/.test(plain)) return false;
  if (!ranges.some((range) => isOverLineEnd(state, range))) return false;
  const lines = plain.split(/\r\n?|\n/);
  const isOneForEach = ranges.length > 1 && lines.length === ranges.length;
  insertMarkdown(view, isOneForEach ? (range) => lines[ranges.indexOf(range)] : plain);
  return true;
}

function startsBlock(line: string): boolean {
  return BLOCK_LINE_RE.test(line) || DIVIDER_OR_QUOTE_RE.test(line);
}

function keepsItsLine(state: EditorState, range: SelectionRange, below: string): boolean {
  if (isInsideCode(state, range)) return FENCE_RE.test(below);
  return (
    isInCell(state, { from: range.from, to: range.from }) ||
    startsBlock(below) ||
    BLOCK_LINE_RE.test(`${below}\n`) ||
    below.startsWith('%%')
  );
}

function isOverLineEnd(state: EditorState, range: SelectionRange): boolean {
  const { doc, selection } = state;
  const { from, to } = range;
  const next = doc.lineAt(to);
  if (from === to || next.from !== to) return false;
  const isLineEndAlone = to - from === 1 && doc.lineAt(from).from < from;
  const before = doc.sliceString(doc.lineAt(from).from, from).replace(LINE_START_RE, '');
  const isWholeLine = selection.ranges.length > 1 || !/\S/.test(before);
  return (isWholeLine && !isLineEndAlone) || keepsItsLine(state, range, next.text.trim());
}

function hasWordsInFront({ doc }: EditorState, { from }: SelectionRange): boolean {
  const before = doc.sliceString(doc.lineAt(from).from, from);
  return /[^\s|]\s*$/.test(before.replace(LINE_START_RE, ''));
}

function isBehindWords(state: EditorState): boolean {
  const { main, ranges } = state.selection;
  return ranges.length === 1 && hasWordsInFront(state, main);
}

function keepsLineEnd(state: EditorState, isPartOfLine = false): boolean {
  const { doc, selection } = state;
  return selection.ranges.some((range) => {
    const { to } = range;
    const line = doc.lineAt(to);
    const before = line.text.slice(0, to - line.from);
    if (/\S/.test(before.replace(LINE_START_RE, ''))) return false;
    const behind = line.text.slice(before.length).trimStart();
    if (behind) {
      return !isPartOfLine || isOverLineEnd(state, range) || startsBlock(behind);
    }
    const next = line.number < doc.lines ? doc.line(line.number + 1).text : '';
    const nextWords = next.replace(/^(?:\s*>)*\s*/, '');
    return nextWords !== '' && !(before.trim() && BLOCK_LINE_RE.test(nextWords));
  });
}

function fittedToLine({ state }: PasteTarget, markdown: string, isNextLine = false): string {
  const { from, to } = state.selection.main;
  const before = state.sliceDoc(state.doc.lineAt(from).from, from);
  const [container = ''] = (isNextLine ? LINE_ROOM_RE : CONTAINER_RE).exec(before) ?? [];
  const isBehindWords = /\S/.test(before.slice(container.length));
  const isBeforeWords = /\S/.test(state.sliceDoc(to, state.doc.lineAt(to).to));
  const words = markdown.trimEnd();
  if (isBehindWords && !isNextLine && !/\n|^>/.test(words))
    return markdown.replace(ITEM_OR_HEADING_RE, '');
  const isFenceInContainer = !isBehindWords && FENCE_RE.test(words);
  const indent = isFenceInContainer || isNextLine ? container.replace(/[^>\s]/g, ' ') : '';
  const piece = words.replaceAll('\n', `\n${indent}`);
  const [lastBlock = ''] = piece.split(/\n[ \t]*\n/).slice(-1);
  const isTagInLine = /^<.*$/.test(piece);
  const isBlockAtEnd =
    !isTagInLine && lastBlock.split('\n').some((line) => BLOCK_LINE_RE.test(line));
  const blankLine = `\n${indent.trimEnd()}\n${indent}`;
  const gapAbove = isNextLine || (isBehindWords && BLOCK_LINE_RE.test(piece)) ? blankLine : '';
  const isTableAtEnd = /^[ \t>]*\|[^\n]*$/.test(lastBlock.slice(lastBlock.lastIndexOf('\n') + 1));
  const needsGap = isTableAtEnd || (isBeforeWords && isBlockAtEnd);
  const gapBelow = needsGap ? '\n\n' : markdown.slice(words.length);
  return gapAbove + piece + gapBelow;
}

function markedLine(html: string, plain: string): string {
  const { before, behind } = lineEndsOfCopy(html);
  if (!before && !behind) return '';
  const words = before ? plain.replace(/^[\r\n]+/, '') : plain;
  return behind ? words.replace(/[\r\n]+$/, '') : words;
}

function withLineEndsAround({ state }: PasteTarget, piece: string, html: string): Pasted {
  const { before, behind } = lineEndsOfCopy(html);
  if (!before && !behind) return piece;
  return (range) => {
    const isInRow = isInCell(state, range);
    const rest = state.sliceDoc(range.to, state.doc.lineAt(range.to).to);
    const isLastInCell = isInRow && /^\s*(?:\||$)/.test(rest);
    const lineEnd = isInRow ? '<br />' : '\n';
    const startsLine = before !== '' && hasWordsInFront(state, range);
    const endsLine = behind !== '' && !isLastInCell && !piece.endsWith('\n');
    return (startsLine ? lineEnd : '') + piece + (endsLine ? lineEnd : '');
  };
}

function separateUndoStep(field: HTMLTextAreaElement): void {
  const { selectionStart, selectionEnd, selectionDirection } = field;
  const away = selectionStart === 0 ? field.value.length : 0;
  field.setSelectionRange(away, away);
  field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
}

function placeOf(state: EditorState, range: SelectionRange, text: string, isFitted: boolean) {
  const words = text.replace(/\n+$/, '');
  const lastLine = words.slice(words.lastIndexOf('\n') + 1).trimStart();
  const endsInBlock = startsBlock(lastLine);
  const isBlockInGap = isFitted && endsInBlock && text.endsWith('\n\n');
  const isOverEnd = isOverLineEnd(state, range);
  const to = isOverEnd && (words === text || isBlockInGap) ? range.to - 1 : range.to;
  const isBeforeWords = /\S/.test(state.sliceDoc(to, state.doc.lineAt(to).to));
  const goesOn = isFitted && !endsInBlock && (isBeforeWords || isOverEnd);
  const caret = range.from + (goesOn ? words : text).length;
  return { from: range.from, to, caret, endsLine: words !== text || !isBeforeWords };
}

function insertMarkdown(view: PasteTarget, pasted: Pasted, kind?: 'fitted' | 'line'): void {
  const { state } = view;
  const edit = (range: SelectionRange) => {
    const written = typeof pasted === 'string' ? pasted : pasted(range);
    const words = written.replace(/\r\n?/g, '\n');
    const place = placeOf(state, range, words, kind !== undefined);
    const text = keepingSources(state, words, EditorSelection.range(place.from, place.to));
    return { ...place, text, caret: place.caret + text.length - words.length };
  };
  if ('field' in view) {
    const { field } = view;
    const { text, from, to, caret } = edit(state.selection.main);
    field.setSelectionRange(from, to);
    separateUndoStep(field);
    // oxlint-disable-next-line typescript/no-deprecated -- insertText preserves the text field's native undo history
    field.ownerDocument.execCommand('insertText', false, text);
    separateUndoStep(field);
    field.setSelectionRange(caret, caret);
    return;
  }
  const changes = state.changeByRange((range) => {
    const { text, from, to, caret, endsLine } = edit(range);
    const isBehindLine = kind === 'line' && endsLine && /\S$/.test(text.slice(0, caret - from));
    return {
      changes: { from, to, insert: text },
      range: EditorSelection.cursor(caret, -1),
      effects: isBehindLine ? setBehindPastedLine.of(null) : [],
    };
  });
  view.dispatch(changes, { userEvent: 'input.paste', scrollIntoView: true });
}
