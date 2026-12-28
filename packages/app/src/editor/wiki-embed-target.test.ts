import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { describe, expect, test } from 'vitest';
import { resolveMarkdownLink } from './markdown-link-destination';
import { buildPagesByBasenameIndex, buildPagesBySlugIndex } from './page-list-cache';
import { resolveUnresolvedWikiEmbedHref } from './wiki-embed-target';

const listing = {
  pages: new Set<string>(),
  pagesBySlug: new Map<string, string>(),
  assetPaths: new Set(['media/photo.png', 'Assets/Mixed/pic.png', 'a/b/twin.png', 'zz/twin.png']),
  filePaths: new Set<string>(),
};

function fileOpenedBy(target: string, documentPath: string): string | undefined {
  return resolveUnresolvedWikiEmbedHref(
    { href: target, target, sourceForm: 'wikiembed' },
    documentPath,
    listing,
  );
}

describe('the file an inline wiki embed opens when the server left it unresolved', () => {
  test.each([
    [
      'a folder spelled in another case',
      'assets/mixed/pic.png',
      'Page.md',
      '/Assets/Mixed/pic.png',
    ],
    ['a path, from the root', 'media/photo.png', 'sub/deep/Page.md', '/media/photo.png'],
    ['a name two folders share, from the root', 'twin.png', 'Page.md', '/zz/twin.png'],
    ['a name two folders share, from one of them', 'twin.png', 'a/Page.md', '/a/b/twin.png'],
    ['a file that is not there', 'media/nothere.png', 'Page.md', undefined],
  ])('%s: %s on %s', (_case, target, documentPath, file) => {
    expect(fileOpenedBy(target, documentPath)).toBe(file);
  });
});

describe('what an inline wiki embed of a note opens', () => {
  const pages = createTargetNamespace('document', [
    'Guide.md',
    'notes/Guide.md',
    'notes-guide.md',
    'a/2026.12.28.md',
    'notes/2026.12.28.md',
    'a/Overview.md',
    'projects/Overview.md',
    'notes/Meeting PDF.md',
  ]);
  const files = createTargetNamespace('file', ['files/meeting.pdf', 'archive/100%20done.md']);
  const cache = {
    pages,
    folderPaths: createTargetNamespace('folder', ['a', 'archive', 'files', 'notes', 'projects']),
    assetPaths: files,
    filePaths: files,
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
  };

  function destinationOf(target: string, documentPath: string) {
    const attrs = { href: target, target, anchor: 'Setup', sourceForm: 'wikiembed' };
    return resolveMarkdownLink({
      href: resolveUnresolvedWikiEmbedHref(attrs, documentPath, cache) ?? target,
      sourceForm: 'wikiembed',
      documentPath,
      cache,
    });
  }

  test.each([
    [
      'the note beside it before one elsewhere',
      'Overview',
      'projects/Plan.md',
      'projects/Overview.md',
    ],
    [
      'a dotted name beside it before one elsewhere',
      '2026.12.28',
      'notes/Today.md',
      'notes/2026.12.28.md',
    ],
    ['a note only another folder has', 'Overview', 'notes/Today.md', 'a/Overview.md'],
    ['a path from its own folder', './Guide', 'notes/Today.md', 'notes/Guide.md'],
    ['a path from the folder above', '../Guide', 'notes/drafts/Today.md', 'notes/Guide.md'],
    ['a path from the root', 'projects/Overview', 'notes/Today.md', 'projects/Overview.md'],
    ['a path with a leading slash', '/notes/Guide.md', 'a/Today.md', 'notes/Guide.md'],
    ['a name with a leading slash', '/Overview', 'notes/Today.md', 'a/Overview.md'],
    [
      'a note at the root, from a skill',
      'Guide',
      '.openknowledge/skills/demo/SKILL.md',
      'Guide.md',
    ],
  ])('%s, at its heading: %s on %s', (_case, target, documentPath, opened) => {
    expect(destinationOf(target, documentPath)).toEqual({
      kind: 'page',
      documentPath: opened,
      anchor: 'Setup',
    });
  });

  test.each([
    ['a PDF before a note of the same name', 'meeting.pdf', 'files/meeting.pdf'],
    ['a Markdown file stored as an attachment', '100%20done.md', 'archive/100%20done.md'],
  ])('%s: %s', (_case, target, stored) => {
    expect(destinationOf(target, 'notes/Today.md')).toMatchObject({
      kind: 'file',
      file: { brainRelPath: stored },
    });
  });
});
