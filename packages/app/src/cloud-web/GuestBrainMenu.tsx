import { type CloudBrain, can, readBrainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { EllipsisIcon, EyeIcon, LogOutIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { SidebarMenuAction } from '@/components/ui/base-sidebar';
import { recheckBrainAccess } from '@/lib/brain-admission';
import {
  brainActionOptions,
  guestBrainLeave,
  guestSwitchToViewer,
  isOutdatedBrainAction,
} from '@/lib/data/brain-actions';
import { myBrainAccessReadOptions } from '@/lib/data/settings-reads';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { forgetBrainEntryAnswers } from './brain-entry';
import { openPageThrough, switchToWorkspace, takePlaceInNavigationOrder } from './brain-switch';
import { guestEditorAccess, guestLeaveDestination } from './shared-files';
import { shellSettingsWriteHost } from './shell-data';
import { shellBrainPath } from './shell-paths';

export function GuestBrainMenu({
  accountId,
  brain,
  current,
}: {
  accountId: string;
  brain: CloudBrain;
  current: boolean;
}) {
  const { t } = useLingui();
  const roleName = useBrainRoleLabel();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<{ action: 'leave' | 'demote'; etag: string } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const { id: brainId, workspaceId, workspaceAlias, workspaceName, name } = brain;
  const host = shellSettingsWriteHost(accountId);
  const scope = {
    layer: 'project',
    accountId,
    workspaceId,
    brainId,
    brainPath: shellBrainPath(workspaceAlias, brain.alias),
  } as const;
  const access = useQuery({
    ...myBrainAccessReadOptions(host, scope),
    enabled: open || review !== null,
  });
  const change = useMutation(
    brainActionOptions(
      host,
      review?.action === 'leave' ? guestBrainLeave : guestSwitchToViewer,
      scope,
    ),
  );
  const capabilities = readBrainCapabilities(brain.capabilities);
  if (!can(capabilities, 'leave')) return null;
  const grant = access.data;
  const etag = grant?.kind === 'guest' && grant.accessFrom === 'brain' ? grant.etag : null;
  const role = grant?.kind === 'guest' ? roleName(grant.role) : null;
  const leave = review?.action === 'leave';
  const stale = isOutdatedBrainAction(change.error) || (review !== null && etag !== review.etag);
  const confirm = () => {
    if (!review || stale) return;
    change.mutate(review.etag, {
      onSuccess: async () => {
        setReview(null);
        forgetBrainEntryAnswers();
        if (!leave) {
          if (current) void recheckBrainAccess('authorization-changed');
          return;
        }
        const order = takePlaceInNavigationOrder(router);
        const destination = await guestLeaveDestination(accountId, workspaceId);
        if (order.superseded()) return;
        if (destination === 'home') {
          void openPageThrough(router, { name: t`Home`, href: '/' });
          return;
        }
        if (destination === 'stay' && !current) return;
        void switchToWorkspace(router, {
          workspace: destination === 'stay' ? workspaceAlias : destination.alias,
          name: destination === 'stay' ? workspaceName : destination.name,
          landing: async () => null,
        });
      },
    });
  };
  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          if (next) change.reset();
          setOpen(next);
        }}
      >
        <DropdownMenuTrigger
          render={<SidebarMenuAction ref={trigger} aria-label={t`My access to ${name}`} />}
        >
          <EllipsisIcon aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuGroup>
            {access.isPending ? (
              <DropdownMenuItem disabled>
                <Trans>Loading</Trans>
              </DropdownMenuItem>
            ) : access.isError || !etag || !role ? (
              <DropdownMenuItem onClick={() => void access.refetch()}>
                <Trans>Retry</Trans>
              </DropdownMenuItem>
            ) : (
              <>
                <DropdownMenuLabel>
                  <Trans>My access · {role}</Trans>
                </DropdownMenuLabel>
                {grant?.kind === 'guest' && grant.role === 'editor' && guestEditorAccess(brain) && (
                  <DropdownMenuItem onClick={() => setReview({ action: 'demote', etag })}>
                    <EyeIcon aria-hidden />
                    <Trans>Switch to Viewer</Trans>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setReview({ action: 'leave', etag })}
                >
                  <LogOutIcon aria-hidden />
                  <Trans>Leave brain</Trans>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmationDialog
        open={review !== null}
        onOpenChange={(next) => {
          if (!next) setReview(null);
        }}
        onConfirm={confirm}
        title={
          leave ? (
            <Trans>Leave {renderEntityName(name)}?</Trans>
          ) : (
            <Trans>Switch to Viewer in {renderEntityName(name)}?</Trans>
          )
        }
        description={leave ? undefined : t`You and your agents will lose edit access.`}
        action={leave ? t`Leave brain` : t`Switch to Viewer`}
        destructive={leave}
        outlineAction={!leave}
        pending={change.isPending}
        available={!stale}
        failure={
          stale
            ? t`Access changed. Review it again.`
            : change.isError
              ? t`Check your access and try again.`
              : null
        }
        finalFocus={() => trigger.current}
      />
    </>
  );
}
