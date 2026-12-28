import { invitationPath } from '@inkeep/openknowledge-core/notifications-api';
import {
  classifyPublicApiError,
  type PublicApiClient,
  publicApiChangeMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { renderEntityName, renderEntityNameList } from '@/components/entity-name';
import { useSwitchAccount } from '@/components/launcher/use-switch-account';
import { PersonNameField } from '@/components/setup/PersonFields';
import {
  needsPersonName,
  type PersonNameProblem,
  personNameProblem,
  suggestPersonName,
} from '@/components/setup/setup-workspace';
import { useSavePersonName } from '@/components/setup/use-save-person-name';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { welcomeHref } from '@/components/welcome/welcome';
import { catalogBrainPath } from '@/lib/cloud-brain-catalog';
import { endAccountSession } from '@/lib/data/end-account-session';
import { queryClient, refreshReads } from '@/lib/data/query-client';
import { brainOffersReadOptions, discoveredBrainsReadOptions } from '@/lib/data/settings-reads';
import { inviterLabel } from '@/lib/invitations-for-you';
import { messageContent, namedMessage } from '@/lib/named-message';
import { activePageAccountId, pageAccountGone, subscribeAccountSession } from '@/lib/page-account';
import { REASON_COPY } from '@/lib/reason-copy';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import type { InvitationNavigation, InvitationReload } from './InvitationApp';
import {
  afterDeclineHref,
  type BrainOffer,
  type BrainPreview,
  type InvitationAccount,
  type InvitationPerson,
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

export function SharedBrainSummary({
  api,
  accountId,
  workspaceId,
}: {
  api: PublicApiClient;
  accountId: string;
  workspaceId: string;
}) {
  const { i18n } = useLingui();
  const listed = useQuery(discoveredBrainsReadOptions({ accountApi: api }, accountId), queryClient);
  const names = listed.data?.items
    .filter((brain) => brain.workspaceStanding === 'guest' && brain.workspaceId === workspaceId)
    .map((brain) => brain.name);
  if (!names?.length) return null;
  return (
    <span className="flex flex-wrap gap-x-2 text-muted-foreground text-sm">
      <span>
        <Trans>Shared brains</Trans>
      </span>
      <span className="text-foreground">
        {names.length <= 3 ? (
          renderEntityNameList(names, i18n.locale)
        ) : (
          <Plural value={names.length} one="# brain" other="# brains" />
        )}
      </span>
    </span>
  );
}

function BrainTerms({
  offer,
  inbox = false,
}: {
  offer: BrainPreview | BrainOffer;
  inbox?: boolean;
}) {
  const { t } = useLingui();
  const name = 'inviterName' in offer ? offer.inviterName : inviterLabel(offer.invitedBy);
  const inviter = name ? renderEntityName(name) : t`Someone`;
  const brain = offer.brainName ? renderEntityName(offer.brainName) : t`a brain`;
  if (offer.role !== 'editor' && offer.role !== 'viewer')
    return (
      <Trans>
        This version of OpenKnowledge can't open this invitation. Reload the page to get the latest
        version.
      </Trans>
    );
  return (
    <p
      className={
        inbox
          ? 'text-muted-foreground text-sm leading-snug wrap-anywhere'
          : 'text-foreground wrap-anywhere'
      }
    >
      {offer.role === 'editor' ? (
        <Trans>
          {inviter} invited you to {brain} as an editor.
        </Trans>
      ) : (
        <Trans>
          {inviter} invited you to {brain} as a viewer.
        </Trans>
      )}
    </p>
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
  const { switchAccount, busy, failed, dialog } = useSwitchAccount(() => navigation.assign(signIn));
  const brain = preview.brainName ? renderEntityName(preview.brainName) : t`a brain`;
  const email = renderEntityName(preview.email);
  const accepted = preview.status === 'accepted';
  return (
    <MessageScreen
      testId="brain-invitation-preview"
      focus={focus}
      accountMenu={account === null ? undefined : <SignedInAs email={account.email} />}
      title={accepted ? t`This invitation was already accepted` : brain}
      description={
        accepted ? (
          <p>
            <Trans>Sign in with {email} to open the brain.</Trans>
          </p>
        ) : (
          <BrainTerms offer={preview} />
        )
      }
      actions={
        account === null ? (
          <a className={buttonVariants()} href={signIn}>
            <Trans>Sign in to continue</Trans>
          </a>
        ) : (
          <Button pending={busy} onClick={() => switchAccount(account.id)}>
            <span>
              <Trans>Switch account</Trans>
            </span>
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
      {dialog}
    </MessageScreen>
  );
}

function BrainAnswerFailure({ error }: { error: unknown }) {
  const { t } = useLingui();
  const failure = classifyPublicApiError(error);
  switch (failure.cause) {
    case 'ACCOUNT_LIMIT':
      return t`To accept, leave another brain you edit as a guest, or upgrade your plan.`;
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

export function brainReloadMessage(offer: BrainOffer, reload: InvitationReload | null): ReactNode {
  if (reload?.previousRole !== undefined)
    return reload.previousRole !== offer.role ? (
      <Trans>The invitation changed. Review the new role.</Trans>
    ) : (
      <Trans>The invitation changed. Review it and try again.</Trans>
    );
  if (!reload?.advice) return null;
  if (reload.advice === 'contact-support')
    return (
      <Trans>
        This invitation cannot be accepted right now. If this keeps happening, contact support at
        support@openknowledge.com.
      </Trans>
    );
  const inviterName = inviterLabel(offer.invitedBy);
  if (!inviterName)
    return (
      <>
        <Trans>This invitation is no longer valid</Trans>{' '}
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

export function showAnswerFailureNotice(accountId: string, offer: BrainOffer, title: ReactNode) {
  if (activePageAccountId() !== accountId) return;
  const stopWatching = subscribeAccountSession(() => {
    if (!pageAccountGone()) return;
    stopWatching();
    toast.clear(notice);
  });
  const notice = toast.show({
    title,
    description: renderEntityName(offer.brainName ?? offer.workspaceName),
    tone: 'error',
    lifetime: { kind: 'until-closed' },
    onDismiss: stopWatching,
  });
}

function ChangedNotice({ children }: { children: ReactNode }) {
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    notice.current?.focus();
  }, []);
  return (
    <Alert ref={notice} tabIndex={-1} data-testid="brain-invitation-changed">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

type BrainInvitationProps = {
  account: InvitationAccount & InvitationPerson;
  offer: BrainOffer;
  api: PublicApiClient;
  navigation: InvitationNavigation;
  reload: InvitationReload | null;
  onReload: (
    reload: InvitationReload | null,
    refused?: 'accept' | 'decline',
  ) => void | Promise<void>;
} & (
  | { inbox: true; accountId: string; onNameSaved: () => void }
  | { inbox?: false; focus: boolean }
);

export function BrainInvitation({
  account,
  offer,
  api,
  navigation,
  reload,
  onReload,
  ...surface
}: BrainInvitationProps) {
  const { t } = useLingui();
  const title = offer.brainName ? renderEntityName(offer.brainName) : t`a brain`;
  const asksName = needsPersonName(account.name);
  const [name, setName] = useState(() => suggestPersonName(account));
  const [nameProblem, setNameProblem] = useState<PersonNameProblem | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const saveName = useSavePersonName(api, account.name);
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const unconfirmed = t`We could not confirm your answer. It may have been saved. Reload the page to check before trying again.`;
  const termsId = useId();
  const describedBy = surface.inbox ? termsId : undefined;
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
      mutationKey: [
        'answer-brain-invitation',
        surface.inbox ? surface.accountId : null,
        offer.id,
        offer.etag,
      ],
      mutationFn: async (action: 'accept' | 'decline'): Promise<BrainAnswerOutcome> => {
        if (action === 'accept' && asksName) {
          const saved = await saveName(name.trim());
          if (saved === 'signed-out')
            return { kind: 'reload', reload: { advice: null }, endSession: true };
          if (saved === 'saved' && surface.inbox) surface.onNameSaved();
        }
        const outcome = await submitBrainAnswer(api, offer, action);
        if (action === 'decline' && !surface.inbox && outcome.kind === 'navigate')
          return { kind: 'navigate', href: await afterDeclineHref(api) };
        return outcome;
      },
      onSettled: (outcome, error) => {
        if (outcome?.kind === 'navigate') return;
        pending.current = false;
        if (outcome?.kind === 'reload') return;
        const failure = outcome ?? { kind: 'error' as const, error };
        if (form.current) setProblem(failure);
        else if (surface.inbox)
          showAnswerFailureNotice(
            surface.accountId,
            offer,
            failure.kind === 'unconfirmed' ? (
              unconfirmed
            ) : (
              <BrainAnswerFailure error={failure.error} />
            ),
          );
      },
      onSuccess: (outcome, action, _result, { client }) => {
        if (outcome.kind === 'reload') {
          if (outcome.endSession) endAccountSession();
          return onReload(outcome.reload, action);
        }
        if (!surface.inbox || outcome.kind !== 'navigate') return;
        const clients = { accountApi: api };
        const offers = brainOffersReadOptions(clients, surface.accountId);
        const brains = discoveredBrainsReadOptions(clients, surface.accountId);
        refreshReads(client, [brains.queryKey, offers.queryKey]);
        client.setQueryData(offers.queryKey, (items) =>
          items?.filter((row) => row.id !== offer.id),
        );
        toast.show({
          title: renderLocalizedMessage(
            action === 'accept'
              ? msg({ message: 'You accepted the invitation to {name}.' })
              : msg({ message: 'You declined the invitation to {name}.' }),
            { name: title },
          ),
          tone: 'success',
        });
      },
    },
    queryClient,
  );

  const respond = (action: 'accept' | 'decline') => {
    if (pending.current) return;
    if (action === 'accept' && asksName) {
      const issue = personNameProblem(name);
      setNameProblem(issue);
      if (issue !== null) {
        nameInput.current?.focus();
        return;
      }
    }
    pending.current = true;
    setProblem(null);
    answer.mutate(action, {
      onSuccess: (outcome) => {
        if (outcome.kind !== 'navigate') return;
        answered.current = true;
        navigation.assign(outcome.href);
      },
    });
  };

  const changed = reload?.previousRole !== undefined;
  const reloadMessage = brainReloadMessage(offer, reload);

  const actionSize = surface.inbox ? 'xs' : 'default';
  const actions = (
    <>
      <Button
        variant="outline-mono"
        size={actionSize}
        pending={answer.isPending && answer.variables === 'decline'}
        disabled={answer.isPending}
        focusableWhenDisabled={surface.inbox}
        aria-describedby={describedBy}
        onClick={() => respond('decline')}
      >
        <span>
          <Trans>Decline</Trans>
        </span>
      </Button>
      <Button
        size={actionSize}
        pending={answer.isPending && answer.variables === 'accept'}
        focusableWhenDisabled={surface.inbox}
        aria-describedby={describedBy}
        disabled={answer.isPending || (offer.role !== 'viewer' && offer.role !== 'editor')}
        type="submit"
        form={formId}
      >
        <span>
          <Trans>Accept</Trans>
        </span>
      </Button>
    </>
  );
  const feedback = (
    <form
      ref={form}
      id={formId}
      noValidate
      className="flex flex-col gap-2 empty:hidden"
      onSubmit={(event) => {
        event.preventDefault();
        respond('accept');
      }}
    >
      {asksName && (
        <PersonNameField
          name={name}
          problem={nameProblem}
          readOnly={answer.isPending}
          inputRef={nameInput}
          onNameChange={(next) => {
            setName(next);
            if (nameProblem !== null) setNameProblem(personNameProblem(next));
          }}
        />
      )}
      {changed && <ChangedNotice>{reloadMessage}</ChangedNotice>}
      {!changed && reloadMessage !== null && problem === null && (
        <FailureAlert testId="brain-invitation-refused">{reloadMessage}</FailureAlert>
      )}
      {problem?.kind === 'unconfirmed' && (
        <FailureAlert testId="brain-invitation-unconfirmed">{unconfirmed}</FailureAlert>
      )}
      {problem?.kind === 'error' && (
        <FailureAlert testId="brain-invitation-problem">
          <BrainAnswerFailure error={problem.error} />
        </FailureAlert>
      )}
    </form>
  );
  if (surface.inbox)
    return (
      <>
        <div id={termsId}>
          <BrainTerms offer={offer} inbox />
        </div>
        {feedback}
        <div className="flex items-center gap-2">{actions}</div>
      </>
    );
  return (
    <MessageScreen
      testId="brain-invitation"
      title={title}
      description={<BrainTerms offer={offer} />}
      accountMenu={<SignedInAs email={account.email} />}
      focus={surface.focus && reloadMessage === null}
      actions={actions}
    >
      {feedback}
    </MessageScreen>
  );
}
