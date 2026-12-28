import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { i18n, type Messages } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { focusManager } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { userEvent as browserUser, cdp, page } from 'vitest/browser';
import * as Y from 'yjs';
import { FileAccessContext } from '@/cloud-web/file-access';
import { ManagePeopleLink } from '@/cloud-web/ManagePeopleLink';
import { installShellClients } from '@/cloud-web/shell-data';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { BaseToaster } from '@/components/ui/base-toast';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { initializeBrainScope } from '@/lib/brain-scope';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import { brainReadKey, pageBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient, refreshChannelReads, refreshReads } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { useShareBrain } from '@/lib/share/share-reads';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { type Notice, type NoticeTone, toast } from '@/lib/toast';
import spanishCatalog from '@/locales/es/messages.json';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { pasteText } from '@/test-utils/chip-fields.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  clickAndFlush,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { clickWithPointer } from '../../../tests/foundation/native-pointer.test-helper';
import { DocumentShare } from './DocumentShare';
import { ManagePeopleLinkContext } from './manage-people-link';
import {
  BRAIN_ID,
  BRAIN_PATH,
  brainAccessBlocked,
  clientOutdated,
  DANA,
  DOCUMENT_ID,
  type FakeShareApi,
  fakeShareApi,
  JAMIE,
  MAYA,
  OTHER_DOCUMENT_ID,
  SARAH,
  sharingConflict,
} from './share-api.test-helper';
import { shareMenu } from './share-menu.test-helper';
import { useShareDocument } from './use-share-document';

const DOC_LINK = 'https://app.openknowledge.com/projects/p#launch-plan';
const published = vi.hoisted(() => vi.fn<(notice: Notice, quiet: boolean) => void>());

function notices(tone: NoticeTone) {
  return published.mock.calls.flatMap(([notice]) =>
    notice.tone === tone
      ? [
          {
            ...notice,
            title: renderedMessageText(notice.title),
            description:
              notice.description === undefined
                ? undefined
                : renderedMessageText(notice.description),
          },
        ]
      : [],
  );
}

function titles(tone: NoticeTone) {
  return notices(tone).map(({ title }) => title);
}
const clipboard = vi.hoisted(() => ({ writes: [] as string[], refuses: false }));
const link = vi.hoisted(() => ({ current: null as string | null }));
const principal = vi.hoisted(() => ({ id: 'usr_sarah' as string | null }));

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    showQuietFailure(notice) {
      published({ ...notice, tone: 'error' }, true);
      return actual.showQuietFailure(notice);
    },
    toast: {
      ...actual.toast,
      show(notice) {
        published(notice, false);
        return actual.toast.show(notice);
      },
    },
  };
});
vi.mock('@/lib/share/clipboard-adapter', () => ({
  scheduleClipboardWrite: async (text: string) => {
    if (clipboard.refuses) throw new DOMException('Write permission denied.', 'NotAllowedError');
    clipboard.writes.push(text);
  },
}));
vi.mock('@/lib/document-link', () => ({
  copyableLinkForHash: () => link.current ?? Promise.reject(new Error('no link')),
  useDocumentLinkAddress: () => null,
  useDocumentLinkAddressPending: () => false,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ principal: principal.id === null ? null : { id: principal.id } }),
}));

let api: FakeShareApi;

function providerFor(documentId: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, documentId);
  return { document } as unknown as HocuspocusProvider;
}

async function renderShare(
  fake: FakeShareApi,
  {
    documentPath = 'launch-plan',
    path = `${BRAIN_PATH}/launch-plan`,
    alongside,
    labelled = true,
    folded = false,
  }: {
    documentPath?: string;
    path?: string;
    labelled?: boolean;
    folded?: boolean;
    alongside?:
      | { readonly kind: 'project-read' }
      | { readonly kind: 'doc'; readonly name: string; readonly documentId?: string };
  } = {},
) {
  api = fake;
  vi.stubGlobal('fetch', vi.fn(fake.fetch));
  window.history.pushState(null, '', path);
  function BrainReadDone() {
    const brain = useShareBrain({ enabled: true });
    return brain.data === undefined ? null : <span data-testid="project-read-done" />;
  }
  render(
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <DocumentShare
          documentPath={documentPath}
          provider={providerFor(DOCUMENT_ID)}
          labelled={labelled}
        >
          {folded ? shareMenu : undefined}
        </DocumentShare>
        {alongside?.kind === 'project-read' ? <BrainReadDone /> : null}
        {alongside?.kind === 'doc' ? (
          <DocumentShare
            documentPath={alongside.name}
            provider={providerFor(alongside.documentId ?? DOCUMENT_ID)}
          />
        ) : null}
      </PublishSiteProvider>
    </I18nProvider>,
  );
}

async function renderShareInShell(fake: Pick<FakeShareApi, 'fetch'>) {
  vi.stubGlobal('fetch', vi.fn(fake.fetch));
  window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
  const root = createRootRoute({ component: () => <Outlet /> });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain/',
        validateSearch: brainSettingsSearch,
        component: () => (
          <ManagePeopleLinkContext value={ManagePeopleLink}>
            <DocumentShare documentPath="launch-plan" provider={providerFor(DOCUMENT_ID)} />
          </ManagePeopleLinkContext>
        ),
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`${BRAIN_PATH}/`] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
  });
  render(
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <RouterProvider router={router} />
      </PublishSiteProvider>
    </I18nProvider>,
  );
  return router;
}

function linkAudience(dialog: HTMLElement): string | null {
  return within(dialog).queryByTestId('share-link-audience')?.textContent ?? null;
}

const ADD_PEOPLE = 'Add people by name or email';
const ACCESS_PATH = `/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access`;
const UNCONFIRMED_CHANGE =
  'Could not confirm the change. Check who has access before trying again.';

function failAccessAfterWrite(fake: FakeShareApi, write: string, failedReads = 2) {
  const statuses: number[] = [];
  const accessReads = Promise.withResolvers<void>();
  const server: FakeShareApi = {
    ...fake,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const pathname = new URL(request.url).pathname;
      const path = pathname.startsWith(`${BRAIN_PATH}/`)
        ? pathname.slice(BRAIN_PATH.length)
        : pathname;
      const response = await fake.fetch(request);
      if (`${request.method} ${path}` === write) {
        const unavailable = publicApiError(503, 'SERVICE_UNAVAILABLE', 'Access is still applying');
        unavailable.headers.set('Retry-After', '0');
        fake.failNextRead('access', unavailable, failedReads);
        statuses.push(response.status);
      } else if (statuses.length > 0 && request.method === 'GET' && path === ACCESS_PATH) {
        statuses.push(response.status);
        if (statuses.length === failedReads + 1) accessReads.resolve();
      }
      return response;
    },
  };
  return { server, statuses, accessReads: accessReads.promise };
}

function holdableReads(fake: FakeShareApi) {
  let held: Promise<void> | null = null;
  const server: FakeShareApi = {
    ...fake,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (
        held !== null &&
        request.method === 'GET' &&
        /\/(access|invitations)(\?|$)/.test(request.url)
      )
        await held;
      return fake.fetch(request);
    },
  };
  return {
    server,
    holdAccessReads: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      const release = () => {
        held = null;
        resolve();
      };
      onTestFinished(release);
      return release;
    },
  };
}

async function waitForShareFeedback() {
  await waitFor(
    () => expect(notices('success').length + notices('error').length).toBeGreaterThan(0),
    { timeout: 10_000 },
  );
}

async function sendFromPageLeft(
  signal: AbortSignal,
  accessRead: 'answers' | 'fails',
  leaving: 'for another page' | 'share mode' = 'for another page',
  moment: 'before acceptance' | 'during the confirming read' = 'before acceptance',
): Promise<number[]> {
  const fake = ownerWithMembers();
  const writeSent = Promise.withResolvers<void>();
  const letWriteFinish = Promise.withResolvers<void>();
  const confirmingRead = Promise.withResolvers<AbortSignal | null>();
  const letConfirmingReadFinish = Promise.withResolvers<void>();
  const releaseAll = () => {
    writeSent.resolve();
    letWriteFinish.resolve();
    confirmingRead.resolve(null);
    letConfirmingReadFinish.resolve();
  };
  signal.addEventListener('abort', releaseAll, { once: true });
  onTestFinished(releaseAll);
  const pageAccessPath = `${BRAIN_PATH}${ACCESS_PATH}`;
  let accepted = false;
  let heldConfirmingRead = false;
  const readsAfterAcceptance: number[] = [];
  const server: FakeShareApi = {
    ...fake,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (request.url.includes(OTHER_DOCUMENT_ID))
        return fake.fetch(
          new Request(request.url.replaceAll(OTHER_DOCUMENT_ID, DOCUMENT_ID), request),
        );
      const pathname = new URL(request.url).pathname;
      if (request.method === 'POST' && pathname === pageAccessPath) {
        writeSent.resolve();
        await letWriteFinish.promise;
        const response = await fake.fetch(request);
        accepted = response.status === 200;
        if (accepted && accessRead === 'fails') {
          const unavailable = publicApiError(
            503,
            'SERVICE_UNAVAILABLE',
            'Access is still applying',
          );
          unavailable.headers.set('Retry-After', '0');
          fake.failNextRead('access', unavailable, 2);
        }
        return response;
      }
      if (
        accepted &&
        moment === 'during the confirming read' &&
        request.method === 'GET' &&
        pathname === pageAccessPath &&
        !heldConfirmingRead
      ) {
        heldConfirmingRead = true;
        confirmingRead.resolve(request.signal);
        await letConfirmingReadFinish.promise;
        request.signal.throwIfAborted();
      }
      const response = await fake.fetch(request);
      if (accepted && request.method === 'GET' && pathname === pageAccessPath)
        readsAfterAcceptance.push(response.status);
      return response;
    },
  };
  api = server;
  vi.stubGlobal('fetch', vi.fn(server.fetch));
  window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
  const launchPlan = providerFor(DOCUMENT_ID);
  const roadmap = providerFor(OTHER_DOCUMENT_ID);
  const onPage = (documentPath: string, provider: HocuspocusProvider) => (
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <DocumentShare documentPath={documentPath} provider={provider} />
      </PublishSiteProvider>
    </I18nProvider>
  );
  const pageAccess = () =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: shownAccessKey() })
      .filter((query) => JSON.stringify(query.queryKey).includes(DOCUMENT_ID));
  const { rerender } = render(onPage('launch-plan', launchPlan));
  const dialog = await openDialog();
  await chooseDana(dialog);
  const leavePage = async () => {
    rerender(
      leaving === 'share mode'
        ? onPage('__skill__/project/demo', launchPlan)
        : onPage('roadmap', roadmap),
    );
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    expect(pageAccess()).toHaveLength(1);
    await waitFor(() => expect(pageAccess()[0]?.isActive()).toBe(false));
  };
  try {
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await writeSent.promise;
    signal.throwIfAborted();
    if (moment === 'before acceptance') {
      await leavePage();
      letWriteFinish.resolve();
    } else {
      letWriteFinish.resolve();
      const readSignal = await confirmingRead.promise;
      signal.throwIfAborted();
      await leavePage();
      expect(readSignal?.aborted).toBe(true);
      letConfirmingReadFinish.resolve();
    }
    await waitForShareFeedback();
    return readsAfterAcceptance;
  } finally {
    releaseAll();
  }
}

function accessWrites(): string[] {
  return api.requests.filter((request) => request === `POST ${ACCESS_PATH}`);
}

async function chooseDana(dialog: HTMLElement) {
  await within(dialog).findByText('Sarah');
  await userEvent.type(within(dialog).getByRole('combobox', { name: ADD_PEOPLE }), 'dana');
  await userEvent.click(await screen.findByRole('option', { name: /Dana Kim/ }));
}

function ownerWithMembers() {
  return fakeShareApi({
    role: 'owner',
    audience: 'restricted',
    workspaceRole: 'admin',
    members: [SARAH, DANA],
    access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
  });
}

async function confirmIn(title: string, action: string) {
  const confirmation = await screen.findByRole('dialog', { name: title });
  await userEvent.click(within(confirmation).getByRole('button', { name: action }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: title })).toBeNull());
}

async function clickOutsideDialog() {
  const backdrop = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]');
  if (backdrop === null) throw new Error('Dialog backdrop is missing');
  await userEvent.click(backdrop);
}

async function openDialog() {
  await userEvent.click(await screen.findByTestId('share-control'));
  return screen.findByTestId('share-dialog');
}

function switchToSpanish() {
  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  onTestFinished(() => act(() => i18n.activate(FALLBACK_LOCALE)));
  act(() => i18n.activate('es'));
}

function shownAccessKey() {
  const scope = pageBrainReadScope();
  return brainReadKey(scope, ['brains', 'documents', 'access', 'list'], {
    brainId: scope.brainId,
  });
}

async function tabTo(target: HTMLElement) {
  for (let step = 0; step < 30 && document.activeElement !== target; step++)
    await browserUser.keyboard('{Tab}');
  expect(document.activeElement).toBe(target);
}

beforeEach(() => {
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  queryClient.clear();
  setBrowserBrainId(BRAIN_ID);
  initializeBrainScope({ brainPath: BRAIN_PATH });
  principal.id = SARAH.userId;
  clipboard.writes.length = 0;
  clipboard.refuses = false;
  link.current = DOC_LINK;
  published.mockClear();
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.pushState(null, '', '/');
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
});

describe('where the Share control appears', () => {
  test('a local brain shows neither Share nor Copy link and reads no sharing data', async () => {
    await renderShare(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }), {
      path: '/',
      alongside: { kind: 'project-read' },
    });
    await screen.findByTestId('project-read-done');
    expect(screen.queryByTestId('share-control')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(api.requests).toContain(`GET /v1/brains/${BRAIN_ID}`);
    expect(
      api.requests.filter((request) => /\/(documents|members|invitations|site)/.test(request)),
    ).toEqual([]);
  });

  test('a managed skill file on Cloud shows neither Share nor Copy link', async () => {
    installShellClients();
    await renderShare(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }), {
      documentPath: '__skill__/project/demo',
      alongside: { kind: 'doc', name: 'launch-plan' },
    });
    await screen.findByTestId('share-control');
    expect(screen.getAllByTestId('share-control')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
  });
});

describe('who gets Share and who gets Copy link', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a brain Viewer gets neither Share nor Copy link', async () => {
    principal.id = 'usr_priya';
    await renderShare(fakeShareApi({ role: 'viewer', audience: 'restricted', access: [] }), {
      alongside: { kind: 'project-read' },
    });
    expect(await screen.findByTestId('project-read-done')).toBeTruthy();
    expect(screen.queryByTestId('share-control')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(api.requests.some((request) => request.includes('/access'))).toBe(false);
  });

  test('a reader of a shared file gets neither Share nor Copy link', async () => {
    principal.id = JAMIE.userId;
    api = fakeShareApi({ role: 'guest', audience: 'restricted', access: [] });
    vi.stubGlobal('fetch', vi.fn(api.fetch));
    window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
    render(
      <I18nProvider i18n={i18n}>
        <FileAccessContext
          value={{
            kind: 'file',
            workspaceId: 'inkeep',
            brainId: BRAIN_ID,
            documentId: DOCUMENT_ID,
            documentPath: 'launch-plan',
            path: storedDocumentPath('launch-plan.md'),
            docExt: '.md',
            principalId: JAMIE.userId,
            capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
              .capabilities,
          }}
        >
          <PublishSiteProvider>
            <DocumentShare documentPath="launch-plan" provider={providerFor(DOCUMENT_ID)} />
            <button type="button">Rendered</button>
          </PublishSiteProvider>
        </FileAccessContext>
      </I18nProvider>,
    );
    expect(screen.getByRole('button', { name: 'Rendered' })).toBeTruthy();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.queryByTestId('share-control')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
  });

  test('a Guest, who cannot read the brain, gets a Copy link button', async () => {
    principal.id = JAMIE.userId;
    await renderShare(fakeShareApi({ role: 'guest', audience: 'restricted', access: [] }));
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.queryByTestId('share-control')).toBeNull();
  });

  test('people with access through the brain show their brain role', async () => {
    principal.id = SARAH.userId;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'brain' },
          { ...DANA, role: 'viewer', accessFrom: 'brain' },
          { ...JAMIE, role: 'viewer', accessFrom: 'document' },
        ],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Dana Kim');
    expect(personRow(dialog, 'Sarah').textContent).toContain('Owner');
    expect(personRow(dialog, 'Maya Chen').textContent).toContain('Editor');
    expect(personRow(dialog, 'Dana Kim').textContent).toContain('Viewer');
    const headings = within(dialog)
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(expect.arrayContaining(['From the brain', 'Shared directly']));
    expect(within(dialog).getByRole('button', { name: 'Jamie: Viewer' })).toBeTruthy();
    expect(dialog.textContent).not.toContain('has no effect right now');
  });

  test('a brain open to everyone keeps its brain people and direct shares in the list, with a mark and the reason', async () => {
    principal.id = SARAH.userId;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'team',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'workspace' },
          { ...DANA, role: 'editor', accessFrom: 'workspace' },
          { ...JAMIE, kind: 'member', role: 'editor', accessFrom: 'workspace', direct: true },
          {
            userId: 'usr_tom',
            name: 'Tom Reyes',
            email: 'tom@example.test',
            kind: 'member',
            role: 'editor',
            accessFrom: 'workspace',
          },
        ],
        brainMembers: [
          { userId: SARAH.userId, name: SARAH.name, email: SARAH.email ?? '', role: 'owner' },
          { userId: MAYA.userId, name: MAYA.name, email: MAYA.email ?? '', role: 'editor' },
          { userId: DANA.userId, name: DANA.name, email: DANA.email ?? '', role: 'viewer' },
        ],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText(DANA.name);
    expect(within(dialog).queryByText('Tom Reyes')).toBeNull();
    expect(personRow(dialog, MAYA.name).textContent).toContain('Editor');
    expect(personRow(dialog, DANA.name).textContent).toContain('Editor');
    expect(personRow(dialog, DANA.name).textContent).not.toContain('Viewer');
    expect(dialog.textContent).toContain(
      'Everyone in Inkeep can edit this brain, so Viewer has no effect right now.',
    );
    const jamie = within(dialog).getByRole('button', {
      name: 'Jamie: Editor. Everyone in Inkeep can edit this brain.',
    });
    await userEvent.click(jamie);
    const menu = await screen.findByRole('menu', { name: 'Jamie' });
    const viewer = within(menu).getByRole('menuitemradio', { name: 'Viewer' });
    expect(viewer.getAttribute('aria-checked')).toBe('true');
    expect(viewer.getAttribute('aria-disabled')).toBe('true');
    expect(within(menu).getByRole('menuitem', { name: 'Remove' })).toBeTruthy();
  });

  const publicBrain = (
    extra: { brainMembers?: Parameters<typeof fakeShareApi>[0]['brainMembers'] } = {},
  ) =>
    fakeShareApi({
      role: 'owner',
      audience: 'team',
      access: [
        { ...SARAH, role: 'owner', accessFrom: 'brain' },
        { ...MAYA, role: 'editor', accessFrom: 'workspace' },
        { ...JAMIE, kind: 'member', role: 'editor', accessFrom: 'workspace', direct: true },
      ],
      brainMembers: [
        { userId: SARAH.userId, name: SARAH.name, email: SARAH.email ?? '', role: 'owner' },
        { userId: MAYA.userId, name: MAYA.name, email: MAYA.email ?? '', role: 'editor' },
      ],
      ...extra,
    });

  test('an unfamiliar workspace shows the reported editor and viewer roles without inferring workspace-wide editing', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    fake.access.push({ ...DANA, role: 'viewer', accessFrom: 'workspace', direct: true });
    fake.failNextRead(
      'workspaces',
      Response.json({
        items: [{ id: 'ws_inkeep', name: 'Inkeep', alias: 'inkeep', kind: 'organization' }],
        nextCursor: null,
      }),
    );
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText(JAMIE.name);
    const jamie = within(dialog).getByRole('button', { name: 'Jamie: Editor' });
    expect(jamie).toHaveTextContent('Editor');
    expect(within(dialog).getByRole('button', { name: 'Dana Kim: Viewer' })).toBeVisible();
    expect(within(dialog).queryByText('Can edit')).toBeNull();
    expect(dialog.textContent).not.toContain('Everyone in Inkeep can edit');
    await userEvent.click(jamie);
    const viewer = await screen.findByRole('menuitemradio', { name: 'Viewer' });
    expect(viewer).toHaveAttribute('aria-disabled', 'true');
  });

  test('a workspace editor with an unfamiliar direct grant gets no Viewer option or explanation', async () => {
    principal.id = SARAH.userId;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'team',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          {
            ...DANA,
            role: 'editor',
            accessFrom: 'workspace',
            direct: true,
            directRole: 'commenter',
          },
        ],
      }),
    );
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Dana Kim: Editor/ }));
    const menu = await screen.findByRole('menu', { name: 'Dana Kim' });
    expect(within(menu).getByRole('menuitem', { name: 'Remove' })).toBeVisible();
    expect(within(menu).queryByRole('menuitemradio')).toBeNull();
    expect(screen.queryByText(/Viewer has no effect/)).toBeNull();
  });

  test('in a public brain the list waits for the brain member list instead of showing it partly', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    const release = fake.holdMembersRead();
    await renderShare(fake);
    const dialog = await openDialog();
    await waitFor(() => expect(within(dialog).getByRole('status', { busy: true })).toBeTruthy());
    expect(within(dialog).queryByText('Shared directly')).toBeNull();
    expect(within(dialog).queryByText('Jamie')).toBeNull();
    release();
    expect(await within(dialog).findByText(MAYA.name)).toBeTruthy();
    expect(personRow(dialog, MAYA.name).textContent).toContain('Editor');
    expect(within(dialog).getByText('Shared directly')).toBeTruthy();
  });

  test('a list a blocked brain access stops says why and offers no retry', async () => {
    const fake = ownerWithMembers();
    fake.failNextRead('access', brainAccessBlocked(null), 3);
    await renderShare(fake);
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText(
        "Access to this page can't change until we fix a problem with its brain.",
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByText('Could not load who has access.')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  test.each([
    { read: 'access', logged: 'document-access' },
    { read: 'invitations', logged: 'document-invitations' },
    { read: 'members', logged: 'brain-members' },
    { read: 'workspaces', logged: 'workspace-access' },
  ] as const)(
    'a failed $read read says that access could not load, and one line names the read, its status and its code',
    async ({ read, logged }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      principal.id = SARAH.userId;
      const fake = publicBrain();
      retryReadsAtOnce();
      fake.failNextRead(
        read,
        publicApiError(503, 'SERVICE_UNAVAILABLE', 'Try again later'),
        Number.POSITIVE_INFINITY,
      );
      await renderShare(fake);
      const dialog = await openDialog();

      await within(dialog).findByText('Could not load who has access.', {}, { timeout: 5000 });

      expect(warn.mock.calls).toEqual([
        [`[${logged}] read failed 503 SERVICE_UNAVAILABLE`, expect.any(Error)],
      ]);
    },
  );

  test('in a public brain a failed brain member list says so, and Try again reads it again', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    retryReadsAtOnce();
    fake.failNextRead('members', new Response(null, { status: 503 }), 2);
    await renderShare(fake);
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText('Could not load who has access.', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(within(dialog).queryByText('Jamie')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByText(MAYA.name)).toBeTruthy();
    expect(within(dialog).getByText('Jamie')).toBeTruthy();
  });

  test('in a public brain a failed workspace list says so instead of showing stored roles as final, and Try again reads it again', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    fake.failNextRead(
      'workspaces',
      new Response(null, { status: 503, headers: { 'Retry-After': '0' } }),
      2,
    );
    await renderShare(fake);
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText('Could not load who has access.', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(within(dialog).queryByText('Jamie')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(
      await within(dialog).findByRole('button', {
        name: 'Jamie: Editor. Everyone in Inkeep can edit this brain.',
      }),
    ).toBeTruthy();
  });

  test('Try again after only the access read failed keeps the people on screen, though the workspace list would fail now', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Jamie');
    fake.failNextRead('access', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await queryClient.refetchQueries({ type: 'active' });
    await within(dialog).findByText('Could not load who has access.');
    fake.failNextRead(
      'workspaces',
      new Response(null, { status: 503, headers: { 'Retry-After': '0' } }),
      2,
    );

    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(within(dialog).queryByText('Could not load who has access.')).toBeNull();
    expect(within(dialog).getByText('Jamie')).toBeTruthy();
  });

  test('a page shared directly stays in the short list when the brain has many members', async () => {
    principal.id = SARAH.userId;
    const many = Array.from({ length: 6 }, (_, index) => ({
      userId: `usr_member_${index}`,
      name: `Member ${index}`,
      email: `member${index}@example.test`,
      kind: 'member' as const,
    }));
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          ...many.map((person) => ({
            ...person,
            role: 'editor' as const,
            accessFrom: 'brain' as const,
          })),
          { ...JAMIE, role: 'viewer', accessFrom: 'document' },
        ],
      }),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByText('Jamie')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /See all/ })).toBeTruthy();
  });
});

function personRow(dialog: HTMLElement, name: string): HTMLElement {
  const row = within(dialog).getByText(name).closest<HTMLElement>('.min-h-12');
  if (row === null) throw new Error(`No row for ${name}`);
  return row;
}

function copiedWordShown(button: HTMLElement): boolean {
  return within(button).getByText('Copied', { exact: true }).checkVisibility({
    visibilityProperty: true,
  });
}

describe('when access changes while Share is open', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a dialog that closed because share access went away stays closed when it comes back', async () => {
    const fake = fakeShareApi({
      role: 'editor',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'editor', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    await openDialog();
    fake.setRole('viewer');
    act(() => refreshChannelReads(['project-authorization']));
    await waitFor(() => expect(screen.queryByTestId('share-control')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    fake.setRole('editor');
    act(() => refreshChannelReads(['project-authorization']));
    await screen.findByTestId('share-control');
    expect(screen.queryByTestId('share-dialog')).toBeNull();
  });

  test('a dialog left open on one page does not open again when you come back to that page', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    api = fake;
    vi.stubGlobal('fetch', vi.fn(fake.fetch));
    window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
    const provider = providerFor(DOCUMENT_ID);
    const onPage = (documentPath: string) => (
      <I18nProvider i18n={i18n}>
        <PublishSiteProvider>
          <DocumentShare documentPath={documentPath} provider={provider} />
        </PublishSiteProvider>
      </I18nProvider>
    );
    const { rerender } = render(onPage('launch-plan'));
    await openDialog();
    rerender(onPage('roadmap'));
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    rerender(onPage('launch-plan'));
    await screen.findByTestId('share-control');
    expect(screen.queryByTestId('share-dialog')).toBeNull();
  });

  test('on the next page Share says nothing of the page before, then who can open this one, and shares this one', async () => {
    const sarah = { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const };
    const open = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      generalAccess: 'workspace',
      workspaceRole: 'admin',
      members: [SARAH, DANA],
      access: [sarah, { ...JAMIE, role: 'viewer', accessFrom: 'document' }],
      invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
    });
    const closed = ownerWithMembers();
    const reads = {
      access: Promise.withResolvers<void>(),
      invitations: Promise.withResolvers<void>(),
    };
    onTestFinished(() => {
      reads.access.resolve();
      reads.invitations.resolve();
    });
    const asked = new Set<string>();
    api = closed;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        if (!request.url.includes(OTHER_DOCUMENT_ID)) return open.fetch(request);
        const read =
          request.method === 'GET' && /(access|invitations)(?:\?|$)/.exec(request.url)?.[1];
        if (read === 'access' || read === 'invitations') {
          asked.add(read);
          await reads[read].promise;
        }
        return closed.fetch(
          new Request(request.url.replaceAll(OTHER_DOCUMENT_ID, DOCUMENT_ID), request),
        );
      }),
    );
    window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
    const launchPlan = providerFor(DOCUMENT_ID);
    const roadmap = providerFor(OTHER_DOCUMENT_ID);
    const onPage = (documentPath: string, provider: HocuspocusProvider) => (
      <I18nProvider i18n={i18n}>
        <PublishSiteProvider>
          <DocumentShare documentPath={documentPath} provider={provider} />
        </PublishSiteProvider>
      </I18nProvider>
    );
    const audience = () => screen.getByTestId('share-control').getAttribute('data-audience');
    const { rerender } = render(onPage('launch-plan', launchPlan));
    await screen.findByTestId('share-control');
    await waitFor(() => expect(audience()).toBe('workspace'));

    rerender(onPage('roadmap', roadmap));
    await waitFor(() => expect(asked.size).toBe(2));
    expect(audience()).toBeNull();
    const dialog = await openDialog();
    const setting = () => within(dialog).queryByTestId('share-general-access-menu')?.textContent;
    expect(setting()).toBeUndefined();
    reads.access.resolve();
    await waitFor(() => expect(setting()).toBe('Only people with access'));
    expect(audience()).toBeNull();
    expect(linkAudience(dialog)).toBeNull();
    reads.invitations.resolve();
    await waitFor(() => expect(linkAudience(dialog)).toBe('Only you can open this link'));
    expect(audience()).toBe('project');
    expect(within(dialog).queryByText('Jamie')).toBeNull();
    expect(within(dialog).queryByText('lee@northwind.com')).toBeNull();
    await chooseDana(dialog);
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(closed.access.map(({ name }) => name)).toEqual(['Sarah', 'Dana Kim']);
    expect(open.access.map(({ name }) => name)).toEqual(['Sarah', 'Jamie']);
  });

  test('closing from See all keeps showing the full list while the dialog fades out', async () => {
    const guests = ['Ana', 'Ben', 'Cy', 'Di', 'Ed'].map((name) => ({
      userId: `usr_${name.toLowerCase()}`,
      name,
      email: `${name.toLowerCase()}@acme.co`,
      kind: 'guest' as const,
      role: 'viewer' as const,
      accessFrom: 'document' as const,
    }));
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }, ...guests],
      }),
    );
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    await waitFor(() => expect(within(dialog).queryByTestId('share-send')).toBeNull());
    const shareTabShown: boolean[] = [];
    const observer = new MutationObserver(() => {
      shareTabShown.push(document.querySelector('[data-testid="share-send"]') !== null);
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    onTestFinished(() => observer.disconnect());
    await clickOutsideDialog();
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    expect(shareTabShown).not.toContain(true);
  });

  test('a brain access change refreshes who has access and the pending invites in an open dialog', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    fake.access.push({ ...MAYA, role: 'viewer', accessFrom: 'document' });
    fake.invitations.push({ invitationId: 'inv_lee', email: 'lee@northwind.com' });
    act(() => refreshChannelReads(['project-authorization']));
    expect(await within(dialog).findByText('Maya Chen')).toBeVisible();
    expect(await within(dialog).findByText('lee@northwind.com')).toBeVisible();
  });

  test('a guest whom somebody else invited is in the list the next time Share opens, or when the person returns to it', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    const systemChannel = bindSystemChannel(() => true);
    onTestFinished(() => systemChannel.release());
    systemChannel.live();
    await renderShare(fake);
    await within(await openDialog()).findByText('Sarah');
    await clickOutsideDialog();
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    fake.invitations.push({ invitationId: 'inv_lee', email: 'lee@northwind.com' });
    const dialog = await openDialog();
    expect(await within(dialog).findByText('lee@northwind.com')).toBeVisible();

    fake.invitations.push({ invitationId: 'inv_kim', email: 'kim@northwind.com' });
    onTestFinished(() => focusManager.setFocused(undefined));
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    expect(await within(dialog).findByText('kim@northwind.com')).toBeVisible();
  });
});

describe('what Share says about who can open the page', () => {
  beforeAll(() => {
    installShellClients();
  });

  const others = {
    'only you': { access: [], invitations: [] },
    'a brain member': {
      access: [{ ...MAYA, role: 'editor' as const, accessFrom: 'brain' as const }],
      invitations: [],
    },
    'someone added': {
      access: [{ ...JAMIE, role: 'viewer' as const, accessFrom: 'document' as const }],
      invitations: [],
    },
    'someone invited': {
      access: [],
      invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
    },
  };
  type Others = keyof typeof others;
  type Said = {
    readonly icon: string;
    readonly tooltip: string;
    readonly footnote: string;
    readonly generalAccess: string | null;
    readonly choosesAccess: boolean;
  };
  const restrictedTeam = (said: Pick<Said, 'icon' | 'footnote'>): Said => ({
    ...said,
    tooltip:
      said.icon === 'people' ? 'Share. Shared with people' : 'Share. Only people with access',
    generalAccess: 'Only people with access',
    choosesAccess: true,
  });
  const everyone = {
    icon: 'workspace',
    tooltip: 'Share. Everyone in Inkeep',
    footnote: 'Everyone in Inkeep can open this link',
  };
  const personal = (icon: string, footnote: string): Said => ({
    icon,
    tooltip: icon === 'people' ? 'Share. Shared with people' : 'Share. Only people with access',
    footnote,
    generalAccess: null,
    choosesAccess: false,
  });
  const cases: readonly {
    readonly workspaceKind: 'team' | 'personal';
    readonly audience: 'team' | 'restricted';
    readonly generalAccess: 'restricted' | 'workspace';
    readonly others: Others;
    readonly said: Said;
  }[] = [
    {
      workspaceKind: 'team',
      audience: 'team',
      generalAccess: 'restricted',
      others: 'someone added',
      said: { ...everyone, generalAccess: 'Everyone in InkeepCan edit', choosesAccess: false },
    },
    {
      workspaceKind: 'team',
      audience: 'restricted',
      generalAccess: 'workspace',
      others: 'someone added',
      said: { ...everyone, generalAccess: 'Everyone in InkeepCan view', choosesAccess: true },
    },
    {
      workspaceKind: 'team',
      audience: 'restricted',
      generalAccess: 'restricted',
      others: 'only you',
      said: restrictedTeam({ icon: 'project', footnote: 'Only you can open this link' }),
    },
    {
      workspaceKind: 'team',
      audience: 'restricted',
      generalAccess: 'restricted',
      others: 'a brain member',
      said: restrictedTeam({
        icon: 'project',
        footnote: 'Only people with access can open this link',
      }),
    },
    ...(['someone added', 'someone invited'] as const).map((who) => ({
      workspaceKind: 'team' as const,
      audience: 'restricted' as const,
      generalAccess: 'restricted' as const,
      others: who,
      said: restrictedTeam({
        icon: 'people',
        footnote: 'Only people with access can open this link',
      }),
    })),
    ...(
      [
        ['only you', personal('project', 'Only you can open this link')],
        ['a brain member', personal('project', 'Only people invited can open this link')],
        ['someone added', personal('people', 'Only people invited can open this link')],
        ['someone invited', personal('people', 'Only people invited can open this link')],
      ] as const
    ).map(([who, said]) => ({
      workspaceKind: 'personal' as const,
      audience: 'team' as const,
      generalAccess: 'workspace' as const,
      others: who,
      said,
    })),
  ];

  test.each(cases)(
    'a $audience brain in a $workspaceKind workspace, file set to $generalAccess, shared with $others',
    async ({ workspaceKind, audience, generalAccess, others: who, said }) => {
      await renderShare(
        fakeShareApi({
          role: 'owner',
          audience,
          generalAccess,
          workspaceKind,
          workspaceRole: workspaceKind === 'personal' ? 'owner' : 'member',
          access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }, ...others[who].access],
          invitations: [...others[who].invitations],
        }),
      );
      const dialog = await openDialog();
      await waitFor(() => {
        const control = screen.getByTestId('share-control');
        expect({
          icon: control.getAttribute('data-audience'),
          tooltip: control.getAttribute('aria-label'),
          footnote: linkAudience(dialog),
          generalAccess: within(dialog).queryByTestId('share-general-access')?.textContent ?? null,
          choosesAccess: within(dialog).queryByTestId('share-general-access-menu') !== null,
        }).toEqual(said);
      });
      expect(within(dialog).queryByRole('region', { name: 'Workspace access' }) !== null).toBe(
        said.generalAccess !== null,
      );
      expect(within(dialog).queryByTestId('share-general-access-note')).toBeNull();
    },
  );
});

describe('copying the document link', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('the Copy link button says "Copied" in place of a toast', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake);
    const button = await screen.findByRole('button', { name: 'Copy link' });
    expect(screen.queryByTestId('share-control')).toBeNull();

    useControlledTime();
    await clickAndFlush(button);

    expect(copiedWordShown(button)).toBe(true);
    expect(clipboard.writes).toEqual([DOC_LINK]);
    expect(screen.getByRole('status')).toHaveTextContent('Copied');
    expect(notices('success')).toEqual([]);
  });

  test('after the brain read fails, Copy link in the page menu writes the ready page address', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    const address = 'https://cloud.example.com/local-org/product-specs/~/planning/Launch%20plan';
    link.current = address;
    await renderShare(fake, {
      documentPath: 'planning/Launch plan',
      labelled: false,
      folded: true,
    });

    await page.getByRole('button', { name: 'More actions' }).click();
    const copy = page.getByRole('menuitem', { name: 'Copy link', exact: true });
    await expect.element(copy).toBeVisible();
    await copy.click();
    await waitFor(() =>
      expect(notices('success').map(({ title }) => title)).toContain('Link copied'),
    );
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    expect(clipboard.writes).toEqual([address]);
  });

  test('a refused copy keeps the icon-only Copy link tooltip open, saying "Couldn\'t copy"', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    clipboard.refuses = true;
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake, { labelled: false });
    const copy = page.getByRole('button', { name: 'Copy link', exact: true });
    await copy.hover();
    await expect.element(page.getByRole('tooltip')).toHaveTextContent('Copy link');

    await copy.click();

    await expect.element(page.getByRole('status')).toHaveTextContent("Couldn't copy");
    await expect.element(page.getByRole('tooltip')).toHaveTextContent("Couldn't copy");
    await expect.element(page.getByRole('tooltip')).not.toHaveTextContent('Copy link');
    expect(clipboard.writes).toEqual([]);
  });

  test('a link that has to be loaded reports its failure in a toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    link.current = null;
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake);

    await userEvent.click(await screen.findByRole('button', { name: 'Copy link' }));

    await waitFor(() =>
      expect(notices('error').map(({ title }) => title)).toEqual(["Couldn't copy the link"]),
    );
    expect(clipboard.writes).toEqual([]);
  });

  test('Copy link in the Share dialog says "Copied" in place of a toast', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    const button = within(dialog).getByRole('button', { name: 'Copy link' });

    useControlledTime();
    await clickAndFlush(button);

    expect(copiedWordShown(button)).toBe(true);
    expect(clipboard.writes).toEqual([DOC_LINK]);
    expect(notices('success')).toEqual([]);
  });

  test('a refused copy in the Share dialog says "Couldn\'t copy" on its button, with no toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    clipboard.refuses = true;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    const button = within(dialog).getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await waitFor(() => expect(button).toHaveTextContent("Couldn't copy"));
    expect(notices('error')).toEqual([]);
  });
});

describe('what the Share button says before and beside other answers', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('an invite to another page in the brain does not change the audience or the list', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitations: [
          { invitationId: 'inv_other', email: 'lee@northwind.com', documentId: OTHER_DOCUMENT_ID },
        ],
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('project'),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    expect(within(dialog).queryByText('lee@northwind.com')).toBeNull();
  });

  test('a Private brain doc claims no audience until who has access is known', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      invitations: [{ invitationId: 'inv_1', email: 'lee@northwind.com' }],
    });
    fake.failNextRead('access', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake);
    const dialog = await openDialog();
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    const control = screen.getByTestId('share-control');
    expect(control.getAttribute('data-audience')).toBeNull();
    expect(control.getAttribute('aria-label')).toBeNull();
    await waitFor(() =>
      expect(within(dialog).queryByRole('region', { name: 'Workspace access' })).toBeNull(),
    );
    await userEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('people'),
    );
    expect((await within(dialog).findByTestId('share-general-access-menu')).textContent).toBe(
      'Only people with access',
    );
  });
});

describe('sharing from the dialog', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('with nothing typed, a click into the field opens no list, so Escape closes Share', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });

    await browserUser.click(field);
    expect(field.getAttribute('aria-expanded')).toBe('false');
    await browserUser.keyboard('{Escape}');

    await waitFor(() => expect(dialog).not.toHaveAttribute('data-open'));
  });

  test('a name confirmed from an input method lists that person, Enter adds them, and cancelling the next word keeps them', async () => {
    const tanaka = { ...DANA, userId: 'user_tanaka', name: '田中', email: 'tanaka@example.test' };
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceRole: 'admin',
        members: [SARAH, tanaka],
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await browserUser.click(within(dialog).getByRole('combobox', { name: ADD_PEOPLE }));

    await cdp().send('Input.imeSetComposition', {
      text: 'たなか',
      selectionStart: 3,
      selectionEnd: 3,
    });
    await cdp().send('Input.insertText', { text: '田中' });
    await screen.findByRole('option', { name: /田中/ });
    await browserUser.keyboard('{Enter}');

    expect(await within(dialog).findByRole('button', { name: 'Remove 田中' })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());

    const cancelKey = {
      type: 'rawKeyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 229,
    } as const;
    const tanakaChip = { name: 'Remove 田中', hidden: true };
    await cdp().send('Input.imeSetComposition', {
      text: 'さ',
      selectionStart: 1,
      selectionEnd: 1,
    });
    await cdp().send('Input.dispatchKeyEvent', cancelKey);
    expect(within(dialog).getByRole('button', tanakaChip)).toBeTruthy();

    await cdp().send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());
    await cdp().send('Input.dispatchKeyEvent', cancelKey);
    expect(within(dialog).getByRole('button', tanakaChip)).toBeTruthy();
  });

  test('Escape closes Share right after a pick, and while searching closes the list first', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceRole: 'admin',
        members: [SARAH, DANA, MAYA],
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    async function openAndPickDana() {
      const dialog = await openDialog();
      await within(dialog).findByText('Sarah');
      const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
      await browserUser.type(field, 'dana');
      await browserUser.click(await screen.findByRole('option', { name: /Dana Kim/ }));
      expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());
      return { dialog, field };
    }

    await openAndPickDana();
    await browserUser.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());

    const { dialog, field } = await openAndPickDana();
    await browserUser.type(field, 'maya');
    await screen.findByRole('option', { name: /Maya Chen/ });
    await browserUser.keyboard('{Escape}');
    await waitFor(() => expect(field.getAttribute('aria-expanded')).toBe('false'));
    await waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());
    expect(field).toHaveValue('maya');
    expect(screen.getByTestId('share-dialog')).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();

    await browserUser.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    expect(accessWrites()).toHaveLength(0);
  });

  test('a plain workspace Member shares with a colleague once, as a Viewer, even when general access changed elsewhere', async () => {
    const fake = fakeShareApi({
      role: 'editor',
      audience: 'restricted',
      workspaceRole: 'member',
      members: [SARAH, DANA],
      access: [{ ...SARAH, role: 'editor', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    expect(within(dialog).getByTestId('share-send')).toHaveProperty('disabled', true);
    await chooseDana(dialog);
    fake.changeGeneralAccessElsewhere();
    const release = fake.holdNextWrite();
    onTestFinished(release);
    await userEvent.click(within(dialog).getByTestId('share-send'));
    expect(within(dialog).getByTestId('share-send')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    release();
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations).toEqual([]);
    expect(await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      ),
    );
  });

  test('the hint under the field promises an email link, never an invite, to people typed by email', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await chooseDana(dialog);
    expect(field).toHaveAccessibleDescription('They’ll be notified and can open it right away.');
    await userEvent.type(field, 'lee@northwind.com{Enter}');
    expect(within(dialog).getByRole('button', { name: 'Remove lee@northwind.com' })).toBeTruthy();
    expect(field).toHaveAccessibleDescription(
      'People in your workspace can open it right away. We’ll email the others a link to this page.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove Dana Kim' }));
    expect(field).toHaveAccessibleDescription('We’ll email them a link to this page.');
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  test('a comma or a pasted list adds each new address once, and what cannot be added stays as text', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole<HTMLInputElement>('combobox', { name: ADD_PEOPLE });
    const chips = (email: string) =>
      within(dialog).getAllByRole('button', { name: `Remove ${email}` });
    const paste = (text: string) => {
      let leftToTheBrowser = false;
      act(() => {
        leftToTheBrowser = pasteText(field, text);
      });
      return leftToTheBrowser;
    };

    await userEvent.type(field, 'zed,');
    expect(field.value).toBe('zed,');
    expect(paste(`${SARAH.email}, yan`)).toBe(true);

    await userEvent.clear(field);
    await userEvent.type(field, 'lee@northwind.com,LEE@northwind.com,');
    expect(chips('lee@northwind.com')).toHaveLength(1);
    expect(field.value).toBe('');

    expect(paste('kai@northwind.com\nmo@northwind.com, KAI@northwind.com; not-an-email')).toBe(
      false,
    );
    expect(chips('kai@northwind.com')).toHaveLength(1);
    expect(chips('mo@northwind.com')).toHaveLength(1);
    expect(field.value).toBe('not-an-email');
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  test('an Enter that confirms an IME composition does not share with the people chosen', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    await chooseDana(dialog);
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });

    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(within(dialog).getByTestId('share-send').getAttribute('aria-disabled')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  test('people just shared with are listed before the lists are read again', async () => {
    const fake = ownerWithMembers();
    const { server, holdAccessReads } = holdableReads(fake);
    await renderShare(server);
    const dialog = await openDialog();
    await chooseDana(dialog);
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@acme.co{Enter}',
    );
    const release = holdAccessReads();
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' });
    await within(dialog).findByRole('button', { name: 'lee@acme.co: Viewer' });
    expect(notices('success')).toEqual([]);
    release();
    await waitForShareFeedback();
    expect(within(dialog).getAllByRole('button', { name: 'Dana Kim: Viewer' })).toHaveLength(1);
    expect(within(dialog).getAllByRole('button', { name: 'lee@acme.co: Viewer' })).toHaveLength(1);
  });

  test('sharing by email sends an invitation, and the invite shows by email', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await waitFor(() => expect(linkAudience(dialog)).toBe('Only you can open this link'));
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Invite sent to lee@northwind.com'));
    const row = await within(dialog).findByText('lee@northwind.com');
    expect(within(row.closest('div') as HTMLElement).getByText('Invited')).toBeTruthy();
    expect(api.invitations.map((invitation) => invitation.email)).toEqual(['lee@northwind.com']);
    expect(linkAudience(dialog)).toBe('Only people with access can open this link');
  });

  test('an unfamiliar invitation result completes the send once', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const response = await fake.fetch(input, init);
        return request.method === 'POST' && new URL(request.url).pathname.endsWith('/invitations')
          ? Response.json(
              { ...(await response.json()), kind: 'group', emailDelivery: 'off' },
              { status: 201 },
            )
          : response;
      },
    });
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(titles('warning')).toContain(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    );
    expect(titles('success')).toEqual([]);
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'Copy link for lee@northwind.com' }),
    );
    expect(clipboard.writes).toEqual(['https://example.com/invite']);
    expect(fake.invitations.map(({ email }) => email)).toEqual(['lee@northwind.com']);
    expect(within(dialog).getByTestId('share-send')).toHaveProperty('disabled', true);
  });

  async function inviteWithoutEmailDelivery() {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitationEmailDelivery: 'failed',
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    return dialog;
  }

  test('an invitation whose email did not send says so in a toast and in its row, and either copies its link', async () => {
    render(
      <I18nProvider i18n={i18n}>
        <BaseToaster />
      </I18nProvider>,
    );
    const dialog = await inviteWithoutEmailDelivery();
    await waitFor(() =>
      expect(notices('warning')).toContainEqual(
        expect.objectContaining({
          title: "Invitation created, but the email didn't send. Copy the link to share it.",
          tone: 'warning',
          description: 'lee@northwind.com',
          actions: { main: expect.objectContaining({ label: 'Copy link' }) },
        }),
      ),
    );
    expect(notices('success')).toEqual([]);
    const row = await within(dialog).findByRole('button', {
      name: 'Copy link for lee@northwind.com',
    });
    await tabTo(row);
    await browserUser.keyboard('{Enter}');
    await waitFor(() => expect(clipboard.writes).toEqual(['https://example.com/invite']));
    expect(
      within(dialog).getByText(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    ).toBeVisible();

    switchToSpanish();

    expect(
      within(dialog).getByText(
        'Invitación creada, pero el correo electrónico no se envió. Copia el enlace para compartirla.',
      ),
    ).toBeVisible();
    act(() => i18n.activate(FALLBACK_LOCALE));
    clipboard.writes.length = 0;
    await page
      .getByRole('region', { name: 'Notifications' })
      .getByRole('button', { name: 'Copy link' })
      .click();
    await waitFor(() => expect(clipboard.writes).toEqual(['https://example.com/invite']));
  });

  test('after a not-emailed invitation is cancelled, a new invitation to the same person whose email went offers no old link', async () => {
    render(
      <I18nProvider i18n={i18n}>
        <BaseToaster />
      </I18nProvider>,
    );
    let sends = 0;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitationEmailDelivery: () => {
          sends += 1;
          return sends > 1 ? 'sent' : 'failed';
        },
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await userEvent.type(field, 'lee@northwind.com{Enter}');
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await within(dialog).findByRole('button', { name: 'Copy link for lee@northwind.com' });
    const copyLink = page
      .getByRole('region', { name: 'Notifications' })
      .getByRole('button', { name: 'Copy link' });
    await expect.element(copyLink).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'lee@northwind.com: Viewer' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    await confirmIn('Cancel the invitation for lee@northwind.com?', 'Cancel invitation');
    await waitFor(() => expect(within(dialog).queryByText('lee@northwind.com')).toBeNull());
    await expect.element(copyLink).not.toBeInTheDocument();
    await userEvent.type(field, 'lee@northwind.com{Enter}');
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Invite sent to lee@northwind.com'));
    await within(dialog).findByRole('button', { name: 'lee@northwind.com: Viewer' });
    expect(
      within(dialog).queryByRole('button', { name: 'Copy link for lee@northwind.com' }),
    ).toBeNull();
    expect(
      within(dialog).queryByText(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    ).toBeNull();
  });

  test('a batch counts only the invitations whose email went, warns once for each that did not, and leaves who was refused in the field', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitationEmailDelivery: (email) => (email === 'lee@northwind.com' ? 'failed' : 'sent'),
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: 'Add people by name or email' });
    for (const name of ['ana', 'lee', 'mo', 'kim'])
      await userEvent.type(field, `${name}@northwind.com{Enter}`);
    api.invitations.push({ invitationId: 'inv_elsewhere', email: 'mo@northwind.com' });
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Invites sent to 2 people'));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Already invited.'),
    );
    expect(
      within(dialog)
        .getAllByRole('button', { name: /^Remove / })
        .map((chip) => chip.getAttribute('aria-label')),
    ).toEqual(['Remove mo@northwind.com']);
    expect(notices('success')).toHaveLength(1);
    expect(notices('warning').map(({ description }) => description)).toEqual(['lee@northwind.com']);
    expect(api.invitations.map((invitation) => invitation.email).sort()).toEqual([
      'ana@northwind.com',
      'kim@northwind.com',
      'lee@northwind.com',
      'mo@northwind.com',
    ]);
  });

  test('a workspace member typed by email before the member list loads is shared with directly, with no invitation', async () => {
    const fake = ownerWithMembers();
    fake.failNextRead('directory', publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'Dana@Example.test{Enter}',
    );
    expect(within(dialog).getByRole('button', { name: 'Remove dana@example.test' })).toBeTruthy();
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitForShareFeedback();
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(accessWrites()).toHaveLength(1);
    expect(api.requests).not.toContain(`POST /v1/workspaces/ws_inkeep/invitations`);
    expect(api.invitations).toEqual([]);
    expect(await within(dialog).findByText('Dana Kim')).toBeTruthy();
  });

  test('an email invite refused because the person is a member shares with them directly once a fresh member list finds them', async () => {
    const members = [SARAH];
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      workspaceRole: 'admin',
      members,
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await userEvent.type(field, 'dana@example.test');
    const suggested = await screen.findByRole('option', { name: /dana@example\.test.*Guest/ });
    for (const shown of [field, suggested])
      expect(
        shown.closest('[data-bug-report-draft]'),
        'a report’s screenshot leaves out the address and the list that repeats it',
      ).not.toBeNull();
    members.push(DANA);
    fake.refuseNextWrite(publicApiError(409, 'RECIPIENT_IS_MEMBER', 'Member'));
    await userEvent.type(field, '{Enter}');
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitForShareFeedback();
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations).toEqual([]);
    expect(within(dialog).queryByRole('alert')?.textContent ?? '').toBe('');
    expect(await within(dialog).findByText('Dana Kim')).toBeTruthy();
  });

  test('an email invite refused because the person is already a guest of the workspace shares with them directly', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    fake.refuseNextWrite(
      publicApiError(409, 'RECIPIENT_IS_GUEST', 'Guest', {
        userId: MAYA.userId,
      }),
    );
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'maya@example.test{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitForShareFeedback();
    expect(titles('success')).toEqual(['Shared with maya@example.test']);
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations).toEqual([]);
    expect(within(dialog).queryByRole('alert')?.textContent ?? '').toBe('');
    expect(await within(dialog).findByText('Maya Chen')).toBeTruthy();
  });

  test('an address typed but not entered is invited with the person chosen, and the notice says who got what', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    await chooseDana(dialog);
    await browserUser.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com',
    );
    await browserUser.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(titles('success')).toContain('Shared with 1 person and invited 1 other'),
    );
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations.map((invitation) => invitation.email)).toEqual(['lee@northwind.com']);
  });

  test('text that invites nobody stays in the field with its matches, what is missing or who has access, and never hides a failure', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      workspaceRole: 'admin',
      members: [SARAH, DANA, MAYA],
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    const field = page.getByRole('combobox', { name: ADD_PEOPLE });
    const invite = page.getByTestId('share-send');
    await browserUser.type(field, 'maya');
    fake.refuseNextWrite(publicApiError(400, 'BAD_REQUEST', 'Share refused'));
    await browserUser.click(invite);
    await expect
      .element(page.getByTestId('share-dialog').getByRole('alert'))
      .toHaveTextContent("Couldn't share this page. Try again.");
    await expect.element(field).toHaveFocus();
    await expect.element(field).toHaveAttribute('aria-expanded', 'false');
    await browserUser.click(invite);

    await waitFor(() => expect(titles('success')).toEqual(['Shared with Dana Kim']));
    await expect.element(field).toHaveFocus();
    await expect.element(field).toHaveValue('maya');
    await expect.element(field).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByRole('option', { name: /Maya Chen/ })).toBeVisible();

    await browserUser.fill(field, DANA.email);
    await browserUser.click(invite);
    await expect.element(page.getByRole('option', { name: /Dana Kim.*Has access/ })).toBeVisible();
    await expect.element(field).toHaveValue(DANA.email);

    await browserUser.fill(field, 'lee@northwind');
    await browserUser.keyboard('{Enter}');
    await expect.element(field).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByText('Keep typing an email')).toBeVisible();
    await browserUser.tab();
    await expect.element(field).not.toHaveFocus();
    await expect.element(field).toHaveValue('lee@northwind');
    await browserUser.click(invite);
    await expect.element(field).toHaveFocus();
    await expect.element(field).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByText('Keep typing an email')).toBeVisible();
    await browserUser.keyboard('.com');
    await browserUser.click(page.getByTestId('share-tab-publish'));
    await browserUser.click(page.getByTestId('share-tab-share'));
    await browserUser.click(field);
    await browserUser.keyboard('{Enter}');

    const removeLee = page.getByRole('button', { name: 'Remove lee@northwind.com' });
    await expect.element(removeLee).toBeInTheDocument();
    await browserUser.type(field, 'maya');
    await browserUser.click(
      within(dialog).getByRole('button', { name: /^Remove lee/, hidden: true }),
    );
    await expect.element(removeLee).not.toBeInTheDocument();
    await expect.element(field).toHaveValue('maya');
    await browserUser.click(page.getByRole('option', { name: /Maya Chen/ }));
    await expect.element(page.getByRole('button', { name: 'Remove Maya Chen' })).toBeVisible();
    await browserUser.click(field);
    await browserUser.keyboard('{Enter}');
    await waitFor(() => expect(titles('success')).toContain('Shared with Maya Chen'));
    expect(accessWrites()).toHaveLength(3);
    expect(api.invitations).toEqual([]);
  });

  test('a guest typed by email is still invited when the member list cannot be read at send time', async () => {
    const fake = ownerWithMembers();
    fake.failNextRead('directory', publicApiError(403, 'FORBIDDEN', 'Forbidden'), 10);
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitForShareFeedback();
    expect(titles('success')).toEqual(['Invite sent to lee@northwind.com']);
    expect(api.invitations.map((invitation) => invitation.email)).toEqual(['lee@northwind.com']);
    expect(accessWrites()).toEqual([]);
  });

  test('a share sent from an expired access list goes through, and a failed confirming read leaves it unconfirmed', async () => {
    const fake = ownerWithMembers();
    const { server, statuses } = failAccessAfterWrite(fake, `POST ${ACCESS_PATH}`);
    await renderShare(server);
    const dialog = await openDialog();
    await chooseDana(dialog);
    const later = Date.now() + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    fake.failNextRead('access', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'), 2);
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitForShareFeedback();
    expect(statuses).toEqual([200, 503, 503]);
    expect(fake.access.some((entry) => entry.userId === DANA.userId)).toBe(true);
    expect(notices('success')).toEqual([]);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(UNCONFIRMED_CHANGE);
  });

  const REMOVED = 'You can no longer share this page.';
  const NOT_POSSIBLE = 'Could not make this change.';
  const BLOCKED = "Access to this page can't change until we fix a problem with its brain.";

  test('each refusal of a share says why, sends the share once and keeps the person chosen', async () => {
    const role = (reasons: readonly string[]) =>
      publicApiError(403, 'INSUFFICIENT_ROLE', 'Refused', { reasons });
    const refusals = [
      { when: 'a sharing rule', refusal: sharingConflict(), says: NOT_POSSIBLE },
      { when: 'no right', refusal: publicApiError(403, 'FORBIDDEN', 'Refused'), says: REMOVED },
      {
        when: 'the member limit',
        refusal: publicApiError(409, 'MEMBER_LIMIT', 'Refused'),
        says: NOT_POSSIBLE,
      },
      {
        when: 'blocked access that names the brain',
        refusal: brainAccessBlocked({ brainId: crypto.randomUUID() }),
        says: BLOCKED,
      },
      {
        when: 'the guest limit',
        refusal: publicApiError(409, 'GUEST_WORKSPACE_LIMIT', 'Refused'),
        says: NOT_POSSIBLE,
      },
      {
        when: 'blocked access that names nothing',
        refusal: brainAccessBlocked(null),
        says: BLOCKED,
      },
      { when: 'the role', refusal: role(['insufficient_role']), says: REMOVED },
      {
        when: 'the read-only workspace',
        refusal: publicApiError(409, 'WORKSPACE_READ_ONLY', 'Refused', {
          reasons: ['workspace_read_only'],
        }),
        says: 'This workspace is read-only until a workspace owner subscribes.',
      },
      {
        when: 'the role before the read-only workspace',
        refusal: role(['insufficient_role', 'workspace_read_only']),
        says: REMOVED,
      },
      {
        when: 'a bad request',
        refusal: publicApiError(400, 'BAD_REQUEST', 'Refused'),
        says: "Couldn't share this page. Try again.",
      },
      {
        when: 'an outdated app',
        refusal: clientOutdated(),
        says: 'Reload the page to keep working with this brain.',
      },
    ];
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    for (const [index, { when, refusal, says }] of refusals.entries()) {
      fake.refuseNextWrite(refusal);
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await waitFor(() =>
        expect({
          when,
          sent: accessWrites().length,
          says: within(dialog).getByRole('alert').textContent,
        }).toEqual({ when, sent: index + 1, says }),
      );
    }
    expect(notices('success')).toEqual([]);
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();
  });

  test('each refusal of an invitation says why, keeps the address typed and offers no link', async () => {
    const limitReached = (limit: string, maximum: number) => ({
      when: `the ${limit} limit`,
      refusal: publicApiError(409, 'INVITATION_LIMIT', 'Limit', {
        limit,
        maximum,
        retryAt: LIMIT_RETRY_AT,
      }),
      says: `Not shared: you reached a sharing limit. Try again after ${limitRetryTime()}.`,
    });
    const refusals = [
      {
        when: 'someone else invited them',
        refusal: publicApiError(409, 'ALREADY_INVITED', 'Already invited'),
        says: 'Already invited.',
      },
      limitReached('inviter', 50),
      {
        when: 'a member whom no member list finds',
        refusal: publicApiError(409, 'RECIPIENT_IS_MEMBER', 'Member'),
        says: "This person is already a member of this workspace and can't be invited by email. Try again once the member list loads.",
      },
      limitReached('guest_lookups', 100),
      {
        when: 'an answer about the workspace, not the page',
        refusal: Response.json({ kind: 'workspace' }, { status: 201 }),
        says: UNCONFIRMED_CHANGE,
      },
    ];
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com',
    );
    for (const [index, { when, refusal, says }] of refusals.entries()) {
      fake.refuseNextWrite(refusal);
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await expect
        .element(page.elementLocator(dialog).getByRole('alert'), { message: when })
        .toHaveTextContent(says);
      expect({
        when,
        sent: api.requests.filter(
          (request) => request === 'POST /v1/workspaces/ws_inkeep/invitations',
        ).length,
        says: within(dialog).getByRole('alert').textContent,
      }).toEqual({ when, sent: index + 1, says });
    }
    expect(within(dialog).getByRole('button', { name: 'Remove lee@northwind.com' })).toBeTruthy();
    expect(accessWrites()).toEqual([]);
    expect(notices('success')).toEqual([]);
    expect(
      within(dialog).queryByRole('button', { name: 'Copy link for lee@northwind.com' }),
    ).toBeNull();
  });

  test('a pending invitee typed in the field shows as invited and cannot be picked', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com',
    );
    const option = await screen.findByRole('option', { name: /lee@northwind\.com/ });
    expect(within(option).getByText('Invited')).toBeTruthy();
    expect(within(option).queryByText('Has access')).toBeNull();
    expect(option.getAttribute('aria-disabled')).toBe('true');

    await browserUser.click(within(dialog).getByTestId('share-send'));
    await expect
      .element(page.getByRole('combobox', { name: ADD_PEOPLE }))
      .toHaveAttribute('aria-expanded', 'true');
    await expect
      .element(page.getByRole('option', { name: /lee@northwind\.com.*Invited/ }))
      .toBeVisible();
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  const LIMIT_RETRY_AT = '2026-10-31T09:00:00.000Z';
  const limitRetryTime = () =>
    new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
      new Date(LIMIT_RETRY_AT),
    );

  test('Add people waits for the last of successive replacement access reads', async ({
    signal,
  }) => {
    const replacements = 2;
    const fake = ownerWithMembers();
    const reads = Array.from({ length: replacements + 1 }, () =>
      Promise.withResolvers<AbortSignal | null>(),
    );
    const releaseRead = Promise.withResolvers<void>();
    const releaseAll = () => {
      releaseRead.resolve();
      for (const read of reads) read.resolve(null);
    };
    signal.addEventListener('abort', releaseAll, { once: true });
    onTestFinished(releaseAll);
    let accepted = false;
    let readsAfterWrite = 0;
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const pathname = new URL(request.url).pathname;
        if (accepted && request.method === 'GET' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`) {
          reads[readsAfterWrite]?.resolve(request.signal);
          readsAfterWrite += 1;
          await releaseRead.promise;
        }
        const response = await fake.fetch(request);
        if (request.method === 'POST' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`)
          accepted = response.status === 200;
        return response;
      },
    });
    const dialog = await openDialog();
    await chooseDana(dialog);
    try {
      await userEvent.click(within(dialog).getByTestId('share-send'));
      for (let replaced = 0; replaced < replacements; replaced += 1) {
        const cancelled = await reads[replaced].promise;
        signal.throwIfAborted();
        await act(async () => {
          refreshReads(queryClient, [shownAccessKey()]);
          await reads[replaced + 1].promise;
        });
        expect(cancelled?.aborted).toBe(true);
        expect(notices('success')).toEqual([]);
        expect(notices('error')).toEqual([]);
      }
    } finally {
      releaseAll();
    }
    await waitForShareFeedback();
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
    expect(await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' })).toBeTruthy();
  });

  test('Add people confirms while another page access read is pending', async ({ signal }) => {
    const fake = ownerWithMembers();
    const originalRead = Promise.withResolvers<AbortSignal | null>();
    const otherPageLoaded = Promise.withResolvers<void>();
    const otherPageRefreshing = Promise.withResolvers<void>();
    const letReadFinish = Promise.withResolvers<void>();
    const letOtherPageFinish = Promise.withResolvers<void>();
    const releaseAll = () => {
      originalRead.resolve(null);
      otherPageLoaded.resolve();
      otherPageRefreshing.resolve();
      letReadFinish.resolve();
      letOtherPageFinish.resolve();
    };
    signal.addEventListener('abort', releaseAll, { once: true });
    onTestFinished(releaseAll);
    let accepted = false;
    let inRefresh = false;
    let readsAfterWrite = 0;
    await renderShare(
      {
        ...fake,
        fetch: async (input, init) => {
          const request = input instanceof Request ? input : new Request(String(input), init);
          const pathname = new URL(request.url).pathname;
          const otherPagePath = `${BRAIN_PATH}${ACCESS_PATH.replace(DOCUMENT_ID, OTHER_DOCUMENT_ID)}`;
          if (request.method === 'GET' && pathname === otherPagePath) {
            if (inRefresh) {
              otherPageRefreshing.resolve();
              await letOtherPageFinish.promise;
            }
            const response = await fake.fetch(
              new Request(request.url.replace(OTHER_DOCUMENT_ID, DOCUMENT_ID), request),
            );
            otherPageLoaded.resolve();
            return response;
          }
          if (accepted && request.method === 'GET' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`) {
            readsAfterWrite += 1;
            if (readsAfterWrite === 1) originalRead.resolve(request.signal);
            await letReadFinish.promise;
          }
          const response = await fake.fetch(request);
          if (request.method === 'POST' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`)
            accepted = response.status === 200;
          return response;
        },
      },
      { alongside: { kind: 'doc', name: 'another-page', documentId: OTHER_DOCUMENT_ID } },
    );
    await otherPageLoaded.promise;
    signal.throwIfAborted();
    await waitFor(() => expect(screen.getAllByTestId('share-control')).toHaveLength(2));
    await userEvent.click(screen.getAllByTestId('share-control')[0]);
    const dialog = await screen.findByTestId('share-dialog');
    await chooseDana(dialog);
    try {
      await userEvent.click(within(dialog).getByTestId('share-send'));
      const cancelled = await originalRead.promise;
      signal.throwIfAborted();
      inRefresh = true;
      await act(async () => {
        refreshReads(queryClient, [shownAccessKey()]);
        await otherPageRefreshing.promise;
      });
      expect(cancelled?.aborted).toBe(true);
      letReadFinish.resolve();
      expect(await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' })).toBeTruthy();
      await waitForShareFeedback();
      expect(titles('success')).toEqual(['Shared with Dana Kim']);
      expect(notices('error')).toEqual([]);
    } finally {
      releaseAll();
    }
  });

  test('Add people confirms a share sent from a page left before it was accepted', async ({
    signal,
  }) => {
    expect(await sendFromPageLeft(signal, 'answers')).toEqual([200]);
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
  });

  test('Add people confirms a share sent from a page that left share mode before it was accepted', async ({
    signal,
  }) => {
    expect(await sendFromPageLeft(signal, 'answers', 'share mode')).toEqual([200]);
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
  });

  test('Add people confirms a share whose confirming read stopped when the page was left', async ({
    signal,
  }) => {
    expect(
      await sendFromPageLeft(signal, 'answers', 'for another page', 'during the confirming read'),
    ).toEqual([200]);
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
  });

  test('Add people reports an unconfirmed change, and names its page, when a page left before acceptance cannot be read', async ({
    signal,
  }) => {
    expect(await sendFromPageLeft(signal, 'fails')).toEqual([503, 503]);
    expect(notices('success')).toEqual([]);
    expect(notices('error')).toMatchObject([
      { title: UNCONFIRMED_CHANGE, description: 'launch-plan' },
    ]);
    expect(published.mock.calls[0]?.[1]).toBe(false);
  });

  test('Add people keeps an invitation refusal alongside an unconfirmed direct change', async () => {
    const fault = failAccessAfterWrite(ownerWithMembers(), `POST ${ACCESS_PATH}`, 4);
    const invitation = Promise.withResolvers<void>();
    const invitationStatuses: number[] = [];
    await renderShare({
      ...fault.server,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        if (
          request.method !== 'POST' ||
          new URL(request.url).pathname !== '/v1/workspaces/ws_inkeep/invitations'
        )
          return fault.server.fetch(request);
        await invitation.promise;
        const response = publicApiError(409, 'INVITATION_LIMIT', 'Limit', {
          limit: 'inviter',
          maximum: 50,
          retryAt: LIMIT_RETRY_AT,
        });
        invitationStatuses.push(response.status);
        return response;
      },
    });
    const dialog = await openDialog();
    await chooseDana(dialog);
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    try {
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await within(dialog).findByText('Could not load who has access.', {}, { timeout: 10_000 });
      expect(fault.statuses).toEqual([200, 503, 503]);
    } finally {
      invitation.resolve();
    }
    await waitForShareFeedback();
    expect(invitationStatuses).toEqual([409]);
    expect(fault.statuses).toEqual([200, 503, 503, 503, 503]);
    const message = `Not shared: you reached a sharing limit. Try again after ${limitRetryTime()}. ${UNCONFIRMED_CHANGE}`;
    expect(within(dialog).getByRole('alert').textContent).toBe(message);
    expect(notices('success')).toEqual([]);
    expect(notices('error')).toHaveLength(1);
    expect(titles('error')).toEqual([message]);
    expect(published.mock.calls[0]?.[1]).toBe(true);
  });

  test('an invitation whose email is unconfirmed is still kept, with its link, when the access read fails', async () => {
    const fault = failAccessAfterWrite(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitationEmailDelivery: 'queued',
      }),
      'POST /v1/workspaces/ws_inkeep/invitations',
    );
    await renderShare(fault.server);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await fault.accessReads;
    await waitFor(() =>
      expect(notices('warning')).toContainEqual(
        expect.objectContaining({
          title:
            "Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.",
          description: 'lee@northwind.com',
          actions: { main: expect.objectContaining({ label: 'Copy link' }) },
        }),
      ),
    );
    expect(
      within(dialog).getByRole('button', { name: 'Copy link for lee@northwind.com' }),
    ).toBeTruthy();
    expect(fault.statuses).toEqual([201, 503, 503]);
    expect(notices('success')).toEqual([]);
    expect(notices('error')).toEqual([]);
  });

  test('canceling an invitation asks first, then revokes it once, says so and lists it no more, even when the reads after it fail', async () => {
    const fault = failAccessAfterWrite(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
      }),
      'DELETE /v1/workspaces/ws_inkeep/invitations/inv_lee',
    );
    await renderShare(fault.server);
    const dialog = await openDialog();
    await userEvent.click(
      await within(dialog).findByRole('button', {
        name: 'lee@northwind.com: Viewer',
      }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    const confirmation = await screen.findByRole('dialog', {
      name: 'Cancel the invitation for lee@northwind.com?',
    });
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
    const unavailable = publicApiError(503, 'SERVICE_UNAVAILABLE', 'Invitations are unavailable');
    unavailable.headers.set('Retry-After', '0');
    fault.server.failNextRead('invitations', unavailable, 2);
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel invitation' }));
    await fault.accessReads;
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Cancel the invitation for lee@northwind.com?' }),
      ).toBeNull(),
    );
    expect(fault.statuses).toEqual([200, 503, 503]);
    expect(titles('success')).toEqual(['Invitation for lee@northwind.com canceled']);
    expect(notices('error')).toEqual([]);
    expect(within(dialog).queryByRole('button', { name: 'lee@northwind.com: Viewer' })).toBeNull();
    expect(api.invitations).toEqual([]);
    expect(api.requests.filter((request) => request.startsWith('DELETE'))).toHaveLength(1);
  });
});

describe('a long list of people with access', () => {
  beforeAll(() => {
    installShellClients();
  });

  const owner = { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const };
  const guests = ['Ana', 'Ben', 'Cy', 'Di', 'Ed'].map((name) => ({
    userId: `usr_${name.toLowerCase()}`,
    name,
    email: `${name.toLowerCase()}@acme.co`,
    kind: 'guest' as const,
    role: 'viewer' as const,
    accessFrom: 'document' as const,
  }));

  test('a list that changes while its pages are read is read again from the start', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...guests],
      accessPageSize: 2,
    });
    fake.staleNextAccessCursor();
    await renderShare(fake);
    const dialog = await openDialog();
    await expect
      .element(page.elementLocator(dialog).getByRole('button', { name: /See all 6/ }))
      .toBeVisible();
    expect(within(dialog).queryByText('Could not load who has access.')).toBeNull();
  });

  test('a refusal during See all is announced in the tray and stays with the recipient on Back', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...guests],
    });
    render(
      <I18nProvider i18n={i18n}>
        <BaseToaster />
      </I18nProvider>,
    );
    await renderShare(fake);
    const dialog = await openDialog();
    const seeAll = await within(dialog).findByRole('button', { name: /See all 6/ });
    const address = 'lee@northwind.com';
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      `${address}{Enter}`,
    );
    const release = fake.holdNextWrite();
    onTestFinished(release);
    fake.refuseNextWrite(
      publicApiError(409, 'INVITATION_LIMIT', 'Limit', {
        limit: 'inviter',
        maximum: 50,
        retryAt: '2026-10-31T09:00:00.000Z',
      }),
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await userEvent.click(seeAll);
    const back = await within(dialog).findByRole('button', { name: 'Back' });
    expect(within(dialog).queryByRole('combobox', { name: ADD_PEOPLE })).toBeNull();
    release();
    const notice = page
      .getByRole('region', { name: 'Notifications' })
      .getByRole('dialog', { name: /Not shared: you reached a sharing limit/ });
    await expect.element(notice).toBeInTheDocument();
    const refusal = notice.getByRole('heading').element().textContent;
    expect(refusal).toContain('Try again after');
    await userEvent.click(back);
    const field = await within(dialog).findByRole('combobox', { name: ADD_PEOPLE });
    expect(within(dialog).getByText(address)).toBeTruthy();
    expect(field).toHaveAccessibleDescription(refusal);
    expect(within(dialog).queryByRole('alert')?.textContent).not.toBe(refusal);
  });

  test('a not-emailed invitation that only See all lists offers its link to copy there', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [owner, ...guests],
        invitationEmailDelivery: 'failed',
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Ana');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    const seeAll = await within(dialog).findByRole('button', { name: /See all 7/ });
    expect(
      within(dialog).queryByRole('button', { name: 'Copy link for lee@northwind.com' }),
    ).toBeNull();
    await userEvent.click(seeAll);
    const copy = await within(dialog).findByRole('button', {
      name: 'Copy link for lee@northwind.com',
    });
    await tabTo(copy);
    await browserUser.keyboard('{Enter}');
    await waitFor(() => expect(clipboard.writes).toEqual(['https://example.com/invite']));
  });

  test('See all keeps the rows and offers a retry when a refresh fails', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...guests],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    fake.failNextRead('access', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await queryClient.refetchQueries({ type: 'active' });
    expect(await within(dialog).findByText('Could not load who has access.')).toBeTruthy();
    expect(within(dialog).getByText('Ana')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  test('after Back to a short list, a later See all does not take focus from the field', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      workspaceRole: 'admin',
      members: [SARAH, DANA],
      access: [owner, ...guests],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Ana: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    await confirmIn("Remove Ana's access to this page?", 'Remove access');
    await waitFor(() => expect(within(dialog).queryByText('Ana')).toBeNull());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    const field = await within(dialog).findByRole('combobox', { name: ADD_PEOPLE });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await userEvent.type(field, 'dana');
    await userEvent.click(await screen.findByRole('option', { name: /Dana Kim/ }));
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await within(dialog).findByRole('button', { name: /See all 6/ });
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(document.activeElement).toBe(field);
  });
});

describe('managing people who were added', () => {
  beforeAll(() => {
    installShellClients();
  });

  const owner = { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const };
  const guest = { ...JAMIE, role: 'viewer' as const, accessFrom: 'document' as const };

  function withSixPeople() {
    const added = [MAYA, DANA, JAMIE].map((person) => ({
      ...person,
      role: 'viewer' as const,
      accessFrom: 'document' as const,
    }));
    return fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...added],
      invitations: [
        { invitationId: 'inv_a', email: 'a@northwind.com' },
        { invitationId: 'inv_b', email: 'b@northwind.com' },
      ],
    });
  }

  async function withUnfamiliarGrant(fake: ReturnType<typeof fakeShareApi>) {
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const response = await fake.fetch(input, init);
        if (!new URL(new Request(input, init).url).pathname.endsWith('/access')) return response;
        const page = await response.json();
        return Response.json({
          ...page,
          items: [...page.items, { kind: 'group', user: { name: 'Design team' } }],
        });
      },
    });
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText('Reload the page to see all sharing details.'),
    ).toBeVisible();
    return dialog;
  }

  test('an unfamiliar grant claims no audience for the link, gets no menu, and might still give a guest access after removing a direct share', async () => {
    const dialog = await withUnfamiliarGrant(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] }),
    );
    expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBeNull();
    expect(linkAudience(dialog)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Design team/ })).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Jamie's access to this page?",
    });
    expect(confirmation).toHaveAccessibleDescription(
      "Jamie may still be able to open this page through access this version of OpenKnowledge doesn't recognize.",
    );
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove access' }));
    await waitFor(() =>
      expect(titles('success')).toContain(
        "Removed Jamie's direct access. They may still be able to open this page.",
      ),
    );
  });

  test('an unfamiliar grant stays visible in See all', async () => {
    const dialog = await withUnfamiliarGrant(withSixPeople());
    await userEvent.click(within(dialog).getByRole('button', { name: /See all/ }));
    expect(
      await within(dialog).findByRole('textbox', { name: 'Search people' }),
      'a report’s screenshot leaves these words out',
    ).toHaveAttribute('data-bug-report-draft');
    expect(within(dialog).getByText('Reload the page to see all sharing details.')).toBeVisible();
  });

  test('a person and an invitation whose role this version does not know each get a named menu that offers only removal', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [owner, { ...guest, directRole: 'commenter' }],
        invitations: [{ invitationId: 'inv_a', email: 'a@northwind.com', role: 'commenter' }],
      }),
    );
    const dialog = await openDialog();
    async function menuOf(trigger: string, menuName: string) {
      await userEvent.click(await within(dialog).findByRole('button', { name: trigger }));
      const menu = await screen.findByRole('menu', { name: menuName });
      const items = [...menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].map(
        (item) => [item.getAttribute('role'), item.textContent],
      );
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('menu', { name: menuName })).toBeNull());
      return items;
    }

    expect({
      person: await menuOf('Actions for Jamie', 'Jamie'),
      invitation: await menuOf('Actions for a@northwind.com', 'a@northwind.com'),
    }).toEqual({
      person: [['menuitem', 'Remove']],
      invitation: [['menuitem', 'Cancel invitation']],
    });
  });

  test('removing a direct share from a person whose other access this version does not recognize says they may keep access', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [
          owner,
          { ...DANA, role: 'editor', accessFrom: 'service', direct: true },
          { ...JAMIE, role: 'viewer', accessFrom: 'service', direct: true },
        ],
      }),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' })).toBeTruthy();
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'Actions for Dana Kim' }),
    );
    await userEvent.click(
      await within(await screen.findByRole('menu', { name: 'Dana Kim' })).findByRole('menuitem', {
        name: 'Remove',
      }),
    );
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Dana Kim's access to this page?",
    });
    expect(
      document.getElementById(confirmation.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toBe(
      "Dana Kim may still be able to open this page through access this version of OpenKnowledge doesn't recognize.",
    );
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove access' }));
    await waitFor(() =>
      expect(titles('success')).toEqual([
        "Removed Dana Kim's direct access. They may still be able to open this page.",
      ]),
    );
  });

  test('on a page the workspace can open, a member is said to keep access, and removing a Guest asks first, then takes it away', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess: 'workspace',
        access: [owner, guest, { ...DANA, role: 'viewer', accessFrom: 'document' }],
      }),
    );
    const dialog = await openDialog();
    async function requestRemoval(name = 'Jamie') {
      await userEvent.click(await within(dialog).findByRole('button', { name: `${name}: Viewer` }));
      const remove = await waitFor(() => {
        const menu = screen.getByRole('menu', { name });
        const item = within(menu).getByRole('menuitem', { name: 'Remove' });
        expect(getComputedStyle(item).pointerEvents).not.toBe('none');
        return item;
      });
      await userEvent.click(remove);
    }
    expect(await within(dialog).findByText('Guest')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Viewer' }));
    await waitFor(() => expect(screen.queryByRole('menu', { name: 'Jamie' })).toBeNull());
    await requestRemoval('Dana Kim');
    expect(
      await screen.findByRole('dialog', { name: 'Remove Dana Kim?' }),
    ).toHaveAccessibleDescription(
      'Dana Kim can still open this page, because everyone in Inkeep can.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await requestRemoval();
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Jamie's access to this page?",
    });
    expect(confirmation).toHaveAccessibleDescription("Jamie won't be able to open this page.");
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(within(confirmation).queryByRole('combobox', { name: ADD_PEOPLE })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(confirmation).getByRole('button', { name: 'Cancel' }),
      ),
    );
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: 'Jamie: Viewer' }),
      ),
    );
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
    await requestRemoval();
    const release = api.holdNextWrite();
    onTestFinished(release);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove access' }));
    const busy = await within(dialog).findByRole('button', { name: 'Removing' });
    await userEvent.keyboard('{Escape}');
    await clickOutsideDialog();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Close' }).disabled).toBe(
      true,
    );
    busy.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: "Remove Jamie's access to this page?" })).toBe(
      dialog,
    );
    expect(api.requests.filter((request) => request.startsWith('DELETE'))).toHaveLength(1);
    release();
    await waitFor(() => expect(within(dialog).queryByText('Jamie')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      ),
    );
    expect(api.requests).toContain(
      `DELETE /v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access/${JAMIE.userId}`,
    );
    expect(titles('success')).toContain('Removed Jamie');
  });

  test('a rejected grant etag cannot be used to confirm removal again', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] });
    await renderShare(fake);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    fake.refuseNextWrite(
      publicApiError(412, 'PRECONDITION_FAILED', 'Stale grant', { etag: '"grant-9"' }),
    );
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Remove access' }));

    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'Who has access changed. Check the list and try again.',
      ),
    );
    const remove = within(dialog).getByRole('button', { name: 'Remove access' });
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    expect(remove).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' })).toBeTruthy();
    expect(api.requests.filter((request) => request.startsWith('DELETE'))).toHaveLength(1);
  });

  test('Remove reports an unconfirmed change, and lists the person no more, when the access read fails after acceptance', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] });
    const { server, statuses } = failAccessAfterWrite(
      fake,
      `DELETE ${ACCESS_PATH}/${JAMIE.userId}`,
    );
    await renderShare(server);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Jamie's access to this page?",
    });
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove access' }));
    await waitFor(
      () =>
        expect(
          notices('success').length > 0 ||
            within(confirmation).queryByText(UNCONFIRMED_CHANGE) !== null,
        ).toBe(true),
      { timeout: 10_000 },
    );
    expect(statuses).toEqual([200, 503, 503]);
    expect(notices('success')).toEqual([]);
    expect(within(confirmation).getByText(UNCONFIRMED_CHANGE)).toBeVisible();
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    await within(dialog).findByText('Sarah');
    expect(within(dialog).queryByRole('button', { name: 'Jamie: Viewer' })).toBeNull();
  });

  test('Cancel, Escape and an outside press each return from removal to the same filtered people list', async () => {
    await renderShare(withSixPeople());
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    const search = within(dialog).getByRole('textbox', { name: 'Search people' });
    await userEvent.type(search, 'Jamie');
    expect(search, 'a report’s screenshot leaves these words out').toHaveAttribute(
      'data-bug-report-draft',
    );
    const dismissals = {
      Cancel: () => userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' })),
      Escape: () => userEvent.keyboard('{Escape}'),
      'an outside press': clickOutsideDialog,
    };
    for (const [dismissal, dismiss] of Object.entries(dismissals)) {
      await userEvent.click(within(dialog).getByRole('button', { name: 'Jamie: Viewer' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
      await screen.findByRole('dialog', { name: "Remove Jamie's access to this page?" });
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
      await dismiss();
      await waitFor(() =>
        expect(document.activeElement, dismissal).toBe(
          within(dialog).getByRole('button', { name: 'Jamie: Viewer' }),
        ),
      );
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Search people' }).value,
        dismissal,
      ).toBe('Jamie');
      expect(within(dialog).queryByText('Maya Chen'), dismissal).toBeNull();
    }
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    await userEvent.click(within(dialog).getByRole('button', { name: /See all 6/ }));
    expect(
      within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Search people' }).value,
    ).toBe('');
    expect(within(dialog).getByText('Maya Chen')).toBeTruthy();
  });

  test.each(['before Back', 'after Back'])(
    'Back from See all keeps focus when the frame runs %s',
    async (frame) => {
      await renderShare(withSixPeople());
      const dialog = await openDialog();
      const seeAllBefore = await within(dialog).findByRole('button', { name: /See all 6/ });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      await clickWithPointer(seeAllBefore);
      if (frame === 'before Back') await act(() => vi.advanceTimersToNextFrame());
      await clickWithPointer(await within(dialog).findByRole('button', { name: 'Back' }));
      const seeAll = await within(dialog).findByRole('button', { name: /See all 6/ });
      await waitFor(() => expect(document.activeElement).toBe(seeAll));
      await act(() => vi.advanceTimersToNextFrame());
      expect(document.activeElement).toBe(seeAll);
    },
  );
});

describe('general access on a file in a Private brain', () => {
  beforeAll(() => {
    installShellClients();
  });

  const owner = { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const };
  const GENERAL_PATH = `PATCH ${ACCESS_PATH}`;

  function generalWrites(): string[] {
    return api.requests.filter((request) => request === GENERAL_PATH);
  }

  function shownSetting(dialog: HTMLElement): string | null {
    return within(dialog).getByTestId('share-general-access-menu').textContent;
  }

  async function pickGeneralAccess(dialog: HTMLElement, option: RegExp) {
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Workspace access' })).toBeNull(),
    );
    await userEvent.click(await within(dialog).findByTestId('share-general-access-menu'));
    const menu = await screen.findByRole('menu', { name: 'Workspace access' });
    await userEvent.click(await within(menu).findByRole('menuitemradio', { name: option }));
  }

  test('opening a file to the workspace applies at once, once, with no confirmation, and Share and the link line follow', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    await renderShare(fake, { documentPath: 'launch-plan.md' });
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    const row = within(dialog).getByTestId('share-general-access');
    expect(
      within(row).getByRole('button', { name: 'Workspace access: Only people with access' }),
    ).toBeTruthy();
    await waitFor(() => expect(linkAudience(dialog)).toBe('Only you can open this link'));
    await pickGeneralAccess(dialog, /^Only people with access/);
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Workspace access' })).toBeNull(),
    );
    expect(generalWrites()).toHaveLength(0);
    expect(notices('success')).toEqual([]);
    const release = fake.holdNextWrite();
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    expect(shownSetting(dialog)).toBe('Everyone in Inkeep');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    release();
    await waitFor(() =>
      expect(titles('success')).toContain('Everyone in Inkeep can open launch-plan'),
    );
    expect(api.generalAccess()).toBe('workspace');
    expect(generalWrites()).toHaveLength(1);
    await waitFor(() => expect(shownSetting(dialog)).toBe('Everyone in Inkeep'));
    expect(within(row).getByText('Can view')).toBeTruthy();
    expect(linkAudience(dialog)).toBe('Everyone in Inkeep can open this link');
    expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('workspace');
  });

  test('setting a file back to only people with access takes the workspace away', async () => {
    await renderShare(
      fakeShareApi({
        role: 'editor',
        audience: 'restricted',
        generalAccess: 'workspace',
        access: [owner],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('workspace'),
    );
    await pickGeneralAccess(dialog, /^Only people with access/);
    await waitFor(() =>
      expect(titles('success')).toContain('Only people with access can open launch-plan'),
    );
    expect(api.generalAccess()).toBe('restricted');
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('project'),
    );
    expect(within(dialog).queryByText('Can view')).toBeNull();
  });

  test('Workspace access waits for the access read but not a slow invitation list, which can fail and retry independently', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    const access = Promise.withResolvers<void>();
    const invitations = Promise.withResolvers<void>();
    onTestFinished(() => {
      access.resolve();
      invitations.resolve();
    });
    retryReadsAtOnce();
    const refreshing = new Set<string>();
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        if (request.method === 'GET' && fake.generalAccess() === 'workspace') {
          const path = new URL(request.url).pathname;
          if (path === BRAIN_PATH + ACCESS_PATH) {
            refreshing.add('access');
            await access.promise;
          }
          if (path.endsWith('/v1/workspaces/ws_inkeep/invitations')) {
            refreshing.add('invitations');
            await invitations.promise;
          }
        }
        return fake.fetch(request);
      },
    });
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    await waitFor(() => expect(refreshing).toEqual(new Set(['access', 'invitations'])));
    const setting = within(dialog).getByTestId('share-general-access-menu');
    expect(setting).toHaveAttribute('aria-busy', 'true');
    expect(setting).toHaveAttribute('aria-disabled', 'true');
    expect(notices('success')).toEqual([]);
    access.resolve();
    await waitFor(() =>
      expect(titles('success')).toEqual(['Everyone in Inkeep can open launch-plan']),
    );
    await waitFor(() => expect(setting).not.toHaveAttribute('aria-disabled', 'true'));
    expect(setting).not.toHaveAttribute('aria-busy', 'true');
    expect(setting).toBeEnabled();

    fake.failNextRead(
      'invitations',
      publicApiError(503, 'SERVICE_UNAVAILABLE', 'Try again later'),
      2,
    );
    invitations.resolve();
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    fake.invitations.push({ invitationId: 'inv_lee', email: 'lee@northwind.com' });
    await userEvent.click(retry);
    expect(
      await within(dialog).findByRole('button', { name: 'lee@northwind.com: Viewer' }),
    ).toBeVisible();
    expect(shownSetting(dialog)).toBe('Everyone in Inkeep');
    expect(generalWrites()).toHaveLength(1);
    expect(notices('error')).toEqual([]);
  });

  test('Workspace access replaces an unfinished first invitation load with the latest list', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    const initial = Promise.withResolvers<void>();
    onTestFinished(() => initial.resolve());
    let held = false;
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const response = await fake.fetch(request);
        if (
          !held &&
          request.method === 'GET' &&
          new URL(request.url).pathname.endsWith('/v1/workspaces/ws_inkeep/invitations')
        ) {
          held = true;
          await initial.promise;
        }
        return response;
      },
    });
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    await waitFor(() => expect(held).toBe(true));
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    await waitFor(() => expect(titles('success')).toHaveLength(1));
    await waitFor(() =>
      expect(within(dialog).getByTestId('share-general-access-menu')).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    fake.invitations.push({ invitationId: 'inv_lee', email: 'lee@northwind.com' });
    await pickGeneralAccess(dialog, /^Only people with access/);
    await waitFor(() => expect(titles('success')).toHaveLength(2));
    initial.resolve();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(
      await within(dialog).findByRole('button', { name: 'lee@northwind.com: Viewer' }),
    ).toBeVisible();
    expect(fake.generalAccess()).toBe('restricted');
    expect(generalWrites()).toHaveLength(2);
  });

  test('Share reopened while a change of Workspace access is under way shows the new choice as busy, with a menu that no key opens', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    await renderShare(fake);
    const first = await openDialog();
    await waitFor(() => expect(shownSetting(first)).toBe('Only people with access'));
    const release = fake.holdNextWrite();
    onTestFinished(release);
    await pickGeneralAccess(first, /^Everyone in Inkeep/);
    await waitFor(() =>
      expect(within(first).getByTestId('share-general-access-menu')).toHaveFocus(),
    );
    await userEvent.click(within(first).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    const reopened = await openDialog();
    const setting = within(reopened).getByTestId('share-general-access-menu');
    expect(setting.textContent).toBe('Everyone in Inkeep');
    expect(setting.getAttribute('aria-disabled')).toBe('true');
    await tabTo(setting);
    for (const key of ['{Enter}', ' ', '{ArrowDown}']) {
      await browserUser.keyboard(key);
      expect(setting).toHaveAttribute('aria-expanded', 'false');
      expect(setting).toHaveFocus();
    }
    release();
    await waitFor(() =>
      expect(titles('success')).toEqual(['Everyone in Inkeep can open launch-plan']),
    );
    await waitFor(() => expect(setting).not.toHaveAttribute('aria-disabled', 'true'));
    expect(setting).toHaveFocus();
    await browserUser.keyboard('{Enter}');
    await userEvent.click(
      await screen.findByRole('menuitemradio', { name: /^Only people with access/ }),
    );
    await waitFor(() =>
      expect(titles('success')).toEqual([
        'Everyone in Inkeep can open launch-plan',
        'Only people with access can open launch-plan',
      ]),
    );
    expect(fake.generalAccess()).toBe('restricted');
  });

  test('each page keeps its own change of Workspace access while another page is shown, and a failure names its page', async () => {
    const pages = {
      'launch-plan': {
        documentId: DOCUMENT_ID,
        fake: fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] }),
      },
      roadmap: {
        documentId: OTHER_DOCUMENT_ID,
        fake: fakeShareApi({
          role: 'owner',
          audience: 'restricted',
          generalAccess: 'workspace',
          access: [owner],
        }),
      },
    };
    const fetchPage: FakeShareApi['fetch'] = (input, init) => {
      const request = new Request(input, init);
      return request.url.includes(OTHER_DOCUMENT_ID)
        ? pages.roadmap.fake.fetch(
            new Request(request.url.replaceAll(OTHER_DOCUMENT_ID, DOCUMENT_ID), request),
          )
        : pages['launch-plan'].fake.fetch(request);
    };
    vi.stubGlobal('fetch', vi.fn(fetchPage));
    window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
    const view = render(null);
    const openShareOn = async (documentPath: keyof typeof pages) => {
      view.rerender(
        <I18nProvider i18n={i18n}>
          <PublishSiteProvider>
            <DocumentShare
              key={documentPath}
              documentPath={documentPath}
              provider={providerFor(pages[documentPath].documentId)}
            />
          </PublishSiteProvider>
        </I18nProvider>,
      );
      await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
      const dialog = await openDialog();
      return { dialog, setting: await within(dialog).findByTestId('share-general-access-menu') };
    };
    const refuseLaunchPlan = pages['launch-plan'].fake.holdNextWrite();
    const acceptRoadmap = pages.roadmap.fake.holdNextWrite();
    onTestFinished(refuseLaunchPlan);
    onTestFinished(acceptRoadmap);
    pages['launch-plan'].fake.refuseNextWrite(publicApiError(403, 'FORBIDDEN', 'Forbidden'));

    const launchPlan = await openShareOn('launch-plan');
    await pickGeneralAccess(launchPlan.dialog, /^Everyone in Inkeep/);
    const roadmap = await openShareOn('roadmap');
    expect(roadmap.setting).toHaveTextContent('Everyone in Inkeep');
    expect(roadmap.setting).not.toHaveAttribute('aria-busy');
    await pickGeneralAccess(roadmap.dialog, /^Only people with access/);

    const launchPlanAgain = await openShareOn('launch-plan');
    expect(launchPlanAgain.setting).toHaveTextContent('Everyone in Inkeep');
    expect(launchPlanAgain.setting).toHaveAttribute('aria-busy', 'true');
    const roadmapAgain = await openShareOn('roadmap');
    expect(roadmapAgain.setting).toHaveTextContent('Only people with access');
    expect(roadmapAgain.setting).toHaveAttribute('aria-busy', 'true');

    refuseLaunchPlan();
    await waitFor(() =>
      expect(notices('error')).toMatchObject([
        { title: 'You can no longer share this page.', description: 'launch-plan' },
      ]),
    );
    expect(roadmapAgain.setting).toHaveAttribute('aria-busy', 'true');
    acceptRoadmap();
    await waitFor(() =>
      expect(titles('success')).toEqual(['Only people with access can open roadmap']),
    );
    await waitFor(() => expect(roadmapAgain.setting).not.toHaveAttribute('aria-busy'));
    const launchPlanRefused = await openShareOn('launch-plan');
    expect(launchPlanRefused.setting).toHaveTextContent('Only people with access');
    expect(launchPlanRefused.setting).not.toHaveAttribute('aria-busy');
  });

  test('picking the setting shown while the list is read again is checked with the server', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    const { server, holdAccessReads } = holdableReads(fake);
    await renderShare(server);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    const release = holdAccessReads();
    fake.changeGeneralAccessElsewhere('workspace');
    act(() => refreshReads(queryClient, [shownAccessKey()]));
    await pickGeneralAccess(dialog, /^Only people with access/);
    await waitFor(() => expect(generalWrites()).toHaveLength(1));
    release();
    await waitFor(() =>
      expect(titles('error')).toEqual(['Access to this page changed. Try again.']),
    );
    await waitFor(() => expect(shownSetting(dialog)).toBe('Everyone in Inkeep'));
  });

  test('the list of who has access is not current while it is read again, even when nothing else on the page changes', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    const { server, holdAccessReads } = holdableReads(fake);
    vi.stubGlobal('fetch', vi.fn(server.fetch));
    window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
    const provider = providerFor(DOCUMENT_ID);
    const { result } = renderHook(() => useShareDocument('launch-plan', provider), {
      wrapper: ({ children }) => (
        <I18nProvider i18n={i18n}>
          <PublishSiteProvider>{children}</PublishSiteProvider>
        </I18nProvider>
      ),
    });
    await waitFor(() => expect(result.current.generalAccess).toBe('restricted'));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const release = holdAccessReads();
    act(() => refreshReads(queryClient, [shownAccessKey()]));
    await waitFor(() =>
      expect(queryClient.isFetching({ queryKey: shownAccessKey() })).toBeGreaterThan(0),
    );
    await waitFor(() => expect(result.current.accessIsCurrent).toBe(false));
    release();
    await waitFor(() => expect(result.current.accessIsCurrent).toBe(true));
  });

  test('a stale general access change is refused without replaying it', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    await renderShare(fake);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    fake.changeGeneralAccessElsewhere();
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    await waitFor(() =>
      expect(titles('error')).toContain('Access to this page changed. Try again.'),
    );
    expect(generalWrites()).toHaveLength(1);
    expect(fake.generalAccess()).toBe('restricted');
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
  });

  test.each([
    { generalAccess: 'restricted', before: 'Only people with access', next: /^Everyone in Inkeep/ },
    { generalAccess: 'workspace', before: 'Everyone in Inkeep', next: /^Only people with access/ },
  ] as const)(
    'when another person puts Workspace access back to $generalAccess before the change is confirmed, no success claims who can open the file',
    async ({ generalAccess, before, next }) => {
      const fake = fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess,
        access: [owner],
      });
      await renderShare({
        ...fake,
        fetch: async (input, init) => {
          const request = input instanceof Request ? input : new Request(String(input), init);
          const response = await fake.fetch(request);
          if (request.method === 'PATCH') fake.changeGeneralAccessElsewhere(generalAccess);
          return response;
        },
      });
      const dialog = await openDialog();
      await waitFor(() => expect(shownSetting(dialog)).toBe(before));
      await pickGeneralAccess(dialog, next);
      await waitForShareFeedback();
      expect(titles('success')).toEqual([]);
      expect(titles('error')).toEqual(['Access to this page changed. Try again.']);
      expect(generalWrites()).toHaveLength(1);
      await waitFor(() => expect(shownSetting(dialog)).toBe(before));
    },
  );

  test('a refused change puts the previous setting back and says why, even when the access read after it fails', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    const { server, statuses } = failAccessAfterWrite(fake, GENERAL_PATH);
    await renderShare(server);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    fake.refuseNextWrite(publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    const release = fake.holdNextWrite();
    onTestFinished(release);
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    expect(shownSetting(dialog)).toBe('Everyone in Inkeep');
    release();
    await waitForShareFeedback();
    expect(statuses).toEqual([403, 503, 503]);
    expect(titles('error')).toEqual(['You can no longer share this page.']);
    expect(notices('success')).toEqual([]);
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    expect(fake.generalAccess()).toBe('restricted');
    expect(generalWrites()).toHaveLength(1);
  });

  test('a general access this version does not recognize is shown as unknown, claims nothing about who can open the file, and can be replaced', async () => {
    const dana = { ...DANA, role: 'viewer' as const, accessFrom: 'document' as const };
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess: 'anyone_with_link',
        access: [owner, dana],
      }),
    );
    const dialog = await openDialog();
    const danaRow = await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' });
    const setting = await waitFor(() =>
      within(within(dialog).getByTestId('share-general-access')).getByRole('button', {
        name: 'Workspace access: Unknown setting',
      }),
    );
    const control = screen.getByTestId('share-control');
    expect({
      shown: shownSetting(dialog),
      note: document.getElementById(setting.getAttribute('aria-describedby') ?? '')?.textContent,
      icon: control.getAttribute('data-audience'),
      tooltip: control.getAttribute('aria-label'),
      footnote: linkAudience(dialog),
    }).toEqual({
      shown: 'Unknown setting',
      note: "This version of OpenKnowledge doesn't recognize this setting. Reload the page to get the latest version, or choose a setting to replace it.",
      icon: null,
      tooltip: null,
      footnote: null,
    });

    switchToSpanish();
    expect(
      within(dialog).getByText(
        'Esta versión de OpenKnowledge no reconoce este ajuste. Recarga la página para obtener la versión más reciente, o elige un ajuste para sustituirlo.',
      ),
    ).toBeVisible();
    act(() => i18n.activate(FALLBACK_LOCALE));

    await userEvent.click(setting);
    const menu = await screen.findByRole('menu', { name: 'Workspace access' });
    expect(
      within(menu)
        .getAllByRole('menuitemradio')
        .map((item) => [item.textContent, item.getAttribute('aria-checked')]),
    ).toEqual([
      ['Everyone in Inkeep', 'false'],
      ['Only people with access', 'false'],
    ]);
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Workspace access' })).toBeNull(),
    );

    await userEvent.click(danaRow);
    await userEvent.click(
      await within(await screen.findByRole('menu', { name: 'Dana Kim' })).findByRole('menuitem', {
        name: 'Remove',
      }),
    );
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Dana Kim's access to this page?",
    });
    expect(confirmation.getAttribute('aria-describedby')).not.toBeNull();
    expect(
      document.getElementById(confirmation.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toBe(
      "Dana Kim may still be able to open this page, depending on its Workspace access, which this version of OpenKnowledge doesn't recognize.",
    );
    expect(generalWrites()).toEqual([]);

    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    await waitFor(() =>
      expect(titles('success')).toContain('Everyone in Inkeep can open launch-plan'),
    );
    expect(generalWrites()).toHaveLength(1);
    expect(api.generalAccess()).toBe('workspace');
    await waitFor(() => expect(shownSetting(dialog)).toBe('Everyone in Inkeep'));
    expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('workspace');
  });

  test('taking a page back from the workspace reports an unconfirmed change but shows what the server accepted, and sends it again when it is picked again, when the access read fails after acceptance', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      generalAccess: 'workspace',
      access: [owner],
    });
    const { server, statuses } = failAccessAfterWrite(fake, GENERAL_PATH);
    await renderShare(server);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Everyone in Inkeep'));
    await pickGeneralAccess(dialog, /^Only people with access/);
    await waitForShareFeedback();
    expect(statuses).toEqual([200, 503, 503]);
    expect(titles('error')).toContain(UNCONFIRMED_CHANGE);
    expect(notices('success')).toEqual([]);
    const setting = within(dialog).getByTestId('share-general-access-menu');
    await waitFor(() => expect(setting).not.toHaveAttribute('aria-busy'));
    expect(shownSetting(dialog)).toBe('Only people with access');
    await pickGeneralAccess(dialog, /^Only people with access/);
    await waitFor(() => expect(titles('error')).toEqual([UNCONFIRMED_CHANGE, UNCONFIRMED_CHANGE]));
    expect(statuses).toEqual([200, 503, 503, 200, 503, 503]);
  });

  test('Workspace access keeps a failed confirmation when access refreshes during the invitation wait', async ({
    signal,
  }) => {
    const fault = failAccessAfterWrite(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] }),
      GENERAL_PATH,
    );
    const invitationRead = Promise.withResolvers<void>();
    const invitationRefreshing = Promise.withResolvers<void>();
    const releaseAll = () => {
      invitationRead.resolve();
      invitationRefreshing.resolve();
    };
    signal.addEventListener('abort', releaseAll, { once: true });
    onTestFinished(releaseAll);
    let otherAccess = false;
    await renderShare({
      ...fault.server,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const pathname = new URL(request.url).pathname;
        if (
          fault.statuses[0] === 200 &&
          request.method === 'GET' &&
          pathname.endsWith('/v1/workspaces/ws_inkeep/invitations')
        ) {
          invitationRefreshing.resolve();
          await invitationRead.promise;
        }
        const response = await fault.server.fetch(request);
        if (
          otherAccess &&
          request.method === 'GET' &&
          pathname === `${BRAIN_PATH}${ACCESS_PATH}` &&
          response.ok
        )
          return Response.json({ ...(await response.json()), generalAccess: 'restricted' });
        return response;
      },
    });
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    try {
      await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
      await invitationRefreshing.promise;
      signal.throwIfAborted();
      await fault.accessReads;
      await within(dialog).findByText('Could not load who has access.');
      expect(fault.statuses).toEqual([200, 503, 503]);
      otherAccess = true;
      act(() => refreshReads(queryClient, [shownAccessKey()]));
      await waitFor(() =>
        expect(within(dialog).queryByText('Could not load who has access.')).toBeNull(),
      );
      expect(fault.statuses).toEqual([200, 503, 503, 200]);
      expect(notices('success')).toEqual([]);
      expect(notices('error')).toEqual([]);
    } finally {
      invitationRead.resolve();
    }
    await waitForShareFeedback();
    expect(titles('error')).toEqual([UNCONFIRMED_CHANGE]);
    expect(notices('success')).toEqual([]);
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
  });

  const LONG_NAME = 'NorthwindResearchAndFieldOperationsKnowledgeBaseGroupWorkspace';

  test('a Team brain row shows the whole of a long workspace name', async () => {
    await renderShare(
      fakeShareApi({ role: 'owner', audience: 'team', access: [owner], workspaceName: LONG_NAME }),
    );
    const dialog = await openDialog();
    const row = await within(dialog).findByRole('region', { name: 'Workspace access' });
    const name = await within(row).findByText(LONG_NAME, { exact: true });
    const label = name.parentElement;
    if (label === null) throw new Error('The workspace name has no label.');
    expect(label.textContent).toBe(`Everyone in ${LONG_NAME}`);
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(label.getBoundingClientRect().right).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().right,
    );
  });

  test('the Workspace access menu, and the row once chosen, show the whole of a long workspace name', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [owner],
        workspaceName: LONG_NAME,
      }),
    );
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByTestId('share-general-access-menu'));
    const menu = await screen.findByRole('menu', { name: 'Workspace access' });
    const choice = await within(menu).findByRole('menuitemradio', {
      name: `Everyone in ${LONG_NAME}`,
    });
    const label = within(choice).getByText(`Everyone in ${LONG_NAME}`);
    await waitFor(() =>
      expect(menu.getAnimations().some((a) => a.playState === 'running')).toBe(false),
    );
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);
    const box = menu.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(document.documentElement.clientWidth);
    expect(choice.getBoundingClientRect().right).toBeLessThanOrEqual(box.right);

    await userEvent.click(choice);
    const trigger = await within(dialog).findByRole('button', {
      name: `Workspace access: Everyone in ${LONG_NAME}`,
    });
    const chosen = within(trigger).getByText(`Everyone in ${LONG_NAME}`);
    expect(chosen.scrollWidth).toBeLessThanOrEqual(chosen.clientWidth);
    expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().right,
    );
  });
});

describe('personal workspace sharing', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('Workspace access loads until the workspace is known to be personal, then goes away', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      workspaceKind: 'personal',
      workspaceRole: 'owner',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        if (new URL(new Request(input, init).url).pathname === '/v1/workspaces') await held.promise;
        return fake.fetch(input, init);
      },
    });
    const dialog = await openDialog();
    expect(await within(dialog).findByText(exactTextContent('Sarah'))).toBeTruthy();
    const row = within(dialog).getByTestId('share-general-access');
    expect(within(row).getByRole('status')).toHaveAttribute('aria-busy', 'true');
    held.resolve();
    await waitFor(() => expect(within(dialog).queryByText('Workspace access')).toBeNull());
  });
});

describe('who can open the link before you are known', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('says nothing until your identity has loaded', async () => {
    principal.id = null;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceKind: 'personal',
        workspaceRole: 'owner',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await waitFor(() => expect(within(dialog).queryByTestId('share-general-access')).toBeNull());
    expect(linkAudience(dialog)).toBeNull();
  });
});

describe('who can open the link, in a team workspace', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a Team brain whose general access this version does not recognize claims no audience for the page or its link', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'team',
        generalAccess: 'anyone_with_link',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'brain' },
        ],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Maya Chen');
    await waitFor(() =>
      expect({
        icon: screen.getByTestId('share-control').getAttribute('data-audience'),
        tooltip: screen.getByTestId('share-control').getAttribute('aria-label'),
        footnote: linkAudience(dialog),
      }).toEqual({ icon: null, tooltip: null, footnote: null }),
    );
    await waitFor(() => {
      const generalAccess = within(dialog).getByRole('region', { name: 'Workspace access' });
      expect({
        row: within(generalAccess).getByTestId('share-general-access').textContent,
        picker: within(generalAccess).queryByTestId('share-general-access-menu'),
        note: within(generalAccess).queryByTestId('share-general-access-note')?.textContent,
      }).toEqual({
        row: expect.stringContaining('Everyone in Inkeep'),
        picker: null,
        note: "This page also has a Workspace access setting that this version of OpenKnowledge doesn't recognize. Reload the page to get the latest version.",
      });
    });

    switchToSpanish();

    expect(
      within(dialog).getByText(
        'Esta página también tiene un ajuste de acceso del espacio de trabajo que esta versión de OpenKnowledge no reconoce. Recarga la página para obtener la versión más reciente.',
      ),
    ).toBeVisible();
  });
});

describe('managing brain roles from Share', () => {
  beforeAll(() => {
    installShellClients();
  });

  const brainPeople = [
    { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const },
    { ...MAYA, role: 'editor' as const, accessFrom: 'brain' as const },
  ];

  test('Manage closes Share and opens People and access in the brain settings', async () => {
    const router = await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }),
    );
    const dialog = await openDialog();
    const manage = await within(dialog).findByRole('link', { name: 'Manage people and access' });
    expect(manage).toHaveAttribute('href', `${BRAIN_PATH}/?settings=people`);

    await userEvent.click(manage);

    await vi.waitFor(() => expect(router.state.location.searchStr).toBe('?settings=people'));
    expect(router.state.location.pathname).toBe(`${BRAIN_PATH}/`);
    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  test('Manage opened in a new tab leaves Share open in this one', async () => {
    const router = await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }),
    );
    const dialog = await openDialog();
    const manage = await within(dialog).findByRole('link', { name: 'Manage people and access' });
    const stayHere = (event: MouseEvent) => event.preventDefault();
    window.addEventListener('click', stayHere);
    onTestFinished(() => window.removeEventListener('click', stayHere));

    fireEvent.click(manage, { metaKey: true, ctrlKey: true });

    expect(dialog).toBeInTheDocument();
    expect(router.state.location.searchStr).toBe('');
  });

  test('a Team brain offers Manage beside Workspace access, opening People and access', async () => {
    const router = await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'team', access: brainPeople }),
    );
    const dialog = await openDialog();
    const workspaceAccess = await within(dialog).findByRole('region', { name: 'Workspace access' });
    const manage = await within(workspaceAccess).findByRole('link', {
      name: 'Manage people and access',
    });
    expect(manage).toHaveAttribute('href', `${BRAIN_PATH}/?settings=people`);

    await userEvent.click(manage);

    await vi.waitFor(() => expect(router.state.location.searchStr).toBe('?settings=people'));
    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  test('a Private brain offers no Manage beside Workspace access, where the page sets its own', async () => {
    await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }),
    );
    const dialog = await openDialog();
    const workspaceAccess = await within(dialog).findByRole('region', { name: 'Workspace access' });
    await within(workspaceAccess).findByTestId('share-general-access-menu');
    expect(
      within(workspaceAccess).queryByRole('link', { name: 'Manage people and access' }),
    ).toBeNull();
  });

  test('a Personal workspace links Share to the same People and access screen', async () => {
    await renderShareInShell(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceKind: 'personal',
        workspaceRole: 'owner',
        access: [brainPeople[0]],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() => expect(linkAudience(dialog)).toBe('Only you can open this link'));
    expect(within(dialog).getByText('From the brain')).toBeVisible();
    expect(within(dialog).getByRole('link', { name: 'Manage people and access' })).toHaveAttribute(
      'href',
      `${BRAIN_PATH}/?settings=people`,
    );
  });

  test.each(['restricted', 'team'] as const)(
    'a workspace of unknown kind offers no link for a %s brain',
    async (audience) => {
      const fake = fakeShareApi({ role: 'owner', audience, access: brainPeople });
      await renderShareInShell({
        fetch: async (input, init) =>
          new URL(new Request(input, init).url).pathname === '/v1/workspaces'
            ? Response.json({ items: [], nextCursor: null })
            : fake.fetch(input, init),
      });
      const dialog = await openDialog();
      await waitFor(() => expect(within(dialog).getByText('Workspace access')).toBeVisible());
      await within(dialog).findByText('Maya Chen');
      expect(within(dialog).queryByRole('link', { name: 'Manage people and access' })).toBeNull();
    },
  );

  test('a host that provides no Manage link shows the brain people without one', async () => {
    await renderShare(fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }));
    const dialog = await openDialog();
    await waitFor(() => expect(within(dialog).getByText('Workspace access')).toBeVisible());
    await within(dialog).findByText('Maya Chen');
    expect(within(dialog).queryByRole('link', { name: 'Manage people and access' })).toBeNull();
  });
});

describe('workspace kind availability', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a pending workspace read keeps the Team row loading until its kind arrives', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'team',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        if (new URL(new Request(input, init).url).pathname === '/v1/workspaces') await held.promise;
        return fake.fetch(input, init);
      },
    });
    const dialog = await openDialog();
    const row = await within(dialog).findByTestId('share-general-access');
    expect(within(row).getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(within(dialog).queryByText('Sarah')).toBeNull();
    expect(screen.getByTestId('share-control')).toHaveAttribute('data-audience', 'workspace');
    held.resolve();
    expect(await within(dialog).findByText('Sarah')).toBeTruthy();
    await waitFor(() => expect(row.textContent).toContain('Everyone in Inkeep'));
    expect(within(row).getByText('Can edit')).toBeVisible();
  });

  test.each(['failed', 'missing'] as const)(
    'a %s workspace read preserves the Team audience',
    async (state) => {
      const fake = fakeShareApi({
        role: 'owner',
        audience: 'team',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      });
      await renderShare({
        ...fake,
        fetch: async (input, init) => {
          if (new URL(new Request(input, init).url).pathname === '/v1/workspaces')
            return state === 'failed'
              ? publicApiError(403, 'FORBIDDEN', 'Unavailable')
              : Response.json({ items: [], nextCursor: null });
          return fake.fetch(input, init);
        },
      });
      const dialog = await openDialog();
      if (state === 'missing') await within(dialog).findByText('Sarah');
      else expect(await within(dialog).findByText('Could not load who has access.')).toBeTruthy();
      expect(await within(dialog).findByText('Everyone in the workspace')).toBeVisible();
      expect(screen.getByTestId('share-control')).toHaveAttribute('data-audience', 'workspace');
    },
  );
});
