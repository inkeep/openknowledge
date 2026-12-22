import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type Ref, useId, useRef, useState } from 'react';
import { useController, useForm } from 'react-hook-form';
import { ShellInviteDialog } from '@/cloud-web/ShellInviteDialog';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { useSignedInAccount } from '@/cloud-web/shell-data';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Field, FieldControl, FieldError, FieldLabel } from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import {
  BrainActionError,
  brainActionOptions,
  cancelBrainInvitation,
  type GuestRole,
  inviteBrainGuest,
  type PendingBrainInvitation,
  updateBrainInvitation,
} from '@/lib/data/brain-actions';
import { workspaceSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  brainGuestInvitationsReadOptions,
  workspaceListReadOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { announceInvitationEmail } from '@/lib/invitation-email-toast';
import { isInvitableEmail } from '@/lib/validate-email';
import {
  SettingsTable,
  SettingsTableActionsHead,
  SettingsTableHead,
  SettingsTableHeader,
} from '@/settings/kit/settings-table';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { SettingsSearchBlock } from '@/settings/search/settings-search';

interface GuestScope {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
}

function GuestRoleSelect({
  value,
  disabled,
  label,
  onChange,
  ref,
  onBlur,
}: {
  value: GuestRole;
  disabled: boolean;
  label: string;
  onChange: (value: GuestRole) => void;
  ref?: Ref<HTMLButtonElement>;
  onBlur?: () => void;
}) {
  const roleName = useBrainRoleLabel();
  const choices = (['viewer', 'editor'] as const).map((role) => ({
    value: role,
    label: roleName(role),
  }));
  return (
    <Select<GuestRole>
      items={choices}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger aria-label={label} ref={ref} onBlur={onBlur}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function invitationCause(error: unknown) {
  return error instanceof BrainActionError ? classifyPublicApiError(error.cause).cause : undefined;
}

function GuestFailure({ error }: { error: unknown }) {
  if (!(error instanceof BrainActionError) || error.failure.kind === 'superseded') return null;
  switch (invitationCause(error)) {
    case 'COMPANY_DOMAIN_GUEST_BLOCKED':
      return <Trans>Company emails require a paid workspace seat.</Trans>;
    case 'RECIPIENT_IS_MEMBER':
      return <Trans>Already a workspace member.</Trans>;
    case 'RECIPIENT_IS_GUEST':
      return <Trans>Already a guest.</Trans>;
    case 'MEMBER_LIMIT':
      return <Trans>This workspace has reached its guest limit.</Trans>;
    case 'WORKSPACE_READ_ONLY':
      return <Trans>This workspace is read-only.</Trans>;
    case 'ALREADY_INVITED':
      return <Trans>Already invited.</Trans>;
    default:
      return <Trans>Check the invitation list and try again.</Trans>;
  }
}

function InviteMember({
  host,
  scope,
  email,
  role,
}: GuestScope & { email: string; role: GuestRole }) {
  const { accountId, workspaceId, brainId } = scope;
  const account = useSignedInAccount();
  const workspaces = useQuery(workspaceListReadOptions(host, scope));
  const entry = workspaces.data?.items.find((w) => w.id === workspaceId);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (
    !entry ||
    !account.data ||
    !workspaceSettingsAccess(entry).allowsAction('workspaces.invitations.create')
  )
    return <Trans>Ask a workspace admin to invite them.</Trans>;
  return (
    <>
      <Button variant="link" ref={trigger} type="button" onClick={() => setOpen(true)}>
        <Trans>Invite as member</Trans>
      </Button>
      {open && (
        <ShellInviteDialog
          accountId={accountId}
          workspaceId={workspaceId}
          accountEmail={account.data.email}
          initialInvitee={{ email, brains: new Map([[brainId, role]]) }}
          returnFocusRef={trigger}
          open={open}
          onOpenChange={setOpen}
        />
      )}
    </>
  );
}

function PendingGuest({
  host,
  scope,
  invite,
  afterCancel,
}: GuestScope & { invite: PendingBrainInvitation; afterCancel: () => void }) {
  const { t } = useLingui();
  const update = useMutation(brainActionOptions(host, updateBrainInvitation, scope));
  const cancel = useMutation(brainActionOptions(host, cancelBrainInvitation, scope));
  const busy = update.isPending || cancel.isPending;
  const { id, email, role } = invite;
  const error = update.error ?? cancel.error;
  return (
    <TableRow noHover>
      <TableCell>
        {renderEntityName(email)}
        {error && (
          <p role="alert" className="text-sm whitespace-normal">
            <GuestFailure error={error} />
          </p>
        )}
      </TableCell>
      <TableCell>
        {role === 'viewer' || role === 'editor' ? (
          <GuestRoleSelect
            label={t`Role for ${email}`}
            value={
              update.isPending ? update.variables.role : role === 'editor' ? 'editor' : 'viewer'
            }
            disabled={busy}
            onChange={(next) => {
              cancel.reset();
              update.mutate({ invitationId: id, role: next });
            }}
          />
        ) : (
          <span>
            <Trans>Unknown role</Trans>
          </span>
        )}
      </TableCell>
      <TableCell className="text-end">
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-label={t`Cancel invitation for ${email}`}
          onClick={() => {
            update.reset();
            cancel.mutate(id, { onSuccess: afterCancel });
          }}
        >
          <Trans>Cancel invitation</Trans>
        </Button>
      </TableCell>
    </TableRow>
  );
}

export function BrainGuestInvites({
  host,
  scope,
  brainName,
  personal,
}: GuestScope & { brainName: string; personal: boolean }) {
  const { t } = useLingui();
  const pending = useQuery(brainGuestInvitationsReadOptions(host, scope));
  const send = useMutation(brainActionOptions(host, inviteBrainGuest, scope));
  const {
    control,
    register,
    handleSubmit,
    reset,
    setFocus,
    formState: {
      errors: { email: invalid },
    },
  } = useForm<{ email: string; role: GuestRole }>({ defaultValues: { email: '', role: 'viewer' } });
  const {
    field: { ref, value, onChange, onBlur },
  } = useController({ control, name: 'role' });
  const title = useId();
  const errorId = useId();
  const submit = handleSubmit(({ email, role }) => {
    if (send.isPending) return;
    const address = email.trim().toLowerCase();
    send.mutate(
      { email: address, role },
      {
        onSuccess: (answer) => {
          if (answer) announceInvitationEmail('created', address, answer);
          reset();
        },
      },
    );
  });
  return (
    <SettingsSearchBlock entry="brainPeople.guests">
      <form aria-labelledby={title} className="flex flex-col gap-2" onSubmit={submit} noValidate>
        <h2 id={title} className="text-sm font-medium">
          <Trans>Invite a guest to {renderEntityName(brainName)}</Trans>
        </h2>
        <div className="flex flex-wrap items-start gap-2">
          <Field className="min-w-40 flex-1" invalid={!!invalid}>
            <FieldLabel className="sr-only">
              <Trans>Email address</Trans>
            </FieldLabel>
            <FieldControl
              {...register('email', {
                validate: (email) => isInvitableEmail(email.trim()),
                onChange: () => send.reset(),
              })}
              type="email"
              autoComplete="off"
              placeholder={t`Email address`}
              readOnly={send.isPending}
              aria-required="true"
              aria-describedby={send.isError ? errorId : undefined}
            />
            <FieldError match={!!invalid}>
              <Trans>Enter a valid email address.</Trans>
            </FieldError>
          </Field>
          <div className="w-28">
            <GuestRoleSelect
              label={t`Guest role`}
              value={value}
              ref={ref}
              onBlur={onBlur}
              disabled={send.isPending}
              onChange={(role) => {
                onChange(role);
                send.reset();
              }}
            />
          </div>
          <Button
            variant="outline-mono"
            type="submit"
            disabled={send.isPending}
            focusableWhenDisabled
          >
            {send.isPending ? t`Inviting` : t`Invite`}
          </Button>
        </div>
        {send.isError && (
          <div className="text-sm">
            <p id={errorId} role="alert">
              <GuestFailure error={send.error} />
            </p>
            {!personal && invitationCause(send.error) === 'COMPANY_DOMAIN_GUEST_BLOCKED' && (
              <InviteMember
                host={host}
                scope={scope}
                email={send.variables.email}
                role={send.variables.role}
              />
            )}
          </div>
        )}
      </form>
      {pending.isError && (
        <ShellLoadError
          message={t`Couldn't load invitations.`}
          onRetry={() => void pending.refetch()}
        />
      )}
      {pending.data && pending.data.length > 0 && (
        <SettingsTable caption={t`Pending guest invitations`}>
          <SettingsTableHeader>
            <SettingsTableHead>
              <Trans>Pending guest invitations</Trans>
            </SettingsTableHead>
            <SettingsTableHead>
              <Trans>Role</Trans>
            </SettingsTableHead>
            <SettingsTableActionsHead>
              <Trans>Actions</Trans>
            </SettingsTableActionsHead>
          </SettingsTableHeader>
          <TableBody>
            {pending.data.map((invite) => (
              <PendingGuest
                key={invite.id}
                host={host}
                scope={scope}
                invite={invite}
                afterCancel={() => setFocus('email')}
              />
            ))}
          </TableBody>
        </SettingsTable>
      )}
    </SettingsSearchBlock>
  );
}
