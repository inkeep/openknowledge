import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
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
import { userEvent as browserUserEvent, page } from 'vitest/browser';
import { installShellClients } from '@/cloud-web/shell-data';
import { Button } from '@/components/ui/base-button';
import { queryClient } from '@/lib/data/query-client';
import { hashFromThreadId } from '@/lib/doc-hash';
import { translateTextLikeChrome } from '@/test-utils/browser-translation.test-helper';
import { parkPointerInCorner } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { InboxPanel, type InboxTargetOf } from './InboxPanel';
import { InboxPopover } from './InboxPopover';
import { InboxRow } from './InboxRow';
import { inboxEntries } from './inbox-entries';
import { setInboxUnreadOnly, useInboxUnreadOnly } from './inbox-unread-preference';
import { type InboxScope, notificationKeys, unreadCountOptions } from './notification-queries';
import {
  agentCredit,
  inboxRow,
  installNotificationsApi,
  type NotificationsApiFake,
  personCredit,
  threadIdFor,
  WORKSPACE_ID,
} from './notifications-api.test-helper';
import { connectNotifications } from './notifications-client';

const ACME = 'wsp_01jcx3r7m8e9fq2v5w6yz0acme';
const ROADMAP = '11111111-1111-4111-8111-111111111111';
const HANDBOOK = '22222222-2222-4222-8222-222222222222';
const MINUTE = 60_000;
const MIDDAY = new Date(2026, 5, 15, 12, 0, 0);

const LONG_TITLE =
  'Quarterly planning notes for the platform, design and research teams, including every open question raised during the review';

const BRAINS = [
  {
    brainId: ROADMAP,
    name: 'Roadmap',
    path: '/acme/roadmap/',
  },
  {
    brainId: HANDBOOK,
    name: 'Handbook',
    path: '/acme/handbook/',
  },
];

const linkTarget: InboxTargetOf = (entry) => {
  const brain = BRAINS.find((candidate) => candidate.brainId === entry.brainId);
  if (brain === undefined) return { kind: 'inert' };
  const href =
    entry.subject?.kind === 'comment_thread'
      ? `${brain.path}${hashFromThreadId(entry.subject.id)}`
      : brain.path;
  return { kind: 'link', href, place: brain.name };
};

let api: NotificationsApiFake;

function CountedInboxPanel(props: Omit<ComponentProps<typeof InboxPanel>, 'unread'>) {
  const unread = useQuery(unreadCountOptions(props.source, props.scope.workspaceId)).data ?? null;
  return <InboxPanel {...props} unread={unread} />;
}

function renderInbox(scope: InboxScope = { workspaceId: ACME }) {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <div className="flex justify-end p-2">
        <InboxPopover
          open
          onOpenChange={() => {}}
          label="Inbox for Acme"
          trigger={<Button variant="ghost">Inbox</Button>}
        >
          <CountedInboxPanel
            source={{ accountId: 'account-sam', connect: connectNotifications }}
            scope={scope}
            targetOf={linkTarget}
          />
        </InboxPopover>
      </div>
    </QueryClientProvider>,
  );
}

async function entries(): Promise<HTMLElement[]> {
  return within(await screen.findByTestId('inbox-popover')).findAllByRole('link');
}

function expectNoSidewaysScroll(): void {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
}

describe('the inbox of a workspace', () => {
  beforeAll(() => {
    installShellClients();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(MIDDAY);
    api = installNotificationsApi();
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-long') },
        workspaceId: ACME,
        brainId: ROADMAP,
        title: LONG_TITLE,
        eventName: 'comment_mention',
        count: 3,
        actors: [
          personCredit({ userId: 'user_alexandra_0000000000000000', name: 'Alexandra Montgomery' }),
          agentCredit({ userId: 'user_priya_00000000000000000000', name: 'Priyanka Venkataraman' }),
          personCredit({ userId: 'user_dana_000000000000000000000', name: 'Dana Whitfield' }),
        ],
        latestAt: Date.now() - 2 * MINUTE,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-handbook') },
        workspaceId: ACME,
        brainId: HANDBOOK,
        title: 'Onboarding',
        latestAt: Date.now() - 5 * MINUTE,
      }),
      ...inboxRow({
        subject: { kind: 'workspace', id: ACME },
        workspaceId: ACME,
        brainId: null,
        title: 'Acme',
        eventName: 'membership_added',
        unreadCount: 0,
        latestAt: Date.now() - 3 * 24 * 60 * MINUTE,
      }),
    ];
  });

  afterEach(async () => {
    cleanup();
    setInboxUnreadOnly(false);
    queryClient.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
    await page.viewport(1280, 800);
  });

  describe('the inbox popover in a real browser', () => {
    test('reads top to bottom from the keyboard, with visible focus and Mark as read shown on focus', async () => {
      await page.viewport(1280, 800);
      await parkPointerInCorner(browserUserEvent);
      renderInbox();
      const [longEntry] = await entries();
      if (longEntry === undefined) throw new Error('the list has no entries');
      const popover = screen.getByTestId('inbox-popover');
      const firstMark = within(popover).getAllByRole('button', { name: 'Mark as read' })[0];
      if (firstMark === undefined) throw new Error('the unread entry offers no Mark as read');
      expect(getComputedStyle(firstMark).opacity).toBe('0');

      within(popover).getByRole('switch', { name: 'Unread' }).focus();
      const order: string[] = [];
      for (let step = 0; step < 2; step += 1) {
        await userEvent.tab();
        const active = document.activeElement as HTMLElement | null;
        order.push(active?.getAttribute('aria-label') ?? active?.textContent?.trim() ?? '');
      }
      expect(order[1]).toBe('Mark as read');
      expect(document.activeElement).toBe(firstMark);
      await waitFor(() => expect(getComputedStyle(firstMark).opacity).toBe('1'));
      longEntry.focus();
      expect(getComputedStyle(longEntry).boxShadow).not.toBe('none');

      expect(within(popover).getByRole('heading', { name: 'Today' })).toBeTruthy();
      expect(within(popover).getByRole('heading', { name: 'Earlier' })).toBeTruthy();
      expectNoSidewaysScroll();
    });

    test('shows Mark as read when a row is hovered', async () => {
      await page.viewport(1280, 800);
      await parkPointerInCorner(browserUserEvent);
      renderInbox();
      const [, handbook] = await entries();
      if (handbook === undefined) throw new Error('the list is short');
      const mark = within(handbook.parentElement as HTMLElement).getByRole('button', {
        name: 'Mark as read',
      });
      expect(getComputedStyle(mark).opacity).toBe('0');
      const box = mark.getBoundingClientRect();
      expect(
        document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('a'),
      ).toBe(handbook);
      await page.elementLocator(handbook).hover();
      await waitFor(() => expect(getComputedStyle(mark).opacity).toBe('1'));
    });

    test('fits a phone-width screen without sideways scrolling, with long entries kept to two lines', async () => {
      await page.viewport(375, 740);
      renderInbox();
      await entries();
      const popover = screen.getByTestId('inbox-popover');
      const summary = (await within(popover).findByText(/Quarterly planning notes/)).parentElement;
      if (summary === null) throw new Error('the summary is missing');
      const lineHeight = Number.parseFloat(getComputedStyle(summary).lineHeight);
      expect(summary.scrollHeight).toBeGreaterThan(lineHeight * 2);
      expect(summary.getBoundingClientRect().height).toBeLessThanOrEqual(lineHeight * 2 + 1);
      const box = popover.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(window.innerWidth);
      const unread = within(popover).getByText('Unread');
      expect(unread.getBoundingClientRect().right).toBeLessThanOrEqual(box.right);
      expectNoSidewaysScroll();
    });
  });

  describe('the Unread switch is remembered', () => {
    function unreadSwitch(): HTMLElement {
      return within(screen.getByTestId('inbox-popover')).getByRole('switch', { name: 'Unread' });
    }

    async function shownHrefs(): Promise<(string | null)[]> {
      return (await entries()).map((link) => link.getAttribute('href'));
    }

    beforeEach(() => {
      api.items = api.items.map((item) =>
        item.eventName === 'comment_reply' &&
        item.subject.kind === 'comment_thread' &&
        item.subject.threadId === threadIdFor('t-handbook')
          ? { ...item, readAt: item.updatedAt }
          : item,
      );
    });

    test('reopening the inbox keeps Unread on until it is turned off', async () => {
      const first = renderInbox();
      expect(await shownHrefs()).toHaveLength(2);
      await userEvent.click(unreadSwitch());
      await waitFor(async () =>
        expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
      );
      first.unmount();

      const second = renderInbox();
      await waitFor(async () =>
        expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
      );
      expect(unreadSwitch().getAttribute('aria-checked')).toBe('true');
      await userEvent.click(unreadSwitch());
      await waitFor(async () => expect(await shownHrefs()).toHaveLength(2));
      second.unmount();

      renderInbox();
      await waitFor(async () => expect(await shownHrefs()).toHaveLength(2));
      expect(unreadSwitch().getAttribute('aria-checked')).toBe('false');
    });

    test('still filters for the open inbox when the browser refuses to save it', async () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      renderInbox();
      expect(await shownHrefs()).toHaveLength(2);
      await userEvent.click(unreadSwitch());
      await waitFor(async () =>
        expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
      );
      expect(localStorage.getItem('ok-inbox-unread-only-v1')).toBeNull();
    });

    function reportFromAnotherTab(newValue: string) {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'ok-inbox-unread-only-v1',
          newValue,
          storageArea: localStorage,
        }),
      );
    }

    test('reopens on a choice another tab saved while this inbox was closed', async () => {
      const first = renderInbox();
      expect(await shownHrefs()).toHaveLength(2);
      expect(unreadSwitch().getAttribute('aria-checked')).toBe('false');
      first.unmount();
      localStorage.setItem('ok-inbox-unread-only-v1', 'true');
      reportFromAnotherTab('true');

      renderInbox();
      await waitFor(async () =>
        expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
      );
      expect(unreadSwitch().getAttribute('aria-checked')).toBe('true');
    });

    test('follows a change made in another tab', async () => {
      renderInbox();
      expect(await shownHrefs()).toHaveLength(2);
      localStorage.setItem('ok-inbox-unread-only-v1', 'true');
      reportFromAnotherTab('true');
      await waitFor(async () =>
        expect(await shownHrefs()).toEqual([`/acme/roadmap/#/?thread=${threadIdFor('t-long')}`]),
      );
      expect(unreadSwitch().getAttribute('aria-checked')).toBe('true');
    });

    test('a choice made here outlasts an older one from another tab that is reported after it', () => {
      const { result } = renderHook(useInboxUnreadOnly);
      act(() => setInboxUnreadOnly(true));
      act(() => reportFromAnotherTab('false'));
      expect(result.current).toBe(true);
    });
  });

  describe('rows grouped in the app from single notifications', () => {
    const person = (name: string) =>
      personCredit({ userId: `user_${name.toLowerCase().padEnd(27, '0')}`, name });
    const thread = { kind: 'comment_thread' as const, id: threadIdFor('t-launch') };

    async function rowNames(): Promise<(string | null)[]> {
      return (await entries()).map((link) => link.getAttribute('aria-label'));
    }

    test('shows a thread with one mention and three replies as a replies row and a mentions row', async () => {
      api.items = [
        ...inboxRow({
          subject: thread,
          workspaceId: ACME,
          brainId: ROADMAP,
          title: 'Launch plan',
          eventName: 'comment_reply',
          count: 3,
          unreadCount: 3,
          actors: [person('Sam'), person('Dana'), person('Priya')],
          latestAt: Date.now() - MINUTE,
        }),
        ...inboxRow({
          subject: thread,
          workspaceId: ACME,
          brainId: ROADMAP,
          title: 'Launch plan',
          eventName: 'comment_mention',
          actors: [person('Alex')],
          latestAt: Date.now() - 10 * MINUTE,
        }),
      ];
      renderInbox();

      expect(await rowNames()).toEqual([
        'Unread: Sam, Dana, and Priya replied in Launch plan, Roadmap, 3 updates · 1 minute ago',
        'Unread: Alex mentioned you in Launch plan, Roadmap, 10 minutes ago',
      ]);
      expect(api.listRequests[0]).toEqual(
        expect.objectContaining({ workspaceId: ACME, unread: false, limit: 50, cursor: null }),
      );
    });

    test('two people who share a name are both named, and so is the third person', async () => {
      const alex = person('Alex');
      const otherAlex = personCredit({ userId: 'user_alex_two_00000000000000000', name: 'Alex' });
      api.items = inboxRow({
        subject: thread,
        workspaceId: ACME,
        brainId: ROADMAP,
        title: 'Launch plan',
        count: 4,
        unreadCount: 4,
        actors: [alex, otherAlex, person('Priya'), alex],
        latestAt: Date.now() - MINUTE,
      });
      renderInbox();

      expect(await rowNames()).toEqual([
        'Unread: Alex, Alex, and Priya replied in Launch plan, Roadmap, 4 updates · 1 minute ago',
      ]);
      expect((await entries())[0]?.textContent).toContain(
        'Alex, Alex, and Priya replied in Launch plan',
      );
    });

    test('people without a name are not listed one by one', async () => {
      api.items = inboxRow({
        subject: thread,
        workspaceId: ACME,
        brainId: ROADMAP,
        title: 'Launch plan',
        count: 3,
        unreadCount: 3,
        actors: [
          personCredit({ userId: 'user_gone_one_00000000000000000', name: '' }),
          person('Priya'),
          personCredit({ userId: 'user_gone_two_00000000000000000', name: '' }),
        ],
        latestAt: Date.now() - MINUTE,
      });
      renderInbox();

      expect(await rowNames()).toEqual([
        'Unread: Someone and Priya replied in Launch plan, Roadmap, 3 updates · 1 minute ago',
      ]);
    });

    test('with Unread on, a row counts and names only its unread notifications', async () => {
      api.items = inboxRow({
        subject: thread,
        workspaceId: ACME,
        brainId: ROADMAP,
        title: 'Launch plan',
        count: 3,
        unreadCount: 1,
        actors: [person('Sam'), person('Dana'), person('Priya')],
        latestAt: Date.now() - MINUTE,
      });
      renderInbox();
      expect(await rowNames()).toEqual([
        'Unread: Sam, Dana, and Priya replied in Launch plan, Roadmap, 3 updates · 1 minute ago',
      ]);

      await userEvent.click(
        within(screen.getByTestId('inbox-popover')).getByRole('switch', { name: 'Unread' }),
      );

      await waitFor(async () =>
        expect(await rowNames()).toEqual([
          'Unread: Sam replied in Launch plan, Roadmap, 1 minute ago',
        ]),
      );
    });

    test('with Unread on, reading every row of a first page that has older unread pages offers Load more and never says you are caught up', async () => {
      setInboxUnreadOnly(true);
      api.items = [
        ...inboxRow({
          subject: thread,
          workspaceId: ACME,
          brainId: ROADMAP,
          title: 'Launch plan',
          count: 50,
          unreadCount: 50,
          latestAt: Date.now() - MINUTE,
        }),
        ...inboxRow({
          subject: { kind: 'comment_thread', id: threadIdFor('t-older') },
          workspaceId: ACME,
          brainId: HANDBOOK,
          title: 'Onboarding',
          latestAt: Date.now() - 120 * MINUTE,
        }),
      ];
      const markRead = Promise.withResolvers<void>();
      api.holdMarkRead = () => markRead.promise;
      onTestFinished(() => markRead.resolve());
      renderInbox();
      const popover = await screen.findByTestId('inbox-popover');
      const [launch] = await entries();
      if (launch === undefined) throw new Error('the inbox lists no entries');
      expect(within(popover).getByRole('button', { name: 'Load more' })).toBeTruthy();

      await page.elementLocator(launch).hover();
      await browserUserEvent.click(
        within(launch.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
      );

      await waitFor(() => expect(within(popover).queryAllByRole('link')).toHaveLength(0));
      expect(within(popover).getByRole('button', { name: 'Load more' })).toBeTruthy();
      expect(within(popover).queryByText("You're all caught up!")).toBeNull();
      await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
    });
  });

  test('lists what arrived once the unread number goes up, and asks for nothing while it stays', async () => {
    const countAgain = () =>
      act(() =>
        queryClient.refetchQueries({
          queryKey: notificationKeys('account-sam').unreadCount(ACME),
        }),
      );
    setInboxUnreadOnly(true);
    api.items = [];
    renderInbox();
    await screen.findByText("You're all caught up!");
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const [counted, listed] = [api.countRequests.length, api.listRequests.length];
    await countAgain();
    expect(api.countRequests.length).toBeGreaterThan(counted);
    expect(api.listRequests).toHaveLength(listed);

    api.items = inboxRow({
      subject: { kind: 'workspace', id: ACME },
      workspaceId: ACME,
      brainId: null,
      title: 'Acme',
      eventName: 'invitation_accepted',
      actors: [personCredit({ userId: 'user_dana00000000000000000000000', name: 'Dana' })],
      latestAt: Date.now(),
    });
    await countAgain();
    expect(await screen.findByText('Dana')).toBeVisible();
    expect(screen.queryByText("You're all caught up!")).toBeNull();
    expect(await screen.findByText('1 new notification')).toBeInTheDocument();
    await countAgain();
    expect(api.listRequests).toHaveLength(listed + 1);
  });
});

describe('Load more', () => {
  let client: QueryClient;

  const PAGE = 50;

  function notes(count: number) {
    const newest = Date.now();
    return Array.from({ length: count }, (_, index) =>
      inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor(`thread-${index}`) },
        title: `Note ${index}`,
        latestAt: newest - index * 60_000,
      }),
    ).flat();
  }

  function renderPages(surface: 'page' | 'popover') {
    const panel = (
      <CountedInboxPanel
        source={{ accountId: 'pagination-reader', connect: connectNotifications }}
        scope={{ workspaceId: WORKSPACE_ID }}
        targetOf={(notification) => ({ kind: 'link', href: `#${notification.subject?.id}` })}
      />
    );
    renderWithI18n(
      <QueryClientProvider client={client}>
        {surface === 'page' ? (
          panel
        ) : (
          <InboxPopover open onOpenChange={() => {}} label="Inbox" trigger={<Button>Inbox</Button>}>
            {panel}
          </InboxPopover>
        )}
      </QueryClientProvider>,
    );
  }

  async function startPageLoad() {
    const load = await screen.findByRole('button', { name: 'Load more' });
    const hold = Promise.withResolvers<void>();
    api.holdList = () => hold.promise;
    onTestFinished(() => hold.resolve());
    load.focus();
    await browserUserEvent.keyboard('{Enter}');
    await waitFor(() => expect(api.listRequests).toHaveLength(2));
    return { load, release: hold.resolve };
  }

  function spokenStatus(): string {
    return screen
      .getAllByRole('status')
      .map((region) => region.textContent)
      .join(' ');
  }

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
    api = installNotificationsApi();
    api.items = notes(PAGE + 1);
  });

  afterEach(async () => {
    cleanup();
    await client.cancelQueries();
    client.clear();
    vi.unstubAllGlobals();
  });

  test('the popover keeps focus while loading, ignores duplicate activation and focuses the first new entry on the final page', async () => {
    renderPages('popover');
    const { load, release } = await startPageLoad();
    expect(document.activeElement).toBe(load);
    await browserUserEvent.keyboard('{Enter} ');
    expect(api.listRequests).toHaveLength(2);

    release();

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(PAGE + 1);
    expect(document.activeElement).toBe(links[PAGE]);
    expect(spokenStatus()).not.toContain('Older notifications loaded.');
  });

  test('Load more starts a page request while an unchanged background refresh is pending', async () => {
    renderPages('page');
    const load = await screen.findByRole('button', { name: 'Load more' });
    const hold = Promise.withResolvers<void>();
    api.holdList = () => hold.promise;
    onTestFinished(() => hold.resolve());
    act(() => {
      void client.invalidateQueries();
    });
    await waitFor(() => expect(api.listRequests).toHaveLength(2));
    expect(api.listRequests[1].cursor).toBeNull();
    load.focus();

    await browserUserEvent.keyboard('{Enter}');

    await waitFor(() => expect(api.listRequests).toHaveLength(3));
    expect(api.listRequests[2].cursor).not.toBeNull();
    expect(document.activeElement).toBe(load);
    await browserUserEvent.keyboard('{Enter} ');
    expect(api.listRequests).toHaveLength(3);
    hold.resolve();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    expect(document.activeElement).toBe(screen.getAllByRole('link')[PAGE]);
  });

  test('another page keeps the Load more control and focus available, and says older notifications loaded', async () => {
    api.items = notes(2 * PAGE + 1);
    renderPages('page');
    const { load, release } = await startPageLoad();
    expect(document.activeElement).toBe(load);
    release();

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(2 * PAGE));
    expect(document.activeElement).toBe(load);
    await waitFor(() => expect(spokenStatus()).toContain('Older notifications loaded.'));
  });

  test('the final page does not steal focus when the reader has moved to another entry, and says older notifications loaded', async () => {
    renderPages('page');
    const { release } = await startPageLoad();
    const earlier = screen.getAllByRole('link')[0];
    earlier.focus();
    release();

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(PAGE + 1));
    expect(document.activeElement).toBe(earlier);
    await waitFor(() => expect(spokenStatus()).toContain('Older notifications loaded.'));
  });

  test('a final page whose notifications all fold into rows already shown focuses the inbox heading', async () => {
    renderPages('page');
    const { release } = await startPageLoad();
    api.items = api.items.map((item) =>
      item.subject.kind === 'comment_thread' &&
      item.subject.threadId === threadIdFor(`thread-${PAGE}`)
        ? { ...item, subject: { kind: 'comment_thread', threadId: threadIdFor('thread-0') } }
        : item,
    );
    release();

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Inbox' }));
    await waitFor(() => expect(spokenStatus()).toContain('Older notifications loaded.'));
  });

  test('a page load that a mark-read stops says nothing about older notifications and leaves Load more to try again', async () => {
    renderPages('page');
    const { load } = await startPageLoad();
    const [firstRow] = screen.getAllByRole('link');
    if (firstRow === undefined) throw new Error('the inbox lists no entries');

    await browserUserEvent.hover(firstRow);
    await browserUserEvent.click(
      within(firstRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );

    await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
    await waitFor(() => expect(load.getAttribute('aria-disabled')).toBeNull());
    await act(async () => {});
    expect(spokenStatus()).not.toContain('Older notifications loaded.');
    expect(screen.getAllByRole('link')).toHaveLength(PAGE);
    expect(screen.getByRole('button', { name: 'Load more' })).toBe(load);
  });

  test('the status says only the latest event: a new arrival, then older notifications loaded, then another arrival', async () => {
    renderPages('page');
    await screen.findByRole('button', { name: 'Load more' });
    const arrive = async (label: string, at: number) => {
      api.items = [
        ...inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor(label) }, latestAt: at }),
        ...api.items,
      ];
      await act(() => client.invalidateQueries());
    };

    await arrive('fresh-1', Date.now() + 60_000);
    await waitFor(() => expect(spokenStatus()).toBe('1 new notification'));

    const pageHeld = Promise.withResolvers<void>();
    onTestFinished(() => pageHeld.resolve());
    api.holdList = () => pageHeld.promise;
    const asked = api.listRequests.length;
    screen.getByRole('button', { name: 'Load more' }).focus();
    await browserUserEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(api.listRequests.slice(asked).map(({ cursor }) => cursor !== null)).toEqual([true]),
    );
    const olderPage = new Set([threadIdFor(`thread-${PAGE - 1}`), threadIdFor(`thread-${PAGE}`)]);
    api.items = api.items.map((item) =>
      item.subject.kind === 'comment_thread' && olderPage.has(item.subject.threadId)
        ? { ...item, subject: { kind: 'comment_thread', threadId: threadIdFor('thread-0') } }
        : item,
    );
    pageHeld.resolve();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    await waitFor(() => expect(spokenStatus()).toBe('Older notifications loaded.'));

    await arrive('fresh-2', Date.now() + 120_000);
    await waitFor(() => expect(spokenStatus()).toBe('1 new notification'));
  });

  test('a failed page load leaves focus on Load more so the reader can retry', async () => {
    renderPages('page');
    const { load, release } = await startPageLoad();
    api.failList = true;
    release();

    const failure = await screen.findByRole('alert');
    expect(failure.textContent).toBe("Couldn't load more notifications.");
    expect(document.activeElement).toBe(load);
    expect(within(load).queryByRole('status', { hidden: true })).toBeNull();

    api.failList = false;
    await browserUserEvent.keyboard('{Enter}');

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(PAGE + 1));
    expect(document.activeElement).toBe(screen.getAllByRole('link')[PAGE]);
  });

  test('a notification that arrives after a failed page load is listed once the number goes up', async () => {
    renderPages('page');
    const { release } = await startPageLoad();
    api.failList = true;
    release();
    await screen.findByRole('alert');

    api.failList = false;
    api.items = [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('fresh') },
        latestAt: Date.now() + 60_000,
      }),
      ...api.items,
    ];
    await act(() =>
      client.refetchQueries({
        queryKey: notificationKeys('pagination-reader').unreadCount(WORKSPACE_ID),
      }),
    );

    await waitFor(() =>
      expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', `#${threadIdFor('fresh')}`),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('after the browser translated the page, Load more shows its spinner while the page loads, then loads the page', async () => {
    renderPages('page');
    await screen.findByRole('button', { name: 'Load more' });
    translateTextLikeChrome(document.body);
    const { load, release } = await startPageLoad();

    await waitFor(() =>
      expect(within(load).queryByRole('status', { hidden: true })).not.toBeNull(),
    );
    expect(load.isConnected).toBe(true);
    expect(load.textContent).toBe('Load more');
    release();

    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(PAGE + 1));
  });
});

describe('the picture on an inbox row', () => {
  const PICTURE =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const BROKEN_PICTURE = 'data:image/png;base64,bm90IGEgcGljdHVyZQ==';
  const ALEX = 'user_alex_000000000000000000000';
  const PRIYA = 'user_priya_00000000000000000000';

  function rowAbout(key: string, actor: WriterCredit) {
    const [entry] = inboxEntries(
      inboxRow({ subject: { kind: 'comment_thread', id: key }, actors: [actor] }),
    );
    if (entry === undefined) throw new Error('the row has no notification');
    return entry;
  }

  function showRows(rows: Readonly<Record<string, WriterCredit>>) {
    renderWithI18n(
      <div>
        {Object.entries(rows).map(([key, actor]) => (
          <InboxRow
            key={key}
            entry={rowAbout(key, actor)}
            entryKey={key}
            now={Date.now()}
            target={{ kind: 'inert' }}
            onMarkRead={() => {}}
          />
        ))}
      </div>,
    );
  }

  function row(key: string): HTMLElement {
    const found = document.querySelector<HTMLElement>(`[data-entry-key="${key}"]`);
    if (found === null) throw new Error(`no row ${key}`);
    return found;
  }

  function avatarOf(key: string): HTMLElement {
    const avatar = row(key).querySelector<HTMLElement>('[data-slot="avatar"]');
    if (avatar === null) throw new Error(`no avatar in row ${key}`);
    return avatar;
  }

  function shownPicture(key: string): Promise<HTMLImageElement> {
    return waitFor(() => {
      const picture = avatarOf(key).querySelector('img');
      if (picture === null) throw new Error(`no picture in row ${key} yet`);
      return picture;
    });
  }

  async function brokenPictureFails(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const probe = new Image();
      probe.onerror = () => resolve();
      probe.onload = () => reject(new Error('the broken picture loaded'));
      probe.src = BROKEN_PICTURE;
    });
  }

  test('shows the picture of the person who acted, without a referrer, in place of their initial', async () => {
    showRows({ alex: personCredit({ userId: ALEX, name: 'Alex', image: PICTURE }) });

    const picture = await shownPicture('alex');
    expect(picture.getAttribute('src')).toBe(PICTURE);
    expect(picture.referrerPolicy).toBe('no-referrer');
    expect(avatarOf('alex').textContent).toBe('');
  });

  test('shows the initial of a person who shows no picture, or whose picture fails to load', async () => {
    await brokenPictureFails();
    showRows({
      alex: personCredit({ userId: ALEX, name: 'Alex', image: PICTURE }),
      priya: personCredit({ userId: PRIYA, name: 'Priya' }),
      dana: personCredit({ userId: 'user_dana', name: 'Dana', image: BROKEN_PICTURE }),
    });

    await shownPicture('alex');
    await brokenPictureFails();
    expect(avatarOf('priya').querySelector('img')).toBeNull();
    expect(avatarOf('priya').textContent).toBe('P');
    expect(avatarOf('dana').querySelector('img')).toBeNull();
    expect(avatarOf('dana').textContent).toBe('D');
  });

  test('keeps the agent mark for an agent, not the picture of the person who asked it', async () => {
    showRows({
      alex: personCredit({ userId: ALEX, name: 'Alex', image: PICTURE }),
      agent: agentCredit({ userId: ALEX, name: 'Alex', image: PICTURE }),
    });

    await shownPicture('alex');
    expect(avatarOf('agent').querySelector('img')).toBeNull();
    expect(avatarOf('agent').querySelector('svg title')?.textContent).toBe('Claude icon');
  });
});
