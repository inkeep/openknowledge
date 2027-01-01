import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { CommentOutboxProvider } from '@/comments/CommentOutboxStatus';
import { documentThread } from '@/comments/cached-comments.test-helper';
import { emitOpenThread, useOpenThread } from '@/comments/thread-bus';
import { V1ThreadCard } from '@/comments/V1ThreadCard';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn, shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainScopeFromPath, switchBrainScope } from '@/lib/brain-scope';
import { reportBrainAccountChanged } from '@/lib/brain-session-ended';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { resetPageActivity } from '@/lib/input-modality';
import { resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { toast } from '@/lib/toast';
import { notificationKeys } from '@/notifications/notification-queries';
import { notification, threadIdFor } from '@/notifications/notifications-api.test-helper';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  ACME,
  closeShell,
  DOCS,
  LAUNCH,
  mention,
  openShellAt,
  ROADMAP,
} from './shell-notification-toasts.test-helper';

beforeEach(() => {
  serveLocalBrainBootstrap();
});

afterEach(resetLeaveRequestsForTests);

afterEach(closeShell);

const applied = async () => ({ kind: 'applied' as const });

function ThreadCardInPanel({ threadId, closed }: { threadId: string; closed: boolean }) {
  return (
    <section inert={closed}>
      <CommentOutboxProvider>
        <V1ThreadCard
          thread={documentThread('doc_01m7p56r9wf3jtg6dpvx1et023', threadId, 'A question.')}
          anchorState="attached"
          anchorText={null}
          principalId={null}
          active={useOpenThread() === threadId}
          focused={false}
          cardRef={() => {}}
          onDeleteMessage={applied}
          onStatus={applied}
          onDeleteThread={applied}
        />
      </CommentOutboxProvider>
    </section>
  );
}

function showOpenThread(threadId: string) {
  setBrowserBrainId(ROADMAP.brainId);
  onTestFinished(() => {
    emitOpenThread(null);
    setBrowserBrainId(null);
  });
  const { rerender } = renderWithI18n(<ThreadCardInPanel threadId={threadId} closed={false} />);
  act(() => emitOpenThread(threadId));
  return {
    closePanel: () => rerender(<ThreadCardInPanel threadId={threadId} closed />),
    openPanel: () => rerender(<ThreadCardInPanel threadId={threadId} closed={false} />),
    goToAnotherPage: () => rerender(<p>Another page</p>),
  };
}

function onlyToast(): HTMLElement {
  const toasts = shownNoticeCards();
  expect(toasts).toHaveLength(1);
  const [shown] = toasts;
  if (shown === undefined) throw new Error('no toast');
  return shown;
}

function toastTitle(shown: HTMLElement): string {
  return shown.querySelector('[data-slot="notice-title"]')?.textContent ?? '';
}

test('idle counts and arrivals resume on input even after the clock moves backward', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
    resetPageActivity();
  });
  const { notifications } = await openShellAt('/acme', [], [], 'mounted');
  const requests = () => [notifications.countRequests.length, notifications.listRequests.length];
  const settled = (counts: number, arrivals: number) =>
    vi.waitFor(() => {
      expect(requests()).toEqual([counts, arrivals]);
      expect(queryClient.isFetching()).toBe(0);
    });
  const advanceMinutes = async (minutes: number) => {
    await act(() => vi.advanceTimersByTimeAsync(minutes * 60_000));
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
  };
  await expect.element(page.getByRole('link', { name: 'Roadmap' })).toBeVisible();
  await settled(2, 1);
  await userEvent.keyboard('{Shift}');
  const start = Date.now();
  await advanceMinutes(1);
  await settled(3, 2);

  await advanceMinutes(5);
  const idle = requests();
  await advanceMinutes(3);
  expect(requests()).toEqual(idle);
  await advanceMinutes(2);
  await settled(idle[0] + 1, idle[1] + 1);

  await advanceMinutes(20);
  const paused = requests();
  act(() => emitDocumentsChanged(['notifications']));
  vi.setSystemTime(Date.now() + 23 * 60 * 60_000);
  await advanceMinutes(60);
  expect(requests()).toEqual(paused);
  vi.setSystemTime(start);
  await userEvent.keyboard('{Shift}');
  await settled(paused[0] + 1, paused[1] + 1);
  await advanceMinutes(1);
  await settled(paused[0] + 2, paused[1] + 2);
});

function acmeCounts() {
  return notificationKeys(SETTINGS_API_ACCOUNT.id).unreadCounts(ACME.workspaceId);
}

test('one check brings the toast, the workspace count and the total across workspaces', async () => {
  const { notifications } = await openShellAt('/acme');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  notifications.countRequests.length = 0;
  notifications.listRequests.length = 0;
  notifications.items.push(mention('m-1'), mention('m-2', { workspaceId: DOCS.workspaceId }));
  await act(() => queryClient.refetchQueries({ queryKey: acmeCounts() }));
  expect(queryClient.getQueryData(acmeCounts())).toEqual({ total: 2, workspace: 1 });
  await waitFor(() => expect(shownNoticeCards()).toHaveLength(1));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(notifications.countRequests.map(({ workspaceId }) => workspaceId)).toEqual([
    ACME.workspaceId,
  ]);
  expect(notifications.listRequests).toHaveLength(1);
});

test('a signal during a check starts a new read of the total instead of reusing the older one', async () => {
  const { notifications } = await openShellAt('/acme');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const before = notifications.listRequests.length;
  const held = Promise.withResolvers<void>();
  notifications.holdList = () => held.promise;
  const older = queryClient.refetchQueries({ queryKey: acmeCounts() });
  await waitFor(() => expect(notifications.listRequests).toHaveLength(before + 1));
  notifications.holdList = null;
  notifications.items.push(mention('m-1', { workspaceId: DOCS.workspaceId }));
  act(() => emitDocumentsChanged(['notifications']));
  await waitFor(() => expect(notifications.listRequests).toHaveLength(before + 2));
  await waitFor(() =>
    expect(queryClient.getQueryData(acmeCounts())).toEqual({ total: 1, workspace: 0 }),
  );
  held.resolve();
  await older;
});

test('a signal while the first new notifications read is running asks for the total on its own', async () => {
  const { notifications } = await openShellAt('/acme', [], [], 'mounted');
  const held = Promise.withResolvers<void>();
  notifications.holdList = () => held.promise;
  await waitFor(() => expect(notifications.listRequests).toHaveLength(1));
  await waitFor(() =>
    expect(queryClient.getQueryData(acmeCounts())).toEqual({ total: 0, workspace: 0 }),
  );
  notifications.items.push(mention('m-1', { workspaceId: DOCS.workspaceId }));
  act(() => emitDocumentsChanged(['notifications']));
  await waitFor(() =>
    expect(queryClient.getQueryData(acmeCounts())).toEqual({ total: 1, workspace: 0 }),
  );
  held.resolve();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
});

test('a check that fails before new notifications ever loaded also reads them only twice', async () => {
  const { notifications } = await openShellAt('/acme', [], [], 'mounted');
  notifications.failList = true;
  await waitFor(() => expect(notifications.listRequests).toHaveLength(2), { timeout: 5_000 });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await act(() => queryClient.refetchQueries({ queryKey: acmeCounts() }));
  expect(notifications.listRequests).toHaveLength(4);
});

test('a check that keeps failing reads the new notifications twice, not once per retry of each read', async () => {
  const { notifications } = await openShellAt('/acme');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const before = notifications.listRequests.length;
  notifications.failList = true;
  await act(() => queryClient.refetchQueries({ queryKey: acmeCounts() }));
  expect(notifications.listRequests).toHaveLength(before + 2);
  notifications.failList = false;
  notifications.items.push(mention('m-1'));
  await act(() => queryClient.refetchQueries({ queryKey: acmeCounts() }));
  expect(queryClient.getQueryData(acmeCounts())).toEqual({ total: 1, workspace: 1 });
  await waitFor(() => expect(shownNoticeCards()).toHaveLength(1));
});

test('when only the counted list fails, the retry reads the plain list and the toast still shows', async () => {
  const { notifications } = await openShellAt('/acme');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  notifications.items.push(mention('m-1'));
  const answer = globalThis.fetch;
  let countedLists = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const counted = url.searchParams.get('includeTotalCount') === 'true';
    if (
      url.pathname !== '/v1/me/notifications' ||
      url.searchParams.get('limit') === '0' ||
      !counted
    )
      return answer(input, init);
    countedLists += 1;
    return Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'Try later.' }, { status: 503 });
  };
  try {
    await act(() => queryClient.refetchQueries({ queryKey: acmeCounts() }));
  } finally {
    globalThis.fetch = answer;
  }
  expect(countedLists).toBe(1);
  expect(queryClient.getQueryData(acmeCounts())).toEqual({ total: 1, workspace: 1 });
  await waitFor(() => expect(shownNoticeCards()).toHaveLength(1));
});

test('the counts still load when the new notifications cannot be read', async () => {
  const { notifications } = await openShellAt('/acme');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  notifications.items.push(mention('m-1', { workspaceId: DOCS.workspaceId }));
  const answer = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    return url.pathname === '/v1/me/notifications' && url.searchParams.get('limit') === '100'
      ? Response.json({ items: [{ id: 'unknown' }], nextCursor: null, totalCount: 9 })
      : answer(input, init);
  };
  try {
    await act(() => queryClient.refetchQueries({ queryKey: acmeCounts() }));
  } finally {
    globalThis.fetch = answer;
  }
  expect(queryClient.getQueryData(acmeCounts())).toEqual({ total: 1, workspace: 0 });
});

test('the sidebar resumes its account count even outside a workspace', async () => {
  const { notifications } = await openShellAt('/~/account/profile', [], [], 'mounted');
  await waitFor(() => expect(notifications.countRequests).toHaveLength(1));
  const counts = notificationKeys(SETTINGS_API_ACCOUNT.id).unreadCounts(null);
  await waitFor(() => expect(queryClient.getQueryData(counts)).toEqual({ total: 0, workspace: 0 }));
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
    resetPageActivity();
  });
  vi.setSystemTime(Date.now() + 31 * 60_000);
  act(() => {
    document.dispatchEvent(new WheelEvent('wheel', { deltaY: 20 }));
  });
  await waitFor(() => expect(notifications.countRequests).toHaveLength(2));
});

test("a mention in the open workspace shows one toast in the bell's words, with the brain and Open", async () => {
  const shell = await openShellAt('/acme');

  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await shell.poll(mention('kim'));
  await act(() => vi.advanceTimersByTimeAsync(0));

  const card = page.getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' });
  expect(card.element()).toBeVisible();
  expect(shownNoticeCards()).toHaveLength(1);
  const [shown] = shownNoticeCards();
  if (shown === undefined) throw new Error('no toast');
  expect(toastTitle(shown)).toBe('Alex mentioned you in Q3 plan');
  expect(
    shown
      .querySelector('[data-slot="notice-icon"] [data-testid="inbox-row-kind"]')
      ?.getAttribute('data-kind'),
  ).toBe('mention');
  expect(within(shown).getByText('Roadmap')).toBeTruthy();
  expect(within(shown).getByRole('button', { name: 'Open' })).toBeTruthy();
  expect(shown.textContent).not.toContain('Acme');
  await expectToastExpiresIn(card, 10_000);
});

test('several new notifications fold into one summary toast that keeps counting', async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(mention('kim'), mention('lee', { brainId: LAUNCH.brainId }));
  await waitFor(() => expect(screen.getByText('2 new notifications')).toBeTruthy());
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();

  await shell.poll(mention('sam'));
  await waitFor(() => expect(screen.getByText('3 new notifications')).toBeTruthy());
  onlyToast();
});

test('a summary counts each new notification, including another one on a subject it already shows', async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'), mention('lee', { brainId: LAUNCH.brainId }));
  await waitFor(() => expect(screen.getByText('2 new notifications')).toBeTruthy());

  await shell.poll(
    mention('kim-reply', {
      eventName: 'comment_reply',
      subject: { kind: 'comment_thread', id: threadIdFor('thread-kim') },
    }),
  );

  await waitFor(() => expect(screen.getByText('3 new notifications')).toBeTruthy());
  onlyToast();
});

test('more than a page of new notifications at once shows one summary counting every one collected', async () => {
  const shell = await openShellAt('/acme');
  const thread = (id: string) => ({ kind: 'comment_thread', id }) as const;
  const replies = Array.from({ length: 120 }, (_, index) =>
    mention(`burst-${index}`, {
      eventName: 'comment_reply',
      subject: thread(index % 2 === 0 ? threadIdFor('thread-even') : threadIdFor('thread-odd')),
    }),
  );

  await shell.poll(...replies);

  await waitFor(() => expect(screen.getByText('120 new notifications')).toBeTruthy());
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test('a summary for more than a page of replies on one thread stays a summary, counting on, when one more reply to that thread arrives', async () => {
  const shell = await openShellAt('/acme');
  const thread = { kind: 'comment_thread', id: threadIdFor('thread-burst') } as const;
  const replies = Array.from({ length: 120 }, (_, index) =>
    mention(`burst-${index}`, { eventName: 'comment_reply', subject: thread }),
  );
  await shell.poll(...replies);
  await waitFor(() => expect(screen.getByText('120 new notifications')).toBeTruthy());

  await shell.poll(mention('burst-late', { eventName: 'comment_reply', subject: thread }));

  await waitFor(() => expect(screen.getByText('121 new notifications')).toBeTruthy());
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test('the single and summary notifications both use the neutral popover surface', async () => {
  const sample = document.createElement('div');
  sample.style.backgroundColor = 'var(--popover)';
  document.body.append(sample);
  onTestFinished(() => sample.remove());
  const popoverColor = getComputedStyle(sample).backgroundColor;
  expect(popoverColor).not.toBe('rgba(0, 0, 0, 0)');
  const shell = await openShellAt('/acme');

  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());
  expect(getComputedStyle(onlyToast()).backgroundColor).toBe(popoverColor);

  await shell.poll(mention('lee', { brainId: LAUNCH.brainId }));
  await waitFor(() => expect(screen.getByText('2 new notifications')).toBeTruthy());
  await waitFor(() => expect(getComputedStyle(onlyToast()).backgroundColor).toBe(popoverColor));
});

test('a later notification on the same subject replaces its toast instead of stacking', async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await shell.poll(
    mention('kim-reply', {
      eventName: 'comment_reply',
      subject: { kind: 'comment_thread', id: threadIdFor('thread-kim') },
    }),
  );

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex replied in Q3 plan'));
});

test('Open routes to another brain without reading the mention before its thread is shown', async () => {
  const navigations = recordDocumentNavigations();
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Open' }));

  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/roadmap/'));
  expect(shell.router.state.location.searchStr).toBe(`?thread=${threadIdFor('thread-kim')}`);
  expect(shell.router.state.location.hash).toBe('');
  expect(navigations.urls()).toEqual([]);
  expect(shell.notifications.markReadBodies).toEqual([]);
});

test('Open returns to the mentioned thread after a switch within its workspace', async () => {
  const shell = await openShellAt('/acme/roadmap/');
  await shell.poll(mention('kim'));
  const open = page
    .getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' })
    .getByRole('button', { name: 'Open' });
  await expect.element(open).toBeVisible();

  await act(() =>
    shell.router.navigate({
      to: '/$workspace/$brain/',
      params: { workspace: 'acme', brain: 'launch' },
    }),
  );
  expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/launch/');
  await open.click();
  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/roadmap/'));
  expect(shell.router.state.location.searchStr).toBe(`?thread=${threadIdFor('thread-kim')}`);
  expect(shell.notifications.markReadBodies).toEqual([]);
});

function answerThreadAsDeleted(threadId: string): void {
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(input instanceof Request ? input.url : String(input), location.href)
      .pathname;
    return pathname.endsWith(`/comments/${threadId}`)
      ? Promise.resolve(
          Response.json(
            {
              code: 'NOT_FOUND',
              message: 'Comment thread not found',
              data: { resource: 'comment-thread' },
            },
            { status: 404 },
          ),
        )
      : beneath(input, init);
  });
}

test('Open routes within the brain without reading the mention before its thread is shown', async () => {
  const runnerUrl = location.href;
  history.replaceState(history.state, '', '/acme/roadmap/');
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  const navigations = recordDocumentNavigations();
  act(() => switchBrainScope(brainScopeFromPath('/acme/roadmap/')));
  const shell = await openShellAt('/acme/roadmap/');
  answerThreadAsDeleted(threadIdFor('thread-kim'));
  await waitFor(() => expect(shell.router.state.status).toBe('idle'));
  const before = navigations.all.length;
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());
  const pushed = recordPushedAddresses();

  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Open' }));

  await waitFor(() =>
    expect(pushed).toContain(`/acme/roadmap/?thread=${threadIdFor('thread-kim')}`),
  );
  expect(navigations.urls().slice(before)).toEqual([]);
  expect(shell.router.state.location.pathname).toBe('/acme/roadmap/');
  expect(shell.notifications.markReadBodies).toEqual([]);
});

test.each(['Inbox', 'arrival toast'] as const)(
  '%s keeps an upload and an unread mention when opening is cancelled',
  async (surface) => {
    const path = '/acme/launch/';
    const runnerUrl = location.href;
    history.replaceState(history.state, '', path);
    onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
    act(() => switchBrainScope(brainScopeFromPath(path)));
    const shell = await openShellAt(path);
    await waitFor(() => expect(shell.router.state.status).toBe('idle'));

    const kim = mention('kim');
    const response = Promise.withResolvers<Response>();
    let uploadRequested = false;
    const queue = createCloudUploadQueue({
      sleep: async () => undefined,
      client: testUploadClient(() => {
        uploadRequested = true;
        return response.promise;
      }),
    });
    __resetCloudUploadQueueForTests(queue);
    const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
      parentPath: 'notes.md',
    });
    try {
      await waitFor(() => expect(uploadRequested).toBe(true));

      const openUnreadInbox = async () => {
        await page.getByTestId('notification-bell').click();
        const inbox = page.getByTestId('inbox-popover');
        const unread = inbox.getByRole('switch', { name: 'Unread', exact: true });
        await expect.element(unread).toBeVisible();
        if (unread.element().getAttribute('aria-checked') !== 'true') await unread.click();
        return inbox;
      };
      const mentionName = { name: /^Unread: Alex mentioned you in Q3 plan/ };
      if (surface === 'Inbox') {
        shell.notifications.items.push(kim);
        const inbox = await openUnreadInbox();
        await inbox.getByRole('link', mentionName).click();
      } else {
        await shell.poll(kim);
        await page
          .getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' })
          .getByRole('button', { name: 'Open', exact: true })
          .click();
      }

      const prompt = page.getByTestId('sync-status-leave-request');
      await prompt.getByRole('button', { name: 'Keep uploading' }).click();
      await expect.element(prompt).not.toBeInTheDocument();
      expect(shell.router.state.location.pathname).toBe(path);
      expect(hasPendingCloudUploads()).toBe(true);
      expect(shell.notifications.markReadBodies).toEqual([]);
      const inbox = await openUnreadInbox();
      await expect.element(inbox.getByRole('link', mentionName)).toBeVisible();
    } finally {
      upload.cancel();
      response.resolve(new Response(null, { status: 503 }));
      await upload.settled;
      __resetCloudUploadQueueForTests();
    }
  },
);

test("with an upload running, opening a mention asks in the sync dot's popover with focus on Keep uploading, and Switch and stop uploads goes there", async () => {
  const path = '/acme/launch/';
  const runnerUrl = location.href;
  history.replaceState(history.state, '', path);
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  act(() => switchBrainScope(brainScopeFromPath(path)));
  const shell = await openShellAt(path);
  await waitFor(() => expect(shell.router.state.status).toBe('idle'));

  const kim = mention('kim');
  const response = Promise.withResolvers<Response>();
  let uploadRequested = false;
  const queue = createCloudUploadQueue({
    sleep: async () => undefined,
    client: testUploadClient(() => {
      uploadRequested = true;
      return response.promise;
    }),
  });
  __resetCloudUploadQueueForTests(queue);
  const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentPath: 'notes.md',
  });
  try {
    await waitFor(() => expect(uploadRequested).toBe(true));
    await shell.poll(kim);
    await page
      .getByRole('dialog', { name: 'Alex mentioned you in Q3 plan' })
      .getByRole('button', { name: 'Open', exact: true })
      .click();

    const prompt = page.getByTestId('sync-status-leave-request');
    await expect.element(prompt.getByRole('button', { name: 'Keep uploading' })).toHaveFocus();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await prompt.getByRole('button', { name: 'Switch and stop uploads' }).click();

    await expect.element(prompt).not.toBeInTheDocument();
    await waitFor(() => expect(shell.router.state.location.pathname).toBe('/acme/roadmap/'));
    expect(hasPendingCloudUploads()).toBe(false);
  } finally {
    upload.cancel();
    response.resolve(new Response(null, { status: 503 }));
    await upload.settled;
    __resetCloudUploadQueueForTests();
  }
});

const SHARED_DOCUMENT_ID = '00000000-0000-4000-8000-0000000000f1';

const UNLISTED_BRAIN_ID = '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c6f';

function fileShared(brainId: string = LAUNCH.brainId) {
  return notification({
    id: 'shared-launch-plan',
    workspaceId: ACME.workspaceId,
    brainId,
    subject: { kind: 'document', id: SHARED_DOCUMENT_ID },
    title: 'launch-plan',
  });
}

test('a file shared with you as it arrives toasts with no brain and Open goes to the file', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(0));
  await settled();
  const before = sharedFileReads();
  shell.settings.sharedFilePages = [
    [
      {
        id: SHARED_DOCUMENT_ID,
        brainId: LAUNCH.brainId,
        title: 'launch-plan',
        sharedBy: {
          id: 'user-sharer',
          name: 'Alex',
          image: null,
          email: 'sharer@example.test',
        },
        etag: '"grant_1"',
        sharedAt: '2026-11-03T14:29:52.642Z',
        createdAt: '2026-11-03T14:29:52.642Z',
        workspaceId: ACME.workspaceId,
        workspaceAlias: ACME.alias,
        workspaceName: ACME.name,
        workspaceStanding: 'member' as const,
        url: 'https://example.com/acme/private-plans/~/launch-plan',
      },
    ],
  ];

  await shell.poll(fileShared());

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(sharedFileReads()).toBe(before + 1);
  const shown = onlyToast();
  expect(shown.querySelector('[data-slot="notice-description"]')).toBeNull();
  await userEvent.click(within(shown).getByRole('button', { name: 'Open' }));

  await waitFor(() =>
    expect({
      pathname: shell.router.state.resolvedLocation?.pathname,
      hash: shell.router.state.resolvedLocation?.hash,
    }).toEqual({ pathname: '/acme/private-plans/~/launch-plan', hash: '' }),
  );
});

test('a file shared with you from a brain you cannot list toasts without re-reading your brains', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const brainReads = () =>
    shell.settings.requests.filter((request) => request.operation === 'brains.list').length;
  const brainReadsBefore = brainReads();

  await shell.poll(fileShared(UNLISTED_BRAIN_ID));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
  expect(brainReads()).toBe(brainReadsBefore);
});

test('a file shared with you still toasts without Open when the shared files cannot be read', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  await waitFor(() =>
    expect(
      shell.settings.requests.some((request) => request.operation === 'me.sharedDocuments.list'),
    ).toBe(true),
  );
  shell.settings.failNext('me.sharedDocuments.list', { status: 403 });

  await shell.poll(fileShared());

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test('being added to a brain toasts and Open switches to it', async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(
    notification({
      id: 'added-roadmap',
      workspaceId: ACME.workspaceId,
      subject: { kind: 'brain', id: ROADMAP.brainId },
      title: 'Roadmap',
    }),
  );

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex added you to Roadmap'));
  const shown = onlyToast();
  expect(shown.querySelector('[data-slot="notice-description"]')).toBeNull();
  await userEvent.click(within(shown).getByRole('button', { name: 'Open' }));

  await waitFor(() => expect(shell.router.state.resolvedLocation?.pathname).toBe('/acme/roadmap/'));
});

test("being added to the brain the window shows at a document, Open takes the window to that brain's root", async () => {
  const runnerUrl = location.href;
  history.replaceState(history.state, '', '/acme/roadmap/~/notes');
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  act(() => switchBrainScope(brainScopeFromPath('/acme/roadmap/')));
  const shell = await openShellAt('/acme/roadmap/~/notes');
  await waitFor(() => expect(shell.router.state.status).toBe('idle'));
  expect(shell.router.state.matches.map(({ routeId }) => routeId)).toContain(
    '/$workspace/$brain/_editor',
  );

  await shell.poll(
    notification({
      id: 'added-shown-brain',
      workspaceId: ACME.workspaceId,
      subject: { kind: 'brain', id: ROADMAP.brainId },
      title: 'Roadmap',
    }),
  );
  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex added you to Roadmap'));
  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Open' }));

  await waitFor(() => expect(shell.router.state.location.pathname).toBe('/acme/roadmap/'));
});

test('a brain still missing after one more read shows the toast without Open', async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(mention('kim', { brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c69' }));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex mentioned you in Q3 plan'));
  expect(within(onlyToast()).queryByRole('button', { name: 'Open' })).toBeNull();
});

test("a notification for another workspace shows nothing in this one's frame", async () => {
  const shell = await openShellAt('/acme');

  await shell.poll(mention('docs', { workspaceId: DOCS.workspaceId }), mention('kim'));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex mentioned you in Q3 plan'));
});

test('switching to another workspace dismisses the toast', async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await act(() => shell.router.navigate({ to: '/$workspace', params: { workspace: DOCS.alias } }));

  await waitFor(() => expect(shownNoticeCards()).toHaveLength(0));
});

test("the page's account changing dismisses the toast", async () => {
  onTestFinished(startPageSessionAfresh);
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  act(() => reportBrainAccountChanged());

  await waitFor(() => expect(shownNoticeCards()).toHaveLength(0));
});

test("closing a toast leaves the bell's list open", async () => {
  const shell = await openShellAt('/acme');
  await userEvent.click(await screen.findByTestId('notification-bell'));
  await screen.findByRole('dialog', { name: 'Inbox for Acme' });
  await shell.poll(mention('kim'));
  await waitFor(() => onlyToast());

  await userEvent.click(within(onlyToast()).getByRole('button', { name: 'Close toast' }));

  await waitFor(() => expect(shownNoticeCards()).toHaveLength(0));
  expect(screen.getByRole('dialog', { name: 'Inbox for Acme' })).toBeTruthy();
});

async function settled(): Promise<void> {
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

test('Shared with you rereads when a file shared with you arrives, even from a workspace that is not open', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(0));
  await settled();
  const before = sharedFileReads();
  const launchPlan = {
    id: SHARED_DOCUMENT_ID,
    brainId: LAUNCH.brainId,
    title: 'launch-plan',
    sharedBy: { id: 'user-sharer', name: 'Alex', image: null, email: 'sharer@example.test' },
    etag: '"grant_1"',
    sharedAt: '2026-11-03T14:29:52.642Z',
    createdAt: '2026-11-03T14:29:52.642Z',
    workspaceId: DOCS.workspaceId,
    workspaceAlias: DOCS.alias,
    workspaceName: DOCS.name,
    workspaceStanding: 'member' as const,
    url: 'https://example.com/docs/~/launch-plan',
  };
  shell.settings.sharedFilePages = [[launchPlan]];

  await shell.poll(
    notification({
      id: 'shared-in-docs',
      workspaceId: DOCS.workspaceId,
      brainId: LAUNCH.brainId,
      subject: { kind: 'document', id: SHARED_DOCUMENT_ID },
      title: 'launch-plan',
    }),
  );

  await waitFor(() =>
    expect(
      queryClient
        .getQueriesData({ predicate: ({ queryKey }) => queryKey.includes('shared-files') })
        .map(([, data]) => data),
    ).toEqual([{ items: [{ ...launchPlan, id: SHARED_DOCUMENT_ID }] }]),
  );
  expect(sharedFileReads()).toBe(before + 1);
  await settled();
  expect(shownNoticeCards()).toHaveLength(0);
});

function sharedFilesQuery() {
  return queryClient.getQueryCache().findAll({
    predicate: ({ queryKey }) => queryKey.includes('shared-files'),
  })[0];
}

function whenSharedFilesWillRetry(then: () => void): void {
  const stop = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'failed') return;
    if (!event.query.queryKey.includes('shared-files')) return;
    stop();
    then();
  });
  onTestFinished(stop);
}

async function openShellWithSharedFilesRead() {
  const shell = await openShellAt('/acme', [], [[]]);
  await waitFor(() =>
    expect(
      shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list'),
    ).not.toHaveLength(0),
  );
  await settled();
  return shell;
}

test('a share toast still shows when the Shared with you reread it triggers is paused offline', async () => {
  retryReadsAtOnce();
  const shell = await openShellWithSharedFilesRead();
  onTestFinished(() => onlineManager.setOnline(true));
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  onTestFinished(() => connection.mockRestore());
  shell.settings.failNext('me.sharedDocuments.list', { status: 503 });
  whenSharedFilesWillRetry(() => {
    connection.mockReturnValue(false);
    onlineManager.setOnline(false);
  });

  await shell.poll(fileShared());
  await waitFor(() => expect(sharedFilesQuery()?.state.fetchStatus).toBe('paused'));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
});

test('a share toast waits for a Shared with you reread paused while the window is hidden, and opens the file', async () => {
  retryReadsAtOnce();
  const shell = await openShellWithSharedFilesRead();
  shell.settings.sharedFilePages = [
    [
      {
        id: SHARED_DOCUMENT_ID,
        brainId: LAUNCH.brainId,
        title: 'launch-plan',
        sharedBy: {
          id: 'user-sharer',
          name: 'Alex',
          image: null,
          email: 'sharer@example.test',
        },
        etag: '"grant_1"',
        sharedAt: '2026-11-03T14:29:52.642Z',
        createdAt: '2026-11-03T14:29:52.642Z',
        workspaceId: ACME.workspaceId,
        workspaceAlias: ACME.alias,
        workspaceName: ACME.name,
        workspaceStanding: 'member' as const,
        url: 'https://example.com/acme/private-plans/~/launch-plan',
      },
    ],
  ];
  onTestFinished(() => focusManager.setFocused(undefined));
  shell.settings.failNext('me.sharedDocuments.list', { status: 503 });
  whenSharedFilesWillRetry(() => focusManager.setFocused(false));

  await shell.poll(fileShared());
  await waitFor(() => expect(sharedFilesQuery()?.state.fetchStatus).toBe('paused'));
  focusManager.setFocused(true);

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex shared launch-plan with you'));
  expect(within(onlyToast()).getByRole('button', { name: 'Open' })).toBeTruthy();
});

test('Shared with you reads again when the window regains focus after the list has gone stale', async () => {
  const shell = await openShellWithSharedFilesRead();
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  const before = sharedFileReads();
  const launchPlan = {
    id: SHARED_DOCUMENT_ID,
    brainId: LAUNCH.brainId,
    title: 'launch-plan',
    sharedBy: { id: 'user-sharer', name: 'Alex', image: null, email: 'sharer@example.test' },
    etag: '"grant_1"',
    sharedAt: '2026-11-03T14:29:52.642Z',
    createdAt: '2026-11-03T14:29:52.642Z',
    workspaceId: ACME.workspaceId,
    workspaceAlias: ACME.alias,
    workspaceName: ACME.name,
    workspaceStanding: 'member' as const,
    url: 'https://example.com/acme/private-plans/~/launch-plan',
  };
  shell.settings.sharedFilePages = [[launchPlan]];
  await queryClient.invalidateQueries({
    predicate: ({ queryKey }) => queryKey.includes('shared-files'),
    refetchType: 'none',
  });
  onTestFinished(() => focusManager.setFocused(undefined));

  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });

  await waitFor(() =>
    expect(sharedFilesQuery()?.state.data).toEqual({
      items: [launchPlan],
    }),
  );
  expect(sharedFileReads()).toBe(before + 1);
});

test('Shared with you does not reread on a feed poll with no file shared', async () => {
  const shell = await openShellAt('/acme', [], [[]]);
  const sharedFileReads = () =>
    shell.settings.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list')
      .length;
  await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(0));
  await settled();
  const before = sharedFileReads();

  await shell.poll(mention('kim'));

  await waitFor(() => expect(toastTitle(onlyToast())).toBe('Alex mentioned you in Q3 plan'));
  await settled();
  expect(sharedFileReads()).toBe(before);
});

function openDesktopShellAt(path: string, options: Parameters<typeof renderCloudWebAt>[1]) {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: {
      signalThemeApplied: () => {},
      editor: {
        notifyBackgroundThrottle: () => {},
        notifyViewMenuStateChanged: () => {},
        notifyServerCapabilitiesChanged: () => {},
        notifyActiveTargetChanged: () => {},
      },
    },
  });
  onTestFinished(cleanupCloudWeb);
  const { notifications } = renderCloudWebAt(path, options, undefined, undefined, {
    windowKind: 'main',
  });
  renderWithI18n(<BaseToaster />);
  const readyPlace = async () => {
    await waitFor(() =>
      expect(bridge.requests.reports.at(-1)?.toasts?.workspaceId).toBe(ACME.workspaceId),
    );
    const place = bridge.requests.reports.at(-1)?.toasts;
    if (!place) throw new Error('no workspace');
    await waitFor(() => expect(bridge.listeningForToasts()).toBe(true));
    window.focus();
    expect(document.hasFocus()).toBe(true);
    return place;
  };
  return { bridge, notifications, readyPlace };
}

function recordPushedAddresses(): readonly string[] {
  const pushed: string[] = [];
  const pushState = history.pushState;
  history.pushState = function (data, unused, url) {
    pushed.push(String(url));
    pushState.call(this, data, unused, url);
  };
  onTestFinished(() => {
    history.pushState = pushState;
  });
  return pushed;
}

function showBrainInAddressBar(path: string): void {
  const runnerUrl = location.href;
  history.replaceState(history.state, '', path);
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  act(() => switchBrainScope(brainScopeFromPath(path)));
}

const MENTIONED = 'Alex mentioned you in Q3 plan';
const LAUNCH_MENTION = mention('launch', { brainId: LAUNCH.brainId, title: 'Launch list' });

test.each(['/acme', '/acme/~/settings/members', '/acme/roadmap/'])(
  'desktop at %s receives a mention once and opens it without polling the feed',
  async (path) => {
    const inBrain = path === '/acme/roadmap/';
    if (inBrain) showBrainInAddressBar(path);
    const { bridge, notifications, readyPlace } = openDesktopShellAt(path, {
      workspaces: [ACME],
      brains: [ROADMAP, LAUNCH],
    });
    const place = await readyPlace();
    const batch = { place, items: [mention('desktop')], overflowed: false };
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    try {
      expect(bridge.offerToast(batch)).toBe(false);
    } finally {
      focus.mockRestore();
    }
    for (const elsewhere of [
      { ...place, account: { ...place.account, accountId: 'another' } },
      { ...place, workspaceId: DOCS.workspaceId },
    ])
      expect(bridge.offerToast({ ...batch, place: elsewhere })).toBe(false);
    const notice = page.getByRole('dialog', { name: MENTIONED });
    await expect.element(notice).not.toBeInTheDocument();
    act(() => {
      expect(bridge.offerToast(batch)).toBe(true);
    });
    await expect.element(notice).toBeVisible();
    if (inBrain) answerThreadAsDeleted(threadIdFor('thread-desktop'));
    const pushed = recordPushedAddresses();
    await notice.getByRole('button', { name: 'Open', exact: true }).click();
    const landed = (brainId: string, threadId: string) => ({
      kind: 'notice',
      account: place.account,
      workspaceId: ACME.workspaceId,
      brainId,
      subject: { kind: 'comment_thread', id: threadId },
    });
    if (inBrain) {
      expect(pushed).toContain(`/acme/roadmap/?thread=${threadIdFor('thread-desktop')}`);
      expect(bridge.requests.land).toEqual([]);
      act(() => {
        expect(bridge.offerToast({ ...batch, items: [LAUNCH_MENTION] })).toBe(true);
      });
      await page
        .getByRole('dialog', { name: 'Alex mentioned you in Launch list' })
        .getByRole('button', { name: 'Open', exact: true })
        .click();
      expect(bridge.requests.land).toEqual([landed(LAUNCH.brainId, threadIdFor('thread-launch'))]);
    } else {
      expect(bridge.requests.land).toEqual([
        landed(ROADMAP.brainId, threadIdFor('thread-desktop')),
      ]);
    }
    expect(notifications.listRequests).toEqual([]);
  },
);

test.each([
  ['a member', { workspaces: [ACME], brains: [ROADMAP] }],
  [
    'a guest of the brain',
    { workspaces: [DOCS], brains: [{ ...ROADMAP, guestWorkspace: ACME, role: 'editor' as const }] },
  ],
])('on desktop %s gets a toast, unless its thread is on the screen', async (_reader, options) => {
  showBrainInAddressBar('/acme/roadmap/');
  const { bridge, readyPlace } = openDesktopShellAt('/acme/roadmap/', options);
  const place = await readyPlace();
  const thread = showOpenThread(threadIdFor('thread-open'));
  const notice = page.getByRole('dialog', { name: MENTIONED });
  const offer = () =>
    act(() => {
      expect(bridge.offerToast({ place, items: [mention('open')], overflowed: false })).toBe(true);
    });
  offer();
  await expect.element(notice).not.toBeInTheDocument();
  for (const leave of [thread.closePanel, thread.goToAnotherPage]) {
    act(() => toast.clearAll());
    await expect.element(notice).not.toBeInTheDocument();
    thread.openPanel();
    leave();
    offer();
    await expect.element(notice).toBeVisible();
  }
  answerThreadAsDeleted(threadIdFor('thread-open'));
  const pushed = recordPushedAddresses();
  await notice.getByRole('button', { name: 'Open', exact: true }).click();
  expect(pushed).toContain(`/acme/roadmap/?thread=${threadIdFor('thread-open')}`);
  expect(bridge.requests.land).toEqual([]);

  thread.openPanel();
  act(() => {
    expect(
      bridge.offerToast({
        place,
        items: [mention('open'), mention('other', { title: 'Launch list' })],
        overflowed: false,
      }),
    ).toBe(true);
  });
  await expect
    .element(page.getByRole('dialog', { name: 'Alex mentioned you in Launch list' }))
    .toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
});
