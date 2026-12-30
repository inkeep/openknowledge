import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { FileTextIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { BrainCard, BrainCardList } from '@/components/home/BrainCard';
import { Badge } from '@/components/ui/base-badge';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { timeAgo } from '@/lib/time-display';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { ShellLoadError } from './ShellLoadError';
import { sharedFileHref, sharedFileTarget } from './shared-file-target';
import { filesInWorkspace, type SharedFile, useSharedFiles } from './shared-files';

export function WorkspaceSharedWithYou({
  accountId,
  workspaceId,
}: {
  accountId: string;
  workspaceId: string;
}) {
  const { files } = useSharedFiles(accountId);
  return <SharedWithYou files={filesInWorkspace(files, workspaceId)} />;
}

type GuestRoleLabel = (brainId: string) => string | undefined;

export function SharedWithYou({
  files,
  guestRoleLabel,
  retryPages = null,
}: {
  retryPages?: (() => void) | null;
  files: readonly SharedFile[];
  guestRoleLabel?: GuestRoleLabel;
}) {
  const headingId = useId();
  if (files.length === 0 && !retryPages) return null;
  return (
    <section aria-labelledby={headingId} className="flex w-full flex-col gap-3">
      <h2 id={headingId} className="section-label">
        {guestRoleLabel ? <Trans>Shared pages</Trans> : <Trans>Shared with you</Trans>}
      </h2>
      {retryPages ? (
        <ShellLoadError
          message={<Trans>Couldn't load shared pages.</Trans>}
          onRetry={retryPages}
          onFocusedRetryLeave={() => triggerOrArrivalHeading(null)?.focus({ preventScroll: true })}
        />
      ) : (
        <BrainCardList>
          {files.map((file) => (
            <SharedFileCard key={file.id} file={file} guestRoleLabel={guestRoleLabel} />
          ))}
        </BrainCardList>
      )}
    </section>
  );
}

function SharedFileCard({
  file,
  guestRoleLabel,
}: {
  file: SharedFile;
  guestRoleLabel: GuestRoleLabel | undefined;
}) {
  const { i18n } = useLingui();
  const router = useRouter();
  const [mountedAt] = useState(() => Date.now());
  const now = Math.max(useActivityClock(), mountedAt);
  const target = sharedFileTarget(file.url);
  if (target === null) return null;
  const when = timeAgo(file.sharedAt, i18n.locale, now) ?? '';
  const sharer = file.sharedBy?.name ? renderEntityName(file.sharedBy.name) : null;
  return (
    <BrainCard
      name={file.title}
      seed={file.id}
      icon={<FileTextIcon aria-hidden="true" />}
      title={
        <a
          href={sharedFileHref(target)}
          className="outline-none after:absolute after:inset-0"
          onClick={(event) => {
            if (!isPlainActivation(event)) return;
            event.preventDefault();
            void switchToBrain(router, {
              workspace: target.workspace,
              brain: target.brain,
              brainId: file.brainId,
              name: file.title,
              refreshBrains: () => undefined,
              focus: 'heading',
              hash: target.hash,
            });
          }}
        >
          {file.title}
        </a>
      }
    >
      {guestRoleLabel && (
        <Badge variant="gray" className="empty:invisible">
          {guestRoleLabel(file.brainId)}
        </Badge>
      )}
      <span className="truncate text-muted-foreground text-xs">
        {sharer === null ? (
          <Trans>Shared {when}</Trans>
        ) : (
          <Trans>
            Shared by {sharer} {when}
          </Trans>
        )}
      </span>
    </BrainCard>
  );
}
