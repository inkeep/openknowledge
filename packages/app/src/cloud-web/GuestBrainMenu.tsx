import { type CloudBrain, can, readBrainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { EllipsisIcon, LogOutIcon } from 'lucide-react';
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
import {
  brainActionOptions,
  guestBrainLeave,
  isOutdatedBrainAction,
} from '@/lib/data/brain-actions';
import { myBrainAccessReadOptions } from '@/lib/data/settings-reads';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { forgetBrainEntryAnswers } from './brain-entry';
import { type NavigationOrder, openPageThrough, takePlaceInNavigationOrder } from './brain-switch';
import { guestLeaveDestination } from './shared-files';
import { shellSettingsWriteHost } from './shell-data';
import { shellBrainPath, workspaceHomePath } from './shell-paths';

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
  const [review, setReview] = useState<string | null>(null);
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
  const openAfterLeaving = async (order: NavigationOrder) => {
    const destination = await guestLeaveDestination(accountId, workspaceId);
    if (order.superseded()) return;
    if (destination === 'stay' && !current) {
      triggerOrArrivalHeading(null)?.focus({ preventScroll: true });
      return;
    }
    const next =
      destination === 'home'
        ? { name: t`Home`, href: '/' }
        : destination === 'stay'
          ? { name: workspaceName, href: workspaceHomePath(workspaceAlias) }
          : { name: destination.name, href: workspaceHomePath(destination.alias) };
    void openPageThrough(router, next);
  };
  const change = useMutation({
    ...brainActionOptions(host, guestBrainLeave, scope),
    onMutate: () => takePlaceInNavigationOrder(router),
    onSuccess: (_left, _etag, order) => {
      setReview(null);
      forgetBrainEntryAnswers();
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'You left {brainName}' }), {
          brainName: renderEntityName(name),
        }),
        tone: 'success',
      });
      void openAfterLeaving(order);
    },
  });
  const capabilities = readBrainCapabilities(brain.capabilities);
  if (!can(capabilities, 'leave')) return null;
  const grant = access.data;
  const etag = grant?.kind === 'guest' && grant.accessFrom === 'brain' ? grant.etag : null;
  const role = grant?.kind === 'guest' ? roleName(grant.role) : null;
  const stale = isOutdatedBrainAction(change.error) || (review !== null && etag !== review);
  const confirm = () => {
    if (review !== null && !stale) change.mutate(review);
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
                <DropdownMenuItem variant="destructive" onClick={() => setReview(etag)}>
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
        title={<Trans>Leave {renderEntityName(name)}?</Trans>}
        action={t`Leave brain`}
        destructive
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
