/**
 * Source-view clipboard extension — `EditorView.domEventHandlers` for copy, cut, and paste per
 * precedent #mdast-canonical-clipboard(source-dom-event-handlers).
 */

import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { type Extension, Prec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { asideToCallout } from '@inkeep/openknowledge-core/markdown';
import { htmlToMdast, mdastToMarkdown } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub.ts';
import { type ClipboardSource, detectSource } from './detect-source.ts';
import { htmlSayingMoreThanPlainText } from './html-flavor.ts';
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
import { installShiftTracker, isShiftHeld } from './shift-tracker.ts';

export function createSourceClipboardExtension(): Extension {
  installShiftTracker();
  return [
    Prec.high(
      EditorView.domEventHandlers({
        paste: (event: ClipboardEvent, view: EditorView) => pasteIntoCodeBlock(event, view),
      }),
    ),
    EditorView.domEventHandlers({
      copy: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'copy'),
      cut: (event: ClipboardEvent, view: EditorView) => handleCopyOrCut(event, view, 'cut'),
      paste: (event: ClipboardEvent, view: EditorView) => handlePaste(event, view),
      drop: (event: DragEvent) => handleDrop(event),
    }),
  ];
}

function buildSourceModeHtml(markdown: string): string {
  const pre = document.createElement('pre');
  pre.className = 'mdx-component';
  const code = document.createElement('code');
  code.textContent = markdown;
  pre.appendChild(code);
  return pre.outerHTML;
}

function handleCopyOrCut(event: ClipboardEvent, view: EditorView, kind: 'copy' | 'cut'): boolean {
  const { from, to } = view.state.selection.main;
  if (from === to) {
    event.preventDefault();
    return true;
  }

  const dt = event.clipboardData;
  if (!dt) return false;

  const start = performance.now();
  try {
    const markdown = view.state.sliceDoc(from, to);
    dt.setData('text/plain', markdown);
    try {
      dt.setData('text/html', buildSourceModeHtml(markdown));
    } catch (err) {
      logSerializeFail({
        view: 'source',
        kind: 'html',
        reason: (err as Error)?.message ?? 'unknown',
      });
    }
    event.preventDefault();
    if (kind === 'cut') {
      view.dispatch({ changes: { from, to, insert: '' }, userEvent: 'delete.cut' });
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

function isInCodeBlock({ state }: EditorView): boolean {
  const { from } = state.selection.main;
  const tree = ensureSyntaxTree(state, from, 50) ?? syntaxTree(state);
  const isWithin = (block: 'FencedCode' | 'CodeBlock', side: -1 | 1): boolean => {
    let node = tree.resolveInner(from, side);
    while (node.parent && node.name !== block) node = node.parent;
    return node.name === block;
  };
  return isWithin('FencedCode', -1) || isWithin('CodeBlock', -1) || isWithin('CodeBlock', 1);
}

function pasteIntoCodeBlock(event: ClipboardEvent, view: EditorView): boolean {
  const dt = event.clipboardData;
  const plain = dt?.getData('text/plain');
  if (!dt || !plain || !isInCodeBlock(view)) return false;
  if (refusedForLocalRenderUrl(event, dt)) return true;
  event.preventDefault();
  insertMarkdown(view, plain);
  logSourceDetected({ view: 'source', branch: 'codeblock', source: detectSource(dt) });
  return true;
}

function handlePaste(event: ClipboardEvent, view: EditorView): boolean {
  const dt = event.clipboardData;
  if (!dt || dt.types.length === 0) return false;
  if (refusedForLocalRenderUrl(event, dt)) return true;

  const start = performance.now();
  const source = detectSource(dt);
  const plain = dt.getData('text/plain');
  const html = htmlSayingMoreThanPlainText(dt);
  const vscodeData = dt.getData('vscode-editor-data');

  if (isShiftHeld()) {
    logSourceDetected({ view: 'source', branch: 'shift', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'shift', source });
    return false;
  }

  const internal = dt.getData(OK_INTERNAL_CLIPBOARD_MIME);
  if (internal) {
    event.preventDefault();
    insertMarkdown(view, internal);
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

  if (plain && html && isSourceModeHtmlWrapper(html)) {
    logSourceDetected({ view: 'source', branch: 'B-wrapper', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B-wrapper', source });
    return false;
  }

  if (plain && html && isMarkdown(plain, source) && !isPageText(plain, html, 'source', source)) {
    const text = source === 'notion' ? asideToCallout(plain) : plain;
    if (text !== plain) {
      event.preventDefault();
      insertMarkdown(view, text);
    }
    logSourceDetected({ view: 'source', branch: 'B', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'B', source });
    return text !== plain;
  }

  if (html && /data-pm-slice/i.test(html)) {
    logSourceDetected({
      view: 'source',
      branch: 'C',
      source,
    });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'C', source });
    return false;
  }

  if (html) {
    const handled = tryBranchDHtml(view, html, source);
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

  logSourceDetected({ view: 'source', branch: 'E', source });
  logIfSlow(start, { op: 'paste', view: 'source', branch: 'E', source });
  return false;
}

function handleDrop(event: DragEvent): boolean {
  return event.dataTransfer !== null && refusedForLocalRenderUrl(event, event.dataTransfer);
}

function refusedForLocalRenderUrl(event: Event, transfer: DataTransfer): boolean {
  if (!transferCarriesLocalRenderUrl(transfer)) return false;
  event.preventDefault();
  refuseLocalRenderUrls();
  return true;
}

const SOURCE_MODE_HTML_WRAPPER_RE =
  /<pre\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bmdx-component\b[^"']*["'])[^>]*>\s*<code\b/i;

function isSourceModeHtmlWrapper(html: string): boolean {
  return SOURCE_MODE_HTML_WRAPPER_RE.test(html);
}

function tryBranchDHtml(view: EditorView, html: string, source: ClipboardSource): boolean {
  let mdast: ReturnType<typeof htmlToMdast>;
  try {
    mdast = htmlToMdast(html, { dropComments: true });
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
  let markdown: string;
  try {
    markdown = mdastToMarkdown(mdast);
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
  insertMarkdown(view, markdown);
  return true;
}

function insertMarkdown(view: EditorView, pasted: string): void {
  view.dispatch(view.state.replaceSelection(pasted.replace(/\r\n?/g, '\n')), {
    userEvent: 'input.paste',
    scrollIntoView: true,
  });
}
