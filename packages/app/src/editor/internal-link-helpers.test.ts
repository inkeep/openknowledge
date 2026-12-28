import { classifyMarkdownHref } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { pageHistory } from '@/lib/app-route';
import { deriveKnownFolderPaths } from '../components/navigation-targets';
import { hashFromSkillFile } from '../lib/doc-hash';
import { REPEAT_ANCHOR_NAV_EVENT } from './anchor-navigation-event';
import { documentIndexOf } from './document-index';
import {
  activateAssetLink,
  buildCurrentRelativeMarkdownHref,
  classifyCurrentMarkdownHref,
  currentLinkSourcePath,
  handleChipLinkClick,
  navigateToMarkdownTarget,
  navigateToSection,
  openLinkInNewTab,
  toInternalHashHref,
  toMarkdownTargetHashHref,
} from './internal-link-helpers';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from './page-list-cache';

afterEach(() => {
  vi.unstubAllGlobals();
  __resetPageListCacheForTests();
});

function listDocuments(...documentPaths: readonly string[]): void {
  const paths = new Set(documentPaths.map(storedDocumentPath));
  const pages = createTargetNamespace('document', paths);
  setPageListCache({
    pages,
    folderPaths: deriveKnownFolderPaths(pages),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    documentIndex: documentIndexOf(paths, true),
  });
}

function showWindow(address: string, okDesktop?: object) {
  const tab = vi.fn<(...of: string[]) => null>(() => null);
  pageHistory.replace(address);
  const shown = {
    location: new URL(address, 'http://localhost'),
    history: { state: null },
    open: tab,
    okDesktop,
    dispatchEvent: (_event: Event) => true,
  };
  vi.stubGlobal('window', shown);
  return { shown, tabs: () => tab.mock.calls };
}

const inNewTab = (address: string) => [[address, '_blank', 'noopener,noreferrer']];

test.each([
  { click: 'a click', keys: {}, asks: [false, false, false], followed: true, closes: true },
  {
    click: 'a Shift-click',
    keys: { shiftKey: true },
    asks: [false, false, true],
    followed: true,
    closes: true,
  },
  {
    click: 'a Cmd-click',
    keys: { metaKey: true },
    asks: [true, false, true],
    followed: true,
    closes: false,
  },
  {
    click: 'a Ctrl-click',
    keys: { ctrlKey: true },
    asks: [true, false, true],
    followed: true,
    closes: false,
  },
  {
    click: 'a click on an address we do not follow',
    keys: {},
    asks: [false, false, false],
    followed: false,
    closes: false,
  },
])(
  '$click in a link panel asks for tab, repeat and window as $asks, and closes the panel: $closes',
  ({ keys, asks, followed, closes }) => {
    const follow = vi.fn(() => followed);
    const preventDefault = vi.fn();
    const close = vi.fn();

    handleChipLinkClick(
      {
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        detail: 1,
        preventDefault,
        ...keys,
      },
      follow,
      close,
    );

    expect(follow.mock.calls).toEqual([asks]);
    expect(preventDefault).toHaveBeenCalledTimes(followed ? 1 : 0);
    expect(close).toHaveBeenCalledTimes(closes ? 1 : 0);
  },
);

describe('a link to a file', () => {
  const LOCAL = '/';
  const CLOUD = '/projects/12345678-1234-4234-8234-123456789012';

  function follow(from: string, url: string, path: string, newTab: boolean) {
    const { tabs } = showWindow(from);
    const title = path.split('/').at(-1) ?? path;
    const ext = title.includes('.') ? (title.split('.').at(-1) ?? '') : '';
    activateAssetLink({ url, brainRelPath: path, ext, title, newTab });
    return { route: pageHistory.location.hash, tabs: tabs() };
  }

  test('a click shows it in the app', () => {
    expect(follow(LOCAL, './report.html', 'docs/report.html', false)).toEqual({
      route: '#/__asset__/docs/report.html',
      tabs: [],
    });
  });

  test.each([
    ['a picture', LOCAL, './media/photo.png', 'media/photo.png', './media/photo.png'],
    [
      'the file beside the page, not one of that name at the root',
      LOCAL,
      'report.pdf',
      'notes/report.pdf',
      './notes/report.pdf',
    ],
    [
      'the part of the file the link names',
      LOCAL,
      'report.html?view=summary#results',
      'notes/report.html',
      './notes/report.html?view=summary#results',
    ],
    [
      'a name the server takes as written',
      LOCAL,
      'R+D,v2;@=$.pdf',
      'notes/R+D,v2;@=$.pdf',
      './notes/R+D,v2;@=$.pdf',
    ],
    [
      'a name with spaces and percent signs',
      LOCAL,
      'Q3%20plan%2050%25.pdf',
      'notes/Q3 plan 50%.pdf',
      './notes/Q3%20plan%2050%25.pdf',
    ],
    [
      'a name with a # in it',
      LOCAL,
      'c%23-notes.pdf#page=2',
      'notes/c#-notes.pdf',
      '/v1/brains/local/assets/download?path=notes%2Fc%23-notes.pdf#page=2',
    ],
    [
      'a name a browser would run as an address inside the brain',
      LOCAL,
      'javascript: x.pdf',
      'javascript: x.pdf',
      './javascript:%20x.pdf',
    ],
    [
      'an address the server already gave',
      LOCAL,
      '/v1/brains/local/assets/download?path=favicon.svg',
      'favicon.svg',
      '/v1/brains/local/assets/download?path=favicon.svg',
    ],
    [
      'code, which the server never sends as it is',
      LOCAL,
      'docs/script.py',
      'docs/script.py',
      '#/__asset__/docs/script.py',
    ],
    [
      'a file without an extension',
      LOCAL,
      'docs/Makefile',
      'docs/Makefile',
      '#/__asset__/docs/Makefile',
    ],
    [
      'a drawing, which is a page here',
      LOCAL,
      './b.excalidraw',
      'docs/b.excalidraw',
      '#/docs/b.excalidraw',
    ],
    [
      'a drawing in a cloud brain, which is a file there',
      CLOUD,
      'docs/b.excalidraw',
      'docs/b.excalidraw',
      '#/__asset__/docs/b.excalidraw',
    ],
    [
      'any file in a cloud brain',
      CLOUD,
      'docs/archive.zip',
      'docs/archive.zip',
      '#/__asset__/docs/archive.zip',
    ],
  ])('a Cmd-click opens %s in a tab of its own', (_what, from, url, path, address) => {
    expect(follow(from, url, path, true)).toEqual({ route: '', tabs: inNewTab(address) });
  });
});

describe('a link out of the brain', () => {
  const PAGE = 'https://example.com/guide';

  test('in the desktop app the shell opens it, and hears when a window of its own was asked for', () => {
    const openExternal = vi.fn(async () => {});
    const { tabs } = showWindow('/', { shell: { openExternal } });

    navigateToMarkdownTarget({ kind: 'external', url: PAGE });
    openLinkInNewTab(PAGE);

    expect(openExternal.mock.calls).toEqual([[PAGE], [PAGE, { newWindow: true }]]);
    expect(tabs()).toEqual([]);
  });

  test('in the browser it opens a tab', () => {
    const { tabs } = showWindow('/');

    navigateToMarkdownTarget({ kind: 'external', url: PAGE });
    openLinkInNewTab('mailto:team@example.com');

    expect(tabs()).toEqual([...inNewTab(PAGE), ...inNewTab('mailto:team@example.com')]);
  });

  test('a script is not run', () => {
    const openExternal = vi.fn(async () => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const okDesktop of [undefined, { shell: { openExternal } }]) {
      const { tabs } = showWindow('/', okDesktop);
      navigateToMarkdownTarget({ kind: 'external', url: 'javascript:alert(1)' });
      openLinkInNewTab('javascript:alert(1)');
      expect(tabs()).toEqual([]);
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  test('a page of the app itself opens in a tab, also in the desktop app', () => {
    const openExternal = vi.fn(async () => {});
    const { tabs } = showWindow('/', { shell: { openExternal } });

    openLinkInNewTab('#/notes/intro');

    expect(tabs()).toEqual(inNewTab('#/notes/intro'));
    expect(openExternal).not.toHaveBeenCalled();
  });
});

test.each([
  ['a section', 'docs/guide.mdx', 'install', '#/docs/guide.mdx#install'],
  ['a section with a space', 'docs/guide.mdx', 'hello world', '#/docs/guide.mdx#hello%20world'],
  [
    'a section with a percent sign',
    'docs/guide',
    '100%25 done',
    '#/docs/guide.mdx#100%2525%20done',
  ],
  ['the page', 'docs/guide.mdx', null, '#/docs/guide.mdx'],
  ['a page named without its extension', 'docs/guide', null, '#/docs/guide.mdx'],
  ['a page whose name ends in .md.md', 'beta.md.md', null, '#/beta.md.md'],
  ['a folder', 'docs', null, '#/docs/'],
  ['a page that is not there yet', 'docs/Brand New', null, '#/docs/Brand%20New.md'],
])('the address of %s is found from the list of pages', (_what, documentPath, anchor, address) => {
  listDocuments('docs/guide.mdx', 'beta.md.md');
  expect(toInternalHashHref({ documentPath, anchor })).toBe(address);
});

test.each([
  ['#/notes/index.md', 'notes/index.md'],
  ['#/beta.md.md', 'beta.md.md'],
  ['#/notes/index', ''],
  ['#/__skill__/global/demo', '__skill__/global/demo'],
  [
    hashFromSkillFile({ scope: 'global', name: 'demo', host: 'codex', path: 'SKILL.md' }),
    '__skill__/global/demo@codex/SKILL.md',
  ],
  ['#/a%ZZ/page', ''],
])('a link at %s is written on "%s"', (address, page) => {
  listDocuments('notes/index.md', 'beta.md.md');
  expect(currentLinkSourcePath(address)).toBe(page);
});

const STUDIO = '#/__skills__/.claude/skills/x/SKILL.md';

test.each([
  ['an open attachment', '#/__asset__/img/x.png', './b.md', 'img/b.md'],
  [
    'an open file of a skill',
    '#/__skill-file__/global/trip-log/references/a.md',
    './b.mdx',
    '__skill__/global/trip-log/references/b.mdx',
  ],
  ['a skill in the Studio', STUDIO, './references/a.md', '.claude/skills/x/references/a.md'],
  ['an address that cannot be read', '#/a%ZZ/page', './b.md', 'b.md'],
])('a link on %s leads to the page beside it', (_where, address, href, documentPath) => {
  expect(classifyCurrentMarkdownHref(href, address)).toEqual({
    kind: 'doc',
    documentPath,
    anchor: null,
  });
});

test.each([
  ['an open attachment', '#/__asset__/img/x.png', 'img/b.md', './b.md'],
  ['a skill in the Studio', STUDIO, '.claude/skills/x/references/a.mdx', './references/a.mdx'],
  ['an address that cannot be read', '#/notes/%E0%A4%A', 'notes/b.md', './notes/b.md'],
])('a page picked for a link on %s is written from there', (_where, address, picked, href) => {
  expect(buildCurrentRelativeMarkdownHref(picked, null, address)).toBe(href);
});

test('a page picked for a link is the page the link then leads to', () => {
  listDocuments('notes/index.md', 'notes/Agent Memory.mdx');
  const href = buildCurrentRelativeMarkdownHref('notes/Agent Memory.mdx', null, '#/notes/index.md');
  expect(href).toBe('./Agent%20Memory.mdx');
  expect(addressOf(href, 'notes/index.md')).toBe('#/notes/Agent%20Memory.mdx');
});

function addressOf(href: string, from: string): string | null {
  const target = classifyMarkdownHref(href, from);
  if (target?.kind !== 'doc') return expect.unreachable(`${href} is not a link to a page`);
  return toMarkdownTargetHashHref(target);
}

describe('a link to a section', () => {
  test('finds its page whatever the case, and keeps an encoded name as it is', () => {
    listDocuments('notes/Roadmap.md');
    expect(addressOf('roadmap.md#launch%20steps', 'notes/today.md')).toBe(
      '#/notes/Roadmap.md#launch%20steps',
    );
  });

  test('goes to the section of the other page', () => {
    listDocuments('p.mdx', 'q.md');
    showWindow('/#/q.md');
    navigateToMarkdownTarget({ kind: 'doc', documentPath: 'p.mdx', anchor: 'my%20heading' });
    expect(pageHistory.location.hash).toBe('#/p.mdx#my%20heading');
  });

  test.each([
    ['a page', '#/docs/guide.md', '#/docs/guide.md#my%20heading'],
    ['a skill in the Studio', STUDIO, `${STUDIO}#my%20heading`],
    ['an attachment, which has no sections', '#/__asset__/img/x.png', '#/__asset__/img/x.png'],
  ])('of the same page stays on %s', (_where, address, after) => {
    showWindow(`/${address}`);
    navigateToMarkdownTarget({ kind: 'anchor', anchor: 'my%20heading' }, address);
    expect(pageHistory.location.hash).toBe(after);
  });

  test('of the open page is reached before the list of files has loaded', () => {
    showWindow('/#/docs/guide.md');
    navigateToSection('install', 'docs/guide.md');
    expect(pageHistory.location.hash).toBe('#/docs/guide.md#install');
  });

  test('that is open already asks the page to scroll there again', () => {
    const open = '#/docs/guide.md#install';
    const { shown } = showWindow(`/${open}`);
    const asked = vi.spyOn(shown, 'dispatchEvent');
    listDocuments('docs/guide.md');
    navigateToMarkdownTarget({ kind: 'anchor', anchor: 'install' }, open);
    navigateToMarkdownTarget({ kind: 'doc', documentPath: 'docs/guide.md', anchor: 'install' });
    expect(asked.mock.calls.map(([event]) => event.type)).toEqual([
      REPEAT_ANCHOR_NAV_EVENT,
      REPEAT_ANCHOR_NAV_EVENT,
    ]);
    expect(pageHistory.location.hash).toBe(open);
  });
});
