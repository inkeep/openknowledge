import { HTML_MAX_BYTES, mdastToMarkdown } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { type Fragment, type Schema, Slice } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { documentLineageId } from '../extensions/doc-context';
import { getPageListCache } from '../page-list-cache';
import { ySyncPositions } from '../ysync-positions';
import { OK_COPY_NAME_MIME, OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub.ts';
import { headingNamesKept } from './copied-headings.ts';
import { withoutLineEnd } from './html-flavor.ts';
import { classifyError, logConversionFail } from './instrument.ts';
import type { LineEnds } from './line-ends.ts';
import { contentHtmlWouldChange } from './page-independent-content.ts';

export interface CopyPage {
  scope: string;
  id: string;
  path: string;
  headings?: readonly string[];
}

export function copyPage(
  state: EditorState,
  copied: Fragment = state.selection.content().content,
): CopyPage | undefined {
  const cache = getPageListCache();
  const sync = ySyncPositions(state);
  const id = sync && documentLineageId(sync.doc);
  const path = id && cache?.pagesByDocId?.get(id);
  if (cache?.confirmed && cache.scope && id && path)
    return { scope: cache.scope, id, path, headings: headingNamesKept(copied, state.doc) };
}

interface LastCopy {
  markdown: string | null;
  name?: string;
  text?: string;
  command?: string;
  slice?: unknown;
  page?: CopyPage;
  copiedAt: number;
}

interface OfferedCopy extends Pick<LastCopy, 'markdown' | 'page' | 'command'> {
  readonly slice: Slice | undefined;
  readonly lineEnds?: LineEnds;
}

interface OfferedWords {
  readonly plain: string;
  readonly internal: string;
  readonly lineEnds: LineEnds;
}

type CopyMessage = ({ kind: 'copied' } & LastCopy) | { kind: 'ask' };

// precedent #project-scope-as-one-unit app-wide: the content offered during the copy being dispatched
let offeredCopy: OfferedCopy | OfferedWords | undefined;
// precedent #project-scope-as-one-unit app-wide: mirrors the system clipboard, which keeps a copy across a brain switch
let lastCopy: LastCopy | undefined;
// precedent #project-scope-as-one-unit app-wide: one copy watcher per page
let copyChannel: BroadcastChannel | undefined;

const cuts = new WeakMap<ClipboardEvent, { name: string; text: string; copiedAt: number }>();

export function pastesCut(event: ClipboardEvent, data: DataTransfer): boolean {
  const cut = cuts.get(event);
  return (
    cut !== undefined &&
    cut.copiedAt === lastCopy?.copiedAt &&
    COPY_NAME_RE.exec(data.getData('text/html'))?.[1] === cut.name &&
    withUnixLineEndings(data.getData('text/plain')) === cut.text
  );
}

export function withUnixLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function offerCopiedMarkdown(
  source: string | CopiedCommand,
  slice: Slice,
  state: EditorState,
  lineEnds?: LineEnds,
): string {
  const markdown = typeof source === 'string' ? source : source.markdown;
  offeredCopy = {
    page: copyPage(state),
    markdown: withUnixLineEndings(markdown),
    command: typeof source === 'string' ? undefined : source.words,
    slice: contentHtmlWouldChange(slice, state),
    lineEnds,
  };
  return markdown;
}

export function offerCopiedPlainText(plain: string, internal: string, lineEnds: LineEnds): string {
  offeredCopy = { plain, internal, lineEnds };
  return plain;
}

export const COPY_NAME_ATTRIBUTE = 'data-ok-copy';
const OWN_MARK_RE = /(<[^>]*)\sdata-pm-slice="[^"]*"/;
const COPY_NAME_RE = new RegExp(`<[^>]*\\s${COPY_NAME_ATTRIBUTE}="([^"]+)"`);
const LINE_ENDS_ATTRIBUTE = 'data-ok-line-ends';
const LINE_ENDS_RE = new RegExp(
  ` ${COPY_NAME_ATTRIBUTE}="[^"]+" ${LINE_ENDS_ATTRIBUTE}="(before)? ?(behind)?"`,
);

const BLOCK = ':is(p, h1, h2, h3, h4, h5, h6, li, td, th, pre)';
const LINE = `${BLOCK}:not(:has(${BLOCK}))`;

export interface CopiedCommand {
  readonly words: string;
  readonly markdown: string;
}

function commandMarkdown(words: string): string {
  return mdastToMarkdown({
    type: 'root',
    children: [{ type: 'paragraph', children: [{ type: 'inlineCode', value: words }] }],
  }).trimEnd();
}

const MOST_BLANKS_BEFORE_MARKDOWN = 3;

export function commandBehind(blanks: string, words: string): CopiedCommand {
  const front = ' '.repeat(Math.min(blanks.length, MOST_BLANKS_BEFORE_MARKDOWN));
  return { words: front + words, markdown: front + commandMarkdown(words) };
}

export function isNamedCopy(html: string): boolean {
  return COPY_NAME_RE.test(html);
}

export function lineEndsOfCopy(html: string): LineEnds {
  const [, before, behind] = LINE_ENDS_RE.exec(html) ?? [];
  return { before: before ? '\n' : '', behind: behind ? '\n' : '' };
}

export function copiedCommand(html: string, plain: string): CopiedCommand | undefined {
  if (!plain || html.length > HTML_MAX_BYTES || !html.includes('<code') || !isNamedCopy(html))
    return;
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const line = body.querySelector(':scope > p:only-child');
  const words = line?.querySelector(':scope > code:only-child')?.textContent;
  if (!line || !words || body.textContent.trim() !== words.trim()) return;
  const blanks = line.textContent.slice(0, line.textContent.indexOf(words));
  const command = commandBehind(blanks, words);
  const spellings = [words, commandMarkdown(words), command.words, command.markdown];
  return spellings.includes(plain.replace(/^&#x20;/, '')) ? command : undefined;
}

export function shownWordsOfCopy(clipboard: DataTransfer): string | undefined {
  const html = clipboard.getData('text/html');
  if (!OWN_MARK_RE.test(html)) return undefined;
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const line = body.querySelector(LINE);
  const checkbox = line?.querySelector('input[type="checkbox"]');
  const words = checkbox ? line?.textContent.trimStart() : line?.textContent;
  const isOneLine = words?.trim() === body.textContent.trim() && !body.querySelector('br');
  return words && isOneLine && !words.includes('\n') ? words : undefined;
}

export function offerCopiedCells(slice: Slice, state: EditorState): void {
  offeredCopy = {
    markdown: null,
    page: copyPage(state),
    slice: contentHtmlWouldChange(slice, state),
  };
}

function nameCopiedHtml(clipboard: DataTransfer, lineEnds?: LineEnds): string {
  const name = randomUUID();
  const sides = [lineEnds?.before && 'before', lineEnds?.behind && 'behind'].filter(Boolean);
  const attribute = sides.length > 0 ? ` ${LINE_ENDS_ATTRIBUTE}="${sides.join(' ')}"` : '';
  const html = clipboard.getData('text/html');
  const bareCode =
    clipboard.getData(OK_INTERNAL_CLIPBOARD_MIME) &&
    !clipboard.getData('text/plain').startsWith('`') &&
    /^<p\b[^>]*><code\b[^>]*>[^<]+<\/code><\/p>$/.test(html);
  const named = html.replace(
    OWN_MARK_RE,
    `${bareCode ? '$1' : '$&'} ${COPY_NAME_ATTRIBUTE}="${name}"${attribute}`,
  );
  if (named !== html) clipboard.setData('text/html', named);
  else if (clipboard.getData(OK_INTERNAL_CLIPBOARD_MIME))
    clipboard.setData(OK_COPY_NAME_MIME, name);
  return name;
}

function rewriteHtmlOnLightPage(clipboard: DataTransfer): void {
  const { body, documentElement: root } = document;
  const safariAddsPaleText =
    navigator.vendor.startsWith('Apple') && getComputedStyle(root).colorScheme === 'dark';
  const html = clipboard.getData('text/html');
  if (!safariAddsPaleText || !html) return;
  const [rootScheme, bodyScheme] = [root.style.colorScheme, body.style.colorScheme];
  body.style.colorScheme = 'dark';
  root.style.colorScheme = 'light';
  root.checkVisibility();
  clipboard.setData('text/html', html);
  root.style.colorScheme = rootScheme;
  body.style.colorScheme = bodyScheme;
}

function copiesNothing(event: ClipboardEvent): boolean {
  if (event.defaultPrevented) return event.clipboardData?.types.length === 0;
  const field = document.activeElement;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    return field.selectionStart === field.selectionEnd;
  }
  return document.getSelection()?.isCollapsed !== false;
}

function takeOffer(data: DataTransfer | null): OfferedCopy | undefined {
  const offered = offeredCopy;
  offeredCopy = undefined;
  if (!offered || 'markdown' in offered) return offered;
  if (data && offered.plain === withUnixLineEndings(data.getData('text/plain'))) {
    data.setData(OK_INTERNAL_CLIPBOARD_MIME, offered.internal);
  }
}

function tellOtherWindows(message: CopyMessage): void {
  copyChannel?.postMessage(message);
}

function settleCopy(event: ClipboardEvent): void {
  const clipboard = event.clipboardData;
  const lineEnds = offeredCopy?.lineEnds;
  const offered = takeOffer(clipboard);
  if (copiesNothing(event)) return;
  const text = withUnixLineEndings(clipboard?.getData('text/plain') ?? '');
  const name = clipboard ? nameCopiedHtml(clipboard, lineEnds) : undefined;
  if (clipboard) rewriteHtmlOnLightPage(clipboard);
  const copiedAt = Math.max(Date.now(), (lastCopy?.copiedAt ?? 0) + 1);
  if (event.type === 'cut' && name) cuts.set(event, { name, text, copiedAt });
  lastCopy =
    offered && (offered.markdown === null || offered.markdown === text)
      ? { ...offered, name, text, slice: offered.slice?.toJSON(), copiedAt }
      : { markdown: null, copiedAt };
  tellOtherWindows({ kind: 'copied', ...lastCopy });
}

function hearOtherWindow({ data }: MessageEvent<CopyMessage>): void {
  if (data.kind === 'ask') {
    if (lastCopy) tellOtherWindows({ kind: 'copied', ...lastCopy });
    return;
  }
  const { markdown, name, text, command, slice, page, copiedAt } = data;
  const known = lastCopy?.copiedAt ?? 0;
  if (copiedAt < known || (copiedAt === known && name === undefined)) return;
  lastCopy = { markdown, name, text, command, slice, page, copiedAt };
}

export function watchClipboardCopies(): void {
  if (copyChannel || typeof window === 'undefined') return;
  copyChannel = new BroadcastChannel('ok-visual-editor-copy');
  copyChannel.onmessage = hearOtherWindow;
  window.addEventListener('copy', settleCopy);
  window.addEventListener('cut', settleCopy);
  window.addEventListener('dragstart', (event) => takeOffer(event.dataTransfer));
  tellOtherWindows({ kind: 'ask' });
}

export function isLastCopiedMarkdown(text: string): boolean {
  return text !== '' && withUnixLineEndings(text) === lastCopy?.markdown;
}

export function lastCopiedLine(text: string): string | undefined {
  const line = withoutLineEnd(text);
  if (!isLastCopiedMarkdown(text) || /[\r\n]/.test(line)) return undefined;
  return line.replace(/&#(?:x20|x9|32|9);/giy, ' ');
}

export function lastCopiedCommand(text: string): string | undefined {
  return isLastCopiedMarkdown(text) ? lastCopy?.command : undefined;
}

export function pageOfLastCopy(name: string): CopyPage | undefined {
  return name && name === lastCopy?.name ? lastCopy.page : undefined;
}

export function isLastCopiedCells(text: string): boolean {
  return lastCopy?.markdown === null && text === lastCopy.text;
}

export function lastEditorCopy(text: string, html: string, schema: Schema) {
  const name = COPY_NAME_RE.exec(html)?.[1];
  const isLastCopy = name
    ? name === lastCopy?.name && text === lastCopy.text
    : isLastCopiedMarkdown(text);
  if (!lastCopy || !isLastCopy) return undefined;
  return { slice: readSlice(schema, lastCopy.slice), page: name ? lastCopy.page : undefined };
}

function readSlice(schema: Schema, slice: unknown): Slice | undefined {
  if (!slice) return undefined;
  try {
    return Slice.fromJSON(schema, slice);
  } catch (err) {
    logConversionFail({
      view: 'wysiwyg',
      stage: 'applyJsonSlice',
      source: 'pm-origin',
      branch: 'C',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
    });
    return undefined;
  }
}
