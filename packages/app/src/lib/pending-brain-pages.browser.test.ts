import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { createElement, Fragment, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { createNamespaceListingSource } from '@/components/file-tree-listing-sources';
import { fixtureId } from '@/components/file-tree-namespace.test-helper';
import { SyncStatusIndicator } from '@/components/SyncStatusDot';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  clientPersistenceDbName,
  createClientPersistence,
  UNKNOWN_BRANCH_SENTINEL,
} from '@/editor/client-persistence';
import { createPagesMadeDuringSetup } from '@/editor/pages-made-during-setup';
import { cloudBrainScope } from '@/editor/stored-names.test-helper';
import { idempotencyKeyOf, sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from './brain-capabilities';
import { enterBrain, getBrainScope, switchBrainScope } from './brain-scope';
import type { DerivedViewChannel } from './cc1';
import { createPageRequest } from './create-page-request';
import { sharedDocument } from './data/brain-document-shares.test-helper';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { subscribeToDocumentsChanged } from './documents-events';
import {
  __resetDocumentListInflightForTests,
  fetchDocumentListShared,
  savedDocumentListing,
} from './documents-fetch';
import { writeOfflineListing } from './offline-listing-store';
import { bindPageAccount, resetPageAccountForTests } from './page-account';
import {
  pageCreateRefusals,
  retryPageCreate,
  subscribePageCreateRefusals,
} from './page-create-refusals';
import { followPagesMadeDuringSetup } from './pending-brain-pages';
import { presentPendingBrain } from './pending-brain-presentation';
import {
  markPendingBrainFailed,
  markPendingBrainReady,
  markPendingBrainSynced,
  notePageMadeDuringSetup,
  readPendingBrains,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
} from './pending-brain-record';
import { proactiveCardsStore } from './proactive-cards-store';
import { takeBrainRequestScope } from './public-api-client';

const accountId = 'creator';
const brainId = '11111111-2222-4333-8444-555555555555';
const copies: string[] = [];
const documentId = fixtureId('document', 'untitled.md');
const receipt = { documentPath: 'untitled.md', documentId };

function storedCopyName(documentPath: string, brain: string): string {
  return (
    clientPersistenceDbName({
      storageScope: cloudBrainScope(accountId, brain, location.origin),
      branch: UNKNOWN_BRANCH_SENTINEL,
      documentPath,
    }) ?? expect.unreachable('a Cloud brain names its copies')
  );
}

async function storeCopy(documentPath: string, brain = brainId): Promise<void> {
  const name = storedCopyName(documentPath, brain);
  copies.push(name);
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}

async function setupFinishedWithPages(...paths: readonly string[]): Promise<void> {
  for (const path of paths) await createPageRequest({ path });
  markPendingBrainReady(accountId, brainId);
  presentPendingBrain(null);
}

function sendPagesMadeDuringSetup(): Promise<boolean> {
  return createPagesMadeDuringSetup(accountId, brainId, takeBrainRequestScope(), {
    triedPages: new Set<string>(),
    canFinish: () => true,
  });
}

function reopenAfterSetup(): void {
  resetPendingBrainsForTests();
  openInAnotherPage();
  presentPendingBrain(null);
}

function afterTheServerForgotItsKeys(): void {
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
}

function failNextLocalRead(): void {
  vi.spyOn(indexedDB, 'databases').mockRejectedValueOnce(
    new DOMException('Storage unavailable', 'UnknownError'),
  );
}

const unavailable = () => Response.json({ title: 'Unavailable' }, { status: 503 });
const unanswered = () => Response.json({}, { status: 504 });
const alreadyExists = () =>
  Response.json(
    { type: 'urn:openknowledge:error:document-already-exists', title: 'Already exists' },
    { status: 409 },
  );
const stillOwed = [{ phase: 'ready', pages: ['untitled.md'] }];

async function listedNames() {
  const { entries } = await fetchDocumentListShared({ fresh: true });
  return entries.map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.kind));
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: parseCloudServer(location.origin) ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
  onTestFinished(enterCloudWebPage());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  switchBrainScope({ brainPath: '/team/roadmap' });
  __resetDocumentListInflightForTests();
  setBrowserBrainId(brainId);
  bindCreator();
  recordAcceptedBrain(accountId, {
    brainId,
    workspaceId: 'workspace',
    workspaceAlias: 'team',
    alias: 'roadmap',
    name: 'Roadmap',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  presentPendingBrain(brainId);
});

function openInAnotherPage(): void {
  switchBrainScope(getBrainScope());
  __resetDocumentListInflightForTests();
  setBrowserBrainId(brainId);
  bindCreator();
  presentPendingBrain(brainId);
}

function recordCreates(
  answer: () => Response | Promise<Response> = () => Response.json(receipt),
  keys?: unknown[],
  readDocument = () => Response.json(sharedDocument(brainId, documentId, 'untitled')),
): unknown[] {
  const created: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith(`/documents/${documentId}`)) return readDocument();
      if (!url.endsWith('brain:createPage')) return new Response(null, { status: 404 });
      created.push(typeof init?.body === 'string' ? sentFileChange(init.body) : null);
      keys?.push(idempotencyKeyOf(init?.body));
      return answer();
    }),
  );
  return created;
}

function owedPages(): unknown {
  return readPendingBrains(accountId).map((record) => ({
    phase: record.phase,
    pages: 'pages' in record ? record.pages : undefined,
  }));
}

function bindCreator(): void {
  bindPendingBrainPrincipal({
    id: accountId,
    displayName: 'Creator',
    displayEmail: 'creator@example.test',
    display_name: 'Creator',
    display_email: 'creator@example.test',
    source: 'authenticated',
    createdAt: '2026-11-14T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  presentPendingBrain(null);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  await Promise.all(
    copies.splice(0).map(
      (name) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => resolve();
        }),
    ),
  );
});

test('a page made while the Brain is set up is kept on this device, and is still listed after the page reloads', async () => {
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
    ok: true,
    path: 'untitled.md',
  });
  expect(await listedNames()).toEqual(['untitled.md']);

  openInAnotherPage();

  expect(await listedNames()).toEqual(['untitled.md']);
});

test('creating anything but a page at the top level waits for setup to finish', async () => {
  for (const path of ['notes/plan.md', 'board.excalidraw', 'notes'])
    expect(await createPageRequest({ path })).toEqual({
      ok: false,
      error: { kind: 'http', status: 501, title: 'Available when setup finishes.' },
    });
});

async function expectNamedRefusal(path: string, status: number, title: string) {
  const result = await createPageRequest({ path });
  if (result.ok || result.error.kind !== 'http') throw new Error('expected a named refusal');
  const { noticeTitle, ...error } = result.error;
  expect(error).toEqual({ kind: 'http', status, title });
  expect(renderedMessageText(noticeTitle)).toBe(title);
}

test('names the server refuses to create are refused on this device too', async () => {
  for (const path of ['__skill__/global/x.md', '.openknowledge/notes.md', '__file__/x.md'])
    expect(await createPageRequest({ path })).toEqual({
      ok: false,
      error: { kind: 'http', status: 400, title: 'That name is reserved. Choose another.' },
    });
  await expectNamedRefusal('aux.md', 400, "aux.md can't be used as a file name.");
  await expectNamedRefusal('../escape.md', 400, "../escape.md can't be used as a file name.");
  for (const path of ['.env.md', 'id_rsa.md'])
    await expectNamedRefusal(
      path,
      400,
      `${path} looks like a credentials file, which a brain doesn't store. Choose another name.`,
    );
  expect(await listedNames()).toEqual([]);
});

test('the pages kept on this device for this Brain are listed, one with a name no longer allowed included', async () => {
  await storeCopy('__system__');
  await storeCopy('.env.md');
  await storeCopy('notes/visited.md');
  await storeCopy('written before reload.md');
  await storeCopy('old?.md');
  await storeCopy('elsewhere.md', '99999999-8888-4777-8666-555555555555');

  expect(await listedNames()).toEqual(['old?.md', 'written before reload.md']);
});

test('a name that differs from a page on this device only by letter case or how an accent is composed is refused', async () => {
  await storeCopy('Plan.md');
  await createPageRequest({ path: 'notes.md' });
  await createPageRequest({ path: '\u0131\u0301.md' });

  for (const [path, taken] of [
    ['Notes.md', 'notes.md'],
    ['plan.md', 'Plan.md'],
    ['\u00ed.md', '\u0131\u0301.md'],
  ] as const)
    await expectNamedRefusal(
      path,
      409,
      `${path} clashes with ${taken}, whose name differs only by letter case or accents.`,
    );
  expect(await listedNames()).toEqual(['Plan.md', 'notes.md', '\u0131\u0301.md']);
});

test('two creates of one name at once make one page, and the other is told the name is taken', async () => {
  const results = await Promise.all([
    createPageRequest({ path: 'untitled.md' }),
    createPageRequest({ path: 'untitled.md' }),
  ]);

  expect(results).toEqual([
    { ok: true, path: 'untitled.md' },
    {
      ok: false,
      error: { kind: 'http', status: 409, title: 'Something with that name already exists.' },
    },
  ]);
  expect(await listedNames()).toEqual(['untitled.md']);
});

const notCreated = {
  ok: false,
  error: { kind: 'http', status: 409, title: 'Failed to create page' },
};

test('on a browser that cannot list what it keeps, a create makes no page', async () => {
  Object.defineProperty(indexedDB, 'databases', { value: undefined, configurable: true });

  const answer = await createPageRequest({ path: 'untitled.md' }).finally(() =>
    Reflect.deleteProperty(indexedDB, 'databases'),
  );

  expect(answer).toEqual(notCreated);
});

test('when the pages on this device cannot be listed, a create makes no page and the page list fails rather than looking empty', async () => {
  vi.spyOn(indexedDB, 'databases').mockRejectedValue(
    new DOMException('The storage is unavailable.', 'UnknownError'),
  );

  expect(await createPageRequest({ path: 'untitled.md' })).toEqual(notCreated);
  await expect(listedNames()).rejects.toThrow('The storage is unavailable.');
});

test('a create still running when the brain is reset makes no page, in this Brain or the next, and says so', async () => {
  const creating = createPageRequest({ path: 'untitled.md' });
  switchBrainScope(getBrainScope());
  setBrowserBrainId(brainId);
  bindCreator();
  presentPendingBrain(brainId);

  expect(await creating).toEqual(notCreated);
  expect(await listedNames()).toEqual([]);
});

test('a create still running when setup finishes is made on the server instead', async () => {
  const created = recordCreates(() => Response.json({ documentPath: 'untitled.md' }));
  const creating = createPageRequest({ path: 'untitled.md' });
  presentPendingBrain(null);

  expect(await creating).toEqual({ ok: true, path: 'untitled.md' });
  expect(created).toEqual([{ path: 'untitled.md' }]);
});

test('a page is not made once setup has failed in another tab and dropped the pending record', async () => {
  markPendingBrainFailed(accountId, brainId, 'setup-failed');

  expect(await createPageRequest({ path: 'untitled.md' })).toEqual(notCreated);
  expect(await listedNames()).toEqual([]);
});

const rootOfTheTree = {
  sort: { order: 'default', lexicographic: 'default', reverse: false },
  limit: 50,
  messages: { fallbackErrorTitle: 'Could not load files' },
} as const;

test('the file tree shows the same pages at the top level without asking the server, and asks it once setup finishes', async () => {
  await storeCopy('written before reload.md');
  await createPageRequest({ path: 'untitled.md' });
  const connect = vi.fn(async () => undefined);
  const tree = createNamespaceListingSource(connect, () => brainId);
  const namesUnder = async (path: string) => {
    const listed = await tree.listPage({
      ...rootOfTheTree,
      path,
      signal: new AbortController().signal,
    });
    return listed.kind === 'page'
      ? listed.page.entries.map((entry) =>
          entry.kind === 'document' ? entry.documentPath : entry.kind,
        )
      : listed;
  };

  expect(await namesUnder('')).toEqual(['untitled.md', 'written before reload.md']);
  expect(await namesUnder('notes')).toEqual([]);
  expect(await tree.readRevisions(['untitled.md'], new AbortController().signal)).toEqual({
    kind: 'unsupported',
  });
  expect(connect).not.toHaveBeenCalled();

  presentPendingBrain(null);
  await namesUnder('');
  expect(connect).toHaveBeenCalled();
});

test('the page list saved on this device keeps the pages written during setup that the server has not listed yet', async () => {
  await storeCopy('written before reload.md');
  presentPendingBrain(null);
  markPendingBrainReady(accountId, brainId);
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server: parseCloudServer(location.origin) ?? expect.unreachable('the server parses'),
        accountId,
      },
      workspaceId: 'workspace',
      brainId: parseCloudBrainId(brainId) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Roadmap',
  });
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      {
        kind: 'document',
        documentPath: 'notes/Café résumé.md',
        path: 'notes/Café résumé.md',
        docExt: '.md',
      },
    ],
    truncated: false,
    revision: 'r1',
  });

  const saved = await savedDocumentListing();

  expect(saved?.map((entry) => [entry.documentPath, entry.path])).toEqual([
    ['notes/Café résumé.md', 'notes/Café résumé.md'],
    ['written before reload.md', 'written before reload.md'],
  ]);
});

test('when setup finishes, the file tree keeps each page written during setup until the server lists it, under any letter case', async () => {
  await storeCopy('written before reload.md');
  await setupFinishedWithPages('untitled.md');
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://project.example',
    fetch: async () =>
      Response.json({
        items: [
          {
            kind: 'document',
            id: fixtureId('document', 'Untitled.md'),
            brainId,
            path: 'Untitled.md',
            createdAt: '2026-11-15T00:00:00.000Z',
            updatedAt: '2026-11-15T00:00:00.000Z',
            title: 'Untitled',
            documentType: 'markdown',
            size: 0,
            historyBytes: 0,
            version: 'e.1',
            executable: false,
          },
        ],
        nextCursor: null,
        folderRevision: '7',
      }),
  });
  const tree = createNamespaceListingSource(
    async () => client,
    () => brainId,
  );
  const listedInTree = async () => {
    const page = await tree.listPage({
      ...rootOfTheTree,
      path: '',
      signal: new AbortController().signal,
    });
    if (page.kind !== 'page') throw new Error(`expected a page, got ${page.kind}`);
    return {
      names: page.page.entries.map((entry) =>
        entry.kind === 'document' ? entry.documentPath : '',
      ),
      revision: page.page.revision,
    };
  };

  expect(await listedInTree()).toEqual({
    names: ['Untitled.md', 'written before reload.md'],
    revision: '7',
  });

  markPendingBrainSynced(accountId, brainId, ['untitled.md']);

  expect(await listedInTree()).toEqual({ names: ['Untitled.md'], revision: '7' });
});

test('once the writing has reached the brain, a page made during setup and left empty is created there, and a written one is left to its writing', async () => {
  const counted = vi.spyOn(proactiveCardsStore, 'noteFileCreated');
  await createPageRequest({ path: 'untitled.md' });
  await createPageRequest({ path: 'written.md' });
  copies.push(storedCopyName('written.md', brainId));
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'Written while the brain was set up\n');
  const persistence = createClientPersistence({
    storageScope: cloudBrainScope(accountId, brainId, location.origin),
    branch: UNKNOWN_BRANCH_SENTINEL,
    documentPath: 'written.md',
    doc,
  });
  await persistence.whenSynced;
  await persistence.flushFullState();
  await persistence.destroy();
  doc.destroy();
  presentPendingBrain(null);
  const created = recordCreates();

  await sendPagesMadeDuringSetup();

  expect(created).toEqual([{ path: 'untitled.md' }]);
  expect(counted).toHaveBeenCalledTimes(2);
});

test('a page another tab makes while setup is being finished here is created too before setup counts as finished', async () => {
  await setupFinishedWithPages('untitled.md');
  const created = recordCreates(() => {
    if (created.length === 1) notePageMadeDuringSetup(accountId, brainId, 'second.md');
    return Response.json(receipt);
  });

  await sendPagesMadeDuringSetup();

  expect(created).toEqual([{ path: 'untitled.md' }, { path: 'second.md' }]);
  expect(readPendingBrains(accountId)).toEqual([]);
});

test('a page still pending after the tab closes reuses its original request when setup resumes in another', async () => {
  await setupFinishedWithPages('untitled.md');
  const keys: unknown[] = [];
  const created = recordCreates(() => {
    if (keys.length === 1) openInAnotherPage();
    return Response.json(receipt);
  }, keys);

  await sendPagesMadeDuringSetup();
  resetPendingBrainsForTests();
  presentPendingBrain(null);
  await sendPagesMadeDuringSetup();

  expect(created).toEqual([{ path: 'untitled.md' }, { path: 'untitled.md' }]);
  expect(keys).toEqual([expect.any(String), keys[0]]);
  expect(readPendingBrains(accountId)).toEqual([]);
});

test('switching brains before dispatch keeps the setup page sendable after the key expires', async () => {
  await setupFinishedWithPages('untitled.md');
  const created = recordCreates();
  const write = Storage.prototype.setItem;
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(function (
    this: Storage,
    key,
    value,
  ) {
    write.call(this, key, value);
    switchBrainScope({ brainPath: '/team/other' });
  });

  await sendPagesMadeDuringSetup();
  expect(save).toHaveBeenCalled();
  expect(created).toEqual([]);
  expect(pageCreateRefusals()).toEqual([]);

  switchBrainScope({ brainPath: '/team/roadmap' });
  reopenAfterSetup();
  afterTheServerForgotItsKeys();
  await sendPagesMadeDuringSetup();
  expect(created).toEqual([{ path: 'untitled.md' }]);
  expect(readPendingBrains(accountId)).toEqual([]);
});

test.each([
  { late: 403, early: 504, reusesKey: true },
  { late: 504, early: 403, reusesKey: true },
  { late: 429, early: 429, reusesKey: true },
  { late: 403, early: 403, reusesKey: false },
])(
  'after overlapping setup sends answered $late and $early, a later tab sends the same key again: $reusesKey',
  async ({ late, early, reusesKey }) => {
    await setupFinishedWithPages('untitled.md');
    const keys: unknown[] = [];
    const delayed = Promise.withResolvers<Response>();
    const sent = Promise.withResolvers<void>();
    recordCreates(() => {
      sent.resolve();
      return delayed.promise;
    }, keys);
    const first = sendPagesMadeDuringSetup();
    await sent.promise;
    recordCreates(() => Response.json({ committed: false }, { status: early }), keys);
    await sendPagesMadeDuringSetup();
    delayed.resolve(Response.json({ committed: false }, { status: late }));
    await first;
    expect(keys).toEqual([expect.any(String), keys[0]]);

    reopenAfterSetup();
    if (late === early) afterTheServerForgotItsKeys();
    recordCreates(() => Response.json(receipt), keys);
    await sendPagesMadeDuringSetup();

    expect(keys).toHaveLength(3);
    expect(keys[2] === keys[0]).toBe(reusesKey);
    expect(readPendingBrains(accountId)).toEqual([]);
  },
);

test('a second setup pass sends nothing when storage cannot record it alongside the first', async () => {
  await setupFinishedWithPages('untitled.md');
  const delayed = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  const keys: unknown[] = [];
  recordCreates(() => {
    sent.resolve();
    return delayed.promise;
  }, keys);
  const first = sendPagesMadeDuringSetup();
  await sent.promise;
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  const second = recordCreates(() => Response.json(receipt), keys);
  await sendPagesMadeDuringSetup();
  expect(save).toHaveBeenCalled();
  save.mockRestore();
  delayed.resolve(unanswered());
  await first;

  expect(second).toEqual([]);
  expect(owedPages()).toEqual(stillOwed);
  expect(await retryPageCreate('untitled.md')).toBe(true);
  expect(keys).toEqual([expect.any(String), keys[0]]);
  expect(readPendingBrains(accountId)).toEqual([]);
});

test.each([
  { status: 408, again: 'Try again', later: () => retryPageCreate('untitled.md') },
  {
    status: 502,
    again: 'a later tab',
    later: () => {
      reopenAfterSetup();
      afterTheServerForgotItsKeys();
      return sendPagesMadeDuringSetup();
    },
  },
])(
  'after a $status the receipt must match a live document before the pending page is cleared, by $again',
  async ({ status, later }) => {
    await setupFinishedWithPages('untitled.md');
    const keys: unknown[] = [];
    recordCreates(() => Response.json({}, { status }), keys);
    await sendPagesMadeDuringSetup();
    const read = vi
      .fn<() => Response>()
      .mockReturnValueOnce(
        Response.json(
          { code: 'NOT_FOUND', message: 'Missing', data: { resource: 'document' } },
          { status: 404 },
        ),
      )
      .mockReturnValueOnce(Response.json(sharedDocument(brainId, documentId, 'renamed')));
    recordCreates(() => Response.json(receipt), keys, read);

    expect(await retryPageCreate('untitled.md')).toBe(false);
    expect(keys).toEqual([expect.any(String), keys[0]]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(owedPages()).toEqual(stillOwed);

    await later();
    expect(read).toHaveBeenCalledTimes(2);
    expect(keys).toHaveLength(2);
    expect(readPendingBrains(accountId)).toEqual([]);
  },
);

test('a setup page stays pending until its key can be saved and the server confirms it', async () => {
  await setupFinishedWithPages('untitled.md');
  const failedSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage is full', 'QuotaExceededError');
  });
  const keys: unknown[] = [];
  const created = recordCreates(() => Response.json({}), keys);
  await sendPagesMadeDuringSetup();
  expect(created).toEqual([]);
  expect(owedPages()).toEqual(stillOwed);

  failedSave.mockRestore();
  expect(await retryPageCreate('untitled.md')).toBe(false);
  expect(created).toEqual([{ path: 'untitled.md' }]);
  expect(owedPages()).toEqual(stillOwed);

  reopenAfterSetup();
  recordCreates(() => Response.json(receipt), keys);
  await sendPagesMadeDuringSetup();
  expect(keys).toEqual([expect.any(String), keys[0]]);
  expect(readPendingBrains(accountId)).toEqual([]);
});

test.each(['refused', 'expired'])(
  'when a setup page request is %s, only a confirmed refusal permits a new create',
  async (reason) => {
    await setupFinishedWithPages('untitled.md');
    const keys: unknown[] = [];
    let lookups = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('brain:createPage')) {
        keys.push(idempotencyKeyOf(init?.body));
        if (keys.length > 1) return Response.json({ documentPath: 'untitled.md' });
        return reason === 'refused' ? alreadyExists() : Response.json({});
      }
      if (url.includes('/documents/lookup')) lookups++;
      return Response.json(
        { code: 'NOT_FOUND', message: 'Missing', data: { resource: 'document' } },
        { status: 404 },
      );
    });
    await sendPagesMadeDuringSetup();
    if (reason === 'expired') {
      afterTheServerForgotItsKeys();
      expect(await retryPageCreate('untitled.md')).toBe(false);
      expect(keys).toEqual([expect.any(String)]);
      expect(owedPages()).toEqual(stillOwed);
    } else {
      expect(await retryPageCreate('untitled.md')).toBe(true);
      expect(keys).toEqual([expect.any(String), expect.any(String)]);
      expect(keys[0]).not.toBe(keys[1]);
      expect(readPendingBrains(accountId)).toEqual([]);
    }
    expect(lookups).toBe(1);
  },
);

test('a 503 as setup finishes keeps the page and its key for a retry after reload', async () => {
  await setupFinishedWithPages('untitled.md');
  const keys: unknown[] = [];
  const refused = recordCreates(unavailable, keys);
  await sendPagesMadeDuringSetup();

  expect(refused).toEqual([{ path: 'untitled.md' }]);
  expect(owedPages()).toEqual(stillOwed);
  expect(pageCreateRefusals()).toEqual([
    { documentPath: 'untitled.md', detail: null, attempt: 'refused', keptIn: 'device' },
  ]);

  reopenAfterSetup();
  afterTheServerForgotItsKeys();
  recordCreates(() => Response.json(receipt), keys);
  await sendPagesMadeDuringSetup();
  expect(keys).toEqual([expect.any(String), keys[0]]);
  expect(readPendingBrains(accountId)).toEqual([]);
});

function SetupSyncIndicator() {
  const refusals = useSyncExternalStore(subscribePageCreateRefusals, pageCreateRefusals);
  return createElement(SyncStatusIndicator, {
    brain: 'cloud',
    issues: refusals.map((refusal) => ({ ...refusal, kind: 'create-failed' as const })),
  });
}

test('retrying a refused page made during setup sends one create while the same notice shows progress', async () => {
  await setupFinishedWithPages('untitled.md');
  const answer = Promise.withResolvers<Response>();
  onTestFinished(() => answer.resolve(Response.json({ documentPath: 'untitled.md' })));
  const keys: unknown[] = [];
  recordCreates(unavailable, keys);
  await sendPagesMadeDuringSetup();

  const created = recordCreates(() => answer.promise, keys);
  const host = renderWithI18n(
    createElement(Fragment, null, createElement(BaseToaster), createElement(SetupSyncIndicator)),
  );
  onTestFinished(() => host.unmount());
  const title = "Couldn't create untitled";
  const detail = 'It exists only on this device so far.';
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const notice = tray.getByRole('dialog', { name: title, exact: true });
  await expect.element(notice.getByText(detail)).toBeVisible();
  const card = notice.element();
  await page.getByRole('button', { name: title, exact: true }).click();
  const issue = page.getByRole('region', { name: title, exact: true });
  await expect.element(issue.getByText(detail)).toBeVisible();
  await expect.element(issue.getByRole('button', { name: 'Try again' })).toBeEnabled();

  await notice.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => created).toEqual([{ path: 'untitled.md' }]);
  expect(card).toHaveAccessibleName(title);
  const busy = notice.getByRole('button', { name: 'Trying again', exact: true });
  await expect.element(busy).toBeDisabled();
  expect(notice.element()).toBe(card);
  await expect.element(issue.getByRole('button', { name: 'Trying again' })).toBeDisabled();
  await expect.element(busy).toHaveFocus();
  await userEvent.keyboard('{Enter}{Space}');

  answer.resolve(unavailable());
  const stillRefused = tray.getByRole('dialog', { name: "Still couldn't create untitled" });
  await expect.element(stillRefused.getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(created).toEqual([{ path: 'untitled.md' }]);
  const finalAnswer = Promise.withResolvers<Response>();
  onTestFinished(() => finalAnswer.resolve(Response.json({ documentPath: 'untitled.md' })));
  const finalCreates = recordCreates(() => finalAnswer.promise, keys);
  await stillRefused.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => finalCreates).toEqual([{ path: 'untitled.md' }]);
  expect(card).toHaveAccessibleName("Still couldn't create untitled");
  await expect.element(stillRefused.getByRole('button', { name: 'Trying again' })).toBeDisabled();
  finalAnswer.resolve(Response.json({ documentPath: 'untitled.md' }));
  await expect.element(stillRefused).not.toBeInTheDocument();
  expect(keys).toEqual([expect.any(String), keys[0], keys[0]]);
  expect(pageCreateRefusals()).toEqual([]);
});

test.each([
  ['the tab still shows setup', () => presentPendingBrain(brainId), () => {}],
  [
    'the tab shows setup again while they are being read',
    () => {},
    () => presentPendingBrain(brainId),
  ],
  [
    'another brain is shown while they are being read',
    () => {},
    () => switchBrainScope({ brainPath: '/team/other' }),
  ],
])(
  'no page made during setup is sent, and each stays owed, when %s',
  async (_shown, before, during) => {
    await setupFinishedWithPages('untitled.md');
    const created = recordCreates();
    before();
    const finishing = sendPagesMadeDuringSetup();
    during();
    await finishing;

    expect(created).toEqual([]);
    expect(pageCreateRefusals()).toEqual([]);
    expect(owedPages()).toEqual(stillOwed);
  },
);

test('after the first local read fails, Try again sends only the selected setup page', async () => {
  await setupFinishedWithPages('untitled.md', 'another.md');
  failNextLocalRead();
  const created = recordCreates();
  await sendPagesMadeDuringSetup();

  expect(created).toEqual([]);
  expect(pageCreateRefusals().map(({ documentPath }) => documentPath)).toEqual([
    'untitled.md',
    'another.md',
  ]);
  expect(await retryPageCreate('untitled.md')).toBe(true);
  expect(created).toEqual([{ path: 'untitled.md' }]);
  expect(owedPages()).toEqual([{ phase: 'ready', pages: ['another.md'] }]);
});

test('a retry after a failed local read does not announce an existing page as newly created', async () => {
  await setupFinishedWithPages('untitled.md');
  failNextLocalRead();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('brain:createPage')) return alreadyExists();
    if (url.includes('/documents/lookup'))
      return Response.json(sharedDocument(brainId, documentId, 'untitled'));
    return new Response(null, { status: 404 });
  });
  await sendPagesMadeDuringSetup();

  expect(pageCreateRefusals()).toHaveLength(1);
  expect(await retryPageCreate('untitled.md')).toBe(false);
  expect(readPendingBrains(accountId)).toEqual([]);
  expect(pageCreateRefusals()).toEqual([]);
});

test('a failed local read ends this setup pass without discarding the pending page or its key', async () => {
  await setupFinishedWithPages('untitled.md');
  const keys: unknown[] = [];
  recordCreates(unanswered, keys);
  await sendPagesMadeDuringSetup();
  const created = recordCreates(() => Response.json(receipt), keys);
  failNextLocalRead();

  expect(await sendPagesMadeDuringSetup()).toBe(true);
  expect(created).toEqual([]);
  expect(owedPages()).toEqual(stillOwed);
  expect(pageCreateRefusals()).toMatchObject([{ documentPath: 'untitled.md', attempt: 'refused' }]);

  failNextLocalRead();
  expect(await retryPageCreate('untitled.md')).toBe(false);
  expect(created).toEqual([]);
  expect(await retryPageCreate('untitled.md')).toBe(true);
  expect(keys).toEqual([expect.any(String), keys[0]]);
  expect(readPendingBrains(accountId)).toEqual([]);
  expect(pageCreateRefusals()).toEqual([]);
});

function changePagesInAnotherTab(pages: readonly string[]): void {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const anotherTab = frame.contentWindow ?? expect.unreachable('the other tab opens');
  const key =
    Object.keys(localStorage).find((name) =>
      name.endsWith(`:${ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.pendingBrains}`),
    ) ?? expect.unreachable('the pending record is stored');
  const records: readonly Record<string, unknown>[] = JSON.parse(localStorage.getItem(key) ?? '[]');
  anotherTab.localStorage.setItem(
    key,
    JSON.stringify(records.map((record) => ({ ...record, pages }))),
  );
}

function followListChanges(): DerivedViewChannel[][] {
  const changed: DerivedViewChannel[][] = [];
  onTestFinished(subscribeToDocumentsChanged((channels) => changed.push(channels)));
  return changed;
}

test('a page another tab makes during setup is listed in this tab without a reload', async () => {
  bindPageAccount(accountId);
  onTestFinished(() => resetPageAccountForTests());
  const changed = followListChanges();
  onTestFinished(followPagesMadeDuringSetup());

  changePagesInAnotherTab(['from another tab.md']);

  await vi.waitFor(() => expect(changed).toContainEqual(['files']));
  expect(await listedNames()).toEqual(['from another tab.md']);
});

test('a tab that starts following the pages made during setup before its account is bound refreshes its list when another tab removes the last one', async () => {
  await createPageRequest({ path: 'untitled.md' });
  bindPageAccount(accountId);
  onTestFinished(() => resetPageAccountForTests());
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  onTestFinished(followPagesMadeDuringSetup());
  bindCreator();
  expect(await listedNames()).toEqual(['untitled.md']);
  const changed = followListChanges();

  changePagesInAnotherTab([]);

  await vi.waitFor(() => expect(changed).toContainEqual(['files']));
  expect(await listedNames()).toEqual([]);
});

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-api-fetch')>();
  const { callBrainFilesByFetch } = await import('@/test-utils/brain-api-fetch.test-helper');
  const { sendWithinScope } = await import('@/lib/public-api-client');
  return {
    ...actual,
    callBrainFiles: (
      operation: Parameters<typeof actual.callBrainFiles>[0],
      request: Parameters<typeof actual.callBrainFiles>[1],
    ) => {
      return request.scope === undefined
        ? callBrainFilesByFetch(operation, request)
        : sendWithinScope(request.scope, request.signal, (signal) =>
            callBrainFilesByFetch(operation, { ...request, signal }),
          );
    },
  };
});
