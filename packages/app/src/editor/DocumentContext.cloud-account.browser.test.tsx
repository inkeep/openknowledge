import {
  broadcastAccountSignOut,
  broadcastAccountSignOutSettled,
} from '@inkeep/openknowledge-core/cloud-constants';
import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  storageNameBase,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { lastOpenDocumentPath } from '@/cloud-web/brain-preview';
import { loadOmnibarRecents } from '@/components/command-palette-recents';
import { docNavigationTarget } from '@/components/navigation-targets';
import { fetchApiConfig } from '@/lib/api-config';
import { brainAdmissionAllowed } from '@/lib/brain-admission';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  beginBrainSessionSignOut,
  brainSessionSigningOut,
  cancelBrainSessionSignOut,
  keepPageWhenAccountSessionEnds,
} from '@/lib/brain-session-ended';
import { CollaborationSession } from '@/lib/collaboration-session';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { emitSocketEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { documentIndexOf } from './document-index';
import { docTabId, listedTabItems } from './editor-tabs';
import {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  endPageListRefresh,
} from './page-list-cache';

let collabUrl: string | null = null;

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-collab-url')>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl,
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');

const RAW_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const BRAIN_ID = issued(parseCloudBrainId(RAW_BRAIN_ID));

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

const testerLocation = `${location.pathname}${location.search}${location.hash}`;

let openDocument: ReturnType<typeof useDocumentContext>['openDocument'] | null = null;
let shown: ReturnType<typeof useDocumentContext> | null = null;

function Harness() {
  const context = useDocumentContext();
  openDocument = context.openDocument;
  shown = context;
  return (
    <>
      <output data-testid="tabs">{context.openTabs.join('|')}</output>
      <output data-testid="restored">{String(context.tabSessionLoaded)}</output>
    </>
  );
}

async function openCloudBrainAs(accountId: string, route = '') {
  window.history.replaceState(null, '', `/projects/${RAW_BRAIN_ID}/${route}`);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: `/projects/${RAW_BRAIN_ID}` });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) =>
      /\/v1\/brains\/[^/]+\/bootstrap$/.test(new URL(input, location.href).pathname)
        ? Promise.resolve(
            Response.json({
              projectId: RAW_BRAIN_ID,
              runtimeProfile: 'store-backed',
              collabUrl: 'ws://localhost:1/collab',
            }),
          )
        : new URL(input, location.href).pathname === '/v1/me'
          ? Promise.resolve(Response.json(accountAnswerFor(brainPrincipalFor('editor', accountId))))
          : new URL(input, location.href).pathname === `/v1/brains/${RAW_BRAIN_ID}`
            ? Promise.resolve(
                Response.json(brainAnswerFor(RAW_BRAIN_ID, brainPrincipalFor('editor', accountId))),
              )
            : new Promise<Response>(() => {}),
    ),
  );
  expect((await fetchApiConfig()).status).toBe('ok');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'acme',
      brainId: BRAIN_ID,
    },
    name: 'Shared',
  });
  collabUrl = 'ws://localhost:1/collab';
  render(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('restored').textContent).toBe('true'));
}

function savedTabSessions(): string[] {
  return Object.keys(window.localStorage)
    .filter((key) => storageNameBase(key) === 'editor-tabs-v3')
    .map((key) => window.localStorage.getItem(key) ?? '');
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.history.replaceState(null, '', testerLocation);
  collabUrl = null;
  openDocument = null;
  shown = null;
});

test('account B reopens none of the tabs account A had open in the same Cloud brain', async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
  await waitFor(() =>
    expect(savedTabSessions().some((value) => value.includes(docTabId('Plan.mdx')))).toBe(true),
  );
  cleanup();

  await openCloudBrainAs('account-b');
  expect(screen.getByTestId('tabs').textContent).toBe('');
  cleanup();

  await openCloudBrainAs('account-a');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
});

test("the shell's brain card previews the page each account last had open, at its listed path, and no other account's", async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  await waitFor(() =>
    expect(savedTabSessions().some((value) => value.includes(docTabId('Plan.mdx')))).toBe(true),
  );
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBeNull();
  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));

  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-b')).toBeNull();
});

test("reopening a brain before its listing arrives keeps the brain card's last open page path", async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));
  cleanup();

  act(() => publishListedDocuments([], { authoritative: false }));
  const savedBeforeReopen = savedTabSessions();
  await openCloudBrainAs('account-a');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
  await waitFor(() => expect(savedTabSessions()).not.toEqual(savedBeforeReopen));
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx');

  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));
});

test("a failed listing refresh does not bring back a last open page path the brain's listing already dropped", async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  act(() => publishListedDocuments(['Plan.mdx']));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx'));
  cleanup();

  act(() => publishListedDocuments([], { authoritative: false }));
  await openCloudBrainAs('account-a');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx')));
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBe('Plan.mdx');

  act(() => publishListedDocuments([]));
  await waitFor(() => expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBeNull());
  expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx'));

  act(() => publishListedDocuments([], { authoritative: false }));
  expect(screen.getByTestId('tabs').textContent).toBe(docTabId('Plan.mdx'));
  expect(lastOpenDocumentPath(RAW_BRAIN_ID, 'account-a')).toBeNull();
});

test('a refusal after a session restore still holds the real document session', async () => {
  let session: CollaborationSession | undefined;
  const restore = CollaborationSession.prototype.restoreIdentity;
  const spy = vi
    .spyOn(CollaborationSession.prototype, 'restoreIdentity')
    .mockImplementation(function (this: CollaborationSession) {
      session = this;
      return restore.call(this);
    });
  try {
    await openCloudBrainAs('restored-account');
    act(() => {
      beginBrainSessionSignOut();
      cancelBrainSessionSignOut();
    });
    const { websocket } = session ?? expect.unreachable('the brain opened no session');
    act(() =>
      emitSocketEvent(websocket, 'close', {
        event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
      }),
    );
    await waitFor(() => expect(brainAdmissionAllowed()).toBe(false));
    expect(websocket.shouldConnect).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

test('a file-only tab stops its document connection as soon as another tab starts signing out', async () => {
  let session: CollaborationSession | undefined;
  const create = CollaborationSession.prototype.createProvider;
  const spy = vi
    .spyOn(CollaborationSession.prototype, 'createProvider')
    .mockImplementation(function (this: CollaborationSession, configuration) {
      session = this;
      return create.call(this, configuration);
    });
  switchBrainScope({ brainPath: '/acme/shared' });
  setBrowserBrainId(RAW_BRAIN_ID);
  keepPageWhenAccountSessionEnds(async () => 'alive');
  try {
    render(
      <DocumentProvider
        readOnlyDocument={{
          documentPath: 'Shared plan',
          docExt: '.md',
          collaborationUrl: `ws://localhost:1/v1/brains/${RAW_BRAIN_ID}/collab?documentId=shared`,
          principal: {
            id: 'file-reader',
            display_name: 'Reader',
            display_email: '',
            source: 'authenticated',
            createdAt: '2026-11-05T00:00:00.000Z',
            displayName: 'Reader',
            displayEmail: '',
          },
          onRejected: () => {},
          onRenameRedirect: () => {},
          onDisconnected: () => {},
        }}
      >
        <Harness />
      </DocumentProvider>,
    );
    await waitFor(() => expect(session).toBeDefined());
    expect(session?.websocket.shouldConnect).toBe(true);
    broadcastAccountSignOut();
    await waitFor(() => expect(session?.websocket.shouldConnect).toBe(false));
    expect(brainSessionSigningOut()).toBe(true);
  } finally {
    broadcastAccountSignOutSettled(true);
    await waitFor(() => expect(brainSessionSigningOut()).toBe(false));
    spy.mockRestore();
  }
});

test('a followed page is listed once its address opens the window, not when its tab comes back', async () => {
  await openCloudBrainAs('account-a');
  act(() => openDocument?.('Plan.mdx'));
  act(() => openDocument?.('Notes.md', { follow: true }));
  await waitFor(() =>
    expect(savedTabSessions().some((value) => value.includes(docTabId('Notes.md')))).toBe(true),
  );
  expect(loadOmnibarRecents().map((entry) => entry.path)).toEqual(['Plan.mdx']);
  cleanup();
  await openCloudBrainAs('account-a');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toContain('Notes.md'));
  expect(loadOmnibarRecents().map((entry) => entry.path)).toEqual(['Plan.mdx']);
  cleanup();
  await openCloudBrainAs('account-a', '#/Notes.md');
  await waitFor(() => expect(screen.getByTestId('tabs').textContent).toContain('Notes.md'));
  expect(loadOmnibarRecents().map((entry) => entry.path)).toEqual(['Notes.md', 'Plan.mdx']);
});

test.for([
  { typed: ' New ones.', leadsTo: 'proposal.md', order: ['type', 'answer', 'list'] },
  { typed: ' New ones.', leadsTo: 'proposal.md', order: ['type', 'list', 'answer'] },
  { typed: ' New ones.', leadsTo: 'proposal.md', order: ['list', 'type', 'answer'] },
  { typed: '', leadsTo: 'draft.md', order: ['list', 'type', 'answer'] },
] as const)(
  'the saved copy of a page that was renamed while another took its name leads to $leadsTo with "$typed" typed into it when it goes $order',
  async ({ typed, leadsTo, order }) => {
    onTestFinished(__resetPageListCacheForTests);
    await openCloudBrainAs('account-a');
    act(() => shown?.updateServerInstanceId('server-one'));
    const draft = new Y.Doc();
    onTestFinished(() => draft.destroy());
    draft.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'old');
    draft.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, 'lineage-of-old');
    draft.getText('source').insert(0, 'Saved words.');
    const pageAt = (path: string) => {
      const entry = shown?.providerPool?.entries.get(path);
      return entry?.kind === 'active' ? entry : undefined;
    };
    const textAt = (path: string) => pageAt(path)?.provider.document.getText('source').toString();
    const list = (ids: Readonly<Record<string, string>>) =>
      act(() =>
        shown?.syncOpenTabsWithKnownTargets({
          pages: new Set(Object.keys(ids)),
          folderPaths: new Set(),
          assetPaths: new Set(),
          index: documentIndexOf(
            new Set(Object.keys(ids).map((path) => storedDocumentPath(path))),
            true,
            listedTabItems(
              Object.entries(ids).map(([documentPath, docId]) => ({
                kind: 'document',
                documentPath,
                docId,
                path: documentPath,
              })),
            ),
          ),
        }),
      );
    const clickDraft = () =>
      act(() => shown?.openTarget(docNavigationTarget('draft.md', 'plain'), { itemId: 'old' }));
    const serverOpensOldPageAt = async (path: string) => {
      const { provider } = pageAt(path) ?? expect.unreachable(`${path} is not open`);
      await act(async () => {
        Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(draft), provider);
        provider.synced = true;
      });
    };
    list({ 'draft.md': 'old' });
    clickDraft();
    await serverOpensOldPageAt('draft.md');
    await waitFor(() => expect(pageAt('draft.md')?.persistence).toBeTruthy());
    await act(async () => {
      await pageAt('draft.md')?.persistence?.whenSynced;
      await pageAt('draft.md')?.persistence?.flushFullState();
    });
    act(() => shown?.closeTab('draft.md'));

    const read = beginPageListRefresh();
    clickDraft();
    await waitFor(() => expect(textAt('draft.md')).toBe('Saved words.'));
    const savedCopy = pageAt('draft.md')?.provider;
    const steps = {
      type: () => savedCopy?.document.getText('source').insert(12, typed),
      list: () => {
        list({ 'proposal.md': 'old', 'draft.md': 'new' });
        endPageListRefresh(read);
      },
      answer: () => savedCopy?.permissionDeniedHandler('doc-lineage-mismatch'),
    };
    for (const step of order) await act(async () => steps[step]());

    await waitFor(() => expect(pageAt(leadsTo)?.provider ?? savedCopy).not.toBe(savedCopy));
    await waitFor(() => expect(screen.getByTestId('tabs').textContent).toBe(docTabId(leadsTo)));
    if (typed === '') {
      expect(textAt('draft.md')).toBe('');
      return;
    }
    await serverOpensOldPageAt(leadsTo);
    await waitFor(() => expect(textAt(leadsTo)).toBe(`Saved words.${typed}`));
  },
);
