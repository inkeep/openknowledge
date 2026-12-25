import { Trans } from '@lingui/react/macro';
import { SidebarHeader, SidebarMenuSkeleton } from '@/components/ui/base-sidebar';
import { useAccountReturn } from './account-return';
import { ShellSettingsNav } from './ShellSettingsNav';
import type { ShellWorkspace } from './shell-lists';
import { shellBrainPath } from './shell-paths';
import { useLandingWorkspace } from './use-landing-workspace';

export function AccountSettingsNav({
  accountId,
  workspaces,
  workspacesFailed,
  settingsReturn,
}: {
  accountId: string;
  workspaces: readonly ShellWorkspace[] | null;
  workspacesFailed: boolean;
  settingsReturn: string | null;
}) {
  const origin = useAccountReturn();
  if (origin !== null) {
    const openedFrom =
      origin.project === undefined ? null : shellBrainPath(origin.workspace, origin.project);
    return (
      <ShellSettingsNav
        view="workspace"
        workspaceAlias={origin.workspace}
        returnPath={
          openedFrom === null || settingsReturn?.startsWith(`${openedFrom}/`)
            ? settingsReturn
            : openedFrom
        }
      />
    );
  }
  return (
    <AccountLandingSettingsNav
      accountId={accountId}
      workspaces={workspaces}
      workspacesFailed={workspacesFailed}
      settingsReturn={settingsReturn}
    />
  );
}

function AccountLandingSettingsNav({
  accountId,
  workspaces,
  workspacesFailed,
  settingsReturn,
}: {
  accountId: string;
  workspaces: readonly ShellWorkspace[] | null;
  workspacesFailed: boolean;
  settingsReturn: string | null;
}) {
  const landing = useLandingWorkspace(accountId, workspaces ?? [], workspaces !== null);
  if (!workspacesFailed && (workspaces === null || landing.data === undefined))
    return (
      <SidebarHeader>
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SidebarMenuSkeleton showIcon className="h-9" />
      </SidebarHeader>
    );
  return landing.data === undefined || landing.data === null ? (
    <ShellSettingsNav view="account" workspaceAlias={null} returnPath={settingsReturn} />
  ) : (
    <ShellSettingsNav
      view="workspace"
      workspaceAlias={landing.data.alias}
      returnPath={settingsReturn}
    />
  );
}
