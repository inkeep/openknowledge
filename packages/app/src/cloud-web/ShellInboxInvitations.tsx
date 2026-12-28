import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { type ReactNode, use, useEffect, useId, useReducer, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import {
  BrainInvitation,
  brainReloadMessage,
  SharedBrainSummary,
  showAnswerFailureNotice,
} from '@/components/invitation/BrainInvitation';
import type { InvitationReload } from '@/components/invitation/InvitationApp';
import type { BrainOffer } from '@/components/invitation/invitation-data';
import { Button } from '@/components/ui/base-button';
import { type InvitationForYou, inviterLabel } from '@/lib/invitations-for-you';
import {
  declineInvitationForYou,
  type InvitationAnswerFailure,
  joinInvitedWorkspace,
  useSentOrJoinedWorkspaceJoins,
} from '@/lib/invitations-for-you-actions';
import { invitationAnswerMessage } from '@/lib/invitations-for-you-messages';
import { messageContent } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { InboxHeadingContext } from '@/notifications/inbox-heading';
import { openPageThrough } from './brain-switch';
import {
  answeringInvitation,
  IDLE_INBOX_ANSWER,
  type InboxAnswerAction,
  inboxAnswerFailure,
  shownInvitations,
  transitionInboxAnswer,
} from './inbox-answer-state';
import { WorkspaceAvatar } from './ShellAvatar';
import { ShellLoadError } from './ShellLoadError';
import { shellAccountApi, shellQueries, signedInAccountQueryOptions } from './shell-data';

function InvitationRow({
  seed,
  name,
  children,
}: {
  seed: string;
  name: string | null;
  children: ReactNode;
}) {
  return (
    <li className="flex items-start gap-2.5 rounded-md px-2 py-2" data-testid="inbox-invitation">
      <span aria-hidden="true" className="mt-0.5 inline-flex shrink-0">
        <WorkspaceAvatar seed={seed} name={name} surface="popover" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</div>
    </li>
  );
}

function InvitationSentence({ invitation }: { readonly invitation: InvitationForYou }) {
  const { t } = useLingui();
  const inviter = inviterLabel(invitation.invitedBy) || t`Someone`;
  const workspace = invitation.workspaceName;
  return invitation.role === 'admin' ? (
    <Trans>
      {renderEntityName(inviter)} invited you to the {renderEntityName(workspace)} workspace as an
      admin
    </Trans>
  ) : (
    <Trans>
      {renderEntityName(inviter)} invited you to the {renderEntityName(workspace)} workspace
    </Trans>
  );
}

export function ShellInboxInvitations({
  accountId,
  shownWorkspaceId,
}: {
  readonly accountId: string;
  readonly shownWorkspaceId: string;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const inboxHeading = use(InboxHeadingContext);
  const heading = useRef<HTMLHeadingElement>(null);
  const router = useRouter();
  const offers = useQuery(shellQueries(accountId).brainOffers());
  const account = useQuery({
    ...signedInAccountQueryOptions(accountId),
    enabled: Boolean(offers.data?.length),
  });
  const [changed, setChanged] = useState<{ id: string; reload: InvitationReload | null } | null>(
    null,
  );
  const invitations = useQuery(shellQueries(accountId).invitationsForYou());
  const [inbox, dispatchAnswer] = useReducer(transitionInboxAnswer, IDLE_INBOX_ANSWER);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const sentOrJoined = useSentOrJoinedWorkspaceJoins(accountId);
  const failure = inboxAnswerFailure(inbox);
  useFailureToast(failure);
  const items = shownInvitations(inbox, invitations.data?.items ?? []);
  const joinedElsewhere = sentOrJoined.find((join) =>
    items.some((invitation) => invitation.id === join.id),
  );
  const busy =
    answeringInvitation(inbox) ??
    (joinedElsewhere === undefined
      ? null
      : { invitationId: joinedElsewhere.id, action: 'join' as const });
  const failedReads = [
    offers,
    invitations,
    ...(offers.data?.length && !account.data ? [account] : []),
  ].filter((read) => read.isError);
  if (items.length === 0 && failure === null && !offers.data?.length && failedReads.length === 0)
    return null;

  const reloadOffer = async (
    offer: BrainOffer,
    reload: InvitationReload | null,
    refused?: 'accept' | 'decline',
  ) => {
    const closed = !mounted.current;
    setChanged({ id: offer.id, reload });
    const { data } = await offers.refetch();
    if (data === undefined) return;
    const current = data.find((row) => row.id === offer.id);
    if (current) {
      const besideTheRow = brainReloadMessage(current, reload);
      if (closed || (refused !== undefined && besideTheRow === null))
        showAnswerFailureNotice(
          accountId,
          current,
          (refused === 'decline' ? null : besideTheRow) ??
            t`Couldn't answer the invitation. Try again.`,
        );
      return;
    }
    inboxHeading.current?.focus();
    if (refused !== 'accept') return;
    toast.show({
      title: renderLocalizedMessage(
        msg({
          message:
            'This invitation to {name} can no longer be used. Ask {inviter} to send you a new one.',
        }),
        {
          name: renderEntityName(offer.brainName ?? offer.workspaceName),
          inviter: offer.invitedBy.name ? renderEntityName(offer.invitedBy.name) : t`Someone`,
        },
      ),
      tone: 'error',
    });
  };

  const answered = (action: InboxAnswerAction, invitation: InvitationForYou) => {
    dispatchAnswer({ kind: 'answered' });
    if (items.length === 1) inboxHeading.current?.focus();
    else heading.current?.focus();
    const name = invitation.workspaceName;
    toast.show({
      title:
        action === 'join'
          ? renderLocalizedMessage(msg({ message: 'You accepted the invitation to {name}.' }), {
              name: renderEntityName(name),
            })
          : renderLocalizedMessage(msg({ message: 'You declined the invitation to {name}.' }), {
              name: renderEntityName(name),
            }),
      tone: 'success',
    });
  };

  const refused = (
    action: InboxAnswerAction,
    invitation: InvitationForYou,
    reason: InvitationAnswerFailure,
  ) => {
    const message = invitationAnswerMessage(action, invitation, reason);
    if (!mounted.current) {
      if (message !== null) toast.show({ title: messageContent(message), tone: 'error' });
      return;
    }
    heading.current?.focus();
    dispatchAnswer({ kind: 'failed', message });
  };

  const answer = async (action: InboxAnswerAction, invitation: InvitationForYou) => {
    dispatchAnswer({
      kind: 'started',
      invitationId: invitation.id,
      action,
      shown: items,
    });
    if (action === 'decline') {
      const result = await declineInvitationForYou(
        shellAccountApi(accountId),
        accountId,
        invitation.id,
      );
      if (result.ok) answered(action, invitation);
      else refused(action, invitation, result.reason);
      return;
    }
    const result = await joinInvitedWorkspace(shellAccountApi(accountId), accountId, invitation);
    if (!result.ok) {
      refused(action, invitation, result.reason);
      return;
    }
    answered(action, invitation);
    if (invitation.workspaceId === shownWorkspaceId) return;
    await openPageThrough(router, { name: invitation.workspaceName, href: result.href });
  };

  const locked = busy !== null;
  const pendingName = items.find(
    (invitation) => invitation.id === busy?.invitationId,
  )?.workspaceName;

  return (
    <section aria-labelledby={headingId} data-testid="inbox-invitations">
      <h3
        id={headingId}
        ref={heading}
        tabIndex={-1}
        className="px-2 pt-2.5 pb-1 font-medium font-mono text-2xs text-muted-foreground uppercase tracking-widest outline-none"
      >
        <Trans>Invitations</Trans>
      </h3>
      {failedReads.length > 0 && (
        <ShellLoadError
          className="px-2 pb-2"
          message={t`Couldn't load invitations.`}
          onRetry={() => {
            for (const read of failedReads) void read.refetch();
          }}
          onFocusedRetryLeave={() => inboxHeading.current?.focus()}
        />
      )}
      <ul className="flex flex-col">
        {account.data &&
          offers.data?.map((offer) => (
            <InvitationRow key={offer.id} seed={offer.brainId} name={offer.brainName}>
              <BrainInvitation
                key={offer.etag}
                inbox
                account={account.data}
                onNameSaved={() => void account.refetch()}
                accountId={accountId}
                api={shellAccountApi(accountId)}
                offer={offer}
                reload={changed?.id === offer.id ? changed.reload : null}
                onReload={(reload, refused) => reloadOffer(offer, reload, refused)}
                navigation={{
                  assign: (href) => {
                    inboxHeading.current?.focus();
                    if (href !== '/')
                      void openPageThrough(router, {
                        href,
                        name: offer.brainName ?? offer.workspaceName,
                      });
                  },
                }}
              />
            </InvitationRow>
          ))}
        {items.map((invitation) => {
          const name = invitation.workspaceName;
          const busyThis = busy?.invitationId === invitation.id;
          const joiningThis = busyThis && busy.action === 'join';
          const decliningThis = busyThis && busy.action === 'decline';
          return (
            <InvitationRow key={invitation.id} seed={invitation.workspaceId} name={name}>
              <span
                data-testid="inbox-invitation-sentence"
                className="text-muted-foreground text-sm leading-snug wrap-anywhere"
              >
                <InvitationSentence invitation={invitation} />
              </span>
              {!invitation.member && (
                <SharedBrainSummary
                  api={shellAccountApi(accountId)}
                  accountId={accountId}
                  workspaceId={invitation.workspaceId}
                />
              )}
              <span className="flex items-center gap-2">
                <Button
                  variant="outline-mono"
                  size="xs"
                  pending={decliningThis}
                  disabled={locked}
                  focusableWhenDisabled
                  aria-label={
                    decliningThis
                      ? t`Declining the invitation to ${name}`
                      : t`Decline the invitation to ${name}`
                  }
                  onClick={() => void answer('decline', invitation)}
                >
                  {decliningThis ? <Trans>Declining</Trans> : <Trans>Decline</Trans>}
                </Button>
                <Button
                  size="xs"
                  pending={joiningThis}
                  disabled={locked}
                  focusableWhenDisabled
                  aria-label={joiningThis ? t`Joining ${name}` : t`Join ${name}`}
                  onClick={() => void answer('join', invitation)}
                >
                  <span>{joiningThis ? <Trans>Joining</Trans> : <Trans>Join</Trans>}</span>
                </Button>
              </span>
            </InvitationRow>
          );
        })}
      </ul>
      <div role="status" aria-live="polite" className="sr-only" data-testid="inbox-answer-status">
        {pendingName === undefined
          ? null
          : busy?.action === 'decline'
            ? t`Declining the invitation to ${{ name: escapeNameForDisplay(pendingName) }}…`
            : t`Joining ${{ joiningName: escapeNameForDisplay(pendingName) }}…`}
      </div>
      {failure === null ? null : (
        <p role="alert" className="wrap-anywhere px-2 pb-2 text-destructive text-xs">
          {messageContent(failure)}
        </p>
      )}
    </section>
  );
}
