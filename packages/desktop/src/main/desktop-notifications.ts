import { createHash } from 'node:crypto';
import {
  type CloudWindowDestination,
  DESKTOP_NOTIFICATION_TEXT,
  GENERIC_AGENT_NAME,
} from '@inkeep/openknowledge-core';
import type {
  OkAgentSessionBannerState,
  OkDesktopNotificationContent,
  OkDesktopNotificationDispatchRequest,
  OkHeldChat,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainIdentity,
  brainKey,
  homeKey,
  type PlaceRef,
} from '@inkeep/openknowledge-core/names';
import type {
  InboxNotificationEventName,
  NotificationSubjectKind,
} from '@inkeep/openknowledge-core/notifications-api';
import { backgroundCopy } from '@inkeep/openknowledge-core/server';
import type { BrainDestination, WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MenuTranslator } from './menu-translator.ts';
import { cloudBrainOfUrl, type ExternalOpen } from './url-scheme.ts';

interface DesktopNotificationActor {
  readonly name: string | null;
  readonly agent: string | null;
}

export type DesktopNotificationContent =
  | {
      readonly kind: 'agent-session';
      readonly state: OkAgentSessionBannerState;
      readonly project: string;
    }
  | {
      readonly kind: 'agent-reply';
      readonly agentName: string | null;
      readonly title: string | null;
      readonly project: string;
    }
  | {
      readonly kind: 'hosted';
      readonly eventName: InboxNotificationEventName | null;
      readonly actor: DesktopNotificationActor;
      readonly title: string | null;
      readonly subjectKind: NotificationSubjectKind;
      readonly place: string | null;
    }
  | { readonly kind: 'hosted-summary'; readonly count: number }
  | { readonly kind: 'download-failed'; readonly fileName: string; readonly project: string };

export type DesktopNotificationTarget =
  | {
      readonly kind: 'project';
      readonly projectKey: string;
      readonly open: CloudWindowDestination | null;
    }
  | { readonly kind: 'landing'; readonly target: WindowTarget }
  | {
      readonly kind: 'held-chat';
      readonly windowId: number;
      readonly chat: OkHeldChat;
      readonly fallback: WindowTarget;
    }
  | { readonly kind: 'browser'; readonly url: string };

function brainDestinationOf(open: CloudWindowDestination): BrainDestination {
  return open.thread === undefined
    ? { kind: 'agent-session', agentSession: open.agentSession }
    : { kind: 'thread', thread: open.thread };
}

export function landingTargetOf(target: DesktopNotificationTarget): WindowTarget | null {
  switch (target.kind) {
    case 'landing':
      return target.target;
    case 'held-chat':
      return target.fallback;
    case 'project': {
      const brain = cloudBrainOfUrl(target.projectKey);
      if (brain === null) return null;
      return target.open === null
        ? { kind: 'brain', brain }
        : { kind: 'brain', brain, destination: brainDestinationOf(target.open) };
    }
    case 'browser':
      return null;
  }
}

export interface DesktopNotificationSpec {
  readonly subject: string;
  readonly content: DesktopNotificationContent;
  readonly target: DesktopNotificationTarget;
}

export interface DesktopNotificationText {
  readonly title: string;
  readonly body: string;
}

export interface NotificationOptionsLike {
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
  readonly id?: string;
  readonly groupId?: string;
}

interface NotificationLike {
  show(): void;
  close(): void;
  on(event: 'click' | 'close', listener: () => void): unknown;
  on(event: 'failed', listener: (event: unknown, error: string) => void): unknown;
}

export interface NotificationApi {
  isSupported(): boolean;
  create(options: NotificationOptionsLike): NotificationLike;
  removeGroup(groupId: string): void;
}

interface DesktopNotificationsLog {
  info(record: Record<string, unknown>, message: string): void;
  warn(record: Record<string, unknown>, message: string): void;
}

export interface DesktopNotificationsDeps {
  readonly platform: NodeJS.Platform;
  readonly api: NotificationApi;
  readonly translate: () => MenuTranslator;
  readonly cursorDisplayId?: () => number | undefined;
  readonly open: (target: DesktopNotificationTarget, externalOpen: ExternalOpen) => void;
  readonly log: DesktopNotificationsLog;
}

export interface DesktopNotifications {
  show(spec: DesktopNotificationSpec): void;
  withdraw(subject: string): void;
}

export const MAX_LIVE_DESKTOP_NOTIFICATIONS = 100;

const AGENT_SESSION_TEXT = {
  'needs-input': DESKTOP_NOTIFICATION_TEXT.agentNeedsInput,
  finished: DESKTOP_NOTIFICATION_TEXT.agentFinished,
  failed: DESKTOP_NOTIFICATION_TEXT.agentFailed,
  'stopped-unanswered': DESKTOP_NOTIFICATION_TEXT.agentStoppedUnanswered,
  'stopped-waiting': DESKTOP_NOTIFICATION_TEXT.agentStoppedWaiting,
} as const satisfies Record<OkAgentSessionBannerState, string>;

const HOSTED_SUBJECT_FALLBACK = {
  comment_thread: DESKTOP_NOTIFICATION_TEXT.aDocument,
  project: DESKTOP_NOTIFICATION_TEXT.aProject,
  brain: DESKTOP_NOTIFICATION_TEXT.aProject,
  workspace: DESKTOP_NOTIFICATION_TEXT.aWorkspace,
  invitation: DESKTOP_NOTIFICATION_TEXT.anInvitation,
  member: DESKTOP_NOTIFICATION_TEXT.aMember,
  document: DESKTOP_NOTIFICATION_TEXT.aDocument,
} as const satisfies Record<NotificationSubjectKind, string>;

function hostedSentence(
  eventName: InboxNotificationEventName | null,
  title: string | null,
): string {
  switch (eventName) {
    case 'invitation_sent':
      return title === null
        ? DESKTOP_NOTIFICATION_TEXT.sentAnInvitation
        : DESKTOP_NOTIFICATION_TEXT.invitedInvitee;
    case 'invitation_accepted':
      return DESKTOP_NOTIFICATION_TEXT.acceptedAnInvitation;
    case 'membership_joined':
      return DESKTOP_NOTIFICATION_TEXT.joinedThroughDomain;
    case 'comment_mention':
      return DESKTOP_NOTIFICATION_TEXT.mentionedYou;
    case 'comment_reply':
      return DESKTOP_NOTIFICATION_TEXT.repliedIn;
    case 'membership_added':
      return DESKTOP_NOTIFICATION_TEXT.addedYouTo;
    case 'document_shared':
      return DESKTOP_NOTIFICATION_TEXT.sharedWithYou;
    default:
      return DESKTOP_NOTIFICATION_TEXT.newActivityIn;
  }
}

function actorLabel(actor: DesktopNotificationActor, translate: MenuTranslator): string {
  const { agent } = actor;
  const name = actor.name === null ? null : escapeNameForDisplay(actor.name);
  if (agent === null) return name ?? translate(DESKTOP_NOTIFICATION_TEXT.someone);
  if (name === null) return translate(DESKTOP_NOTIFICATION_TEXT.anAgent);
  return agent === GENERIC_AGENT_NAME
    ? translate(DESKTOP_NOTIFICATION_TEXT.personsAgent, { name })
    : translate(DESKTOP_NOTIFICATION_TEXT.personsNamedAgent, {
        name,
        client: escapeNameForDisplay(agent),
      });
}

export function desktopNotificationText(
  content: DesktopNotificationContent,
  translate: MenuTranslator,
): DesktopNotificationText {
  switch (content.kind) {
    case 'agent-session':
      return {
        title: translate(AGENT_SESSION_TEXT[content.state], {
          project: escapeNameForDisplay(content.project),
        }),
        body: '',
      };
    case 'agent-reply':
      return {
        title: translate(DESKTOP_NOTIFICATION_TEXT.repliedIn, {
          actors:
            content.agentName === null
              ? translate(DESKTOP_NOTIFICATION_TEXT.anAgent)
              : escapeNameForDisplay(content.agentName),
          title:
            content.title === null
              ? translate(DESKTOP_NOTIFICATION_TEXT.aDocument)
              : escapeNameForDisplay(content.title),
        }),
        body: escapeNameForDisplay(content.project),
      };
    case 'hosted': {
      const title = content.title === null ? null : escapeNameForDisplay(content.title);
      return {
        title: translate(hostedSentence(content.eventName, title), {
          actors: actorLabel(content.actor, translate),
          title: title ?? translate(HOSTED_SUBJECT_FALLBACK[content.subjectKind]),
          invitee: title ?? '',
        }),
        body: escapeNameForDisplay(content.place ?? ''),
      };
    }
    case 'hosted-summary':
      return {
        title: translate(DESKTOP_NOTIFICATION_TEXT.newNotifications, { count: content.count }),
        body: '',
      };
    case 'download-failed':
      return {
        title: translate(DESKTOP_NOTIFICATION_TEXT.downloadFailed, {
          name: escapeNameForDisplay(content.fileName),
        }),
        body: escapeNameForDisplay(content.project),
      };
    default: {
      const unreachable: never = content;
      return unreachable;
    }
  }
}

export function desktopNotificationKey(subject: string): string {
  return createHash('sha256').update(subject).digest('base64url').slice(0, 32);
}

function isQuiet(content: DesktopNotificationContent): boolean {
  return content.kind === 'agent-session' && content.state === 'stopped-waiting';
}

function identifiesNatively(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32';
}

interface LiveNotification {
  readonly notification: NotificationLike;
}

export function createDesktopNotifications(deps: DesktopNotificationsDeps): DesktopNotifications {
  const live = new Map<string, LiveNotification>();
  let reportedUnsupported = false;

  const forget = (subject: string, entry: LiveNotification): void => {
    if (live.get(subject) === entry) live.delete(subject);
  };

  const remember = (subject: string, entry: LiveNotification): void => {
    live.delete(subject);
    live.set(subject, entry);
    while (live.size > MAX_LIVE_DESKTOP_NOTIFICATIONS) {
      const oldest = live.keys().next().value;
      if (oldest === undefined) break;
      live.delete(oldest);
    }
  };

  return {
    show(spec) {
      if (!deps.api.isSupported()) {
        if (!reportedUnsupported) {
          reportedUnsupported = true;
          deps.log.info(
            { event: 'desktop-notification.unsupported', platform: deps.platform },
            'desktop notifications are not supported on this system',
          );
        }
        return;
      }
      const previous = live.get(spec.subject);
      if (previous !== undefined && deps.platform !== 'darwin') previous.notification.close();
      const key = desktopNotificationKey(spec.subject);
      const text = desktopNotificationText(spec.content, deps.translate());
      const notification = deps.api.create({
        title: text.title,
        body: text.body,
        silent: isQuiet(spec.content),
        ...(identifiesNatively(deps.platform) ? { id: key, groupId: key } : {}),
      });
      const entry: LiveNotification = { notification };
      const target = spec.target;
      notification.on('click', () => {
        forget(spec.subject, entry);
        deps.open(
          target,
          deps.platform === 'darwin' ? { preferredDisplayId: deps.cursorDisplayId?.() } : {},
        );
      });
      notification.on('close', () => forget(spec.subject, entry));
      notification.on('failed', (_event, error) => {
        forget(spec.subject, entry);
        deps.log.warn(
          { event: 'desktop-notification.failed', platform: deps.platform, error },
          'a desktop notification could not be shown',
        );
      });
      remember(spec.subject, entry);
      notification.show();
    },

    withdraw(subject) {
      const entry = live.get(subject);
      live.delete(subject);
      if (deps.platform === 'darwin') {
        deps.api.removeGroup(desktopNotificationKey(subject));
        return;
      }
      entry?.notification.close();
    },
  };
}

export type ShellNotificationSource =
  | { readonly kind: 'brain'; readonly brain: BrainIdentity; readonly brainName: string }
  | {
      readonly kind: 'home';
      readonly place: PlaceRef;
      readonly homeName: string;
      readonly placeName?: string;
    };

const MAX_WINDOW_TEXT_LENGTH = 1000;

const AGENT_SESSION_STATES: ReadonlySet<string> = new Set(Object.keys(AGENT_SESSION_TEXT));

function isBoundedText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_WINDOW_TEXT_LENGTH;
}

function isOptionalText(value: unknown): value is string | null {
  return value === null || isBoundedText(value);
}

function parseWindowContent(value: unknown): OkDesktopNotificationContent | null {
  if (typeof value !== 'object' || value === null) return null;
  const content = value as Record<string, unknown>;
  if (content.kind === 'agent-session') {
    return typeof content.state === 'string' &&
      AGENT_SESSION_STATES.has(content.state) &&
      isBoundedText(content.session)
      ? {
          kind: 'agent-session',
          state: content.state as OkAgentSessionBannerState,
          session: content.session,
        }
      : null;
  }
  if (content.kind === 'agent-reply') {
    return isOptionalText(content.agentName) &&
      isOptionalText(content.title) &&
      isBoundedText(content.thread)
      ? {
          kind: 'agent-reply',
          agentName: content.agentName,
          title: content.title,
          thread: content.thread,
        }
      : null;
  }
  return null;
}

function parseWindowNotificationRequest(
  value: unknown,
): OkDesktopNotificationDispatchRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const request = value as Record<string, unknown>;
  if (request.kind === 'notification-withdraw') {
    return isBoundedText(request.subject)
      ? { kind: 'notification-withdraw', subject: request.subject, ...hostOf(request.host) }
      : null;
  }
  if (request.kind !== 'notification-show') return null;
  if (typeof request.request !== 'object' || request.request === null) return null;
  const show = request.request as Record<string, unknown>;
  const content = parseWindowContent(show.content);
  if (!isBoundedText(show.subject) || content === null) return null;
  return {
    kind: 'notification-show',
    request: { subject: show.subject, content, ...hostOf(show.host) },
  };
}

function hostOf(value: unknown): { readonly host?: string } {
  return isBoundedText(value) ? { host: value } : {};
}

export function notificationRequestHost(value: unknown): string | undefined {
  const request = parseWindowNotificationRequest(value);
  if (request === null) return undefined;
  return request.kind === 'notification-show' ? request.request.host : request.host;
}

export function windowNotificationSubject(brainWindowKey: string, subject: string): string {
  return `window:${JSON.stringify([brainWindowKey, subject])}`;
}

function windowContent(
  content: OkDesktopNotificationContent,
  brainName: string,
): DesktopNotificationContent {
  switch (content.kind) {
    case 'agent-session':
      return { kind: 'agent-session', state: content.state, project: brainName };
    case 'agent-reply':
      return {
        kind: 'agent-reply',
        agentName: content.agentName,
        title: content.title,
        project: brainName,
      };
    default: {
      const unreachable: never = content;
      return unreachable;
    }
  }
}

function dispatchWindowRequest(
  notifications: DesktopNotifications,
  sourceKey: string,
  sourceName: string,
  targetFor: (content: OkDesktopNotificationContent) => DesktopNotificationTarget,
  value: unknown,
): void {
  const request = parseWindowNotificationRequest(value);
  if (request === null) return;
  if (request.kind === 'notification-withdraw') {
    notifications.withdraw(windowNotificationSubject(sourceKey, request.subject));
    return;
  }
  const { subject, content } = request.request;
  notifications.show({
    subject: windowNotificationSubject(sourceKey, subject),
    content: windowContent(content, sourceName),
    target: targetFor(content),
  });
}

interface WindowNotificationRoute {
  readonly key: string;
  readonly name: string;
  readonly landing: (content: OkDesktopNotificationContent) => WindowTarget;
}

function windowNotificationRoute(source: ShellNotificationSource): WindowNotificationRoute {
  if (source.kind === 'home')
    return {
      key: homeKey(source.place),
      name:
        source.placeName === undefined
          ? source.homeName
          : backgroundCopy('rowLine', { label: source.homeName, detail: source.placeName }),
      landing: (content) =>
        content.kind === 'agent-session'
          ? {
              kind: 'home',
              place: source.place,
              destination: { kind: 'agent-session', agentSession: content.session },
            }
          : { kind: 'home', place: source.place },
    };
  return {
    key: brainKey(source.brain),
    name: source.brainName,
    landing: (content) => ({
      kind: 'brain',
      brain: source.brain,
      destination: brainDestinationOf(windowDestination(content)),
    }),
  };
}

export function dispatchShellWindowNotification(
  notifications: DesktopNotifications,
  source: ShellNotificationSource | null,
  value: unknown,
): void {
  if (source === null) return;
  const route = windowNotificationRoute(source);
  dispatchWindowRequest(
    notifications,
    route.key,
    route.name,
    (content) => ({ kind: 'landing', target: route.landing(content) }),
    value,
  );
}

export interface HeldChatNotificationSource {
  readonly windowId: number;
  readonly host: string;
  readonly source: ShellNotificationSource;
}

export function dispatchHeldChatNotification(
  notifications: DesktopNotifications,
  held: HeldChatNotificationSource | null,
  value: unknown,
): void {
  if (held === null) return;
  const route = windowNotificationRoute(held.source);
  dispatchWindowRequest(
    notifications,
    route.key,
    route.name,
    (content) => ({
      kind: 'held-chat',
      windowId: held.windowId,
      chat: {
        host: held.host,
        threadId: content.kind === 'agent-session' ? content.session : content.thread,
      },
      fallback: route.landing(content),
    }),
    value,
  );
}

function windowDestination(content: OkDesktopNotificationContent): CloudWindowDestination {
  switch (content.kind) {
    case 'agent-session':
      return { agentSession: content.session };
    case 'agent-reply':
      return { thread: content.thread };
    default: {
      const unreachable: never = content;
      return unreachable;
    }
  }
}
