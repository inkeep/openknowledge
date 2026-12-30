import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Schema } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { withPreservedFragmentOnlyState } from './bridge-fragment-only-state.ts';

export type DocParseSurface = Pick<
  NonNullable<Parameters<MarkdownManager['parseWithFallback']>[1]>,
  'resolveEmbed' | 'resolveSize'
> & { documentPath?: string };

function createDocReader(mdManager: MarkdownManager, opts: DocParseSurface) {
  const parseOpts =
    opts.resolveEmbed && opts.documentPath
      ? {
          resolveEmbed: opts.resolveEmbed,
          resolveSize: opts.resolveSize,
          sourcePath: opts.documentPath,
        }
      : undefined;
  return (body: string) => mdManager.parseWithFallback(body, parseOpts);
}

export function createDocCanonicalizer(
  mdManager: MarkdownManager,
  opts: DocParseSurface,
): (body: string) => string {
  const read = createDocReader(mdManager, opts);
  return (body) => mdManager.serialize(read(body));
}

export function createPageCanonicalizer(
  mdManager: MarkdownManager,
  opts: DocParseSurface,
  { schema, xmlFragment }: { readonly schema: Schema; readonly xmlFragment: Y.XmlFragment },
): (body: string) => string {
  const read = createDocReader(mdManager, opts);
  return (body) => {
    const derived = schema.nodeFromJSON(read(body));
    const page = withPreservedFragmentOnlyState(xmlFragment, schema, derived, body);
    return mdManager.serialize(page.toJSON());
  };
}
