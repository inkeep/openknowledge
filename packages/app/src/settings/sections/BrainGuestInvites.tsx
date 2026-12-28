import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { MoreHorizontalIcon } from 'lucide-react';
import { type Ref, type RefObject, useId, useRef, useState } from 'react';
import { useController, useForm } from 'react-hook-form';
import { ShellInviteDialog } from '@/cloud-web/ShellInviteDialog';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { useSignedInAccount } from '@/cloud-web/shell-data';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Field, FieldError, FieldLabel } from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Input } from '@/components/ui/input';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import {
  BrainActionError,
  type BrainGuestInvitation,
  brainActionOptions,
  cancelBrainInvitation,
  type GuestRole,
  inviteBrainGuest,
  resendBrainInvitation,
} from '@/lib/data/brain-actions';
import { workspaceSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  brainGuestInvitationsReadOptions,
  workspaceListReadOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import type { InvitationEmail } from '@/lib/invitation-email-state';
import { announceInvitationCanceled, announceInvitationEmail } from '@/lib/invitation-email-toast';
import { activePageAccountId } from '@/lib/page-account';
import { toast } from '@/lib/toast';
import { isInvitableEmail } from '@/lib/validate-email';
import { SettingsInvitationPersonCell } from '@/settings/kit/settings-invitation-person-cell';
import { SettingsMemberRole } from '@/settings/kit/settings-member-role';
import {
  SettingsMembersTable,
  SettingsMembersTableActionsHead,
  SettingsMembersTableRoleHead,
} from '@/settings/kit/settings-members-table';
import { SettingsTableHead, SettingsTableHeader } from '@/settings/kit/settings-table';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { SettingsSearchBlock } from '@/settings/search/settings-search';
import {
  type GuestInvitationAction,
  useGuestInvitationFailure,
  useGuestRefusal,
} from './guest-invitation-failure';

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

function useGuestInviteFailure() {
  const { t } = useLingui();
  const refusalMessage = useGuestRefusal();
  return (error: Error): string | null => {
    if (!(error instanceof BrainActionError) || error.failure.kind === 'superseded') return null;
    return refusalMessage(error) ?? t`Check the invitation list and try again.`;
  };
}

function blockedAsCompanyEmail(error: Error): boolean {
  return (
    error instanceof BrainActionError &&
    classifyPublicApiError(error.cause).cause === 'COMPANY_DOMAIN_GUEST_BLOCKED'
  );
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

function GuestInvitationActions({
  host,
  scope,
  invitation: { id, email },
  focusAfterRow,
}: GuestScope & {
  invitation: BrainGuestInvitation;
  focusAfterRow: RefObject<HTMLElement | null>;
}) {
  const { t } = useLingui();
  const failureMessage = useGuestInvitationFailure();
  const announceFailure = (error: Error, action: GuestInvitationAction) => {
    const title = failureMessage(error, action, email);
    if (title !== null) toast.show({ title, tone: 'error' });
  };
  const resend = useMutation({
    ...brainActionOptions(host, resendBrainInvitation, scope),
    onSuccess: (delivery: InvitationEmail | undefined) => {
      if (delivery) announceInvitationEmail('renewed', email, delivery);
    },
    onError: (error) => announceFailure(error, 'workspaces.invitations.resend'),
  });
  const cancel = useMutation({
    ...brainActionOptions(host, cancelBrainInvitation, scope),
    onSuccess: () => announceInvitationCanceled(email),
    onError: (error) => announceFailure(error, 'workspaces.invitations.delete'),
  });
  const [rowLeaves, setRowLeaves] = useState(false);
  const change = (mutate: (invitationId: string) => void) => {
    setRowLeaves(true);
    mutate(id);
  };
  const name = email;
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) setRowLeaves(false);
      }}
    >
      <DropdownMenuTrigger
        disabled={resend.isPending || cancel.isPending}
        render={<Button variant="ghost" size="icon-sm" aria-label={t`More actions for ${name}`} />}
      >
        <MoreHorizontalIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-44"
        finalFocus={rowLeaves ? focusAfterRow : undefined}
      >
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={() => change(resend.mutate)}>
            <Trans>Resend invite</Trans>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => change(cancel.mutate)}>
            <Trans>Cancel invitation</Trans>
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type GuestInvite = { email: string; role: GuestRole };

export function BrainGuestInvites({
  host,
  scope,
  brainName,
  personal,
}: GuestScope & { brainName: string; personal: boolean }) {
  const { t } = useLingui();
  const invitations = useQuery(brainGuestInvitationsReadOptions(host, scope));
  const failureMessage = useGuestInviteFailure();
  const heading = useRef<HTMLHeadingElement>(null);
  const send = useMutation<InvitationEmail | undefined, Error, GuestInvite>({
    ...brainActionOptions(host, inviteBrainGuest, scope),
    onSuccess: (delivery, { email }) => {
      if (delivery && activePageAccountId() === scope.accountId)
        announceInvitationEmail('created', email, delivery);
    },
    onError: (error, { email }) => {
      const title = failureMessage(error);
      const form = heading.current;
      const formGone = form === null || form.closest('[data-closed]') !== null;
      if (title !== null && formGone && activePageAccountId() === scope.accountId)
        toast.show({
          title,
          description: renderEntityName(email),
          tone: 'error',
          lifetime: { kind: 'until-closed' },
        });
    },
  });
  const {
    control,
    register,
    handleSubmit,
    reset,
    formState: {
      errors: { email: invalid },
    },
  } = useForm<GuestInvite>({ defaultValues: { email: '', role: 'viewer' } });
  const {
    field: { ref, value, onChange, onBlur },
  } = useController({ control, name: 'role' });
  const roleName = useBrainRoleLabel();
  const title = useId();
  const errorId = useId();
  const submit = handleSubmit(({ email, role }) => {
    if (send.isPending) return;
    const address = email.trim().toLowerCase();
    send.mutate({ email: address, role }, { onSuccess: () => reset() });
  });
  return (
    <SettingsSearchBlock entry="brainPeople.guests">
      <form
        aria-labelledby={title}
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          const isFromDialogInside = event.target !== event.currentTarget;
          if (!isFromDialogInside) void submit(event);
        }}
        noValidate
      >
        <h2 ref={heading} id={title} tabIndex={-1} className="text-sm font-medium outline-none">
          <Trans>Invite a guest to {renderEntityName(brainName)}</Trans>
        </h2>
        <div className="flex flex-wrap items-start gap-2">
          <Field className="min-w-40 flex-1" invalid={!!invalid}>
            <FieldLabel className="sr-only">
              <Trans>Email address</Trans>
            </FieldLabel>
            <Input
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
              {failureMessage(send.error)}
            </p>
            {!personal && blockedAsCompanyEmail(send.error) && (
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
      {invitations.isError && (
        <ShellLoadError
          message={t`Couldn't load invitations.`}
          onRetry={() => void invitations.refetch()}
        />
      )}
      {invitations.data && invitations.data.length > 0 && (
        <SettingsMembersTable caption={t`Invitations`} accountId={scope.accountId}>
          <SettingsTableHeader>
            <SettingsTableHead>
              <Trans>Invitations</Trans>
            </SettingsTableHead>
            <SettingsMembersTableRoleHead />
            <SettingsMembersTableActionsHead />
          </SettingsTableHeader>
          <TableBody>
            {invitations.data.map((invitation) => (
              <TableRow noHover key={invitation.id}>
                <SettingsInvitationPersonCell
                  invitation={invitation}
                  person={undefined}
                  name={invitation.email}
                  now={invitations.dataUpdatedAt}
                />
                <TableCell>
                  <SettingsMemberRole label={roleName(invitation.role) ?? t`Unknown role`} />
                </TableCell>
                <TableCell>
                  <GuestInvitationActions
                    host={host}
                    scope={scope}
                    invitation={invitation}
                    focusAfterRow={heading}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </SettingsMembersTable>
      )}
    </SettingsSearchBlock>
  );
}
