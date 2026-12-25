import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { LOCAL_ENDPOINT_HOST } from '@inkeep/openknowledge-core/local-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  type BrainRole,
  brainCapabilities,
  type CloudBrain,
} from '@inkeep/openknowledge-core/public-api';
import type { Messages } from '@lingui/core';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { enterBrain, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsSnapshot } from './v1-store';

const fixture = vi.hoisted(() => ({
  editor: null as Editor | null,
  refresh: vi.fn(),
  snapshot: { status: 'ready', threads: [], refreshing: false, failure: null } as CommentsSnapshot,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => null,
  useDocumentContext: () => ({
    activeProvider: { configuration: { name: 'notes' } },
    principal: { id: 'me' },
    principalState: { kind: 'known', principal: { id: 'me' } },
    recycleDocument: vi.fn(),
  }),
}));
vi.mock('@/editor/active-editor', () => ({ useVisibleEditorForDoc: () => fixture.editor }));
vi.mock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => false }));
vi.mock('./provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./provider')>()),
  useCommentsAvailable: () => true,
  useCommentsServed: () => 'served',
}));
vi.mock('./document-id', () => ({ useCommentDocumentId: () => 'doc_01m7p56r9wf3jtg6dpvx1et023' }));
vi.mock('./use-comment-draft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./use-comment-draft')>()),
  useCommentDraftScope: () => null,
}));
vi.mock('./v1-store', () => ({
  currentCommentsScope: (docId: string | null) => ({ workspaceId: 'project', docId }),
  refreshCommentThreads: fixture.refresh,
  useCommentThreads: () => fixture.snapshot,
  useCommentsListLiveness: () => 'live',
  useDeletedCommentThreadIds: () => [],
}));

import { CommentsTab } from './CommentsTab';
import { emitOpenThread } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const BRAIN_PATH = `/projects/${BRAIN_ID}`;
const invitation = 'No comments yet. Select text in the document to add one.';
const unavailable = 'Comments aren’t available with your current access.';
let permissionFailure: (() => Response | Promise<never>) | null;
let role: BrainRole;
let workspaceReadOnly: boolean;
let workspaceStanding: 'member' | 'guest';
let requests: Array<{ url: URL; namedAccount: string | null }>;

beforeEach(() => {
  fixture.snapshot = { status: 'ready', threads: [], refreshing: false, failure: null };
  fixture.refresh.mockResolvedValue(fixture.snapshot);
  queryClient.clear();
  initializeBrainScope({ brainPath: BRAIN_PATH });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'me',
    display_name: 'Me',
    display_email: '',
    displayName: 'Me',
    displayEmail: '',
    source: 'authenticated',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
  });
  window.history.pushState(null, '', `${BRAIN_PATH}/notes`);
  role = 'editor';
  workspaceReadOnly = false;
  workspaceStanding = 'member';
  permissionFailure = null;
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requests.push({
        url,
        namedAccount: new Headers(init?.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
      });
      if (url.pathname !== `/v1/brains/${BRAIN_ID}`) throw new Error(`Unexpected read: ${url}`);
      if (permissionFailure !== null) return permissionFailure();
      return Response.json({
        kind: 'cloud',
        id: BRAIN_ID,
        workspaceId: 'workspace',
        workspaceAlias: 'workspace',
        workspaceName: 'Workspace',
        workspaceStanding,
        name: 'Notes',
        alias: 'notes',
        description: '',
        status: 'ready',
        origin: null,
        url: null,
        collabUrl: null,
        audience: 'restricted',
        createdAt: '2026-09-01T09:00:00.000Z',
        updatedAt: '2026-10-02T10:30:00.000Z',
        ...brainCapabilities({
          kind: 'role',
          standing: workspaceStanding,
          role,
          workspaceReadOnly,
        }),
        lastOpenedAt: null,
        owners: [],
      } satisfies CloudBrain);
    }),
  );
});
afterEach(() => {
  act(() => {
    setBrainOpenState(BRAIN_OPEN);
    emitOpenThread(null);
  });
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  window.history.pushState(null, '', '/');
  initializeBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

function renderTab(as: BrainRole, onDestinationComplete?: (target: HTMLElement) => void) {
  role = as;
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <CommentsTab documentPath="notes" onDestinationComplete={onDestinationComplete} />
    </QueryClientProvider>,
  );
}

function openEditor({ editable }: { editable: boolean }): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: [StarterKit],
    content: '<p>Only the current text</p>',
    editable,
  });
  onTestFinished(() => {
    editor.destroy();
    element.remove();
  });
  return editor;
}

test('a Guest Editor in a read-only workspace is directed to the owner without subscription details', async () => {
  workspaceReadOnly = true;
  workspaceStanding = 'guest';
  renderTab('editor');
  await screen.findByText('This workspace is read-only. Contact the workspace owner.');
  expect(screen.queryByText(/subscrib|billing/i)).toBeNull();
});

test('viewers see why comments are unavailable without a retry or invitation', async () => {
  renderTab('viewer');
  await screen.findByText('Comments aren’t available with your current access.');
  const panel = screen.getByRole('region', { name: 'Comments' });
  expect(panel.textContent).toContain('Comments aren’t available with your current access.');
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.queryByText(invitation)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('an owner in a read-only workspace is told the workspace is read-only, not that their access lacks comments, in the language they switch to', async () => {
  workspaceReadOnly = true;
  renderTab('owner');
  await screen.findByText('This workspace is read-only until a workspace owner subscribes.');
  expect(screen.getByRole('region', { name: 'Comments' }).textContent).not.toContain(unavailable);
  expect(screen.queryByText(invitation)).toBeNull();

  onTestFinished(() => act(() => i18n.activate(FALLBACK_LOCALE)));
  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  act(() => i18n.activate('es'));

  expect(
    screen.getByText(
      'Este espacio de trabajo está en solo lectura hasta que un propietario del espacio de trabajo se suscriba.',
    ),
  ).toBeVisible();
});

test('a viewer in a read-only workspace is told their access lacks comments, since subscribing alone would not give them comments', async () => {
  workspaceReadOnly = true;
  renderTab('viewer');
  await screen.findByText(unavailable);
  const panel = screen.getByRole('region', { name: 'Comments' });
  expect(panel.textContent).toContain(unavailable);
  expect(panel.textContent).not.toContain(
    'This workspace is read-only until a workspace owner subscribes.',
  );
  expect(screen.queryByText(invitation)).toBeNull();
});

test('a brain answer whose capabilities this build cannot read leaves comments open, as a failed read does', async () => {
  permissionFailure = () =>
    Response.json({
      kind: 'cloud',
      id: BRAIN_ID,
      workspaceId: 'workspace',
      workspaceAlias: 'workspace',
      workspaceName: 'Workspace',
      workspaceStanding: 'member' as const,
      name: 'Notes',
      alias: 'notes',
      description: '',
      status: 'ready',
      origin: null,
      url: null,
      collabUrl: null,
      audience: 'restricted',
      capabilities: [{ action: 'comment', allowed: true, reasons: [] }],
    });
  renderTab('editor');
  expect(await screen.findByText(invitation)).toBeTruthy();
  expect(screen.queryByText(unavailable)).toBeNull();
});

test('local comments remain available without a Cloud permission read', async () => {
  window.history.pushState(null, '', '/');
  renderTab('viewer');
  expect(await screen.findByText(invitation)).toBeTruthy();
  expect(requests).toEqual([]);
});

test('a forbidden comments answer never invites a comment or offers a retry', async () => {
  fixture.snapshot = {
    status: 'error',
    threads: [],
    refreshing: false,
    failure: { ok: false, reason: 'forbidden', status: 403, source: 'api' },
  };
  renderTab('editor');
  await screen.findByText(unavailable);
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.queryByText(invitation)).toBeNull();
});

function threadOn(
  threadId: string,
  target: CommentsSnapshot['threads'][number]['target'],
  body: string,
): CommentsSnapshot['threads'][number] {
  return {
    brainId: BRAIN_ID,
    id: threadId,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    path: 'notes.md',
    target,
    visibility: 'shared',
    createdBy: { id: 'me', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: BRAIN_ID,
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
        id: `${threadId}-message`,
        threadId,
        createdBy: { id: 'me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body,
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

test('Desktop Cloud reads comment permission for its brain through the desktop app’s local endpoint, named for the brain’s account', async () => {
  const server = issued(parseCloudServer('https://desktop-cloud.example'));
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: { config: {} } });
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...createLocalEndpointStandIn().inputs,
      fetch: (url, init) => fetch(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'me' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Notes',
  });
  renderTab('editor');
  await screen.findByText(invitation);
  const permissionReads = requests.filter(({ url }) =>
    url.pathname.endsWith(`/brains/${BRAIN_ID}`),
  );
  expect(permissionReads).toHaveLength(1);
  expect(permissionReads[0]?.url.hostname).toBe(LOCAL_ENDPOINT_HOST);
  expect(permissionReads[0]?.namedAccount).toBe('me');
});

test('a failed permission refresh preserves loaded comments and the chosen project scope', async () => {
  fixture.snapshot = {
    ...fixture.snapshot,
    threads: [threadOn('thread-1', { kind: 'document' }, 'Loaded comment')],
  };
  renderTab('editor');
  await screen.findByText('Loaded comment');
  await userEvent.click(screen.getByTestId('panel-scope-project'));
  await waitFor(() =>
    expect(screen.getByTestId('panel-scope-project').getAttribute('aria-pressed')).toBe('true'),
  );
  const panel = screen.getByRole('region', { name: 'Comments' });
  const reads = requests.length;
  permissionFailure = () => publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Read failed');
  await act(async () => {
    await queryClient.refetchQueries({ type: 'active' });
  });
  await waitFor(() => expect(requests.length).toBeGreaterThan(reads));
  expect(screen.getByRole('region', { name: 'Comments' })).toBe(panel);
  expect(screen.getByText('Loaded comment')).toBeTruthy();
  expect(screen.getByTestId('panel-scope-project').getAttribute('aria-pressed')).toBe('true');
});

test('a confirmed permission refusal overrides a cached comment allowance', async () => {
  renderTab('editor');
  await screen.findByText(invitation);
  permissionFailure = () => publicApiError(403, 'FORBIDDEN', 'Forbidden');
  await act(async () => {
    await queryClient.refetchQueries({ type: 'active' });
  });
  await screen.findByText(unavailable);
  expect(screen.queryByText(invitation)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

test('a permission read failure preserves the comments client update guidance', async () => {
  permissionFailure = () =>
    publicApiError(409, 'CONFLICT', 'Update required', {
      reason: 'client-outdated',
      minAppVersion: '9.0.0',
      appVersion: '1.0.0',
    });
  fixture.snapshot = {
    status: 'error',
    threads: [],
    refreshing: false,
    failure: { ok: false, reason: 'client-outdated', status: 409, source: 'api' },
  };
  renderTab('editor');

  expect((await screen.findByRole('alert')).textContent).toBe(
    'Reload the page to keep working with this brain.',
  );
  expect(screen.queryByText(invitation)).toBeNull();
});

test('a failed permission read leaves offline comments recovery in the named panel', async () => {
  permissionFailure = async () => {
    throw new TypeError('Failed to fetch');
  };
  fixture.snapshot = {
    status: 'error',
    threads: [],
    refreshing: false,
    failure: { ok: false, reason: 'unreachable', status: null, source: 'transport' },
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  renderTab('editor');
  await vi.waitFor(async () => {
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.getByRole('alert').textContent).toBe(
      'Not available offline. This will load when you reconnect.',
    );
  });
  expect(screen.getByRole('region', { name: 'Comments' })).toBeTruthy();
  expect(screen.queryByText(invitation)).toBeNull();

  fixture.refresh.mockClear();
  act(() => {
    window.dispatchEvent(new Event('online'));
  });

  expect(fixture.refresh).toHaveBeenCalledTimes(1);
});

test('a jump to a commented passage of the open document reports the editor as where it landed', async () => {
  const editor = openEditor({ editable: true });
  fixture.editor = editor;
  onTestFinished(() => {
    fixture.editor = null;
  });
  fixture.snapshot = {
    ...fixture.snapshot,
    threads: [
      threadOn(
        'thread-passage',
        { kind: 'text', quote: 'the current text', prefix: null, suffix: null },
        'Loaded comment',
      ),
    ],
  };
  const onDestinationComplete = vi.fn();
  renderTab('editor', onDestinationComplete);

  await userEvent.click(await screen.findByText('Loaded comment'));

  expect(onDestinationComplete).toHaveBeenCalledExactlyOnceWith(editor.view.dom);
});

const HELD: ReadonlyArray<{ readonly state: BrainOpenState; readonly reason: string }> = [
  {
    state: { phase: 'checking', done: 1, total: 10 },
    reason: 'You can comment in a few seconds.',
  },
  {
    state: {
      phase: 'failed',
      failures: [{ file: 'notes.md', mismatch: 'stored-copy' }],
      failureCount: 1,
    },
    reason: "This brain couldn't finish opening, so commenting is off.",
  },
];

test('while the project finishes opening, and after it failed to, the comments panel keeps its threads, says why writes wait, and shows Re-place held', () => {
  fixture.snapshot = {
    ...fixture.snapshot,
    threads: [
      threadOn('thread-page', { kind: 'document' }, 'Loaded comment'),
      threadOn(
        'thread-lost',
        { kind: 'text', quote: 'a passage since deleted', prefix: null, suffix: null },
        'Lost passage',
      ),
    ],
  };
  renderWithI18n(
    <V1CommentsPanel
      docId="doc_01m7p56r9wf3jtg6dpvx1et023"
      editor={openEditor({ editable: false })}
      principalId="me"
    />,
  );

  for (const { state, reason } of HELD) {
    act(() => setBrainOpenState(state));

    expect(screen.getByText('Loaded comment')).toBeTruthy();
    expect(screen.getByText('Lost passage')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Comments' }).textContent).toContain(reason);
    const replace = within(screen.getByTestId('comment-thread-thread-lost')).getByRole('button', {
      name: 'Re-place on selected text',
    });
    expect(replace.getAttribute('aria-disabled')).toBe('true');
    expect(replace).toHaveAccessibleDescription(reason);
  }
});
