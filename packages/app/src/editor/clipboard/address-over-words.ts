import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, type EditorState, type SelectionRange } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { detectFmRegion } from '@inkeep/openknowledge-core/bridge';
import { formatRawDestination } from '@inkeep/openknowledge-core/rename-links';
import { OK_INTERNAL_CLIPBOARD_MIME } from './comment-scrub.ts';
import { detectSource } from './detect-source.ts';
import { logIfSlow, logSourceDetected } from './instrument.ts';
import { detectClipboardPrefillUrl } from './lone-url.ts';
import { isPlainPaste } from './plain-paste-request.ts';

export const LINE_START_RE =
  /^\s*(?:>\s*|(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)*(?:#{1,6}\s+)?/;

const HOLDS_WORDS_RE = /^(?:Paragraph|Task|TableCell|(?:ATX|Setext)Heading\d|Text)$/;
const NEVER_IN_A_LINK_RE = /Link|Image|URL|Processing/;
const LITERAL_RE = /^(?:InlineCode|FencedCode|HTMLTag|Comment)$/;
const IN_LINK_OR_CODE_TAG_RE =
  /<(a|code|kbd|pre|samp|script|style|textarea)(?=[\s>])[^<>]*(?<!["'\s]\/)>(?:(?!<\/\1\s*>).)*$/is;

interface Span {
  readonly from: number;
  readonly to: number;
}

interface Words extends Span {
  readonly isInCell: boolean;
}

const holds = (outer: Span, inner: Span) => outer.from <= inner.from && inner.to <= outer.to;

function withoutBlanks(state: EditorState, from: number, to: number): Span {
  const text = state.sliceDoc(from, to);
  return { from: from + text.length - text.trimStart().length, to: from + text.trimEnd().length };
}

function wordsToLink(state: EditorState, { from, to }: SelectionRange): Words | null {
  const line = state.doc.lineAt(from);
  const [signs = ''] = LINE_START_RE.exec(line.text) ?? [];
  const marked = withoutBlanks(state, Math.max(from, line.from + signs.length), to);
  if (marked.from >= marked.to) return null;
  if (marked.from < detectFmRegion(state.doc.toString()).fenced.length) return null;

  const tree = ensureSyntaxTree(state, marked.to, 500);
  if (!tree) return null;
  let block = tree.resolveInner(marked.from, 1);
  while (block.parent && !HOLDS_WORDS_RE.test(block.name)) block = block.parent;
  let html = '';
  tree.iterate({
    from: block.from,
    to: marked.from,
    enter: ({ name, from, to }) => {
      if (/^HTML(?:Tag|Block)$/.test(name)) html += state.sliceDoc(from, Math.min(to, marked.from));
    },
  });
  if (IN_LINK_OR_CODE_TAG_RE.test(html.replace(/`[^`]*`/g, ''))) return null;
  const closing = block
    .getChildren('HeaderMark')
    .find((mark) => mark.from > marked.from && mark.to === marked.to);
  const words = closing ? withoutBlanks(state, marked.from, closing.from) : marked;
  let canBeLinked = HOLDS_WORDS_RE.test(block.name) && holds(block, words);
  tree.iterate({
    ...words,
    enter: ({ name, from, to, node }) => {
      if (to <= words.from || from >= words.to) return;
      const formatting = name.endsWith('Mark') ? node.parent : null;
      if (
        NEVER_IN_A_LINK_RE.test(name) ||
        (LITERAL_RE.test(name) && !holds(words, node)) ||
        (formatting && !holds(words, formatting))
      )
        canBeLinked = false;
    },
  });
  return canBeLinked ? { ...words, isInCell: block.name === 'TableCell' } : null;
}

export const pastedAddressLinksWords = EditorView.domEventHandlers({
  paste(event, view) {
    const { clipboardData } = event;
    const { state } = view;
    if (!clipboardData || state.readOnly || isPlainPaste(event)) return false;
    if (clipboardData.types.includes(OK_INTERNAL_CLIPBOARD_MIME)) return false;
    const start = performance.now();
    const copied = clipboardData.getData('text/plain').trim();
    const address = detectClipboardPrefillUrl(copied.replace(/^www\./i, 'https://$&'));
    if (!address || !state.selection.ranges.some((range) => wordsToLink(state, range)))
      return false;

    const destination = formatRawDestination(address);
    const changes = state.changeByRange((range) => {
      const words = wordsToLink(state, range);
      if (!words) {
        const { from } = range;
        const marked = state.sliceDoc(from, range.to);
        const to = range.to - (/[^\n]\n$/.test(marked) ? 1 : 0);
        const caret = EditorSelection.cursor(from + copied.length, -1);
        return { changes: { from, to, insert: copied }, range: caret };
      }
      const { from, to, isInCell } = words;
      const target = `](${isInCell ? destination.replaceAll('|', '\\|') : destination})`;
      const link = [
        { from, insert: '[' },
        { from: to, insert: target },
      ];
      return { changes: link, range: EditorSelection.cursor(to + 1 + target.length, -1) };
    });
    view.dispatch(changes, { userEvent: 'input.paste', scrollIntoView: true });
    const source = detectSource(clipboardData);
    logSourceDetected({ view: 'source', branch: 'url', source });
    logIfSlow(start, { op: 'paste', view: 'source', branch: 'url', source });
    return true;
  },
});
