import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, type ReactNode, useLayoutEffect, useRef } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { useInboxUnreadOnly } from './inbox-unread-preference';
import { type NotificationsSource, prefetchInbox } from './notification-queries';

const HOVER_INTENT_MS = 100;

export function InboxPopover({
  open,
  onOpenChange,
  trigger,
  label,
  inbox,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger: ReactElement;
  readonly label: string;
  readonly inbox?: {
    readonly source: NotificationsSource;
    readonly workspaceId: string;
    readonly unread: number | null;
  };
  readonly children: ReactNode;
}) {
  const client = useQueryClient();
  const unread = useInboxUnreadOnly();
  const accountId = inbox?.source.accountId;
  const workspaceId = inbox?.workspaceId;
  const count = inbox?.unread ?? 0;
  const hover = useRef<number | undefined>(undefined);
  const pending = useRef<ReturnType<typeof prefetchInbox>>(undefined);
  const prepare = useRef<((source: NotificationsSource) => void) | undefined>(undefined);

  function cancelHover() {
    window.clearTimeout(hover.current);
    hover.current = undefined;
  }

  useLayoutEffect(() => {
    if (open || !accountId || !workspaceId || count <= 0) return;
    prepare.current = (source) => {
      pending.current = prefetchInbox(client, source, { workspaceId, unread }) ?? pending.current;
    };
    return () => {
      window.clearTimeout(hover.current);
      prepare.current = undefined;
      pending.current?.discard();
      pending.current = undefined;
    };
  }, [client, accountId, workspaceId, count, unread, open]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        cancelHover();
        if (next) {
          pending.current?.open();
          pending.current = undefined;
        }
        onOpenChange(next);
      }}
    >
      <PopoverTrigger
        render={trigger}
        onPointerEnter={(event) => {
          if (inbox && prepare.current && event.pointerType === 'mouse' && event.buttons === 0) {
            cancelHover();
            hover.current = window.setTimeout(
              () => prepare.current?.(inbox.source),
              HOVER_INTENT_MS,
            );
          }
        }}
        onPointerLeave={cancelHover}
        onPointerCancel={cancelHover}
        onPointerDown={cancelHover}
        onFocus={(event) => {
          if (inbox && event.currentTarget.matches(':focus-visible')) {
            cancelHover();
            prepare.current?.(inbox.source);
          }
        }}
      />
      <PopoverContent
        align="end"
        aria-label={label}
        data-testid="inbox-popover"
        className="flex h-[min(36rem,var(--available-height))] w-110 max-w-[calc(100vw-1rem)] flex-col gap-0 p-0"
      >
        {open ? children : null}
      </PopoverContent>
    </Popover>
  );
}
