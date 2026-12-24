import { Trans, useLingui } from '@lingui/react/macro';
import { onlineManager, useQuery } from '@tanstack/react-query';
import { Link, useRouteContext } from '@tanstack/react-router';
import { CloudOffIcon } from 'lucide-react';
import { type ReactNode, useEffect, useEffectEvent } from 'react';
import { AppUpdateAction } from '@/components/AppUpdateRequiredBanner';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { warnPublicApiFailure } from '@/lib/public-api-failure';
import { cn } from '@/lib/utils';
import { isPlainActivation, requestArrivalFocus } from './brain-switch';
import {
  deriveAccountFact,
  deriveHomeDestination,
  deriveWorkspacesFact,
  type HomeDestination,
  UNREAD,
} from './doorway-state';
import { ShellFrameless } from './ShellFrameless';
import { ShellPageState } from './ShellPageState';
import { useGuestShares } from './shared-files';
import {
  shellQueries,
  signedInSessionQueryOptions,
  skippedAccountQuery,
  useQueryOnline,
} from './shell-data';
import { shellWorkspaces } from './shell-lists';
import { workspaceHomePath } from './shell-paths';
import { useLandingWorkspaceAnswer } from './use-landing-workspace';
import { usePresentedRoute } from './use-shell-location';
import { type AppUpdateGuidance, workspaceListGuidance } from './workspace-list-guidance';

function useHomeDestination(workspaceAlias: string | null): HomeDestination {
  const ended = useAccountSessionEnded();
  const account = useQuery({
    ...signedInSessionQueryOptions(),
    enabled: !ended,
    retryOnMount: false,
  });
  const accountId =
    account.data?.status === 'signed-in' ? account.data.account.accountId : undefined;
  const listed = useQuery({
    ...(accountId === undefined ? skippedAccountQuery : shellQueries(accountId).workspaces()),
    enabled: accountId !== undefined,
    retryOnMount: false,
    refetchOnMount: (query) => query.state.status !== 'error',
  });
  const workspaces =
    accountId === undefined || listed.data === undefined ? undefined : shellWorkspaces(listed.data);
  const named = workspaces?.find((workspace) => workspace.alias === workspaceAlias);
  const { guests, shared, brains } = useGuestShares(
    named === undefined &&
      workspaces !== undefined &&
      (workspaceAlias !== null || workspaces.length === 0)
      ? (accountId ?? null)
      : null,
    workspaces ?? null,
  );
  const [first] = guests;
  const landing = useLandingWorkspaceAnswer(
    accountId ?? null,
    workspaces ?? [],
    workspaces !== undefined && named === undefined,
  );
  return deriveHomeDestination(
    {
      workspaceAlias,
      guestAlias: guests.find((guest) => guest.alias === workspaceAlias)?.alias ?? null,
    },
    {
      account: deriveAccountFact(accountId, ended, account.error),
      workspaces: deriveWorkspacesFact(workspaces, listed.error),
      landingWorkspace: landing.data ?? UNREAD,
      landingBrains: UNREAD,
      shared: first
        ? { kind: 'shared', workspace: first.alias, brain: null }
        : shared.status === 'ready' && brains?.data !== undefined
          ? { kind: 'empty' }
          : UNREAD,
    },
  );
}

export function GoToHome({
  workspaceAlias,
  homeFallback,
  primary = false,
}: {
  primary?: boolean;
  workspaceAlias: string | null;
  homeFallback: 'setup' | 'account';
}) {
  const destination = useHomeDestination(workspaceAlias);
  const linkClass = cn(
    buttonVariants({ variant: primary ? 'default' : 'outline-mono' }),
    'max-w-full whitespace-normal pointer-coarse:min-h-11 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid',
  );
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const throughTheDoorway = (
    <Link to="/" className={linkClass}>
      <Trans>Go to Home</Trans>
    </Link>
  );
  const thisComputerHome = (
    <Link to="/this-device/" activeOptions={{ exact: true }} className={linkClass}>
      <Trans>Go to Home</Trans>
    </Link>
  );
  if (destination.kind === 'setup' && homeFallback === 'account')
    return (
      <Link to="/~/account" className={linkClass}>
        <Trans>Go to account</Trans>
      </Link>
    );
  if (destination.kind === 'setup')
    return (
      <Link to="/setup" className={linkClass}>
        <Trans>Set up a workspace</Trans>
      </Link>
    );
  if (destination.kind === 'doorway') return desktopWindow ? thisComputerHome : throughTheDoorway;
  const { alias } = destination;
  return (
    <Link
      to="/$workspace"
      params={{ workspace: alias }}
      activeOptions={{ exact: true }}
      className={linkClass}
      onClick={(event) => {
        if (isPlainActivation(event)) requestArrivalFocus(workspaceHomePath(alias));
      }}
    >
      <Trans>Go to Home</Trans>
    </Link>
  );
}

function PageActions({
  updateBridge,
  onRetry,
  onReconnect,
  workspaceAlias,
  retryPending,
  homeFallback,
}: {
  updateBridge: OkDesktopBridge | null;
  onRetry: (() => void) | undefined;
  onReconnect: (() => void) | undefined;
  workspaceAlias: string | null;
  retryPending: boolean;
  homeFallback: 'setup' | 'account';
}) {
  const reconnected = useEffectEvent(() => {
    if (onRetry !== undefined) onReconnect?.();
  });
  useEffect(
    () =>
      onlineManager.subscribe((isOnline) => {
        if (isOnline) reconnected();
      }),
    [],
  );
  return (
    <div className="flex flex-wrap justify-center gap-2 pointer-coarse:[&>*]:min-h-11">
      {updateBridge !== null && <AppUpdateAction bridge={updateBridge} size="default" primary />}
      {onRetry !== undefined && (
        <Button
          variant={updateBridge === null ? 'default' : 'outline-mono'}
          onClick={() => {
            if (!retryPending) onRetry();
          }}
          // oxlint-disable-next-line shadcn/no-restyle -- Retry stays focusable while it runs, so it dims through aria-disabled. Button has no aria-disabled style yet.
          className="aria-disabled:pointer-events-none aria-disabled:opacity-50 aria-disabled:active:translate-y-0"
          aria-disabled={retryPending || undefined}
          aria-busy={retryPending}
        >
          {retryPending ? <Trans>Retrying</Trans> : <Trans>Try again</Trans>}
        </Button>
      )}
      <GoToHome
        workspaceAlias={workspaceAlias}
        homeFallback={homeFallback}
        primary={onRetry === undefined}
      />
    </div>
  );
}

export function ShellUnavailablePage({
  icon,
  arrivalPath,
  title,
  description,
  guidance,
  workspaceAlias,
  onRetry,
  onReconnect,
  kind = 'recovery',
  needsConnection = true,
  retryPending = false,
  homeFallback = 'setup',
  announcement,
  actions,
}: {
  icon: ReactNode;
  arrivalPath: string | null;
  title: ReactNode;
  description?: ReactNode;
  guidance?: AppUpdateGuidance;
  workspaceAlias: string | null;
  onRetry?: () => void;
  onReconnect?: () => void;
  kind?: 'progress' | 'recovery';
  needsConnection?: boolean;
  retryPending?: boolean;
  homeFallback?: 'setup' | 'account';
  announcement?: 'alert' | 'status';
  actions?: ReactNode;
}) {
  const { t } = useLingui();
  const online = useQueryOnline();
  const offline = onRetry !== undefined && needsConnection && !online;
  const { pagePath } = usePresentedRoute();
  const explanation =
    guidance === undefined ? (
      description
    ) : (
      <>
        {description !== undefined && <p>{description}</p>}
        <p>{guidance.message}</p>
      </>
    );
  const page = (
    <ShellPageState
      icon={icon}
      arrivalPath={arrivalPath}
      title={title}
      kind={kind}
      description={
        offline ? (
          <>
            {explanation}
            <p>{t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE)}</p>
          </>
        ) : (
          explanation
        )
      }
      announcement={announcement ?? (onRetry === undefined ? undefined : 'alert')}
      unopened
    >
      {actions ?? (
        <PageActions
          updateBridge={guidance?.updateBridge ?? null}
          onRetry={onRetry}
          onReconnect={onReconnect}
          workspaceAlias={workspaceAlias}
          retryPending={retryPending}
          homeFallback={homeFallback}
        />
      )}
    </ShellPageState>
  );
  return pagePath === null ? <ShellFrameless>{page}</ShellFrameless> : page;
}

export interface ShellReadFailure {
  readonly read: 'account' | 'workspaces' | 'brains';
  readonly error: unknown;
}

export function ShellPageError({
  title,
  failure,
  onRetry,
  onReconnect,
  workspaceAlias = null,
}: {
  title: ReactNode;
  failure: ShellReadFailure;
  onRetry: () => void;
  onReconnect?: () => void;
  workspaceAlias?: string | null;
}) {
  useEffect(() => {
    warnPublicApiFailure('shell-read-failed', failure.error, { read: failure.read });
  }, [failure.read, failure.error]);
  return (
    <ShellUnavailablePage
      icon={<CloudOffIcon aria-hidden="true" />}
      arrivalPath={null}
      title={title}
      guidance={failure.read === 'workspaces' ? workspaceListGuidance(failure.error) : undefined}
      workspaceAlias={workspaceAlias}
      onRetry={onRetry}
      onReconnect={onReconnect}
    />
  );
}
