import { classifyPublicApiError, knownRows } from '@inkeep/openknowledge-core/public-api';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Brain, ChevronDown, ChevronRight, FileText, Lock, Users } from 'lucide-react';
import { useRef, useState } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { EntityName, renderEntityName } from '@/components/entity-name';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { discoveredBrainsReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { WorkspaceActionError, workspaceActionOptions } from '@/lib/data/workspace-actions';
import {
  guestPageReadOptions,
  guestReadOptions,
  guestRemoval,
  guestsReadOptions,
  type WorkspaceGuest,
} from '@/lib/data/workspace-guests';
import { pageTitleOf } from '@/lib/listed-entry';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import {
  SettingsTable,
  SettingsTableActionsHead,
  SettingsTableHead,
  SettingsTableHeader,
  SettingsTableSkeleton,
} from '@/settings/kit/settings-table';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';

interface Directory {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
}

function Counts({ guest }: { guest: WorkspaceGuest }) {
  return (
    <>
      <Plural value={guest.brainCount} one="# brain" other="# brains" /> ·{' '}
      <Plural value={guest.documentCount} one="# page" other="# pages" />
    </>
  );
}

function PageName({
  host,
  scope,
  brainId,
  documentId,
}: Directory & { brainId: string; documentId: string }) {
  const { t } = useLingui();
  const page = useQuery(guestPageReadOptions(host, scope, brainId, documentId));
  if (!page.data)
    return page.isPending ? (
      <Spinner aria-label={t`Loading page name`} />
    ) : (
      <Trans>Shared page</Trans>
    );
  return <EntityName>{pageTitleOf(page.data.path)}</EntityName>;
}

function Grants({ host, scope, userId }: Directory & { userId: string }) {
  const { t } = useLingui();
  const details = useQuery(guestReadOptions(host, scope, userId));
  const brains = useQuery(discoveredBrainsReadOptions(host, scope.accountId));
  const label = useBrainRoleLabel();
  const rows = knownRows(details.data?.grants ?? []);
  if (details.isError || brains.isError)
    return (
      <ShellLoadError
        message={<Trans>Couldn't load access.</Trans>}
        onRetry={() => {
          void details.refetch();
          void brains.refetch();
        }}
      />
    );
  if (!details.data || !brains.data) return <Spinner aria-label={t`Loading access`} />;
  const hiddenPages =
    details.data.documentCount - rows.filter((grant) => grant.kind === 'document').length;
  const hidden = details.data.brainCount - rows.filter((grant) => grant.kind === 'brain').length;
  const names = new Map(brains.data.items.map((brain) => [brain.id, brain.name]));
  return (
    <ul className="flex flex-col gap-2 px-4 text-sm">
      {rows.map((grant) => (
        <li
          className="flex items-center gap-2"
          key={grant.kind === 'brain' ? grant.brainId : grant.documentId}
        >
          {grant.kind === 'brain' ? (
            <>
              <Brain aria-hidden className="size-4" />
              <EntityName>{names.get(grant.brainId) ?? t`Shared brain`}</EntityName>
            </>
          ) : (
            <>
              <FileText aria-hidden className="size-4" />
              <PageName
                host={host}
                scope={scope}
                brainId={grant.brainId}
                documentId={grant.documentId}
              />
            </>
          )}
          <span className="ms-auto text-muted-foreground">{label(grant.role)}</span>
        </li>
      ))}
      {hidden > 0 && (
        <li className="flex items-center gap-2 text-muted-foreground">
          <Lock aria-hidden className="size-4" />
          <Plural
            value={hidden}
            one="# restricted brain hidden"
            other="# restricted brains hidden"
          />
        </li>
      )}
      {hiddenPages > 0 && (
        <li className="flex items-center gap-2 text-muted-foreground">
          <Lock aria-hidden className="size-4" />
          <Plural
            value={hiddenPages}
            one="# restricted page hidden"
            other="# restricted pages hidden"
          />
        </li>
      )}
    </ul>
  );
}

function GuestRow({
  host,
  scope,
  guest,
  name,
  remove,
}: Directory & { guest: WorkspaceGuest; name: string; remove: (from: HTMLElement) => void }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <>
      <TableRow noHover>
        <TableCell>
          <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            <Icon aria-hidden />
            <span aria-hidden>
              <PersonAvatar name={name} image={guest.user.image} seed={guest.user.id} />
            </span>
            <span className="max-w-44 truncate text-foreground">
              <EntityName>{name}</EntityName>
            </span>
          </Button>
        </TableCell>
        <TableCell>
          <Counts guest={guest} />
        </TableCell>
        <TableCell className="text-end">
          <Button
            variant="destructive"
            size="sm"
            onClick={(event) => remove(event.currentTarget)}
            aria-label={t`Remove all access for ${name}`}
          >
            <Trans>Remove all</Trans>
          </Button>
        </TableCell>
      </TableRow>
      {open && (
        <TableRow noHover>
          <TableCell colSpan={3}>
            <Grants host={host} scope={scope} userId={guest.user.id} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function WorkspaceGuestsSection({
  host,
  scope,
  workspaceName,
}: Directory & { workspaceName: string }) {
  const { t } = useLingui();
  const list = useQuery(guestsReadOptions(host, scope));
  const origin = useRef<HTMLElement | null>(null);
  const [target, review] = useState<{ guest: WorkspaceGuest; name: string } | null>(null);
  const fallback = useRef<HTMLDivElement>(null);
  const remove = useMutation(workspaceActionOptions(host, guestRemoval, scope));
  const stale =
    remove.error instanceof WorkspaceActionError &&
    classifyPublicApiError(remove.error.cause).code === 'PRECONDITION_FAILED';
  if (!list.data)
    return list.isPending ? (
      <SettingsTableSkeleton avatars />
    ) : (
      <ShellLoadError
        message={t`This section couldn't be loaded.`}
        onRetry={() => void list.refetch()}
      />
    );
  return (
    <SettingsSectionLayout entry="guests.people" searchUnit="whole" hideTitle>
      <div tabIndex={-1} ref={fallback}>
        {list.data.items.length === 0 ? (
          <SettingsEmpty
            icon={Users}
            title={t`No guests`}
            description={t`People you share brains or pages with appear here.`}
          />
        ) : (
          <SettingsTable caption={t`Guests`}>
            <SettingsTableHeader>
              <SettingsTableHead>
                <Trans>Name</Trans>
              </SettingsTableHead>
              <SettingsTableHead>
                <Trans>Shared access</Trans>
              </SettingsTableHead>
              <SettingsTableActionsHead>
                <Trans>Actions</Trans>
              </SettingsTableActionsHead>
            </SettingsTableHeader>
            <TableBody>
              {list.data.items.map((guest) => {
                const name = guest.user.name.trim() || guest.user.email || t`Guest`;
                return (
                  <GuestRow
                    key={guest.user.id}
                    guest={guest}
                    host={host}
                    scope={scope}
                    name={name}
                    remove={(from) => {
                      remove.reset();
                      origin.current = from;
                      review({ guest, name });
                    }}
                  />
                );
              })}
            </TableBody>
          </SettingsTable>
        )}
      </div>
      <ConfirmationDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) review(null);
        }}
        title={
          target && (
            <Trans>
              Remove {renderEntityName(target.name)} from {renderEntityName(workspaceName)}?
            </Trans>
          )
        }
        description={
          target && (
            <>
              <Counts guest={target.guest} />
              <br />
              <Trans>All their pending invitations will be canceled.</Trans>
            </>
          )
        }
        destructive
        action={t`Remove all`}
        pendingAction={t`Removing…`}
        pending={remove.isPending}
        available={!stale}
        failure={
          stale
            ? t`Access changed. Review it again.`
            : remove.isError
              ? t`Couldn't remove access. Check the guest list and try again.`
              : null
        }
        finalFocus={() => (origin.current?.isConnected ? origin.current : fallback.current)}
        onConfirm={() => {
          if (target)
            remove.mutate(target.guest, {
              onSuccess: () => review(null),
              onError: () => void list.refetch(),
            });
        }}
      />
    </SettingsSectionLayout>
  );
}
