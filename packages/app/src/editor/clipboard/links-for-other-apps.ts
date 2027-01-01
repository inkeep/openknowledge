import type { TiptapEditorHTMLElement } from '@tiptap/core';
import type { EditorView } from '@tiptap/pm/view';
import { isCloudHost } from '@/lib/brain-capabilities';
import { hashFromAssetPath } from '@/lib/doc-hash';
import { knownDocumentLinkAddress, linkForHash } from '@/lib/document-link';
import { getEditorPath } from '../extensions/doc-context';
import { resolveWikiLink } from '../extensions/wiki-link-intent';
import { sectionHashHref, toMarkdownTargetHashHref } from '../internal-link-helpers';
import { type MarkdownLinkDestination, resolveLinkMark } from '../markdown-link-destination';
import { getPageListCache, type PageListCacheSnapshot } from '../page-list-cache';
import { wikiHrefAnchor } from '../wiki-embed-target';
import { leadsElsewhere, OWN_HREF_ATTR } from './clipboard-sanitize.ts';
import { applyWikiLinkTransform, redrawAs, restorePortableLinks } from './clipboard-walker.ts';

interface CloudPage {
  readonly path: string;
  readonly listing: PageListCacheSnapshot | null;
}

function cloudPageOf(view: EditorView | null): CloudPage | null {
  const editor = (view?.dom as TiptapEditorHTMLElement | undefined)?.editor;
  const path = editor && getEditorPath(editor);
  const listing = getPageListCache();
  return path ? { path, listing: listing?.confirmed ? listing : null } : null;
}

function isMirrored(link: Element): boolean {
  return link.closest('.ok-mirror-resolved') !== null;
}

function destinationOf(
  link: Element,
  { path, listing }: CloudPage,
): MarkdownLinkDestination | null {
  const target = link.getAttribute('data-target');
  const anchor = link.getAttribute('data-anchor') || null;
  const isWikiLink = link.matches('.wiki-link');
  if (isWikiLink && target) return resolveWikiLink({ target, anchor }, listing);
  if (isMirrored(link)) return null;
  if (isWikiLink) return { kind: 'section', anchor: wikiHrefAnchor({ anchor }) ?? '' };
  const href = link.matches('.wiki-embed') ? target : link.getAttribute('href');
  const sourceForm = target === null ? null : 'wikiembed';
  return resolveLinkMark({ href, target, anchor, sourceForm }, path, listing);
}

function addressOf(link: Element, page: CloudPage): string | null {
  const opened = destinationOf(link, page);
  const shared = (route: string | null) =>
    route === null ? null : linkForHash(route, knownDocumentLinkAddress());
  switch (opened?.kind) {
    case 'page':
      return shared(toMarkdownTargetHashHref(opened, page.listing));
    case 'section':
      return shared(sectionHashHref(opened.anchor, page.path));
    case 'file':
      return shared(hashFromAssetPath(opened.file.brainRelPath));
    case 'external':
      return leadsElsewhere(opened.url) ? opened.url : null;
    default:
      return null;
  }
}

const LINKS =
  'a.wiki-link, a[href]:not(.footnote-ref-link, .footnote-backref), span[data-link][href]';

export function linksForOtherApps(copied: ParentNode, view: EditorView | null): void {
  for (const tag of copied.querySelectorAll('a[href^="#tag/"]')) tag.removeAttribute('href');
  const isCloud = isCloudHost();
  const page = isCloud ? cloudPageOf(view) : null;
  if (isCloud) applyWikiLinkTransform(copied);
  for (const link of copied.querySelectorAll(LINKS)) {
    const written = link.getAttribute('href') ?? '';
    const address = page && addressOf(link, page);
    if (address) {
      if (address !== written) link.setAttribute(OWN_HREF_ATTR, written);
      link.setAttribute('href', address);
    } else if (link.matches('.wiki-link, .wiki-embed')) {
      if (isCloud) link.removeAttribute('href');
    } else if (written.startsWith('#') && isMirrored(link)) {
      link.removeAttribute('href');
    } else if (!leadsElsewhere(written)) {
      const words = redrawAs(link, 'span');
      words.removeAttribute('href');
      words.setAttribute(OWN_HREF_ATTR, written);
    }
  }
  restorePortableLinks(copied);
}
