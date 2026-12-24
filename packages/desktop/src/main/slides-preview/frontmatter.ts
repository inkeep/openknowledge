import { parseDocument, type Scalar, stringify, visit } from 'yaml';
import { z } from 'zod';

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r+(\n)?/g, (match, lf) => (lf ? '\n' : '\n'.repeat(match.length)));
}

const commonFields = z.object({
  title: z
    .string()
    .max(500)
    .regex(/^[^<>{}]*$/)
    .optional(),
  description: z
    .string()
    .max(1000)
    .regex(/^[^<>{}]*$/)
    .optional(),
  layout: z.enum(['default', 'center', 'cover', 'two-cols', 'quote', 'end']).optional(),
  class: z
    .string()
    .max(500)
    .regex(/^[a-zA-Z0-9_\s:./%-]*$/)
    .optional(),
  transition: z
    .enum(['none', 'fade', 'slide-left', 'slide-right', 'slide-up', 'slide-down'])
    .optional(),
  hide: z.boolean().optional(),
});
export const HeadSchema = commonFields
  .extend({
    slides: z.literal(true),
    theme: z.enum(['default', 'none']).optional(),
    tags: z.array(z.string().max(100)).max(32).optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .strict();
export const SlideSchema = commonFields.strict();

function escapeDelimiters(text: string): string {
  return text.replace(/-(?=--)/g, '\\x2d');
}

function quoteScalar(source: string, node: Scalar): string {
  if (node.type === 'QUOTE_DOUBLE') return source;
  if (node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED')
    return JSON.stringify(node.value) + '\n'.repeat(source.split('\n').length - 1);
  const text = node.type === 'QUOTE_SINGLE' ? source.slice(1, -1).replaceAll("''", "'") : source;
  return `"${text.replace(/["\\]/g, '\\$&')}"`;
}

export function escapeHeadmatter(content: string): string {
  const end = content.search(/\n---[^\S\n]*(?=\n|$)/) + 1;
  const start = content.indexOf('\n') + 1;
  if (end <= start) return content;
  const head = content.slice(start, end);
  if (!head.includes('---')) return content;
  const document = parseDocument(head);
  if (document.errors.length > 0) return content;
  const followedBySlide = /^---[^\S\n]*\n[^\S\n]*\n\s*\S/.test(content.slice(end));
  const parts: string[] = [];
  let cursor = 0;
  visit(document, {
    Scalar(_key, node) {
      if (!node.range) return;
      const [from, to, after] = node.range;
      const scalar = head.slice(from, to);
      if (!scalar.includes('---')) return;
      const inlineClose =
        followedBySlide &&
        node.type === 'PLAIN' &&
        scalar.endsWith('---') &&
        document.comment &&
        after === document.contents?.range?.[1];
      parts.push(
        escapeDelimiters(head.slice(cursor, from)),
        inlineClose ? scalar : escapeDelimiters(quoteScalar(scalar, node)),
      );
      cursor = to;
    },
  });
  parts.push(escapeDelimiters(head.slice(cursor)));
  return `${content.slice(0, start)}${parts.join('')}${content.slice(end)}`;
}

export function serializeHeadmatter(head: Record<string, unknown>): string {
  return escapeDelimiters(
    stringify(head, {
      defaultKeyType: 'PLAIN',
      defaultStringType: 'QUOTE_DOUBLE',
      doubleQuotedAsJSON: true,
      lineWidth: 0,
    }),
  );
}

export const previewPolicy = {
  editor: false,
  mcp: false,
  record: false,
  presenter: false,
  browserExporter: false,
  remoteAssets: false,
  wakeLock: false,
  favicon: false,
  fonts: { webfonts: [] },
  drawings: { enabled: false, persist: false },
};
