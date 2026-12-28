import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { documentIndexOf } from '../document-index';
import type { PageItem } from '../extensions/wiki-link-suggestion';
import { resolveSourceWikiLinkDestination } from './wiki-link-source';
import { buildSourceWikiLinkLookup } from './wiki-link-source.test-helper';

const CORPUS: PageItem[] = [
  { kind: 'page', documentPath: 'index.md', title: 'Home' },
  { kind: 'page', documentPath: 'notes/acp.daemon.md', title: 'ACP daemon' },
  { kind: 'page', documentPath: 'notes/roadmap.mdx', title: 'Roadmap' },
  { kind: 'asset', documentPath: '/files/meeting.pdf', title: 'meeting.pdf' },
  { kind: 'folder', documentPath: 'notes', title: 'notes' },
];

const LOOKUP = buildSourceWikiLinkLookup(CORPUS);

function indexOf(documents: Readonly<Record<string, string>>) {
  return documentIndexOf(new Set(Object.values(documents).map(storedDocumentPath)), true);
}

const INDEX = indexOf({
  index: 'index.md',
  'notes/acp.daemon': 'notes/acp.daemon.md',
  'notes/roadmap': 'notes/roadmap.mdx',
});

describe('source-mode wiki-link destination', () => {
  test('a target naming a dotted-filename document opens a document route', () => {
    expect(resolveSourceWikiLinkDestination('acp.daemon', null, LOOKUP, INDEX)).toEqual({
      kind: 'hash',
      href: '#/notes/acp.daemon.md',
    });
  });

  test('a dot-free bare name opens a document route', () => {
    expect(resolveSourceWikiLinkDestination('roadmap', null, LOOKUP, INDEX)).toEqual({
      kind: 'hash',
      href: '#/notes/roadmap.mdx',
    });
  });

  test('an anchor rides along on a document route', () => {
    expect(resolveSourceWikiLinkDestination('acp.daemon', 'setup', LOOKUP, INDEX)).toEqual({
      kind: 'hash',
      href: '#/notes/acp.daemon.md#setup',
    });
  });

  test('an embed opens the page beside it, a link the first page of that name', () => {
    const pages = ['East/Gate.md', 'West/Gate.md'];
    const lookup = buildSourceWikiLinkLookup(
      pages.map((documentPath) => ({ documentPath, title: 'Gate' })),
    );
    const index = documentIndexOf(new Set(pages.map(storedDocumentPath)), true);
    const opened = (embeddedIn?: string) =>
      resolveSourceWikiLinkDestination('Gate', 'Toll', lookup, index, embeddedIn);

    expect(opened('West/Road.md')).toEqual({ kind: 'hash', href: '#/West/Gate.md#Toll' });
    expect(opened()).toEqual({ kind: 'hash', href: '#/East/Gate.md#Toll' });
  });

  test.each([
    ['./2026.12.28', '#/West/2026.12.28.md'],
    ['map.png', '#/__asset__/West/map.png'],
    ['./meeting.pdf', '#/__asset__/West/meeting.pdf'],
    ['meeting.pdf.md', '#/West/meeting.pdf.md'],
  ])('the embed %s opens what the visual editor shows', (target, href) => {
    const pages = ['West/2026.12.28.md', 'West/meeting.pdf.md'];
    const files = ['East/map.png', 'West/map.png', 'West/meeting.pdf'];
    const lookup = buildSourceWikiLinkLookup([
      ...pages.map((documentPath) => ({ documentPath, title: documentPath })),
      ...files.map((path) => ({
        kind: 'asset' as const,
        documentPath: `/${path}`,
        title: path,
      })),
    ]);
    const index = documentIndexOf(new Set(pages.map(storedDocumentPath)), true);

    expect(resolveSourceWikiLinkDestination(target, null, lookup, index, 'West/Road.md')).toEqual({
      kind: 'hash',
      href,
    });
  });

  test('a target naming a page that does not exist yet opens the .md file creating it would make', () => {
    expect(resolveSourceWikiLinkDestination('Brand New', 'setup', LOOKUP, INDEX)).toEqual({
      kind: 'hash',
      href: '#/Brand%20New.md#setup',
    });
  });

  test('a target naming a real asset opens the asset viewer at its indexed path', () => {
    expect(resolveSourceWikiLinkDestination('meeting.pdf', null, LOOKUP, INDEX)).toEqual({
      kind: 'hash',
      href: '#/__asset__/files/meeting.pdf',
    });
  });

  test('a target naming nothing at all still opens the asset viewer', () => {
    expect(resolveSourceWikiLinkDestination('absent.pdf', null, LOOKUP, INDEX)).toEqual({
      kind: 'hash',
      href: '#/__asset__/absent.pdf',
    });
  });

  test('an external target is handed to the external opener, not a hash route', () => {
    expect(
      resolveSourceWikiLinkDestination('https://example.com/docs', null, LOOKUP, INDEX),
    ).toEqual({
      kind: 'external',
      url: 'https://example.com/docs',
    });
  });

  test('an empty target names nothing to open', () => {
    expect(resolveSourceWikiLinkDestination('   ', null, LOOKUP, INDEX)).toBeNull();
  });
});

describe('source destination preserves Markdown target identity', () => {
  const lookup = buildSourceWikiLinkLookup([
    { documentPath: 'notes/beta.md', title: 'Beta' },
    { documentPath: 'notes/beta.mdx', title: 'Beta MDX' },
    { documentPath: 'notes/beta-md.mdx', title: 'Other' },
    { documentPath: 'x.md', title: 'X' },
    { documentPath: 'x.md.md', title: 'Dotted X' },
    { documentPath: 'reports/index.md', title: 'Reports' },
    { documentPath: 'fallback-md.md', title: 'Fallback' },
  ]);

  const index = indexOf({
    'notes/beta.md': 'notes/beta.md',
    'notes/beta.mdx': 'notes/beta.mdx',
    'notes/beta-md.mdx': 'notes/beta-md.mdx',
    'x.md': 'x.md',
    'x.md.md': 'x.md.md',
    'reports/index.md': 'reports/index.md',
    'fallback-md.md': 'fallback-md.md',
  });

  test.each([
    ['notes/beta.md', '#/notes/beta.md#setup'],
    ['NOTES/BETA.MDX', '#/notes/beta.mdx#setup'],
    ['beta.md', '#/notes/beta.md#setup'],
    ['x.md', '#/x.md#setup'],
    ['x.md.md', '#/x.md.md#setup'],
    ['reports.md', '#/reports/index.md#setup'],
    ['fallback.md', '#/fallback-md.md#setup'],
  ])('%s routes to %s', (target, href) => {
    expect(resolveSourceWikiLinkDestination(target, 'setup', lookup, index)).toEqual({
      kind: 'hash',
      href,
    });
  });

  test('distinguishes a filename with a space before the extension from its plain sibling', () => {
    const spacedLookup = buildSourceWikiLinkLookup([
      { documentPath: 'planning.md', title: 'Plain plan' },
      { documentPath: 'planning .md', title: 'Spaced plan' },
    ]);
    const spacedIndex = indexOf({
      'planning.md': 'planning.md',
      'planning .md': 'planning .md',
    });

    expect(resolveSourceWikiLinkDestination('planning', null, spacedLookup, spacedIndex)).toEqual({
      kind: 'hash',
      href: '#/planning.md',
    });
    expect(
      resolveSourceWikiLinkDestination('planning .md', null, spacedLookup, spacedIndex),
    ).toEqual({
      kind: 'hash',
      href: '#/planning%20.md',
    });
    expect(
      resolveSourceWikiLinkDestination('planning .mdx', 'review', spacedLookup, spacedIndex),
    ).toEqual({
      kind: 'hash',
      href: '#/planning%20.mdx#review',
    });
  });
});
