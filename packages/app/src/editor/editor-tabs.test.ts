import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { hashFromSkillPreview, skillPreviewFromHash } from '@/lib/doc-hash';
import { documentIndexOf } from './document-index';
import { NO_RECORDED_TAB_IDS } from './editor-panes';
import {
  assetTabId,
  createEditorTabSessionState,
  docTabId,
  documentPathForTabId,
  filterClosableTabIds,
  findLocalSkillPreviewTabId,
  folderTabId,
  getDocumentTabExtensionDisambiguations,
  getDocumentTabFolderHints,
  keyWorkspace,
  listedDocumentForFilePath,
  parseEditorTabId,
  parseEditorTabSessionState,
  readEditorTabSession,
  reconcileTabWithKnownTargets,
  reconcileVisibleTabOrder,
  remapOpenTabs,
  shouldPersistTabSession,
  showsSkillChrome,
  skillFileTabId,
  skillPreviewTabId,
  staleLocalSkillPreviewTwins,
  storedFilePreviewForAddress,
  tabIdForNavigationTarget,
  tabParts,
} from './editor-tabs';

type KnownTargets = Parameters<typeof reconcileTabWithKnownTargets>[1];

function reconcileEachTab(tabs: readonly string[], targets: Partial<KnownTargets>): string[] {
  const listing = {
    pages: new Set<string>(),
    folderPaths: new Set<string>(),
    assetPaths: new Set<string>(),
    ...targets,
  };
  return tabs.flatMap((tabId) => reconcileTabWithKnownTargets(tabId, listing) ?? []);
}

const SKILL_FILE_TAB = skillFileTabId({ scope: 'project', name: 'triage', path: 'run.sh' });
const SKILL_PREVIEW_TAB = skillPreviewTabId({
  flavor: 'explore',
  source: 'acme/skills',
  name: 'release-notes',
  subtitle: 'acme/skills',
  level: 'project',
});

type RenamePairs = readonly (readonly [from: string, to: string])[];
interface Renames {
  readonly pages?: RenamePairs;
  readonly folders?: RenamePairs;
  readonly assets?: RenamePairs;
}

function persistedWorkspace(
  openTabs: string[],
  pinnedTabIds: string[],
  activeTabId: string | null,
) {
  return {
    panes: [
      {
        id: 'pane-main',
        openTabs,
        pinnedTabIds,
        activeTabId,
        size: 100,
      },
    ],
    focusedPaneId: 'pane-main',
  };
}

function editorWorkspace(openTabs: string[], pinnedTabIds: string[], activeTabId: string | null) {
  return {
    panes: [
      {
        ...persistedWorkspace(openTabs, pinnedTabIds, activeTabId).panes[0],
        previewTabId: null,
        newTabIds: [],
        activeNewTabId: null,
        activeTarget: null,
      },
    ],
    focusedPaneId: 'pane-main',
  };
}

describe('editor tab state', () => {
  test('filters close batches so pinned tabs survive close-all and close-others actions', () => {
    expect(filterClosableTabIds(['a', 'b', 'c', 'b'], ['b'])).toEqual(['a', 'c']);
  });

  test('derives tab ids for document, folder, and asset navigation targets', () => {
    expect(tabIdForNavigationTarget({ kind: 'doc', documentPath: 'docs/a' })).toBe(
      docTabId('docs/a'),
    );
    expect(
      tabIdForNavigationTarget({
        kind: 'folder',
        folderPath: 'docs',
      }),
    ).toBe(folderTabId('docs'));
    expect(
      tabIdForNavigationTarget({
        kind: 'asset',
        assetPath: 'docs/photo.png',
      }),
    ).toBe(assetTabId('docs/photo.png'));
    expect(tabIdForNavigationTarget({ kind: 'skills', target: 'skills' })).toBeNull();
  });

  test('parses tab ids back to their navigation payload', () => {
    expect(parseEditorTabId(docTabId('docs/a'))).toEqual({ kind: 'doc', documentPath: 'docs/a' });
    expect(parseEditorTabId(folderTabId('docs'))).toEqual({
      kind: 'folder',
      folderPath: 'docs',
    });
    expect(parseEditorTabId(assetTabId('docs/photo.png'))).toEqual({
      kind: 'asset',
      assetPath: 'docs/photo.png',
    });
    expect(parseEditorTabId(folderTabId(''))).toEqual({ kind: 'folder', folderPath: '' });
    expect(documentPathForTabId(folderTabId('docs'))).toBeNull();
    expect(documentPathForTabId(assetTabId('docs/photo.png'))).toBeNull();
    expect(parseEditorTabId('skills:hub')).toEqual({ kind: 'doc', documentPath: 'skills:hub' });
  });

  test('round-trips a skill-file tab id (scope / name / nested path)', () => {
    const tabId = skillFileTabId({ scope: 'global', name: 'trip-log', path: 'references/x.md' });
    expect(parseEditorTabId(tabId)).toEqual({
      kind: 'skill-file',
      scope: 'global',
      name: 'trip-log',
      path: 'references/x.md',
    });
    expect(documentPathForTabId(tabId)).toBeNull();
  });

  test('a skill-file tab id with an unknown scope is not parsed as a skill-file', () => {
    const bogus = `\u0000skill-file:personal/trip-log/references/x.md`;
    expect(parseEditorTabId(bogus).kind).toBe('doc');
  });

  test('reconcileVisibleTabOrder preserves interleaved blank-tab positions', () => {
    expect(
      reconcileVisibleTabOrder(['doc-a', 'new-tab:1', 'doc-b'], ['doc-a', 'doc-b'], ['new-tab:1']),
    ).toEqual(['doc-a', 'new-tab:1', 'doc-b']);
  });

  test('reconcileVisibleTabOrder appends newly-created ids and drops stale ids', () => {
    expect(
      reconcileVisibleTabOrder(
        ['stale-doc', 'doc-a', 'new-tab:1', 'stale-new'],
        ['doc-a', 'doc-b'],
        ['new-tab:1', 'new-tab:2'],
      ),
    ).toEqual(['doc-a', 'new-tab:1', 'doc-b', 'new-tab:2']);
  });

  test.each<{ rule: string; tabs: string[]; listing: Partial<KnownTargets>; open: string[] }>([
    {
      rule: 'closes a page and a folder the listing no longer has',
      tabs: ['docs/a', folderTabId('hello'), folderTabId('hello2'), 'missing'],
      listing: { pages: new Set(['docs/a']), folderPaths: new Set(['hello']) },
      open: ['docs/a', folderTabId('hello')],
    },
    {
      rule: 'keeps the folder on screen, and only it, before the listing has it',
      tabs: [folderTabId('hello'), folderTabId('old-folder')],
      listing: { keepFolderPaths: new Set(['hello']) },
      open: [folderTabId('hello')],
    },
    {
      rule: 'keeps a skill whose page left the listing, but not a file of its bundle or a look-alike',
      tabs: [
        '.claude/skills/demo/SKILL.md',
        '.claude/skills/demo/references/notes',
        'plugins/ok/skills/demo/SKILL',
      ],
      listing: {},
      open: ['.claude/skills/demo/SKILL.md'],
    },
    {
      rule: 'keeps a skill file and a skill preview, which no listing names',
      tabs: [SKILL_FILE_TAB, SKILL_PREVIEW_TAB, 'gone'],
      listing: {},
      open: [SKILL_FILE_TAB, SKILL_PREVIEW_TAB],
    },
    {
      rule: 'keeps the page being drafted before it is listed',
      tabs: ['docs/a', 'Untitled', 'deleted'],
      listing: { pages: new Set(['docs/a']), keepMissingPath: 'Untitled' },
      open: ['docs/a', 'Untitled'],
    },
    {
      rule: 'keeps the page the address names before it is listed',
      tabs: ['event_watcher', 'old-doc'],
      listing: { keepHashPath: 'event_watcher' },
      open: ['event_watcher'],
    },
    {
      rule: 'closes an asset the listing no longer has, and keeps one listed as an asset or a file',
      tabs: [assetTabId('photo.png'), assetTabId('LICENSE'), assetTabId('deleted.png')],
      listing: { assetPaths: new Set(['photo.png']), filePaths: new Set(['LICENSE']) },
      open: [assetTabId('photo.png'), assetTabId('LICENSE')],
    },
    {
      rule: 'turns a file tab into the document tab once the path is listed as a document',
      tabs: ['docs/a', assetTabId('settings.json')],
      listing: { pages: new Set(['docs/a', 'settings.json']) },
      open: ['docs/a', docTabId('settings.json')],
    },
    {
      rule: 'keeps the file tab of a path listed both as a file and as a document',
      tabs: [assetTabId('settings.json')],
      listing: { pages: new Set(['settings.json']), filePaths: new Set(['settings.json']) },
      open: [assetTabId('settings.json')],
    },
    {
      rule: 'does not take a page for another whose name differs only by its extension',
      tabs: [docTabId('notes.md'), docTabId('notes'), assetTabId('notes.md')],
      listing: { pages: new Set(['notes']) },
      open: ['notes'],
    },
    {
      rule: 'keeps both pages of a same-stem pair, and not the bare stem',
      tabs: [docTabId('foo.md'), docTabId('foo.mdx'), docTabId('foo')],
      listing: { pages: new Set(['foo.md', 'foo.mdx']) },
      open: ['foo.md', 'foo.mdx'],
    },
  ])('a new listing $rule', ({ tabs, listing, open }) => {
    expect(reconcileEachTab(tabs, listing)).toEqual(open);
  });

  test('listedDocumentForFilePath names the document only when no asset or file row claims the path', () => {
    const targets = {
      pages: new Set(['settings.json', 'both.json', 'docs/a']),
      assetPaths: new Set(['docs/photo.png']),
      filePaths: new Set(['both.json']),
    };
    expect(listedDocumentForFilePath('settings.json', targets)).toBe('settings.json');
    expect(listedDocumentForFilePath('both.json', targets)).toBeUndefined();
    expect(listedDocumentForFilePath('docs/photo.png', targets)).toBeUndefined();
    expect(listedDocumentForFilePath('missing.json', targets)).toBeUndefined();
  });

  test.each<{ rule: string; tabs: string[]; renames: Renames; open: string[] }>([
    {
      rule: 'a renamed page keeps its place, beside a tab that is not a file yet',
      tabs: ['foo.md', 'new-tab:1', 'bar.md', 'baz.md'],
      renames: {
        pages: [
          ['foo.md', 'bazz.md'],
          ['baz.md', 'z.md'],
        ],
      },
      open: ['bazz.md', 'new-tab:1', 'bar.md', 'z.md'],
    },
    {
      rule: 'a page renamed onto an open one becomes one tab',
      tabs: ['docs/a.md', 'docs/b.md', 'other.md'],
      renames: { pages: [['docs/b.md', 'other.md']] },
      open: ['docs/a.md', 'other.md'],
    },
    {
      rule: 'a renamed folder takes its folders, files and pages along',
      tabs: [
        folderTabId('docs'),
        folderTabId('docs/guides'),
        assetTabId('docs/guides/photo.png'),
        'docs/guides/a.md',
        folderTabId('docs-old'),
      ],
      renames: { pages: [['docs/guides/a.md', 'notes/guides/a.md']], folders: [['docs', 'notes']] },
      open: [
        folderTabId('notes'),
        folderTabId('notes/guides'),
        assetTabId('notes/guides/photo.png'),
        'notes/guides/a.md',
        folderTabId('docs-old'),
      ],
    },
    {
      rule: 'a renamed asset stays an asset tab',
      tabs: [assetTabId('docs/photo.png'), 'docs/a'],
      renames: { assets: [['docs/photo.png', 'assets/hero.png']] },
      open: [assetTabId('assets/hero.png'), 'docs/a'],
    },
    {
      rule: 'a page renamed to a plain file, and a file renamed to a page, change their kind of tab',
      tabs: ['docs/a.md', assetTabId('docs/b.txt'), 'docs/c.md'],
      renames: {
        assets: [
          ['docs/a.md', 'docs/a.txt'],
          ['docs/b.txt', 'docs/b.md'],
        ],
      },
      open: [assetTabId('docs/a.txt'), 'docs/b.md', 'docs/c.md'],
    },
    { rule: 'nothing renamed changes nothing', tabs: ['a.md'], renames: {}, open: ['a.md'] },
  ])('after a rename, $rule', ({ tabs, renames, open }) => {
    const mapped = (pairs: Renames['pages'] = []) =>
      pairs.map(([fromPath, toPath]) => ({ fromPath, toPath }));
    expect(
      remapOpenTabs(tabs, mapped(renames.pages), mapped(renames.folders), mapped(renames.assets)),
    ).toEqual(open);
  });

  test('parseEditorTabSessionState falls back when the active tab is not open', () => {
    expect(
      parseEditorTabSessionState({
        ...persistedWorkspace(['a', 'b'], [], 'missing'),
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: '2026-05-06T00:00:00Z',
      ...persistedWorkspace(['a', 'b'], [], 'a'),
    });
  });

  test('parseEditorTabSessionState preserves all persisted pane tabs', () => {
    expect(
      parseEditorTabSessionState({
        ...persistedWorkspace(['pinned', 'a', 'b', 'c'], ['pinned'], 'c'),
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: '2026-05-06T00:00:00Z',
      ...persistedWorkspace(['pinned', 'a', 'b', 'c'], ['pinned'], 'c'),
    });
  });

  test('parseEditorTabSessionState ignores flat legacy session fields', () => {
    expect(
      parseEditorTabSessionState({
        openTabs: ['a', 'b'],
        pinnedTabIds: ['a'],
        activePath: 'b',
        activeTabId: 'b',
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: null,
      ...persistedWorkspace([], [], null),
    });
  });

  test('parseEditorTabSessionState drops legacy occurrence ids without transforming them', () => {
    expect(
      parseEditorTabSessionState({
        panes: [
          {
            id: 'pane-a',
            openTabs: ['docs/a', 'docs/a\u0000doc-tab:1', 'docs/b'],
            pinnedTabIds: ['docs/a'],
            activeTabId: 'docs/a',
            size: 1,
          },
          {
            id: 'pane-b',
            openTabs: ['docs/b\u0000doc-tab:1', 'docs/c'],
            pinnedTabIds: ['docs/b\u0000doc-tab:1', 'docs/c'],
            activeTabId: 'docs/c',
            size: 1,
          },
        ],
        focusedPaneId: 'pane-b',
        updatedAt: '2026-05-06T00:00:00Z',
      }),
    ).toEqual({
      updatedAt: '2026-05-06T00:00:00Z',
      panes: [
        {
          id: 'pane-a',
          openTabs: ['docs/a', 'docs/b'],
          pinnedTabIds: ['docs/a'],
          activeTabId: 'docs/a',
          size: 50,
        },
        {
          id: 'pane-b',
          openTabs: ['docs/c'],
          pinnedTabIds: ['docs/c'],
          activeTabId: 'docs/c',
          size: 50,
        },
      ],
      focusedPaneId: 'pane-b',
    });
  });

  test('createEditorTabSessionState timestamps serializable state', () => {
    const state = createEditorTabSessionState(
      editorWorkspace(['a', 'b'], ['a'], 'b'),
      NO_RECORDED_TAB_IDS,
      () => new Date('2026-05-06T00:00:00Z'),
    );
    expect(state).toEqual({
      updatedAt: '2026-05-06T00:00:00.000Z',
      ...persistedWorkspace(['a', 'b'], ['a'], 'b'),
    });
  });

  test('createEditorTabSessionState saves the listed path of the active page, and reading keeps it', () => {
    const listed = new Map([['b', storedDocumentPath('b.md.md')]]);
    const state = createEditorTabSessionState(
      editorWorkspace(['a', 'b'], [], 'b'),
      NO_RECORDED_TAB_IDS,
      () => new Date('2026-05-06T00:00:00Z'),
      (documentPath) => listed.get(documentPath),
    );
    expect(state.activeDocumentPath).toBe('b.md.md');
    expect(parseEditorTabSessionState(JSON.parse(JSON.stringify(state))).activeDocumentPath).toBe(
      'b.md.md',
    );
    expect(
      createEditorTabSessionState(
        editorWorkspace(['a', 'b'], [], 'a'),
        NO_RECORDED_TAB_IDS,
        () => new Date('2026-05-06T00:00:00Z'),
        (documentPath) => listed.get(documentPath),
      ),
    ).not.toHaveProperty('activeDocumentPath');
  });
});

describe('reconcileTabWithKnownTargets and a document tab on a file the listing stores', () => {
  const localTreeListing = {
    pages: new Set(['alpha', 'gamma', 'raw.txt']),
    folderPaths: new Set<string>(),
    assetPaths: new Set(['latin1.txt', 'photo.png']),
    filePaths: new Set<string>(),
    keepHashPath: 'alpha',
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a local host keeps a background document tab on a text file the listing stores', () => {
    expect(reconcileTabWithKnownTargets(docTabId('latin1.txt'), localTreeListing)).toBe(
      docTabId('latin1.txt'),
    );
  });

  test('a local host keeps a background document tab on a text file the listing lists as a document', () => {
    expect(reconcileTabWithKnownTargets(docTabId('raw.txt'), localTreeListing)).toBe(
      docTabId('raw.txt'),
    );
  });

  test('a local host still drops a document tab on a stored file that is not a text document', () => {
    expect(reconcileTabWithKnownTargets(docTabId('photo.png'), localTreeListing)).toBeNull();
  });

  test('a local host still drops a background document tab on a text file the listing no longer has', () => {
    expect(reconcileTabWithKnownTargets(docTabId('removed.txt'), localTreeListing)).toBeNull();
  });

  test('a cloud host does not keep a document tab on a file its catalog stores', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(reconcileTabWithKnownTargets(docTabId('latin1.txt'), localTreeListing)).not.toBe(
      docTabId('latin1.txt'),
    );
  });
});

describe('storedFilePreviewForAddress', () => {
  const at = storedDocumentPath;
  const indexOf = (documents: Readonly<Record<string, string>>) =>
    documentIndexOf(new Set(Object.values(documents).map(at)), true);
  const listing = {
    index: indexOf({
      'notes.md': 'notes.md',
      'shared.svg': 'shared.svg',
      'latin1.txt': 'latin1.txt',
      'arch.svg': 'arch.svg',
    }),
    pages: new Set(['notes.md', 'shared.svg']),
    assetPaths: new Set(['arch.svg', 'docs/flow.svg', 'photo.png', 'latin1.txt', 'shared.svg']),
    filePaths: new Set(['assets/logo.svg']),
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('a local host opens the preview of a listed file it does not open as a document', () => {
    expect(storedFilePreviewForAddress(at('arch.svg'), listing)).toBe('arch.svg');
    expect(storedFilePreviewForAddress(at('docs/flow.svg'), listing)).toBe('docs/flow.svg');
    expect(storedFilePreviewForAddress(at('photo.png'), listing)).toBe('photo.png');
    expect(storedFilePreviewForAddress(at('assets/logo.svg'), listing)).toBe('assets/logo.svg');
  });

  test('a local host keeps an address that names a listed text file, a page, or nothing listed', () => {
    expect(storedFilePreviewForAddress(at('latin1.txt'), listing)).toBeUndefined();
    expect(storedFilePreviewForAddress(at('shared.svg'), listing)).toBeUndefined();
    expect(storedFilePreviewForAddress(at('notes.md'), listing)).toBeUndefined();
    expect(storedFilePreviewForAddress(at('ghost.svg'), listing)).toBeUndefined();
  });

  test('a cloud host opens the preview of every listed stored file, text-named or not', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(storedFilePreviewForAddress(at('latin1.txt'), listing)).toBe('latin1.txt');
    expect(storedFilePreviewForAddress(at('arch.svg'), listing)).toBe('arch.svg');
  });

  test('a cloud host keeps an address a document at that path owns, and one that names nothing listed', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(
      storedFilePreviewForAddress(at('src/a.ts'), {
        index: indexOf({ 'notes.md': 'notes.md' }),
        pages: new Set(['notes.md']),
        assetPaths: new Set(['src/a.ts']),
      }),
    ).toBe('src/a.ts');
    expect(
      storedFilePreviewForAddress(at('src/a.ts'), {
        index: indexOf({ 'src/a.ts': 'src/a.ts' }),
        pages: new Set(['src/a.ts']),
        assetPaths: new Set(['src/a.ts']),
      }),
    ).toBeUndefined();
    expect(
      storedFilePreviewForAddress(at('notes.md'), {
        index: indexOf({ 'notes.md': 'notes.md' }),
        pages: new Set(['notes.md']),
        assetPaths: new Set(['notes.md']),
      }),
    ).toBeUndefined();
    expect(
      storedFilePreviewForAddress(at('big.md'), {
        index: indexOf({}),
        pages: new Set(),
        assetPaths: new Set(['big.md']),
      }),
    ).toBe('big.md');
    expect(
      storedFilePreviewForAddress(at('src/b.ts'), {
        index: indexOf({}),
        pages: new Set(),
        assetPaths: new Set(['src/a.ts']),
      }),
    ).toBeUndefined();
  });

  test('a stored file at the bare name of a page is still previewed, since the page lives at another path', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    expect(
      storedFilePreviewForAddress(at('notes'), {
        index: indexOf({ 'notes.md': 'notes.md' }),
        pages: new Set(['notes.md']),
        assetPaths: new Set(['notes']),
      }),
    ).toBe('notes');
  });
});

describe('preview-tab integration', () => {
  const open = {
    detected: { flavor: 'detected', name: '1on1', subtitle: 'claude', level: 'project' },
    builtin: { flavor: 'builtin', name: 'openknowledge', subtitle: '', level: 'global' },
    explore: {
      flavor: 'explore',
      name: 'find-skills',
      subtitle: 'vercel-labs/skills',
      level: 'project',
    },
  } as const;
  const tabs = [
    skillPreviewTabId({ ...open.detected, source: '/cache/eng/1.2.679/skills/1on1' }),
    skillPreviewTabId({ ...open.detected, source: '/cache/eng/1.2.680/skills/1on1' }),
    skillPreviewTabId({ ...open.builtin, source: '/old/path/skills/openknowledge' }),
    skillPreviewTabId({ ...open.explore, source: 'vercel-labs/skills' }),
  ];

  test.each([
    { asked: 'an installed skill, whatever version it came from', skill: open.detected, tab: 0 },
    { asked: 'a built-in skill whose folder moved', skill: open.builtin, tab: 2 },
    {
      asked: 'another installed skill of the same agent',
      skill: { ...open.detected, name: 'standup' },
      tab: undefined,
    },
    {
      asked: 'the same name built in',
      skill: { ...open.detected, flavor: 'builtin' },
      tab: undefined,
    },
    {
      asked: 'the same name at another level',
      skill: { ...open.detected, level: 'global' },
      tab: undefined,
    },
    {
      asked: 'the same name for another agent',
      skill: { ...open.detected, subtitle: '.agents' },
      tab: undefined,
    },
    {
      asked: 'the installed copy of a skill open from a repository',
      skill: { ...open.explore, flavor: 'detected' },
      tab: undefined,
    },
    {
      asked: 'the built-in copy of a skill open from a repository',
      skill: { ...open.explore, flavor: 'builtin' },
      tab: undefined,
    },
  ] as const)('a preview already open is reused for $asked: $tab', ({ skill, tab }) => {
    expect(new Set(tabs).size).toBe(tabs.length);
    expect(
      findLocalSkillPreviewTabId(tabs, skill.flavor, skill.name, skill.subtitle, skill.level),
    ).toBe(tab === undefined ? null : tabs[tab]);
  });

  test('opening one version of an installed skill replaces the preview of another, and of nothing else', () => {
    expect(staleLocalSkillPreviewTwins(tabs, open.detected, tabs[1])).toEqual([tabs[0]]);
    expect(staleLocalSkillPreviewTwins(tabs, open.builtin, tabs[2])).toEqual([]);
    expect(staleLocalSkillPreviewTwins(tabs, open.explore, tabs[0])).toEqual([]);
  });

  test('session persistence waits after a failed empty restore but resumes after a tab opens', () => {
    expect(shouldPersistTabSession('unread', 0)).toBe(false);
    expect(shouldPersistTabSession('unread', 1)).toBe(true);
    expect(shouldPersistTabSession('applied', 0)).toBe(true);
  });

  test('a suppressed restore never persists, however many tabs the user opens', () => {
    expect(shouldPersistTabSession('suppressed', 0)).toBe(false);
    expect(shouldPersistTabSession('suppressed', 1)).toBe(false);
    expect(shouldPersistTabSession('suppressed', 12)).toBe(false);
  });
});

describe('tabParts', () => {
  test.each([
    ['docs/guides', '/', { prefix: 'docs/', baseName: 'guides', extension: '/', label: 'guides/' }],
    ['drafts', '/', { prefix: '', baseName: 'drafts', extension: '/', label: 'drafts/' }],
    [
      'images/cat.jpg',
      '',
      { prefix: 'images/', baseName: 'cat.jpg', extension: '', label: 'cat.jpg' },
    ],
    [
      'meetings/2026/q1/notes.md',
      '.md',
      { prefix: 'meetings/2026/q1/', baseName: 'notes', extension: '.md', label: 'notes.md' },
    ],
    ['guide.mdx', '.mdx', { prefix: '', baseName: 'guide', extension: '.mdx', label: 'guide.mdx' }],
    [
      'notes.ts.md',
      '.md',
      { prefix: '', baseName: 'notes.ts', extension: '.md', label: 'notes.ts.md' },
    ],
  ])('%s opened as %j', (path, extension, parts) => {
    expect(tabParts(path, extension)).toEqual(parts);
  });
});

describe('skill chrome on a document tab', () => {
  test('a project skill document shows skill chrome only in the Studio view', () => {
    expect(showsSkillChrome('.claude/skills/tdd/SKILL', true)).toBe(true);
    expect(showsSkillChrome('.claude/skills/tdd/SKILL', false)).toBe(false);
    expect(showsSkillChrome('.claude/skills/tdd/references/mocking', false)).toBe(false);
  });

  test('a Global skill document always shows skill chrome', () => {
    expect(showsSkillChrome('__skill__/global/tdd', false)).toBe(true);
  });

  test('template content documents never show skill chrome', () => {
    for (const doc of [
      '.openknowledge/templates/daily',
      'docs/.openknowledge/templates/note',
      'a/b/.openknowledge/templates/x',
    ])
      expect(showsSkillChrome(doc, false)).toBe(false);
  });
});
test('a global-level skill-preview tab id round-trips its level through the hash', () => {
  const tabId = skillPreviewTabId({
    flavor: 'detected',
    source: '/cache/eng/1.2.725/skills/ai-sdk',
    name: 'ai-sdk',
    subtitle: 'claude',
    level: 'global',
  });
  const tab = parseEditorTabId(tabId);
  if (tab.kind !== 'skill-preview') throw new Error('expected skill-preview');
  expect(tab.level).toBe('global');
  const hash = hashFromSkillPreview({
    flavor: tab.flavor,
    source: tab.source,
    name: tab.name,
    subtitle: tab.subtitle,
    level: tab.level,
  });
  expect(skillPreviewFromHash(hash)?.level).toBe('global');
});

describe('persisted tab ids are repaired on read', () => {
  const session = (
    openTabs: string[],
    extras: { pinnedTabIds?: string[]; activeTabId?: string } = {},
  ) => ({
    panes: [
      {
        id: 'pane-main',
        openTabs,
        pinnedTabIds: extras.pinnedTabIds ?? [],
        activeTabId: extras.activeTabId ?? openTabs[0],
        size: 100,
      },
    ],
    focusedPaneId: 'pane-main',
  });

  test.each([
    { saved: 'a page', tabs: ['specs/demo/SPEC.md'] },
    { saved: 'a name that is only an extension', tabs: ['notes/.mdx', '.md'] },
    { saved: 'a name with two extensions', tabs: ['notes/idea.md.mdx'] },
    { saved: 'two pages under one stem', tabs: ['notes/foo.md', 'notes/foo.mdx'] },
    { saved: 'a skill reference', tabs: ['__skill__/global/my-skill/references/guide.md'] },
    { saved: 'the system document', tabs: ['__system__'] },
    {
      saved: 'a folder and an asset',
      tabs: [folderTabId('specs/demo'), assetTabId('.openknowledge/local/notes.md')],
    },
  ])('$saved keeps its name', ({ tabs }) => {
    const state = parseEditorTabSessionState(session(tabs, { activeTabId: tabs.at(-1) }));
    expect(state.panes[0].openTabs).toEqual(tabs);
    expect(state.panes[0].activeTabId).toBe(tabs.at(-1));
  });

  test('a page and a document named with its extension stay two tabs', () => {
    const state = parseEditorTabSessionState(
      session(['specs/demo/SPEC', 'specs/demo/SPEC.md'], {
        pinnedTabIds: ['specs/demo/SPEC.md'],
        activeTabId: 'specs/demo/SPEC.md',
      }),
    );
    expect(state.panes[0].openTabs).toEqual(['specs/demo/SPEC', 'specs/demo/SPEC.md']);
    expect(state.panes[0].pinnedTabIds).toEqual(['specs/demo/SPEC.md']);
    expect(state.panes[0].activeTabId).toBe('specs/demo/SPEC.md');
  });

  test('an Excalidraw board saved as an asset tab restores as the board tab', () => {
    const board = 'fishing-log/assets/2026-08/test2.Excalidraw';
    const state = parseEditorTabSessionState(
      session([assetTabId(board)], { activeTabId: assetTabId(board) }),
    );
    expect(state.panes[0].openTabs).toEqual([board]);
    expect(state.panes[0].activeTabId).toBe(board);
  });

  test('on the cloud an Excalidraw board saved as an asset tab restores as its stored file tab', () => {
    vi.stubGlobal('window', { location: { pathname: '/projects/p1/' } });
    try {
      const board = 'boards/plan.excalidraw';
      const state = parseEditorTabSessionState(
        session([assetTabId(board)], { activeTabId: assetTabId(board) }),
      );
      expect(state.panes[0].openTabs).toEqual([assetTabId(board)]);
      expect(state.panes[0].activeTabId).toBe(assetTabId(board));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('a board saved as both an asset tab and a board tab restores as one tab', () => {
    const state = parseEditorTabSessionState(
      session([assetTabId('board.excalidraw'), 'board.excalidraw'], {
        pinnedTabIds: [assetTabId('board.excalidraw')],
        activeTabId: assetTabId('board.excalidraw'),
      }),
    );
    expect(state.panes[0].openTabs).toEqual(['board.excalidraw']);
    expect(state.panes[0].pinnedTabIds).toEqual(['board.excalidraw']);
    expect(state.panes[0].activeTabId).toBe('board.excalidraw');
  });

  test('the local-storage read path repairs a board saved as an asset tab and keeps doc names', () => {
    const item = {
      read: () => JSON.stringify(session(['specs/demo/SPEC.md', assetTabId('board.excalidraw')])),
      write: () => true,
      remove: () => true,
      watch: () => () => {},
    };
    expect(readEditorTabSession(item).panes[0].openTabs).toEqual([
      'specs/demo/SPEC.md',
      'board.excalidraw',
    ]);
  });

  test('a tab whose stem is another open tab file name shows its extension', () => {
    const panes = [{ openTabs: ['notes/plan.md', 'notes/plan.mdx', 'notes/plan.md.md'] }];
    expect([...getDocumentTabExtensionDisambiguations(panes, new Set())].sort()).toEqual([
      'notes/plan.md',
      'notes/plan.md.md',
      'notes/plan.mdx',
    ]);
  });

  test('a tab whose expanded file name matches a tab in another folder gets a folder hint', () => {
    const panes = [{ openTabs: ['a/plan.md', 'a/plan.md.md', 'b/plan.md.md.md'] }];
    const hints = getDocumentTabFolderHints(panes, new Set());
    expect(hints.get('a/plan.md.md')).toBe('a');
    expect(hints.get('b/plan.md.md.md')).toBe('b');
  });

  test('a tab in two label groups keeps the hint that tells it apart in both', () => {
    const panes = [
      {
        openTabs: ['shared/plan.md.md', 'x/shared/plan.md', 'x/shared/plan.mdx', 'z/other/plan.md'],
      },
    ];
    const hints = getDocumentTabFolderHints(panes, new Set());
    expect(hints.get('x/shared/plan.md')).toBe('x/shared');
    expect(hints.get('shared/plan.md.md')).not.toBe(hints.get('x/shared/plan.md'));
  });

  test('same-folder tabs differing only by extension disambiguate by extension without redundant folder hints', () => {
    const panes = [{ openTabs: ['notes/plan.md', 'notes/plan.mdx'] }];
    expect([...getDocumentTabExtensionDisambiguations(panes, new Set())].sort()).toEqual([
      'notes/plan.md',
      'notes/plan.mdx',
    ]);
    expect(getDocumentTabFolderHints(panes, new Set()).size).toBe(0);

    const mixed = [{ openTabs: ['notes/plan.md', 'notes/plan.mdx', 'archive/plan.md'] }];
    expect([...getDocumentTabExtensionDisambiguations(mixed, new Set())].sort()).toEqual([
      'notes/plan.md',
      'notes/plan.mdx',
    ]);
    expect(getDocumentTabFolderHints(mixed, new Set())).toEqual(
      new Map([
        ['notes/plan.md', 'notes'],
        ['notes/plan.mdx', 'notes'],
        ['archive/plan.md', 'archive'],
      ]),
    );
  });
});

test('a folder that is open in two panes keeps its tabs mounted from one change to the next', () => {
  const folder = folderTabId('team');
  const pane = (id: string) => ({
    id,
    openTabs: [folder],
    pinnedTabIds: [],
    newTabIds: [],
    activeTabId: folder,
    activeNewTabId: null,
    previewTabId: null,
    activeTarget: null,
    size: 50,
  });
  const workspace = { panes: [pane('left'), pane('right')], focusedPaneId: 'left' };
  const items = new Map([[folder, 'item:folder:1']]);
  const before = keyWorkspace(workspace, items);
  expect(keyWorkspace(workspace, items, undefined, before).mountKeys).toEqual(before.mountKeys);
});
