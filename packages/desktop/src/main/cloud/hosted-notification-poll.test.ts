import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OkNotificationToast } from '@inkeep/openknowledge-core/desktop-bridge';
import { CloudPlaceRefSchema } from '@inkeep/openknowledge-core/names';
import { type NotificationItem, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import recorded from '../../../../../test-support/fixtures/notification-list-answers.json' with {
  type: 'json',
};
import { createAppWindowRegistry } from '../app-windows/registry.ts';
import {
  MENU_CATALOG_DIR,
  recordingNotificationApi,
} from '../desktop-notifications.test-helper.ts';
import {
  createDesktopNotifications,
  type DesktopNotificationTarget,
  landingTargetOf,
} from '../desktop-notifications.ts';
import { watchDesktopPolling } from '../desktop-polling.ts';
import { createMenuTranslator } from '../main-i18n.ts';
import {
  createHostedNotificationMarkFile,
  createHostedNotificationPoll,
  type HostedNotificationPoll,
} from './hosted-notification-poll.ts';

const english = createMenuTranslator(MENU_CATALOG_DIR, 'en');

const ORIGIN = 'https://ok.example.com';
const WORKSPACE = 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd';
const GLOBEX = 'ws_globex';
const ROADMAP = '11111111-2222-4333-8444-555555555555';
const HANDBOOK = '66666666-7777-4888-9999-000000000000';
const ROADMAP_URL = `${ORIGIN}/brains/${ROADMAP}`;
const HANDBOOK_URL = `${ORIGIN}/brains/${HANDBOOK}`;
const SHARED_FILE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const T0 = Date.UTC(2026, 9, 12, 9, 0, 0);
const MINUTE = 60_000;
const SAM_TOKEN = 'account-token';
const SAM_ACCOUNT = 'user_sam';
const DANA_TOKEN = 'dana-token';
const DANA_ACCOUNT = 'user_dana';

type Actor = Pick<NotificationItem, 'createdBy' | 'actor'>;

interface StoredNotification {
  readonly owner: string;
  item: NotificationItem;
}

interface ListRequest {
  readonly workspaceId: string | null;
  readonly unread: boolean;
  readonly cursor: string | null;
  readonly limit: number;
  readonly includeTotalCount: boolean;
  readonly authorization: string | null;
}

type ValidationResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly unknown[] };

interface ContractProcedure {
  readonly '~orpc': {
    readonly outputSchemas?: readonly {
      readonly '~standard': {
        readonly validate: (value: unknown) => ValidationResult | Promise<ValidationResult>;
      };
    }[];
  };
}

async function asPublished(procedure: ContractProcedure, body: unknown): Promise<Response> {
  const [schema] = procedure['~orpc'].outputSchemas ?? [];
  if (schema === undefined) throw new Error('the procedure declares no output schema');
  const result = await schema['~standard'].validate(body);
  if (result.issues !== undefined)
    throw new Error(`the fake answered outside the contract: ${JSON.stringify(result.issues)}`);
  return Response.json(result.value);
}

function unavailable(): Response {
  return Response.json(
    { code: 'SERVICE_UNAVAILABLE', message: 'Try again later.' },
    { status: 503 },
  );
}

function badRequest(
  issues: readonly { readonly path?: unknown; readonly message: string }[],
): Response {
  return Response.json(
    {
      code: 'BAD_REQUEST',
      message: 'Input validation failed',
      data: {
        issues: issues.map(({ path, message }) => ({ path, message })),
        type: 'urn:openknowledge:error:invalid-request',
      },
    },
    { status: 400 },
  );
}

function groupedListServer(latestAt: number) {
  return async (url: string): Promise<Response> => {
    const target = new URL(url);
    if (target.pathname !== '/v1/me/notifications') return new Response(null, { status: 404 });
    if (target.searchParams.has('includeTotalCount'))
      return badRequest([{ path: [], message: 'Unrecognized key: "includeTotalCount"' }]);
    return Response.json({
      items: [
        {
          workspaceId: WORKSPACE,
          brainId: ROADMAP,
          subject: { kind: 'comment_thread', id: 't-grouped' },
          title: 'Q4 plan',
          type: 'comment.mention',
          addsSeat: false,
          invitedBy: null,
          latestNotificationId: 'evt_grouped:user_sam',
          latestAt,
          latestAtIso: iso(latestAt),
          count: 2,
          unreadCount: 2,
          actors: [ALEX, PRIYA],
        },
      ],
      nextCursor: null,
    });
  };
}

function encodeCursor(item: NotificationItem): string {
  return Buffer.from(JSON.stringify([Date.parse(item.updatedAt), item.id])).toString('base64url');
}

function decodeCursor(cursor: string): readonly [number, string] | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'number' &&
      typeof value[1] === 'string'
      ? [value[0], value[1]]
      : null;
  } catch {
    return null;
  }
}

function newestFirst(left: NotificationItem, right: NotificationItem): number {
  const byTime = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  if (byTime !== 0) return byTime;
  return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
}

function olderThan(item: NotificationItem, [at, id]: readonly [number, string]): boolean {
  const updatedAt = Date.parse(item.updatedAt);
  return updatedAt < at || (updatedAt === at && item.id < id);
}

type Hold = { readonly asked: () => void; readonly released: Promise<void> };

function holding(): { readonly hold: Hold; readonly asked: Promise<void>; release(): void } {
  const asked = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    hold: { asked: asked.resolve, released: released.promise },
    asked: asked.promise,
    release: released.resolve,
  };
}

function notificationsServer() {
  const stored: StoredNotification[] = [];
  const listRequests: ListRequest[] = [];
  const countRequests: ListRequest[] = [];
  const failures: {
    arrivals: number;
    counts: number;
    arrivalsWhen: (() => boolean) | null;
    omitPageTotal?: boolean;
  } = {
    arrivals: 0,
    counts: 0,
    arrivalsWhen: null,
  };
  let heldPage: Hold | null = null;
  const procedures = publicApiContract.me.notifications;
  const [listInput] = procedures.list['~orpc'].inputSchemas ?? [];
  if (listInput === undefined) throw new Error('the list operation declares no input schema');

  const listAnswer = (
    owner: string,
    request: ListRequest,
    after: readonly [number, string] | null,
  ): Promise<Response> => {
    const matching = stored
      .filter(
        (entry) =>
          entry.owner === owner &&
          (request.workspaceId === null || entry.item.workspaceId === request.workspaceId) &&
          (!request.unread || entry.item.readAt === null),
      )
      .map((entry) => entry.item)
      .toSorted(newestFirst);
    const rest = after === null ? matching : matching.filter((item) => olderThan(item, after));
    const items = rest.slice(0, request.limit);
    const last = items.at(-1);
    return asPublished(procedures.list, {
      items,
      nextCursor: rest.length > request.limit && last !== undefined ? encodeCursor(last) : null,
      ...(request.includeTotalCount && (request.limit === 0 || !failures.omitPageTotal)
        ? { totalCount: matching.length }
        : {}),
    });
  };

  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const target = new URL(url);
    const authorization = new Headers(init.headers).get('authorization');
    const owner = authorization?.replace(/^Bearer /, '') ?? '';
    if (target.origin !== ORIGIN) return new Response(null, { status: 404 });
    if (target.pathname === '/v1/me' && owner === SAM_TOKEN) {
      return asPublished(publicApiContract.me.get, {
        id: SAM_ACCOUNT,
        name: 'Sam',
        email: 'sam@example.test',
        image: null,
        imageSource: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        companyDomain: null,
        deactivatedAt: null,
      });
    }
    if (target.pathname === '/v1/me/notifications' && (init.method ?? 'GET') === 'GET') {
      const parsed = await listInput['~standard'].validate(Object.fromEntries(target.searchParams));
      if (parsed.issues !== undefined) return badRequest(parsed.issues);
      const { value } = parsed;
      const request: ListRequest = {
        workspaceId: value.workspaceId ?? null,
        unread: value.unread,
        cursor: value.cursor ?? null,
        limit: value.limit,
        includeTotalCount: value.includeTotalCount,
        authorization,
      };
      const after = request.cursor === null ? null : decodeCursor(request.cursor);
      if (request.cursor !== null && after === null)
        return badRequest([{ path: ['cursor'], message: 'Invalid cursor' }]);
      if (request.limit === 0) {
        countRequests.push(request);
        if (failures.counts > 0) {
          failures.counts -= 1;
          return unavailable();
        }
        return listAnswer(owner, request, after);
      }
      listRequests.push(request);
      if (failures.arrivals > 0) {
        failures.arrivals -= 1;
        return unavailable();
      }
      if (failures.arrivalsWhen?.() === true) return unavailable();
      const answer = await listAnswer(owner, request, after);
      const held = heldPage;
      heldPage = null;
      if (held !== null) {
        held.asked();
        await held.released;
      }
      return answer;
    }
    return new Response(null, { status: 404 });
  };

  return {
    fetch,
    listRequests,
    countRequests,
    failures,
    record(item: NotificationItem, owner: string = SAM_TOKEN) {
      stored.push({ owner, item });
    },
    seed(items: readonly NotificationItem[], owner: string = SAM_TOKEN) {
      for (const item of items) stored.push({ owner, item });
    },
    holdNextPage() {
      const held = holding();
      heldPage = held.hold;
      return { asked: held.asked, release: held.release };
    },
    readThread(threadId: string, at: number) {
      for (const entry of stored)
        if (
          entry.item.subject.kind === 'comment_thread' &&
          entry.item.subject.threadId === threadId
        )
          entry.item = { ...entry.item, readAt: iso(at) };
    },
    upgradeToMention(id: string, at: number, actor: Actor) {
      for (const entry of stored)
        if (entry.item.id === id && entry.item.eventName === 'comment_reply')
          entry.item = {
            ...entry.item,
            eventName: 'comment_mention',
            ...actor,
            updatedAt: iso(at),
            readAt: null,
          };
    },
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function person(userId: string, name: string): Actor {
  return {
    createdBy: { id: userId, name, image: null, email: `${userId}@example.test` },
    actor: null,
  };
}

const ALEX = person('user_alex', 'Alex');
const PRIYA = person('user_priya', 'Priya');
const NORA_ID = 'usr_nora00000000';
const NORA = person(NORA_ID, 'Nora');

interface Placed {
  readonly at: number;
  readonly workspaceId?: string;
  readonly brainId?: string | null;
  readonly title?: string | null;
  readonly actor?: Actor;
}

function placed(id: string, place: Placed) {
  return {
    id,
    workspaceId: place.workspaceId ?? WORKSPACE,
    brainId: place.brainId === undefined ? ROADMAP : place.brainId,
    title: place.title === undefined ? 'Q4 plan' : place.title,
    ...(place.actor ?? ALEX),
    createdAt: iso(place.at),
    updatedAt: iso(place.at),
    readAt: null,
  };
}

const threadIds = new Map<string, string>();

function threadIdFor(label: string): string {
  const known = threadIds.get(label);
  if (known !== undefined) return known;
  const id = `00000000-0000-4000-8000-${(threadIds.size + 1).toString(16).padStart(12, '0')}`;
  threadIds.set(label, id);
  return id;
}

function comment(
  id: string,
  place: Placed & {
    readonly threadId?: string;
    readonly eventName?: 'comment_mention' | 'comment_reply';
  },
): NotificationItem {
  return {
    ...placed(id, place),
    eventName: place.eventName ?? 'comment_mention',
    subject: { kind: 'comment_thread', threadId: threadIdFor(place.threadId ?? 't-1') },
  };
}

function fileShare(id: string, place: Placed): NotificationItem {
  return {
    ...placed(id, place),
    eventName: 'document_shared',
    subject: { kind: 'document', documentId: SHARED_FILE },
  };
}

function addedTo(id: string, place: Placed): NotificationItem {
  const { brainId } = placed(id, place);
  return {
    ...placed(id, place),
    eventName: 'membership_added',
    subject:
      brainId === null
        ? { kind: 'workspace', workspaceId: place.workspaceId ?? WORKSPACE }
        : { kind: 'brain', brainId },
  };
}

const scratch: string[] = [];
const polls: HostedNotificationPoll[] = [];

afterEach(() => {
  for (const poll of polls.splice(0)) poll.stop();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-hosted-notifications-'));
  scratch.push(dir);
  return dir;
}

interface RigState {
  origin: string | null;
  account: 'signed-in' | 'signed-out' | 'unavailable';
  accessToken: string;
  accountId: string | undefined;
  accountKnown: boolean;
  windowInFront: boolean;
  systemIdleMs: number | 'locked';
  random: number;
}

type NotificationsServer = ReturnType<typeof notificationsServer>;

function rig(
  options: {
    readonly markPath?: string;
    readonly server?: NotificationsServer;
    readonly fetch?: NotificationsServer['fetch'];
    readonly clock?: { now: number };
    readonly account?: 'none';
    readonly locked?: boolean;
    readonly platform?: NodeJS.Platform;
  } = {},
) {
  const clock = options.clock ?? { now: T0 };
  const platform = options.platform ?? 'darwin';
  const server = options.server ?? notificationsServer();
  const recorder = recordingNotificationApi();
  const opened: DesktopNotificationTarget[] = [];
  const notifications = createDesktopNotifications({
    platform,
    api: recorder.api,
    translate: () => english,
    open: (target) => opened.push(target),
    log: { info: () => {}, warn: () => {} },
  });
  const badge: number[] = [];
  const reportPollingState = vi.fn();
  const timers = new Map<number, { readonly fn: () => Promise<void>; readonly ms: number }>();
  let nextTimer = 1;
  const state: RigState = {
    origin: ORIGIN,
    account: 'signed-in',
    accessToken: SAM_TOKEN,
    accountId: SAM_ACCOUNT,
    accountKnown: true,
    windowInFront: false,
    systemIdleMs: options.locked ? 'locked' : 0,
    random: 0.5,
  };
  const tokenRequests: Array<{ readonly origin: string; readonly interactive: boolean }> = [];
  const log = { info: vi.fn(), warn: vi.fn() };
  const brainNames: Record<string, string> = {
    [ROADMAP_URL]: 'Roadmap',
    [HANDBOOK_URL]: 'Handbook',
  };
  const powerMonitor = Object.assign(new EventEmitter(), {
    getSystemIdleState: (): 'locked' | 'active' =>
      state.systemIdleMs === 'locked' ? 'locked' : 'active',
    getSystemIdleTime: () => Number(state.systemIdleMs) / 1_000,
  });
  const windows = createAppWindowRegistry();
  let wakeRefresh: Promise<void> | undefined;
  const desktop = watchDesktopPolling({
    platform,
    powerMonitor,
    registry: windows.registry,
    reportPollingState,
    onWake: () => {
      wakeRefresh = poll?.pollNow();
    },
  });
  const toasts: OkNotificationToast[] = [];
  const offer = vi.fn(async (toast: OkNotificationToast) => {
    toasts.push(toast);
    return true;
  });
  const poll = createHostedNotificationPoll({
    account:
      options.account === 'none'
        ? undefined
        : {
            apiToken: async (origin, authOptions) => {
              tokenRequests.push({ origin, interactive: authOptions.interactive });
              if (state.account === 'unavailable') throw new Error('account renewal failed');
              return state.account === 'signed-out'
                ? { kind: 'signed-out' as const }
                : {
                    kind: 'token' as const,
                    token: {
                      accessToken: state.accessToken,
                      expiresAt: clock.now + 3_600_000,
                      clientId: 'ok-desktop',
                      issuer: 'https://cp.example.com/auth',
                      ...(state.accountId === undefined ? {} : { accountId: state.accountId }),
                    },
                  };
            },
          },
    origin: () => state.origin,
    fetch: options.fetch ?? server.fetch,
    marks: createHostedNotificationMarkFile({
      path: options.markPath ?? join(scratchDir(), 'hosted-notification-cursors.json'),
      log,
    }),
    notifications,
    badge: { setUnread: (count) => badge.push(count) },
    accountLeft: (_origin, accountId) =>
      state.accountKnown &&
      (state.account !== 'signed-in' || (state.accountId ?? SAM_ACCOUNT) !== accountId),
    focusedWindow: () =>
      state.windowInFront
        ? {
            place: CloudPlaceRefSchema.parse({
              host: 'cloud',
              account: { server: ORIGIN, accountId: SAM_ACCOUNT },
              workspaceId: WORKSPACE,
            }),
            offer,
          }
        : null,
    pollingState: desktop.sample,
    brainName: (brainUrl) => brainNames[brainUrl] ?? null,
    now: () => clock.now,
    random: () => state.random,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    log,
  });
  if (poll !== null) polls.push(poll);
  const banners = () =>
    recorder.calls.flatMap((call) =>
      call.op === 'create' ? [{ title: call.options.title, body: call.options.body }] : [],
    );
  const pending = () => [...timers.values()].map((timer) => timer.ms);
  const fire = async () => {
    const next = [...timers.entries()][0];
    if (next === undefined) throw new Error('no poll is scheduled');
    const [id, timer] = next;
    clock.now += timer.ms;
    timers.delete(id);
    await timer.fn();
  };
  return {
    poll,
    server,
    clock,
    state,
    recorder,
    opened,
    badge,
    reportPollingState,
    desktop,
    wakeRefresh: () => wakeRefresh,
    powerMonitor,
    windows,
    banners,
    pending,
    fire,
    tokenRequests,
    toasts,
    offer,
    log,
  };
}

async function started(r: ReturnType<typeof rig>): Promise<HostedNotificationPoll> {
  const poll = r.poll;
  if (poll === null) throw new Error('the rig built no poll');
  await poll.start();
  return poll;
}

function openWindow(r: ReturnType<typeof rig>) {
  const send = vi.fn();
  const window = r.windows.add(
    {
      id: 1,
      isDestroyed: () => false,
      webContents: {
        id: 11,
        getURL: () => 'ok-app://localhost/brains/b1',
        isDestroyed: () => false,
        send,
      },
    },
    'main',
    null,
  );
  r.desktop.windowLoaded(window.webContentsId);
  return send;
}

const ARRIVALS_FROM_THE_TOP = {
  workspaceId: null,
  unread: true,
  cursor: null,
  limit: 100,
  includeTotalCount: true,
  authorization: 'Bearer account-token',
} as const satisfies ListRequest;

describe('hosted notification banners from the account poll', () => {
  test('a mention in a brain nobody has open raises one banner that opens the thread there', async () => {
    const r = rig();
    r.server.record(comment('before-launch', { at: T0 - MINUTE }));
    await started(r);
    expect(r.server.listRequests).toEqual([ARRIVALS_FROM_THE_TOP]);
    expect(r.banners()).toEqual([]);

    r.server.record(comment('m-1', { threadId: 't-9', at: T0 + 10_000 }));
    await r.fire();

    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
    expect(r.server.listRequests.at(-1)).toEqual(ARRIVALS_FROM_THE_TOP);
    r.recorder.click(0);
    expect(r.opened).toEqual([
      { kind: 'project', projectKey: ROADMAP_URL, open: { thread: threadIdFor('t-9') } },
    ]);
    expect(r.log.warn).not.toHaveBeenCalled();
  });

  test('clicking a file share opens the shared document in the app', async () => {
    const r = rig();
    await started(r);
    r.server.record(fileShare('file-share', { at: r.clock.now }));
    await r.fire();

    expect(r.banners()).toHaveLength(1);
    r.recorder.click(0);
    expect(
      r.opened.map((target) => (target.kind === 'browser' ? target : landingTargetOf(target))),
    ).toEqual([
      {
        kind: 'notice',
        account: { server: ORIGIN, accountId: SAM_ACCOUNT },
        workspaceId: WORKSPACE,
        brainId: ROADMAP,
        subject: { kind: 'document', id: SHARED_FILE },
      },
    ]);
  });

  test('a file share opens the shared document under the account the poll already knows, even when the account cannot be read', async () => {
    const server = notificationsServer();
    const r = rig({
      server,
      fetch: (url, init) =>
        new URL(url).pathname === '/v1/me'
          ? Promise.resolve(unavailable())
          : server.fetch(url, init),
    });
    await started(r);
    r.server.record(fileShare('file-share', { at: r.clock.now }));
    await r.fire();

    expect(r.banners()).toHaveLength(1);
    r.recorder.click(0);
    expect(
      r.opened.map((target) => (target.kind === 'browser' ? target : landingTargetOf(target))),
    ).toEqual([
      {
        kind: 'notice',
        account: { server: ORIGIN, accountId: SAM_ACCOUNT },
        workspaceId: WORKSPACE,
        brainId: ROADMAP,
        subject: { kind: 'document', id: SHARED_FILE },
      },
    ]);
  });

  test('only notifications made or changed in the last ten minutes raise banners; older ones only count', async () => {
    const r = rig();
    await started(r);
    r.clock.now += 20 * MINUTE;
    const pollsAt = r.clock.now + 45_000;
    r.server.record(comment('stale', { threadId: 't-old', at: pollsAt - 10 * MINUTE - 1 }));
    r.server.record(
      comment('fresh', { threadId: 't-new', title: 'Hiring', at: pollsAt - 10 * MINUTE }),
    );
    await r.fire();

    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Hiring', body: 'Roadmap' }]);
    expect(r.badge.at(-1)).toBe(2);
  });

  test.each([
    [
      'in one workspace',
      WORKSPACE,
      {
        kind: 'landing',
        target: {
          kind: 'notice',
          account: { server: ORIGIN, accountId: SAM_ACCOUNT },
          workspaceId: WORKSPACE,
          brainId: null,
          subject: { kind: 'workspace', id: WORKSPACE },
        },
      },
    ],
    ['from two workspaces', GLOBEX, { kind: 'app' }],
  ])(
    'more than three new threads %s become one summary that brings the app forward',
    async (_from, lastWorkspace, target) => {
      const r = rig();
      await started(r);
      for (const [index, thread] of ['a', 'b', 'c', 'd'].entries())
        r.server.record(
          comment(`n-${thread}`, {
            threadId: thread,
            workspaceId: thread === 'd' ? lastWorkspace : WORKSPACE,
            at: T0 + index * 1_000,
          }),
        );
      r.server.record(
        comment('n-a2', { threadId: 'a', eventName: 'comment_reply', at: T0 + 5_000 }),
      );
      await r.fire();

      expect(r.banners()).toEqual([{ title: '5 new notifications', body: '' }]);
      r.recorder.click(0);
      expect(r.opened).toEqual([target]);
    },
  );

  test('more than a page of new notifications about one thread still becomes one summary banner', async () => {
    const r = rig();
    await started(r);
    for (let index = 0; index < 101; index += 1)
      r.server.record(
        comment(`r-${String(index).padStart(3, '0')}`, {
          eventName: 'comment_reply',
          at: T0 + 1_000 + index,
        }),
      );
    await r.fire();

    expect(r.banners()).toEqual([{ title: '101 new notifications', body: '' }]);
    expect(r.badge).toEqual([0, 101]);
    expect(r.server.listRequests.map((request) => request.includeTotalCount)).toEqual([
      true,
      true,
      false,
    ]);
    expect(r.server.countRequests).toEqual([]);
    await r.fire();
    expect(r.banners()).toHaveLength(1);
  });

  test('three new threads in one poll each get their own banner', async () => {
    const r = rig();
    await started(r);
    for (const [index, title] of ['Alpha', 'Beta', 'Gamma'].entries())
      r.server.record(comment(`n-${index}`, { threadId: title, title, at: T0 + index * 1_000 }));
    await r.fire();

    expect(r.banners().map((banner) => banner.title)).toEqual([
      'Alex mentioned you in Alpha',
      'Alex mentioned you in Beta',
      'Alex mentioned you in Gamma',
    ]);
  });

  test('several notifications about one thread in one poll raise a single banner, a mention first', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('m-1', { at: T0 + 1_000 }));
    r.server.record(comment('r-1', { eventName: 'comment_reply', actor: PRIYA, at: T0 + 2_000 }));
    r.server.record(
      comment('r-2', {
        threadId: 't-2',
        title: 'Hiring',
        eventName: 'comment_reply',
        at: T0 + 3_000,
      }),
    );
    r.server.record(
      comment('r-3', {
        threadId: 't-2',
        title: 'Hiring',
        eventName: 'comment_reply',
        actor: PRIYA,
        at: T0 + 4_000,
      }),
    );
    await r.fire();

    expect(r.banners().map((banner) => banner.title)).toEqual([
      'Alex mentioned you in Q4 plan',
      'Priya replied in Hiring',
    ]);
  });

  test('a reply that an edit turns into a mention raises a banner once more, then not again', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('r-1', { eventName: 'comment_reply', actor: PRIYA, at: T0 + 1_000 }));
    await r.fire();
    expect(r.banners()).toEqual([{ title: 'Priya replied in Q4 plan', body: 'Roadmap' }]);

    r.clock.now += 20 * MINUTE;
    r.server.upgradeToMention('r-1', r.clock.now, PRIYA);
    await r.fire();
    await r.fire();

    expect(r.banners()).toEqual([
      { title: 'Priya replied in Q4 plan', body: 'Roadmap' },
      { title: 'Priya mentioned you in Q4 plan', body: 'Roadmap' },
    ]);
  });

  test('a window in front shows the notices of every brain in its workspace instead of the system', async () => {
    const r = rig();
    await started(r);
    r.state.windowInFront = true;
    r.server.record(comment('in-roadmap', { at: T0 + 1_000 }));
    r.server.record(
      comment('in-handbook', {
        brainId: HANDBOOK,
        threadId: 'h-1',
        title: 'Onboarding',
        at: T0 + 2_000,
      }),
    );
    await r.fire();

    expect(r.toasts.map(({ items }) => items.map((item) => item.id))).toEqual([
      ['in-handbook', 'in-roadmap'],
    ]);
    expect(r.banners()).toEqual([]);
    expect(r.badge.at(-1)).toBe(2);
  });

  test('a burst reaches the window in front together and stays delivered after relaunch', async () => {
    const markPath = join(scratchDir(), 'marks.json');
    const r = rig({ markPath });
    const poll = await started(r);
    r.state.windowInFront = true;
    r.clock.now += 60 * MINUTE;
    r.server.record(comment('from-before-sleep', { at: T0 + 500 }));
    for (let index = 0; index < 5; index++)
      r.server.record(
        comment(`m-${index}`, { threadId: `thread-${index}`, at: r.clock.now + 1000 + index }),
      );
    await r.fire();
    expect(r.toasts.map((toast) => toast.items.length)).toEqual([5]);
    expect(r.banners()).toEqual([]);
    poll.stop();
    const next = rig({ markPath, server: r.server, clock: r.clock });
    await started(next);
    expect(next.banners()).toEqual([]);
  });

  test('when the window loses focus before showing a toast, the system shows it once', async () => {
    const r = rig();
    await started(r);
    r.state.windowInFront = true;
    r.offer.mockResolvedValue(false);
    r.server.record(comment('missed', { at: T0 + 1000 }));
    await r.fire();
    await r.fire();
    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
  });

  test('a change of account during the feed read leaves the old arrival for that account', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('old', { at: T0 + 1000 }));
    const held = r.server.holdNextPage();
    const pending = r.fire();
    await held.asked;
    r.state.accountId = DANA_ACCOUNT;
    held.release();
    await pending;
    expect(r.banners()).toEqual([]);
    expect(r.badge).toEqual([0]);
    r.state.accountId = SAM_ACCOUNT;
    await r.fire();
    expect(r.banners()).toHaveLength(1);
  });

  test('a window in front gets shares, replies and brain invitations of its own workspace only', async () => {
    const r = rig();
    await started(r);
    r.state.windowInFront = true;
    r.server.record(fileShare('share', { at: T0 + 1000 }));
    r.server.record(comment('reply', { at: T0 + 2000, eventName: 'comment_reply' }));
    r.server.record(addedTo('brain', { at: T0 + 3000 }));
    r.server.record(addedTo('workspace', { at: T0 + 4000, brainId: null }));
    r.server.record(comment('elsewhere', { at: T0 + 5000, workspaceId: GLOBEX }));
    await r.fire();
    expect(r.toasts.map(({ items }) => items.map((item) => item.id))).toEqual([
      ['brain', 'reply', 'share'],
    ]);
    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
  });

  test('while the account cannot be read, notices and the count go on as before', async () => {
    const r = rig();
    await started(r);
    r.state.windowInFront = true;
    r.state.accountKnown = false;
    r.server.record(comment('here', { at: T0 + 1000 }));
    r.server.record(comment('elsewhere', { at: T0 + 2000, workspaceId: GLOBEX }));
    await r.fire();
    expect(r.toasts.map(({ items }) => items.map((item) => item.id))).toEqual([['here']]);
    expect(r.banners()).toHaveLength(1);
    expect(r.badge.at(-1)).toBe(2);
    await r.fire();
    expect(r.toasts).toHaveLength(1);
    expect(r.banners()).toHaveLength(1);
  });

  test('quitting while a window is asked brings every notice of that round after relaunch', async () => {
    const markPath = join(scratchDir(), 'marks.json');
    const r = rig({ markPath });
    const poll = await started(r);
    r.state.windowInFront = true;
    r.server.record(comment('here', { at: T0 + 1000 }));
    r.server.record(
      comment('elsewhere', { threadId: 'thread-elsewhere', at: T0 + 2000, workspaceId: GLOBEX }),
    );
    r.offer.mockImplementationOnce(async () => {
      poll.stop();
      return false;
    });
    await r.fire();
    expect(r.banners()).toEqual([]);
    const next = rig({ markPath, server: r.server, clock: r.clock });
    await started(next);
    expect(next.banners()).toHaveLength(2);
  });

  test('a notice the system refuses to take does not bring its round back', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('first', { at: T0 + 1000 }));
    r.server.record(comment('second', { at: T0 + 2000 }));
    const create = vi.spyOn(r.recorder.api, 'create').mockImplementation(() => {
      throw new Error('no notification service');
    });
    await r.fire();
    expect(create).toHaveBeenCalled();
    expect(r.badge.at(-1)).toBe(2);
    create.mockRestore();
    await r.fire();
    expect(r.banners()).toEqual([]);
  });

  test('signing out while a window is asked brings the notice once after signing in again', async () => {
    const r = rig();
    await started(r);
    r.state.windowInFront = true;
    r.server.record(comment('missed', { at: T0 + 1000 }));
    r.offer.mockImplementationOnce(async () => {
      r.state.account = 'signed-out';
      return false;
    });
    await r.fire();
    expect(r.banners()).toEqual([]);
    expect(r.badge).toEqual([0]);
    r.state.account = 'signed-in';
    await r.fire();
    await r.fire();
    expect(r.toasts.map(({ items }) => items.map((item) => item.id))).toEqual([['missed']]);
    expect(r.banners()).toEqual([]);
    expect(r.badge.at(-1)).toBe(1);
  });

  test('a title another member wrote with line breaks and direction controls is escaped in the banner', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('odd', { title: 'Q4\nplan \u202egpj.exe', at: T0 + 1_000 }));
    await r.fire();

    expect(r.banners()).toEqual([
      { title: 'Alex mentioned you in Q4\\u000aplan \\u202egpj.exe', body: 'Roadmap' },
    ]);
  });

  test('being added to a brain raises a banner that opens that brain', async () => {
    const r = rig();
    await started(r);
    r.server.record(
      addedTo('added-brain', { brainId: HANDBOOK, title: 'Handbook', at: T0 + 1_000 }),
    );
    await r.fire();

    expect(r.banners()).toEqual([{ title: 'Alex added you to Handbook', body: '' }]);
    r.recorder.click(0);
    expect(r.opened).toEqual([{ kind: 'project', projectKey: HANDBOOK_URL, open: null }]);
  });

  test('being added to a brain whose name was not recorded says a brain', async () => {
    const r = rig();
    await started(r);
    r.server.record(addedTo('added-brain', { brainId: HANDBOOK, title: null, at: T0 + 1_000 }));
    await r.fire();

    expect(r.banners()).toEqual([{ title: 'Alex added you to a brain', body: '' }]);
    r.recorder.click(0);
    expect(r.opened).toEqual([{ kind: 'project', projectKey: HANDBOOK_URL, open: null }]);
  });

  test('an invite, an accepted invite, a join or a new workspace only counts, while a mention among them raises its banner', async () => {
    const r = rig();
    await started(r);
    r.server.record({
      ...placed('invited', { brainId: null, title: null, at: T0 + 1_000 }),
      eventName: 'invitation_sent',
      subject: { kind: 'invitation', invitationId: 'inv-1' },
    });
    r.server.record({
      ...placed('accepted', {
        brainId: null,
        title: 'nora@acme.test',
        actor: NORA,
        at: T0 + 2_000,
      }),
      eventName: 'invitation_accepted',
      subject: { kind: 'invitation', invitationId: 'inv-2' },
    });
    r.server.record({
      ...placed('joined', { brainId: null, title: null, actor: NORA, at: T0 + 3_000 }),
      eventName: 'membership_joined',
      subject: { kind: 'member', userId: NORA_ID },
    });
    r.server.record(addedTo('added-workspace', { brainId: null, title: 'Acme', at: T0 + 4_000 }));
    r.server.record(comment('mention', { at: T0 + 5_000 }));
    await r.fire();

    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
    expect(r.badge.at(-1)).toBe(5);
  });

  test('a notification type this build does not know raises nothing, while a known one beside it still does', async () => {
    const server = notificationsServer();
    let newer = false;
    const reaction = {
      ...placed('reaction-1', { at: T0 + 1_000 }),
      eventName: 'comment_reaction',
      subject: { kind: 'comment_thread', threadId: threadIdFor('t-reaction') },
    };
    const fromNewerServer = async (url: string, init: RequestInit): Promise<Response> => {
      const answer = await server.fetch(url, init);
      const target = new URL(url);
      if (!newer || target.pathname !== '/v1/me/notifications' || !answer.ok) return answer;
      const body = (await answer.json()) as { readonly items: readonly unknown[] };
      const items = target.searchParams.get('limit') === '0' ? [] : [reaction];
      return Response.json({ ...body, items: [...body.items, ...items] });
    };
    const r = rig({ server, fetch: fromNewerServer });
    await started(r);
    newer = true;
    r.server.record(comment('mention-1', { at: T0 + 2_000 }));
    await r.fire();

    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
  });

  test('a person is named by their name, and an agent by its own name as theirs', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('person-1', { threadId: 't-1', actor: ALEX, at: T0 + 1_000 }));
    r.server.record(
      comment('agent-1', {
        threadId: 't-2',
        title: 'Hiring',
        actor: { ...PRIYA, actor: { name: 'Claude' } },
        at: T0 + 2_000,
      }),
    );
    r.server.record(
      comment('orphan-agent-1', {
        threadId: 't-3',
        title: 'Budget',
        actor: { createdBy: null, actor: { name: 'Agent' } },
        at: T0 + 3_000,
      }),
    );
    await r.fire();

    expect(r.banners()).toEqual([
      { title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' },
      { title: "Priya's Claude mentioned you in Hiring", body: 'Roadmap' },
      { title: 'An agent mentioned you in Budget', body: 'Roadmap' },
    ]);
  });
});

describe('polling cadence', () => {
  test('the next poll comes 30 to 60 seconds later, spread at random, including after a failure', async () => {
    const r = rig();
    r.state.random = 0;
    await started(r);
    expect(r.pending()).toEqual([30_000]);

    r.state.random = 0.999_99;
    r.server.failures.arrivals = 1;
    r.server.failures.counts = 1;
    await r.fire();
    expect(r.pending()).toEqual([59_999]);

    r.state.random = 0.5;
    await r.fire();
    expect(r.pending()).toEqual([45_000]);
  });

  test('polling slows after five idle minutes, stops after thirty and resumes on system activity', async () => {
    const r = rig();
    r.state.random = 0;
    await started(r);

    r.state.systemIdleMs = 5 * MINUTE;
    for (let tick = 0; tick < 9; tick++) await r.fire();
    expect(r.reportPollingState).toHaveBeenLastCalledWith('slow');
    expect(r.tokenRequests).toHaveLength(1);
    r.state.systemIdleMs = 30 * MINUTE - 1;
    await r.fire();
    expect(r.server.listRequests).toHaveLength(2);

    r.state.systemIdleMs = 30 * MINUTE;
    r.clock.now += 8 * 60 * MINUTE;
    await r.fire();
    expect(r.reportPollingState).toHaveBeenLastCalledWith('paused');
    expect(r.tokenRequests).toHaveLength(2);

    r.state.systemIdleMs = 0;
    r.server.record(comment('m-1', { at: r.clock.now }));
    await r.fire();
    expect(r.reportPollingState).toHaveBeenLastCalledWith('active');
    expect(r.server.listRequests).toHaveLength(3);
    expect(r.banners()).toHaveLength(1);
    expect(r.badge).toEqual([0, 0, 1]);
  });

  test('a locked screen skips even a wake refresh until unlock', async () => {
    const r = rig();
    const send = openWindow(r);
    r.state.systemIdleMs = 'locked';
    const poll = await started(r);
    expect(send).toHaveBeenLastCalledWith('ok:screen-lock', true);
    await r.fire();
    r.powerMonitor.emit('resume');
    await r.wakeRefresh();
    expect(send).toHaveBeenLastCalledWith('ok:screen-lock', true);
    expect(r.tokenRequests).toEqual([]);

    r.state.systemIdleMs = 0;
    await poll.pollNow();
    expect(r.server.listRequests).toHaveLength(1);
    expect(r.pending()).toHaveLength(1);
  });

  test('a device-only window receives the initial lock and each change without a notification poll', () => {
    const r = rig({ account: 'none', locked: true });
    expect(r.poll).toBeNull();
    expect(r.desktop.isLocked()).toBe(true);
    const send = openWindow(r);
    r.state.systemIdleMs = 0;
    r.powerMonitor.emit('unlock-screen');
    r.powerMonitor.emit('lock-screen');
    expect(send.mock.calls).toEqual([
      ['ok:screen-lock', true],
      ['ok:screen-lock', false],
      ['ok:screen-lock', true],
    ]);
  });

  test('a device-only Linux window detects unlock after a locked startup or resume without an unlock event', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const r = rig({ platform: 'linux', account: 'none', locked: true });
    const send = openWindow(r);
    r.state.systemIdleMs = 0;
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenLastCalledWith('ok:screen-lock', false);
    expect(r.desktop.isLocked()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    r.state.systemIdleMs = 'locked';
    r.powerMonitor.emit('resume');
    r.powerMonitor.emit('resume');
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenLastCalledWith('ok:screen-lock', true);
    expect(vi.getTimerCount()).toBe(1);
    r.state.systemIdleMs = 0;
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenLastCalledWith('ok:screen-lock', false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('checking for a Linux unlock leaves the next Cloud notification read on its existing timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const r = rig({ platform: 'linux', locked: true });
    await started(r);
    r.state.systemIdleMs = 0;
    vi.advanceTimersByTime(5_000);
    expect(r.desktop.isLocked()).toBe(false);
    expect(r.tokenRequests).toEqual([]);
    await r.fire();
    expect(r.tokenRequests).toHaveLength(1);
  });

  test.each(['unlock-screen', 'resume'])(
    '%s reaches a window and the host before a pending notification read finishes',
    async (event) => {
      const r = rig();
      await started(r);
      const send = openWindow(r);
      const held = r.server.holdNextPage();
      const polling = r.fire();
      await held.asked;
      try {
        r.powerMonitor.emit('lock-screen');
        expect(send).toHaveBeenLastCalledWith('ok:screen-lock', true);
        expect(r.reportPollingState).toHaveBeenLastCalledWith('paused');
        r.powerMonitor.emit(event);
        expect(send).toHaveBeenLastCalledWith('ok:screen-lock', false);
        expect(r.reportPollingState).toHaveBeenLastCalledWith('active');
        expect(r.tokenRequests).toHaveLength(2);
      } finally {
        held.release();
        await Promise.all([polling, r.wakeRefresh()]);
      }
      expect(r.tokenRequests).toHaveLength(3);
    },
  );

  test('setting the clock back does not stall the next active poll', async () => {
    const r = rig();
    await started(r);
    r.clock.now -= 60 * MINUTE;
    await r.fire();
    expect(r.server.listRequests).toHaveLength(2);
  });

  test('a failed poll keeps its mark, so the next poll still raises the banner', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('m-1', { at: T0 + 5_000 }));
    r.server.failures.arrivals = 2;
    await r.fire();
    expect(r.banners()).toEqual([]);
    expect(r.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'hosted-notifications.poll-failed',
        stage: 'arrivals',
        code: 'SERVICE_UNAVAILABLE',
      }),
      'hosted notification poll failed',
    );

    await r.fire();
    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
    expect(r.server.listRequests).toEqual([
      ARRIVALS_FROM_THE_TOP,
      ARRIVALS_FROM_THE_TOP,
      { ...ARRIVALS_FROM_THE_TOP, includeTotalCount: false },
      ARRIVALS_FROM_THE_TOP,
    ]);
  });

  test('a poll cut short partway through a burst shows nothing, and the next poll sums up the whole burst once', async () => {
    const r = rig();
    await started(r);
    for (let index = 0; index < 120; index += 1)
      r.server.record(
        comment(`burst-${String(index).padStart(3, '0')}`, {
          threadId: `t-${index}`,
          at: T0 + 1_000 + index,
        }),
      );
    let requests = 0;
    r.server.failures.arrivalsWhen = () => {
      requests += 1;
      return requests === 2;
    };
    await r.fire();

    expect(r.banners()).toEqual([]);
    expect(r.badge.at(-1)).toBe(120);
    expect(r.server.countRequests).toEqual([]);
    r.server.failures.arrivalsWhen = null;
    await r.fire();
    await r.fire();
    expect(r.banners()).toEqual([{ title: '120 new notifications', body: '' }]);
  });

  test('stopping the poll cancels the next one', async () => {
    const r = rig();
    const poll = await started(r);
    expect(r.pending()).toHaveLength(1);
    poll.stop();
    expect(r.pending()).toEqual([]);
    await poll.pollNow();
    expect(r.server.listRequests).toHaveLength(1);
  });

  test('stopping while a refresh waits behind a poll ends the refresh and shows nothing more', async () => {
    const r = rig();
    r.server.record(comment('m-1', { at: T0 - MINUTE }));
    const poll = await started(r);
    const held = r.server.holdNextPage();
    const polling = r.fire();
    await held.asked;
    const refreshed = poll.pollNow();
    poll.stop();
    r.server.readThread(threadIdFor('t-1'), r.clock.now);
    held.release();
    await Promise.all([polling, refreshed]);

    expect(r.badge).toEqual([1]);
    expect(r.server.listRequests).toHaveLength(2);
    expect(r.server.countRequests).toEqual([]);
    expect(r.pending()).toEqual([]);
  });

  test('the log names each change in what the poll could reach, once per change', async () => {
    const r = rig();
    r.state.account = 'signed-out';
    await started(r);
    await r.fire();
    r.state.account = 'signed-in';
    await r.fire();
    await r.fire();
    r.server.failures.arrivals = 1;
    r.server.failures.counts = 1;
    await r.fire();
    await r.fire();
    r.state.origin = null;
    await r.fire();

    const changes = r.log.info.mock.calls.flatMap(([record]) =>
      record.event === 'hosted-notifications.poll-outcome-changed'
        ? [[record.from, record.to]]
        : [],
    );
    expect(changes).toEqual([
      [null, 'signed-out'],
      ['signed-out', 'counted'],
      ['counted', 'count-unavailable'],
      ['count-unavailable', 'counted'],
      ['counted', 'no-origin'],
    ]);
  });

  test('a build without a cloud account has no poll', () => {
    const r = rig({ account: 'none' });
    expect(r.poll).toBeNull();
    expect(r.server.listRequests).toEqual([]);
  });
});

describe('where polling resumes', () => {
  test('the mark reached is kept across quits, so a relaunch carries on from it', async () => {
    const markPath = join(scratchDir(), 'hosted-notification-cursors.json');
    const clock = { now: T0 };
    const server = notificationsServer();
    const first = rig({ markPath, clock, server });
    await started(first);
    server.record(comment('m-1', { at: clock.now + 1_000 }));
    await first.fire();
    expect(first.banners()).toHaveLength(1);
    first.poll?.stop();

    clock.now += 5 * MINUTE;
    server.record(comment('m-2', { threadId: 't-2', title: 'Hiring', at: clock.now - MINUTE }));
    const second = rig({ markPath, clock, server });
    await started(second);

    expect(second.banners()).toEqual([{ title: 'Alex mentioned you in Hiring', body: 'Roadmap' }]);
  });

  test('a relaunch after a day raises no banners for the backlog and badges every unread notification', async () => {
    const markPath = join(scratchDir(), 'hosted-notification-cursors.json');
    const clock = { now: T0 };
    const server = notificationsServer();
    const first = rig({ markPath, clock, server });
    await started(first);
    first.poll?.stop();

    for (let index = 0; index < 250; index += 1)
      server.record(
        comment(`backlog-${String(index).padStart(3, '0')}`, {
          brainId: index % 2 === 0 ? ROADMAP : HANDBOOK,
          threadId: `t-${index % 20}`,
          eventName: 'comment_reply',
          at: T0 + 60 * MINUTE + index * 1_000,
        }),
      );
    clock.now = T0 + 24 * 60 * MINUTE;
    const second = rig({ markPath, clock, server });
    await started(second);

    expect(second.banners()).toEqual([]);
    expect(second.badge).toEqual([250]);
    expect(server.listRequests.slice(1).map((request) => request.limit)).toEqual([100, 100, 100]);

    server.record(comment('after-wake', { at: clock.now + 1_000 }));
    await second.fire();
    expect(second.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
  });

  test('an unreadable mark file starts from now instead of replaying the backlog', async () => {
    const markPath = join(scratchDir(), 'hosted-notification-cursors.json');
    writeFileSync(markPath, '{"marks": ');
    const r = rig({ markPath });
    r.server.record(comment('old', { at: T0 - MINUTE }));
    await started(r);

    expect(r.banners()).toEqual([]);
    expect(r.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'hosted-notifications.mark-unreadable' }),
      expect.any(String),
    );
  });

  test('a position saved by a build that read new notifications after a cursor shows nothing on the first poll, then banners what arrives', async () => {
    const markPath = join(scratchDir(), 'hosted-notification-cursors.json');
    writeFileSync(
      markPath,
      JSON.stringify({
        cursors: {
          [ORIGIN]: Buffer.from(JSON.stringify([T0 - 60 * MINUTE, ''])).toString('base64url'),
        },
      }),
    );
    const r = rig({ markPath });
    r.server.record(comment('since-that-cursor', { at: T0 - MINUTE }));
    await started(r);
    expect(r.banners()).toEqual([]);

    r.server.record(comment('m-2', { threadId: 't-2', title: 'Hiring', at: r.clock.now + 1_000 }));
    await r.fire();
    await r.fire();

    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Hiring', body: 'Roadmap' }]);
  });

  test('a server that still answers with grouped entries leaves the saved mark alone and raises nothing', async () => {
    const markPath = join(scratchDir(), 'hosted-notification-cursors.json');
    const server = notificationsServer();
    let answering: NotificationsServer['fetch'] = server.fetch;
    const r = rig({ markPath, server, fetch: (url, init) => answering(url, init) });
    server.record(comment('before-rollback', { at: T0 - MINUTE }));
    await started(r);
    const saved = readFileSync(markPath, 'utf8');

    answering = groupedListServer(r.clock.now);
    await r.fire();

    expect(readFileSync(markPath, 'utf8')).toBe(saved);
    expect(r.banners()).toEqual([]);
    expect(r.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'hosted-notifications.poll-failed',
        stage: 'arrivals',
        code: 'incompatible_notification_page',
      }),
      'hosted notification poll failed',
    );

    answering = server.fetch;
    server.record(comment('m-2', { threadId: 't-2', title: 'Hiring', at: r.clock.now }));
    await r.fire();
    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Hiring', body: 'Roadmap' }]);
  });

  test("another account signed in on the same server starts from its own first poll, and the first account's mark waits for it across a relaunch", async () => {
    const markPath = join(scratchDir(), 'hosted-notification-cursors.json');
    const clock = { now: T0 };
    const server = notificationsServer();
    const first = rig({ markPath, clock, server });
    server.record(comment('sam-earlier', { at: T0 - MINUTE }));
    await started(first);

    server.record(comment('dana-waiting', { at: T0 + 1_000 }), DANA_TOKEN);
    first.state.accessToken = DANA_TOKEN;
    first.state.accountId = DANA_ACCOUNT;
    await first.fire();
    expect(first.banners()).toEqual([]);
    first.poll?.stop();

    server.record(comment('sam-while-away', { threadId: 't-2', title: 'Hiring', at: clock.now }));
    const second = rig({ markPath, clock, server });
    await started(second);

    expect(second.banners()).toEqual([{ title: 'Alex mentioned you in Hiring', body: 'Roadmap' }]);
  });

  test('an older background host whose token names no account still raises banners, keeping its mark under the account the server names', async () => {
    const r = rig();
    r.state.accountId = undefined;
    r.server.record(comment('before-launch', { at: T0 - MINUTE }));
    await started(r);

    r.server.record(comment('m-1', { threadId: 't-9', at: r.clock.now + 1_000 }));
    await r.fire();
    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);

    r.state.accountId = SAM_ACCOUNT;
    r.server.record(comment('m-2', { threadId: 't-2', title: 'Hiring', at: r.clock.now }));
    await r.fire();
    expect(r.banners()).toEqual([
      { title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' },
      { title: 'Alex mentioned you in Hiring', body: 'Roadmap' },
    ]);
    expect(r.log.warn).not.toHaveBeenCalled();
  });

  test.skipIf(process.platform === 'win32')(
    'the saved marks can be read and written only by the signed-in OS user',
    async () => {
      const markPath = join(scratchDir(), 'hosted-notification-cursors.json');
      const r = rig({ markPath });
      r.server.record(comment('m-1', { at: T0 - MINUTE }));
      await started(r);

      expect(statSync(markPath).mode & 0o777).toBe(0o600);
    },
  );

  test('when the mark cannot be saved, this session still carries on from where it reached', async () => {
    const dir = scratchDir();
    writeFileSync(join(dir, 'not-a-folder'), '');
    const r = rig({ markPath: join(dir, 'not-a-folder', 'hosted-notification-cursors.json') });
    await started(r);
    r.server.record(comment('m-1', { at: T0 + 1_000 }));
    await r.fire();
    await r.fire();

    expect(r.banners()).toHaveLength(1);
    expect(r.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'hosted-notifications.mark-unsaved' }),
      expect.any(String),
    );
  });
});

describe('the app badge', () => {
  test('the badge counts each unread notification in every workspace and follows reads made elsewhere', async () => {
    const r = rig();
    r.server.record(comment('m-1', { at: T0 - 3 * MINUTE }));
    r.server.record(comment('r-1', { eventName: 'comment_reply', at: T0 - 2 * MINUTE }));
    r.server.record(comment('r-2', { eventName: 'comment_reply', actor: PRIYA, at: T0 - MINUTE }));
    r.server.record(
      comment('h-1', { workspaceId: GLOBEX, brainId: HANDBOOK, threadId: 'h-1', at: T0 - MINUTE }),
    );
    r.server.record(addedTo('added-workspace', { brainId: null, title: 'Acme', at: T0 - MINUTE }));
    await started(r);
    expect(r.badge).toEqual([5]);
    expect(r.server.countRequests).toEqual([]);

    r.server.readThread(threadIdFor('t-1'), r.clock.now);
    await r.fire();
    expect(r.badge).toEqual([5, 2]);
    expect(r.server.countRequests).toEqual([]);
  });

  test('a failed combined read still delivers the mention and fetches the badge separately', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('m-1', { at: T0 + 1_000 }));
    r.server.failures.arrivals = 1;
    await r.fire();
    expect(r.banners()).toHaveLength(1);
    expect(r.badge).toEqual([0, 1]);
    expect(r.server.countRequests).toEqual([
      {
        workspaceId: null,
        unread: true,
        cursor: null,
        limit: 0,
        includeTotalCount: true,
        authorization: 'Bearer account-token',
      },
    ]);
  });

  test('a read made while a poll is in flight reaches the badge when that poll ends, not a poll later', async () => {
    const r = rig();
    r.server.record(comment('m-1', { at: T0 - MINUTE }));
    await started(r);
    expect(r.badge).toEqual([1]);

    const held = r.server.holdNextPage();
    const polling = r.fire();
    await held.asked;
    r.server.readThread(threadIdFor('t-1'), r.clock.now);
    const refreshed = r.poll?.pollNow();
    held.release();
    await Promise.all([polling, refreshed]);

    expect(r.badge).toEqual([1, 1, 0]);
    expect(r.pending()).toHaveLength(1);
  });

  test('a page without a total still delivers arrivals and fetches the badge separately', async () => {
    const r = rig();
    await started(r);
    r.server.record(comment('m-1', { at: T0 + 1_000 }));
    r.server.failures.omitPageTotal = true;
    await r.fire();

    expect(r.badge).toEqual([0, 1]);
    expect(r.banners()).toHaveLength(1);
    expect(r.server.countRequests).toHaveLength(1);
  });

  test('a failed count leaves the badge as it was', async () => {
    const r = rig();
    r.server.record(comment('m-1', { at: T0 - MINUTE }));
    await started(r);
    r.server.failures.omitPageTotal = true;
    r.server.failures.counts = 1;
    await r.fire();

    expect(r.badge).toEqual([1]);
    expect(r.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'count', code: 'SERVICE_UNAVAILABLE' }),
      'hosted notification poll failed',
    );
  });

  test('signed out, or with no cloud account known, the badge is cleared and nothing is asked', async () => {
    const r = rig();
    r.server.record(comment('m-1', { at: T0 - MINUTE }));
    r.state.account = 'signed-out';
    await started(r);
    expect(r.badge).toEqual([0]);
    expect(r.server.listRequests).toEqual([]);
    expect(r.server.countRequests).toEqual([]);
    expect(r.tokenRequests).toEqual([{ origin: ORIGIN, interactive: false }]);

    r.state.origin = null;
    await r.fire();
    expect(r.badge).toEqual([0, 0]);
    expect(r.tokenRequests).toHaveLength(1);
  });

  test('when the account cannot be reached the badge is kept and the next poll tries again', async () => {
    const r = rig();
    r.server.record(comment('m-1', { at: T0 - MINUTE }));
    await started(r);
    expect(r.badge).toEqual([1]);

    r.state.account = 'unavailable';
    await r.fire();
    expect(r.badge).toEqual([1]);
    expect(r.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'account' }),
      'hosted notification poll failed',
    );

    r.state.account = 'signed-in';
    r.server.record(comment('m-2', { threadId: 't-2', at: r.clock.now }));
    await r.fire();
    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Q4 plan', body: 'Roadmap' }]);
  });
});

describe('idle rounds', () => {
  test('idle polls show nothing, and a read made elsewhere and a new mention still reach the badge and a banner', async () => {
    const r = rig();
    r.server.record(comment('m-1', { at: T0 - MINUTE }));
    await started(r);
    await r.fire();
    await r.fire();
    expect(r.badge).toEqual([1, 1, 1]);
    expect(r.banners()).toEqual([]);

    r.server.readThread(threadIdFor('t-1'), r.clock.now);
    await r.fire();
    expect(r.badge.at(-1)).toBe(0);

    r.server.record(comment('m-2', { threadId: 't-2', title: 'Hiring', at: r.clock.now + 1_000 }));
    await r.fire();
    expect(r.banners()).toEqual([{ title: 'Alex mentioned you in Hiring', body: 'Roadmap' }]);
    expect(r.badge.at(-1)).toBe(1);
    expect(r.log.warn).not.toHaveBeenCalled();
  });
});

describe("the poller's notifications fake", () => {
  test.each(recorded.answers)(
    'answers "$name" as the server recorded it',
    async ({ path, status, body }) => {
      const server = notificationsServer();
      const every = recorded.answers.find((answer) => answer.name === 'every notification');
      if (every === undefined || !('items' in every.body))
        throw new Error('the recorded answers hold no "every notification" answer to seed from');
      server.seed((every.body.items as NotificationItem[]).toReversed());

      const response = await server.fetch(`${ORIGIN}${path}`, {
        headers: { authorization: `Bearer ${SAM_TOKEN}` },
      });

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
    },
  );
});
