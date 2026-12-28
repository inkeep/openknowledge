import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { classifyMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { describe, expect, test } from 'vitest';
import { resolveMarkdownLink } from './markdown-link-destination';
import { buildPagesByBasenameIndex, buildPagesBySlugIndex } from './page-list-cache';
import {
  effectiveWikiEmbedSrc,
  resolveUnresolvedWikiEmbedHref,
  wikiEmbedTargetForPage,
} from './wiki-embed-target';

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

test('a listed source that the target does not lead to stays, and one from the lookup makes room for the root file', () => {
  const files = new Set([
    'manuals/v1/spec.pdf',
    'manuals/current/spec.pdf',
    'notes/manuals/current/spec.pdf',
  ]);
  const opened = (href: string) =>
    resolveUnresolvedWikiEmbedHref(
      { href, target: 'manuals/current/spec.pdf', sourceForm: 'wikiembed' },
      'notes/Page.md',
      { ...listing, filePaths: files },
    ) ?? href;
  expect(opened('/manuals/v1/spec.pdf')).toBe('/manuals/v1/spec.pdf');
  expect(opened('/manuals/v0/spec.pdf')).toBe('/manuals/current/spec.pdf');
  expect(opened('/notes/manuals/current/spec.pdf')).toBe('/manuals/current/spec.pdf');
});

test('a hand-written tag keeps the listed source beside its page, and a parsed embed follows the root file', () => {
  const files = { assetPaths: new Set(['img/logo.png', 'notes/img/logo.png']) };
  const shown = (props: Record<string, unknown>) =>
    effectiveWikiEmbedSrc(
      'WikiEmbedImage',
      { target: 'img/logo.png', ...props },
      'notes/Page.md',
      files,
    );
  expect(shown({ src: '/notes/img/logo.png' })).toBe('/notes/img/logo.png');
  expect(shown({ src: '/notes/img/gone.png' })).toBe('/img/logo.png');
  expect(shown({ src: '/notes/img/logo.png', sourceTarget: null })).toBe('/img/logo.png');
});

describe('what an inline wiki embed of a note opens', () => {
  const pages = createTargetNamespace('document', [
    'Guide.md',
    'notes/Guide.md',
    'Why? Part 2.md',
    'notes/Why.md',
    'notes/Why? Part 2.md',
    'notes-guide.md',
    'a/2026.12.28.md',
    'notes/2026.12.28.md',
    'a/Overview.md',
    'projects/Overview.md',
    'notes/Meeting PDF.md',
    'notes/deep/my-page.md',
    'logo.png.md',
    'Guide.md.md',
    'archive.md',
    'Map? draft.png.md',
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
    ['a question mark in the nearer name', 'Why? Part 2', 'notes/Today.md', 'notes/Why? Part 2.md'],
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
    ['a bare name, beside the note', 'Board', 'notes/Board'],
    ['a name with a folder, from the top folder', 'projects/Board', 'projects/Board'],
    ['a leading slash, from the top folder', '/Board', 'Board'],
    ['a path from its own folder', './projects/Board', 'notes/projects/Board'],
    ['a question mark in the name', 'Why? Part 3', 'notes/Why? Part 3'],
    ['beside the note, where a similar name is', 'deep/My Page', 'notes/deep/my-page.md'],
  ])('where a note that does not exist belongs, %s: %s', (_case, target, documentPath) => {
    const attrs = { href: target, target, sourceForm: 'wikiembed' };
    const href = resolveUnresolvedWikiEmbedHref(attrs, 'notes/Today.md', cache) ?? target;
    expect(classifyMarkdownHref(href, 'notes/Today.md')).toMatchObject({
      kind: 'doc',
      documentPath,
    });
  });

  test.each([
    ['references/setup', '.openknowledge/skills/demo/references/setup'],
    ['/other', '.openknowledge/skills/other/SKILL.md'],
  ])('a skill reads the unlisted %s as its own', (target, documentPath) => {
    const source = '.openknowledge/skills/demo/SKILL.md';
    const attrs = { href: target, target, sourceForm: 'wikiembed' };
    const href = resolveUnresolvedWikiEmbedHref(attrs, source, cache) ?? target;
    expect(classifyMarkdownHref(href, source)).toMatchObject({ kind: 'doc', documentPath });
  });

  test.each([
    ['notes/Board.md', 'notes/Board'],
    ['Board.md', '/Board'],
    ['Why? Part 3', '/Why? Part 3'],
    ['Guide.md', '/Guide'],
    ['notes/2026.12.28.md', 'notes/2026.12.28'],
    ['C# notes.md', undefined],
    ['logo.png.md', undefined],
    ['Map? draft.png.md', undefined],
    ['Board.mdx', undefined],
    ['archive.md', 'archive'],
    ['projects.md', '/projects.md'],
    ['projects.md', '/projects.md', '/projects'],
    ['Guide.md.md', 'Guide.md.md', '/Guide'],
  ])('the name of %s in an embed of a note in notes: %s', (path, name, current = 'draft') => {
    expect(wikiEmbedTargetForPage(path, current, 'notes/Today.md', cache)).toBe(name);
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
