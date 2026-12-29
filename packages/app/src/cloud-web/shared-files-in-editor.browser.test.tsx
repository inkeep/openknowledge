import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake, SettingsApiOptions } from '@/lib/data/settings-api.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import {
  markPendingBrainReady,
  notePendingWriting,
  readPendingBrains,
  recordAcceptedBrain,
} from '@/lib/pending-brain-record';
import { unacknowledgedWritingNames } from '@/lib/pending-brain-record-state';
import { swapEditorSidebars } from '@/lib/sidebar-side-store';
import { notification } from '@/notifications/notifications-api.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { browserHistoryAt, cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import { shellQueries } from './shell-data';

withAppStylesheet();
beforeEach(startPageSessionAfresh);

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const HANDBOOK = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c63',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
const ROADMAP = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const SHARER = { id: 'user-ada', name: 'Ada Park', image: null, email: 'ada@example.test' };

function pageOf(title: string, digit: number) {
  const path = `${title}.md`;
  return {
    id: `00000000-0000-4000-8000-00000000000${digit}`,
    title,
    path,
    address: `/acme/handbook/~/${path}`,
    text: `What ${title} says.`,
  };
}

type HandbookPage = ReturnType<typeof pageOf>;

const LINKS = pageOf('links', 1);
const PLAN = pageOf('plan', 2);
const BUDGET = pageOf('budget', 3);
const ROSTER = pageOf('roster', 4);
const LAUNCH = pageOf('launch', 5);
const PAGES = [LINKS, PLAN, BUDGET, ROSTER, LAUNCH];
const ENTRY_REUSE_MS = 11_000;

function shared({ id, title, address }: HandbookPage) {
  const at = '2026-11-03T14:29:52.642Z';
  return {
    id,
    brainId: HANDBOOK.brainId,
    title,
    sharedBy: SHARER,
    etag: `"grant-${id}"`,
    sharedAt: at,
    createdAt: at,
    workspaceId: ACME.workspaceId,
    workspaceAlias: ACME.alias,
    workspaceName: ACME.name,
    workspaceStanding: 'member' as const,
    url: `https://example.com${address}`,
  };
}

async function openBrainAt(address: string, options: SettingsApiOptions) {
  await page.viewport(1440, 900);
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal(
    'WebSocket',
    brainDocumentSocket((path) => PAGES.find((each) => each.path === path)?.text ?? path),
  );
  onTestFinished(cleanupCloudWeb);
  const { promise: brainRead, resolve: holdBrainRead } =
    Promise.withResolvers<ReturnType<SettingsApiFake['hold']>>();
  const shell = renderCloudWebAt(
    address,
    {
      workspaces: [ACME],
      brains: [HANDBOOK, ROADMAP],
      files: {
        [HANDBOOK.brainId]: {
          documents: PAGES.map(({ id, path }) => ({ id, path, size: 1, historyBytes: 0 })),
          assets: [],
        },
      },
      ...options,
    },
    undefined,
    (fake) => holdBrainRead(fake.hold('brains.get')),
    { history: browserHistoryAt(address) },
  );
  renderWithI18n(<BaseToaster />);
  const held = await brainRead;
  onTestFinished(() => held.release());
  await held.reached;
  const skeleton = await vi.waitFor(() => {
    const shown = document.querySelectorAll('[data-slot="project-skeleton"] > div > div');
    expect(shown.length).toBeGreaterThan(1);
    return Array.from(shown, placeOf);
  });
  held.release();
  return { ...shell, skeleton };
}

function placeOf(element: Element | null) {
  const { x, width } = element?.getBoundingClientRect() ?? { x: Number.NaN, width: Number.NaN };
  return { left: Math.round(x), width: Math.round(width) };
}

async function openLinks(options: SettingsApiOptions) {
  const shell = await openBrainAt(LINKS.address, options);
  await expectOpen(LINKS);
  await settleAnimations();
  expect(shell.skeleton.at(-1), 'the skeleton of the page panel').toEqual(
    placeOf(document.querySelector('#doc-panel')),
  );
  const sidebar = page.getByRole('button', { name: 'Workspace sidebar' });
  if (sidebar.element().getAttribute('aria-expanded') === 'false') await sidebar.click();
  await expect.element(fileRow(LINKS)).toBeVisible();
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  return shell;
}

const workspaceSidebar = page.getByRole('navigation', { name: 'Workspace' });

function sharedRow({ title }: HandbookPage) {
  return workspaceSidebar.getByRole('link', { name: title, exact: true });
}

function fileRow({ path }: HandbookPage) {
  return page.getByRole('treeitem', { name: path, exact: true });
}

async function expectOpen({ address, text }: HandbookPage) {
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  expect(location.pathname).toBe(address);
}

type Shell = Awaited<ReturnType<typeof openLinks>>;

async function expectSettledOn(shell: Shell, target: HandbookPage, step: string) {
  await expect
    .poll(() => [shell.router.state.status, shell.router.state.resolvedLocation?.pathname], {
      message: step,
    })
    .toEqual(['idle', target.address]);
  await framesPassed(new AbortController().signal);
  await expectOpen(target);
}

function historyPosition({ router }: Shell) {
  return router.history.location.state.__TSR_index;
}

async function whileOpening(
  shell: Shell,
  target: HandbookPage,
  during: () => Promise<void>,
): Promise<void> {
  vi.setSystemTime(Date.now() + ENTRY_REUSE_MS);
  const accountRead = shell.fake.hold('me.get');
  onTestFinished(() => accountRead.release());
  await sharedRow(target).click();
  await expect.poll(() => location.pathname).toBe(target.address);
  await accountRead.reached;
  expect(shell.router.state.resolvedLocation?.pathname).not.toBe(target.address);
  await during();
  accountRead.release();
}

function leaveWritingWaitingForTheBrain() {
  act(() => {
    recordAcceptedBrain(SETTINGS_API_ACCOUNT.id, {
      ...HANDBOOK,
      workspaceAlias: ACME.alias,
      description: '',
      audience: 'team',
      createdAt: Date.now(),
    });
    notePendingWriting(SETTINGS_API_ACCOUNT.id, HANDBOOK.brainId);
    markPendingBrainReady(SETTINGS_API_ACCOUNT.id, HANDBOOK.brainId);
  });
  expect(unacknowledgedWritingNames(readPendingBrains(SETTINGS_API_ACCOUNT.id))).toEqual([
    HANDBOOK.name,
  ]);
}

function startUploadBeside({ path }: HandbookPage) {
  const answer = Promise.withResolvers<Response>();
  const queue = createCloudUploadQueue({
    sleep: async () => undefined,
    client: testUploadClient(() => answer.promise),
  });
  __resetCloudUploadQueueForTests(queue);
  const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentPath: path,
  });
  onTestFinished(async () => {
    upload.cancel();
    answer.resolve(new Response(null, { status: 503 }));
    await upload.settled;
    __resetCloudUploadQueueForTests();
  });
  return { pending: hasPendingCloudUploads };
}

function sharedNotice({ id, title }: HandbookPage) {
  return notification({
    id: `shared-${title}`,
    workspaceId: ACME.workspaceId,
    brainId: HANDBOOK.brainId,
    subject: { kind: 'document', id },
    title,
  });
}

test('with Files at the end side and no page to open, the skeleton of a brain has only the workspace and Files, where the editor then puts them', async () => {
  swapEditorSidebars();
  onTestFinished(() => swapEditorSidebars());
  const { skeleton } = await openBrainAt('/acme/roadmap/', {});
  await expect.element(page.getByText('No files yet.')).toBeVisible();
  await settleAnimations();
  expect(skeleton).toEqual(
    ['[data-editor-workspace-column]', '[data-editor-file-list-slot]'].map((panel) =>
      placeOf(document.querySelector(panel)),
    ),
  );
});

test('the editor that shows another page opens the shared file you choose in the sidebar, the inbox or a toast', async () => {
  const shell = await openLinks({ sharedFilePages: [[PLAN, BUDGET, LAUNCH].map(shared)] });
  await fileRow(ROSTER).click();
  await expectOpen(ROSTER);
  const start = historyPosition(shell);

  await sharedRow(BUDGET).click();
  await expectSettledOn(shell, BUDGET, 'opened from the sidebar');
  await expect.element(sharedRow(BUDGET)).toHaveAttribute('aria-current', 'page');

  shell.notifications.items.push(sharedNotice(PLAN));
  await page.getByTestId('notification-bell').click();
  await page
    .getByTestId('inbox-popover')
    .getByRole('link', { name: /Alex shared plan with you/ })
    .click();
  await expectSettledOn(shell, PLAN, 'opened from the inbox');
  await expect
    .poll(() => shell.notifications.items.map(({ readAt }) => readAt), {
      message: 'opening it from the inbox marks it read',
    })
    .toEqual([expect.any(String)]);

  const feed = shellQueries(SETTINGS_API_ACCOUNT.id).newNotifications();
  shell.notifications.items.push(sharedNotice(LAUNCH));
  await act(() => queryClient.refetchQueries({ queryKey: feed.queryKey }));
  await page
    .getByRole('dialog', { name: 'Alex shared launch with you' })
    .getByRole('button', { name: 'Open', exact: true })
    .click();
  await expectSettledOn(shell, LAUNCH, 'opened from its toast');
  expect(historyPosition(shell) - start, 'one step back for each file opened').toBe(3);
});

test('of shared files chosen while one is still opening, the editor shows the last one, also when you start to leave and stay for an upload', async () => {
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const shell = await openLinks({ sharedFilePages: [[LINKS, PLAN, BUDGET].map(shared)] });

  const start = historyPosition(shell);
  leaveWritingWaitingForTheBrain();
  await whileOpening(shell, BUDGET, async () => {
    await sharedRow(BUDGET).click();
    await sharedRow(LINKS).click();
  });
  await expectSettledOn(shell, LINKS, 'chosen after another one, while it stayed visible');
  expect(historyPosition(shell) - start, 'no step back for a file chosen twice').toBe(2);

  const upload = startUploadBeside(LINKS);
  await whileOpening(shell, BUDGET, async () => {
    await sharedRow(PLAN).click();
    await workspaceSidebar.getByRole('treeitem', { name: ROADMAP.name }).click();
    const keep = page.getByRole('button', { name: 'Keep uploading' });
    await keep.click();
    await expect.element(keep).not.toBeInTheDocument();
  });
  await expectSettledOn(shell, PLAN, 'chosen last, and kept when an upload stopped you leaving');
  expect(historyPosition(shell) - start, 'no step back for the brain you did not go to').toBe(4);
  expect(upload.pending()).toBe(true);
});

function invitation({ id, title, path }: HandbookPage) {
  return {
    kind: 'document' as const,
    id: `finv-${title}`,
    documentId: id,
    email: SETTINGS_API_ACCOUNT.email,
    role: 'viewer' as const,
    status: 'pending',
    acceptedByYou: false,
    workspaceId: ACME.workspaceId,
    workspaceAlias: ACME.alias,
    workspaceName: ACME.name,
    brainId: HANDBOOK.brainId,
    brainAlias: HANDBOOK.alias,
    invitedBy: SHARER,
    documentTitle: title,
    path: storedDocumentPath(path),
    createdAt: '2026-12-01T12:00:00.000Z',
    expiresAt: '2027-01-01T12:00:00.000Z',
  };
}

function invitationRow({ title }: HandbookPage) {
  return page
    .getByRole('menu', { name: 'Switch workspace' })
    .getByRole('menuitem', { name: `Open ${title}, shared by Ada Park (ada@example.test)` });
}

const switcher = page.getByRole('button', { name: /Switch workspace$/ });

test('an accepted file invitation opens in the editor before Shared with you lists the file, unless you chose another page meanwhile', async () => {
  const shell = await openLinks({
    sharedFilePages: [[shared(LINKS)]],
    fileInvitationsForYou: [PLAN, BUDGET].map(invitation),
    fileInvitationBrainPath: '/acme/handbook',
  });
  const accept = shell.fake.hold('me.invitations.accept');
  onTestFinished(() => accept.release());
  await switcher.click();
  await invitationRow(PLAN).click();
  await accept.reached;
  await expect.element(invitationRow(BUDGET)).toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');
  await fileRow(ROSTER).click();
  await expectOpen(ROSTER);

  accept.release();
  const invitations = shellQueries(SETTINGS_API_ACCOUNT.id).fileInvitationsForYou();
  await expect
    .poll(() => queryClient.getQueryData(invitations.queryKey)?.items.map(({ id }) => id))
    .toEqual([invitation(BUDGET).id]);
  await switcher.click();
  await expect.element(invitationRow(PLAN)).not.toBeInTheDocument();
  await expect.element(invitationRow(BUDGET)).not.toHaveAttribute('aria-disabled', 'true');
  await expectSettledOn(shell, ROSTER, 'the page chosen while the accept was out');

  const sharedFilesRead = shell.fake.hold('me.sharedDocuments.list');
  onTestFinished(() => sharedFilesRead.release());
  const listAgain = shell.fake.failEvery('me.sharedDocuments.list', { status: 400 });
  await invitationRow(BUDGET).click();
  await sharedFilesRead.reached;
  await expectSettledOn(shell, BUDGET, 'the accepted file, not yet listed');
  await expect.element(sharedRow(BUDGET)).not.toBeInTheDocument();
  await expect.element(sharedRow(LINKS)).toBeVisible();

  sharedFilesRead.release();
  const sharedFiles = shellQueries(SETTINGS_API_ACCOUNT.id).sharedFiles();
  await expect
    .poll(() => queryClient.getQueryState(sharedFiles.queryKey)?.fetchStatus)
    .toBe('idle');
  await expectSettledOn(shell, BUDGET, 'the accepted file, once the list failed');

  listAgain();
  shell.fake.sharedFilePages = [[LINKS, BUDGET].map(shared)];
  await act(() => queryClient.refetchQueries({ queryKey: sharedFiles.queryKey }));
  await expect.element(sharedRow(BUDGET)).toHaveAttribute('aria-current', 'page');
});
