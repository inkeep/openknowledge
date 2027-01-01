import type { UseToastManagerReturnValue } from '@base-ui/react/toast';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import type { I18n, MessageDescriptor } from '@lingui/core';
import type { ReactNode } from 'react';
import { getBrainScopeGeneration, registerBrainScopeReset, type ShownBrain } from './brain-scope';
import { pageAccountGone, subscribeAccountSession } from './page-account';

export type ToastId = string & { readonly __brand: 'ToastId' };

export function toastId(key: string): ToastId {
  return `toast:${key}` as ToastId;
}

type ActionCompletion = 'close' | 'keep';

interface SelectableAction {
  readonly ariaLabel?: (translate: I18n['_']) => string;
  readonly onSelect: (invoker: HTMLElement) => void;
  readonly busy?: boolean;
  readonly completion?: ActionCompletion;
}

export type ToastAction =
  | ({ readonly kind: 'retry'; readonly label?: string | MessageDescriptor } & SelectableAction)
  | ({
      readonly kind: 'act' | 'page' | 'leave-app';
      readonly label: string | MessageDescriptor;
    } & SelectableAction)
  | {
      readonly kind: 'external';
      readonly label: string | MessageDescriptor;
      readonly href: string;
      readonly onActivate?: () => void;
      readonly onFollow?: (accepted: boolean) => void;
      readonly completion?: ActionCompletion;
    }
  | { readonly kind: 'owned'; readonly control: ReactNode };

export type NoticeTone = 'default' | 'success' | 'info' | 'warning' | 'error';

export interface Notice {
  readonly scope?: 'brain' | 'window' | 'account';
  readonly id?: ToastId;
  readonly title: ReactNode;
  readonly copyDetail?: string;
  readonly description?: ReactNode;
  readonly tone?: NoticeTone;
  readonly leading?:
    | { readonly avatar: ReactNode }
    | { readonly mascot: ReactNode }
    | 'spinner'
    | 'lock'
    | 'none';
  readonly testId?: string;
  readonly actions?: {
    readonly main: ToastAction & { readonly key?: string };
    readonly others?: readonly (ToastAction & { readonly key: string })[];
  };
  readonly lifetime?:
    | { readonly kind: 'timed'; readonly ms?: number }
    | { readonly kind: 'until-closed' | 'until-cleared' | 'loading' };
  readonly onDismiss?: () => void;
  readonly onExpire?: () => void;
}

export function noticeScopeOf(brain: ShownBrain | null): 'account' | undefined {
  return brain?.kind === 'cloud' ? 'account' : undefined;
}

export interface NoticeGroup {
  readonly kind: string;
  readonly summary: (count: number) => ReactNode;
  readonly actions?: Notice['actions'];
}

export interface GroupedNotice extends Pick<Notice, 'scope' | 'title' | 'description' | 'tone'> {
  readonly group: NoticeGroup;
  readonly id?: never;
  readonly lifetime?:
    | { readonly kind: 'timed'; readonly ms?: number }
    | { readonly kind: 'until-closed' };
}

export interface GroupedNoticeLine {
  readonly key: number;
  readonly title: ReactNode;
  readonly description?: ReactNode;
}

const DEFAULT_NOTICE_DURATION = 4000;

export interface PresentedNotice extends Notice {
  readonly id: ToastId;
  readonly duration: number;
  readonly quiet: boolean;
  readonly lines?: readonly GroupedNoticeLine[];
}

interface OpenGroup {
  readonly id: ToastId;
  readonly count: number;
  readonly lines: readonly GroupedNoticeLine[];
  readonly untilClosed: boolean;
}
type ToastHost = Pick<UseToastManagerReturnValue<PresentedNotice>, 'add' | 'close'>;

// precedent #project-scope-as-one-unit app-wide: startup warnings belong to the renderer window across brain switches.
const notices = new Map<ToastId, PresentedNotice>();
// precedent #project-scope-as-one-unit app-wide: the toast provider lives at the window root.
let host: ToastHost | undefined;
const groups = new Map<string, OpenGroup>();

function deliver(to: ToastHost, notice: PresentedNotice) {
  to.add({
    id: notice.id,
    title: notice.title,
    description: notice.description,
    type: notice.tone,
    data: notice,
    onClose() {
      if (notices.get(notice.id) !== notice) return;
      notices.delete(notice.id);
      notice.onDismiss?.();
    },
  });
}

export function isNoticeActive(
  id: ToastId,
  lifetime?: NonNullable<Notice['lifetime']>['kind'],
): boolean {
  const notice = notices.get(id);
  return (
    notice !== undefined &&
    (lifetime === undefined || (notice.lifetime?.kind ?? 'timed') === lifetime)
  );
}

export function hasActiveNotices(): boolean {
  return notices.size > 0;
}

export function attachToastHost(to: ToastHost) {
  let attached = true;
  queueMicrotask(() => {
    if (!attached) return;
    host = to;
    for (const notice of notices.values()) deliver(to, notice);
  });
  return () => {
    attached = false;
    if (host === to) {
      host = undefined;
      notices.clear();
    }
  };
}

function publish(notice: Notice, quiet: boolean, lines?: readonly GroupedNoticeLine[]): ToastId {
  const id = notice.id ?? toastId(randomUUID());
  const { lifetime = { kind: 'timed' } } = notice;
  const ms = lifetime.kind === 'timed' ? (lifetime.ms ?? DEFAULT_NOTICE_DURATION) : 0;
  if (lifetime.kind === 'timed' && !(Number.isFinite(ms) && ms > 0))
    throw new RangeError('A timed toast needs a positive finite duration');
  if (notice.scope === 'account' && pageAccountGone()) return id;
  const current: PresentedNotice = { ...notice, id, duration: ms, quiet, lines };
  notices.set(id, current);
  if (host) deliver(host, current);
  return id;
}

function sameLine(a: GroupedNoticeLine, b: GroupedNoticeLine): boolean {
  return typeof a.title === 'string' && a.title === b.title && a.description === b.description;
}

function newestNotice(): ToastId | undefined {
  let newest: ToastId | undefined;
  for (const id of notices.keys()) newest = id;
  return newest;
}

function publishGrouped({ group, title, description, tone, scope, lifetime }: GroupedNotice) {
  const key = `${group.kind}@${getBrainScopeGeneration()}${scope === 'account' ? '@account' : ''}`;
  const open = groups.get(key);
  const previous = open !== undefined && notices.has(open.id) ? open : undefined;
  const count = (previous?.count ?? 0) + 1;
  const line: GroupedNoticeLine = { key: count, title, description };
  const lines = previous?.lines ?? [];
  const inFront = previous !== undefined && newestNotice() === previous.id;
  if (previous !== undefined && !inFront) toast.clear(previous.id);
  const next: OpenGroup = {
    id: inFront ? previous.id : toastId(randomUUID()),
    count,
    lines: lines.some((shown) => sameLine(shown, line)) ? lines : [line, ...lines],
    untilClosed: previous?.untilClosed === true || lifetime?.kind === 'until-closed',
  };
  groups.set(key, next);
  const shared = {
    id: next.id,
    scope,
    tone,
    actions: group.actions,
    lifetime: next.untilClosed ? { kind: 'until-closed' as const } : lifetime,
  };
  return count === 1
    ? publish({ ...shared, title, description }, false)
    : publish({ ...shared, title: group.summary(count) }, false, next.lines);
}

export function showQuietFailure(
  notice: Pick<Notice, 'id' | 'title' | 'description' | 'onDismiss' | 'onExpire'>,
): ToastId {
  return publish({ ...notice, tone: 'error' }, true);
}

export const toast = {
  show(notice: Notice | GroupedNotice): ToastId {
    return 'group' in notice ? publishGrouped(notice) : publish(notice, false);
  },
  clear(id: ToastId) {
    if (notices.delete(id)) host?.close(id);
  },
  clearAccountNotices() {
    for (const notice of notices.values()) {
      if (notice.scope !== 'window') toast.clear(notice.id);
    }
  },
  clearAll() {
    notices.clear();
    host?.close();
  },
};

registerBrainScopeReset(() => {
  groups.clear();
  for (const notice of notices.values()) {
    if (notice.scope === 'brain') toast.clear(notice.id);
  }
});

subscribeAccountSession(() => {
  if (!pageAccountGone()) return;
  for (const notice of notices.values()) {
    if (notice.scope === 'account') toast.clear(notice.id);
  }
});

export function completeNotice(notice: PresentedNotice, cause: 'action' | 'expiry') {
  if (notices.get(notice.id) !== notice) return;
  toast.clear(notice.id);
  if (cause === 'expiry') notice.onExpire?.();
}
