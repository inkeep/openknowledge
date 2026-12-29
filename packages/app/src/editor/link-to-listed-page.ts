import { wikiLinkStem } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { buildRelativeMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { encodeHrefPathSegment } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { pageOfLocalLink } from '@/lib/document-link';
import { isPagePath } from '@/lib/listed-entry';
import { splitUrl } from './gfm-link-detector';
import { getPageListCache } from './page-list-cache';

export interface PageLink {
  readonly href: string;
  readonly label: string;
}

function encodeHeading(heading: string): string {
  return heading.replace(/[^\p{L}\p{M}\p{N}_.~-]+/gu, encodeHrefPathSegment);
}

export function linkToListedPage(address: string, sourcePath: string): PageLink | null {
  const page = pageOfLocalLink(address);
  if (page === null || sourcePath === '') return null;
  const { path, anchor } = page;
  if (!isPagePath(path) || !getPageListCache()?.pages.has(path)) return null;
  const [, punctuation] = splitUrl(address);
  if (punctuation !== '') return null;
  const target = wikiLinkStem(path.slice(path.lastIndexOf('/') + 1));
  return {
    href: buildRelativeMarkdownHref(sourcePath, path, anchor && encodeHeading(anchor)),
    label: getWikiLinkText({ target, alias: null, anchor }),
  };
}
