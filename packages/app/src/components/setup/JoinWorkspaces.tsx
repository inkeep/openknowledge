import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useId, useRef } from 'react';
import { WorkspaceAvatar } from '@/cloud-web/ShellAvatar';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import {
  type InvitationForYou,
  inviterLabel,
  type JoinRow,
  rowName,
  rowWorkspaceId,
} from '@/lib/invitations-for-you';
import { declineInvitationForYou } from '@/lib/invitations-for-you-actions';
import { messageContent } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { useJoinFailureText } from './join-failure-text';
import type { JoinWorkspacesFailure } from './join-row';
import {
  actionWorkspaceId,
  joiningWorkspaceId,
  type SetupActionEvent,
  type SetupActionState,
} from './setup-action-state';
import { JOINABLE_MAX_PAGES, JOINABLE_PAGE_SIZE } from './setup-workspace';

export function JoinWorkspaces({
  api,
  accountId,
  rows,
  showHeading,
  failure,
  onFailure,
  onRowRemoved,
  truncated,
  invitationsUnavailable,
  onRetryInvitations,
  onJoin,
  onSignedOut,
  focusPageHeading,
  action,
  onAction,
}: {
  api: PublicApiClient;
  accountId: string;
  rows: readonly JoinRow[];
  showHeading: boolean;
  failure: JoinWorkspacesFailure | null;
  onFailure: (failure: JoinWorkspacesFailure | null) => void;
  onRowRemoved: (invitationOrWorkspaceId: string) => void;
  truncated: boolean;
  invitationsUnavailable: boolean;
  onRetryInvitations: () => void;
  onJoin: (row: JoinRow) => void;
  onSignedOut: () => void;
  focusPageHeading: () => void;
  action: SetupActionState;
  onAction: (event: SetupActionEvent) => void;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const alert = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (failure !== null) alert.current?.focus();
  }, [failure]);

  const failureText = useJoinFailureText(failure);
  useFailureToast(failureText);

  if (rows.length === 0 && failure === null && !invitationsUnavailable) return null;

  const focusAfterRemoving = (workspaceId: string | null) => {
    const remaining = rows.filter((row) => rowWorkspaceId(row) !== workspaceId);
    if (showHeading && (remaining.length > 0 || invitationsUnavailable)) heading.current?.focus();
    else focusPageHeading();
  };

  const decline = async (invitation: InvitationForYou) => {
    const { workspaceId, workspaceName: name } = invitation;
    onFailure(null);
    onAction({
      kind: 'action-started',
      action: { kind: 'declining', workspaceId, invitationId: invitation.id },
    });
    const result = await declineInvitationForYou(api, accountId, invitation.id);
    onAction({ kind: 'action-settled' });
    if (result.ok) {
      onRowRemoved(workspaceId);
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'You declined the invitation to {name}.' }), {
          name: renderEntityName(name),
        }),
        tone: 'success',
      });
      focusAfterRemoving(workspaceId);
      return;
    }
    const { reason: cause } = result;
    if (cause === 'signed-out') {
      onSignedOut();
      return;
    }
    if (cause === 'unusable') {
      onRowRemoved(invitation.id);
      focusAfterRemoving(workspaceId);
      return;
    }
    onFailure({ kind: 'invitation', action: 'decline', invitation, cause });
  };

  const listedLimit = JOINABLE_PAGE_SIZE * JOINABLE_MAX_PAGES;
  const locked = action.kind !== 'idle';
  const busyId = actionWorkspaceId(action);
  const joiningId = joiningWorkspaceId(action);
  const busyRow = rows.find(
    (row) =>
      rowWorkspaceId(row) === busyId &&
      (action.kind !== 'declining' ||
        (row.kind === 'invitation' && row.invitation.id === action.invitationId)),
  );
  const busyName = busyRow === undefined ? undefined : escapeNameForDisplay(rowName(busyRow));

  return (
    <section
      aria-labelledby={showHeading ? headingId : undefined}
      className="flex flex-col gap-3"
      data-testid="join-workspaces"
    >
      {showHeading ? (
        <h2
          id={headingId}
          ref={heading}
          tabIndex={-1}
          className="font-medium text-base outline-none"
        >
          <Trans>Workspaces you can join</Trans>
        </h2>
      ) : null}
      {invitationsUnavailable ? (
        <Alert data-testid="invitations-for-you-unavailable">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <Trans>We could not check for invitations sent to you.</Trans>
            </span>
            <Button type="button" variant="outline" size="sm" onClick={onRetryInvitations}>
              <Trans>Try again</Trans>
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {rows.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {rows.map((row) => {
            const name = escapeNameForDisplay(rowName(row));
            const workspaceId = rowWorkspaceId(row);
            const decliningThis = action.kind === 'declining' && row === busyRow;
            const joiningThis = joiningId === workspaceId;
            return (
              <li
                key={workspaceId}
                className="flex items-center justify-between gap-3 rounded-lg border bg-background px-4 py-3"
                data-testid="join-workspace"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span aria-hidden="true" className="inline-flex shrink-0">
                    <WorkspaceAvatar seed={workspaceId} name={name} size="lg" />
                  </span>
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate font-medium text-sm">{name}</span>
                    <span className="text-muted-foreground text-xs wrap-anywhere">
                      <RowDetail row={row} />
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {row.kind === 'invitation' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline-mono"
                      pending={decliningThis}
                      disabled={locked}
                      focusableWhenDisabled
                      onClick={() => void decline(row.invitation)}
                      aria-label={
                        decliningThis
                          ? t`Declining the invitation to ${name}`
                          : t`Decline the invitation to ${name}`
                      }
                      data-testid="decline-invitation-button"
                    >
                      <span key={decliningThis ? 'declining' : 'decline'}>
                        {decliningThis ? <Trans>Declining</Trans> : <Trans>Decline</Trans>}
                      </span>
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    disabled={locked}
                    focusableWhenDisabled
                    pending={joiningThis}
                    onClick={() => onJoin(row)}
                    aria-label={joiningThis ? t`Joining ${name}` : t`Join ${name}`}
                    data-testid="join-workspace-button"
                  >
                    <span key={joiningThis ? 'joining' : 'join'}>
                      {joiningThis ? <Trans>Joining</Trans> : <Trans>Join</Trans>}
                    </span>
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div role="status" aria-live="polite" className="sr-only" data-testid="join-workspace-status">
        {busyName === undefined
          ? null
          : action.kind === 'declining'
            ? t`Declining the invitation to ${{ name: busyName }}…`
            : t`Joining ${{ joiningName: busyName }}…`}
      </div>
      {truncated ? (
        <p className="text-muted-foreground text-xs" data-testid="join-workspaces-truncated">
          <Trans>
            Only the first {listedLimit} are listed. There may be more workspaces you can join.
          </Trans>
        </p>
      ) : null}
      {failureText !== null ? (
        <Alert
          ref={alert}
          tabIndex={-1}
          variant="destructive"
          className="outline-none"
          data-testid="join-workspace-error"
        >
          <AlertDescription className="wrap-anywhere">
            {messageContent(failureText)}
          </AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
}

function RowDetail({ row }: { row: JoinRow }) {
  const { t } = useLingui();
  if (row.kind === 'company') {
    const { alias, domain } = row.workspace;
    return (
      <Trans>
        <span dir="ltr">{alias}</span> · Anyone at <span dir="ltr">{domain}</span>
      </Trans>
    );
  }
  const inviter = renderEntityName(inviterLabel(row.invitation.invitedBy) || t`Someone`);
  return row.invitation.role === 'admin' ? (
    <Trans>Invited by {inviter} · as an admin</Trans>
  ) : (
    <Trans>Invited by {inviter}</Trans>
  );
}
