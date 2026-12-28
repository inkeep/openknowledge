import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { InfiniteQueryObserver, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createQueryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { toast } from '@/lib/toast';
import {
  type InboxRead,
  inboxListOptions,
  initialWorkspaceUnreadCount,
  markNotificationsRead,
  NOTIFICATIONS_READ_CHANNEL,
  notificationKeys,
  prefetchInbox,
  unreadCountOptions,
  unreadCountsOptions,
} from './notification-queries';
import {
  BRAIN_ID,
  type InboxRowSpec,
  inboxRow,
  installNotificationsApi,
  notification,
  threadIdFor,
  unreadNotifications,
  WORKSPACE_ID,
} from './notifications-api.test-helper';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function switcher() {
  const location = new URL('https://cloud.example');
  vi.stubGlobal('window', { location });
  vi.stubGlobal('location', location);
  const notifications = installNotificationsApi();
  const api = createPublicApiClient({
    connection: { connectionType: 'browser' },
    origin: location.origin,
    validation: 'full',
  });
  const source = { accountId: 'user_ada', connect: async () => api.me.notifications };
  const client = createQueryClient();
  const summary = unreadCountsOptions(source, WORKSPACE_ID);
  const count = (workspaceId: string) =>
    client.query({
      ...unreadCountOptions(source, workspaceId),
      ...initialWorkspaceUnreadCount(client, source.accountId, WORKSPACE_ID),
    });
  return { client, notifications, source, summary, count };
}

test.each(['workspace', 'filter'])(
  'rejects a speculative answer for the wrong %s',
  async (wrong) => {
    const { client, source } = switcher();
    const filter = { workspaceId: WORKSPACE_ID, unread: true };
    const items = inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('wrong') },
      workspaceId: wrong === 'workspace' ? 'ws_other' : WORKSPACE_ID,
      unreadCount: wrong === 'filter' ? 0 : 1,
    });
    const list = vi.fn(async () => Response.json({ items, nextCursor: null }));
    vi.stubGlobal('fetch', list);
    prefetchInbox(client, source, filter);
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(list).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(notificationKeys(source.accountId).list(filter))).toBeUndefined();
  },
);

test('the switcher needs no other workspace counts after a fresh empty inbox', async () => {
  const { client, notifications, summary, count } = switcher();
  await expect(client.query(summary)).resolves.toEqual({ total: 0, workspace: 0 });
  const requests = notifications.countRequests.length;
  await expect(Promise.all([count('ws_docs'), count('ws_team')])).resolves.toEqual([0, 0]);
  expect(notifications.countRequests).toHaveLength(requests);
});

test.each(['invalidated', 'stale'])(
  'the switcher rechecks a workspace when the empty inbox is %s',
  async (reason) => {
    const { client, notifications, summary, count } = switcher();
    const empty = await client.query(summary);
    if (reason === 'invalidated') await client.invalidateQueries({ queryKey: summary.queryKey });
    else client.setQueryData(summary.queryKey, empty, { updatedAt: 0 });
    notifications.items = unreadNotifications(2, { workspaceId: 'ws_docs' });
    await expect(count('ws_docs')).resolves.toBe(2);
  },
);

test('an invalidated unopened page cannot lower the badge for a newer thread', async () => {
  const { client, notifications, source, summary } = switcher();
  const threadId = threadIdFor('earlier');
  const filter = { workspaceId: WORKSPACE_ID, unread: false };
  notifications.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
  await client.query(summary);
  prefetchInbox(client, source, filter);
  const queryKey = notificationKeys(source.accountId).list(filter);
  await vi.waitFor(() => expect(client.getQueryData(queryKey)).toBeDefined());
  notifications.items = inboxRow({ subject: { kind: 'comment_thread', id: threadIdFor('later') } });
  await client.invalidateQueries({ queryKey });
  let duringRead: number | undefined;
  notifications.holdMarkRead = async () => {
    duringRead = client.getQueryData(summary.queryKey)?.workspace;
  };
  await markNotificationsRead(client, source, { threadId, brainId: BRAIN_ID });
  expect(duringRead).toBe(1);
  client.clear();
});

test('marking the last notification read cannot hide a new arrival in another workspace', async () => {
  const { client, notifications, source, summary, count } = switcher();
  notifications.items = unreadNotifications(1);
  await expect(client.query(summary)).resolves.toEqual({ total: 1, workspace: 1 });
  let projectedTotal: number | undefined;
  let otherCount: number | undefined;
  notifications.holdMarkRead = async () => {
    projectedTotal = client.getQueryData(summary.queryKey)?.total;
    notifications.items.push(...unreadNotifications(1, { workspaceId: 'ws_docs' }));
    otherCount = await count('ws_docs');
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await markNotificationsRead(client, source, { workspaceId: WORKSPACE_ID });
  await vi.advanceTimersByTimeAsync(0);
  expect(projectedTotal).toBe(0);
  expect(otherCount).toBe(1);
});

describe('an open inbox while reads are on their way', () => {
  const OTHER_BRAIN = '98765432-9876-4876-8876-987654321098';
  const MINUTE = 60_000;

  const until = (check: () => void) => vi.waitFor(check, { interval: 1 });

  const threadRow = (label: string, spec: Partial<InboxRowSpec> = {}) =>
    inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor(label) },
      title: label,
      ...spec,
    });

  function openInbox() {
    const { client, notifications: api, source } = switcher();
    const answers: { late: ((unread: boolean) => Promise<void>) | null } = { late: null };
    const server = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await server(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname === '/v1/me/notifications' && url.searchParams.get('limit') !== '0')
        await answers.late?.(url.searchParams.get('unread') === 'true');
      return answer;
    });
    retryReadsAtOnce(client);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    const complaints = vi.spyOn(toast, 'show');
    const listOf = (unread: boolean) =>
      new InfiniteQueryObserver(
        client,
        inboxListOptions(source, { workspaceId: WORKSPACE_ID, unread }),
      );
    const list = listOf(false);
    const count = new QueryObserver(client, {
      ...unreadCountOptions(source, WORKSPACE_ID),
      refetchInterval: false,
    });
    const show = (observer: { subscribe: (listener: () => void) => () => void }) => {
      const stop = observer.subscribe(() => {});
      onTestFinished(() => {
        stop();
        client.clear();
      });
    };
    const rowsOf = (of: typeof list) =>
      of
        .getCurrentResult()
        .data?.entries.map(
          ({ title, eventName, unreadCount }) =>
            `${title}${eventName === 'comment_mention' ? ' (mention)' : ''}: ${unreadCount} unread`,
        );
    const shown = () => ({
      badge: count.getCurrentResult().data,
      rows: rowsOf(list),
      unsure: list.getCurrentResult().data?.unconfirmedReadIds.size,
    });
    const keys = notificationKeys(source.accountId);
    return {
      api,
      answers,
      client,
      list,
      openBadge: () => show(count),
      openList: () => show(list),
      open: () => {
        show(count);
        show(list);
      },
      openUnreadList: () => {
        const unread = listOf(true);
        show(unread);
        return () => rowsOf(unread);
      },
      shown,
      complaints,
      later: (ms = 1) => clock.mockReturnValue(startedAt + ms),
      loaded: () =>
        until(() => {
          expect(shown().rows).toBeDefined();
          expect(shown().badge).toBeDefined();
          expect(client.isFetching()).toBe(0);
        }),
      settled: async () => {
        await until(() => expect(client.isMutating()).toBe(0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        await until(() => expect(client.isFetching()).toBe(0));
      },
      refresh: () => client.invalidateQueries({ queryKey: keys.all }),
      read: (read: InboxRead) => markNotificationsRead(client, source, read),
    };
  }

  function gates(api: ReturnType<typeof openInbox>['api'], count: number) {
    const answers = Array.from({ length: count }, () => Promise.withResolvers<void>());
    api.holdMarkRead = () => answers[api.markReadBodies.length - 1]?.promise ?? Promise.resolve();
    onTestFinished(() => {
      for (const { resolve } of answers) resolve();
    });
    return answers.map(({ resolve }) => resolve);
  }

  const failRefresh = (api: ReturnType<typeof openInbox>['api'], failing: boolean) => {
    api.failList = failing;
    api.failCount = failing;
  };

  test('two reads refresh the list once, after the last one is answered', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = [...threadRow('a', { latestAt: Date.now() - MINUTE }), ...threadRow('b')];
    const ids = api.items.map(({ id }) => id);
    inbox.open();
    await inbox.loaded();
    const [first, second] = gates(api, 2);
    const listed = api.listRequests.length;
    void inbox.read({ notificationIds: [ids[0]] });
    void inbox.read({ notificationIds: [ids[1]] });
    await until(() => expect(api.markReadBodies).toHaveLength(2));
    expect(inbox.shown()).toEqual({ badge: 0, rows: ['a: 0 unread', 'b: 0 unread'], unsure: 0 });

    first();
    await until(() => expect(inbox.client.isMutating()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.listRequests).toHaveLength(listed);
    second();
    await until(() => expect(api.listRequests).toHaveLength(listed + 1));
    await inbox.settled();
    expect(api.listRequests).toHaveLength(listed + 1);
    expect(inbox.complaints).not.toHaveBeenCalled();
  });

  test('a read that fails is undone and one that succeeded beside it is kept, even when the refresh fails', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = [...threadRow('a', { latestAt: Date.now() - MINUTE }), ...threadRow('b')];
    const [a, b] = api.items.map(({ id }) => id);
    inbox.open();
    await inbox.loaded();
    const [answerFirst] = gates(api, 1);
    void inbox.read({ notificationIds: [a] });
    await until(() => expect(api.markReadBodies).toHaveLength(1));
    api.failMarkRead = true;
    await inbox.read({ notificationIds: [b] });
    expect(inbox.complaints).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
    api.failMarkRead = false;
    failRefresh(api, true);
    answerFirst();
    await inbox.settled();
    expect(inbox.shown()).toEqual({ badge: 1, rows: ['a: 0 unread', 'b: 1 unread'], unsure: 0 });
  });

  test('a later read lowers a badge refreshed meanwhile, and the earlier one failing gives back only its own', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = threadRow('earlier', { latestAt: Date.now() - 2 * MINUTE });
    inbox.open();
    await inbox.loaded();
    const [answerEarlier, answerLater] = gates(api, 2);
    void inbox.read({ notificationIds: [api.items[0].id] });
    await until(() => expect(inbox.shown().badge).toBe(0));

    api.items.push(...threadRow('later', { latestAt: Date.now() - MINUTE }));
    await inbox.refresh();
    expect(inbox.shown().badge).toBe(2);
    void inbox.read({ notificationIds: [api.items[1].id] });
    await until(() => expect(inbox.shown().badge).toBe(1));

    answerLater();
    await until(() => expect(inbox.client.isMutating()).toBe(1));
    api.failMarkRead = true;
    failRefresh(api, true);
    answerEarlier();
    await inbox.settled();
    expect(inbox.shown()).toEqual({
      badge: 1,
      rows: ['later: 0 unread', 'earlier: 1 unread'],
      unsure: 0,
    });
  });

  test.each(['is refused', 'covers a reply that became a mention'] as const)(
    'the first hundred stay read, here and in other tabs, when the batch after them %s',
    async (second) => {
      const toldOtherTabs: unknown[] = [];
      const otherTab = new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
      otherTab.onmessage = ({ data }: MessageEvent<unknown>) => toldOtherTabs.push(data);
      onTestFinished(() => otherTab.close());
      const inbox = openInbox();
      const { api } = inbox;
      api.items = threadRow('a', { count: 101, unreadCount: 101 });
      const ids = api.items.map(({ id }) => id);
      inbox.open();
      await inbox.loaded();
      await inbox.list.fetchNextPage();
      await inbox.list.fetchNextPage();
      const [answerFirst, answerSecond] = gates(api, 2);
      const read = inbox.read({ notificationIds: ids });
      await until(() => expect(api.markReadBodies).toHaveLength(1));
      answerFirst();
      await until(() =>
        expect(api.markReadBodies).toEqual([
          { kind: 'notifications', notificationIds: ids.slice(0, 100) },
          { kind: 'notifications', notificationIds: ids.slice(100) },
        ]),
      );
      inbox.later();
      if (second === 'is refused') {
        api.failMarkRead = true;
        failRefresh(api, true);
      } else
        api.items[100] = notification({
          id: ids[100],
          subject: { kind: 'comment_thread', id: threadIdFor('a') },
          eventName: 'comment_mention',
          at: Date.now(),
        });
      answerSecond();
      await read;
      await inbox.settled();
      expect(inbox.shown()).toEqual({
        badge: 1,
        rows:
          second === 'is refused'
            ? ['a: 1 unread']
            : ['Roadmap (mention): 1 unread', 'a: 0 unread'],
        unsure: 0,
      });
      expect(api.items.filter(({ readAt }) => readAt === null).map(({ id }) => id)).toEqual([
        ids[100],
      ]);
      await until(() =>
        expect(toldOtherTabs).toEqual([{ accountId: 'user_ada', tab: expect.any(String) }]),
      );
    },
  );

  test.each([
    { selection: 'one entry', badge: 1 },
    { selection: 'the workspace', badge: 2 },
  ])(
    'when a reply became a mention before $selection was read, the row waits for a refresh before it can be read again',
    async ({ selection, badge }) => {
      const inbox = openInbox();
      const { api } = inbox;
      api.items = threadRow('a', { count: 2, unreadCount: 2 });
      const ids = api.items.map(({ id }) => id);
      inbox.open();
      await inbox.loaded();
      const [answer] = gates(api, 1);
      const read = inbox.read(
        selection === 'one entry' ? { notificationIds: ids } : { workspaceId: WORKSPACE_ID },
      );
      await until(() => expect(inbox.shown().badge).toBe(0));
      inbox.later();
      api.items[1] = notification({
        id: ids[1],
        subject: { kind: 'comment_thread', id: threadIdFor('a') },
        eventName: 'comment_mention',
        title: 'a',
        at: Date.now(),
      });
      failRefresh(api, true);
      answer();
      await read;
      await inbox.settled();
      expect(inbox.shown()).toMatchObject({ badge, rows: ['a: 2 unread'] });
      expect(inbox.shown().unsure).toBeGreaterThan(0);
      expect(inbox.list.getCurrentResult().isRefetchError).toBe(true);
      await inbox.read({ notificationIds: [ids[1]] });
      expect(api.markReadBodies).toHaveLength(1);

      failRefresh(api, false);
      await inbox.refresh();
      expect(inbox.shown()).toEqual({
        badge: 1,
        rows: ['a (mention): 1 unread', 'a: 0 unread'],
        unsure: 0,
      });
      await inbox.read({ notificationIds: [ids[1]] });
      expect(api.markReadBodies).toHaveLength(2);
    },
  );

  test('an Unread list still loading when that happens is asked for again, and its first answer is not shown', async () => {
    const inbox = openInbox();
    const { api, answers } = inbox;
    api.items = [...threadRow('a', { count: 2, unreadCount: 2 }), ...threadRow('b')];
    const ids = api.items.map(({ id }) => id);
    inbox.open();
    await inbox.loaded();
    const [answerFirst, answerOther] = gates(api, 2);
    void inbox.read({ notificationIds: ids.slice(0, 2) });
    await until(() => expect(api.markReadBodies).toHaveLength(1));
    void inbox.read({ notificationIds: ids.slice(2) });
    await until(() => expect(api.markReadBodies).toHaveLength(2));

    const late = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let asked = 0;
    answers.late = (unread) => (unread ? late[asked++]?.promise : undefined) ?? Promise.resolve();
    const unreadRows = inbox.openUnreadList();
    await until(() => expect(asked).toBe(1));
    inbox.later();
    api.items[1] = notification({
      id: ids[1],
      subject: { kind: 'comment_thread', id: threadIdFor('a') },
      eventName: 'comment_mention',
      title: 'a',
      at: Date.now(),
    });
    answerFirst();
    await until(() => expect(asked).toBe(2));
    expect(inbox.client.isMutating()).toBe(1);
    late[0].resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unreadRows()).toBeUndefined();
    late[1].resolve();
    await until(() => expect(unreadRows()).toContain('a (mention): 1 unread'));
    expect(unreadRows()).not.toContain('a: 2 unread');
    answerOther();
    await inbox.settled();
  });

  test('a list opened after a thread read started waits for a refresh when that read missed a new mention', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = [...threadRow('a', { count: 2, unreadCount: 2 }), ...threadRow('b')];
    const ids = api.items.map(({ id }) => id);
    inbox.openBadge();
    await until(() => expect(inbox.shown().badge).toBe(3));
    const [answerThread, answerOther] = gates(api, 2);
    void inbox.read({ threadId: threadIdFor('a'), brainId: BRAIN_ID });
    await until(() => expect(api.markReadBodies).toHaveLength(1));
    void inbox.read({ notificationIds: [ids[2]] });
    await until(() => expect(api.markReadBodies).toHaveLength(2));
    inbox.openList();
    await inbox.loaded();
    expect(inbox.shown()).toMatchObject({ unsure: 0 });
    expect(inbox.shown().rows).toContain('a: 2 unread');

    inbox.later();
    api.items[1] = notification({
      id: ids[1],
      subject: { kind: 'comment_thread', id: threadIdFor('a') },
      eventName: 'comment_mention',
      title: 'a',
      at: Date.now(),
    });
    answerThread();
    await until(() => expect(inbox.shown().unsure).toBeGreaterThan(0));
    expect(inbox.client.isMutating()).toBe(1);
    answerOther();
    await inbox.settled();
    expect(inbox.shown()).toMatchObject({ badge: 1, unsure: 0 });
    expect(inbox.shown().rows).toContain('a (mention): 1 unread');
  });

  test('a read whose answer this build cannot explain may have applied, so the row waits for a refresh', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = threadRow('a');
    inbox.open();
    await inbox.loaded();
    api.failMarkRead = true;
    api.markReadFailureCode = 'A_CODE_THIS_BUILD_DOES_NOT_KNOW';
    failRefresh(api, true);
    await inbox.read({ notificationIds: [api.items[0].id] });
    await inbox.settled();
    expect(inbox.shown().unsure).toBe(1);
  });

  test('a thread the server no longer has is given back in its brain only, beside what arrived meanwhile', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = [...threadRow('a'), ...threadRow('a', { brainId: OTHER_BRAIN })];
    inbox.open();
    await inbox.loaded();
    const [answer] = gates(api, 1);
    const read = inbox.read({ threadId: threadIdFor('a'), brainId: BRAIN_ID });
    await until(() => expect(inbox.shown().badge).toBe(1));
    expect(inbox.shown().rows?.toSorted()).toEqual(['a: 0 unread', 'a: 1 unread']);

    api.items = api.items.filter(({ brainId }) => brainId === OTHER_BRAIN);
    failRefresh(api, true);
    answer();
    await read;
    await inbox.settled();
    expect(inbox.shown()).toMatchObject({ badge: 2, rows: ['a: 1 unread', 'a: 1 unread'] });
    expect(inbox.complaints).not.toHaveBeenCalled();
    expect(api.items[0].readAt).toBeNull();
  });

  test('a list and a badge refreshed while a thread read waits are kept when that read is refused', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = [...threadRow('a'), ...threadRow('a', { brainId: OTHER_BRAIN })];
    inbox.open();
    await inbox.loaded();
    const [answer] = gates(api, 1);
    const read = inbox.read({ threadId: threadIdFor('a'), brainId: BRAIN_ID });
    await until(() => expect(inbox.shown().badge).toBe(1));

    api.items = [
      ...api.items.filter(({ brainId }) => brainId === OTHER_BRAIN),
      ...threadRow('new', { latestAt: Date.now() - MINUTE }),
      ...threadRow('old', { count: 50, unreadCount: 0, latestAt: Date.now() - 8 * MINUTE }),
      ...threadRow('oldest', { unreadCount: 0, latestAt: Date.now() - 70 * MINUTE }),
    ];
    await inbox.refresh();
    await inbox.list.fetchNextPage();
    const refreshed = inbox.shown();
    expect(refreshed).toMatchObject({
      badge: 2,
      rows: ['new: 1 unread', 'a: 1 unread', 'old: 0 unread', 'oldest: 0 unread'],
    });
    failRefresh(api, true);
    answer();
    await read;
    await inbox.settled();
    expect(inbox.shown()).toEqual(refreshed);
  });

  test('Mark all as read keeps the badge clear while the saved read refreshes the inbox', async () => {
    const inbox = openInbox();
    const { api } = inbox;
    api.items = [
      ...threadRow('a', { latestAt: Date.now() - MINUTE }),
      ...threadRow('b', { brainId: OTHER_BRAIN }),
    ];
    inbox.open();
    await inbox.loaded();
    const refresh = Promise.withResolvers<void>();
    onTestFinished(() => refresh.resolve());
    const listed = api.listRequests.length;
    api.holdList = () => refresh.promise;
    api.holdCount = () => refresh.promise;
    await inbox.read({ workspaceId: WORKSPACE_ID });
    await until(() => expect(api.listRequests.length).toBeGreaterThan(listed));
    const cleared = { badge: 0, rows: ['a: 0 unread', 'b: 0 unread'], unsure: 0 };
    expect(inbox.shown()).toEqual(cleared);
    refresh.resolve();
    await inbox.settled();
    expect(inbox.shown()).toEqual(cleared);
  });
});
