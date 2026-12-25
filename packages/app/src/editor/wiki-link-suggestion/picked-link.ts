import { wikiLinkStem } from '@inkeep/openknowledge-core/constants/doc-extensions';
import {
  getWikiLinkText,
  type WikiLinkAttrs,
  wikiLinkHoldsTarget,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import {
  buildRelativeMarkdownHref,
  classifyWikiLinkTarget,
} from '@inkeep/openknowledge-core/utils/link-targets';
import type { JSONContent } from '@tiptap/core';

export type PickedWikiLink = Pick<WikiLinkAttrs, 'target' | 'alias' | 'anchor'>;

export interface Picked {
  readonly kind: 'page' | 'file';
  readonly path: string;
}

function wikiLinkReaches(target: string, kind: Picked['kind']): boolean {
  if (!wikiLinkHoldsTarget(target)) return false;
  return kind === 'page' || classifyWikiLinkTarget(target, null)?.kind === 'asset';
}

export function markdownLinkUnlessWikiLinkHolds(
  { target, alias, anchor }: PickedWikiLink,
  { kind, path }: Picked,
  fromDocumentPath: string,
): JSONContent | null {
  if (wikiLinkReaches(target, kind)) return null;
  const name = wikiLinkStem(target.slice(target.lastIndexOf('/') + 1));
  return {
    type: 'text',
    text: getWikiLinkText({ target: name, alias, anchor }),
    marks: [
      {
        type: 'link',
        attrs: { href: buildRelativeMarkdownHref(fromDocumentPath, path, anchor) },
      },
    ],
  };
}
