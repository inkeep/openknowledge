import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { ArrowLeftIcon } from 'lucide-react';
import { type ComponentProps, useSyncExternalStore } from 'react';
import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
} from '@/components/ui/base-sidebar';
import {
  ShellSidebarGroupLabel,
  ShellSidebarMenuButton,
  ShellSidebarMenuIcon,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { brainAddressOfRoute, routeOfBrainAddress } from '@/lib/app-route';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { subscribeShownBrain } from '@/lib/brain-scope';
import { docPathFromHash } from '@/lib/doc-hash';
import {
  type SettingsSearch,
  useSettingsSearching,
  useSettingsSearchValue,
} from '@/settings/search/settings-search';
import { AccountPagesNav } from './AccountPagesNav';
import { type AccountReturn, useAccountReturn } from './account-return';
import { isPlainActivation, requestArrivalFocus, switchToBrain } from './brain-switch';
import { goToThisComputerHome, switchToLocalBrain } from './desktop-window/local-brain-navigation';
import type { ShellRouter } from './router';
import { SettingsNavItem } from './SettingsNavItem';
import { SettingsSearchMenuResults, SettingsSidebarSearch } from './SettingsSearch';
import { useSettingsLayerLabel } from './settings-layer-label';
import { type SettingsLayer, type SettingsLayerGroup, settingsGroups } from './settings-sections';
import { sharedFileTarget } from './shared-file-target';
import { type GuestWorkspace, useGuestWorkspace, useSharedFiles } from './shared-files';
import { shellQueries, skippedAccountQuery, useSignedInAccount } from './shell-data';
import { type ShellWorkspace, shellWorkspaces } from './shell-lists';
import { shellBrainPath, workspaceHomePath } from './shell-paths';
import {
  localBrainHref,
  THIS_COMPUTER_HOME_PATH,
  THIS_COMPUTER_SEGMENT,
} from './this-computer-paths';
import { useAccountSettingsPages } from './use-account-settings-pages';
import { useBillingConfigured } from './use-billing-configured';
import { useRouteWorkspace } from './use-route-workspace';
import { usePresentedRoute } from './use-shell-location';

type ShellSidebarMenuButtonRender = ComponentProps<typeof ShellSidebarMenuButton>['render'];

interface SettingsViewer {
  readonly member: boolean;
  readonly guest: GuestWorkspace | null;
  readonly guestBrainsKnown: boolean;
}

export function useSettingsViewer(
  workspaceAlias: string | null,
  workspace: ShellWorkspace | null,
): SettingsViewer {
  const account = useSignedInAccount();
  const accountId = workspaceAlias === null ? null : (account.data?.id ?? null);
  const listed = useQuery({
    ...(accountId === null ? skippedAccountQuery : shellQueries(accountId).workspaces()),
    enabled: accountId !== null,
  });
  const memberships = listed.data === undefined ? null : shellWorkspaces(listed.data);
  const guest = useGuestWorkspace(
    accountId,
    workspace === null ? workspaceAlias : null,
    memberships,
  );
  return {
    member: workspace !== null || memberships === null,
    guest: guest.kind === 'guest' ? guest.workspace : null,
    guestBrainsKnown: guest.kind === 'guest' ? guest.brainRolesKnown : guest.kind === 'none',
  };
}

const BACK_TO_BRAIN = msg`Back to brain`;
const BACK_TO_APP = msg`Back to app`;

function BackLink({
  label,
  href,
  open,
}: {
  label: MessageDescriptor;
  href: string;
  open: () => Promise<void>;
}) {
  const { t } = useLingui();
  return (
    <ShellSidebarMenuButton
      render={
        <a // oxlint-disable-line jsx-a11y/anchor-has-content -- Base UI's render merges the menu button's children into this anchor.
          href={href}
          onClick={(event) => {
            if (!isPlainActivation(event)) return;
            event.preventDefault();
            void open();
          }}
        />
      }
      // oxlint-disable-next-line shadcn/no-restyle -- Muted back link above the settings nav. No muted menu button variant yet.
      className="text-1sm text-muted-foreground"
    >
      <ShellSidebarMenuIcon>
        <ArrowLeftIcon
          aria-hidden="true"
          className="-translate-x-px rtl:translate-x-px rtl:rotate-180 group-data-[collapsible=icon]:translate-x-0"
        />
      </ShellSidebarMenuIcon>
      <span>{t(label)}</span>
    </ShellSidebarMenuButton>
  );
}

function backToHome(router: ShellRouter, workspaceAlias: string | null) {
  const href = workspaceAlias === null ? '/' : workspaceHomePath(workspaceAlias);
  return (
    <BackLink
      label={BACK_TO_APP}
      href={href}
      open={() => {
        if (workspaceAlias !== null) requestArrivalFocus(href);
        return router.navigate({ href });
      }}
    />
  );
}

function BackToWorkspace({
  workspaceAlias,
  brainAlias,
  route,
  homeAlias,
}: {
  workspaceAlias: string;
  brainAlias: string | undefined;
  route: string;
  homeAlias: string | null;
}) {
  const router = useRouter();
  const { workspace, brains, refetchBrains } = useRouteWorkspace(workspaceAlias);
  const { guest, guestBrainsKnown } = useSettingsViewer(workspaceAlias, workspace);
  const shared = useSharedFiles(useSignedInAccount().data?.id ?? null, { retryOnMount: false });
  const listArrived =
    workspace === null ? guestBrainsKnown : brains !== null && shared.status !== 'pending';
  const brain =
    guest === null
      ? brains?.find(({ alias, availability }) => alias === brainAlias && availability === 'ready')
      : guest.brains.find(({ alias }) => alias === brainAlias);
  const sharedPage = shared.files.find(({ url }) => {
    const target = sharedFileTarget(url);
    return (
      target?.workspace === workspaceAlias &&
      target.brain === brainAlias &&
      docPathFromHash(`#${target.hash}`) === docPathFromHash(route)
    );
  });
  if (brainAlias === undefined || (listArrived && brain === undefined && sharedPage === undefined))
    return backToHome(router, (workspace ?? guest)?.alias ?? homeAlias);
  return (
    <BackLink
      label={BACK_TO_BRAIN}
      href={brainAddressOfRoute(shellBrainPath(workspaceAlias, brainAlias), route)}
      open={() =>
        switchToBrain(router, {
          workspace: workspaceAlias,
          brain: brainAlias,
          name: brain?.name ?? sharedPage?.title ?? brainAlias,
          refreshBrains: refetchBrains,
          hash: route,
          focus: 'heading',
        })
      }
    />
  );
}

function BackFromSettings({
  homeAlias,
  returnPath,
}: {
  homeAlias: string | null;
  returnPath: string | null;
}) {
  const router = useRouter();
  const address = new URL(returnPath ?? '/', window.location.origin);
  const [place, brain] = address.pathname.split('/').filter(Boolean);
  const onThisComputer = place === THIS_COMPUTER_SEGMENT;
  if (place === undefined || (onThisComputer && window.okDesktop === undefined))
    return backToHome(router, homeAlias);
  const route =
    brain === undefined ? '' : routeOfBrainAddress(shellBrainPath(place, brain), address);
  if (!onThisComputer)
    return (
      <BackToWorkspace
        workspaceAlias={place}
        brainAlias={brain}
        route={route}
        homeAlias={homeAlias}
      />
    );
  if (brain === undefined)
    return (
      <BackLink
        label={BACK_TO_APP}
        href={`${THIS_COMPUTER_HOME_PATH}/`}
        open={() => goToThisComputerHome(router)}
      />
    );
  return (
    <BackLink
      label={BACK_TO_BRAIN}
      href={`${localBrainHref(brain)}${route}`}
      open={() => switchToLocalBrain(router, { brainId: brain, hash: route, focus: 'heading' })}
    />
  );
}

type ShellSettingsNavProps =
  | {
      view: 'account';
      workspaceAlias: null;
      returnPath: string | null;
    }
  | {
      view: 'workspace';
      workspaceAlias: string;
      returnPath: string | null;
    };

const NO_PAGES: ReturnType<SettingsSearch['pages']> = [];

const OTHER_LEVEL_ORDER: readonly SettingsLayer[] = [
  'project',
  'you-in-project',
  'workspace',
  'you-in-workspace',
  'account',
  'device',
];

function SearchedOtherLevels({ shown }: { readonly shown: readonly SettingsLayer[] }) {
  const layerLabel = useSettingsLayerLabel();
  const pages = useSettingsSearchValue((search) => search.pages(), NO_PAGES).filter(
    (page) => !shown.includes(page.section.layer),
  );
  return OTHER_LEVEL_ORDER.map((layer) => {
    const matched = pages.filter((page) => page.section.layer === layer);
    if (matched.length === 0) return null;
    const label = layerLabel(layer);
    return (
      <SidebarGroup key={layer}>
        <ShellSidebarGroupLabel>{label}</ShellSidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu aria-label={label}>
            {matched.map((page) => (
              <SettingsNavItem key={page.key} section={page.section} render={page.link} />
            ))}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    );
  });
}

function SettingsSectionGroups({
  groups,
  accountPages,
  accountReturn,
  sectionLink,
}: {
  readonly groups: readonly SettingsLayerGroup[];
  readonly accountPages: ReturnType<typeof useAccountSettingsPages>;
  readonly accountReturn: AccountReturn | null;
  readonly sectionLink: (sectionId: string) => ShellSidebarMenuButtonRender;
}) {
  const layerLabel = useSettingsLayerLabel();
  const { narrow } = useShellSidebar();
  const searching = useSettingsSearching();
  if (narrow && searching) return <SettingsSearchMenuResults />;
  return (
    <SidebarContent className="scroll-fade-mask">
      {groups.map((group) => {
        const pages =
          group.layer === 'account' || group.layer === 'device'
            ? accountPages.filter((page) => page.layer === group.layer)
            : null;
        if (pages?.length === 0) return null;
        const label = layerLabel(group.layer);
        return (
          <SidebarGroup key={group.layer}>
            <ShellSidebarGroupLabel>{label}</ShellSidebarGroupLabel>
            <SidebarGroupContent>
              {pages !== null ? (
                <AccountPagesNav origin={accountReturn} pages={pages} label={label} />
              ) : (
                <SidebarMenu aria-label={label}>
                  {group.sections.map((section) => (
                    <SettingsNavItem
                      key={section.id}
                      section={section}
                      render={sectionLink(section.id)}
                    />
                  ))}
                </SidebarMenu>
              )}
            </SidebarGroupContent>
          </SidebarGroup>
        );
      })}
      {searching ? <SearchedOtherLevels shown={groups.map((group) => group.layer)} /> : null}
    </SidebarContent>
  );
}

export function ShellSettingsNav({ view, workspaceAlias, returnPath }: ShellSettingsNavProps) {
  const { workspace } = useRouteWorkspace(workspaceAlias, view === 'workspace');
  const viewer = useSettingsViewer(workspaceAlias, workspace);
  const { settingsSection } = usePresentedRoute();
  const accountReturn = useAccountReturn({
    workspaceAlias,
    workspaceName: (workspace ?? viewer.guest)?.name ?? null,
    brainAlias: null,
    brainName: null,
  });
  const billingConfigured = useBillingConfigured();
  const accountPages = useAccountSettingsPages();
  const capabilities = useSyncExternalStore(
    subscribeShownBrain,
    brainCapabilities,
    brainCapabilities,
  );
  const groups = settingsGroups(
    view,
    {
      member: viewer.member,
      ...(workspace?.kind === undefined ? {} : { kind: workspace.kind }),
      canManageGuests: workspace?.canManageGuests === true,
      canUpdate: workspace?.canUpdate === true,
      pendingGeneral: workspace?.pendingGeneral,
      ...(billingConfigured === undefined ? {} : { billingConfigured }),
    },
    capabilities,
    settingsSection,
  );

  return (
    <>
      <SidebarHeader
        // oxlint-disable-next-line shadcn/no-restyle -- The first group's padding already separates it from the back link, so a full bottom pad leaves more space below it than above.
        className="pb-1"
      >
        <SettingsSidebarSearch
          back={
            <SidebarMenu>
              <SidebarMenuItem>
                <BackFromSettings homeAlias={workspaceAlias} returnPath={returnPath} />
              </SidebarMenuItem>
            </SidebarMenu>
          }
        />
      </SidebarHeader>
      <SettingsSectionGroups
        groups={groups}
        accountPages={accountPages}
        accountReturn={accountReturn}
        sectionLink={(sectionId) =>
          workspaceAlias === null ? undefined : (
            <Link
              to="/$workspace/~/settings/$"
              params={{ workspace: workspaceAlias, _splat: sectionId }}
            />
          )
        }
      />
    </>
  );
}
