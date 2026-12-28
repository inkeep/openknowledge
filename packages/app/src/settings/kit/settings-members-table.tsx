import { Trans } from '@lingui/react/macro';
import { createContext, type ReactNode, use } from 'react';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Badge } from '@/components/ui/base-badge';
import { TableCell } from '@/components/ui/table';
import { SettingsPersonCell } from './settings-person-cell';
import { SettingsTable, SettingsTableActionsHead, SettingsTableHead } from './settings-table';

interface SettingsMember {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly image: string | null;
}

const MembersTableViewerContext = createContext<string | null>(null);

export function selfFirstThenName(accountId: string) {
  return (a: SettingsMember, b: SettingsMember) =>
    Number(b.id === accountId) - Number(a.id === accountId) ||
    (a.name || a.email || a.id).localeCompare(b.name || b.email || b.id);
}

export function SettingsMembersTable({
  caption,
  accountId,
  children,
}: {
  readonly caption: ReactNode;
  readonly accountId: string;
  readonly children: ReactNode;
}) {
  return (
    <MembersTableViewerContext value={accountId}>
      <SettingsTable caption={caption} className="min-w-64 table-fixed">
        {children}
      </SettingsTable>
    </MembersTableViewerContext>
  );
}

export function SettingsMembersTableNameHead() {
  return (
    <SettingsTableHead>
      <Trans>Name</Trans>
    </SettingsTableHead>
  );
}

export function SettingsMembersTableRoleHead() {
  return (
    <SettingsTableHead className="w-24 sm:w-40">
      <Trans>Role</Trans>
    </SettingsTableHead>
  );
}

export function SettingsMembersTableActionsHead() {
  return (
    <SettingsTableActionsHead className="w-14 sm:w-16">
      <Trans>Actions</Trans>
    </SettingsTableActionsHead>
  );
}

export function SettingsMembersTablePerson({
  member,
  deactivated = false,
  standing,
}: {
  readonly member: SettingsMember;
  readonly deactivated?: boolean;
  readonly standing?: 'member' | 'guest';
}) {
  const accountId = use(MembersTableViewerContext);
  if (accountId === null)
    throw new Error('A members table person renders inside a SettingsMembersTable.');
  const name = member.name || member.email || member.id;
  return (
    <TableCell>
      <SettingsPersonCell
        avatar={
          <PersonAvatar
            seed={member.email ?? member.id}
            name={name}
            image={member.image}
            className="size-7"
          />
        }
        name={name}
        muted={deactivated}
        tag={
          deactivated ? (
            <Badge variant="gray" size="sm">
              <Trans>Deactivated</Trans>
            </Badge>
          ) : member.id === accountId ? (
            <Badge variant="gray" size="sm">
              <Trans>You</Trans>
            </Badge>
          ) : standing ? (
            <Badge variant="gray" size="sm">
              {standing === 'guest' ? <Trans>Guest</Trans> : <Trans>Member</Trans>}
            </Badge>
          ) : null
        }
        detail={member.email ?? ''}
      />
    </TableCell>
  );
}
