import { invitationPath } from '@inkeep/openknowledge-core/notifications-api';
import {
  classifyPublicApiError,
  type PublicApiClient,
  publicApiChangeMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useSignOut } from '@/components/launcher/use-sign-out';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { welcomeHref } from '@/components/welcome/welcome';
import { catalogBrainPath } from '@/lib/cloud-brain-catalog';
import { queryClient } from '@/lib/data/query-client';
import { endAccountSession } from '@/lib/data/resource';
import { messageContent, namedMessage } from '@/lib/named-message';
import { REASON_COPY } from '@/lib/reason-copy';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import type { InvitationNavigation, InvitationReload } from './InvitationApp';
import type {
  BrainOffer,
  BrainPreview,
  InvitationAccount,
  InvitationRefusalAdvice,
} from './invitation-data';
import { FailureAlert, MessageScreen, SignedInAs } from './invitation-screen';

type BrainAnswerOutcome =
  | { readonly kind: 'navigate'; readonly href: string }
  | {
      readonly kind: 'reload';
      readonly reload: InvitationReload;
      readonly endSession?: true;
    }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'error'; readonly error: unknown };

async function resolveAcceptedBrainHref(api: PublicApiClient, brainId: string): Promise<string> {
  try {
    const brain = await api.brains.get({ brainId });
    return brain.kind === 'cloud' ? catalogBrainPath(brain.workspaceAlias, brain.alias) : '/';
  } catch {
    return '/';
  }
}

async function submitBrainAnswer(
  api: PublicApiClient,
  offer: BrainOffer,
  action: 'accept' | 'decline',
): Promise<BrainAnswerOutcome> {
  try {
    const receipt =
      action === 'accept'
        ? await api.me.invitations.accept({ invitationId: offer.id, ifMatch: offer.etag })
        : await api.me.invitations.decline({ invitationId: offer.id });
    if (receipt.kind === 'brain' && receipt.status === 'accepted' && receipt.acceptedByYou) {
      return { kind: 'navigate', href: await resolveAcceptedBrainHref(api, offer.brainId) };
    }
    return { kind: 'navigate', href: '/' };
  } catch (error) {
    const failure = classifyPublicApiError(error);
    if (failure.code === 'UNAUTHORIZED')
      return { kind: 'reload', reload: { advice: null }, endSession: true };
    if (failure.code === 'PRECONDITION_FAILED')
      return { kind: 'reload', reload: { advice: null, previousRole: offer.role } };
    if (failure.cause === 'INVITATION_UNUSABLE')
      return { kind: 'reload', reload: { advice: 'new-invitation' } };
    if (failure.code === 'NOT_FOUND') return { kind: 'reload', reload: { advice: null } };
    if (publicApiChangeMayHaveApplied(failure)) {
      try {
        const latest = await api.me.invitations.get({ invitationId: offer.id });
        if (latest.kind !== 'brain') return { kind: 'reload', reload: { advice: null } };
        if (action === 'accept' && latest.status === 'accepted' && latest.acceptedByYou)
          return { kind: 'navigate', href: await resolveAcceptedBrainHref(api, offer.brainId) };
        if (action === 'decline' && latest.status === 'declined')
          return { kind: 'navigate', href: '/' };
        if (latest.status !== 'pending' || latest.etag !== offer.etag)
          return { kind: 'reload', reload: { advice: null } };
        return { kind: 'unconfirmed' };
      } catch (readError) {
        if (classifyPublicApiError(readError).code === 'UNAUTHORIZED')
          return { kind: 'reload', reload: { advice: null }, endSession: true };
        return { kind: 'unconfirmed' };
      }
    }
    return { kind: 'error', error };
  }
}

function BrainTerms({ offer }: { offer: BrainPreview | BrainOffer }) {
  const { t } = useLingui();
  const role = useBrainRoleLabel()(offer.role);
  const name = 'inviterName' in offer ? offer.inviterName : offer.invitedBy.name;
  const inviter = name ? renderEntityName(name) : t`Someone`;
  const workspace = offer.workspaceName
    ? renderEntityName(offer.workspaceName)
    : t`an OpenKnowledge workspace`;
  if (!role)
    return (
      <Trans>
        This version of OpenKnowledge can't open this invitation. Reload the page to get the latest
        version.
      </Trans>
    );
  return (
    <div className="flex flex-col gap-4">
      <p className="text-foreground">
        <Trans>
          {inviter} invited you as a guest {role} in {workspace}.
        </Trans>
      </p>
      <p>
        {offer.role === 'editor' ? (
          <Trans>Your tools and agents can edit this brain.</Trans>
        ) : (
          <Trans>Your tools and agents can view this brain.</Trans>
        )}
      </p>
    </div>
  );
}

export function BrainInvitationPreview({
  preview,
  account,
  token,
  navigation,
  focus,
}: {
  preview: BrainPreview;
  account: InvitationAccount | null;
  token?: string;
  navigation: InvitationNavigation;
  focus: boolean;
}) {
  const { t } = useLingui();
  const path = invitationPath(preview.id);
  const next = token ? `${path}?${new URLSearchParams({ token })}` : path;
  const signIn = welcomeHref({ next, email: preview.email });
  const { signOut, busy, failed } = useSignOut(() => navigation.assign(signIn));
  const workspace = preview.brainName ? renderEntityName(preview.brainName) : t`a brain`;
  const email = renderEntityName(preview.email);
  const accepted = preview.status === 'accepted';
  return (
    <MessageScreen
      testId="brain-invitation-preview"
      focus={focus}
      accountMenu={account === null ? undefined : <SignedInAs email={account.email} />}
      title={workspace}
      description={
        accepted ? (
          <p>
            <Trans>
              This invitation to {email} was already accepted. Sign in with that email address to
              open {workspace}.
            </Trans>
          </p>
        ) : (
          <BrainTerms offer={preview} />
        )
      }
      actions={
        preview.viewer === 'signed_out' ? (
          <a className={buttonVariants()} href={signIn}>
            <Trans>Sign in to continue</Trans>
          </a>
        ) : (
          <Button disabled={busy} onClick={() => void signOut()}>
            <Trans>Switch account</Trans>
          </Button>
        )
      }
    >
      {!accepted && (
        <p className="text-sm wrap-anywhere">
          <Trans>Use {email} to accept.</Trans>
        </p>
      )}
      {failed && (
        <p role="alert">
          <Trans>Couldn't sign out. Try again.</Trans>
        </p>
      )}
    </MessageScreen>
  );
}

function BrainAnswerFailure({ error }: { error: unknown }) {
  const { t } = useLingui();
  const failure = classifyPublicApiError(error);
  switch (failure.cause) {
    case 'ACCOUNT_LIMIT':
      return t`Switch to Viewer in another brain or upgrade to accept.`;
    case 'GUEST_WORKSPACE_LIMIT':
      return t`Leave another guest workspace to accept.`;
    case 'MEMBER_LIMIT':
      return t`There's no room for more guests. Contact the workspace owner.`;
    case 'COMPANY_DOMAIN_GUEST_BLOCKED':
      return t`Ask for a workspace invitation instead.`;
    case 'WORKSPACE_READ_ONLY':
      return t(REASON_COPY.workspace_read_only('guest'));
    default:
      return t`Couldn't answer the invitation. Try again.`;
  }
}

function useBrainRefusalCopy(
  advice: InvitationRefusalAdvice | null,
  inviterName: string,
): ReactNode | null {
  const { t } = useLingui();
  if (advice === null) return null;
  if (advice === 'contact-support')
    return t`This invitation cannot be accepted right now. If this keeps happening, contact support at support@openknowledge.com.`;
  if (!inviterName)
    return (
      <>
        {t`This invitation is no longer valid`}{' '}
        <Trans>Ask the person who sent this invitation for a new one.</Trans>
      </>
    );
  return messageContent(
    namedMessage(
      msg({
        message:
          'This invitation cannot be accepted right now. Ask {inviter} for a new invitation.',
      }),
      { inviter: inviterName },
    ),
  );
}

function ChangedNotice({ roleChanged }: { roleChanged: boolean }) {
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    notice.current?.focus();
  }, []);
  return (
    <Alert ref={notice} tabIndex={-1} data-testid="brain-invitation-changed">
      <AlertDescription>
        {roleChanged ? (
          <Trans>The invitation changed. Review the new role.</Trans>
        ) : (
          <Trans>The invitation changed. Review it and try again.</Trans>
        )}
      </AlertDescription>
    </Alert>
  );
}

export function BrainInvitation({
  offer,
  account,
  api,
  navigation,
  reload,
  onReload,
  focus,
}: {
  offer: BrainOffer;
  account: InvitationAccount;
  api: PublicApiClient;
  navigation: InvitationNavigation;
  reload: InvitationReload | null;
  onReload: (reload: InvitationReload | null) => void;
  focus: boolean;
}) {
  const { t } = useLingui();
  const pending = useRef(false);
  const answered = useRef(false);
  const [problem, setProblem] = useState<
    { readonly kind: 'unconfirmed' } | { readonly kind: 'error'; readonly error: unknown } | null
  >(null);
  const readAgainAfterReturn = useEffectEvent(() => {
    pending.current = false;
    onReload({ advice: null });
  });
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && answered.current) readAgainAfterReturn();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  const answer = useMutation(
    {
      mutationKey: ['answer-brain-invitation', offer.id, offer.etag],
      networkMode: 'offlineFirst',
      retry: false,
      mutationFn: (action: 'accept' | 'decline') => submitBrainAnswer(api, offer, action),
    },
    queryClient,
  );

  const respond = (action: 'accept' | 'decline') => {
    if (pending.current) return;
    pending.current = true;
    setProblem(null);
    answer.mutate(action, {
      onSuccess: (outcome) => {
        switch (outcome.kind) {
          case 'navigate':
            answered.current = true;
            navigation.assign(outcome.href);
            return;
          case 'reload':
            pending.current = false;
            if (outcome.endSession) endAccountSession();
            onReload(outcome.reload);
            return;
          case 'unconfirmed':
            pending.current = false;
            setProblem({ kind: 'unconfirmed' });
            return;
          case 'error':
            pending.current = false;
            setProblem({ kind: 'error', error: outcome.error });
            return;
        }
      },
      onError: (error) => {
        pending.current = false;
        setProblem({ kind: 'error', error });
      },
    });
  };

  const title = offer.brainName ? renderEntityName(offer.brainName) : t`a brain`;
  const refusalCopy = useBrainRefusalCopy(reload?.advice ?? null, offer.invitedBy.name);
  const changed = reload?.previousRole !== undefined;
  const roleChanged = changed && reload.previousRole !== offer.role;
  const alertTakesFocus = changed || refusalCopy !== null;

  return (
    <MessageScreen
      testId="brain-invitation"
      title={title}
      description={<BrainTerms offer={offer} />}
      accountMenu={<SignedInAs email={account.email} />}
      focus={focus && !alertTakesFocus}
      actions={
        <>
          <Button
            variant="outline-mono"
            disabled={answer.isPending}
            onClick={() => respond('decline')}
          >
            {answer.isPending && answer.variables === 'decline' && <Spinner />}
            <span>
              <Trans>Decline</Trans>
            </span>
          </Button>
          <Button
            variant="default"
            disabled={answer.isPending || (offer.role !== 'viewer' && offer.role !== 'editor')}
            onClick={() => respond('accept')}
          >
            {answer.isPending && answer.variables === 'accept' && <Spinner />}
            <span>
              <Trans>Accept</Trans>
            </span>
          </Button>
        </>
      }
    >
      {changed && <ChangedNotice roleChanged={roleChanged} />}
      {refusalCopy !== null && problem === null && (
        <FailureAlert testId="brain-invitation-refused">{refusalCopy}</FailureAlert>
      )}
      {problem?.kind === 'unconfirmed' && (
        <FailureAlert testId="brain-invitation-unconfirmed">
          {t`We could not confirm your answer. It may have been saved. Reload the page to check before trying again.`}
        </FailureAlert>
      )}
      {problem?.kind === 'error' && (
        <FailureAlert testId="brain-invitation-problem">
          <BrainAnswerFailure error={problem.error} />
        </FailureAlert>
      )}
    </MessageScreen>
  );
}
