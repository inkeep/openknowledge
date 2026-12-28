import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test, vi } from 'vitest';
import { documentIndexOf, UNLISTED_DOCUMENT_INDEX } from '@/editor/document-index';
import {
  anchorFromHash,
  assetPathFromHash,
  clearHashWithoutNavigation,
  docPathFromHash,
  documentPathFromHash,
  encodeShareTargetForHash,
  encodeSkillPreviewSegments,
  hashAddressesPage,
  hashFromAssetPath,
  hashFromDocOrArtifactName,
  hashFromDocPath,
  hashFromFolderPath,
  hashFromListedDocOrNewPage,
  hashFromSkillFile,
  hashFromSkillPreview,
  hashFromStudioPath,
  hashFromThreadId,
  hashIfListed,
  hashNamesDocument,
  hashNamesDocumentOrFolder,
  isContentRootHash,
  isManagedHashHistoryState,
  isSameHash,
  markCurrentHashHistoryEntry,
  pageNameFromHash,
  pathOfPageToCreate,
  pushHashWithoutNavigation,
  readManagedHashHistoryEntry,
  type SkillFileHashTarget,
  type SkillPreviewHashTarget,
  selectedPathForSkillPreview,
  skillFileFromHash,
  skillPreviewFromHash,
  skillsFromHash,
  studioPathFromHash,
  threadIdFromHash,
} from './doc-hash';
import { skillLivePath } from './managed-artifact-doc-name';

const at = storedDocumentPath;
const listing = documentIndexOf(
  new Set(
    [
      'guides/setup.md',
      'notes/draft.mdx',
      'beta.md.md',
      'foo.md',
      'foo.mdx',
      'README',
      '.claude/skills/run tests/SKILL.md',
    ].map((path) => at(path)),
  ),
  true,
);

describe('docPathFromHash', () => {
  test.each([
    ['#/guides/setup.md', 'guides/setup.md'],
    ['#/My%20Notes/beta.md.md?branch=feature&foo=bar#heading', 'My Notes/beta.md.md'],
  ])('%s names the file %s, extension included', (hash, path) => {
    expect(docPathFromHash(hash)).toBe(path);
  });

  test.each([
    ['the brain itself', '#/'],
    ['a heading', '#heading'],
    ['a folder', '#/folder/sub/'],
    ['a malformed escape', '#/good%20segment/%ZZ/other'],
    ['a stored file under an escaped prefix', '#/%5F%5Fasset%5F%5F/x.png'],
    ['a file of a skill', '#/__skill-file__/global/x/scripts/run.sh'],
  ])('an address of %s names no file', (_what, hash) => {
    expect(docPathFromHash(hash)).toBeNull();
  });
});

describe('documentPathFromHash', () => {
  test('names the document listed at the exact path the address carries', () => {
    expect(documentPathFromHash('#/guides/setup.md', listing)).toBe('guides/setup.md');
    expect(documentPathFromHash('#/notes/draft.mdx#intro', listing)).toBe('notes/draft.mdx');
    expect(documentPathFromHash('#/beta.md.md', listing)).toBe('beta.md.md');
    expect(documentPathFromHash('#/README', listing)).toBe('README');
  });

  test('each file of a same-stem pair is its own document', () => {
    expect(documentPathFromHash('#/foo.md', listing)).toBe('foo.md');
    expect(documentPathFromHash('#/foo.mdx', listing)).toBe('foo.mdx');
  });

  test('an address without the extension, or with another one, names no document', () => {
    expect(documentPathFromHash('#/guides/setup', listing)).toBeNull();
    expect(documentPathFromHash('#/guides/setup.mdx', listing)).toBeNull();
    expect(documentPathFromHash('#/beta.md', listing)).toBeNull();
    expect(documentPathFromHash('#/README.md', listing)).toBeNull();
  });

  test('a path nothing lists names no document', () => {
    expect(documentPathFromHash('#/guides/setup.md', UNLISTED_DOCUMENT_INDEX)).toBeNull();
  });

  test('preserves trailing slash for folder intent', () => {
    expect(documentPathFromHash('#/folder/sub/', listing)).toBe('folder/sub/');
  });

  test('an address that names no page gives no document', () => {
    for (const hash of ['', '#/', '#heading', '#/bad%ZZpath'])
      expect(documentPathFromHash(hash, listing), hash).toBeNull();
  });
});

describe('hashNamesDocumentOrFolder', () => {
  test.each([
    '#/guides/setup.md',
    '#/notes/',
    '#/__skill__/global/run-tests',
    '#/__skills__/.claude/skills/triage/SKILL.md',
    '#/?thread=thread-1',
  ])('%s names a document or a folder', (hash) => {
    expect(hashNamesDocumentOrFolder(hash)).toBe(true);
  });

  test.each(['#/', '#/__skills__', '#/__asset__/x.png', '#/bad%ZZpath'])(
    '%j names neither',
    (hash) => {
      expect(hashNamesDocumentOrFolder(hash)).toBe(false);
    },
  );
});

describe('the Skills Studio address of a page', () => {
  const SKILL = '.claude/skills/run tests/SKILL.md';

  test('names the page under the skills route and reads back to it', () => {
    const hash = hashFromStudioPath(SKILL);
    expect(hash).toBe('#/__skills__/.claude/skills/run%20tests/SKILL.md');
    expect(studioPathFromHash(hash)).toBe(SKILL);
    expect(documentPathFromHash(hash, UNLISTED_DOCUMENT_INDEX)).toBe(SKILL);
  });

  test('is not the plain page address, and the plain address is not a Studio address', () => {
    const fileAddress = hashFromDocOrArtifactName(SKILL);
    expect(fileAddress).toBe('#/.claude/skills/run%20tests/SKILL.md');
    expect(isSameHash(hashFromStudioPath(SKILL), fileAddress)).toBe(false);
    expect(studioPathFromHash(fileAddress)).toBeNull();
  });

  test('names the same page the file address names, for an upload or a page load', () => {
    expect(pageNameFromHash(hashFromStudioPath(SKILL), UNLISTED_DOCUMENT_INDEX)).toBe(SKILL);
    expect(pageNameFromHash('#/.claude/skills/run%20tests/SKILL.md', listing)).toBe(SKILL);
    expect(pageNameFromHash('#/__skills__', listing)).toBeNull();
  });

  test('the bare skills route still opens the Files surface and names no page', () => {
    expect(skillsFromHash('#/__skills__')).toBe(true);
    expect(studioPathFromHash('#/__skills__')).toBeNull();
    expect(documentPathFromHash('#/__skills__', listing)).toBeNull();
    expect(skillsFromHash(hashFromStudioPath(SKILL))).toBe(false);
  });
});

describe('hashNamesDocument', () => {
  const PAGE = 'guides/setup.md';
  const SKILL = '.claude/skills/run tests/SKILL.md';
  const GLOBAL_SKILL = '__skill__/global/demo';

  test.each([
    { address: 'a page', hash: hashFromDocOrArtifactName(PAGE, 'intro'), documentPath: PAGE },
    { address: 'a Studio page', hash: hashFromStudioPath(SKILL, 'intro'), documentPath: SKILL },
    {
      address: 'a global skill',
      hash: hashFromDocOrArtifactName(GLOBAL_SKILL, 'intro'),
      documentPath: GLOBAL_SKILL,
    },
  ])('a section address of $address names that document and no other', ({ hash, documentPath }) => {
    expect(hashNamesDocument(hash, documentPath)).toBe(true);
    expect(hashNamesDocument(hash, 'guides/other.md')).toBe(false);
  });
});

describe('hashAddressesPage', () => {
  test.each([
    '#/notes/plan',
    '#/notes/',
    '#/bad%ZZpath',
    '#/__skills__/.claude/skills/triage/SKILL',
    '#/__skills__/.claude/skills/triage/',
    '#/__skills__/..%2Fsecrets',
    '#/%5F%5Fskills%5F%5F/../secrets',
  ])('%s addresses a page', (hash) => {
    expect(hashAddressesPage(hash)).toBe(true);
  });

  test.each([
    '#/',
    '#/__asset__/x.png',
    '#/%5F%5Fasset%5F%5F/../x',
    '#/__skills__',
    '#/__skill-preview__/%ZZ',
    '#/__skill-file__//x',
  ])('%s does not address a page, whether or not the rest parses', (hash) => {
    expect(hashAddressesPage(hash)).toBe(false);
  });
});

describe('anchorFromHash', () => {
  test.each([
    ['#/doc?anchor=query-anchor#hello%20world', 'hello world'],
    ['#/doc?anchor=heading', null],
    ['#/doc#bad%ZZencoding', null],
    ['#/doc#', null],
    ['#heading', null],
    ['#/__asset__/paper.pdf#page=3', null],
  ])('%s is at the page heading %j', (hash, anchor) => {
    expect(anchorFromHash(hash)).toBe(anchor);
  });
});

describe('hashFromDocOrArtifactName', () => {
  test('a document links to its own path', () => {
    expect(hashFromDocOrArtifactName('README')).toBe('#/README');
    expect(hashFromDocOrArtifactName('notes/test.py')).toBe('#/notes/test.py');
    expect(hashFromDocOrArtifactName('notes/draft.mdx', 'intro')).toBe('#/notes/draft.mdx#intro');
  });
});

describe('hashIfListed', () => {
  test('a listed document links to its path', () => {
    expect(hashIfListed(listing, 'guides/setup.md')).toBe('#/guides/setup.md');
    expect(hashIfListed(listing, 'notes/draft.mdx', 'intro')).toBe('#/notes/draft.mdx#intro');
  });

  test('a name the listing does not hold has no link', () => {
    expect(hashIfListed(listing, 'Untitled.md')).toBeNull();
    expect(hashIfListed(listing, 'beta.md')).toBeNull();
    expect(hashIfListed(listing, 'guides/setup')).toBeNull();
    expect(hashIfListed(UNLISTED_DOCUMENT_INDEX, 'guides/setup.md')).toBeNull();
  });

  test('a managed page keeps its own address, listed or not', () => {
    expect(hashIfListed(UNLISTED_DOCUMENT_INDEX, '__skill__/global/run-tests')).toBe(
      '#/__skill__/global/run-tests',
    );
  });
});

const NO_PAGES: ReadonlySet<string> = new Set();

describe('hashFromListedDocOrNewPage', () => {
  test('a page that does not exist yet links to the .md file creating it would make', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'Untitled')).toBe('#/Untitled.md');
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'notes/New Page', 'intro')).toBe(
      '#/notes/New%20Page.md#intro',
    );
  });

  test('a name that is a file, not a page, never gets .md and links to the file route', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'src/tool.py')).toBe(
      '#/__asset__/src/tool.py',
    );
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'settings.json', 'intro')).toBe(
      '#/__asset__/settings.json',
    );
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'boards/plan.excalidraw')).toBe(
      '#/__asset__/boards/plan.excalidraw',
    );
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'flows/a.mmd')).toBe(
      '#/__asset__/flows/a.mmd',
    );
    expect(pathOfPageToCreate('src/tool.py')).toBeNull();
    expect(pathOfPageToCreate('__skill__/global/demo')).toBeNull();
    expect(pathOfPageToCreate('notes/New Page')).toBe('notes/New Page.md');
    expect(pathOfPageToCreate('beta.md')).toBe('beta.md');
    expect(pathOfPageToCreate('notes/draft.mdx')).toBe('notes/draft.mdx');
  });

  test('a managed page keeps its own route, listed or not', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, '__skill__/global/demo')).toBe(
      '#/__skill__/global/demo',
    );
  });

  test('a page the brain has but the listing does not name yet gets no link, not a guessed .md', () => {
    expect(
      hashFromListedDocOrNewPage(listing, new Set(['notes/renamed.md']), 'notes/renamed.md'),
    ).toBe(null);
  });

  test('before the first listing no page gets a link', () => {
    expect(hashFromListedDocOrNewPage(UNLISTED_DOCUMENT_INDEX, NO_PAGES, 'Untitled')).toBe(null);
  });

  test('a listed document keeps the path the listing gives it', () => {
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'notes/draft.mdx')).toBe(
      '#/notes/draft.mdx',
    );
    expect(hashFromListedDocOrNewPage(listing, NO_PAGES, 'beta.md.md')).toBe('#/beta.md.md');
  });
});

test('page, folder and heading names carrying route metacharacters are escaped', () => {
  expect(hashFromDocPath(at('My Notes/# 2?.md'), 'a#b')).toBe('#/My%20Notes/%23%202%3F.md#a%23b');
  expect(hashFromFolderPath('100% A # B/', 'a b')).toBe('#/100%25%20A%20%23%20B/#a%20b');
});

test('a page or heading name with a lone surrogate still gets an address', () => {
  const hash = hashFromDocPath(at('A\ud800'), 'b\ud800');
  expect(hash.isWellFormed()).toBe(true);
  expect(docPathFromHash(hash)).toBe('A\uFFFD');
  expect(anchorFromHash(hash)).toBe('b\uFFFD');
});

describe('isSameHash', () => {
  test('matches a raw hash persisted by an older build against the encoded form', () => {
    expect(isSameHash('#/My Notes/Ideas', hashFromDocPath(at('My Notes/Ideas')))).toBe(true);
    expect(isSameHash('#/consolidated ux/', hashFromFolderPath('consolidated ux'))).toBe(true);
  });

  test.each([
    ['#/alpha/', '#/beta/'],
    ['#/a#b', '#/a%23b'],
    ['#/100%zz', '#/200%zz'],
  ])('tells %s apart from %s', (a, b) => {
    expect(isSameHash(a, b)).toBe(false);
  });
});

describe('pushHashWithoutNavigation', () => {
  function installWindow(hash: string) {
    const pushState = vi.fn();
    const replaceState = vi.fn();
    const previousWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: {
          hash,
          href: `http://localhost/app?workspace=ok${hash}`,
          pathname: '/app',
          search: '?workspace=ok',
        },
        history: {
          pushState,
          replaceState,
          state: { preserved: 'value' },
        },
        dispatchEvent: () => true,
      },
    });
    return {
      pushState,
      replaceState,
      restore: () => {
        if (previousWindow === undefined) {
          Reflect.deleteProperty(globalThis, 'window');
          return;
        }
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: previousWindow,
        });
      },
    };
  }

  test('pushes a distinct hash while preserving the current path and query', () => {
    const { pushState, restore } = installWindow('#/old');
    try {
      pushHashWithoutNavigation('#/new', 'permanent');
    } finally {
      restore();
    }

    expect(pushState).toHaveBeenCalledOnce();
    expect(pushState).toHaveBeenCalledWith(
      expect.objectContaining({ preserved: 'value' }),
      '',
      '/app?workspace=ok#/new',
    );
    expect(isManagedHashHistoryState(pushState.mock.calls[0]?.[0])).toBe(true);
  });

  test('stores the disposition while preserving unrelated state', () => {
    const { pushState, restore } = installWindow('#/old');
    try {
      pushHashWithoutNavigation('#/preview', 'preview');
      const firstState = pushState.mock.calls[0]?.[0];
      Object.defineProperty(window.history, 'state', {
        configurable: true,
        value: firstState,
      });
      Object.defineProperty(window.location, 'hash', {
        configurable: true,
        value: '#/preview',
      });
      pushHashWithoutNavigation('#/permanent', 'permanent');
      const firstEntry = readManagedHashHistoryEntry(firstState);
      const secondEntry = readManagedHashHistoryEntry(pushState.mock.calls[1]?.[0]);
      expect(firstEntry?.disposition).toBe('preview');
      expect(secondEntry?.disposition).toBe('permanent');
      expect(pushState.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ preserved: 'value' }));
    } finally {
      restore();
    }
  });

  test('ignores incomplete managed metadata', () => {
    expect(readManagedHashHistoryEntry({ __okHashHistoryEntry: true })).toBeNull();
    expect(
      readManagedHashHistoryEntry({
        __okHashHistoryEntry: true,
        __okHashHistoryDisposition: 'other',
      }),
    ).toBeNull();
  });

  test('does not push when the hash is already current', () => {
    const { pushState, restore } = installWindow('#/current');
    try {
      pushHashWithoutNavigation('#/current', 'permanent');
    } finally {
      restore();
    }

    expect(pushState).not.toHaveBeenCalled();
  });

  test('marks the current entry while preserving existing history state', () => {
    const { replaceState, restore } = installWindow('#/current');
    try {
      markCurrentHashHistoryEntry();
    } finally {
      restore();
    }

    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(expect.objectContaining({ preserved: 'value' }), '');
    expect(isManagedHashHistoryState(replaceState.mock.calls[0]?.[0])).toBe(true);
  });

  test('does not mark an entry that is already managed', () => {
    const { replaceState, restore } = installWindow('#/current');
    try {
      markCurrentHashHistoryEntry();
      const managedState = replaceState.mock.calls[0]?.[0];
      Object.defineProperty(window.history, 'state', {
        configurable: true,
        value: managedState,
      });
      replaceState.mockClear();

      markCurrentHashHistoryEntry();
    } finally {
      restore();
    }

    expect(replaceState).not.toHaveBeenCalled();
  });

  test('clears the current hash while preserving managed history state', () => {
    const { replaceState, restore } = installWindow('#/current');
    try {
      clearHashWithoutNavigation();
    } finally {
      restore();
    }

    expect(replaceState).toHaveBeenCalledWith(
      expect.objectContaining({ preserved: 'value' }),
      '',
      '/app?workspace=ok',
    );
    expect(isManagedHashHistoryState(replaceState.mock.calls[0]?.[0])).toBe(true);
  });
});

test('a shared page or folder opens at the address of its own path', () => {
  expect(encodeShareTargetForHash({ kind: 'doc', path: at('notes/meeting.mdx') })).toBe(
    '#/notes/meeting.mdx',
  );
  expect(encodeShareTargetForHash({ kind: 'folder', folderPath: 'docs/sub' })).toBe('#/docs/sub/');
});

test.each([
  [hashFromFolderPath(''), true],
  ['#/?anchor=x', true],
  ['', false],
  ['#/docs/sub/', false],
])('%j is the content root: %j', (hash, isRoot) => {
  expect(isContentRootHash(hash)).toBe(isRoot);
});

test('the address of a stored file names its path', () => {
  const hash = hashFromAssetPath('docs/My Photo.png');
  expect(hash).toBe('#/__asset__/docs/My%20Photo.png');
  expect(assetPathFromHash(hash)).toBe('docs/My Photo.png');
});

describe('skill doc names round-trip as documents', () => {
  test('skill doc name round-trips through the hash', () => {
    const documentPath = skillLivePath('global', 'run-tests');
    expect(documentPath).toBe('__skill__/global/run-tests');
    expect(hashFromDocOrArtifactName(documentPath)).toBe('#/__skill__/global/run-tests');
    expect(documentPathFromHash('#/__skill__/global/run-tests', UNLISTED_DOCUMENT_INDEX)).toBe(
      documentPath,
    );
    expect(docPathFromHash('#/__skill__/global/run-tests')).toBeNull();
  });

  test('a legacy `__template__/…` hash still decodes (input to the navigation redirect)', () => {
    expect(documentPathFromHash('#/__template__/My%20Notes/plan', UNLISTED_DOCUMENT_INDEX)).toBe(
      '__template__/My Notes/plan',
    );
  });
});

describe('skill-file hash', () => {
  test('round-trips scope / name / nested path', () => {
    const target = {
      scope: 'global',
      name: 'trip-log',
      path: 'references/guide.md',
    } satisfies SkillFileHashTarget;
    const hash = hashFromSkillFile(target);
    expect(hash).toBe('#/__skill-file__/global/trip-log/references/guide.md');
    expect(skillFileFromHash(hash)).toEqual(target);
  });

  test('round-trips the host that separates two same-named skills', () => {
    const target = {
      scope: 'project',
      name: 'review',
      path: 'references/guide.md',
      host: 'codex',
    } satisfies SkillFileHashTarget;
    const hash = hashFromSkillFile(target);
    expect(skillFileFromHash(hash)).toEqual(target);
    expect(hash).not.toBe(hashFromSkillFile({ ...target, host: 'claude' }));
  });

  test('a hash written before hosts existed still parses (by-name default)', () => {
    expect(skillFileFromHash('#/__skill-file__/global/trip-log/references/guide.md')).toEqual({
      scope: 'global',
      name: 'trip-log',
      path: 'references/guide.md',
    });
  });

  test('returns null for a non-skill-file hash', () => {
    expect(skillFileFromHash('#/some/doc')).toBeNull();
    expect(skillFileFromHash('#/__asset__/images/x.png')).toBeNull();
    expect(skillFileFromHash('#/__skill-file__/global/trip-log')).toBeNull();
  });

  test('rejects an unknown scope segment (hash is untrusted/editable)', () => {
    expect(skillFileFromHash('#/__skill-file__/bogus/trip-log/references/x.md')).toBeNull();
    expect(skillFileFromHash('#/__skill-file__/personal/trip-log/references/x.md')).toBeNull();
  });
});

describe('skill-preview hash', () => {
  test('preserves a file selection only for the same preview identity', () => {
    const alpha = {
      flavor: 'explore',
      source: 'owner/a',
      name: 'alpha',
      subtitle: 'owner/a',
      path: 'references/details.md',
    } satisfies SkillPreviewHashTarget;
    const beta = {
      flavor: 'explore',
      source: 'owner/b',
      name: 'beta',
      subtitle: 'owner/b',
    } satisfies SkillPreviewHashTarget;

    expect(selectedPathForSkillPreview(hashFromSkillPreview(alpha), alpha)).toBe(
      'references/details.md',
    );
    expect(selectedPathForSkillPreview(hashFromSkillPreview(alpha), beta)).toBeUndefined();
  });

  test('round-trips explore + detected targets, defaulting an absent level', () => {
    const cases: SkillPreviewHashTarget[] = [
      { flavor: 'explore', source: 'owner/repo', name: 'ai-sdk', subtitle: 'owner/repo' },
      {
        flavor: 'detected',
        source: '/Users/me/.openknowledge/skills/1on1',
        name: '1on1',
        subtitle: 'claude',
      },
    ];
    for (const target of cases) {
      expect(skillPreviewFromHash(hashFromSkillPreview(target))).toEqual({
        ...target,
        level: 'project',
      });
    }
    const global = {
      flavor: 'explore',
      source: 'owner/repo',
      name: 'ai-sdk',
      subtitle: 'owner/repo',
      level: 'global',
    } satisfies SkillPreviewHashTarget;
    expect(skillPreviewFromHash(hashFromSkillPreview(global))).toEqual(global);
  });

  test('a level-less and a project-level target share ONE identity', () => {
    const withoutLevel = {
      flavor: 'explore',
      source: 'open.feishu.cn',
      name: 'lark-doc',
      subtitle: 'open.feishu.cn',
    } satisfies SkillPreviewHashTarget;
    const withLevel = { ...withoutLevel, level: 'project' } satisfies SkillPreviewHashTarget;
    expect(encodeSkillPreviewSegments(withoutLevel)).toBe(encodeSkillPreviewSegments(withLevel));
  });

  test('round-trips a selected-file path (with and without a level)', () => {
    const cases: SkillPreviewHashTarget[] = [
      {
        flavor: 'detected',
        source: '/x/1on1',
        name: '1on1',
        subtitle: 'claude',
        path: 'references/notes.md',
      },
      {
        flavor: 'detected',
        source: '/x/1on1',
        name: '1on1',
        subtitle: 'claude',
        level: 'global',
        path: 'references/sub/deep.md',
      },
      { flavor: 'explore', source: 'o/r', name: 'x', subtitle: 'o/r', path: 'scripts/run.sh' },
    ];
    for (const target of cases) {
      expect(skillPreviewFromHash(hashFromSkillPreview(target))).toEqual({
        level: 'project',
        ...target,
      });
    }
  });

  test('path is NOT part of the tab-identity encoding (one tab, body switches)', () => {
    const base: SkillPreviewHashTarget = {
      flavor: 'detected',
      source: '/x/1on1',
      name: '1on1',
      subtitle: 'claude',
      level: 'global',
    };
    expect(encodeSkillPreviewSegments({ ...base, path: 'references/notes.md' })).toBe(
      encodeSkillPreviewSegments(base),
    );
  });

  test('rejects an unknown flavor', () => {
    expect(skillPreviewFromHash('#/__skill-preview__/bogus/owner%2Frepo/x/y')).toBeNull();
  });
});

describe('thread links', () => {
  test('a thread link names only the thread, under the content root', () => {
    const threadId = '3f0c2a54-9d1e-4c6b-8a77-2f5d1e0b9c41';
    expect(hashFromThreadId(threadId)).toBe(`#/?thread=${threadId}`);
    expect(threadIdFromHash(hashFromThreadId(threadId))).toBe(threadId);
  });

  test('a thread link with a document path still names the thread', () => {
    expect(threadIdFromHash('#/notes/Roadmap?branch=main&thread=t-1')).toBe('t-1');
  });

  test.each([
    '#thread=t-1',
    '#/?thread=',
    '#/notes/Roadmap#section?thread=t-1',
    '#/__asset__/image.png?thread=t-1',
  ])('%j is not a thread link', (hash) => {
    expect(threadIdFromHash(hash)).toBeNull();
  });
});
