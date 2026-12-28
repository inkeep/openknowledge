import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { absoluteTime } from '@/lib/time-display';

export function InvitationDetails({
  inviterName,
  role,
  expiresAt,
}: {
  inviterName: string;
  role: string;
  expiresAt: string;
}) {
  const { t, i18n } = useLingui();
  const inviter = renderEntityName(inviterName || t`Someone`);
  const expiry = absoluteTime(expiresAt, i18n.locale, 'longDate') ?? '';
  return (
    <div className="mb-2 text-muted-foreground text-sm wrap-break-word **:data-[slot=entity-name]:text-foreground">
      <p>
        {role === 'admin' ? (
          <Trans>{inviter} invited you to join as an admin.</Trans>
        ) : role === 'member' ? (
          <Trans>{inviter} invited you to join as a member.</Trans>
        ) : (
          <Trans>{inviter} invited you to join.</Trans>
        )}
      </p>
      <p>{t`This invitation expires on ${expiry}.`}</p>
    </div>
  );
}

export function JoinWorkspaceForm({
  workspaceName,
  joining,
  disabled,
  fields,
  notices,
  secondaryAction,
  submitTestId,
  onSubmit,
}: {
  workspaceName: string;
  joining: boolean;
  disabled: boolean;
  fields: ReactNode;
  notices: ReactNode;
  secondaryAction?: ReactNode;
  submitTestId: string;
  onSubmit: () => void;
}) {
  const { t } = useLingui();
  const workspace = escapeNameForDisplay(workspaceName);
  return (
    <form
      className="flex flex-col gap-6"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) onSubmit();
      }}
    >
      {fields === null ? null : <div className="flex flex-col gap-4">{fields}</div>}
      {notices}
      <div role="status" aria-live="polite" className="sr-only">
        {joining ? t`Joining ${{ workspace }}…` : null}
      </div>
      <div className="flex flex-col-reverse gap-3 *:h-11 sm:grid sm:auto-cols-fr sm:grid-flow-col">
        {secondaryAction}
        <Button
          type="submit"
          disabled={disabled}
          focusableWhenDisabled
          pending={joining}
          className="min-w-0"
          data-testid={submitTestId}
        >
          <span key={joining ? 'joining' : 'join'} className="min-w-0 truncate">
            {joining ? t`Joining` : t`Join ${{ workspace }}`}
          </span>
        </Button>
      </div>
    </form>
  );
}
