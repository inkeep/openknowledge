import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { Bell } from 'lucide-react';
import { createContext, type MouseEvent, use, useLayoutEffect, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { refreshReads } from '@/lib/data/query-client';
import { workspacePeopleReads } from '@/lib/data/settings-keys';
import { InboxPanel, type InboxTargetOf } from '@/notifications/InboxPanel';
import { InboxPopover } from '@/notifications/InboxPopover';
import { NotificationCountBadge } from '@/notifications/NotificationBell';
import type { UnreadCounts } from '@/notifications/notification-queries';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { openBellPage } from './open-bell-page';
import { ShellInboxInvitations } from './ShellInboxInvitations';
import { useGuestWorkspace, useSharedFiles } from './shared-files';
import {
  shellNotificationsSource,
  type shellQueries,
  skippedAccountQuery,
  useSignedInAccount,
} from './shell-data';
import { type ShellWorkspace, shellBrains } from './shell-lists';
import { type ShellOpenBrain, shellBellDestination } from './shell-notifications';
import { useShellWorkspace } from './use-shell-location';

type ShellQueries = ReturnType<typeof shellQueries>;

const workspaceUnread = (counts: UnreadCounts) => counts.workspace;

export const ShellActionsHoldContext = createContext<() => () => void>(() => () => {});

type InboxWorkspace = Pick<ShellWorkspace, 'alias' | 'name' | 'workspaceId'> & {
  readonly guest?: true;
};

interface ShellBell {
  readonly accountId: string;
  readonly queries: ShellQueries;
  readonly workspace: InboxWorkspace;
  readonly openBrain: ShellOpenBrain | null;
  readonly unread: number;
  readonly unreadNotifications: number | null;
}

export function useShellBell(accountId: string | null): ShellBell | null {
  const {
    queries,
    workspace: membership,
    memberships,
    route,
    openBrain,
  } = useShellWorkspace(accountId);
  const shared = useGuestWorkspace(
    accountId,
    memberships !== null && membership === undefined ? route.workspaceAlias : null,
    memberships,
  );
  const workspace: InboxWorkspace | undefined =
    membership ?? (shared.kind === 'guest' ? { ...shared.workspace, guest: true } : undefined);
  const inWorkspace = workspace !== undefined;
  const counted = useQueries({
    queries: (queries === null || workspace === undefined ? [] : [queries]).map((q) => ({
      ...q.unreadCounts(workspace?.workspaceId ?? null),
      select: workspaceUnread,
    })),
  }).at(0);
  const offers = useQuery({
    ...(queries?.brainOffers() ?? skippedAccountQuery),
    enabled: inWorkspace,
  });
  const invitations = useQuery({
    ...(queries?.invitationsForYou() ?? skippedAccountQuery),
    enabled: inWorkspace,
  });
  if (accountId === null || workspace === undefined || queries === null) return null;
  const pendingInvitations = invitations.data?.totalCount ?? invitations.data?.items.length ?? 0;
  const unreadNotifications = counted?.data ?? null;
  return {
    accountId,
    queries,
    workspace,
    openBrain,
    unread: (unreadNotifications ?? 0) + pendingInvitations + (offers.data?.length ?? 0),
    unreadNotifications,
  };
}

export function ShellWorkspaceBell() {
  const bell = useShellBell(useSignedInAccount().data?.id ?? null);
  if (bell === null) return null;
  return <WorkspaceBell key={bell.workspace.workspaceId} bell={bell} />;
}

function WorkspaceBell({
  bell: { accountId, queries, workspace, openBrain, unread, unreadNotifications },
}: {
  bell: ShellBell;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const holdActions = use(ShellActionsHoldContext);
  useLayoutEffect(() => (open ? holdActions() : undefined), [open, holdActions]);
  const workspaceName = workspace.name;
  const label =
    unread > 0 ? t`Inbox (${plural(unread, { one: '# unread', other: '# unread' })})` : t`Inbox`;

  return (
    <Tooltip>
      <InboxPopover
        inbox={{
          source: shellNotificationsSource(accountId),
          workspaceId: workspace.workspaceId,
          unread: unreadNotifications,
        }}
        open={open}
        onOpenChange={setOpen}
        label={t`Inbox for ${workspaceName}`}
        trigger={
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label={label}
                data-testid="notification-bell"
                // oxlint-disable-next-line shadcn/no-restyle -- Hover background matches the sidebar on the desk. No desk ghost variant yet.
                className="relative size-7 shrink-0 hover:bg-accent pointer-coarse:size-10"
              />
            }
          >
            <Bell aria-hidden="true" className="size-4" />
            <NotificationCountBadge unread={unread} />
          </TooltipTrigger>
        }
      >
        <WorkspaceInbox
          accountId={accountId}
          queries={queries}
          workspace={workspace}
          openBrain={openBrain}
          unreadNotifications={unreadNotifications}
          onNavigate={() => setOpen(false)}
        />
      </InboxPopover>
      <TooltipContent hidden={open}>
        <Trans>Inbox</Trans>
      </TooltipContent>
    </Tooltip>
  );
}

function WorkspaceInbox({
  accountId,
  queries,
  workspace,
  openBrain,
  unreadNotifications,
  onNavigate,
}: {
  accountId: string;
  queries: ShellQueries;
  workspace: InboxWorkspace;
  openBrain: ShellOpenBrain | null;
  unreadNotifications: number | null;
  onNavigate: () => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const brainsOptions = queries.brains(workspace.workspaceId);
  const brainsQuery = useQuery({ ...brainsOptions, enabled: !workspace.guest });
  const discovery = useQuery({ ...queries.discoveredBrains(), enabled: workspace.guest === true });
  const items = workspace.guest
    ? discovery.data?.items.filter((brain) => brain.workspaceId === workspace.workspaceId)
    : brainsQuery.data?.items;
  const brains = items === undefined ? null : shellBrains({ items });
  const sharedFiles = useSharedFiles(accountId).files;

  const targetOf: InboxTargetOf = (entry, markRead) => {
    const destination = shellBellDestination(entry, {
      workspace,
      brains,
      openBrain,
      sharedFiles,
    });
    const place =
      entry.subject?.kind === 'document' || entry.eventName === 'brain_role_changed'
        ? undefined
        : brains?.find((brain) => brain.brainId === entry.brainId)?.name;
    if (destination === null) return { kind: 'inert', place };
    return {
      kind: 'link',
      href: destination.href,
      place,
      onOpen: (event: MouseEvent<HTMLAnchorElement>) => {
        if (entry.subject?.kind !== 'comment_thread' || isDesktopPage()) void markRead();
        if (destination.kind === 'open-project') {
          onNavigate();
          return;
        }
        if (!isPlainActivation(event)) return;
        event.preventDefault();
        onNavigate();
        if (destination.kind === 'page') {
          if (destination.page === 'members')
            refreshReads(queryClient, workspacePeopleReads(accountId, workspace.workspaceId));
          void openBellPage(router, workspace, destination);
          return;
        }
        const refreshBrains = () => {
          void queryClient.invalidateQueries({
            queryKey: workspace.guest
              ? queries.discoveredBrains().queryKey
              : brainsOptions.queryKey,
          });
        };
        if (destination.kind === 'shared-file') {
          void switchToBrain(router, {
            ...destination.target,
            brainId: null,
            name: destination.name,
            focus: 'stay',
          });
          return;
        }
        void switchToBrain(router, {
          workspace: workspace.alias,
          brain: destination.brain.alias,
          brainId: destination.brain.brainId,
          name: destination.brain.name,
          refreshBrains,
          focus: 'stay',
          hash: destination.hash,
        });
      },
    };
  };

  return (
    <InboxPanel
      source={shellNotificationsSource(accountId)}
      scope={{ workspaceId: workspace.workspaceId }}
      unread={unreadNotifications}
      targetOf={targetOf}
      invitations={
        <ShellInboxInvitations accountId={accountId} shownWorkspaceId={workspace.workspaceId} />
      }
    />
  );
}
