import type { Blockquote, Paragraph, Root, Text } from 'mdast';
import type { MdxJsxAttribute, MdxJsxFlowElement } from 'mdast-util-mdx';
import type { VFile } from 'vfile';
import { encodeBackslashEscapes } from './backslash-escape-guard.ts';
import { visitMdast } from './mdast-visit.ts';
import { sliceTextWithProvenance } from './promoter-position.ts';
import { stripMarkdownBackslashEscapes } from './source-literal.ts';

type CalloutType =
  | 'note'
  | 'tip'
  | 'important'
  | 'warning'
  | 'caution'
  | 'abstract'
  | 'info'
  | 'todo'
  | 'success'
  | 'question'
  | 'failure'
  | 'danger'
  | 'bug'
  | 'example'
  | 'quote';

const ACCEPTED_TYPES: ReadonlySet<string> = new Set<CalloutType>([
  'note',
  'tip',
  'important',
  'warning',
  'caution',
  'abstract',
  'info',
  'todo',
  'success',
  'question',
  'failure',
  'danger',
  'bug',
  'example',
  'quote',
]);

const TYPE_ALIAS_MAP: Readonly<Record<string, CalloutType>> = {
  note: 'note',
  tip: 'tip',
  important: 'important',
  warning: 'warning',
  caution: 'caution',
  abstract: 'abstract',
  info: 'info',
  todo: 'todo',
  success: 'success',
  question: 'question',
  failure: 'failure',
  danger: 'danger',
  bug: 'bug',
  example: 'example',
  quote: 'quote',
  summary: 'abstract',
  tldr: 'abstract',
  check: 'success',
  done: 'success',
  help: 'question',
  faq: 'question',
  fail: 'failure',
  missing: 'failure',
  error: 'danger',
  cite: 'quote',
  idea: 'tip',
  hint: 'tip',
  warn: 'warning',
  attention: 'warning',
};

const CALLOUT_CLASS_PREFIX = 'ok-alert';

const CLASS_TYPE_RE = new RegExp(`(?:^|\\s)${CALLOUT_CLASS_PREFIX}-(\\w+)(?:\\s|$)`);

interface OpenerInspection {
  rawType: string;
  foldableMarker: '+' | '-' | null;
  title: string | null;
}

const OPENER_HEAD_RE = /^>\s*\[!(\w+)\]([+-])?/i;

const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

function inspectOpenerLine(source: string, offset: number): OpenerInspection | null {
  if (offset < 0 || offset >= source.length) return null;
  const nl = source.indexOf('\n', offset);
  const line = nl === -1 ? source.slice(offset) : source.slice(offset, nl);
  const head = OPENER_HEAD_RE.exec(line);
  if (!head) return null;
  const tail = line.slice(head[0].length);
  const title = tail.trim();
  if (title !== '' && (!/^\s/.test(tail) || LINE_TERMINATOR_RE.test(title))) return null;
  const rawType = head[1];
  const foldableMarker = head[2] === '+' || head[2] === '-' ? head[2] : null;
  return { rawType, foldableMarker, title: title || null };
}

function extractTaggedType(node: Blockquote): string | null {
  const hName = (node.data as { hName?: string } | undefined)?.hName;
  if (hName !== 'div') return null;
  const hProps = (node.data as { hProperties?: { class?: string } } | undefined)?.hProperties;
  const klass = hProps?.class;
  if (typeof klass !== 'string') return null;
  const m = klass.match(CLASS_TYPE_RE);
  return m ? m[1].toLowerCase() : null;
}

function normalizeType(rawType: string): CalloutType | null {
  const lower = rawType.toLowerCase();
  return TYPE_ALIAS_MAP[lower] ?? null;
}

function buildCalloutElement(
  blockquote: Blockquote,
  type: CalloutType,
  title: string | null,
  foldableMarker: '+' | '-' | null,
  authoredAsAlias: string | null = null,
): MdxJsxFlowElement {
  const attrs: MdxJsxAttribute[] = [{ type: 'mdxJsxAttribute', name: 'type', value: type }];
  if (title) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'title', value: title });
  }
  if (authoredAsAlias) {
    attrs.push({
      type: 'mdxJsxAttribute',
      name: 'data-authored-as',
      value: authoredAsAlias,
    });
  }
  if (foldableMarker !== null) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'collapsible', value: null });
    if (foldableMarker === '+') {
      attrs.push({ type: 'mdxJsxAttribute', name: 'defaultOpen', value: null });
    } else {
      attrs.push({
        type: 'mdxJsxAttribute',
        name: 'defaultOpen',
        value: { type: 'mdxJsxAttributeValueExpression', value: 'false' },
      });
    }
  }

  const rawBody = blockquote.children.slice(1);
  const openerLineNumber = blockquote.position?.start.line;
  const body =
    title &&
    rawBody.length > 0 &&
    openerLineNumber !== undefined &&
    isResidualTitleParagraph(rawBody[0], openerLineNumber)
      ? rawBody.slice(1)
      : rawBody;

  const element: MdxJsxFlowElement = {
    type: 'mdxJsxFlowElement',
    name: 'GFMCallout',
    attributes: attrs,
    children: body,
    position: blockquote.position,
  };

  return element;
}

function isResidualTitleParagraph(node: unknown, openerLineNumber: number): boolean {
  if (!node || typeof node !== 'object') return false;
  const n = node as {
    type?: string;
    position?: { start?: { line?: number }; end?: { line?: number } };
  };
  if (n.type !== 'paragraph') return false;
  const start = n.position?.start?.line;
  const end = n.position?.end?.line;
  return start === openerLineNumber && end === openerLineNumber;
}

function isPluginTitleParagraph(paragraph: unknown): paragraph is Paragraph {
  if (
    !paragraph ||
    typeof paragraph !== 'object' ||
    (paragraph as { type?: string }).type !== 'paragraph'
  ) {
    return false;
  }
  const data = (paragraph as Paragraph).data as { hProperties?: { class?: string } } | undefined;
  const klass = data?.hProperties?.class;
  return typeof klass === 'string' && klass.includes(`${CALLOUT_CLASS_PREFIX}-title`);
}

function textBelowOpener(text: Text, source: string): Text {
  const written = source.slice(text.position?.start.offset, text.position?.end.offset);
  const lineEnd = /(?<![ \t])[ \t]*(\r\n?|\n)/.exec(written);
  if (lineEnd === null) return text;
  const opener = encodeBackslashEscapes(written.slice(0, lineEnd.index));
  const cut = stripMarkdownBackslashEscapes(opener) + lineEnd[1];
  const uncut: Text = { ...text, value: cut + text.value };
  return sliceTextWithProvenance(source, uncut, cut.length, uncut.value.length);
}

export function calloutTransformerPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';

    visitMdast(tree, 'blockquote', (node, index, parent) => {
      if (parent === undefined || typeof index !== 'number') return;

      const taggedType = extractTaggedType(node);
      if (!taggedType) return;

      let type = normalizeType(taggedType);

      let title: string | null = null;
      let opener: ReturnType<typeof inspectOpenerLine> | null = null;
      if (node.position?.start?.offset !== undefined) {
        opener = inspectOpenerLine(source, node.position.start.offset);
        if (opener) {
          title = opener.title;
          type ||= normalizeType(opener.rawType);
        }
      }

      const resolvedType: CalloutType = type ?? 'note';

      const foldableMarker: '+' | '-' | null =
        opener && ACCEPTED_TYPES.has(resolvedType) ? opener.foldableMarker : null;

      const sourceAuthoredToken = opener?.rawType ?? taggedType;
      const authoredAsAlias =
        sourceAuthoredToken.toLowerCase() !== resolvedType ? sourceAuthoredToken : null;

      if (!isPluginTitleParagraph(node.children[0])) return;

      const [, body] = node.children;
      if (body?.type === 'paragraph' && body.children[0]?.type === 'text') {
        body.children[0] = textBelowOpener(body.children[0], source);
      }

      const element = buildCalloutElement(
        node,
        resolvedType,
        title,
        foldableMarker,
        authoredAsAlias,
      );
      (parent.children as unknown[])[index] = element;
    });
  };
}

const PLACEHOLDER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"></svg>';

const PLUGIN_ICON_MAP: Readonly<Record<string, string>> = new Proxy({} as Record<string, string>, {
  get: () => PLACEHOLDER_SVG,
});

export const REMARK_GITHUB_ALERTS_OPTIONS = {
  markers: '*' as const,
  classPrefix: CALLOUT_CLASS_PREFIX,
  matchCaseSensitive: false,
  icons: PLUGIN_ICON_MAP,
};
