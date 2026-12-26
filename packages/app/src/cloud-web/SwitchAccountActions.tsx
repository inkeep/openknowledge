import { Trans } from '@lingui/react/macro';
import { useRouteContext, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { welcomeHref } from '@/components/welcome/welcome';
import { GoToHome } from './ShellUnavailablePage';
import { useSignedInAccount } from './shell-data';
import { useShellSignOut } from './use-shell-sign-out';

export function SwitchAccountActions({ workspaceAlias }: { workspaceAlias: string | null }) {
  const account = useSignedInAccount();
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const home = <GoToHome workspaceAlias={workspaceAlias} homeFallback="setup" />;
  if (account.data === undefined)
    return <div className="flex flex-wrap justify-center gap-2">{home}</div>;
  return (
    <AccountOffer
      accountId={account.data.id}
      email={account.data.email}
      home={home}
      desktopWindow={desktopWindow}
    />
  );
}

function AccountOffer({
  accountId,
  email,
  home,
  desktopWindow,
}: {
  accountId: string;
  email: string;
  home: ReactNode;
  desktopWindow: boolean;
}) {
  const here = useRouterState({ select: (state) => state.location.href });
  const { busy, failed, requestSignOut } = useShellSignOut(
    accountId,
    desktopWindow
      ? undefined
      : () => {
          window.location.assign(
            welcomeHref({ mode: 'login', next: here }, { switchAccount: true }),
          );
        },
  );
  return (
    <>
      <p className="text-muted-foreground">
        <Trans>
          You're signed in as{' '}
          <span className="font-medium text-foreground wrap-anywhere">{email}</span>
        </Trans>
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button onClick={requestSignOut} disabled={busy} focusableWhenDisabled aria-busy={busy}>
          {busy ? <Spinner data-icon="inline-start" /> : null}
          <span>{desktopWindow ? <Trans>Sign out</Trans> : <Trans>Switch account</Trans>}</span>
        </Button>
        {home}
      </div>
      {failed ? (
        <p role="alert" className="text-destructive">
          <Trans>Sign-out did not finish. Try again.</Trans>
        </p>
      ) : null}
    </>
  );
}
