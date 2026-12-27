import { threadTabState } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { ChevronLeft, ChevronRight, History, Pencil, Search, Trash2, X } from 'lucide-react';
import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import { ChatHistoryFilterMenu } from '@/components/acp/ChatHistoryFilterMenu';
import {
  ThreadTabIcon,
  ThreadTabPeek,
  ThreadTabScreenReaderStatus,
} from '@/components/acp/ThreadTabStatus';
import { THREAD_STATE_DOT_CLASSES } from '@/components/acp/thread-state';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from '@/components/ui/base-empty';
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from '@/components/ui/base-sidebar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { SECONDARY_PANEL_SURFACE_CLASS } from '@/components/ui/pane-card';
import { PanelError } from '@/components/ui/panel';
import {
  agentHostUnavailable,
  retryAgentHost,
  useAgentHostRetrying,
  useAgentHostUnavailable,
} from '@/lib/acp/agent-host';
import {
  type ChatHistoryGroup,
  type ChatHistorySection,
  chatHistoryGroups,
  type HistoryChat,
  type OtherBrainsList,
} from '@/lib/acp/chat-history';
import {
  type ChatScope,
  chooseChatActivity,
  DEFAULT_CHAT_SCOPE,
  useChatActivity,
} from '@/lib/acp/chat-history-filter';
import { changeChatOfPlace } from '@/lib/acp/chat-places';
import { setChatBrainCollapsed, useCollapsedChatBrains } from '@/lib/acp/collapsed-chat-brains';
import {
  type AgentThreadClient,
  type RenameOutcome,
  type ThreadListStatus,
  useAgentChatHost,
  useAgentThreadClient,
} from '@/lib/acp/thread-client';
import { threadChannelUnavailableCopy } from '@/lib/acp/thread-refusal-copy';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { timeAgo } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

interface ThreadHistoryContentProps {
  readonly sections: readonly ChatHistorySection[];
  readonly otherBrains?: OtherBrainsList;
  readonly scope?: ChatScope;
  readonly scopes?: readonly ChatScope[];
  readonly listStatus: ThreadListStatus;
  readonly openThreadIds: ReadonlySet<string>;
  readonly activeThreadId: string | null;
  readonly onSelectChat: SelectChat;
}

type SelectChat = (threadId: string, otherPlace: AgentChatHost | undefined) => void;

function useOtherPlace(host: AgentChatHost | undefined): AgentChatHost | undefined {
  return host === useAgentChatHost() ? undefined : host;
}

export type ThreadHistoryMode = 'cover' | 'docked';

interface ThreadHistorySearchState {
  readonly query: string;
  readonly setQuery: (query: string) => void;
}

const RELATIVE_TIME_TICK_MS = 30_000;
const NO_SCOPES: readonly ChatScope[] = [];

const ThreadHistorySearchContext = createContext<ThreadHistorySearchState | null>(null);

interface ThreadDeleteDialogController {
  readonly open: (thread: HistoryChat, otherPlace: AgentChatHost | undefined) => void;
}

export function ThreadHistorySearchProvider({
  scope,
  children,
}: {
  readonly scope: string | null;
  readonly children: ReactNode;
}): ReactNode {
  const [query, setQuery] = useState('');
  useEffect(() => {
    void scope;
    setQuery('');
  }, [scope]);
  return (
    <ThreadHistorySearchContext value={{ query, setQuery }}>{children}</ThreadHistorySearchContext>
  );
}

export function ThreadHistoryToggle({
  open,
  panelId,
  triggerRef,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly panelId: string;
  readonly triggerRef?: RefObject<HTMLButtonElement | null>;
  readonly onOpenChange: (open: boolean) => void;
}): ReactNode {
  const { t } = useLingui();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
            aria-label={t`Chat history`}
            aria-expanded={open}
            aria-controls={panelId}
            data-testid="agent-thread-history"
            onClick={() => onOpenChange(!open)}
          />
        }
      >
        <History aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>
        {t`Chat history`}
      </TooltipContent>
    </Tooltip>
  );
}

function ThreadDeleteDialog({
  controllerRef,
}: {
  readonly controllerRef: RefObject<ThreadDeleteDialogController | null>;
}): ReactNode {
  const { t } = useLingui();
  const [target, setTarget] = useState<{
    readonly thread: HistoryChat;
    readonly otherPlace: AgentChatHost | undefined;
  } | null>(null);
  const client = useAgentThreadClient();
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  useImperativeHandle(
    controllerRef,
    () => ({
      open: (thread, otherPlace) => {
        setRefusal(null);
        setTarget({ thread, otherPlace });
      },
    }),
    [],
  );

  if (target === null) return null;

  const { thread, otherPlace } = target;
  const refuse = (): void => {
    if (refusal !== null) flushSync(() => setRefusal(null));
    setRefusal(
      agentHostUnavailable()
        ? t`Couldn't delete the chat because the agent service didn't start. Choose Cancel, then Retry in Chat history, and delete it again.`
        : t`Couldn't delete the chat. Try again.`,
    );
  };
  const itemName = escapeNameForDisplay(thread.title);
  return (
    <ConfirmationDialog
      open
      onOpenChange={(open) => {
        if (!open) setTarget(null);
      }}
      onConfirm={() => {
        if (otherPlace === undefined) {
          if (client.deleteThread(thread.threadId)) setTarget(null);
          else refuse();
          return;
        }
        setPending(true);
        changeChatOfPlace(otherPlace, (owner) => owner.deleteThreadAndConfirm(thread.threadId))
          .then(
            () => setTarget(null),
            (error: unknown) => {
              console.warn('[agent-panel] deleting a chat of another brain failed:', error);
              refuse();
            },
          )
          .finally(() => setPending(false));
      }}
      pending={pending}
      pendingAction={t`Deleting`}
      failure={refusal}
      destructive
      scrollableHeader
      title={t`Delete chat?`}
      action={t`Delete`}
      description={t`Are you sure you want to delete ${itemName}? This action cannot be undone.`}
    />
  );
}

function ThreadHistoryRow({
  thread: listed,
  host,
  brainName,
  openAsTab,
  active,
  now,
  reasonId,
  openTabReason,
  deleteDialogRef,
  onSelectChat,
}: {
  readonly thread: HistoryChat;
  readonly host: AgentChatHost | undefined;
  readonly brainName: string | null;
  readonly openAsTab: boolean;
  readonly active: boolean;
  readonly now: number;
  readonly reasonId: string;
  readonly openTabReason: string;
  readonly deleteDialogRef: RefObject<ThreadDeleteDialogController | null>;
  readonly onSelectChat: SelectChat;
}): ReactNode {
  const { t, i18n } = useLingui();
  const client = useAgentThreadClient();
  const otherPlace = useOtherPlace(host);
  const [renamed, setRenamed] = useState<{ readonly from: string; readonly to: string } | null>(
    null,
  );
  if (renamed !== null && renamed.from !== listed.title) setRenamed(null);
  const thread = renamed?.from === listed.title ? { ...listed, title: renamed.to } : listed;
  const [draftTitle, setDraftTitle] = useState<string | null>(null);
  const cancelRenameRef = useRef(false);
  const [peekedAt, setPeekedAt] = useState(now);
  const needsYou = threadTabState(thread) === 'needs-you';
  const tabHost = openAsTab ? otherPlace : undefined;

  const rename = (title: string): void => {
    const asked = { from: listed.title, to: title };
    setRenamed(asked);
    const change = (owner: AgentThreadClient) =>
      owner.renameThreadAndConfirm(listed.threadId, title);
    (otherPlace === undefined ? change(client) : changeChatOfPlace(otherPlace, change))
      .catch((error: unknown): RenameOutcome => ({ kind: 'refused', reason: String(error) }))
      .then((outcome) => {
        const shown = outcome.kind === 'confirmed' ? { ...asked, to: outcome.title } : null;
        setRenamed((current) => (current === asked ? shown : current));
        if (outcome.kind === 'confirmed') return;
        console.warn('[agent-panel] renaming a chat was not confirmed:', outcome);
        toast.show({
          title:
            outcome.kind === 'refused'
              ? t`Couldn't rename the chat. Try again.`
              : t`There was a problem renaming the chat.`,
          tone: 'error',
        });
      });
  };

  if (draftTitle !== null) {
    const endRename = (): void => {
      const title = draftTitle.trim();
      if (!cancelRenameRef.current && title !== '' && title !== thread.title) rename(title);
      cancelRenameRef.current = false;
      setDraftTitle(null);
    };
    return (
      <SidebarMenuItem className="[contain-intrinsic-size:auto_2.25rem] [content-visibility:auto]">
        <div className="rounded-md bg-sidebar-accent p-1" data-testid="agent-thread-history-rename">
          <Input
            autoFocus
            value={draftTitle}
            aria-label={t`Chat name`}
            className="h-7 min-w-0 text-sm"
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                event.currentTarget.blur();
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                cancelRenameRef.current = true;
                event.currentTarget.blur();
              }
            }}
            onBlur={endRename}
            data-testid="agent-thread-history-rename-input"
          />
        </div>
      </SidebarMenuItem>
    );
  }

  const rowReasonId = `${reasonId}-${thread.threadId}`;
  const deleteBlocked = openAsTab || thread.archived !== true;
  const lastActivity = timeAgo(thread.lastActivityAt, i18n.locale, peekedAt) ?? '';
  return (
    <SidebarMenuItem
      // STOP: keep auto and the transition together. Without the transition, a click can crash the renderer. See "Paint locks" in editor/README.md.
      className={cn(
        'rounded-md [--thread-row-destructive-foreground:var(--sidebar-hover-destructive-foreground)] [--thread-row-foreground:var(--sidebar-hover-foreground)] [--thread-row-muted-foreground:var(--sidebar-hover-muted-foreground)] [contain-intrinsic-size:auto_2.25rem] [content-visibility:auto] [transition:content-visibility_0s_32ms_allow-discrete] focus-within:z-10 focus-within:[content-visibility:visible]',
        active
          ? 'bg-[var(--thread-row-bg)] [--thread-row-bg:var(--sidebar-selected)] [--thread-row-destructive-foreground:var(--sidebar-selected-destructive-foreground)] [--thread-row-foreground:var(--sidebar-selected-foreground)] [--thread-row-muted-foreground:var(--sidebar-selected-muted-foreground)]'
          : 'hover:bg-[var(--thread-row-bg)] focus-within:bg-[var(--thread-row-bg)] [--thread-row-bg:var(--sidebar-hover)]',
      )}
    >
      <Tooltip
        onOpenChange={(open) => {
          if (open) setPeekedAt(Date.now());
        }}
      >
        <TooltipTrigger
          render={
            <SidebarMenuButton
              type="button"
              size="default"
              isActive={active}
              aria-current={active ? 'true' : undefined}
              className="h-9 bg-transparent pr-2! text-sidebar-foreground hover:bg-transparent hover:text-[var(--thread-row-foreground)] active:bg-transparent data-active:bg-transparent data-active:text-[var(--thread-row-foreground)] data-active:hover:bg-transparent group-focus-within/menu-item:text-[var(--thread-row-foreground)] group-hover/menu-item:text-[var(--thread-row-foreground)]"
              onClick={() => onSelectChat(thread.threadId, otherPlace)}
              data-testid={`agent-thread-history-open-${thread.threadId}`}
            />
          }
        >
          <ThreadTabIcon
            info={thread}
            threadId={thread.threadId}
            tabHost={tabHost}
            surface="history"
          />
          <span className="min-w-0 flex-1 truncate text-start">{thread.title}</span>
          <span className="sr-only">
            <ThreadTabScreenReaderStatus
              info={thread}
              threadId={thread.threadId}
              tabHost={tabHost}
            />
          </span>
          <span className="shrink-0 text-2xs text-[var(--thread-row-muted-foreground)] motion-safe:transition-opacity group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0">
            {needsYou ? (
              <span className="text-sidebar-foreground" aria-hidden="true">
                {t`Needs you`}
              </span>
            ) : (
              timeAgo(thread.lastActivityAt, i18n.locale, now)
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="inline-start"
          sideOffset={8}
          aria-label={t`Last activity ${lastActivity}`}
        >
          <ThreadTabPeek
            info={thread}
            threadId={thread.threadId}
            label={thread.title}
            tabHost={tabHost}
            {...(brainName === null ? {} : { brain: brainName })}
          />
        </TooltipContent>
      </Tooltip>
      <SidebarMenuAction
        render={<div />}
        showOnHover
        className="pointer-events-none inset-y-0 top-0! inset-x-auto end-0! z-10 aspect-auto h-auto w-auto overflow-visible rounded-none rounded-e-md bg-[var(--thread-row-bg)] p-1 opacity-0 shadow-none before:pointer-events-none before:absolute before:inset-y-0 before:end-full before:w-8 before:bg-[linear-gradient(to_right,transparent,var(--thread-row-bg))] after:hidden hover:bg-[var(--thread-row-bg)] group-focus-within/menu-item:pointer-events-auto group-hover/menu-item:pointer-events-auto rtl:before:bg-[linear-gradient(to_left,transparent,var(--thread-row-bg))]"
      >
        <div className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t`Rename ${thread.title}`}
                  className="rounded-sm bg-transparent text-[var(--thread-row-muted-foreground)] shadow-none hover:bg-transparent dark:hover:bg-transparent hover:text-[var(--thread-row-foreground)]"
                  onClick={() => {
                    cancelRenameRef.current = false;
                    setDraftTitle(thread.title);
                  }}
                  data-testid={`agent-thread-history-rename-${thread.threadId}`}
                />
              }
            >
              <Pencil className="size-3" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={8}>
              {t`Rename chat`}
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={<span className={cn('inline-flex', deleteBlocked && 'cursor-not-allowed')} />}
            >
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t`Delete ${thread.title}`}
                aria-disabled={deleteBlocked || undefined}
                aria-describedby={deleteBlocked ? rowReasonId : undefined}
                className={cn(
                  deleteBlocked
                    ? 'pointer-events-none cursor-not-allowed bg-transparent text-muted-foreground/35 shadow-none hover:bg-transparent hover:text-muted-foreground/35 active:translate-y-0'
                    : 'rounded-sm bg-transparent text-[var(--thread-row-muted-foreground)] shadow-none hover:bg-transparent dark:hover:bg-transparent hover:text-[var(--thread-row-destructive-foreground)]',
                )}
                onClick={() => {
                  if (deleteBlocked) return;
                  deleteDialogRef.current?.open(thread, otherPlace);
                }}
                data-testid={`agent-thread-history-delete-${thread.threadId}`}
              >
                <Trash2 className="size-3" aria-hidden="true" />
              </Button>
              {deleteBlocked ? (
                <span id={rowReasonId} className="sr-only">
                  {openTabReason}
                </span>
              ) : null}
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={8}>
              {deleteBlocked ? openTabReason : t`Delete chat`}
            </TooltipContent>
          </Tooltip>
        </div>
      </SidebarMenuAction>
    </SidebarMenuItem>
  );
}

function ChatBrainHeading({
  group,
  labelId,
  collapsible,
  open,
}: {
  readonly group: ChatHistoryGroup;
  readonly labelId: string;
  readonly collapsible: boolean;
  readonly open: boolean;
}): ReactNode {
  const { needYou } = group;
  const name = (
    <span id={labelId} className="flex min-w-0 flex-1">
      <span className={cn('truncate', group.workspace !== undefined && 'text-sidebar-foreground')}>
        {group.name}
      </span>
      {group.workspace === undefined ? null : (
        <span className="max-w-1/2 shrink-0 overflow-hidden text-ellipsis whitespace-pre">
          {` · ${group.workspace}`}
        </span>
      )}
    </span>
  );
  const content = collapsible ? (
    <CollapsibleTrigger className="group/brain flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 text-start outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring">
      <ChevronRight
        className="size-3 shrink-0 motion-safe:transition-transform group-data-panel-open/brain:rotate-90 rtl:rotate-180 rtl:group-data-panel-open/brain:rotate-90"
        aria-hidden="true"
      />
      {name}
      {open || needYou === 0 ? null : (
        <span className="ms-auto flex shrink-0 items-center gap-1 text-2xs tabular-nums">
          <span
            className={cn('size-1.5 rounded-full', THREAD_STATE_DOT_CLASSES['needs-you'])}
            aria-hidden="true"
          />
          <span aria-hidden="true">{needYou}</span>
          <span className="sr-only">
            {plural(needYou, { one: ', # chat needs you', other: ', # chats need you' })}
          </span>
        </span>
      )}
    </CollapsibleTrigger>
  ) : (
    name
  );
  return (
    <SidebarGroupLabel
      render={<h2>{content}</h2>}
      className="px-1 font-normal text-muted-foreground text-xs"
    />
  );
}

type ThreadHistoryPanelProps = ThreadHistoryContentProps & {
  readonly mode: ThreadHistoryMode;
  readonly panelId: string;
  readonly onDismiss: () => void;
  readonly newChatControl?: ReactNode;
};

export function ThreadHistoryPanel(props: ThreadHistoryPanelProps): ReactNode {
  return (
    <SidebarProvider className="h-full min-h-0">
      <ThreadHistoryAside {...props} />
    </SidebarProvider>
  );
}

function ThreadHistoryAside({
  sections,
  otherBrains = { state: 'listed' },
  scope = DEFAULT_CHAT_SCOPE,
  scopes = NO_SCOPES,
  listStatus,
  openThreadIds,
  activeThreadId,
  onSelectChat,
  mode,
  panelId,
  onDismiss,
  newChatControl,
}: ThreadHistoryPanelProps): ReactNode {
  const { t, i18n } = useLingui();
  const agentHostUnavailable = useAgentHostUnavailable();
  const search = use(ThreadHistorySearchContext);
  if (search === null) throw new Error('ThreadHistoryPanel requires ThreadHistorySearchProvider');
  const { query, setQuery } = search;
  const [now, setNow] = useState(() => Date.now());
  const deleteDialogRef = useRef<ThreadDeleteDialogController>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openedInModeRef = useRef(mode);
  const reasonId = useId();
  const openTabReason = t`Close this chat's tab to delete it`;
  const noTabReason = t`Open this chat, then close its tab to delete it`;
  const unavailable = agentHostUnavailable || listStatus === 'unreachable';
  const loading = listStatus === 'loading' && !unavailable;
  const collapsedBrains = useCollapsedChatBrains();
  const searching = query.trim() !== '';
  const activity = useChatActivity();
  const empty = sections.every((section) => section.chats.length === 0);
  const groups = chatHistoryGroups(sections, {
    query,
    locale: i18n.locale,
    order: scope === 'all' ? 'recent' : 'name',
    activity,
  });
  const clearQuery = (): void => {
    setQuery('');
    searchInputRef.current?.focus();
  };
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), RELATIVE_TIME_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    searchInputRef.current?.focus({ preventScroll: openedInModeRef.current === 'cover' });
  }, []);
  return (
    <aside
      id={panelId}
      aria-label={t`Chat history`}
      className={cn(
        'flex h-full min-h-0 w-full flex-col text-sidebar-foreground [--sidebar-accent-foreground:var(--foreground)]',
        SECONDARY_PANEL_SURFACE_CLASS,
      )}
      data-testid="agent-thread-history-panel"
      data-history-mode={mode}
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          isImeCompositionKey(event) ||
          event.defaultPrevented ||
          isOverlayLayerOpen()
        )
          return;
        event.preventDefault();
        onDismiss();
      }}
    >
      <SidebarHeader className="shrink-0 gap-0">
        {mode === 'cover' ? (
          <div className="mb-2 flex h-8 items-center gap-1">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t`Back`}
                    data-testid="agent-thread-history-back"
                    onClick={() => onDismiss()}
                  />
                }
              >
                <ChevronLeft aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={8}>
                {t`Back`}
              </TooltipContent>
            </Tooltip>
            <h2 className="font-mono text-xs font-normal uppercase tracking-wide text-muted-foreground">
              {t`Chat history`}
            </h2>
          </div>
        ) : null}
        <div className="flex items-center gap-1">
          <InputGroup className="min-w-0 flex-1 border-none bg-muted-foreground/5">
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              ref={searchInputRef}
              type="search"
              className="placeholder:text-desk-muted-foreground [&::-webkit-search-cancel-button]:hidden"
              name="chat-history-search"
              autoComplete="off"
              spellCheck={false}
              value={query}
              aria-label={t`Search chat history`}
              placeholder={t`Search chats`}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query !== '' ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t`Clear history search`}
                  onClick={clearQuery}
                >
                  <X aria-hidden="true" />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          <ChatHistoryFilterMenu scope={scope} scopes={scopes} activity={activity} />
        </div>
      </SidebarHeader>
      <SidebarContent className="px-1 pb-1 scroll-fade-mask">
        <div
          role="status"
          aria-atomic="true"
          aria-busy={loading}
          className={empty ? 'flex min-h-0 flex-1 flex-col' : undefined}
        >
          {agentHostUnavailable || (empty && !loading && otherBrains.state === 'listed') ? (
            <Empty className="min-h-32 p-4">
              <EmptyHeader>
                <EmptyTitle
                  render={
                    <h2>{unavailable ? threadChannelUnavailableCopy() : t`No chats yet.`}</h2>
                  }
                  className="font-normal text-muted-foreground"
                />
              </EmptyHeader>
              {agentHostUnavailable ? (
                <EmptyContent>
                  <AgentHostRetry onLeave={() => searchInputRef.current?.focus()} />
                </EmptyContent>
              ) : null}
            </Empty>
          ) : !empty && groups.length === 0 ? (
            <Empty className="min-h-32 p-4">
              <EmptyHeader>
                <EmptyTitle
                  render={<h2>{searching ? t`No chats match your search` : t`No active chats`}</h2>}
                  className="font-normal text-muted-foreground"
                />
              </EmptyHeader>
              {activity === 'active' ? (
                <EmptyContent>
                  <ShowAllChats onLeave={() => searchInputRef.current?.focus()} />
                </EmptyContent>
              ) : null}
            </Empty>
          ) : null}
          {agentHostUnavailable ? null : otherBrains.state === 'loading' ? (
            <p className="px-2 py-1.5 text-muted-foreground text-xs">
              {t`Loading chats from other brains…`}
            </p>
          ) : otherBrains.state === 'failed' ? (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5">
              <PanelError>{t`Some brains' chats couldn't be loaded.`}</PanelError>
              <RetryButton
                label={t`Try again`}
                onRetry={otherBrains.retry}
                onLeave={() => searchInputRef.current?.focus()}
              />
            </div>
          ) : null}
        </div>
        {groups.map((group) => {
          const labelId = `${reasonId}-${group.key}`;
          const named = group.name !== null;
          const collapsible = named && !searching;
          const open = !collapsible || !collapsedBrains.has(group.key);
          return (
            <Collapsible
              key={group.key}
              open={open}
              onOpenChange={(next) => setChatBrainCollapsed(group.key, !next)}
              render={<SidebarGroup className="mt-1 p-0 first:mt-0" />}
            >
              {named ? (
                <ChatBrainHeading
                  group={group}
                  labelId={labelId}
                  collapsible={collapsible}
                  open={open}
                />
              ) : null}
              <CollapsibleContent>
                <SidebarMenu
                  aria-labelledby={named ? labelId : undefined}
                  aria-label={named ? undefined : t`Chat history`}
                >
                  {group.chats.map((thread) => (
                    <ThreadHistoryRow
                      key={thread.threadId}
                      thread={thread}
                      host={group.host}
                      brainName={
                        group.workspace === undefined
                          ? group.name
                          : `${group.workspace} · ${group.name}`
                      }
                      openAsTab={openThreadIds.has(thread.threadId)}
                      active={activeThreadId === thread.threadId}
                      now={now}
                      reasonId={reasonId}
                      openTabReason={
                        openThreadIds.has(thread.threadId) ? openTabReason : noTabReason
                      }
                      deleteDialogRef={deleteDialogRef}
                      onSelectChat={onSelectChat}
                    />
                  ))}
                </SidebarMenu>
              </CollapsibleContent>
            </Collapsible>
          );
        })}
      </SidebarContent>
      {newChatControl != null ? (
        <SidebarFooter className="shrink-0 gap-0">{newChatControl}</SidebarFooter>
      ) : null}
      <ThreadDeleteDialog controllerRef={deleteDialogRef} />
    </aside>
  );
}

export function AgentHostRetry({
  onLeave,
  buttonRef,
}: {
  onLeave: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useLingui();
  const retrying = useAgentHostRetrying();
  return (
    <RetryButton
      label={retrying ? t`Retrying` : t`Retry`}
      disabled={retrying}
      onRetry={retryAgentHost}
      onLeave={onLeave}
      buttonRef={buttonRef}
    />
  );
}

function ShowAllChats({ onLeave }: { onLeave: () => void }) {
  const { t } = useLingui();
  return (
    <RetryButton
      label={t`Show inactive chats`}
      onRetry={() => chooseChatActivity('all')}
      onLeave={onLeave}
    />
  );
}

function RetryButton({
  label,
  disabled,
  onRetry,
  onLeave,
  buttonRef,
}: {
  label: string;
  disabled?: boolean;
  onRetry: () => void;
  onLeave: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const localRef = useRef<HTMLButtonElement>(null);
  const retryRef = buttonRef ?? localRef;
  const leave = useEffectEvent(onLeave);
  useLayoutEffect(() => {
    const retry = retryRef.current;
    return () => {
      if (retry?.contains(document.activeElement)) leave();
    };
  }, [retryRef]);
  return (
    <Button
      ref={retryRef}
      type="button"
      variant="outline"
      size="sm"
      disabled={disabled}
      focusableWhenDisabled
      onClick={onRetry}
    >
      {label}
    </Button>
  );
}
