import { invitationPath } from '@inkeep/openknowledge-core/notifications-api';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useId, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { FileEntryIcon } from '@/components/file-entry-icon';
import { BrainIcon } from '@/components/icons/BrainIcon';
import type { BrainOffer } from '@/components/invitation/invitation-data';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/base-badge';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { type FileInvitationForYou, inviterLabel } from '@/lib/invitations-for-you';
import { acceptFileInvitationForYou } from '@/lib/invitations-for-you-actions';
import { fileInvitationOpenMessage } from '@/lib/invitations-for-you-messages';
import { messageContent, type ProseMessage } from '@/lib/named-message';
import {
  openingInvitationId,
  type SetupActionEvent,
  type SetupActionState,
} from './setup-action-state';

export function FileInvitationsForYou({
  api,
  accountId,
  brains,
  invitations,
  unavailable,
  onRetry,
  onOpened,
  onSignedOut,
  action,
  onAction,
}: {
  api: PublicApiClient;
  accountId: string;
  brains: readonly BrainOffer[];
  invitations: readonly FileInvitationForYou[];
  unavailable: boolean;
  onRetry: () => void;
  onOpened: (address: string) => void;
  onSignedOut: () => void;
  action: SetupActionState;
  onAction: (event: SetupActionEvent) => void;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const alert = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<ProseMessage | null>(null);
  useFailureToast(failure);
  useEffect(() => {
    if (failure !== null) alert.current?.focus();
  }, [failure]);
  if (invitations.length === 0 && brains.length === 0 && !unavailable) return null;

  const open = async (invitation: FileInvitationForYou) => {
    setFailure(null);
    onAction({
      kind: 'action-started',
      action: { kind: 'opening-file', invitationId: invitation.id },
    });
    const result = await acceptFileInvitationForYou(api, accountId, invitation.id);
    if (result.ok) {
      onAction({ kind: 'leaving-page' });
      onOpened(result.address);
      return;
    }
    onAction({ kind: 'action-settled' });
    if (result.reason === 'signed-out') {
      onSignedOut();
      return;
    }
    setFailure(fileInvitationOpenMessage(invitation, result.reason));
  };

  const locked = action.kind !== 'idle';
  const opening = openingInvitationId(action);
  const openingFile = invitations.find((invitation) => invitation.id === opening)?.documentTitle;

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3"
      data-testid="file-invitations-for-you"
    >
      <h2 id={headingId} className="font-medium text-base">
        <Trans>Shared with you</Trans>
      </h2>
      {unavailable ? (
        <Alert data-testid="file-invitations-for-you-unavailable">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <Trans>We could not check what's shared with you.</Trans>
            </span>
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              <Trans>Try again</Trans>
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <ul className="flex flex-col gap-2">
        {[...brains, ...invitations].map((invitation) => {
          const file =
            invitation.kind === 'brain'
              ? (invitation.brainName ?? t`a brain`)
              : invitation.documentTitle;
          const inviter = renderEntityName(inviterLabel(invitation.invitedBy) || t`Someone`);
          const workspace = renderEntityName(invitation.workspaceName);
          const openingThis = opening === invitation.id;
          return (
            <li
              key={invitation.id}
              className="flex items-center justify-between gap-3 rounded-lg border bg-background px-4 py-3"
              data-testid={invitation.kind === 'document' ? 'file-invitation-for-you' : undefined}
            >
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
                >
                  {invitation.kind === 'brain' ? (
                    <BrainIcon className="size-4" />
                  ) : (
                    <FileEntryIcon
                      kind="file"
                      path={file}
                      showExtensionBadge={false}
                      className="size-4"
                    />
                  )}
                </span>
                <div className="flex min-w-0 flex-col">
                  <span className="truncate font-medium text-sm">{file}</span>
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
                    <span className="wrap-anywhere">
                      <Trans>
                        Shared by {inviter} · {workspace}
                      </Trans>
                    </span>
                    <Badge variant="gray">
                      <Trans>Guest</Trans>
                    </Badge>
                  </span>
                </div>
              </div>
              {invitation.kind === 'brain' ? (
                <ReviewInvitation invitationId={invitation.id} locked={locked} />
              ) : (
                <Button
                  type="button"
                  size="sm"
                  aria-disabled={locked}
                  aria-busy={openingThis}
                  className="shrink-0 aria-disabled:pointer-events-none aria-disabled:opacity-50"
                  onClick={() => {
                    if (!locked) void open(invitation);
                  }}
                  aria-label={openingThis ? t`Opening ${file}` : t`Open ${file}`}
                  data-testid="open-file-invitation-button"
                >
                  {openingThis ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      <span>
                        <Trans>Opening</Trans>
                      </span>
                    </>
                  ) : (
                    <span>
                      <Trans>Open</Trans>
                    </span>
                  )}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      <div role="status" aria-live="polite" className="sr-only">
        {openingFile === undefined ? null : t`Opening ${openingFile}…`}
      </div>
      {failure !== null ? (
        <Alert
          ref={alert}
          tabIndex={-1}
          variant="destructive"
          className="outline-none"
          data-testid="file-invitation-for-you-error"
        >
          <AlertDescription className="wrap-anywhere">{messageContent(failure)}</AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
}

function ReviewInvitation({ invitationId, locked }: { invitationId: string; locked: boolean }) {
  const { href } = new URL(invitationPath(invitationId), configuredClients().cloudServer);
  return (
    <a
      className={buttonVariants({ size: 'sm' })}
      href={locked ? undefined : href}
      aria-disabled={locked}
      onClick={(event) => {
        if (!locked) dispatchExternalLinkClick(event, href);
      }}
    >
      <Trans>Review</Trans>
    </a>
  );
}
