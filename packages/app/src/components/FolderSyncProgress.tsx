import type {
  CloudFolderProgress,
  CloudFolderTransfer,
  CloudFolderTransferDirection,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Check } from 'lucide-react';
import { Progress, ProgressLabel, ProgressValue } from '@/components/ui/base-progress';
import {
  type FirstFolderSync,
  type FolderLinkStatus,
  isRoutineFolderWork,
} from '@/lib/folder-link';
import { cn } from '@/lib/utils';

const TRACK_CLASS = 'gap-2 **:data-[slot=progress-track]:h-1.5';

function finishedText(total: number, direction: CloudFolderTransferDirection): string {
  switch (direction) {
    case 'upload':
      return plural(total, { one: '# uploaded', other: 'All # uploaded' });
    case 'download':
      return plural(total, { one: '# downloaded', other: 'All # downloaded' });
    case 'both':
      return plural(total, { one: '# synced', other: 'All # synced' });
  }
}

function CountText({
  count,
  direction,
}: {
  readonly count: CloudFolderProgress;
  readonly direction: CloudFolderTransferDirection;
}) {
  const { i18n } = useLingui();
  const format = new Intl.NumberFormat(i18n.locale);
  const done = format.format(count.done);
  const total = format.format(count.total);
  switch (direction) {
    case 'upload':
      return (
        <Trans>
          {done} of {total} uploaded
        </Trans>
      );
    case 'download':
      return (
        <Trans>
          {done} of {total} downloaded
        </Trans>
      );
    case 'both':
      return (
        <Trans>
          {done} of {total} synced
        </Trans>
      );
  }
}

function TransferRow({
  name,
  count,
  direction,
  stopped,
}: {
  readonly name: string;
  readonly count: CloudFolderProgress;
  readonly direction: CloudFolderTransferDirection;
  readonly stopped: boolean;
}) {
  const { i18n } = useLingui();
  if (count.total === 0) return null;
  if (count.done === count.total)
    return (
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="font-medium">{name}</span>
        <span className="inline-flex items-center gap-1.5 text-success tabular-nums">
          <Check aria-hidden="true" className="size-4 shrink-0" />
          {finishedText(count.total, direction)}
        </span>
      </div>
    );
  return (
    <div className="flex flex-col gap-2">
      <Progress
        value={Math.floor((count.done / count.total) * 100)}
        locale={i18n.locale}
        className={cn(
          TRACK_CLASS,
          stopped && '**:data-[slot=progress-indicator]:bg-muted-foreground',
        )}
      >
        <ProgressLabel>{name}</ProgressLabel>
        <ProgressValue />
      </Progress>
      <span className="text-1sm text-muted-foreground tabular-nums">
        <CountText count={count} direction={direction} />
      </span>
    </div>
  );
}

export function FolderTransferRows({
  transfer,
  stopped = false,
}: {
  readonly transfer: CloudFolderTransfer;
  readonly stopped?: boolean;
}) {
  const { t } = useLingui();
  return (
    <>
      <TransferRow
        name={t`Documents`}
        count={transfer.documents}
        direction={transfer.direction}
        stopped={stopped}
      />
      <TransferRow
        name={t`Assets`}
        count={transfer.assets}
        direction={transfer.direction}
        stopped={stopped}
      />
    </>
  );
}

function WaitingBar({ label }: { readonly label: string }) {
  return (
    <Progress
      value={null}
      indeterminateFillPercent={30}
      className={cn(TRACK_CLASS, 'motion-safe:**:data-[slot=progress-indicator]:animate-pulse')}
    >
      <ProgressLabel>{label}</ProgressLabel>
    </Progress>
  );
}

export function FolderSyncProgress({
  sync,
  status,
  statusText,
}: {
  readonly sync: FirstFolderSync;
  readonly status: FolderLinkStatus;
  readonly statusText: string;
}) {
  const offline = status.kind === 'offline';
  const ownWords = status.kind === 'working' && !isRoutineFolderWork(status.work);
  const { t } = useLingui();
  const note = offline ? t`Offline. Resumes when you reconnect.` : statusText;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="folder-sync-progress">
      {offline || (ownWords && sync.kind === 'transferring') ? (
        <p className="text-1sm text-muted-foreground">{note}</p>
      ) : null}
      {sync.kind === 'transferring' ? (
        <FolderTransferRows transfer={sync.transfer} stopped={offline} />
      ) : offline ? null : (
        <div className="flex flex-col gap-2">
          <WaitingBar label={ownWords ? statusText : sync.label} />
          {ownWords ? null : (
            <span className="text-1sm text-muted-foreground">
              {sync.kind === 'checking' ? (
                <Trans>Making sure this folder and the cloud match</Trans>
              ) : (
                <Trans>Counting what needs to sync</Trans>
              )}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
