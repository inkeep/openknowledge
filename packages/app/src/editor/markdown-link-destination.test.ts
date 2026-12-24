import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test } from 'vitest';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { documentIndexOf } from './document-index';
import {
  markdownLinkAddress,
  openMarkdownLink,
  resolveMarkdownLink,
} from './markdown-link-destination';
import {
  __resetPageListCacheForTests,
  getPageListCache,
  type PageListCacheSnapshot,
} from './page-list-cache';

afterEach(() => {
  __resetPageListCacheForTests();
});

function addressOf(href: string): string | null {
  const cache = getPageListCache();
  const destination = resolveMarkdownLink({ href, documentPath: 'notes/index.md', cache });
  if (destination === null || destination.kind === 'external' || destination.kind === 'section')
    throw new Error(`${href} is not an in-app link`);
  return markdownLinkAddress(destination, cache);
}

describe('the address of a Markdown link to a page that does not exist yet', () => {
  test.each([
    ['./plan.mdx', '#/notes/plan.mdx'],
    ['./plan.md#goals', '#/notes/plan.md#goals'],
    ['./plan', '#/notes/plan.md'],
  ])('%s keeps the path it names, at %s', (href, address) => {
    publishListedDocuments(['notes/index.md']);

    expect(addressOf(href)).toBe(address);
  });
});

describe('what a Markdown link opens', () => {
  const documentPaths = new Set(
    ['index.md', 'docs/guide.md', 'docs/script.py'].map(storedDocumentPath),
  );
  const cache: PageListCacheSnapshot = {
    pages: documentPaths,
    documentIndex: documentIndexOf(documentPaths, true),
    folderPaths: new Set(['docs', 'media']),
    assetPaths: new Set(['media/photo.png']),
    filePaths: new Set(['docs/Makefile']),
    pagesBySlug: new Map(),
  };
  const destinationOf = (href: string) =>
    resolveMarkdownLink({ href, documentPath: 'index.md', cache });

  test.each([
    ['a page named without its extension', 'docs/guide', 'page', '#/docs/guide.md'],
    ['a page whose name ends like a file', 'docs/script.py', 'page', '#/docs/script.py'],
    ['an uploaded file', 'media/photo.png', 'file', '#/__asset__/media/photo.png'],
    ['a file with no extension', 'docs/Makefile', 'file', '#/__asset__/docs/Makefile'],
  ])('%s, %s, opens the %s at %s', (_target, href, kind, address) => {
    const destination = destinationOf(href);

    expect(destination).toMatchObject({ kind });
    if (destination?.kind !== 'page' && destination?.kind !== 'file') return;
    expect(markdownLinkAddress(destination, cache)).toBe(address);
  });

  test.each([
    ['docs/absent', 'unlisted-page'],
    ['docs/missing.py', 'unlisted-file'],
  ])('%s, which nothing holds, opens nothing', (href, kind) => {
    const destination = destinationOf(href);

    expect.assert(destination);
    expect(destination.kind).toBe(kind);
    expect(openMarkdownLink(destination, { documentPath: 'index.md', newTab: false })).toBe(false);
  });
});
