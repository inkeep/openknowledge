import type { DerivedViewChannel } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { holdsAnything, standsAtItsPath } from '@/components/file-tree-holds-anything';
import { serverActionRefusal } from '@/test-utils/brain-action-refusal.test-helper';
import {
  brainApiRoute,
  pageCreatedAnswer,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { showBrainWindowInNode } from '@/test-utils/brain-window.test-helper';
import { versionRestoredAnswer } from '@/test-utils/document-versions-fetch.test-helper';
import {
  assetItem,
  documentItem,
  filePageAnswer,
  folderItem,
  symlinkItem,
} from '@/test-utils/file-items.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import {
  createFolder,
  createPage,
  duplicateItem,
  type FileItem,
  moveItem,
  readItemAt,
  restoreDocumentVersion,
} from './brain-files';
import { BRAIN_OPEN, setBrainOpenState } from './brain-open-store';
import { restoreFailureOutcome } from './history-restore';
import { sendFileDelete, sendKeyedFileChange } from './keyed-file-change';
import { KEYED_FILE_CHANGE_TIMING } from './keyed-file-change-timing';
import { presentPendingBrain } from './pending-brain-presentation';
import { thrownWriteMayHaveApplied } from './public-api-failure';

const PLAN = documentItem('notes/plan.md');
const PHOTO = assetItem('notes/photo.png');
const NOTES = folderItem('notes');
const LINK = symlinkItem('docs/notes', '../archive/real', null);
const LINKS = { rewritten: [], skipped: [], incomplete: null };
const KEY = '7d8f1c52-3b1e-4a36-9c0e-5f2d1a6b7c80';
const EXPIRES_AT = '2026-12-20T00:00:00.000Z';

const BY_ID = {
  file: { kind: 'file', path: PLAN.path, id: PLAN.id },
  asset: { kind: 'asset', path: PHOTO.path, id: PHOTO.id },
  folder: { kind: 'folder', path: NOTES.path, id: NOTES.id },
} as const satisfies Record<string, FileItem>;

interface Sent {
  readonly route: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

function serve(answer: (sent: Sent) => Response | Promise<Response>): Sent[] {
  const requests: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      const sent = {
        route: `${init?.method ?? 'GET'} ${brainApiRoute(input)}`,
        query: new URL(String(input)).searchParams,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      };
      requests.push(sent);
      return answer(sent);
    }),
  );
  return requests;
}

const routes = (requests: readonly Sent[]) => requests.map(({ route }) => route);
const writes = (requests: readonly Sent[]) =>
  routes(requests).filter((route) => !route.startsWith('GET '));

const ONCE = { ...KEYED_FILE_CHANGE_TIMING, retryDelaysMs: [] };
const move = (item: FileItem, toPath: string) =>
  sendKeyedFileChange(moveItem, { item, toPath }, {}, ONCE);
const duplicate = (item: FileItem) => sendKeyedFileChange(duplicateItem, { item }, {}, ONCE);
const remove = (item: FileItem) => sendFileDelete({ item }, {}, ONCE);

const thrownBy = (sent: Promise<unknown>) =>
  sent.then(
    () => expect.unreachable('the change answered'),
    (error: unknown) => error,
  );

function changesAnnounced(): DerivedViewChannel[][] {
  const announced: DerivedViewChannel[][] = [];
  vi.spyOn(showBrainWindowInNode(), 'dispatchEvent').mockImplementation((event) => {
    if (event instanceof CustomEvent) announced.push(event.detail.channels);
    return true;
  });
  return announced;
}

beforeEach(() => {
  showBrainWindowInNode();
});

afterEach(() => {
  presentPendingBrain(null);
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('creating', () => {
  it.each(['notes/a.md', 'config/app.yaml'])('answers a created %s with its path', async (path) => {
    const requests = serve(() => pageCreatedAnswer(path));

    expect(await createPage({ path }, KEY, {})).toEqual({ id: documentItem(path).id, path });
    expect(requests).toMatchObject([
      { route: 'POST documents', body: { path, content: '', idempotencyKey: KEY } },
    ]);
  });

  it('makes a folder under its key', async () => {
    const requests = serve(() => Response.json(NOTES, { status: 201 }));

    expect(await createFolder({ path: 'notes' }, KEY, {})).toMatchObject({ path: 'notes' });
    expect(requests).toMatchObject([
      { route: 'POST folders', body: { path: 'notes', idempotencyKey: KEY } },
    ]);
  });
});

describe('moving', () => {
  it('moves the document a rename names by its ID without looking up its path, and reports its links', async () => {
    const requests = serve(() =>
      Response.json({
        document: { ...PLAN, path: 'notes/b.md' },
        links: {
          rewritten: [{ document: documentItem('notes/index.md'), rewrites: 2 }],
          skipped: [{ document: documentItem('notes/huge.md'), reason: 'too_large' }],
          incomplete: { reason: 'too_many_linking_documents' },
        },
      }),
    );

    expect(await moveItem({ item: BY_ID.file, toPath: 'notes/b.md' }, KEY, {})).toEqual({
      path: 'notes/b.md',
      links: { skippedPages: ['notes/huge.md'], incomplete: true },
    });
    expect(requests).toMatchObject([
      {
        route: `POST documents/${PLAN.id}/move`,
        body: { path: 'notes/b.md', idempotencyKey: KEY },
      },
    ]);
  });

  it('reads a link report whose reasons a newer server words differently', async () => {
    serve(() =>
      Response.json({
        document: PLAN,
        links: {
          rewritten: [],
          skipped: [{ document: documentItem('notes/huge.md'), reason: 'a_later_reason' }],
          incomplete: { reason: 'another_later_reason' },
        },
      }),
    );

    expect(await move(BY_ID.file, 'b.md')).toMatchObject({
      ok: true,
      answer: { links: { skippedPages: ['notes/huge.md'], incomplete: true } },
    });
  });

  const path = 'archive/moved';
  it.each([
    ['an attachment', BY_ID.asset, `POST assets/${PHOTO.id}/move`, { asset: { ...PHOTO, path } }],
    ['a folder', BY_ID.folder, `POST folders/${NOTES.id}/move`, { folder: { ...NOTES, path } }],
  ] as const)(
    'moves %s through its own route under its key, asking for nothing else',
    async (_name, item, route, moved) => {
      const requests = serve(() => Response.json({ ...moved, links: LINKS }));

      expect(await moveItem({ item, toPath: path }, KEY, {})).toEqual({
        path,
        links: { skippedPages: [], incomplete: false },
      });
      expect(requests).toMatchObject([{ route, body: { path, idempotencyKey: KEY } }]);
      expect(requests[0]?.query.size).toBe(0);
    },
  );
});

describe('duplicating', () => {
  it.each([
    ['file', documentItem('notes/plan copy.md'), `POST documents/${PLAN.id}/duplicate`],
    ['asset', assetItem('notes/photo copy.png'), `POST assets/${PHOTO.id}/duplicate`],
  ] as const)('returns the path and ID of the new copy (%s)', async (kind, copy, route) => {
    const requests = serve(() => Response.json(copy, { status: 201 }));

    expect(await duplicateItem({ item: BY_ID[kind] }, KEY, {})).toEqual({
      kind,
      id: copy.id,
      path: copy.path,
    });
    expect(requests).toMatchObject([{ route, body: { idempotencyKey: KEY } }]);
  });

  it.each([{ id: '' }, { hasChildren: 1 }])(
    'leaves a folder copy with %j unconfirmed',
    async (invalid) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      serve(() => Response.json({ folder: { ...folderItem('notes copy'), ...invalid } }));

      expect(await duplicate(BY_ID.folder)).toMatchObject({ ok: false, unconfirmed: true });
    },
  );

  it('answers a copied folder with its ID and whether it holds anything, asking for nothing inside it', async () => {
    const copy = folderItem('notes copy', { hasChildren: true });
    const requests = serve(() => Response.json({ folder: copy }, { status: 201 }));

    expect(await duplicateItem({ item: BY_ID.folder }, KEY, {})).toEqual({
      kind: 'folder',
      path: 'notes copy',
      folderId: copy.id,
      hasChildren: true,
    });
    expect(requests).toMatchObject([
      { route: `POST folders/${NOTES.id}/duplicate`, body: { idempotencyKey: KEY } },
    ]);
    expect(requests[0]?.query.size).toBe(0);
  });
});

describe('deleting', () => {
  const trashEntry = {
    kind: 'document',
    id: 'trash-1',
    path: PLAN.path,
    deletedAt: '2026-12-13T00:00:00.000Z',
    createdAt: '2026-12-13T00:00:00.000Z',
    expiresAt: EXPIRES_AT,
    bytes: null,
    fileCount: 1,
  };

  it.each([
    ['a page', BY_ID.file, `DELETE documents/${PLAN.id}`, { document: PLAN }],
    ['an attachment', BY_ID.asset, `DELETE assets/${PHOTO.id}`, { asset: PHOTO }],
    ['a folder', BY_ID.folder, `DELETE folders/${NOTES.id}`, { folder: NOTES }],
  ] as const)(
    'moves %s to the trash and answers the entry that can bring it back',
    async (_name, item, route, deleted) => {
      const requests = serve(() => Response.json({ ...deleted, trashEntry }));

      expect(await remove(item)).toEqual({
        ok: true,
        answer: {
          id: item.id,
          path: item.path,
          trashEntry: { id: 'trash-1', expiresAt: EXPIRES_AT },
        },
      });
      expect(routes(requests)).toEqual([route]);
      expect(requests[0]?.query.size).toBe(0);
    },
  );

  it('deletes for good, past the trash, only when asked to', async () => {
    const requests = serve(() => Response.json({ document: PLAN, trashEntry: null }));

    expect(await sendFileDelete({ item: BY_ID.file, permanent: true })).toMatchObject({
      ok: true,
      answer: { trashEntry: null },
    });
    expect(requests[0]?.query.get('permanent')).toBe('true');
  });

  it('keeps Undo available for an unfamiliar trash kind with a valid receipt', async () => {
    serve(() =>
      Response.json({ document: PLAN, trashEntry: { ...trashEntry, kind: 'bundle', id: 'b-1' } }),
    );

    expect(await remove(BY_ID.file)).toMatchObject({
      answer: { trashEntry: { id: 'b-1', expiresAt: EXPIRES_AT } },
    });
  });

  it('keeps a delete that stands even when its trash entry cannot be read', async () => {
    serve(() => Response.json({ document: PLAN, trashEntry: { kind: 'document' } }));

    expect(await remove(BY_ID.file)).toEqual({
      ok: true,
      answer: { id: PLAN.id, path: PLAN.path, trashEntry: null },
    });
  });

  it('deletes a link through the link route, never what it points to', async () => {
    const requests = serve(() => Response.json(LINK));

    expect(await remove({ kind: 'file', path: LINK.path, symlinkId: LINK.id })).toMatchObject({
      ok: true,
      answer: { trashEntry: null },
    });
    expect(routes(requests)).toEqual([`DELETE symlinks/${LINK.id}`]);
  });
});

describe('what stands at a path', () => {
  const full = folderItem('full', { hasChildren: true });

  it.each([
    { stands: 'an empty page', kind: 'file', item: PLAN, content: '\n', isEmpty: true },
    { stands: 'a page with text', kind: 'file', item: PLAN, content: 'Text', isEmpty: false },
    { stands: 'an empty folder', kind: 'folder', item: NOTES, isEmpty: true },
    { stands: 'a folder with a page in it', kind: 'folder', item: full, isEmpty: false },
  ] as const)('is read as $stands, with its ID', async ({ kind, item, isEmpty, ...page }) => {
    const requests = serve(() =>
      Response.json(kind === 'folder' ? item : { document: item, ...page }),
    );

    expect(await readItemAt(kind, item.path, {})).toEqual({ id: item.id, isEmpty });
    expect(requests[0]?.query.get('path')).toBe(item.path);
  });

  it('counts as something for a file, without a request', async () => {
    const requests = serve(() => filePageAnswer([PHOTO]));

    expect(await holdsAnything(BY_ID.asset, {})).toBe(true);
    expect(requests).toEqual([]);
  });

  it.each([
    { missing: 'document', says: 'This page is no longer at this path.' },
    { missing: 'brain', says: 'Refused' },
  ])('is told as gone only when the $missing is what the server misses', async (given) => {
    serve(() => publicApiError(404, 'NOT_FOUND', 'Refused', { resource: given.missing }));

    await expect(holdsAnything(BY_ID.file, {})).rejects.toThrow(given.says);
  });
});

describe('whether an item still stands at its path', () => {
  const missing = (resource: string) => () =>
    publicApiError(404, 'NOT_FOUND', 'Refused', { resource });

  it.each([
    { item: BY_ID.file, there: () => Response.json(PLAN), gone: missing('document') },
    { item: BY_ID.folder, there: () => Response.json(NOTES), gone: missing('folder') },
    { item: BY_ID.asset, there: () => filePageAnswer([PHOTO]), gone: () => filePageAnswer([]) },
    { item: BY_ID.asset, there: () => filePageAnswer([PHOTO]), gone: missing('folder') },
  ])('is asked of the server for a $item.kind', async ({ item, there, gone }) => {
    serve(there);
    expect(await standsAtItsPath(item, {})).toBe(true);
    expect(await standsAtItsPath({ ...item, id: 'another' }, {})).toBe(false);
    serve(gone);
    expect(await standsAtItsPath(item, {})).toBe(false);
  });

  it.each([BY_ID.file, BY_ID.folder, BY_ID.asset])(
    'is not answered for a $kind when the brain is missing or no answer comes',
    async (item) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      serve(missing('brain'));
      await expect(standsAtItsPath(item, {})).rejects.toThrow('Refused');
      serve(() => Promise.reject(new TypeError('Failed to fetch')));
      const lost = await thrownBy(standsAtItsPath(item, {}));
      expect(thrownWriteMayHaveApplied(lost)).toBe(false);
    },
  );
});

describe('an item known only by its path', () => {
  const unknown = (kind: FileItem['kind'], path: string): FileItem => ({ kind, path });

  it('is looked up first, under the exact path it is listed at', async () => {
    const page = documentItem('beta.md.md');
    const requests = serve(({ route }) =>
      route === 'GET documents/lookup'
        ? Response.json(page)
        : Response.json({ document: page, trashEntry: null }),
    );

    expect(await remove(unknown('file', 'beta.md.md'))).toMatchObject({ ok: true });
    expect(routes(requests)).toEqual(['GET documents/lookup', `DELETE documents/${page.id}`]);
    expect(requests[0]?.query.get('path')).toBe('beta.md.md');
  });

  it('is told from the other attachments of its folder, page after page of the listing', async () => {
    const requests = serve(({ route, query }) => {
      if (route !== 'GET files') return Response.json({ asset: PHOTO, trashEntry: null });
      return query.has('cursor')
        ? filePageAnswer([PHOTO])
        : filePageAnswer([assetItem('notes/another.png')], { nextCursor: 'more' });
    });

    expect(await remove(unknown('asset', PHOTO.path))).toMatchObject({ ok: true });
    expect(routes(requests)).toEqual(['GET files', 'GET files', `DELETE assets/${PHOTO.id}`]);
    expect(requests[0]?.query.get('folderPath')).toBe('notes');
  });

  it.each([
    ['is an attachment no longer listed', () => filePageAnswer([assetItem('notes/another.png')])],
    [
      'is an attachment whose folder is gone too',
      () => publicApiError(404, 'NOT_FOUND', 'Folder not found', { resource: 'folder' }),
    ],
  ])('is named as gone, with nothing sent, when it %s', async (_name, answer) => {
    const requests = serve(answer);

    expect(await remove(unknown('asset', 'notes/x.png'))).toMatchObject({
      ok: false,
      message: 'notes/x.png is no longer in this brain.',
      refusal: { status: 404, type: 'not-found' },
    });
    expect(writes(requests)).toEqual([]);
  });

  it.each([
    ['was lost', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['timed out', () => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout')],
    ['cannot be read', () => Response.json({})],
  ])(
    'is never changed when its lookup %s, and that is told as nothing sent',
    async (_name, answer) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const requests = serve(answer);

      for (const sent of [
        () => remove(unknown('folder', 'notes')),
        () => remove(unknown('asset', PHOTO.path)),
        () => move(unknown('file', 'a.md'), 'b.md'),
        () => duplicate(unknown('file', 'a.md')),
      ])
        expect(thrownWriteMayHaveApplied(await thrownBy(sent()))).toBe(false);
      expect(writes(requests)).toEqual([]);
    },
  );

  it('is refused as the server refused its lookup', async () => {
    const requests = serve(() =>
      publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' }),
    );

    expect(await move(unknown('file', 'a.md'), 'b.md')).toMatchObject({
      ok: false,
      unconfirmed: false,
      refusal: { status: 404, type: 'document-not-found' },
    });
    expect(writes(requests)).toEqual([]);
  });

  describe('when it is a folder whose path a link now holds', () => {
    const REAL = folderItem('archive/real');

    function serveFolders(
      lookups: Readonly<Record<string, ReturnType<typeof folderItem>>>,
      listed: readonly ReturnType<typeof symlinkItem>[],
      change: () => Response = () => expect.unreachable('nothing should be changed'),
    ) {
      return serve(({ route, query }) => {
        if (route === 'GET files')
          return filePageAnswer(query.get('folderPath') === 'docs' ? listed : []);
        if (route !== 'GET folders/lookup') return change();
        const found = lookups[query.get('path') ?? ''];
        return found === undefined
          ? publicApiError(404, 'NOT_FOUND', 'Folder not found', { resource: 'folder' })
          : Response.json(found);
      });
    }

    const linkAtPath = { 'docs/notes': REAL, docs: folderItem('docs') };

    it('deletes the link, not the folder it points to', async () => {
      const requests = serveFolders(linkAtPath, [LINK], () => Response.json(LINK));

      expect(await remove(unknown('folder', 'docs/notes'))).toMatchObject({ ok: true });
      expect(writes(requests)).toEqual([`DELETE symlinks/${LINK.id}`]);
    });

    it('refuses to move or duplicate it, with nothing sent', async () => {
      const requests = serveFolders(linkAtPath, [LINK]);

      for (const refused of [
        await move(unknown('folder', 'docs/notes'), 'docs/moved'),
        await duplicate(unknown('folder', 'docs/notes')),
      ])
        expect(refused).toMatchObject({
          ok: false,
          refusal: { status: 400, type: 'symlink-refused' },
        });
      expect(writes(requests)).toEqual([]);
    });

    it('deletes a link inside a linked folder, which the listing names under the real folder', async () => {
      const inside = symlinkItem('docs/team', '../archive/real', null);
      const requests = serveFolders(
        { 'alias/team': REAL, alias: folderItem('docs') },
        [inside],
        () => Response.json(inside),
      );

      await remove(unknown('folder', 'alias/team'));

      expect(writes(requests)).toEqual([`DELETE symlinks/${inside.id}`]);
    });

    it('sends nothing when the path leads somewhere else and no link is there', async () => {
      const requests = serveFolders(linkAtPath, []);

      const error = await thrownBy(remove(unknown('folder', 'docs/notes')));

      expect(thrownWriteMayHaveApplied(error)).toBe(false);
      expect(writes(requests)).toEqual([]);
    });

    it('deletes the real folder a path reaches through a linked parent', async () => {
      const real = folderItem('docs/sub');
      const requests = serveFolders({ 'alias/sub': real, alias: folderItem('docs') }, [], () =>
        Response.json({ folder: real, trashEntry: null }),
      );

      await remove(unknown('folder', 'alias/sub'));

      expect(writes(requests)).toEqual([`DELETE folders/${real.id}`]);
    });
  });
});

it('refuses to move or duplicate a link, with nothing sent', async () => {
  const requests = serve(() => expect.unreachable('nothing should be sent'));
  const link: FileItem = { kind: 'file', path: 'notes/link.md', symlinkId: LINK.id };

  for (const refused of [await move(link, 'b.md'), await duplicate(link)])
    expect(refused).toMatchObject({
      ok: false,
      unconfirmed: false,
      message: 'A link can only be deleted. Move or copy what it points to instead.',
      refusal: { status: 400, type: 'symlink-refused' },
    });
  expect(requests).toEqual([]);
});

describe('what a refusal says', () => {
  const EDIT_ACCESS_COPY =
    'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.';

  const refusedWith = (answer: () => Response) => {
    serve(answer);
    return move(BY_ID.file, 'b.md');
  };
  const legacy = (status: number, code: string, message: string, data?: object) =>
    Response.json({ code, message, data, defined: true }, { status });

  it.each([
    ['NAME_COLLISION', 409, undefined, 'name-collision'],
    ['STORAGE_FULL', 507, undefined, 'storage-full'],
    ['INTERNAL_SERVER_ERROR', 500, undefined, 'internal'],
    ['BAD_REQUEST', 400, { issues: [] }, 'invalid-request'],
    ['FORBIDDEN', 403, undefined, 'forbidden'],
    ['A_LATER_CODE', 409, undefined, 'invalid-request'],
  ])(
    'passes on the sentence of a %s refusal with its status, data and type',
    async (code, status, data, type) => {
      expect(await refusedWith(() => publicApiError(status, code, 'Refused.', data))).toMatchObject(
        {
          ok: false,
          unconfirmed: false,
          message: 'Refused.',
          refusal: { status, type },
        },
      );
    },
  );

  it.each([
    [409, 'CONFLICT', { reason: 'conflict' }, 'concurrent-overwrite-refused'],
    [503, 'SERVICE_UNAVAILABLE', { reason: 'unavailable' }, 'api-unavailable'],
    [503, 'SERVICE_UNAVAILABLE', { reason: 'stale' }, 'identity-unavailable'],
    [401, 'UNAUTHORIZED', { reason: 'credential' }, 'auth-failed'],
    [403, 'FORBIDDEN', { reason: 'permission' }, 'forbidden'],
    [404, 'NOT_FOUND', { resource: 'brain' }, 'not-found'],
    [404, 'NOT_FOUND', {}, 'not-found'],
    [413, 'PAYLOAD_TOO_LARGE', {}, 'invalid-request'],
  ])('reads a %i %s with %j as %s', async (status, code, data, type) => {
    expect(await refusedWith(() => legacy(status, code, 'Refused.', data))).toMatchObject({
      refusal: { status, type },
    });
  });

  it('names an upgrade refusal without blaming the request', async () => {
    const refused = await refusedWith(() =>
      legacy(409, 'CONFLICT', 'Update required.', {
        reason: 'client-outdated',
        minAppVersion: '2.0.0',
        appVersion: '1.0.0',
      }),
    );
    expect(refused).toMatchObject({
      message: 'Reload the page to keep working with this brain.',
      refusal: { type: 'client-outdated' },
    });
  });

  it('keeps the pages a refused asset move left linking to the old path', async () => {
    serve(() =>
      publicApiError(409, 'CONCURRENT_OVERWRITE_REFUSED', 'Links were not updated.', {
        assetPath: 'img/b.png',
        strandedDocs: ['notes/a'],
      }),
    );
    expect(await move(BY_ID.asset, 'img/b.png')).toMatchObject({
      message: 'Links were not updated.',
      refusal: { data: { assetPath: 'img/b.png', strandedDocs: ['notes/a'] } },
    });
  });

  it('keeps the excluded page a refused folder delete names', async () => {
    serve(() =>
      publicApiError(409, 'CONCURRENT_OPERATION', 'Nothing was deleted.', {
        excludedPage: 'notes/kept.md',
      }),
    );
    expect(await remove(BY_ID.folder)).toMatchObject({
      refusal: { type: 'concurrent-operation', data: { excludedPage: 'notes/kept.md' } },
    });
  });

  it.each([
    ['edit', { permission: 'can_edit' }, EDIT_ACCESS_COPY],
    [
      'comment',
      { permission: 'can_comment' },
      'You can view this brain but not comment on it. Ask a brain Owner or Editor for edit access.',
    ],
    [
      'view',
      { permission: 'can_view' },
      "You don't have access to this brain. Ask a brain Owner or Editor for access.",
    ],
    ['Owner-only', { permission: 'can_delete' }, 'Only a brain Owner can do this.'],
    [
      'read-only workspace',
      { permission: 'can_edit', reasons: ['workspace_read_only'] },
      'This workspace is read-only until a workspace owner subscribes.',
    ],
    [
      'read-only workspace and role',
      { permission: 'can_edit', reasons: ['insufficient_role', 'workspace_read_only'] },
      EDIT_ACCESS_COPY,
    ],
    [
      'role in a workspace in good standing',
      { permission: 'can_edit', reasons: ['insufficient_role'] },
      EDIT_ACCESS_COPY,
    ],
    [
      'unnamed permission',
      undefined,
      "You don't have permission to do this. Ask a brain Owner or Editor for access.",
    ],
  ] as const)(
    'shows a server %s refusal in plain words without the relation name',
    async (_label, denied, copy) => {
      expect(await refusedWith(() => serverActionRefusal('permission', denied))).toMatchObject({
        message: copy,
      });
    },
  );

  it('passes on the server message for an access refusal that is not about a permission', async () => {
    expect(
      await refusedWith(() => serverActionRefusal('superseded', { permission: 'can_edit' })),
    ).toMatchObject({
      message: 'Brain access changed. Ask a brain Owner to confirm your access before retrying.',
    });
  });

  it('says the brain could not open rather than what the server said', async () => {
    expect(
      await refusedWith(() =>
        legacy(503, 'SERVICE_UNAVAILABLE', 'Refused.', {
          reason: 'unavailable',
          type: 'urn:openknowledge:error:brain-open-failed',
        }),
      ),
    ).toMatchObject({
      message: "This brain couldn't finish opening, so editing is off.",
      refusal: { type: 'brain-open-failed', status: 503 },
    });
  });

  it.each([
    [
      'still opening',
      { phase: 'checking', done: 1, total: 10 },
      "This change wasn't made. You can edit once this brain has opened.",
    ],
    ['open', { phase: 'open' }, 'The project is still opening.'],
  ] as const)(
    'words a busy refusal answered while the brain is %s to match',
    async (_phase, state, message) => {
      setBrainOpenState(state);
      onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
      expect(
        await refusedWith(() =>
          legacy(503, 'SERVICE_UNAVAILABLE', 'The project is still opening.', {
            reason: 'unavailable',
            type: 'urn:openknowledge:error:brain-busy',
            committed: false,
            retryAfterSeconds: 2,
          }),
        ),
      ).toMatchObject({ message, refusal: { type: 'brain-busy' } });
    },
  );

  it('does not say that a move changed nothing when it stopped after some pages', async () => {
    setBrainOpenState({ phase: 'checking', done: 1, total: 10 });
    onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
    serve(() =>
      publicApiError(429, 'BRAIN_BUSY', 'The brain is still opening.', {
        assetPath: 'img/b.png',
        strandedDocs: ['notes/a'],
      }),
    );
    expect(await move(BY_ID.asset, 'img/b.png')).toMatchObject({
      message: 'You can edit once this brain has opened.',
    });
  });
});

const FILE_CHANGES = [
  ['a new folder', () => sendKeyedFileChange(createFolder, { path: 'notes' }, {}, ONCE)],
  ['a new page', () => sendKeyedFileChange(createPage, { path: 'a.md' }, {}, ONCE)],
  ['a move', () => move(BY_ID.file, 'b.md')],
  ['a delete', () => remove(BY_ID.file)],
  ['a duplicate', () => duplicate(BY_ID.file)],
] as const;

describe.each(FILE_CHANGES)('%s', (name, send) => {
  it('the server could not confirm may already be done, and the file views are read again', async () => {
    const announced = changesAnnounced();
    serve(() => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout'));

    expect(await send()).toMatchObject({
      ok: false,
      unconfirmed: true,
      message: 'Could not confirm the change. Check Files before trying again.',
    });
    expect(announced).toEqual([['files', 'backlinks', 'graph']]);
  });

  it('the server applied before failing is unconfirmed, unless it is a delete, which stands', async () => {
    const announced = changesAnnounced();
    serve(() => publicApiError(503, 'STORAGE_ERROR', 'Storage failed', { committed: true }));

    const stands = name === 'a delete';
    expect(await send()).toMatchObject({
      ok: false,
      unconfirmed: !stands,
      message: stands
        ? 'Storage failed'
        : 'Could not confirm the change. Check Files before trying again.',
      refusal: { data: { committed: true } },
    });
    expect(announced).toEqual(stands ? [] : [['files', 'backlinks', 'graph']]);
  });

  it('the server failed at stays a refusal and leaves the file views alone', async () => {
    const announced = changesAnnounced();
    serve(() => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Internal Server Error'));

    expect(await send()).toMatchObject({
      ok: false,
      unconfirmed: false,
      message: 'Internal Server Error',
    });
    expect(announced).toEqual([]);
  });

  it('that got no answer is thrown as it was, never answered as a refusal', async () => {
    serve(() => Promise.reject(new TypeError('Failed to fetch')));

    const error = await thrownBy(send());

    expect(error).toBeInstanceOf(TypeError);
    expect(thrownWriteMayHaveApplied(error)).toBe(true);
  });

  it('is not sent from a window without an API client, which says to reconnect', async () => {
    const requests = serve(() => expect.unreachable('nothing should be sent'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('window', undefined);

    const error = await thrownBy(send());

    expect(error).toMatchObject({
      message: "You're offline or can't reach the cloud. Reconnect and try again.",
    });
    expect(thrownWriteMayHaveApplied(error)).toBe(false);
    expect(requests).toEqual([]);
  });

  it('waits for setup while the brain is being set up, with nothing sent', async () => {
    const requests = serve(() => expect.unreachable('nothing should be sent'));
    presentPendingBrain('p1');

    expect(await send()).toMatchObject({
      ok: false,
      unconfirmed: false,
      message: 'Available when setup finishes.',
      refusal: { status: 501, type: 'feature-disabled' },
    });
    expect(requests).toEqual([]);
  });
});

it.each([
  ...FILE_CHANGES,
  ['a move of an attachment', () => move(BY_ID.asset, 'b.png')],
  ['a move of a folder', () => move(BY_ID.folder, 'archive')],
  ['a duplicate of an attachment', () => duplicate(BY_ID.asset)],
  ['a duplicate of a folder', () => duplicate(BY_ID.folder)],
  ['a delete of an attachment', () => remove(BY_ID.asset)],
  ['a delete of a folder', () => remove(BY_ID.folder)],
  ['a delete of a link', () => remove({ kind: 'file', path: LINK.path, symlinkId: LINK.id })],
] as const)('an answer it cannot read is no word that %s was made', async (_name, send) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serve(() => Response.json({}));

  expect(await send()).toEqual({
    ok: false,
    unconfirmed: true,
    message: 'Could not confirm the change. Check Files before trying again.',
    refusal: null,
  });
});

it('the file views are read again once setup of a brain finishes', () => {
  presentPendingBrain('p1');
  const announced = changesAnnounced();

  presentPendingBrain(null);

  expect(announced).toEqual([['files', 'backlinks', 'graph']]);
});

it("ends with the caller's signal", async () => {
  const cancel = new AbortController();
  serve(() => {
    cancel.abort();
    return new Promise<Response>(() => {});
  });

  const error = await thrownBy(createFolder({ path: 'notes' }, KEY, { signal: cancel.signal }));

  expect(error).toBe(cancel.signal.reason);
});

describe('restoring a version', () => {
  const restore = (documentPath = 'notes/plan.md') =>
    restoreDocumentVersion({ documentPath, version: 'v1' }, {});

  it('restores under the document ID the exact path looks up', async () => {
    const page = documentItem('beta.md.md');
    const requests = serve(({ route }) =>
      route === 'GET documents/lookup' ? Response.json(page) : versionRestoredAnswer(page.path),
    );

    await restore(page.path);

    expect(routes(requests)).toEqual([
      'GET documents/lookup',
      `POST documents/${page.id}/versions/v1/restore`,
    ]);
    expect(requests[0]?.query.get('path')).toBe('beta.md.md');
  });

  it.each([
    ['is lost', () => Promise.reject(new TypeError('Failed to fetch')), 'not-sent'],
    ['times out', () => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout'), 'not-sent'],
    [
      'finds no page',
      () => publicApiError(404, 'NOT_FOUND', 'Document not found.', { resource: 'document' }),
      'refused',
    ],
  ] as const)('restores nothing when its lookup %s', async (_name, answer, kind) => {
    const requests = serve(answer);

    expect(restoreFailureOutcome(await thrownBy(restore()))).toMatchObject({ kind });
    expect(writes(requests)).toEqual([]);
  });

  it.each(['Failed to fetch', 'network error'])(
    'says that the cloud is out of reach when the lookup before a change loses its connection: %s',
    async (browserWords) => {
      showBrainWindowInNode().location.pathname = '/my-workspace/my-project/';
      const requests = serve(() => Promise.reject(new TypeError(browserWords)));

      await expect(restore()).rejects.toThrow(
        "You're offline or can't reach the cloud. Reconnect and try again.",
      );
      expect(routes(requests)).toEqual(['GET documents/lookup']);
    },
  );

  it('is done when the page already held that text, so the server made no new version', async () => {
    const page = documentItem('notes/plan.md');
    serve(({ route }) =>
      route === 'GET documents/lookup'
        ? Response.json(page)
        : versionRestoredAnswer(page.path, null),
    );

    await expect(restore(page.path)).resolves.toBeUndefined();
  });

  it('is told as not sent from a window without an API client', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('window', undefined);

    expect(restoreFailureOutcome(await thrownBy(restore()))).toEqual({ kind: 'not-sent' });
  });
});
