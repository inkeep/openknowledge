import {
  DEFAULT_DIRECTORY_SORT,
  type DirectorySortSpec,
} from '@inkeep/openknowledge-core/namespace/order';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { fileEntryToTreePath } from './file-tree-adapter';
import { FileTreeListingController } from './file-tree-listing-controller';
import type { DirectoryPageRequest } from './file-tree-listing-source';
import { createNamespaceListingSource } from './file-tree-listing-sources';
import { fixtureId } from './file-tree-namespace.test-helper';
import { targetIdentity } from './file-tree-operations';
import { resolveFileTreeSelectionAction } from './file-tree-selection';
import { compareFileTreeCandidates, entryByTreePath } from './file-tree-sort';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const UPDATED_AT = '2026-10-01T00:00:00.000Z';
const reloadGuidance =
  "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.";
const filesRetrying = "Couldn't load files. Retrying automatically.";

function request(
  path: string,
  cursor?: string,
  sort = DEFAULT_DIRECTORY_SORT,
): DirectoryPageRequest {
  return {
    path,
    sort,
    limit: 50,
    ...(cursor === undefined ? {} : { cursor }),
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  };
}

function apiError(
  status: number,
  code: string,
  message = 'Refused',
  data?: unknown,
  headers?: Record<string, string>,
): Response {
  return Response.json(
    { defined: data !== undefined, code, message, ...(data === undefined ? {} : { data }) },
    { status, headers },
  );
}

interface Asked {
  readonly route: 'files' | 'revisions' | 'lookup' | 'folder';
  readonly query: URLSearchParams;
  readonly ifNoneMatch: string | null;
  readonly folderIds: readonly string[];
  readonly folderId: string | null;
}

async function askedOf(input: RequestInfo | URL, init?: RequestInit): Promise<Asked> {
  const sent = new Request(input, init);
  const url = new URL(sent.url);
  const route = url.pathname.endsWith('/folders/revisions')
    ? 'revisions'
    : url.pathname.endsWith('/folders/lookup')
      ? 'lookup'
      : url.pathname.includes('/folders/')
        ? 'folder'
        : 'files';
  const body =
    route === 'revisions' ? ((await sent.json()) as { folderIds: string[] }) : { folderIds: [] };
  return {
    route,
    query: url.searchParams,
    ifNoneMatch: sent.headers.get('if-none-match'),
    folderIds: body.folderIds,
    folderId: route === 'folder' ? decodeURIComponent(url.pathname.split('/').at(-1) ?? '') : null,
  };
}

function served(answer: (asked: Asked) => Response | Promise<Response>) {
  const asked: Asked[] = [];
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://project.example',
    fetch: async (input, init) => {
      const next = await askedOf(input, init);
      asked.push(next);
      return answer(next);
    },
  });
  return {
    asked,
    client,
    listing: createNamespaceListingSource(
      async () => client,
      () => BRAIN_ID,
    ),
  };
}

function page(
  items: readonly unknown[] = [],
  extra: { nextCursor?: string | null; folderRevision?: string | null; etag?: string } = {},
): Response {
  return Response.json(
    {
      items,
      nextCursor: extra.nextCursor ?? null,
      folderRevision: extra.folderRevision === undefined ? 'r1' : extra.folderRevision,
    },
    extra.etag === undefined ? {} : { headers: { etag: extra.etag } },
  );
}

function revisions(items: readonly { folderId: string; revision: string | null }[]): Response {
  return Response.json({ items });
}

const stamps = {
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  createdAt: UPDATED_AT,
  updatedAt: UPDATED_AT,
};

function documentItem(path: string, documentType: 'markdown' | 'text' = 'markdown') {
  return {
    kind: 'document',
    id: fixtureId('document', path),
    path,
    ...stamps,
    title: path,
    documentType,
    size: 12,
    historyBytes: 0,
    version: 'e.1',
    executable: false,
  };
}

function assetItem(
  path: string,
  extra: { status?: string; mediaKind?: string | null; assetClass?: string } = {},
) {
  const status = extra.status ?? 'complete';
  return {
    kind: 'asset',
    id: fixtureId('asset', path),
    path,
    ...stamps,
    size: 4,
    historyBytes: 0,
    contentType: status === 'complete' ? 'application/octet-stream' : null,
    assetClass: extra.assetClass ?? 'generic',
    mediaKind: extra.mediaKind ?? null,
    sha256: null,
    etag: null,
    executable: false,
    status,
    assetReason: null,
  };
}

function folderItem(path: string, hasChildren = true) {
  return { kind: 'folder', id: fixtureId('folder', path), path, ...stamps, hasChildren };
}

function linkItem(path: string, linkTarget: string, resolved: Record<string, string> | null) {
  return { kind: 'symlink', id: fixtureId('symlink', path), path, ...stamps, linkTarget, resolved };
}

function entriesOf(result: Awaited<ReturnType<ReturnType<typeof served>['listing']['listPage']>>) {
  return result.kind === 'page' ? result.page.entries : [];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('files listing source pages', () => {
  test('an unfamiliar link destination stays visible without an inferred media type', async () => {
    const { listing } = served(() =>
      page([linkItem('notes/cover.png', '../cover', { kind: 'collection' })]),
    );
    expect(entriesOf(await listing.listPage(request('notes')))).toMatchObject([
      {
        path: 'notes/cover.png',
        mediaKind: null,
        link: { target: '../cover', broken: false, unsupported: true },
      },
    ]);
  });

  test('a folder page maps each kind of entry onto the tree, links by what they reach', async () => {
    const { listing } = served(() =>
      page([
        documentItem('notes/guide.md'),
        documentItem('notes/deck.MDX'),
        documentItem('notes/config.yaml', 'text'),
        assetItem('notes/logo.png', { assetClass: 'png', mediaKind: 'image' }),
        assetItem('notes/demo.mp4', { status: 'uploading', mediaKind: 'video' }),
        assetItem('notes/spec.pdf', { status: 'incomplete', mediaKind: 'pdf' }),
        assetItem('notes/scan.png', { status: 'scanning', mediaKind: 'hologram' }),
        folderItem('notes/empty', false),
        linkItem('notes/skills', '../.agents/skills', {
          kind: 'folder',
          folderId: fixtureId('folder', '.agents/skills'),
        }),
        linkItem('notes/CLAUDE.md', '../AGENTS.md', {
          kind: 'document',
          documentId: fixtureId('document', 'AGENTS.md'),
        }),
        linkItem('notes/banner.png', '../media/banner.png', {
          kind: 'asset',
          assetId: fixtureId('asset', 'media/banner.png'),
        }),
        linkItem('notes/gone', 'missing', null),
      ]),
    );

    const result = await listing.listPage(request('notes'));

    const modified = UPDATED_AT;
    expect(entriesOf(result)).toEqual([
      {
        kind: 'document',
        entryKey: `doc:${fixtureId('document', 'notes/guide.md')}`,
        documentPath: 'notes/guide.md',
        docExt: '.md',
        size: 12,
        modified,
      },
      {
        kind: 'document',
        entryKey: `doc:${fixtureId('document', 'notes/deck.MDX')}`,
        documentPath: 'notes/deck.MDX',
        docExt: '.MDX',
        size: 12,
        modified,
      },
      {
        kind: 'document',
        entryKey: `doc:${fixtureId('document', 'notes/config.yaml')}`,
        documentPath: 'notes/config.yaml',
        docExt: '',
        size: 12,
        modified,
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/logo.png')}`,
        path: 'notes/logo.png',
        assetExt: 'png',
        mediaKind: 'image',
        size: 4,
        modified,
        referencedBy: [],
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/demo.mp4')}`,
        path: 'notes/demo.mp4',
        assetExt: 'mp4',
        mediaKind: 'video',
        size: 4,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/spec.pdf')}`,
        path: 'notes/spec.pdf',
        assetExt: 'pdf',
        mediaKind: 'pdf',
        size: 4,
        modified,
        referencedBy: [],
        uploadState: 'incomplete',
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/scan.png')}`,
        path: 'notes/scan.png',
        assetExt: 'png',
        mediaKind: null,
        size: 4,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
      {
        kind: 'folder',
        entryKey: `folder:${fixtureId('folder', 'notes/empty')}`,
        path: 'notes/empty',
        size: 0,
        modified,
        hasChildren: false,
      },
      {
        kind: 'folder',
        entryKey: `symlink:${fixtureId('symlink', 'notes/skills')}`,
        path: 'notes/skills',
        size: 0,
        modified,
        hasChildren: true,
        link: { target: '../.agents/skills', broken: false },
      },
      {
        kind: 'document',
        entryKey: `symlink:${fixtureId('symlink', 'notes/CLAUDE.md')}`,
        documentPath: 'notes/CLAUDE.md',
        docExt: '',
        size: 0,
        modified,
        link: { target: '../AGENTS.md', broken: false },
      },
      {
        kind: 'asset',
        entryKey: `symlink:${fixtureId('symlink', 'notes/banner.png')}`,
        path: 'notes/banner.png',
        assetExt: 'png',
        mediaKind: 'image',
        size: 0,
        modified,
        referencedBy: [],
        link: { target: '../media/banner.png', broken: false },
      },
      {
        kind: 'asset',
        entryKey: `symlink:${fixtureId('symlink', 'notes/gone')}`,
        path: 'notes/gone',
        assetExt: '',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: [],
        link: { target: 'missing', broken: true },
      },
    ]);
    expect(result).toMatchObject({ kind: 'page', page: { nextCursor: null, revision: 'r1' } });
  });

  test('a page and a text document of the same name keep apart, and two pages of one name show their extensions', async () => {
    const { listing } = served(() =>
      page([
        documentItem('notes/plan.md'),
        documentItem('notes/plan.mdx'),
        documentItem('notes/plan', 'text'),
      ]),
    );

    const result = await listing.listPage(request('notes'));

    expect(
      entriesOf(result).map(
        (entry) => entry.kind === 'document' && [entry.documentPath, entry.docExt],
      ),
    ).toEqual([
      ['notes/plan.md', '.md'],
      ['notes/plan.mdx', '.mdx'],
      ['notes/plan', ''],
    ]);
  });

  test('a folder opened through a link lists its entries under the link path the tree expanded', async () => {
    const { asked, listing } = served(() =>
      page([documentItem('docs/a.md'), folderItem('docs/b')]),
    );

    const result = await listing.listPage(request('notes/skills'));

    expect(asked[0]?.query.get('folderPath')).toBe('notes/skills');
    expect(entriesOf(result).map(fileEntryToTreePath)).toEqual([
      'notes/skills/a.md',
      'notes/skills/b/',
    ]);
  });

  test('the brain root is listed with no folder selector, a folder by its path, and a next page by its cursor', async () => {
    const { asked, listing } = served(() => page());

    await listing.listPage(request(''));
    await listing.listPage(request('docs/guides', 'c2'));

    expect(
      asked.map(({ query }) => [
        query.has('folderPath'),
        query.get('folderPath'),
        query.get('cursor'),
        query.get('limit'),
      ]),
    ).toEqual([
      [false, null, null, '50'],
      [true, 'docs/guides', 'c2', '50'],
    ]);
  });

  test.each<[string, DirectorySortSpec, Record<string, string>]>([
    [
      'folders first by natural name',
      { order: 'default', lexicographic: 'default', reverse: false },
      { group: 'folders', sortBy: 'name', sortOrder: 'asc', nameOrder: 'natural' },
    ],
    [
      'mixed, reversed',
      { order: 'mixed', lexicographic: 'default', reverse: true },
      { group: 'none', sortBy: 'name', sortOrder: 'desc', nameOrder: 'natural' },
    ],
    [
      'files first, uppercase names first',
      { order: 'files_first', lexicographic: 'upper', reverse: false },
      { group: 'files', sortBy: 'name', sortOrder: 'asc', nameOrder: 'upper' },
    ],
    [
      'by type, lowercase names first',
      { order: 'type', lexicographic: 'lower', reverse: false },
      { group: 'folders', sortBy: 'extension', sortOrder: 'asc', nameOrder: 'lower' },
    ],
    [
      'last modified, newest first',
      { order: 'modified', lexicographic: 'unicode', reverse: false },
      { group: 'folders', sortBy: 'updatedAt', sortOrder: 'desc', nameOrder: 'unicode' },
    ],
    [
      'last modified, reversed to oldest first',
      { order: 'modified', lexicographic: 'default', reverse: true },
      { group: 'folders', sortBy: 'updatedAt', sortOrder: 'asc', nameOrder: 'natural' },
    ],
    [
      'folders first with nested files',
      { order: 'folders_nests_files', lexicographic: 'default', reverse: false },
      { group: 'folders', sortBy: 'name', sortOrder: 'asc', nameOrder: 'natural' },
    ],
  ])('the %s sort asks the listing for that order', async (_name, sort, expected) => {
    const { asked, listing } = served(() => page());

    await listing.listPage(request('', undefined, sort));

    const query = asked[0]?.query;
    expect({
      group: query?.get('group'),
      sortBy: query?.get('sortBy'),
      sortOrder: query?.get('sortOrder'),
      nameOrder: query?.get('nameOrder'),
    }).toEqual(expected);
  });

  test.each([
    [
      'the listing changed since the first page',
      () =>
        apiError(412, 'PRECONDITION_FAILED', 'Changed', {
          reason: 'listing_changed',
          type: 'urn:openknowledge:error:listing-changed',
        }),
    ],
    [
      'the cursor was issued for other filters',
      () =>
        apiError(400, 'BAD_REQUEST', 'Mismatch', {
          reason: 'cursor_mismatch',
          type: 'urn:openknowledge:error:cursor-mismatch',
        }),
    ],
    ['the server did not issue the cursor', () => apiError(400, 'BAD_REQUEST')],
    [
      'the listing answers LISTING_CHANGED',
      () =>
        Response.json(
          { defined: true, code: 'LISTING_CHANGED', message: 'Changed' },
          { status: 412 },
        ),
    ],
    [
      'the listing answers CURSOR_MISMATCH',
      () =>
        Response.json(
          { defined: true, code: 'CURSOR_MISMATCH', message: 'Mismatch' },
          { status: 400 },
        ),
    ],
  ])('a cursor page is stale when %s', async (_name, answer) => {
    const { listing } = served(() => answer());
    expect(await listing.listPage(request('docs', 'c1'))).toEqual({ kind: 'stale' });
  });

  test.each(['moved', 'deleted', 'unchanged'])(
    'an empty ID listing checks whether the folder was %s',
    async (state) => {
      const docs = folderItem('docs', false);
      const { listing, asked } = served(({ route }) => {
        if (route !== 'folder') return page();
        if (state === 'deleted')
          return apiError(404, 'NOT_FOUND', 'Folder gone', { resource: 'folder' });
        return Response.json({ ...docs, path: state === 'moved' ? 'archive' : 'docs' });
      });
      const result = await listing.listPage({ ...request('docs'), folderId: docs.id });
      expect(result.kind).toBe(state === 'unchanged' ? 'page' : 'missing');
      expect(asked.map(({ route, folderId }) => [route, folderId])).toEqual([
        ['files', null],
        ['folder', docs.id],
      ]);
    },
  );

  test('a folder that is gone reads as missing, and a refused root as an error for the tree', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { listing } = served(() =>
      apiError(404, 'NOT_FOUND', 'No folder at that path', { resource: 'folder' }),
    );
    expect(await listing.listPage(request('docs'))).toEqual({ kind: 'missing' });
    expect(await listing.listPage(request(''))).toMatchObject({
      kind: 'http-error',
      title: 'No folder at that path',
    });
  });

  test('a request that never got an answer is a network error', async () => {
    const { listing } = served(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await listing.listPage(request('docs'))).toMatchObject({ kind: 'network-error' });
  });

  test('a refusal whose connection drops on the way still names the wait it asked for', async () => {
    const { listing } = served(
      () =>
        new Response(
          new ReadableStream({ pull: (body) => body.error(new TypeError('network error')) }),
          { status: 503, headers: { 'retry-after': '10' } },
        ),
    );
    expect(await listing.listPage(request('docs'))).toMatchObject({
      kind: 'http-error',
      retryAfterMs: 10_000,
    });
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toMatchObject({
      kind: 'network-error',
    });
  });

  test('a connection that fails without a label reads as no answer, never as the exception text', async () => {
    const listing = createNamespaceListingSource(
      async () => {
        throw new TypeError('EXCEPTION-SENTINEL');
      },
      () => BRAIN_ID,
    );
    const listed = await listing.listPage(request('docs'));
    expect(listed).toMatchObject({ kind: 'network-error' });
    expect(JSON.stringify(listed)).not.toContain('EXCEPTION-SENTINEL');
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toMatchObject({
      kind: 'network-error',
    });
  });

  test('a page that breaks the contract tells the tab to reload and logs where, like the other public API callers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { listing } = served(() =>
      Response.json({ items: 'PAYLOAD-SENTINEL', nextCursor: null, folderRevision: 'r1' }),
    );

    expect(await listing.listPage(request(''))).toMatchObject({
      kind: 'http-error',
      title: reloadGuidance,
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[file-tree] public API response this build cannot read',
      expect.objectContaining({ procedure: 'brains.files.list', status: null }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PAYLOAD-SENTINEL');
  });

  test('a sign-in page answering the listing is logged as an answer this build cannot read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { listing } = served(
      () =>
        new Response('<html>sign in</html>', {
          status: 401,
          headers: { 'content-type': 'text/html' },
        }),
    );

    expect(await listing.listPage(request(''))).toMatchObject({ kind: 'http-error' });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[file-tree] public API response this build cannot read',
      { procedure: 'brains.files.list', status: 401, fields: [] },
    );
  });
});

describe('the tree order of a files page', () => {
  const at = (minute: number) => `2026-10-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
  const touched = <Item extends object>(item: Item, minute: number) => ({
    ...item,
    updatedAt: at(minute),
  });
  const items = [
    touched(documentItem('notes.md'), 8),
    touched(folderItem('v1.2'), 1),
    touched(documentItem('a.md'), 6),
    touched(assetItem('image.PNG'), 3),
    touched(folderItem('alpha10'), 5),
    touched(documentItem('Zeta.md'), 9),
    touched(documentItem('a-b.md'), 6),
    touched(
      linkItem('linked', 'alpha2', { kind: 'folder', folderId: fixtureId('folder', 'alpha2') }),
      7,
    ),
    touched(documentItem('notes 2.md'), 8),
    touched(documentItem('zeta.txt', 'text'), 2),
    touched(folderItem('Beta'), 9),
    touched(documentItem('deck.MDX'), 4),
    touched(assetItem('README'), 8),
    touched(documentItem('a b.md'), 2),
    touched(linkItem('gone', 'nowhere', null), 4),
    touched(documentItem('notes10.md'), 1),
    touched(folderItem('alpha2'), 5),
    touched(documentItem('Ébauche.md'), 5),
    touched(assetItem('photo.png'), 6),
    touched(documentItem('Notes2.md'), 3),
    touched(
      linkItem('shortcut.md', 'a.md', {
        kind: 'document',
        documentId: fixtureId('document', 'a.md'),
      }),
      2,
    ),
    touched(folderItem('_archive'), 3),
    touched(documentItem('config.yaml', 'text'), 1),
    touched(documentItem('_draft.md'), 7),
    touched(assetItem('report.pdf'), 5),
  ];

  test.each<[DirectorySortSpec['order'], DirectorySortSpec['lexicographic'], boolean, string]>([
    [
      'default',
      'default',
      false,
      '_archive/|alpha2/|alpha10/|Beta/|v1.2/|_draft.md|a b.md|a-b.md|a.md|config.yaml|deck.MDX|Ébauche.md|gone|image.PNG|linked/|Notes2.md|notes10.md|notes 2.md|notes.md|photo.png|README|report.pdf|shortcut.md|Zeta.md|zeta.txt',
    ],
    [
      'default',
      'default',
      true,
      'v1.2/|Beta/|alpha10/|alpha2/|_archive/|zeta.txt|Zeta.md|shortcut.md|report.pdf|README|photo.png|notes.md|notes 2.md|notes10.md|Notes2.md|linked/|image.PNG|gone|Ébauche.md|deck.MDX|config.yaml|a.md|a-b.md|a b.md|_draft.md',
    ],
    [
      'mixed',
      'default',
      false,
      '_archive/|_draft.md|a b.md|a-b.md|a.md|alpha2/|alpha10/|Beta/|config.yaml|deck.MDX|Ébauche.md|gone|image.PNG|linked/|Notes2.md|notes10.md|notes 2.md|notes.md|photo.png|README|report.pdf|shortcut.md|v1.2/|Zeta.md|zeta.txt',
    ],
    [
      'mixed',
      'default',
      true,
      'zeta.txt|Zeta.md|v1.2/|shortcut.md|report.pdf|README|photo.png|notes.md|notes 2.md|notes10.md|Notes2.md|linked/|image.PNG|gone|Ébauche.md|deck.MDX|config.yaml|Beta/|alpha10/|alpha2/|a.md|a-b.md|a b.md|_draft.md|_archive/',
    ],
    [
      'files_first',
      'default',
      false,
      '_draft.md|a b.md|a-b.md|a.md|config.yaml|deck.MDX|Ébauche.md|gone|image.PNG|linked/|Notes2.md|notes10.md|notes 2.md|notes.md|photo.png|README|report.pdf|shortcut.md|Zeta.md|zeta.txt|_archive/|alpha2/|alpha10/|Beta/|v1.2/',
    ],
    [
      'files_first',
      'default',
      true,
      'zeta.txt|Zeta.md|shortcut.md|report.pdf|README|photo.png|notes.md|notes 2.md|notes10.md|Notes2.md|linked/|image.PNG|gone|Ébauche.md|deck.MDX|config.yaml|a.md|a-b.md|a b.md|_draft.md|v1.2/|Beta/|alpha10/|alpha2/|_archive/',
    ],
    [
      'type',
      'default',
      false,
      '_archive/|alpha2/|alpha10/|Beta/|v1.2/|gone|linked/|README|_draft.md|a b.md|a-b.md|a.md|Ébauche.md|Notes2.md|notes10.md|notes 2.md|notes.md|shortcut.md|Zeta.md|deck.MDX|report.pdf|image.PNG|photo.png|zeta.txt|config.yaml',
    ],
    [
      'type',
      'default',
      true,
      'v1.2/|Beta/|alpha10/|alpha2/|_archive/|config.yaml|zeta.txt|photo.png|image.PNG|report.pdf|deck.MDX|Zeta.md|shortcut.md|notes.md|notes 2.md|notes10.md|Notes2.md|Ébauche.md|a.md|a-b.md|a b.md|_draft.md|README|linked/|gone',
    ],
    [
      'modified',
      'default',
      false,
      'Beta/|alpha10/|alpha2/|_archive/|v1.2/|Zeta.md|README|notes.md|notes 2.md|linked/|_draft.md|photo.png|a.md|a-b.md|report.pdf|Ébauche.md|gone|deck.MDX|Notes2.md|image.PNG|zeta.txt|shortcut.md|a b.md|notes10.md|config.yaml',
    ],
    [
      'modified',
      'default',
      true,
      'v1.2/|_archive/|alpha2/|alpha10/|Beta/|config.yaml|notes10.md|a b.md|shortcut.md|zeta.txt|image.PNG|Notes2.md|deck.MDX|gone|Ébauche.md|report.pdf|a-b.md|a.md|photo.png|_draft.md|linked/|notes 2.md|notes.md|README|Zeta.md',
    ],
    [
      'default',
      'upper',
      false,
      'Beta/|_archive/|alpha2/|alpha10/|v1.2/|Ébauche.md|Notes2.md|README|Zeta.md|_draft.md|a b.md|a-b.md|a.md|config.yaml|deck.MDX|gone|image.PNG|linked/|notes10.md|notes 2.md|notes.md|photo.png|report.pdf|shortcut.md|zeta.txt',
    ],
    [
      'default',
      'lower',
      true,
      'Beta/|_archive/|v1.2/|alpha10/|alpha2/|Zeta.md|README|Notes2.md|Ébauche.md|_draft.md|zeta.txt|shortcut.md|report.pdf|photo.png|notes.md|notes 2.md|notes10.md|linked/|image.PNG|gone|deck.MDX|config.yaml|a.md|a-b.md|a b.md',
    ],
    [
      'mixed',
      'unicode',
      false,
      'Beta/|Notes2.md|README|Zeta.md|_archive/|_draft.md|a b.md|a-b.md|a.md|alpha10/|alpha2/|config.yaml|deck.MDX|gone|image.PNG|linked/|notes 2.md|notes.md|notes10.md|photo.png|report.pdf|shortcut.md|v1.2/|zeta.txt|Ébauche.md',
    ],
  ])(
    'the %s sort with %s names (reversed: %s) orders rows as the server pages them',
    async (order, lexicographic, reverse, serverOrder) => {
      const sort: DirectorySortSpec = { order, lexicographic, reverse };
      const { listing } = served(() => page(items));

      const entries = entriesOf(await listing.listPage(request('', undefined, sort)));
      const known = entryByTreePath(entries);
      const treeOrder = entries
        .map((entry) => {
          const path = fileEntryToTreePath(entry);
          return { path, basename: path.replace(/\/$/, ''), isDirectory: path.endsWith('/') };
        })
        .sort((left, right) => compareFileTreeCandidates(left, right, known, sort))
        .map(({ path }) => path);

      expect(treeOrder).toEqual(serverOrder.split('|'));
    },
  );
});

describe('files listing source recovery', () => {
  test('reads the revisions of listed folders and of links to folders by folder ID', async () => {
    const docs = fixtureId('folder', 'docs');
    const shared = fixtureId('folder', 'elsewhere/shared');
    const inner = fixtureId('folder', 'docs/inner');
    const { asked, listing } = served((next) => {
      if (next.route === 'revisions')
        return revisions([
          { folderId: docs, revision: 'r2' },
          { folderId: shared, revision: 'r5' },
          { folderId: inner, revision: null },
        ]);
      return next.query.get('folderPath') === 'docs'
        ? page([folderItem('docs/inner')])
        : page([
            folderItem('docs'),
            linkItem('shared', 'elsewhere/shared', { kind: 'folder', folderId: shared }),
            documentItem('readme.md'),
          ]);
    });
    await listing.listPage(request(''));
    await listing.listPage(request('docs'));
    asked.length = 0;

    const result = await listing.readRevisions(
      ['docs', 'shared', 'docs/inner'],
      new AbortController().signal,
    );

    expect(asked).toEqual([
      expect.objectContaining({ route: 'revisions', folderIds: [docs, shared, inner] }),
    ]);
    expect(result).toEqual({
      kind: 'revisions',
      revisions: new Map([
        ['docs', 'r2'],
        ['shared', 'r5'],
        ['docs/inner', null],
      ]),
    });
  });

  test('learns the ID of a loaded folder it never saw listed from its path, once, as a folder to read again, and then reads its revision by that ID', async () => {
    const deep = fixtureId('folder', 'docs/deep');
    const { asked, listing } = served((next) => {
      if (next.route === 'lookup') return Response.json(folderItem('docs/deep'));
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r7' })));
      return page([documentItem('docs/deep/notes.md')]);
    });
    await listing.listPage(request('docs/deep'));
    asked.length = 0;

    const first = await listing.readRevisions(['docs/deep'], new AbortController().signal);
    const second = await listing.readRevisions(['docs/deep'], new AbortController().signal);

    expect(first).toEqual({
      kind: 'revisions',
      revisions: new Map([['docs/deep', expect.not.stringMatching(/^r7$/)]]),
    });
    expect(second).toEqual({ kind: 'revisions', revisions: new Map([['docs/deep', 'r7']]) });
    expect(
      asked.map(({ route, query, folderIds }) => [route, query.get('path'), folderIds]),
    ).toEqual([
      ['lookup', 'docs/deep', []],
      ['revisions', null, [deep]],
    ]);
  });

  test('a loaded folder it never saw listed that the server no longer finds reads as gone', async () => {
    const docs = fixtureId('folder', 'docs');
    const { asked, listing } = served((next) => {
      if (next.route === 'lookup')
        return apiError(404, 'NOT_FOUND', 'Folder not found', { resource: 'folder' });
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r2' })));
      return page([folderItem('docs')]);
    });
    await listing.listPage(request(''));
    asked.length = 0;

    const result = await listing.readRevisions(
      ['docs', 'docs/removed'],
      new AbortController().signal,
    );

    expect(result).toEqual({
      kind: 'revisions',
      revisions: new Map([
        ['docs/removed', null],
        ['docs', 'r2'],
      ]),
    });
    expect(
      asked.filter(({ route }) => route === 'revisions').map(({ folderIds }) => folderIds),
    ).toEqual([[docs]]);
  });

  test('a folder learned from its path reads as gone once its name is free, and its ID is not asked for again when another folder takes the name', async () => {
    const original = fixtureId('folder', 'docs/deep');
    let holder: string | null = original;
    let originalRevision: string | null = 'r1';
    const { asked, listing } = served((next) => {
      if (next.route === 'lookup')
        return holder === null
          ? apiError(404, 'NOT_FOUND', 'Folder not found', { resource: 'folder' })
          : Response.json({ ...folderItem('docs/deep'), id: holder });
      return revisions(
        next.folderIds.map((folderId) => ({
          folderId,
          revision: folderId === original ? originalRevision : 'r1',
        })),
      );
    });
    const check = () => listing.readRevisions(['docs/deep'], new AbortController().signal);
    await check();

    holder = null;
    originalRevision = null;
    expect(await check()).toEqual({
      kind: 'revisions',
      revisions: new Map([['docs/deep', null]]),
    });

    holder = fixtureId('folder', 'replacement');
    originalRevision = 'r1';
    await check();
    await check();

    expect(asked.at(-1)).toMatchObject({ route: 'revisions', folderIds: [holder] });
  });

  test('a folder learned from its path is looked up once for each change of its parent, and keeps its revision while it is the same folder', async () => {
    let parentRevision = 'p1';
    let lookup: Promise<Response> | undefined;
    const { asked, listing } = served((next) => {
      if (next.route === 'lookup') return lookup ?? Response.json(folderItem('deep'));
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
      return page([folderItem('alpha')], { nextCursor: 'more', folderRevision: parentRevision });
    });
    const check = async () => {
      asked.length = 0;
      const result = await listing.readRevisions(['deep'], new AbortController().signal);
      return { result, routes: asked.map(({ route }) => route) };
    };
    const unchanged = { kind: 'revisions', revisions: new Map([['deep', 'r1']]) };
    await listing.listPage(request(''));
    await check();

    parentRevision = 'p2';
    await listing.listPage(request(''));
    expect(await check()).toEqual({ result: unchanged, routes: ['revisions', 'lookup'] });
    expect(await check()).toEqual({ result: unchanged, routes: ['revisions'] });

    parentRevision = 'p3';
    await listing.listPage(request(''));
    const slow = Promise.withResolvers<Response>();
    lookup = slow.promise;
    const checking = check();
    await vi.waitFor(() => expect(asked.at(-1)?.route).toBe('lookup'));
    parentRevision = 'p4';
    await listing.listPage(request(''));
    slow.resolve(Response.json(folderItem('deep')));
    await checking;
    lookup = undefined;
    expect(await check()).toEqual({ result: unchanged, routes: ['revisions', 'lookup'] });
  });

  test('a folder ID learned from a path never replaces one the parent listed while the answer was on its way', async () => {
    const lookup = Promise.withResolvers<Response>();
    const replacement = { ...folderItem('docs'), id: fixtureId('folder', 'replacement') };
    const { asked, listing } = served((next) => {
      if (next.route === 'lookup') return lookup.promise;
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
      return page([replacement]);
    });
    const learning = listing.readRevisions(['docs'], new AbortController().signal);
    await vi.waitFor(() => expect(asked.map(({ route }) => route)).toEqual(['lookup']));
    await listing.listPage(request(''));
    lookup.resolve(Response.json(folderItem('docs')));
    await learning;

    await listing.readRevisions(['docs'], new AbortController().signal);

    expect(asked.at(-1)).toMatchObject({ route: 'revisions', folderIds: [replacement.id] });
  });

  test('a lookup refused because the brain is gone never reads the folder as gone', async () => {
    const { listing } = served((next) =>
      next.route === 'lookup'
        ? apiError(404, 'NOT_FOUND', 'Brain not found', { resource: 'brain' })
        : page(),
    );

    const result = await listing.readRevisions(['docs/deep'], new AbortController().signal);

    expect(result.kind).not.toBe('revisions');
  });

  test(`asks for at most the contract's number of folders at a time`, async () => {
    const folders = Array.from({ length: 501 }, (_, index) => `f${index}`);
    const { asked, listing } = served((next) =>
      next.route === 'revisions'
        ? revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })))
        : page(folders.map((path) => folderItem(path))),
    );
    await listing.listPage(request(''));
    asked.length = 0;

    const result = await listing.readRevisions(folders, new AbortController().signal);

    expect(asked.map(({ folderIds }) => folderIds.length)).toEqual([500, 1]);
    expect(result.kind === 'revisions' ? result.revisions.size : 0).toBe(501);
  });

  test('re-requests the root with the ETag of its last first page, keeps its revision on 304 and takes the new one on 200', async () => {
    let etag = '"listing-1"';
    let rootRevision = 'root-1';
    const { asked, listing } = served((next) => {
      if (next.ifNoneMatch === etag) return new Response(null, { status: 304, headers: { etag } });
      return page([documentItem('readme.md')], { folderRevision: rootRevision, etag });
    });
    await listing.listPage(request(''));
    asked.length = 0;

    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['', 'root-1']]),
    });
    etag = '"listing-2"';
    rootRevision = 'root-2';
    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['', 'root-2']]),
    });
    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['', 'root-2']]),
    });

    expect(
      asked.map(({ route, query, ifNoneMatch }) => [route, query.has('folderPath'), ifNoneMatch]),
    ).toEqual([
      ['files', false, '"listing-1"'],
      ['files', false, '"listing-1"'],
      ['files', false, '"listing-2"'],
    ]);
  });

  test('re-requests the root of a server that sends no ETag without one and answers its current revision', async () => {
    let rootRevision = 'root-1';
    const { asked, listing } = served(() => page([], { folderRevision: rootRevision }));
    await listing.listPage(request(''));
    rootRevision = 'root-2';
    asked.length = 0;

    const result = await listing.readRevisions([''], new AbortController().signal);

    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([null]);
    expect(result).toEqual({ kind: 'revisions', revisions: new Map([['', 'root-2']]) });
  });

  test('a root answered with no folder revision is reported changed, never gone', async () => {
    const { listing } = served(() => page([], { folderRevision: null }));
    await listing.listPage(request(''));

    const first = await listing.readRevisions([''], new AbortController().signal);
    const second = await listing.readRevisions([''], new AbortController().signal);

    const rootOf = (result: typeof first) =>
      result.kind === 'revisions' ? result.revisions.get('') : undefined;
    expect(rootOf(first)).toEqual(expect.any(String));
    expect(rootOf(second)).toEqual(expect.any(String));
    expect(rootOf(second)).not.toBe(rootOf(first));
  });

  test('root recovery while connecting leaves the unsent first read alone', async () => {
    const { asked, listing } = served(() => page([documentItem('top.md')]));
    const first = listing.listPage(request(''));
    const check = listing.readRevisions([''], new AbortController().signal);

    expect(await first).toMatchObject({ kind: 'page', page: { revision: 'r1' } });
    expect(await check).toEqual({ kind: 'revisions', revisions: new Map() });
    expect(asked.map(({ query }) => query.get('limit'))).toEqual(['50']);
  });

  test('a root never listed is left out and nothing is sent for it', async () => {
    const { asked, listing } = served(() => page());

    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map(),
    });
    expect(asked).toEqual([]);
  });

  test('folder IDs from one brain are never asked of another', async () => {
    let brainId = BRAIN_ID;
    const otherDocs = fixtureId('folder', 'other/docs');
    const asked: Asked[] = [];
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://project.example',
      fetch: async (input, init) => {
        const next = await askedOf(input, init);
        asked.push(next);
        if (next.route === 'lookup') return Response.json({ ...folderItem('docs'), id: otherDocs });
        if (next.route === 'revisions')
          return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
        return page([folderItem('docs')]);
      },
    });
    const listing = createNamespaceListingSource(
      async () => client,
      () => brainId,
    );
    await listing.listPage(request(''));
    brainId = '0195ca00-0000-7000-8000-000000000002';
    asked.length = 0;

    await listing.readRevisions(['docs'], new AbortController().signal);
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['docs', 'r1']]),
    });
    expect(asked.map(({ route, folderIds }) => [route, folderIds])).toEqual([
      ['lookup', []],
      ['revisions', [otherDocs]],
    ]);
  });

  test('revisions a server cannot find read as unsupported, and a proxy page says something else answered', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer: () => Response = () => page([folderItem('docs')]);
    const { listing } = served(() => answer());
    await listing.listPage(request(''));

    answer = () => apiError(404, 'NOT_FOUND');
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toEqual({
      kind: 'unsupported',
    });
    answer = () =>
      new Response('<html>PROXY-SENTINEL</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      });
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toMatchObject({
      kind: 'http-error',
      title:
        'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
    });
  });
});

describe('the tree over the files listing', () => {
  const messages = {
    fallbackErrorTitle: 'Failed to load documents',
    couldNotReachServerTitle: 'Could not reach server',
  };

  async function settle(): Promise<void> {
    for (let index = 0; index < 10; index += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function tree(
    answer: (asked: Asked) => Response | Promise<Response>,
    pageSize = 50,
    { sort = DEFAULT_DIRECTORY_SORT, retainedEntryBudget = 1_000, folderLookahead = 0 } = {},
  ) {
    const { asked, listing } = served(answer);
    const controller = new FileTreeListingController({
      source: listing,
      pageSize,
      retainedEntryBudget,
      folderLookahead,
      isRelaunchInFlight: () => false,
    });
    controller.configure({
      visibility: { showHiddenFiles: false },
      sort,
      messages,
    });
    controller.start();
    const shown = () => controller.getSnapshot().entries.map(fileEntryToTreePath).sort();
    return { asked, controller, shown };
  }

  test.each([
    { refusal: 'a request limit', status: 429, code: 'TOO_MANY_REQUESTS', wait: 10 },
    { refusal: 'a busy server', status: 503, code: 'SERVICE_UNAVAILABLE', wait: 4 },
  ])(
    '$refusal on the first listing says files are being retried, and the tree comes back once the wait it named is over',
    async ({ status, code, wait }) => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let refusing = true;
      const { asked, controller, shown } = tree(() =>
        refusing
          ? apiError(status, code, 'SERVER-WORDS', undefined, { 'retry-after': `${wait}` })
          : page([documentItem('plan.md')]),
      );
      onTestFinished(() => {
        controller.dispose();
        vi.useRealTimers();
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getSnapshot()).toMatchObject({ loading: false, error: filesRetrying });

      refusing = false;
      await vi.advanceTimersByTimeAsync(wait * 1_000 - 100);
      expect(asked).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);

      expect(shown()).toEqual(['plan.md']);
      expect(controller.getSnapshot().error).toBeNull();
    },
  );

  function limitedTree(
    answer: (asked: Asked) => Response,
    { limited, retryAfter = '10', pageSize }: Limit & { retryAfter?: string; pageSize?: number },
  ) {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const limit: Limit = { limited };
    const sentAt: { readonly request: string; readonly at: number }[] = [];
    const startedAt = Date.now();
    const opened = tree((asked) => {
      const request = requestName(asked);
      sentAt.push({ request, at: Date.now() - startedAt });
      const refused = limit.limited(request);
      if (refused === false) return answer(asked);
      return apiError(429, 'TOO_MANY_REQUESTS', 'SERVER-WORDS', undefined, {
        'retry-after': refused === true ? retryAfter : refused,
      });
    }, pageSize);
    onTestFinished(() => {
      opened.controller.dispose();
      vi.useRealTimers();
    });
    return {
      ...opened,
      limit,
      sent: () => sentAt.splice(0).map(({ request }) => request),
      timesOf: (request: string) =>
        sentAt.filter((sent) => sent.request === request).map(({ at }) => at),
      notice: () => opened.controller.getSnapshot().error,
    };
  }

  interface Limit {
    limited: (request: string) => boolean | string;
  }

  function requestName({ route, query, ifNoneMatch }: Asked): string {
    if (route === 'revisions' || ifNoneMatch !== null) return 'check';
    if (route === 'lookup') return `address of ${query.get('path')}`;
    const folder =
      query.get('folderPath') ??
      ['docs', 'notes'].find((path) => fixtureId('folder', path) === query.get('folderId')) ??
      'root';
    return query.has('cursor') ? `${folder} from ${query.get('cursor')}` : folder;
  }

  const docsAndNotes = (asked: Asked): Response => {
    switch (requestName(asked)) {
      case 'check':
        return revisions(asked.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
      case 'docs':
        return page([documentItem('docs/plan.md')]);
      case 'notes':
        return page([documentItem('notes/today.md')]);
      default:
        return page([folderItem('docs'), folderItem('notes')]);
    }
  };

  const backedOff = [0, 2_000, 6_000, 14_000, 30_000, 60_000, 90_000];

  test.each([
    { named: 'a wait shorter than the back-off', retryAfter: '2', asked: backedOff },
    { named: 'a wait of zero', retryAfter: '0', asked: backedOff },
    { named: 'a date in the past', retryAfter: 'Thu, 01 Jan 2026 00:00:00 GMT', asked: backedOff },
    { named: 'a wait longer than the back-off', retryAfter: '40', asked: [0, 40_000, 80_000] },
  ])(
    'a server that keeps refusing with $named is asked again after the longer of the two',
    async ({ retryAfter, asked }) => {
      const { timesOf } = limitedTree(docsAndNotes, { limited: () => true, retryAfter });
      await vi.advanceTimersByTimeAsync(90_000);
      expect(timesOf('root')).toEqual(asked);
    },
  );

  test('files refused at the top while the folders of the open page load are listed once the wait is over', async () => {
    const { controller, shown, limit, sent, notice } = limitedTree(docsAndNotes, {
      limited: (request) => request === 'root',
    });
    controller.ensureDirectoriesLoaded(['docs']);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual(['docs/', 'docs/plan.md']);
    expect(notice()).toBe(filesRetrying);

    limit.limited = () => false;
    sent();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(sent()).toEqual(['root']);
    expect(shown()).toEqual(['docs/', 'docs/plan.md', 'notes/']);
    expect(notice()).toBeNull();
  });

  test.each([
    [502, 'BAD_GATEWAY'],
    [503, 'SERVICE_UNAVAILABLE'],
    [504, 'GATEWAY_TIMEOUT'],
  ])(
    'a second try after a gateway answers %i brings the first and next pages without an error',
    async (status, code) => {
      let slow = true;
      const { controller, shown, notice, sent } = limitedTree(
        ({ query }) => {
          if (slow) return apiError(status, code, 'Too slow');
          return query.has('cursor')
            ? page([documentItem('b.md')])
            : page([documentItem('a.md')], { nextCursor: 'page-2' });
        },
        { limited: () => false, pageSize: 1 },
      );
      await vi.advanceTimersByTimeAsync(999);
      expect(sent()).toEqual(['root']);
      expect(notice()).toBeNull();

      slow = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(sent()).toEqual(['root']);
      expect(shown()).toEqual(['a.md']);

      slow = true;
      controller.loadMore('');
      await vi.advanceTimersByTimeAsync(999);
      expect(sent()).toEqual(['root from page-2']);
      expect(shown()).toEqual(['a.md']);
      expect(notice()).toBeNull();

      slow = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(sent()).toEqual(['root from page-2']);
      expect(shown()).toEqual(['a.md', 'b.md']);
      expect(notice()).toBeNull();
    },
  );

  test('a second timeout of the top level shows the error, and nothing more is asked by itself', async () => {
    const { notice, timesOf } = limitedTree(() => apiError(504, 'GATEWAY_TIMEOUT', 'Too slow'), {
      limited: () => false,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(timesOf('root')).toEqual([0]);
    expect(notice()).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    expect(timesOf('root')).toEqual([0, 1_000]);
    expect(notice()).toBe('Too slow');

    await vi.advanceTimersByTimeAsync(90_000);
    expect(timesOf('root')).toEqual([0, 1_000]);
    expect(notice()).toBe('Too slow');
  });

  test('a wait that the server names for a folder opened while its read-ahead timed out is waited out', async () => {
    const { controller, shown, notice, timesOf } = limitedTree(
      (asked) => {
        if (requestName(asked) !== 'docs') return docsAndNotes(asked);
        if (timesOf('docs').length === 1) return apiError(504, 'GATEWAY_TIMEOUT', 'Too slow');
        if (timesOf('docs').length === 2)
          return apiError(503, 'SERVICE_UNAVAILABLE', 'SERVER-WORDS', undefined, {
            'retry-after': '10',
          });
        return page([documentItem('docs/plan.md')]);
      },
      { limited: () => false },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.prefetchFolder('docs/');
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(timesOf('docs')).toEqual([0, 0]);
    expect(notice()).toBe(filesRetrying);

    await vi.advanceTimersByTimeAsync(1);
    expect(timesOf('docs')).toEqual([0, 0, 10_000]);
    expect(shown()).toContain('docs/plan.md');
    expect(notice()).toBeNull();
  });

  test('a wait that the server names after a check for changes timed out is waited out', async () => {
    let failing = false;
    let timedOut = false;
    const { controller, shown, sent, notice } = limitedTree(
      () => {
        if (!failing) return page([documentItem('a.md')], { etag: '"e1"' });
        if (timedOut)
          return apiError(503, 'SERVICE_UNAVAILABLE', 'SERVER-WORDS', undefined, {
            'retry-after': '10',
          });
        timedOut = true;
        return apiError(504, 'GATEWAY_TIMEOUT', 'Too slow');
      },
      { limited: () => false },
    );
    await vi.advanceTimersByTimeAsync(0);
    failing = true;
    sent();
    void controller.recover();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent()).toEqual(['check', 'root']);
    expect(shown()).toEqual(['a.md']);
    expect(notice()).toBe(filesRetrying);

    failing = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toEqual(['root']);
    expect(notice()).toBeNull();
  });

  test('a refused next page of a long folder is asked for again, and the folder is not read from its start', async () => {
    const { controller, shown, limit, sent, notice } = limitedTree(
      ({ query }) =>
        query.has('cursor')
          ? page([documentItem('b.md')])
          : page([documentItem('a.md')], { nextCursor: 'page-2' }),
      { limited: (request) => request === 'root from page-2', pageSize: 1 },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.loadMore('');
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(filesRetrying);

    limit.limited = () => false;
    sent();
    controller.loadMore('');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(sent()).toEqual(['root from page-2']);
    expect(shown()).toEqual(['a.md', 'b.md']);
    expect(notice()).toBeNull();
  });

  test('a long folder whose next page and then re-read are refused keeps the notice until both are there', async () => {
    let first = 'a.md';
    const { controller, shown, limit, sent, notice } = limitedTree(
      ({ query }) =>
        query.has('cursor')
          ? page([documentItem('c.md')])
          : page([documentItem(first)], { nextCursor: 'page-2' }),
      { limited: (request) => request === 'root from page-2', pageSize: 1 },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.loadMore('');
    await vi.advanceTimersByTimeAsync(0);
    sent();
    first = 'b.md';
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['root']);
    expect(shown()).toEqual(['b.md']);
    expect(notice()).toBe(filesRetrying);

    limit.limited = () => true;
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['root']);

    limit.limited = () => false;
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toEqual(['root']);
    expect(notice()).toBe(filesRetrying);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sent()).toEqual(['root from page-2']);
    expect(shown()).toEqual(['b.md', 'c.md']);
    expect(notice()).toBeNull();
  });

  test('a tree whose check for changes is refused keeps its files, and catches up once the wait is over', async () => {
    let files = ['a.md'];
    const { controller, shown, limit, sent, notice, timesOf } = limitedTree(
      () =>
        page(
          files.map((path) => documentItem(path)),
          { etag: '"e1"' },
        ),
      { limited: () => false, retryAfter: '3' },
    );
    await vi.advanceTimersByTimeAsync(0);
    limit.limited = () => true;
    files = ['a.md', 'b.md'];
    sent();
    await controller.recover();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sent()).toEqual(['check', 'root', 'root']);
    expect(shown()).toEqual(['a.md']);
    expect(notice()).toBe(filesRetrying);

    limit.limited = () => false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(sent()).toEqual(['root']);
    expect(shown()).toEqual(['a.md', 'b.md']);
    expect(notice()).toBeNull();

    limit.limited = () => true;
    await controller.recover();
    await vi.advanceTimersByTimeAsync(3_000);
    const [refused, again] = timesOf('root');
    expect((again ?? 0) - (refused ?? 0)).toBe(3_000);
  });

  test('a folder refused for a long time is asked for less and less often, though another folder answers and files keep changing', async () => {
    const { controller, shown, limit, notice, timesOf } = limitedTree(docsAndNotes, {
      limited: (request) => request === 'docs',
      retryAfter: '2',
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.observeExpandedFolderPaths(['docs/', 'notes/']);
    for (let second = 0; second < 90; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      controller.handleFilesChanged(['notes']);
      await vi.advanceTimersByTimeAsync(0);
      expect(notice()).toBe(filesRetrying);
    }
    expect(timesOf('docs')).toEqual(backedOff);
    expect(timesOf('notes')).toHaveLength(91);

    limit.limited = () => false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(shown()).toContain('docs/plan.md');
    expect(notice()).toBeNull();
  });

  test('folders refused with different waits are both asked for after the longest', async () => {
    const waits = new Map([
      ['docs', '10'],
      ['notes', '2'],
    ]);
    const { controller, limit, sent, notice } = limitedTree(docsAndNotes, {
      limited: (request) => waits.get(request) ?? false,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.observeExpandedFolderPaths(['docs/', 'notes/']);
    await vi.advanceTimersByTimeAsync(0);
    limit.limited = () => false;
    sent();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toEqual(['docs', 'notes']);
    expect(notice()).toBeNull();
  });

  test('refused files are still asked for when the network drops on the next try', async () => {
    let connected = true;
    const { controller, shown, limit, notice } = limitedTree(
      (asked) => {
        if (!connected) throw new TypeError('Failed to fetch');
        return docsAndNotes(asked);
      },
      { limited: (request) => request === 'root' },
    );
    controller.ensureDirectoriesLoaded(['docs']);
    await vi.advanceTimersByTimeAsync(0);
    limit.limited = () => false;
    connected = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    connected = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shown()).toContain('notes/');
    expect(notice()).toBeNull();
  });

  test('the notice for refused files is back once a dropped connection is, while they are still refused', async () => {
    let connected = true;
    const { controller, notice } = limitedTree(
      (asked) => {
        if (!connected) throw new TypeError('Failed to fetch');
        return docsAndNotes(asked);
      },
      { limited: (request) => request === 'docs', retryAfter: '60' },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.observeExpandedFolderPaths(['docs/', 'notes/']);
    await vi.advanceTimersByTimeAsync(0);
    connected = false;
    controller.handleFilesChanged(['notes']);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    connected = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(notice()).toBe(filesRetrying);
  });

  test('files whose first listing was lost are not taken for none, and are asked for again though the folders of the open page answer', async () => {
    let rootLost = true;
    const { controller, shown, sent, notice } = limitedTree(
      (asked) => {
        if (rootLost && requestName(asked) === 'root') throw new TypeError('Failed to fetch');
        if (asked.route === 'lookup') return Response.json(folderItem('docs'));
        return requestName(asked) === 'docs' ? page([]) : docsAndNotes(asked);
      },
      { limited: () => false },
    );
    controller.ensureDirectoriesLoaded(['docs']);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['root', 'docs']);
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent()).toContain('root');
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    rootLost = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(shown()).toEqual(['docs/', 'notes/']);
    expect(notice()).toBeNull();
  });

  test('a folder whose listing was lost and that is gone once the connection is back takes the notice with it', async () => {
    let connected = false;
    const { controller, shown, notice } = limitedTree(
      (asked) => {
        if (!connected) throw new TypeError('Failed to fetch');
        return requestName(asked) === 'docs'
          ? apiError(404, 'NOT_FOUND')
          : page([folderItem('notes')]);
      },
      { limited: () => false },
    );
    controller.ensureDirectoriesLoaded(['docs']);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    connected = true;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(shown()).toEqual(['notes/']);
    expect(notice()).toBeNull();
  });

  test.for<{
    folder: string;
    answer: { folderRevision: string; nextCursor: string | null };
    listed: string[];
  }>([
    {
      folder: 'stayed as it was',
      answer: { folderRevision: 'r1', nextCursor: 'page-2' },
      listed: ['a.md', 'b.md'],
    },
    {
      folder: 'changed meanwhile',
      answer: { folderRevision: 'r2', nextCursor: 'page-2' },
      listed: ['a-new.md', 'b.md'],
    },
    {
      folder: 'fits its first page by now',
      answer: { folderRevision: 'r2', nextCursor: null },
      listed: ['a-new.md'],
    },
  ])(
    'a next page lost with the connection is made up for once it is back, when the folder $folder',
    async ({ answer, listed }) => {
      let lost = true;
      const { controller, shown, notice } = limitedTree(
        ({ query }) => {
          if (!query.has('cursor'))
            return lost
              ? page([documentItem('a.md')], { nextCursor: 'page-2' })
              : page([documentItem(listed[0] ?? '')], answer);
          if (lost) throw new TypeError('Failed to fetch');
          return page([documentItem('b.md')]);
        },
        { limited: () => false, pageSize: 1 },
      );
      await vi.advanceTimersByTimeAsync(0);
      controller.loadMore('');
      await vi.advanceTimersByTimeAsync(0);
      expect(notice()).toBe(messages.couldNotReachServerTitle);

      lost = false;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(shown()).toEqual(listed);
      expect(notice()).toBeNull();
    },
  );

  test('a next page lost with the connection outlasts a re-read of its folder that fails, and is asked for once one succeeds', async () => {
    let answer: (from: string | null) => Response = () =>
      page([documentItem('a.md')], { nextCursor: 'page-2' });
    const { controller, shown, notice } = limitedTree(({ query }) => answer(query.get('cursor')), {
      limited: () => false,
      pageSize: 1,
    });
    await vi.advanceTimersByTimeAsync(0);
    answer = () => {
      throw new TypeError('Failed to fetch');
    };
    controller.loadMore('');
    await vi.advanceTimersByTimeAsync(0);
    answer = () => apiError(500, 'INTERNAL_SERVER_ERROR', 'Fault');
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe('Fault');

    answer = (from) =>
      from === null
        ? page([documentItem('a.md')], { nextCursor: 'page-2' })
        : page([documentItem('b.md')]);
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual(['a.md', 'b.md']);
    expect(notice()).toBeNull();
  });

  test('a next page still on its way when its folder changes is asked for again after the re-read', async () => {
    const { controller, shown, sent } = limitedTree(
      ({ query }) =>
        query.has('cursor')
          ? page([documentItem('b.md')])
          : page([documentItem('a.md')], { nextCursor: 'page-2' }),
      { limited: () => false, pageSize: 1 },
    );
    await vi.advanceTimersByTimeAsync(0);
    sent();
    controller.loadMore('');
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['root', 'root from page-2']);
    expect(shown()).toEqual(['a.md', 'b.md']);
  });

  test('a re-read lost with the connection keeps the notice though the next page of the same folder answers', async () => {
    let first = 'a.md';
    let lost = false;
    const { controller, shown, notice } = limitedTree(
      ({ query }) => {
        if (query.has('cursor')) return page([documentItem('c.md')]);
        if (lost) throw new TypeError('Failed to fetch');
        return page([documentItem(first)], { nextCursor: 'page-2' });
      },
      { limited: () => false, pageSize: 1 },
    );
    await vi.advanceTimersByTimeAsync(0);
    first = 'b.md';
    lost = true;
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(0);
    controller.loadMore('');
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual(['a.md', 'c.md']);
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    lost = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(shown()).toContain('b.md');
    expect(notice()).toBeNull();
  });

  test.for([
    { other: 'answers', notes: () => page([documentItem('notes/today.md')]), left: null },
    { other: 'fails', notes: () => apiError(500, 'INTERNAL_SERVER_ERROR', 'Fault'), left: 'Fault' },
  ])(
    'a folder whose listing was lost keeps the notice and is asked for again though another folder $other',
    async ({ notes, left }) => {
      let docsLost = true;
      const { controller, shown, sent, notice } = limitedTree(
        (asked) => {
          if (docsLost && requestName(asked) === 'docs') throw new TypeError('Failed to fetch');
          return requestName(asked) === 'notes' ? notes() : docsAndNotes(asked);
        },
        { limited: () => false },
      );
      await vi.advanceTimersByTimeAsync(0);
      controller.observeExpandedFolderPaths(['docs/', 'notes/']);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent()).toContain('notes');
      expect(notice()).toBe(messages.couldNotReachServerTitle);

      docsLost = false;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(shown()).toContain('docs/plan.md');
      expect(notice()).toBe(left);
    },
  );

  test('a check for changes lost with the connection is made again though a folder turns out to be gone meanwhile', async () => {
    let files = ['a.md'];
    let lost = false;
    const { controller, shown, notice } = limitedTree(
      (asked) => {
        if (requestName(asked) === 'docs') return apiError(404, 'NOT_FOUND');
        if (lost) throw new TypeError('Failed to fetch');
        return page(
          files.map((path) => documentItem(path)),
          { etag: '"e1"', folderRevision: `r${files.length}` },
        );
      },
      { limited: () => false },
    );
    await vi.advanceTimersByTimeAsync(0);
    lost = true;
    files = ['a.md', 'b.md'];
    await controller.recover();
    controller.ensureDirectoriesLoaded(['docs']);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual(['a.md']);
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    lost = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(shown()).toEqual(['a.md', 'b.md']);
    expect(notice()).toBeNull();
  });

  test('a check for changes lost before any folder was listed leaves no notice once the folders are there', async () => {
    let lost = true;
    const { controller, shown, notice } = limitedTree(
      (asked) => {
        if (lost) throw new TypeError('Failed to fetch');
        return docsAndNotes(asked);
      },
      { limited: () => false },
    );
    controller.ensureDirectoriesLoaded(['docs']);
    await controller.recover();
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(messages.couldNotReachServerTitle);

    lost = false;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(shown()).toEqual(['docs/', 'docs/plan.md', 'notes/']);
    expect(notice()).toBeNull();
  });

  test.each([
    { failure: 'a timeout', answer: () => apiError(504, 'GATEWAY_TIMEOUT', 'Too slow') },
    { failure: 'a server fault', answer: () => apiError(500, 'INTERNAL_SERVER_ERROR', 'Fault') },
  ])(
    'a folder that failed to load with $failure keeps its error while another folder answers or a file action clears its own, until it is read or closed',
    async ({ answer }) => {
      let failing = true;
      const { controller, shown, notice } = limitedTree(
        (asked) => (failing && requestName(asked) === 'docs' ? answer() : docsAndNotes(asked)),
        { limited: () => false },
      );
      await vi.advanceTimersByTimeAsync(0);
      controller.observeExpandedFolderPaths(['docs/']);
      await vi.advanceTimersByTimeAsync(0);
      const failed = notice();
      expect(failed).not.toBeNull();

      controller.observeExpandedFolderPaths(['docs/', 'notes/']);
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toContain('notes/today.md');
      expect(notice()).toBe(failed);

      controller.setError('Network error — please try again');
      expect(notice()).toBe('Network error — please try again');
      controller.setError(null);
      expect(notice()).toBe(failed);

      controller.observeExpandedFolderPaths(['notes/']);
      expect(notice()).toBeNull();

      controller.observeExpandedFolderPaths(['docs/', 'notes/']);
      await vi.advanceTimersByTimeAsync(0);
      expect(notice()).toBe(failed);

      failing = false;
      controller.observeExpandedFolderPaths(['docs/', 'notes/']);
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toContain('docs/plan.md');
      expect(notice()).toBeNull();
    },
  );

  test('a folder that failed to load takes its error with it when an empty folder of the same name replaces it', async () => {
    let docs = folderItem('docs');
    const { controller, shown, notice } = limitedTree(
      (asked) =>
        requestName(asked) === 'docs'
          ? apiError(500, 'INTERNAL_SERVER_ERROR', 'Fault')
          : page([docs]),
      { limited: () => false },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe('Fault');

    docs = { ...folderItem('docs', false), id: fixtureId('folder', 'replacement') };
    void controller.reread('');
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual(['docs/']);
    expect(notice()).toBeNull();
  });

  test('a refused folder that is closed is not asked for again, and takes the notice with it', async () => {
    const { controller, sent, notice } = limitedTree(docsAndNotes, {
      limited: (request) => request === 'docs',
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.observeExpandedFolderPaths(['docs/', 'notes/']);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(filesRetrying);

    controller.observeExpandedFolderPaths(['notes/']);
    expect(notice()).toBeNull();
    sent();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent()).toEqual([]);
  });

  test('a listed folder closed while its re-read is refused answers whoever waits, and is read again when opened', async () => {
    let docs = 'docs/old.md';
    const { controller, shown, limit, sent, notice } = limitedTree(
      (asked) => (requestName(asked) === 'docs' ? page([documentItem(docs)]) : docsAndNotes(asked)),
      { limited: () => false },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.advanceTimersByTimeAsync(0);
    docs = 'docs/new.md';
    limit.limited = () => true;
    const answered = vi.fn();
    void controller.reread('docs').then(answered);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(filesRetrying);
    expect(answered).not.toHaveBeenCalled();

    controller.observeExpandedFolderPaths([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBeNull();
    expect(answered).toHaveBeenCalledOnce();

    limit.limited = () => false;
    sent();
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['docs']);
    expect(shown()).toEqual(['docs/', 'docs/new.md', 'notes/']);
  });

  test.each<{
    how: string;
    answer?: () => Response;
    end?: (controller: FileTreeListingController) => void;
  }>([
    { how: 'its files arriving', answer: () => page([documentItem('docs/plan.md')]) },
    { how: 'an error that names no wait', answer: () => apiError(500, 'INTERNAL') },
    { how: 'the folder being gone', answer: () => apiError(404, 'NOT_FOUND') },
    {
      how: 'the folder being closed',
      end: (controller) => controller.observeExpandedFolderPaths([]),
    },
    {
      how: 'the tree being closed',
      end: (controller) => {
        controller.dispose();
        controller.start();
      },
    },
  ])(
    'a long refusal that ends with $how is over, and the next one starts from the short wait',
    async ({ answer, end }) => {
      const { controller, limit, notice, sent, timesOf } = limitedTree(
        (asked) =>
          requestName(asked) === 'docs' && answer !== undefined ? answer() : docsAndNotes(asked),
        { limited: (request) => request === 'docs', retryAfter: '2' },
      );
      await vi.advanceTimersByTimeAsync(0);
      controller.observeExpandedFolderPaths(['docs/']);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(timesOf('docs')).toEqual([0, 2_000, 6_000, 14_000, 30_000]);
      expect(notice()).toBe(filesRetrying);

      limit.limited = () => false;
      end?.(controller);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(notice()).not.toBe(filesRetrying);
      sent();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent()).toEqual([]);

      limit.limited = (request) => request === 'notes';
      controller.observeExpandedFolderPaths(['notes/']);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent()).toEqual(['notes', 'notes']);
    },
  );

  test('a tree closed while its files are refused asks nothing more, and opens without the notice', async () => {
    const { controller, limit, sent, notice } = limitedTree(docsAndNotes, {
      limited: () => true,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.dispose();
    sent();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent()).toEqual([]);

    limit.limited = () => false;
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['root']);
    expect(notice()).toBeNull();
  });

  test('a refused folder that is gone by the next try takes the notice with it', async () => {
    let gone = false;
    const { controller, shown, limit, notice } = limitedTree(
      (asked) => {
        if (!gone) return docsAndNotes(asked);
        return requestName(asked) === 'docs'
          ? apiError(404, 'NOT_FOUND')
          : page([folderItem('notes')]);
      },
      { limited: (request) => request === 'docs' },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(filesRetrying);

    limit.limited = () => false;
    gone = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shown()).toEqual(['notes/']);
    expect(notice()).toBeNull();
  });

  test('a search refused midway pauses for the wait, then reads the folders it still misses', async () => {
    const { controller, shown, limit, sent, notice } = limitedTree(
      (asked) => {
        if (requestName(asked) === 'docs')
          return page([documentItem('docs/a.md')], { nextCursor: 'page-2' });
        if (requestName(asked) === 'docs from page-2') return page([documentItem('docs/b.md')]);
        return docsAndNotes(asked);
      },
      { limited: () => false },
    );
    await vi.advanceTimersByTimeAsync(0);
    limit.limited = (request) => request === 'docs';
    controller.setSearchActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(notice()).toBe(filesRetrying);
    expect(controller.getSnapshot().searchCoverage).toBe('loading');

    limit.limited = () => false;
    sent();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(shown()).toEqual(['docs/', 'docs/a.md', 'docs/b.md', 'notes/', 'notes/today.md']);
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
    expect(notice()).toBeNull();
  });

  test('Markdown siblings on different cursor pages keep distinct names and IDs through refresh', async () => {
    const md = documentItem('plan.md');
    const mdx = documentItem('plan.mdx');
    const { controller, shown } = tree(
      ({ query }) => (query.has('cursor') ? page([mdx]) : page([md], { nextCursor: 'more' })),
      1,
    );
    await vi.waitFor(() => expect(shown()).toEqual(['plan.md']));
    controller.loadMore('');
    await vi.waitFor(() => expect(shown()).toEqual(['plan.md', 'plan.mdx']));
    const checkSelection = () => {
      const { entries } = controller.getSnapshot();
      for (const file of [md, mdx]) {
        const action = resolveFileTreeSelectionAction(file.path, entries, {
          catalogDocuments: true,
        });
        expect(action).toEqual({ kind: 'document', path: file.path });
        if (action.kind === 'document')
          expect(targetIdentity({ kind: 'file', path: action.path }, entries).id).toBe(file.id);
      }
    };
    checkSelection();
    await controller.reread('');
    checkSelection();
    controller.dispose();
  });

  test('a moved folder read by ID cannot display its children under its former path', async () => {
    const docs = folderItem('docs');
    let moved = false;
    const { controller, shown } = tree(({ query }) => {
      if (query.get('folderId') === docs.id) return page([documentItem('archive/current.md')]);
      return page([moved ? { ...docs, path: 'archive' } : docs]);
    });
    await vi.waitFor(() => expect(shown()).toEqual(['docs/']));
    const observed = new Set<string>();
    const unsubscribe = controller.subscribe(() => {
      for (const path of shown()) observed.add(path);
    });
    moved = true;
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.waitFor(() => expect(shown()).toEqual(['archive/']));
    expect(observed.has('docs/current.md')).toBe(false);
    unsubscribe();
    controller.dispose();
  });

  test('loading more after a move uses the new occupant of the expanded path', async () => {
    const docs = folderItem('docs');
    const replacement = { ...docs, id: fixtureId('folder', 'replacement') };
    let moved = false;
    const { controller, shown } = tree(({ query }) => {
      if (query.get('folderId') === docs.id)
        return moved
          ? page([documentItem('archive/b.md')])
          : page([documentItem('docs/a.md')], { nextCursor: 'docs-next' });
      if (query.get('folderId') === replacement.id)
        return page([documentItem('docs/replacement.md')]);
      return page(moved ? [{ ...docs, path: 'archive' }, replacement] : [docs]);
    });
    await vi.waitFor(() => expect(shown()).toEqual(['docs/']));
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.waitFor(() => expect(shown()).toContain('docs/a.md'));
    moved = true;
    controller.loadMore('docs/');
    await vi.waitFor(() => expect(shown()).toEqual(['archive/', 'docs/', 'docs/replacement.md']));
    controller.dispose();
  });

  test('nested aliases that reach the same subfolder can both be expanded', async () => {
    const { controller, shown } = tree(({ query }) => {
      const path = query.get('folderPath');
      if (path === 'outer')
        return page(
          ['left', 'right'].map((name) =>
            linkItem(`linked/${name}`, '../target', {
              kind: 'folder',
              folderId: fixtureId('folder', 'target'),
            }),
          ),
        );
      if (path === 'outer/left' || path === 'outer/right') return page([folderItem('target/sub')]);
      if (path?.endsWith('/sub') || query.has('folderId'))
        return page([documentItem('target/sub/item.md')]);
      return page([
        linkItem('outer', 'linked', { kind: 'folder', folderId: fixtureId('folder', 'linked') }),
      ]);
    });
    await vi.waitFor(() => expect(shown()).toEqual(['outer/']));
    controller.observeExpandedFolderPaths(['outer/']);
    await vi.waitFor(() => expect(shown()).toContain('outer/right/'));
    const expanded = ['outer/', 'outer/left/', 'outer/right/'];
    controller.observeExpandedFolderPaths(expanded);
    await vi.waitFor(() =>
      expect(shown()).toEqual(expect.arrayContaining(['outer/left/sub/', 'outer/right/sub/'])),
    );
    controller.observeExpandedFolderPaths([...expanded, 'outer/left/sub/']);
    await vi.waitFor(() => expect(shown()).toContain('outer/left/sub/item.md'));
    controller.observeExpandedFolderPaths([...expanded, 'outer/left/sub/', 'outer/right/sub/']);
    await vi.waitFor(() => expect(shown()).toContain('outer/right/sub/item.md'));
    expect(shown()).toContain('outer/left/sub/item.md');
    controller.dispose();
  });

  test('a cursor issued before a folder gets its ID keeps the path selector', async () => {
    const root = Promise.withResolvers<Response>();
    const { controller, shown, asked } = tree(({ query }) => {
      if (query.get('cursor')) return page([documentItem('docs/b.md')]);
      if (query.get('folderPath'))
        return page([documentItem('docs/a.md')], { nextCursor: 'cursor' });
      return root.promise;
    }, 1);
    controller.ensureDirectoriesLoaded(['docs']);
    await vi.waitFor(() => expect(shown()).toContain('docs/a.md'));
    root.resolve(page([folderItem('docs')]));
    await vi.waitFor(() => expect(controller.getSnapshot().loading).toBe(false));
    controller.loadMore('docs/');
    await vi.waitFor(() => expect(shown()).toContain('docs/b.md'));
    expect(asked.at(-1)?.query.get('folderPath')).toBe('docs');
    controller.dispose();
  });

  test('a new folder at the same path never inherits the old folder’s children or cursor', async () => {
    const original = fixtureId('folder', 'docs');
    const replacement = fixtureId('folder', 'replacement');
    let id = original;
    const { controller, shown, asked } = tree(({ query }) => {
      if (query.get('folderId') === original)
        return page([documentItem('docs/old.md')], { nextCursor: 'old-cursor' });
      if (query.get('folderId') === replacement) return page([documentItem('docs/new.md')]);
      return page([{ ...folderItem('docs'), id }]);
    }, 1);
    await settle();
    controller.observeExpandedFolderPaths(['docs/']);
    await settle();
    expect(shown()).toEqual(['docs/', 'docs/old.md']);
    id = replacement;
    controller.handleFilesChanged(['']);
    await settle();
    expect(shown()).toEqual(['docs/', 'docs/new.md']);
    expect(asked.at(-1)?.query.get('cursor')).toBeNull();
    expect(controller.getSnapshot().directoriesWithMore.size).toBe(0);
    controller.dispose();
  });

  test('a folder removed on the server is pruned once recovery reads it as gone', async () => {
    let archiveExists = true;
    const archive = fixtureId('folder', 'archive');
    const { controller, shown } = tree((next) => {
      if (next.route === 'revisions')
        return revisions(
          next.folderIds.map((folderId) => ({
            folderId,
            revision: folderId === archive && !archiveExists ? null : 'r1',
          })),
        );
      return next.query.get('folderId') === archive
        ? page([documentItem('archive/old.md')])
        : page([folderItem('archive'), documentItem('keep.md')]);
    });
    await settle();
    controller.observeExpandedFolderPaths(['archive/']);
    await settle();
    expect(shown()).toEqual(['archive/', 'archive/old.md', 'keep.md']);

    archiveExists = false;
    await controller.recover();
    await settle();

    expect(shown()).toEqual(['keep.md']);
    controller.dispose();
  });

  test('recovery refreshes a folder opened by its path whose row sits on a page of its parent the tree never loaded', async () => {
    let deepRevision = 'r1';
    const deepFiles = [documentItem('deep/old.md')];
    const { controller, shown } = tree((next) => {
      if (next.route === 'lookup') return Response.json(folderItem('deep'));
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: deepRevision })));
      if (next.query.get('folderPath') === 'deep')
        return page(deepFiles, { folderRevision: deepRevision });
      return next.query.get('cursor') === null
        ? page([folderItem('alpha')], { nextCursor: 'more' })
        : page([folderItem('deep')]);
    }, 1);
    await settle();
    controller.ensureDirectoriesLoaded(['deep']);
    await settle();
    expect(shown()).toEqual(['alpha/', 'deep/', 'deep/old.md']);

    deepFiles.push(documentItem('deep/new.md'));
    deepRevision = 'r2';
    await controller.recover();
    await settle();

    expect(shown()).toEqual(['alpha/', 'deep/', 'deep/new.md', 'deep/old.md']);
    controller.dispose();
  });

  test.for<[string, { readonly successor: string | null; readonly after: readonly string[] }]>([
    ['leaves', { successor: null, after: ['alpha/'] }],
    [
      'gives way to the folder that took its name',
      { successor: fixtureId('folder', 'successor'), after: ['alpha/', 'deep/', 'deep/new.md'] },
    ],
  ])(
    'a folder opened by its path that was moved away at the same revision %s on a recovery, and is looked up again only then',
    async ([, { successor, after }]) => {
      const original = fixtureId('folder', 'deep');
      let holder: string | null = original;
      const { asked, controller, shown } = tree((next) => {
        if (next.route === 'lookup')
          return holder === null
            ? apiError(404, 'NOT_FOUND', 'Folder not found', { resource: 'folder' })
            : Response.json({ ...folderItem('deep'), id: holder });
        if (next.route === 'revisions')
          return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
        if (next.query.get('folderPath') === 'deep')
          return page([documentItem(holder === original ? 'deep/old.md' : 'deep/new.md')]);
        return page([folderItem('alpha')], {
          nextCursor: 'more',
          folderRevision: holder === original ? 'r1' : 'r2',
        });
      }, 1);
      onTestFinished(() => controller.dispose());
      await settle();
      controller.ensureDirectoriesLoaded(['deep']);
      await settle();
      await controller.recover();
      await settle();
      expect(shown()).toEqual(['alpha/', 'deep/', 'deep/old.md']);
      asked.length = 0;
      await controller.recover();
      await settle();
      expect(asked.map(({ route }) => route)).toEqual(['files', 'revisions']);

      holder = successor;
      await controller.recover();
      await settle();

      expect(shown()).toEqual(after);
    },
  );

  test.for<[string, (controller: FileTreeListingController) => void]>([
    ['a check for changes', (controller) => void controller.recover()],
    ['a re-read of its parent', (controller) => controller.handleFilesChanged([''])],
  ])(
    'a folder replaced by one of the same name and revision is read again after %s, though a file is deleted here before the answer',
    async ([, check]) => {
      const lookup = Promise.withResolvers<void>();
      let rootFiles = [documentItem('bin.md')];
      let deepFiles = [documentItem('deep/old.md')];
      const { asked, controller, shown } = tree(async (next) => {
        if (next.route === 'lookup') {
          await lookup.promise;
          return Response.json(folderItem('deep'));
        }
        if (next.route === 'revisions')
          return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
        if (next.query.get('folderPath') === 'deep')
          return page(deepFiles, { folderRevision: 'r1' });
        return page(rootFiles, { nextCursor: 'more', folderRevision: 'r1' });
      }, 1);
      onTestFinished(() => controller.dispose());
      await settle();
      controller.ensureDirectoriesLoaded(['deep']);
      await settle();
      expect(shown()).toEqual(['bin.md', 'deep/', 'deep/old.md']);

      deepFiles = [documentItem('deep/new.md')];
      check(controller);
      await settle();
      expect(asked.at(-1)?.route).toBe('lookup');
      rootFiles = [documentItem('keep.md')];
      controller.setEntries((entries) =>
        entries.filter((entry) => fileEntryToTreePath(entry) !== 'bin.md'),
      );
      lookup.resolve();
      await settle();

      expect(asked.filter(({ route }) => route === 'lookup')).toHaveLength(1);
      expect(shown()).toEqual(['deep/', 'deep/new.md', 'keep.md']);
    },
  );

  test.for<[string, (controller: FileTreeListingController) => void | Promise<void>]>([
    ['on a recovery', (controller) => controller.recover()],
    ['when its parent changes', (controller) => controller.handleFilesChanged([''])],
  ])(
    'a folder opened by its path shows the folder that replaced it %s, each time, though all stand at the same revision',
    async ([, learnTheFolderId]) => {
      let children = 'old';
      const { controller, shown } = tree((next) => {
        if (next.route === 'lookup')
          return Response.json({ ...folderItem('deep'), id: fixtureId('folder', children) });
        if (next.route === 'revisions')
          return revisions(
            next.folderIds.map((folderId) => ({
              folderId,
              revision: folderId === fixtureId('folder', children) ? 'r1' : null,
            })),
          );
        if (next.query.get('folderPath') === 'deep')
          return page([documentItem(`deep/${children}.md`)]);
        return page([folderItem('alpha')], { nextCursor: 'more' });
      }, 1);
      await settle();
      controller.ensureDirectoriesLoaded(['deep']);
      await settle();
      expect(shown()).toEqual(['alpha/', 'deep/', 'deep/old.md']);

      for (const replacement of ['new', 'newer']) {
        children = replacement;
        await learnTheFolderId(controller);
        await settle();

        expect(shown()).toEqual(['alpha/', 'deep/', `deep/${replacement}.md`]);
      }
      controller.dispose();
    },
  );

  test.for<[string, { readonly firstAnswered: 0 | 1; readonly crossing: boolean }]>([
    ['both at once, the earlier check first', { firstAnswered: 0, crossing: true }],
    ['both at once, the later check first', { firstAnswered: 1, crossing: true }],
    ['one after the other, the earlier check first', { firstAnswered: 0, crossing: false }],
    ['one after the other, the later check first', { firstAnswered: 1, crossing: false }],
  ])(
    'a folder opened by its path stays and shows the folder that replaced it when two checks learn that the old one is gone %s',
    async ([, { firstAnswered, crossing }]) => {
      const old = fixtureId('folder', 'old');
      const replacement = fixtureId('folder', 'replacement');
      let current = old;
      const oldGone: PromiseWithResolvers<void>[] = [];
      const lookup = Promise.withResolvers<void>();
      const { controller, shown } = tree(async (next) => {
        if (next.route === 'lookup') {
          if (current === replacement) await lookup.promise;
          return Response.json({ ...folderItem('deep'), id: current });
        }
        if (next.route === 'revisions') {
          if (current === replacement && next.folderIds.includes(old)) {
            const answer = Promise.withResolvers<void>();
            oldGone.push(answer);
            await answer.promise;
          }
          return revisions(
            next.folderIds.map((folderId) => ({
              folderId,
              revision: folderId === current ? 'r1' : null,
            })),
          );
        }
        if (next.query.get('folderPath') === 'deep')
          return page([documentItem(current === old ? 'deep/old.md' : 'deep/new.md')]);
        return page([folderItem('alpha')], { nextCursor: 'more' });
      }, 1);
      onTestFinished(() => controller.dispose());
      await settle();
      controller.ensureDirectoriesLoaded(['deep']);
      await settle();
      await controller.recover();
      await settle();
      expect(shown()).toEqual(['alpha/', 'deep/', 'deep/old.md']);

      current = replacement;
      const recovery = controller.recover();
      await vi.waitFor(() => expect(oldGone).toHaveLength(1));
      controller.handleFilesChanged(['']);
      await vi.waitFor(() => expect(oldGone).toHaveLength(2));
      if (!crossing) lookup.resolve();
      oldGone[firstAnswered]?.resolve();
      await settle();
      oldGone[1 - firstAnswered]?.resolve();
      await settle();
      lookup.resolve();
      await recovery;
      await settle();

      expect(shown()).toEqual(['alpha/', 'deep/', 'deep/new.md']);
    },
  );

  test.for<[string, { readonly checksBefore: number }]>([
    ['before two checks for changes', { checksBefore: 0 }],
    ['between two checks for changes', { checksBefore: 1 }],
  ])(
    'a folder replaced by one of the same name and revision while its first listing is on its way, %s, shows the new files',
    async ([, { checksBefore }]) => {
      const listing = Promise.withResolvers<void>();
      let children = 'old';
      const { asked, controller, shown } = tree(async (next) => {
        if (next.route === 'lookup')
          return Response.json({ ...folderItem('deep'), id: fixtureId('folder', children) });
        if (next.route === 'revisions')
          return revisions(
            next.folderIds.map((folderId) => ({
              folderId,
              revision: folderId === fixtureId('folder', children) ? 'r1' : null,
            })),
          );
        if (next.query.get('folderPath') === 'deep') {
          const answer = page([documentItem(`deep/${children}.md`)]);
          await listing.promise;
          return answer;
        }
        return page([folderItem('alpha')], { nextCursor: 'more' });
      }, 1);
      onTestFinished(() => controller.dispose());
      await settle();
      controller.ensureDirectoriesLoaded(['deep']);
      await vi.waitFor(() => expect(asked.at(-1)?.query.get('folderPath')).toBe('deep'));

      for (let check = 0; check < 2; check += 1) {
        if (check === checksBefore) children = 'new';
        await controller.recover();
      }
      listing.resolve();
      await settle();

      expect(shown()).toEqual(['alpha/', 'deep/', 'deep/new.md']);
      expect(asked.filter(({ query }) => query.get('folderPath') === 'deep')).toHaveLength(2);
    },
  );

  test('a change before the open folder is read by path is covered by its first listing', async () => {
    const { asked, controller, shown } = tree(({ query }) =>
      query.has('folderPath') || query.has('folderId')
        ? page([documentItem('docs/new.md')])
        : page([folderItem('docs')]),
    );
    onTestFinished(() => controller.dispose());
    const ready = Promise.withResolvers<void>();
    const unsubscribe = controller.subscribe(() => {
      if (shown().includes('docs/new.md') && !controller.getSnapshot().loading) ready.resolve();
    });
    onTestFinished(unsubscribe);
    controller.ensureDirectoriesLoaded(['docs']);
    controller.handleFilesChanged(['', 'docs']);

    await ready.promise;

    expect(asked.map(({ query }) => query.get('folderPath'))).toEqual([null, 'docs']);
  });

  test.each([
    { news: 'before it goes out', sent: false, failed: false },
    { news: 'while it is on its way', sent: true, failed: false },
    { news: 'after it has failed', sent: true, failed: true },
  ])(
    'a first listing that fails is asked for again when news of a change comes $news',
    async ({ sent, failed }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const failing = Promise.withResolvers<void>();
      const { asked, controller, shown } = tree(async () => {
        if (asked.length > 1) return page([documentItem('new.md'), documentItem('top.md')]);
        await failing.promise;
        return apiError(500, 'INTERNAL_SERVER_ERROR', 'Fault');
      });
      onTestFinished(() => controller.dispose());
      if (sent) await settle();
      if (failed) {
        failing.resolve();
        await settle();
      }
      controller.handleFilesChanged(['']);
      failing.resolve();
      await settle();

      expect(shown()).toEqual(['new.md', 'top.md']);
      expect(controller.getSnapshot().error).toBeNull();
      expect(asked).toHaveLength(2);
    },
  );

  test('a first listing that failed is not asked for again at a change in another folder', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { asked, controller } = tree(() => apiError(500, 'INTERNAL_SERVER_ERROR', 'Fault'));
    onTestFinished(() => controller.dispose());
    await settle();
    controller.handleFilesChanged(['docs']);
    await settle();

    expect(asked).toHaveLength(1);
  });

  test('a first listing lost with the connection waits for the reconnect, also when news of a change comes', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { asked, controller, shown } = tree(() => {
      if (asked.length === 1) throw new TypeError('Failed to fetch');
      return page([documentItem('top.md')]);
    });
    onTestFinished(() => {
      controller.dispose();
      vi.useRealTimers();
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.handleFilesChanged(['']);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(shown()).toEqual(['top.md']);
  });

  test.each([
    { when: 'while connecting', sent: false, besides: null, reads: 1 },
    { when: 'after dispatch', sent: true, besides: null, reads: 2 },
    { when: 'alongside an explicit reread', sent: false, besides: 'reread', reads: 2 },
    { when: 'after dispatch, ahead of a refused check,', sent: true, besides: 'check', reads: 3 },
  ])(
    'a scoped root change $when shows the new page without redundant reads',
    async ({ sent, besides, reads }) => {
      const paused = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const loaded = Promise.withResolvers<void>();
      const files = [documentItem('top.md')];
      const hold = () => {
        paused.resolve();
        return release.promise;
      };
      const { asked, client } = served(async ({ query }) => {
        if (query.get('limit') === '1') return apiError(429, 'TOO_MANY_REQUESTS', 'SERVER-WORDS');
        const snapshot = page(files, { folderRevision: String(files.length) });
        if (sent) await hold();
        return snapshot;
      });
      const controller = new FileTreeListingController({
        source: createNamespaceListingSource(
          async () => {
            if (!sent) await hold();
            return client;
          },
          () => BRAIN_ID,
        ),
        pageSize: 50,
        retainedEntryBudget: 1_000,
        isRelaunchInFlight: () => false,
      });
      controller.configure({
        visibility: { showHiddenFiles: false },
        sort: DEFAULT_DIRECTORY_SORT,
        messages,
      });
      const unsubscribe = controller.subscribe(() => {
        if (!controller.getSnapshot().loading) loaded.resolve();
      });
      onTestFinished(() => {
        unsubscribe();
        controller.dispose();
        release.resolve();
      });

      controller.start();
      await paused.promise;
      expect(asked).toHaveLength(sent ? 1 : 0);
      files.push(documentItem('new.md'));
      const requested = besides === 'reread' ? controller.reread('') : undefined;
      controller.handleFilesChanged(['']);
      if (besides === 'check') await controller.recover();
      release.resolve();
      await loaded.promise;
      await requested;

      expect(controller.getSnapshot().entries.map(fileEntryToTreePath).sort()).toEqual([
        'new.md',
        'top.md',
      ]);
      expect(asked).toHaveLength(reads);
    },
  );

  test.each([
    { when: 'before the first read', during: false, changed: false, limits: ['50'] },
    { when: 'during an unchanged read', during: true, changed: false, limits: ['50', '1'] },
    { when: 'after a new page arrives', during: true, changed: true, limits: ['50', '1', '50'] },
  ])(
    'root recovery $when shows the latest pages without redundant reads',
    async ({ during, changed, limits }) => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const loaded = Promise.withResolvers<void>();
      const files = [documentItem('top.md')];
      const { asked, controller, shown } = tree(async ({ query }) => {
        const limit = Number(query.get('limit'));
        const snapshot = page(files.slice(0, limit), {
          folderRevision: String(files.length),
          nextCursor: files.length > limit ? 'more' : null,
        });
        if (asked.length === 1) {
          started.resolve();
          await release.promise;
        }
        return snapshot;
      });
      const unsubscribe = controller.subscribe(() => {
        if (!controller.getSnapshot().loading) loaded.resolve();
      });
      onTestFinished(() => {
        unsubscribe();
        controller.dispose();
        release.resolve();
      });

      if (during) await started.promise;
      if (changed) files.push(documentItem('new.md'));
      await controller.recover();
      release.resolve();
      await loaded.promise;

      expect(shown()).toEqual(changed ? ['new.md', 'top.md'] : ['top.md']);
      expect(asked.map(({ query }) => query.get('limit'))).toEqual(limits);
    },
  );

  test('a page added while the first listing is on its way is shown when that listing arrives before the check for changes', async () => {
    const listing = Promise.withResolvers<void>();
    const check = Promise.withResolvers<void>();
    const files = [documentItem('top.md')];
    const { asked, controller, shown } = tree(async ({ query }) => {
      const answer = page(files, { folderRevision: String(files.length) });
      if (asked.length === 1) await listing.promise;
      else if (query.get('limit') === '1') await check.promise;
      return answer;
    });
    onTestFinished(() => controller.dispose());
    await settle();
    files.push(documentItem('new.md'));
    const checked = controller.recover();
    await settle();
    expect(asked.map(({ query }) => query.get('limit'))).toEqual(['50', '1']);

    listing.resolve();
    await settle();
    expect(shown()).toEqual(['top.md']);
    check.resolve();
    await checked;
    await settle();

    expect(shown()).toEqual(['new.md', 'top.md']);
  });

  test.each([
    { by: 'the next return to the window', channel: 'opens meanwhile', openAtStart: false },
    { by: 'the next return to the window', channel: 'was open before', openAtStart: true },
    { by: 'a search in Files', channel: 'was open before', openAtStart: true },
  ])(
    'a refused check leaves the first list of the top folder alone and sets off no other reads, and $by brings what it missed, when the change channel $channel',
    async ({ by, openAtStart }) => {
      vi.useFakeTimers();
      let isOpen = openAtStart;
      const channel = bindSystemChannel(() => isOpen);
      const listing = Promise.withResolvers<void>();
      const files = [folderItem('docs'), documentItem('top.md')];
      let refusing = true;
      const { asked, controller, shown } = tree(
        async (next) => {
          const inDocs = requestName(next) === 'docs';
          const answer = page(inDocs ? [documentItem('docs/plan.md')] : files, {
            folderRevision: String(files.length),
          });
          if (asked.length === 1) await listing.promise;
          else if (refusing) return apiError(429, 'TOO_MANY_REQUESTS', 'SERVER-WORDS');
          return answer;
        },
        50,
        { folderLookahead: 16 },
      );
      onTestFinished(() => {
        controller.dispose();
        channel.release();
        vi.useRealTimers();
      });
      await vi.advanceTimersByTimeAsync(0);
      files.push(documentItem('new.md'));
      if (!openAtStart) {
        isOpen = true;
        channel.live();
      }
      await controller.recover();
      listing.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(shown()).toEqual(['docs/', 'top.md']);
      expect(controller.getSnapshot()).toMatchObject({ loading: false, error: null });
      expect(asked.map(({ query }) => query.get('limit'))).toEqual(['50', '1']);

      refusing = false;
      if (by === 'a search in Files') controller.setSearchActive(true);
      else controller.handleResume();
      await vi.advanceTimersByTimeAsync(0);

      expect(shown()).toEqual(expect.arrayContaining(['docs/', 'new.md', 'top.md']));
    },
  );

  test.each([
    { why: 'it went out after the news of a change', checks: [], again: false },
    { why: 'its last check was answered', checks: ['refused', 'answered'], again: false },
    { why: 'its last check was refused', checks: ['answered', 'refused'], again: true },
  ])(
    'the next return to the window checks a first list of the top folder again: $again, when $why',
    async ({ checks, again }) => {
      vi.useFakeTimers();
      const channel = bindSystemChannel(() => true);
      const listing = Promise.withResolvers<void>();
      const { asked, controller, shown } = tree(async () => {
        const check = checks[asked.length - 2];
        if (asked.length === 1) await listing.promise;
        return check === 'refused'
          ? apiError(429, 'TOO_MANY_REQUESTS', 'SERVER-WORDS')
          : page([documentItem('top.md')], { folderRevision: 'r1' });
      });
      onTestFinished(() => {
        controller.dispose();
        channel.release();
        vi.useRealTimers();
      });
      if (checks.length === 0) controller.handleFilesChanged(['']);
      await vi.advanceTimersByTimeAsync(0);
      for (const _ of checks) await controller.recover();
      listing.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(shown()).toEqual(['top.md']);
      expect(asked).toHaveLength(1 + checks.length);
      controller.handleResume();
      await vi.advanceTimersByTimeAsync(0);

      expect(asked.length > 1 + checks.length).toBe(again);
    },
  );

  test('a first list of the top folder that fails is asked for again when a check was refused meanwhile', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const listing = Promise.withResolvers<void>();
    const { asked, controller, shown } = tree(async () => {
      const refused = asked.length <= 2;
      if (asked.length === 1) await listing.promise;
      return refused
        ? apiError(500, 'INTERNAL_SERVER_ERROR', 'Fault')
        : page([documentItem('top.md')]);
    });
    onTestFinished(() => controller.dispose());
    await settle();
    await controller.recover();
    expect(asked).toHaveLength(2);
    listing.resolve();
    await settle();

    expect(shown()).toEqual(['top.md']);
  });

  test('a refused check brings a second listing of a folder whose first is on its way', async () => {
    const listing = Promise.withResolvers<void>();
    const files = [documentItem('docs/plan.md')];
    const { asked, controller, shown } = tree(async (next) => {
      if (requestName(next) === 'check') return apiError(429, 'TOO_MANY_REQUESTS', 'SERVER-WORDS');
      if (requestName(next) !== 'docs') return page([folderItem('docs')]);
      const answer = page(files);
      await listing.promise;
      return answer;
    });
    onTestFinished(() => controller.dispose());
    await settle();
    controller.observeExpandedFolderPaths(['docs/']);
    await settle();
    files.push(documentItem('docs/new.md'));
    await controller.recover();
    expect(asked.map(requestName)).toContain('check');
    listing.resolve();
    await settle();

    expect(shown()).toEqual(['docs/', 'docs/new.md', 'docs/plan.md']);
  });

  test('a folder that two checks for changes find unchanged while its first listing is on its way is listed once', async () => {
    const listing = Promise.withResolvers<void>();
    const { asked, controller, shown } = tree(async (next) => {
      if (requestName(next) === 'docs') await listing.promise;
      return docsAndNotes(next);
    });
    onTestFinished(() => controller.dispose());
    await settle();
    controller.observeExpandedFolderPaths(['docs/']);
    await settle();

    await controller.recover();
    await controller.recover();
    listing.resolve();
    await settle();

    expect(shown()).toEqual(['docs/', 'docs/plan.md', 'notes/']);
    expect(asked.filter((next) => requestName(next) === 'docs')).toHaveLength(1);
  });

  test('a first listing refused after two checks for changes is asked for again once the wait it named is over, not before', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const listing = Promise.withResolvers<void>();
    let refusing = true;
    const { asked, controller, shown } = tree(async (next) => {
      if (next.route === 'lookup') return Response.json(folderItem('deep'));
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
      if (next.query.get('folderPath') !== 'deep')
        return page([folderItem('alpha')], { nextCursor: 'more' });
      await listing.promise;
      return refusing
        ? apiError(429, 'TOO_MANY_REQUESTS', 'SERVER-WORDS', undefined, { 'retry-after': '10' })
        : page([documentItem('deep/plan.md')]);
    }, 1);
    onTestFinished(() => {
      controller.dispose();
      vi.useRealTimers();
    });
    const listed = () => asked.filter(({ query }) => query.get('folderPath') === 'deep');
    await vi.advanceTimersByTimeAsync(0);
    controller.ensureDirectoriesLoaded(['deep']);
    await vi.advanceTimersByTimeAsync(0);

    await controller.recover();
    await controller.recover();
    listing.resolve();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(listed()).toHaveLength(1);

    refusing = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(listed()).toHaveLength(2);
    expect(shown()).toEqual(['alpha/', 'deep/', 'deep/plan.md']);
  });

  test('a folder trimmed back to its first page keeps the rows of the first page the server sent', async () => {
    const pages: Record<string, readonly unknown[][]> = {
      '': [
        [folderItem('beta'), folderItem('alpha')],
        [documentItem('b.md'), documentItem('a.md')],
      ],
      beta: [[documentItem('beta/inside.md')]],
    };
    const { controller, shown } = tree(
      (next) => {
        const folder =
          pages[next.query.get('folderId') === fixtureId('folder', 'beta') ? 'beta' : ''] ?? [];
        const index = Number(next.query.get('cursor') ?? '0');
        return page(folder[index] ?? [], {
          nextCursor: index + 1 < folder.length ? String(index + 1) : null,
        });
      },
      2,
      { sort: { ...DEFAULT_DIRECTORY_SORT, reverse: true }, retainedEntryBudget: 3 },
    );
    await settle();
    controller.loadMore('');
    await settle();
    expect(shown()).toEqual(['a.md', 'alpha/', 'b.md', 'beta/']);

    controller.observeExpandedFolderPaths(['beta/']);
    await settle();
    expect(shown()).toEqual(['alpha/', 'beta/', 'beta/inside.md']);

    controller.loadMore('');
    await settle();
    expect(shown()).toEqual(['a.md', 'alpha/', 'b.md', 'beta/', 'beta/inside.md']);
    controller.dispose();
  });

  test('a listing that changed while it was paged is read again from its first page and on to the page asked for', async () => {
    let generation = 1;
    const firstPages: string[] = [];
    const { controller, shown } = tree((next) => {
      const cursor = next.query.get('cursor');
      if (cursor === null) {
        firstPages.push(`generation-${generation}`);
        return page([documentItem(`a-${generation}.md`)], { nextCursor: `after-${generation}` });
      }
      if (cursor !== `after-${generation}`)
        return apiError(412, 'PRECONDITION_FAILED', 'Changed', {
          reason: 'listing_changed',
          type: 'urn:openknowledge:error:listing-changed',
        });
      return page([documentItem(`b-${generation}.md`)]);
    }, 1);
    await settle();
    expect(shown()).toEqual(['a-1.md']);

    generation = 2;
    controller.loadMore('');
    await settle();

    expect(firstPages).toEqual(['generation-1', 'generation-2']);
    expect(shown()).toEqual(['a-2.md', 'b-2.md']);
    controller.dispose();
  });

  test.for<[string, (controller: FileTreeListingController) => void, string]>([
    ['scrolling', (controller) => controller.loadMore(''), 'idle'],
    ['a search', (controller) => controller.setSearchActive(true), 'partial'],
  ])(
    'a folder that changes under every next page of %s stops being asked, and says that it is not complete',
    async ([, readOn, searchCoverage]) => {
      const { asked, controller, shown } = tree(async (next) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return next.query.has('cursor')
          ? apiError(412, 'PRECONDITION_FAILED', 'Changed', {
              reason: 'listing_changed',
              type: 'urn:openknowledge:error:listing-changed',
            })
          : page([documentItem('a.md')], { nextCursor: 'page-2' });
      }, 1);
      onTestFinished(() => controller.dispose());
      await settle();
      for (const ask of [readOn, () => controller.recover()]) {
        const askedBefore = asked.length;
        void ask(controller);
        for (let index = 0; index < 5; index += 1) await settle();
        const askedInAll = asked.length;
        expect(askedInAll).toBeGreaterThan(askedBefore);
        await settle();
        expect(asked).toHaveLength(askedInAll);
      }
      expect(shown()).toEqual(['a.md']);
      expect(controller.getSnapshot()).toMatchObject({
        error: messages.fallbackErrorTitle,
        searchCoverage,
      });
    },
  );
});

describe('a cloud tab whose brain id has not loaded', () => {
  afterEach(() => {
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
  });

  function recordingClient() {
    const paths: string[] = [];
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://cloud.example',
      fetch: async (input, init) => {
        paths.push(new URL(new Request(input, init).url).pathname);
        return page();
      },
    });
    return { client, paths };
  }

  test('sends nothing and reports no answer instead of listing the local brain', async () => {
    const { client, paths } = recordingClient();
    const connect = vi.fn(async () => client);
    const listing = createNamespaceListingSource(connect, () => null);

    const listed = await listing.listPage(request(''));
    const read = await listing.readRevisions([''], new AbortController().signal);

    for (const result of [listed, read]) {
      expect(result).toMatchObject({ kind: 'network-error' });
      const cause = (result as { cause?: unknown }).cause;
      expect(cause).toBeInstanceOf(BrainApiUnavailableError);
      expect((cause as BrainApiUnavailableError).reason).toBe('no-project-id');
    }
    expect(connect).not.toHaveBeenCalled();
    expect(paths).toEqual([]);
  });

  test('takes the id from the shared brain id rule', async () => {
    vi.stubGlobal('window', {
      location: {
        origin: 'https://cloud.example',
        pathname: `/projects/${BRAIN_ID}/notes`,
        protocol: 'https:',
      },
    });
    const { client, paths } = recordingClient();
    const listing = createNamespaceListingSource(async () => client);

    expect((await listing.listPage(request(''))).kind).toBe('network-error');
    setBrowserBrainId(BRAIN_ID);
    expect((await listing.listPage(request(''))).kind).toBe('page');

    expect(paths).toEqual([`/v1/brains/${BRAIN_ID}/files`]);
  });
});
