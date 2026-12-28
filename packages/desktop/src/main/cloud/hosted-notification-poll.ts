import { readFileSync } from 'node:fs';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { accountTokenOrThrow } from '@inkeep/openknowledge-core/cloud-auth';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { type PollingState, pollInterval } from '@inkeep/openknowledge-core/cloud-constants';
import type { OkNotificationToast } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  INBOX_NOTIFICATION_EVENT_NAMES,
  type InboxNotificationEventName,
  type NotificationSubject,
  notificationInterrupts,
  workspacePathById,
  workspaceSettingsPathById,
} from '@inkeep/openknowledge-core/notifications-api';
import {
  type ArrivalMark,
  ArrivalMarkSchema,
  type ArrivalsRead,
  createPublicApiClient,
  type NotificationItem,
  notificationSubject,
  type PublicApiClient,
  publicApiRefusalSentRetryAfter,
  readArrivals,
} from '@inkeep/openknowledge-core/public-api';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { z } from 'zod';
import type {
  DesktopNotificationSpec,
  DesktopNotifications,
  DesktopNotificationTarget,
} from '../desktop-notifications.ts';
import { cloudBrainOfUrl } from '../url-scheme.ts';
import type { FrontDoorAuth } from './front-door-auth.ts';
import {
  badgeAfterPoll,
  type HostedNotificationPollEvent,
  type HostedNotificationPollKind,
  type HostedNotificationPollOutcome,
  stepHostedNotificationPoll,
} from './hosted-notification-poll-state.ts';

const HOSTED_NOTIFICATION_POLL_MIN_MS = 30_000;
const HOSTED_NOTIFICATION_POLL_MAX_MS = 60_000;
const HOSTED_NOTIFICATION_BANNER_MAX_AGE_MS = 10 * 60_000;
const HOSTED_NOTIFICATION_BANNERS_PER_POLL = 3;
const HOSTED_NOTIFICATION_SUMMARY_SUBJECT = 'hosted:summary';

const UNREAD_COUNT_REQUEST = { unread: true, limit: 0, includeTotalCount: true } as const;

export interface HostedNotificationMarks {
  read(origin: string, accountId: string): ArrivalMark | undefined;
  write(origin: string, accountId: string, mark: ArrivalMark): void;
}

interface HostedNotificationLog {
  info(record: Record<string, unknown>, message: string): void;
  warn(record: Record<string, unknown>, message: string): void;
}

export interface HostedNotificationPollDeps {
  readonly account: Pick<FrontDoorAuth, 'apiToken'> | undefined;
  readonly origin: () => string | null;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly marks: HostedNotificationMarks;
  readonly notifications: Pick<DesktopNotifications, 'show'>;
  readonly badge: { setUnread(count: number): void };
  readonly accountLeft: (origin: string, accountId: string) => boolean;
  readonly focusedWindow: () =>
    | (Pick<OkNotificationToast, 'place'> & {
        offer(toast: OkNotificationToast): Promise<boolean>;
      })
    | null;
  readonly pollingState: () => PollingState;
  readonly brainName: (brainUrl: string) => string | null;
  readonly now: () => number;
  readonly random: () => number;
  readonly setTimer: (fn: () => Promise<void>, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly log: HostedNotificationLog;
}

export interface HostedNotificationPoll {
  start(): Promise<void>;
  pollNow(): Promise<void>;
  stop(): void;
}

type PollStage = 'account' | 'account-id' | 'arrivals' | 'count';

const KNOWN_EVENT_NAMES: ReadonlySet<string> = new Set(INBOX_NOTIFICATION_EVENT_NAMES);

function isKnownEventName(eventName: string): eventName is InboxNotificationEventName {
  return KNOWN_EVENT_NAMES.has(eventName);
}

function isMention(item: NotificationItem): boolean {
  return item.eventName === 'comment_mention';
}

function brainUrlOf(origin: string, brainId: string | null): string | null {
  return brainId === null
    ? null
    : (parseCloudBrainUrl(cloudBrainBaseUrl(origin, brainId))?.projectUrl ?? null);
}

function failureFields(error: unknown): Record<string, unknown> {
  if (typeof error !== 'object' || error === null) return { error: typeof error };
  const { name, code, status } = error as { name?: unknown; code?: unknown; status?: unknown };
  return {
    error: typeof name === 'string' ? name : 'unknown',
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof status === 'number' ? { status } : {}),
  };
}

interface FreshNotification {
  readonly item: NotificationItem;
  readonly eventName: InboxNotificationEventName;
  readonly subject: NotificationSubject;
  readonly projectUrl: string | null;
}

export function createHostedNotificationPoll(
  deps: HostedNotificationPollDeps,
): HostedNotificationPoll | null {
  const account = deps.account;
  if (account === undefined) return null;

  let state: HostedNotificationPollKind = 'idle';
  let timer: unknown = null;
  let running: Promise<void> = Promise.resolve();
  let reported: HostedNotificationPollOutcome['kind'] | null = null;
  let lastPollAt: number | undefined;

  const warn = (stage: PollStage, error: unknown): void => {
    deps.log.warn(
      { event: 'hosted-notifications.poll-failed', stage, ...failureFields(error) },
      'hosted notification poll failed',
    );
  };

  const target = (
    origin: string,
    fresh: FreshNotification,
    accountId: string,
  ): DesktopNotificationTarget => {
    const workspace: DesktopNotificationTarget = {
      kind: 'browser',
      url: new URL(workspacePathById(fresh.item.workspaceId), origin).href,
    };
    const { subject } = fresh;
    switch (subject.kind) {
      case 'comment_thread':
        return fresh.projectUrl === null
          ? workspace
          : { kind: 'project', projectKey: fresh.projectUrl, open: { thread: subject.id } };
      case 'project':
      case 'brain':
        return fresh.projectUrl === null
          ? workspace
          : { kind: 'project', projectKey: fresh.projectUrl, open: null };
      case 'document': {
        const brain = fresh.projectUrl === null ? null : cloudBrainOfUrl(fresh.projectUrl);
        if (brain === null) return workspace;
        return {
          kind: 'landing',
          target: {
            kind: 'notice',
            account: { server: brain.server, accountId },
            workspaceId: fresh.item.workspaceId,
            brainId: brain.brainId,
            subject,
          },
        };
      }
      case 'workspace':
        return workspace;
      case 'invitation':
      case 'member':
        return {
          kind: 'browser',
          url: new URL(workspaceSettingsPathById(fresh.item.workspaceId, 'members'), origin).href,
        };
      default: {
        const unreachable: never = subject.kind;
        return unreachable;
      }
    }
  };

  const banner = (
    origin: string,
    fresh: FreshNotification,
    accountId: string,
  ): DesktopNotificationSpec => ({
    subject: `hosted:${JSON.stringify([origin, fresh.item.brainId, fresh.subject.kind, fresh.subject.id])}`,
    content: {
      kind: 'hosted',
      eventName: fresh.eventName,
      actor: {
        name: fresh.item.createdBy?.name || null,
        agent: fresh.item.actor?.name ?? null,
      },
      title: fresh.item.title,
      subjectKind: fresh.subject.kind,
      place:
        fresh.subject.kind === 'comment_thread' && fresh.projectUrl !== null
          ? deps.brainName(fresh.projectUrl)
          : null,
    },
    target: target(origin, fresh, accountId),
  });

  const readAccountId = async (client: PublicApiClient): Promise<string | null> => {
    try {
      const { id: userId } = await client.me.get();
      return userId;
    } catch (error) {
      warn('account-id', error);
      return null;
    }
  };

  const stoppedOrLeft = (origin: string, accountId: string): boolean =>
    state === 'stopped' || deps.accountLeft(origin, accountId);

  const announce = async (
    origin: string,
    read: ArrivalsRead<NotificationItem>,
    accountId: string,
  ): Promise<void> => {
    const now = deps.now();
    const focused = deps.focusedWindow();
    const foreground = new Set<NotificationItem>();
    const fresh: FreshNotification[] = [];
    for (const item of read.items) {
      if (now - Date.parse(item.updatedAt) > HOSTED_NOTIFICATION_BANNER_MAX_AGE_MS) continue;
      const { eventName } = item;
      if (!isKnownEventName(eventName)) continue;
      const subject = notificationSubject(item);
      if (subject === null || !notificationInterrupts({ eventName, subject })) continue;
      fresh.push({ item, eventName, subject, projectUrl: brainUrlOf(origin, item.brainId) });
      if (
        focused !== null &&
        focused.place.account.server === origin &&
        focused.place.account.accountId === accountId &&
        focused.place.workspaceId === item.workspaceId
      )
        foreground.add(item);
    }
    const handled =
      focused !== null &&
      foreground.size > 0 &&
      (await focused.offer({
        place: focused.place,
        items: [...foreground],
        overflowed: read.overflowed,
      }));
    if (stoppedOrLeft(origin, accountId)) return;
    const latestBySubject = new Map<string, FreshNotification>();
    let count = 0;
    for (const candidate of fresh.toReversed()) {
      const { item, subject } = candidate;
      if (handled && foreground.has(item)) continue;
      count += 1;
      const key = JSON.stringify([item.brainId, subject.kind, subject.id]);
      const shown = latestBySubject.get(key);
      if (shown !== undefined && isMention(shown.item) && !isMention(item)) continue;
      latestBySubject.delete(key);
      latestBySubject.set(key, candidate);
    }
    if (latestBySubject.size === 0) return;
    if (read.overflowed || latestBySubject.size > HOSTED_NOTIFICATION_BANNERS_PER_POLL) {
      const [workspaceId, ...others] = new Set(
        [...latestBySubject.values()].map(({ item }) => item.workspaceId),
      );
      const server = parseCloudServer(origin);
      deps.notifications.show({
        subject: HOSTED_NOTIFICATION_SUMMARY_SUBJECT,
        content: { kind: 'hosted-summary', count },
        target:
          workspaceId === undefined || others.length > 0 || server === undefined
            ? { kind: 'app' }
            : {
                kind: 'landing',
                target: {
                  kind: 'notice',
                  account: { server, accountId },
                  workspaceId,
                  brainId: null,
                  subject: { kind: 'workspace', id: workspaceId },
                },
              },
      });
      return;
    }
    for (const fresh of latestBySubject.values())
      deps.notifications.show(banner(origin, fresh, accountId));
  };

  const countUnread = async (client: PublicApiClient): Promise<HostedNotificationPollOutcome> => {
    try {
      const { totalCount } = await client.me.notifications.list(UNREAD_COUNT_REQUEST);
      if (totalCount === undefined)
        throw new Error('the unread count answer carried no totalCount');
      return { kind: 'counted', unread: totalCount };
    } catch (error) {
      warn('count', error);
      return { kind: 'count-unavailable' };
    }
  };

  const pollOnce = async (): Promise<HostedNotificationPollOutcome> => {
    const origin = deps.origin();
    if (origin === null) return { kind: 'no-origin' };
    let token: ReturnType<typeof accountTokenOrThrow>;
    try {
      token = accountTokenOrThrow(await account.apiToken(origin, { interactive: false }));
    } catch (error) {
      warn('account', error);
      return { kind: 'account-unavailable' };
    }
    if (token === null) return { kind: 'signed-out' };
    const { accessToken } = token;
    const client = createPublicApiClient({
      connection: { connectionType: 'desktop' },
      origin,
      validation: 'except-outputs',
      token: () => accessToken,
      fetch: (url, init) => deps.fetch(String(url), init),
    });
    const accountId = token.accountId ?? (await readAccountId(client));
    if (accountId !== null) {
      let unread: number | undefined;
      try {
        const read = await readArrivals(
          (request) => client.me.notifications.list(request),
          deps.marks.read(origin, accountId),
          (count) => {
            unread = count;
          },
        );
        if (stoppedOrLeft(origin, accountId)) return { kind: 'account-unavailable' };
        try {
          await announce(origin, read, accountId);
        } finally {
          if (!stoppedOrLeft(origin, accountId)) deps.marks.write(origin, accountId, read.mark);
        }
        if (stoppedOrLeft(origin, accountId)) return { kind: 'account-unavailable' };
      } catch (error) {
        if (stoppedOrLeft(origin, accountId)) return { kind: 'account-unavailable' };
        warn('arrivals', error);
        if (unread === undefined && publicApiRefusalSentRetryAfter(error))
          return { kind: 'count-unavailable' };
      }
      if (unread !== undefined) return { kind: 'counted', unread };
    }
    const count = await countUnread(client);
    return accountId !== null && stoppedOrLeft(origin, accountId)
      ? { kind: 'account-unavailable' }
      : count;
  };

  const settle = (outcome: HostedNotificationPollOutcome): void => {
    if (state === 'stopped') return;
    const badge = badgeAfterPoll(outcome);
    if (badge.kind === 'set') deps.badge.setUnread(badge.unread);
    if (outcome.kind === reported) return;
    deps.log.info(
      { event: 'hosted-notifications.poll-outcome-changed', from: reported, to: outcome.kind },
      'hosted notification poll outcome changed',
    );
    reported = outcome.kind;
  };

  const pollIfDue = async (): Promise<void> => {
    const interval = pollInterval(deps.pollingState(), 0);
    if (interval === false) return;
    const now = deps.now();
    if (lastPollAt !== undefined && now >= lastPollAt && now - lastPollAt < interval) return;
    lastPollAt = now;
    settle(await pollOnce());
  };

  const dispatch = (event: HostedNotificationPollEvent): Promise<void> => {
    const step = stepHostedNotificationPoll(state, event);
    state = step.next;
    for (const effect of step.effects) {
      switch (effect) {
        case 'cancel-timer':
          deps.clearTimer(timer);
          timer = null;
          break;
        case 'arm': {
          const spread = HOSTED_NOTIFICATION_POLL_MAX_MS - HOSTED_NOTIFICATION_POLL_MIN_MS;
          const delay = HOSTED_NOTIFICATION_POLL_MIN_MS + Math.floor(deps.random() * spread);
          timer = deps.setTimer(() => {
            timer = null;
            return dispatch('due');
          }, delay);
          break;
        }
        case 'start-round':
          running = pollIfDue().finally(() => void dispatch('round-ended'));
          break;
        default:
          effect satisfies never;
      }
    }
    switch (state) {
      case 'polling':
        return running;
      case 'polling-again': {
        const afterRunning = () => running;
        return running.then(afterRunning, afterRunning);
      }
      default:
        return Promise.resolve();
    }
  };

  return {
    start: () => dispatch('start'),
    pollNow: () => dispatch('refresh'),
    stop() {
      void dispatch('stop');
    },
  };
}

type StoredMarks = Readonly<Record<string, Readonly<Record<string, ArrivalMark>>>>;

const MarkFileSchema = z.object({
  marks: z.record(z.string(), z.record(z.string(), z.unknown())),
});

function parseMarkFile(raw: string): StoredMarks {
  const parsed = MarkFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return {};
  return Object.fromEntries(
    Object.entries(parsed.data.marks).map(([origin, accounts]) => [
      origin,
      Object.fromEntries(
        Object.entries(accounts).flatMap(([accountId, stored]) => {
          const mark = ArrivalMarkSchema.safeParse(stored);
          return mark.success ? [[accountId, mark.data]] : [];
        }),
      ),
    ]),
  );
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

function sameMark(left: ArrivalMark | undefined, right: ArrivalMark): boolean {
  return (
    left !== undefined &&
    left.at === right.at &&
    left.ids.length === right.ids.length &&
    left.ids.every((id, index) => right.ids[index] === id)
  );
}

export function createHostedNotificationMarkFile(input: {
  readonly path: string;
  readonly log: HostedNotificationLog;
}): HostedNotificationMarks {
  let marks: StoredMarks | null = null;
  const load = (): StoredMarks => {
    if (marks !== null) return marks;
    try {
      marks = parseMarkFile(readFileSync(input.path, 'utf8'));
    } catch (error) {
      marks = {};
      if (!isMissingFile(error))
        input.log.warn(
          { event: 'hosted-notifications.mark-unreadable', ...failureFields(error) },
          'hosted notification marks could not be read; polling starts from now',
        );
    }
    return marks;
  };
  return {
    read: (origin, accountId) => load()[origin]?.[accountId],
    write(origin, accountId, mark) {
      const all = load();
      if (sameMark(all[origin]?.[accountId], mark)) return;
      marks = { ...all, [origin]: { ...all[origin], [accountId]: mark } };
      try {
        atomicWriteFileSync(input.path, JSON.stringify({ marks }), { mode: 0o600 });
      } catch (error) {
        input.log.warn(
          { event: 'hosted-notifications.mark-unsaved', ...failureFields(error) },
          'hosted notification mark could not be saved',
        );
      }
    },
  };
}
