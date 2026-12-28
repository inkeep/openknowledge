import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { QueryObserver } from '@tanstack/react-query';
import { isValidElement } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { readShellQuery, shellQueries, showSignedInAccount } from '@/cloud-web/shell-data';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import {
  brainApiRoute,
  pageCreatedAnswer,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainPrincipalReply,
  setBrowserBrainId,
} from './brain-capabilities';
import { refreshBrowserBrainAccess } from './brain-principal';
import {
  brainAnswerFor,
  brainPrincipalFor,
  brainPrincipalOverStorageLimit,
} from './brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  createPageFromSeedAndUpdate,
  showCreatePageError,
  showCreatePageFailure,
} from './create-page';
import { createPageRequest } from './create-page-request';
import { pageCloudServer } from './data/clients/web-clients';
import { queryClient, refreshReads } from './data/query-client';
import { retryReadsAtOnce } from './data/retry-reads-at-once.test-helper';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from './data/settings-api.test-helper';
import { workspaceReads } from './data/settings-keys';
import { resetPageAccountForTests } from './page-account';
import { setBrainRuntime } from './runtime-profile';
import { isNoticeActive, toast, toastId } from './toast';
import {
  recheckStorageNoticeOnReturn,
  type StorageRefusedLimit,
  showWorkspaceStorageRefusal,
  storageLimitRefusing,
} from './workspace-storage-refusal';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const OTHER_BRAIN_ID = '0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
const WORKSPACE_ID = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';
const ACCOUNT_ID = SETTINGS_API_ACCOUNT.id;
const REFUSAL_NOTICE = toastId('workspace-storage-refusal');
const UNREACHABLE = { answer: 'none', applied: false } as const;

const WITH_ROOM = brainPrincipalFor('editor', ACCOUNT_ID);
const OVER_DOCUMENTS = brainPrincipalOverStorageLimit('editor', 'documentStorage', ACCOUNT_ID);
const OVER_ASSETS = brainPrincipalOverStorageLimit('editor', 'assetStorage', ACCOUNT_ID);

let installed: SettingsApiFake | undefined;

beforeEach(() => {
  const location = new URL(`https://cloud.example/projects/${BRAIN_ID}/`);
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', Object.assign(Object.create(globalThis), { location }));
  vi.spyOn(toast, 'show');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setBrowserBrainId(BRAIN_ID);
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  toast.clearAll();
  queryClient.clear();
  resetPageAccountForTests();
  installed?.uninstall();
  installed = undefined;
  setBrowserBrainId(null);
  setBrainRuntime(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function noticedLimit(): StorageRefusedLimit | null {
  if (!isNoticeActive(REFUSAL_NOTICE)) return null;
  const description = vi
    .mocked(toast.show)
    .mock.calls.map(([notice]) => notice)
    .findLast((notice) => 'id' in notice && notice.id === REFUSAL_NOTICE)?.description;
  if (!isValidElement<{ readonly message: string }>(description))
    throw new Error('the refusal notice says nothing');
  return description.props.message.startsWith('New documents') ? 'documentStorage' : 'assetStorage';
}

interface Refusing {
  readonly createDocuments: StorageRefusedLimit | null;
  readonly upload: StorageRefusedLimit | null;
}

test.each<[string, Principal | null, Refusing]>([
  [
    'refuses an Editor a new page, not an upload, when only documents are over their limit',
    OVER_DOCUMENTS,
    { createDocuments: 'documentStorage', upload: null },
  ],
  [
    'refuses an Editor an upload, not a new page, when only assets are over their limit',
    OVER_ASSETS,
    { createDocuments: null, upload: 'assetStorage' },
  ],
  [
    'leaves a Viewer to the refusal of their role',
    brainPrincipalOverStorageLimit('viewer', 'documentStorage'),
    { createDocuments: null, upload: null },
  ],
  [
    'refuses nothing within the limits',
    brainPrincipalFor('owner'),
    { createDocuments: null, upload: null },
  ],
  [
    'refuses nothing before the server said what the person may do',
    null,
    { createDocuments: null, upload: null },
  ],
])('a storage limit %s', (_case, principal, refusing) => {
  if (principal !== null) bindBrowserBrainPrincipal(principal);

  expect({
    createDocuments: storageLimitRefusing('createDocuments'),
    upload: storageLimitRefusing('upload'),
  }).toEqual(refusing);
});

function openStorageMember({ text, files }: { text: number; files: number }): SettingsApiFake {
  setBrainRuntime(true);
  const api = installSettingsApi({
    workspaces: [
      {
        workspaceId: WORKSPACE_ID,
        name: 'Team',
        alias: 'team',
        role: 'member',
        usageLimits: { documentStorage: 100, assetStorage: 100 },
      },
    ],
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Project',
        alias: 'project',
        role: 'editor',
        storedBytes: { text, files },
      },
    ],
  });
  installed = api;
  showSignedInAccount(SETTINGS_API_ACCOUNT);
  enterBrain({
    name: 'Project',
    brain: {
      host: 'cloud',
      brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable(),
      workspaceId: WORKSPACE_ID,
      account: { server: pageCloudServer(), accountId: ACCOUNT_ID },
    },
  });
  bindBrowserBrainPrincipal(WITH_ROOM);
  answerAccess(api, WITH_ROOM);
  return api;
}

function answerAccess(api: SettingsApiFake, access: Principal): void {
  api.replaceEveryAnswer('brains.get', {
    ...brainAnswerFor(BRAIN_ID, access),
    workspaceId: WORKSPACE_ID,
  });
}

function workspaceUsage() {
  return shellQueries(ACCOUNT_ID).workspaceUsage(WORKSPACE_ID);
}

async function measuredWithinBefore(api: SettingsApiFake): Promise<void> {
  api.setUsageLimits(WORKSPACE_ID, { documentStorage: 200 });
  const { usage } = await readShellQuery(workspaceUsage());
  expect(usage?.documentStorage.status).toBe('within');
  api.setUsageLimits(WORKSPACE_ID, { documentStorage: 100 });
}

describe('the out-of-storage notice', () => {
  test('goes once access and the storage of the workspace, both read again, have room for what it refused', async () => {
    const api = openStorageMember({ text: 0, files: 110 });
    bindBrowserBrainPrincipal(OVER_DOCUMENTS);
    answerAccess(api, OVER_ASSETS);
    const access = api.hold('brains.get');

    const checked = showWorkspaceStorageRefusal('documentStorage');
    await access.reached;
    expect(noticedLimit()).toBe('documentStorage');
    access.release();
    await checked;

    expect(noticedLimit()).toBeNull();
    expect(api.requests.map(({ operation }) => operation)).toEqual([
      'brains.get',
      'workspaces.get',
    ]);
  });

  test('of a refused upload stays while uploads are over the limit of the workspace and pages are not', async () => {
    openStorageMember({ text: 0, files: 110 });

    await showWorkspaceStorageRefusal('assetStorage');

    expect(noticedLimit()).toBe('assetStorage');
  });

  test.each<[string, number, (api: SettingsApiFake) => void | Promise<void>]>([
    ['access still refuses for storage alone', 0, (api) => answerAccess(api, OVER_DOCUMENTS)],
    ['access cannot be read again', 0, (api) => api.failEvery('brains.get', UNREACHABLE)],
    [
      'the workspace is over its limit, though it was measured within it',
      110,
      measuredWithinBefore,
    ],
    [
      'the storage of the workspace cannot be measured',
      0,
      (api) => api.setUsageUnavailable(WORKSPACE_ID, true),
    ],
    [
      'the workspace answers without its storage',
      0,
      (api) => {
        const [workspace] = api.workspaces;
        expect(workspace).not.toHaveProperty('usage');
        api.replaceEveryAnswer('workspaces.get', workspace);
      },
    ],
  ])('stays while %s, on a return to the tab too', async (_case, text, arrange) => {
    const api = openStorageMember({ text, files: 0 });
    await arrange(api);

    await showWorkspaceStorageRefusal('documentStorage');
    expect(noticedLimit()).toBe('documentStorage');

    await recheckStorageNoticeOnReturn(refreshBrowserBrainAccess());
    expect(noticedLimit()).toBe('documentStorage');
  });

  test('goes on a return that finds the person’s role blocks the action too, leaving that refusal', async () => {
    const api = openStorageMember({ text: 0, files: 110 });
    answerAccess(api, OVER_ASSETS);
    await showWorkspaceStorageRefusal('assetStorage');
    expect(noticedLimit()).toBe('assetStorage');

    answerAccess(api, brainPrincipalOverStorageLimit('viewer', 'assetStorage', ACCOUNT_ID));
    api.requests.length = 0;
    await recheckStorageNoticeOnReturn(refreshBrowserBrainAccess());

    expect(noticedLimit()).toBeNull();
    expect(api.requests.map(({ operation }) => operation)).toEqual(['brains.get']);
  });

  test('stays for a newer refusal when access read for the one before it finds room', async () => {
    const api = openStorageMember({ text: 0, files: 0 });
    answerAccess(api, OVER_DOCUMENTS);
    await showWorkspaceStorageRefusal('documentStorage');

    answerAccess(api, WITH_ROOM);
    const older = api.hold('brains.get');
    const returning = recheckStorageNoticeOnReturn();
    await older.reached;
    answerAccess(api, OVER_ASSETS);
    const newer = api.hold('brains.get');
    const refusing = showWorkspaceStorageRefusal('assetStorage');
    older.release();
    await newer.reached;
    newer.release();
    await Promise.all([returning, refusing]);

    expect(noticedLimit()).toBe('assetStorage');
  });

  test('stays for a newer refusal, checked on its own, when the storage measured for the one before it has room', async () => {
    const api = openStorageMember({ text: 0, files: 110 });
    const measured = api.hold('workspaces.get');
    const checkingDocuments = showWorkspaceStorageRefusal('documentStorage');
    await measured.reached;

    answerAccess(api, OVER_ASSETS);
    await showWorkspaceStorageRefusal('assetStorage');
    expect(storageLimitRefusing('upload')).toBe('assetStorage');
    measured.release();
    await checkingDocuments;

    expect(noticedLimit()).toBe('assetStorage');
  });

  test('goes when room is measured while a return cannot read access again', async () => {
    const api = openStorageMember({ text: 0, files: 0 });
    const measured = api.hold('workspaces.get');
    const checking = showWorkspaceStorageRefusal('documentStorage');
    await measured.reached;
    const access = getBrowserBrainPrincipalReply();

    api.failNext('brains.get', UNREACHABLE);
    const returning = recheckStorageNoticeOnReturn();
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith(
        '[brain-access] could not re-read brain access',
        expect.anything(),
      ),
    );
    expect(getBrowserBrainPrincipalReply()).toBe(access);
    measured.release();
    await Promise.all([checking, returning]);

    expect(noticedLimit()).toBeNull();
  });

  test('goes when room is measured while access is read again unchanged, whether or not storage could be measured once more', async () => {
    const api = openStorageMember({ text: 0, files: 0 });
    const measured = api.hold('workspaces.get');
    const checking = showWorkspaceStorageRefusal('documentStorage');
    await measured.reached;
    const access = getBrowserBrainPrincipalReply();

    await refreshBrowserBrainAccess();
    expect(getBrowserBrainPrincipalReply()).not.toBe(access);
    api.failEvery('workspaces.get', UNREACHABLE);
    measured.release();
    await checking;

    expect(noticedLimit()).toBeNull();
  });

  test('stays when room is measured but the newest access still refuses for storage alone', async () => {
    const api = openStorageMember({ text: 0, files: 0 });
    const measured = api.hold('workspaces.get');
    const checking = showWorkspaceStorageRefusal('documentStorage');
    await measured.reached;

    answerAccess(api, OVER_DOCUMENTS);
    await recheckStorageNoticeOnReturn();
    measured.release();
    await checking;

    expect(noticedLimit()).toBe('documentStorage');
  });

  test('stays when a refresh of the workspace brings back storage measured before the refusal', async () => {
    const api = openStorageMember({ text: 110, files: 0 });
    await measuredWithinBefore(api);
    const measured = api.hold('workspaces.get');
    const checking = showWorkspaceStorageRefusal('documentStorage');
    await measured.reached;

    refreshReads(queryClient, workspaceReads(ACCOUNT_ID));
    const restored = queryClient.getQueryState(workspaceUsage().queryKey);
    expect(restored?.fetchStatus).toBe('idle');
    expect(restored?.data?.usage?.documentStorage.status).toBe('within');
    measured.release();
    await checking;

    expect(noticedLimit()).toBe('documentStorage');
  });

  test('goes after a failed measure is tried again, and the storage banner shows the room it found', async () => {
    retryReadsAtOnce();
    const api = openStorageMember({ text: 110, files: 0 });
    await readShellQuery(workspaceUsage());
    const banner = new QueryObserver(queryClient, workspaceUsage());
    onTestFinished(banner.subscribe(() => {}));
    const shownStorage = () => banner.getCurrentResult().data?.usage?.documentStorage;
    expect(shownStorage()).toMatchObject({ limit: 100, status: 'over' });
    api.setUsageLimits(WORKSPACE_ID, { documentStorage: 200 });
    api.failNext('workspaces.get', UNREACHABLE);

    await showWorkspaceStorageRefusal('documentStorage');

    expect(noticedLimit()).toBeNull();
    expect(shownStorage()).toMatchObject({ limit: 200, status: 'within' });
  });
});

interface AskedCloud {
  access: () => Principal | Promise<Response>;
  createPage?: () => Response;
}

function askCloud(answers: AskedCloud): readonly string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const brainId = /^\/v1\/brains\/([^/]+)$/.exec(url.pathname)?.[1];
    if (brainId !== undefined) {
      asked.push('access');
      const access = await answers.access();
      return access instanceof Response ? access : Response.json(brainAnswerFor(brainId, access));
    }
    if (brainApiRoute(input) !== 'documents' || answers.createPage === undefined)
      throw new Error(`Unexpected request: ${url.href}`);
    asked.push('new page');
    return answers.createPage();
  });
  return asked;
}

const outOfDocumentStorage = () =>
  publicApiError(507, 'STORAGE_LIMIT_REACHED', STORAGE_LIMIT_REACHED_MESSAGES.documentStorage);

describe('what the app learns from a refusal', () => {
  test('after Cloud refuses a new page for storage, the next is refused without asking for it, and one is asked for again once access has room', async () => {
    installWebStorageInNode();
    setBrainRuntime(true);
    bindBrowserBrainPrincipal(WITH_ROOM);
    const answers = { access: () => OVER_DOCUMENTS, createPage: outOfDocumentStorage };
    const asked = askCloud(answers);
    const outOfStorage = { ok: false, error: { kind: 'http', status: 507, outOfStorage: true } };

    const first = await createPageRequest({ path: 'notes/plan.md' });
    expect(first).toMatchObject(outOfStorage);
    if (!first.ok) showCreatePageError(first.error);
    expect(noticedLimit()).toBe('documentStorage');
    await vi.waitFor(() => expect(storageLimitRefusing('createDocuments')).toBe('documentStorage'));
    expect(asked).toEqual(['new page', 'access']);

    answers.access = () => WITH_ROOM;
    answers.createPage = () => pageCreatedAnswer('notes/plan.md');
    expect(await createPageRequest({ path: 'notes/plan.md' })).toEqual(outOfStorage);
    await vi.waitFor(() => expect(storageLimitRefusing('createDocuments')).toBeNull());
    expect(asked).toEqual(['new page', 'access', 'access']);

    expect(await createPageRequest({ path: 'notes/plan.md' })).toMatchObject({
      ok: true,
      path: 'notes/plan.md',
    });
  });

  test('a batch of refusals reads access again once', async () => {
    bindBrowserBrainPrincipal(WITH_ROOM);
    const asked = askCloud({ access: () => OVER_ASSETS });

    await Promise.all(['a', 'b', 'c'].map(() => showWorkspaceStorageRefusal('assetStorage')));

    expect(storageLimitRefusing('upload')).toBe('assetStorage');
    expect(asked).toEqual(['access']);
  });

  test('another brain opening closes the notice, and a read of access still waiting then does not hold back that brain’s own', async () => {
    bindBrowserBrainPrincipal(WITH_ROOM);
    const stalled = Promise.withResolvers<Response>();
    onTestFinished(() => stalled.resolve(Response.json({})));
    const answers: AskedCloud = { access: () => stalled.promise };
    const asked = askCloud(answers);
    void showWorkspaceStorageRefusal('assetStorage');
    await vi.waitFor(() => expect(asked).toEqual(['access']));

    switchBrainScope({ brainPath: `/projects/${OTHER_BRAIN_ID}/` });
    expect(noticedLimit()).toBeNull();
    setBrowserBrainId(OTHER_BRAIN_ID);
    bindBrowserBrainPrincipal(WITH_ROOM);
    answers.access = () => OVER_ASSETS;
    await showWorkspaceStorageRefusal('assetStorage');

    expect(storageLimitRefusing('upload')).toBe('assetStorage');
    expect(asked).toEqual(['access', 'access']);
  });
});

test.each([
  ['for storage shows the out-of-storage notice', outOfDocumentStorage, 'documentStorage'],
  [
    'for another reason shows that reason instead',
    () =>
      publicApiError(409, 'CONFLICT', 'A page with that name already exists.', {
        reason: 'conflict',
      }),
    null,
  ],
] as const)('a page made from a link that Cloud refuses %s', async (_case, createPage, limit) => {
  setBrainRuntime(true);
  askCloud({ access: () => WITH_ROOM, createPage });

  const failure = await createPageFromSeedAndUpdate(
    { initialDir: 'notes', suggestedName: 'plan' },
    { addPage: () => {} },
  ).catch((error: unknown) => error);
  showCreatePageFailure(failure);

  expect(toast.show).toHaveBeenCalledOnce();
  expect(noticedLimit()).toBe(limit);
});
