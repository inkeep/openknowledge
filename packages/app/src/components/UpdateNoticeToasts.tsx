import { useLingui } from '@lingui/react';
import { use, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { requestOpenAgentChat } from '@/comments/open-agent-chat';
import { NoticeFocusAfterRemoval } from '@/components/notice-card';
import { Button } from '@/components/ui/base-button';
import { useAgentChatHost } from '@/lib/acp/thread-client';
import {
  pageShowsUpdate,
  requiredUpdateNoticeShown,
  usePageShowsUpdate,
  useRequiredUpdateNoticeShown,
} from '@/lib/page-update-offer';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type ToastAction, type ToastId, toast } from '@/lib/toast';
import { updateNoticeToastHosts } from '@/lib/update-check';
import {
  dismissNotice,
  getNoticesSnapshot,
  subscribeToNotices,
  useDownloadProgress,
} from '@/lib/update-notices-store';
import { waitingChatHost } from '@/lib/waiting-chat-open';
import { UpdateBlob, updateBlobDrawsAboveBody } from './UpdateBlob';
import { UpdateDownloadPercent, UpdateDownloadTrack } from './UpdateDownloadTrack';
import {
  pickActiveNotice,
  type UpdateNotice,
  type UpdateNoticeChat,
  updateNoticeText,
} from './UpdateNotices.shared';

interface UpdateOfferedBy {
  readonly requiredNotice: boolean;
  readonly page: boolean;
}

function pickToastedNotice(
  notices: readonly UpdateNotice[],
  offeredBy: UpdateOfferedBy,
): UpdateNotice | null {
  return pickActiveNotice(
    notices.filter(({ offerStep }) => {
      if (offerStep === undefined) return true;
      return !offeredBy.page && (offerStep !== 'ready' || !offeredBy.requiredNotice);
    }),
  );
}

function toastKind(notice: UpdateNotice): string {
  return notice.dismissible === false ? 'progress' : (notice.variant ?? 'info');
}

type ShownToast = { notice: UpdateNotice; toastId: ToastId };

function updatesInPlace(previous: UpdateNotice, next: UpdateNotice): boolean {
  return previous.id === next.id && toastKind(previous) === toastKind(next);
}

function isShowing(notice: UpdateNotice): boolean {
  return getNoticesSnapshot().includes(notice);
}

function closeNotice(notice: UpdateNotice): void {
  if (!isShowing(notice)) return;
  notice.onDismiss?.();
  dismissNotice(notice.id);
}

function updateToastAction(
  action: NonNullable<UpdateNotice['action']>,
  notice: UpdateNotice,
): ToastAction {
  if (action.kind === 'external') {
    const link = { kind: action.kind, href: action.href, label: action.label };
    const onFailure = action.onOpenFailure;
    if (action.keepOpen) return { ...link, completion: 'keep' };
    if (!onFailure) return { ...link, onActivate: () => closeNotice(notice) };
    return {
      ...link,
      completion: 'keep',
      onFollow: (accepted) => {
        if (accepted) closeNotice(notice);
        else if (isShowing(notice)) onFailure();
      },
    };
  }
  return {
    kind: action.kind,
    label: action.label,
    completion: action.keepOpen ? 'keep' : undefined,
    onSelect: () => {
      action.onClick();
      if (!action.keepOpen) closeNotice(notice);
    },
  };
}

function WaitingChatList({ chats }: { chats: readonly UpdateNoticeChat[] }) {
  const { _ } = useLingui();
  const focusAfterRemoval = use(NoticeFocusAfterRemoval);
  const shownHost = useAgentChatHost();
  const rowButtons = useRef(new Map<string, HTMLElement>());
  const lostFocus = useRef<{ id: string; button: HTMLElement } | null>(null);
  const listed = useRef(chats);
  useLayoutEffect(() => {
    const previous = listed.current;
    listed.current = chats;
    const lost = lostFocus.current;
    lostFocus.current = null;
    if (lost === null || lost.button.isConnected) return;
    const owner = lost.button.ownerDocument;
    if (owner.activeElement !== null && owner.activeElement !== owner.body) return;
    const at = previous.findIndex((chat) => chat.id === lost.id);
    const survivor = (candidates: readonly UpdateNoticeChat[]) =>
      candidates.map((chat) => rowButtons.current.get(chat.id)).find((button) => button);
    const next =
      survivor(previous.slice(at + 1)) ??
      survivor(previous.slice(0, Math.max(at, 0)).reverse()) ??
      focusAfterRemoval();
    next?.focus({ preventScroll: true });
  });
  return (
    <ul className="mt-2 flex flex-col gap-0.5" data-testid="update-waiting-chats">
      {chats.map((chat) => {
        const host = waitingChatHost(chat.brain, shownHost);
        const row = (
          <>
            <span className="min-w-0 truncate text-popover-foreground">{chat.title}</span>
            <span
              className={
                chat.emphasized
                  ? 'shrink-0 text-xs font-medium text-foreground'
                  : 'shrink-0 text-xs text-muted-foreground'
              }
            >
              {_(chat.why)}
            </span>
          </>
        );
        return (
          <li key={chat.id}>
            {host === null ? (
              <div className="flex items-baseline justify-between gap-3 px-1.5 py-1">{row}</div>
            ) : (
              <Button
                ref={(button) => {
                  if (button === null) return;
                  rowButtons.current.set(chat.id, button);
                  return () => {
                    if (rowButtons.current.get(chat.id) === button) {
                      rowButtons.current.delete(chat.id);
                    }
                    if (button.ownerDocument.activeElement === button) {
                      lostFocus.current = { id: chat.id, button };
                    }
                  };
                }}
                type="button"
                variant="ghost"
                onClick={() => requestOpenAgentChat(chat.id, host)}
                className="h-auto w-full items-baseline justify-between gap-3 rounded-sm px-1.5 py-1 text-left font-normal"
              >
                {row}
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function UpdateNoticeTitle({ notice }: { notice: UpdateNotice }) {
  const { _ } = useLingui();
  return updateNoticeText(notice, _);
}

function DownloadTitle({ notice }: { notice: UpdateNotice }) {
  const progress = useDownloadProgress();
  return (
    <span className="flex items-baseline justify-between gap-3">
      <span className="min-w-0">
        <UpdateNoticeTitle notice={notice} />
      </span>
      {progress === null ? null : <UpdateDownloadPercent percent={Math.floor(progress.percent)} />}
    </span>
  );
}

function DownloadDescription() {
  const progress = useDownloadProgress();
  return <UpdateDownloadTrack percent={progress === null ? null : Math.floor(progress.percent)} />;
}

function noticeMood(notice: UpdateNotice) {
  return notice.mood ?? (notice.variant === 'error' ? 'worried' : 'idle');
}

function noticeDescription(notice: UpdateNotice) {
  if (notice.showsDownloadProgress) return <DownloadDescription />;
  if (notice.chats) return <WaitingChatList chats={notice.chats} />;
  return notice.description && renderLocalizedMessage(notice.description);
}

function showUpdateToast(notice: UpdateNotice, id?: ToastId): ToastId {
  const close = () => closeNotice(notice);
  return toast.show({
    id,
    scope: 'window',
    title: notice.showsDownloadProgress ? (
      <DownloadTitle notice={notice} />
    ) : (
      <UpdateNoticeTitle notice={notice} />
    ),
    description: noticeDescription(notice),
    leading: notice.showsDownloadProgress
      ? 'none'
      : {
          mascot: <UpdateBlob mood={noticeMood(notice)} size={28} bounds="body-and-sides" />,
          headroom: updateBlobDrawsAboveBody(noticeMood(notice)),
        },
    tone: notice.variant,
    lifetime:
      notice.dismissible === false
        ? { kind: 'loading' }
        : notice.persistent
          ? { kind: 'until-closed' }
          : undefined,
    actions: notice.action && {
      main: updateToastAction(notice.action, notice),
      others: notice.secondaryAction && [
        { ...updateToastAction(notice.secondaryAction, notice), key: 'secondary' },
      ],
    },
    onDismiss: close,
    onExpire: close,
  });
}

export function UpdateNoticeToasts(): null {
  const notices = useSyncExternalStore(subscribeToNotices, getNoticesSnapshot, getNoticesSnapshot);
  const requiredNotice = useRequiredUpdateNoticeShown();
  const page = usePageShowsUpdate();
  const active = pickToastedNotice(notices, { requiredNotice, page });
  const shown = useRef<ShownToast | null>(null);
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const offeredBy = { requiredNotice: requiredUpdateNoticeShown(), page: pageShowsUpdate() };
      if (pickToastedNotice(getNoticesSnapshot(), offeredBy) !== active) return;
      const toasted = active;
      const previous = shown.current;
      if ((previous?.notice ?? null) === toasted) return;
      const inPlace =
        previous !== null && toasted !== null && updatesInPlace(previous.notice, toasted);
      if (previous !== null && !inPlace) toast.clear(previous.toastId);
      shown.current =
        toasted === null
          ? null
          : {
              notice: toasted,
              toastId: showUpdateToast(toasted, inPlace ? previous.toastId : undefined),
            };
    });
    return () => {
      cancelled = true;
    };
  }, [active]);
  useEffect(() => updateNoticeToastHosts.host(null), []);
  useEffect(
    () => () => {
      if (shown.current !== null) toast.clear(shown.current.toastId);
      shown.current = null;
    },
    [],
  );
  return null;
}
