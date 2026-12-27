import {
  type CloudFolderState,
  type CloudFolderStuckDoc,
  type CloudFolderTransfer,
  cloudFolderStuckNeedsAttention,
  isCloudFolderSyncStateProblem,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { i18n } from '@lingui/core';
import { plural, t } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useParams, useRouter } from '@tanstack/react-router';
import { FolderOpen, Settings } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useState } from 'react';
import { BrainSettingsLink } from '@/cloud-web/BrainSettingsLink';
import { openBrainSettingsSection } from '@/cloud-web/brain-settings-navigation';
import { SETTINGS_FOLDER_SYNC_SECTION } from '@/cloud-web/settings-sections';
import { CloudFolderFilePath } from '@/components/CloudFolderFilePath';
import { FolderLinkIndicator, useSettledFolderLink } from '@/components/FolderLinkIndicator';
import { FolderSyncProgress, FolderTransferRows } from '@/components/FolderSyncProgress';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { getCloudBrain } from '@/lib/brain-capabilities';
import {
  attentionSummary,
  dismissedFiles,
  folderNoticeWaiting,
  formatRelative,
  infoRowCopy,
  lossNotices,
  unseenNoticeCount,
  withoutDismissed,
} from '@/lib/cloud-folder-attention';
import { useDismissedCloudFolderIncidents } from '@/lib/cloud-folder-dismissals';
import { holdCopy } from '@/lib/cloud-folder-safety';
import {
  cloudFolderBridgeAvailable,
  settleCloudFolderOpenRequest,
  useCloudFolderOpenRequest,
  useReadableCloudFolderState,
} from '@/lib/cloud-folder-state';
import { cloudFolderStuckDocCopy } from '@/lib/cloud-folder-stuck-copy';
import {
  type FolderLinkStatus,
  type FolderLinkWork,
  type FolderNotFoundCause,
  folderIssueHolds,
  folderLinkOfCloud,
  folderNotFoundExplanation,
  folderProgressLabel,
  folderStatusLabel,
  liveFolderHeader,
  retryingStuck,
} from '@/lib/folder-link';
import { pauseReasonLabel } from '@/lib/folder-pause';
import { isNoteWindow } from '@/lib/note-window-mode';
import { useCloudFolderOpener } from '@/lib/use-cloud-folder-opener';
import { useFirstFolderSync } from '@/lib/use-first-folder-sync';
import { cloudFolderSettingsTarget } from '@/lib/use-settings-route';
import { cn } from '@/lib/utils';
import { useHeldFolderView } from '@/settings/sections/folder-link-hold';

const ACTIVITY_TICK_MS = 30_000;

const LISTED_ATTENTION_FILES = 3;

function workingLine(state: CloudFolderState, work: FolderLinkWork): string {
  switch (work) {
    case 'starting':
      return folderProgressLabel(state, work) ?? folderStatusLabel({ kind: 'working', work });
    case 'downloading':
    case 'syncing': {
      const head = folderProgressLabel(state, work) ?? folderStatusLabel({ kind: 'working', work });
      const why = attentionSummary(state);
      return why === null ? head : t`${head} · ${why}`;
    }
    case 'repairing': {
      const repairing = retryingStuck(state).length;
      return t`Fixing ${plural(repairing, { one: '# file', other: '# files' })}`;
    }
    case 'waiting-for-open-documents':
      return plural(retryingStuck(state).length, {
        one: 'Waiting for the cloud to open # document',
        other: 'Waiting for the cloud to open # documents',
      });
    case 'waiting-for-cloud':
      return plural(retryingStuck(state).length, {
        one: 'Waiting for the cloud · # file',
        other: 'Waiting for the cloud · # files',
      });
    case 'retrying':
      return plural(retryingStuck(state).length, {
        one: 'Retrying sync for # file',
        other: 'Retrying sync for # files',
      });
    case 'connecting':
    case 'settling':
    case 'checking':
    case 'applying':
      return folderStatusLabel({ kind: 'working', work });
  }
}

function pausedLine(state: CloudFolderState, status: FolderLinkStatus): string {
  const head = folderStatusLabel(status);
  const holds = folderIssueHolds(state);
  const lead = holds[0];
  if (lead !== undefined) {
    const title = holdCopy(lead).title;
    const others = holds.length - 1;
    return others === 0 ? t`${head} · ${title}` : t`${head} · ${title} (+${others} more)`;
  }
  const reason = state.pauseReason;
  if (reason === null) return head;
  const why = pauseReasonLabel(reason);
  return t`${head} · ${why}`;
}

function statusLine(state: CloudFolderState, status: FolderLinkStatus, now: number): string {
  switch (status.kind) {
    case 'in-sync': {
      if (state.lastSyncedAt === null) return folderStatusLabel(status);
      const synced = formatRelative(state.lastSyncedAt, now, i18n.locale);
      return t`In sync · ${synced}`;
    }
    case 'working':
      return workingLine(state, status.work);
    case 'offline':
      return t`Offline. Changes sync when you're back online.`;
    case 'paused':
      return pausedLine(state, status);
    case 'needs-attention':
      return attentionSummary(state) ?? folderStatusLabel(status);
    case 'dismissed-files':
    case 'not-found':
      return folderStatusLabel(status);
    case 'error':
      return state.pauseReason === 'crashed'
        ? pauseReasonLabel(state.pauseReason)
        : folderStatusLabel(status);
  }
}

function statusLineCarriesSummary(status: FolderLinkStatus): boolean {
  return (
    status.kind === 'needs-attention' ||
    (status.kind === 'working' && (status.work === 'syncing' || status.work === 'downloading'))
  );
}

function finishedCounts(state: CloudFolderState): CloudFolderTransfer | null {
  const transfer = state.transfer ?? null;
  return transfer === null || transfer.documents.total + transfer.assets.total === 0
    ? null
    : transfer;
}

function needsYouLine(state: CloudFolderState, summarized: boolean): string | null {
  const loss = lossNotices(state)[0];
  if (loss !== undefined) return infoRowCopy(loss);
  const summary = summarized ? null : attentionSummary(state);
  if (summary !== null) return summary;
  const notices = unseenNoticeCount(state);
  return notices === 0 ? null : newNoticesLine(notices);
}

function newNoticesLine(notices: number): string {
  return plural(notices, {
    one: '# new notice about your files',
    other: '# new notices about your files',
  });
}

function FolderSettingsLink({ close, fix }: { readonly close: () => void; readonly fix: boolean }) {
  const target = cloudFolderSettingsTarget(useParams({ strict: false }));
  if (target === null) return null;
  return (
    <BrainSettingsLink
      section={SETTINGS_FOLDER_SYNC_SECTION}
      className={cn(
        buttonVariants({ variant: fix ? 'default' : 'outline-mono', size: 'sm' }),
        fix && 'self-start',
      )}
      data-testid="cloud-folder-settings"
      onClick={close}
    >
      <Settings aria-hidden="true" />
      {fix ? <Trans>Fix in folder settings</Trans> : <Trans>Folder settings</Trans>}
    </BrainSettingsLink>
  );
}

function shownAttentionFiles(
  files: readonly CloudFolderStuckDoc[],
): readonly CloudFolderStuckDoc[] {
  return files.length > LISTED_ATTENTION_FILES + 1 ? files.slice(0, LISTED_ATTENTION_FILES) : files;
}

function AttentionFiles({ files }: { readonly files: readonly CloudFolderStuckDoc[] }) {
  const { t } = useLingui();
  const shown = shownAttentionFiles(files);
  const more = files.length - shown.length;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ul
        className="flex min-w-0 flex-col gap-2"
        aria-label={t`Files that need attention`}
        data-testid="cloud-folder-attention-files"
      >
        {shown.map((doc) => {
          const copy = cloudFolderStuckDocCopy(doc);
          return (
            <li
              key={doc.incidentId}
              className="flex min-w-0 flex-col gap-0.5 rounded-md border p-2"
              data-testid="cloud-folder-attention-file"
            >
              <CloudFolderFilePath
                path={doc.relPath}
                className="text-sm"
                data-testid="cloud-folder-attention-path"
              />
              <span
                className="wrap-break-word text-1sm text-muted-foreground"
                data-testid="cloud-folder-attention-reason"
              >
                {copy.reason}
              </span>
              {copy.nextStep === null ? null : (
                <span
                  className="text-1sm text-muted-foreground"
                  data-testid="cloud-folder-attention-next-step"
                >
                  {copy.nextStep}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {more === 0 ? null : (
        <p className="text-muted-foreground text-sm" data-testid="cloud-folder-attention-more">
          <Plural value={more} one="And # more file" other="And # more files" />
        </p>
      )}
    </div>
  );
}

function FolderNotFound({
  cause,
  close,
}: {
  readonly cause: FolderNotFoundCause;
  readonly close: () => void;
}) {
  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-destructive/40 p-2"
      data-testid="cloud-folder-not-found"
    >
      <p className="font-medium text-destructive text-sm" data-testid="cloud-folder-phase">
        {folderStatusLabel({ kind: 'not-found', cause })}
      </p>
      <p className="text-muted-foreground text-sm">{folderNotFoundExplanation(cause)}</p>
      <FolderSettingsLink close={close} fix={true} />
    </div>
  );
}

export function CloudFolderBadge() {
  const brainUrl = getCloudBrain()?.projectUrl ?? null;
  if (brainUrl === null || isNoteWindow() || !cloudFolderBridgeAvailable()) return null;
  return <CloudFolderIndicator key={brainUrl} projectUrl={brainUrl} />;
}

function FolderOpenRequestAnswer({
  projectUrl: brainUrl,
  openPopover,
}: {
  readonly projectUrl: string;
  readonly openPopover: () => void;
}) {
  const router = useRouter();
  const settingsTarget = cloudFolderSettingsTarget(useParams({ strict: false }));
  const answer = useEffectEvent(() => {
    settleCloudFolderOpenRequest(brainUrl);
    if (settingsTarget === null) {
      openPopover();
      return;
    }
    void openBrainSettingsSection(router, SETTINGS_FOLDER_SYNC_SECTION);
  });
  useEffect(() => {
    answer();
  }, []);
  return null;
}

function CloudFolderIndicator({ projectUrl: brainUrl }: { readonly projectUrl: string }) {
  const current = useReadableCloudFolderState(brainUrl);
  const held = useHeldFolderView(brainUrl);
  const reported = held === null ? current : held.state;
  const dismissed = useDismissedCloudFolderIncidents(brainUrl);
  const state = reported == null ? reported : withoutDismissed(reported, dismissed);
  const link =
    state === undefined ? undefined : folderLinkOfCloud(state, dismissedFiles(reported, dismissed));
  const noticeWaiting = state != null && folderNoticeWaiting(state);
  const firstSync = useFirstFolderSync(
    state,
    link === undefined || link.folder === null ? null : link.status,
  );
  const [keptFace, setKeptFace] = useState<'first-sync-done' | 'icon' | null>(null);
  const [buttonHasFocus, setButtonHasFocus] = useState(false);
  const liveFace =
    link === undefined ? undefined : liveFolderHeader(link, noticeWaiting, firstSync);
  const live =
    liveFace === null && link !== undefined && link.folder !== null && keptFace !== null
      ? { link, face: { kind: keptFace } }
      : liveFace;
  const shown = useSettledFolderLink(live);
  const openRequested = useCloudFolderOpenRequest(brainUrl);
  const opener = useCloudFolderOpener(
    brainUrl,
    link === undefined || link.folder === null
      ? ''
      : `${link.status.kind === 'not-found' ? link.status.cause : 'linked'}:${link.folder}`,
  );
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const lossAnnouncementId = useId();
  const noticeDescriptionId = useId();
  if (open && shown === null) {
    setOpen(false);
    opener.clear();
  }
  if (buttonHasFocus && shown === null) setButtonHasFocus(false);
  if (keptFace !== null && link !== undefined && link.folder === null) setKeptFace(null);
  else if ((open || buttonHasFocus) && shown !== null) {
    if (firstSync !== null && keptFace !== 'first-sync-done') setKeptFace('first-sync-done');
    else if (keptFace === null) setKeptFace('icon');
  }

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ACTIVITY_TICK_MS);
    return () => clearInterval(timer);
  }, [open]);

  const requestAnswer =
    openRequested && state !== undefined ? (
      <FolderOpenRequestAnswer
        projectUrl={brainUrl}
        openPopover={() => {
          if (shown !== null) setOpen(true);
        }}
      />
    ) : null;

  if (state == null || link === undefined || link.folder === null) return requestAnswer;

  const losses = lossNotices(state);
  const unseenNotices = unseenNoticeCount(state);
  const announcement = (
    <p
      id={lossAnnouncementId}
      className="sr-only"
      role="status"
      data-testid="cloud-folder-loss-announcement"
    >
      {losses[0] === undefined ? '' : infoRowCopy(losses[0])}
    </p>
  );
  const status = link.status;
  const notFound = status.kind === 'not-found' ? status.cause : null;
  const needsYou =
    notFound === null
      ? needsYouLine(state, firstSync === null && statusLineCarriesSummary(status))
      : null;
  const attentionFiles = state.stuck.filter(cloudFolderStuckNeedsAttention);
  const fix = attentionFiles.length > 0 || isCloudFolderSyncStateProblem(state.pauseReason);
  const folder = escapeNameForDisplay(state.folder);
  const finishedTransfer =
    keptFace === 'first-sync-done' && status.kind === 'in-sync' ? finishedCounts(state) : null;

  const onOpenChange = (next: boolean, focusReturnsToTrigger = false) => {
    setOpen(next);
    if (next) return;
    opener.clear();
    if (!focusReturnsToTrigger) queueMicrotask(() => setKeptFace(null));
  };
  const close = () => onOpenChange(false);
  const settingsLink = <FolderSettingsLink close={close} fix={fix} />;

  return (
    <>
      {requestAnswer}
      {shown === null ? null : (
        <FolderLinkIndicator
          link={shown.link}
          face={shown.face}
          unseen={noticeWaiting}
          open={open}
          onOpenChange={onOpenChange}
          onTriggerFocus={() => setButtonHasFocus(true)}
          onTriggerBlur={() => {
            setButtonHasFocus(false);
            if (!open) setKeptFace(null);
          }}
          describedBy={
            losses.length > 0
              ? lossAnnouncementId
              : unseenNotices > 0
                ? noticeDescriptionId
                : undefined
          }
          attributes={{ 'data-testid': 'cloud-folder-badge', 'data-phase': state.phase }}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-muted-foreground text-xs uppercase">
              <Trans>Folder</Trans>
            </span>
            <bdi
              dir="ltr"
              translate="no"
              className="font-mono text-sm break-all"
              title={folder}
              data-testid="cloud-folder-path"
            >
              {folder}
            </bdi>
          </div>
          {notFound === null ? (
            <div className="flex min-w-0 flex-col gap-1">
              {firstSync !== null ? (
                <FolderSyncProgress
                  sync={firstSync}
                  status={status}
                  statusText={statusLine(state, status, now)}
                />
              ) : finishedTransfer !== null ? (
                <div className="flex flex-col gap-3" data-testid="folder-sync-finished">
                  <FolderTransferRows transfer={finishedTransfer} />
                </div>
              ) : (
                <p className="text-sm" data-testid="cloud-folder-phase">
                  {statusLine(state, status, now)}
                </p>
              )}
              {needsYou === null ? null : (
                <p className="text-muted-foreground text-sm" data-testid="cloud-folder-needs-you">
                  {needsYou}
                </p>
              )}
              {attentionFiles.length === 0 ? null : <AttentionFiles files={attentionFiles} />}
            </div>
          ) : (
            <FolderNotFound cause={notFound} close={close} />
          )}
          {opener.error === null ? null : (
            <p
              role="alert"
              className="text-destructive text-sm"
              data-testid="cloud-folder-open-error"
            >
              {opener.error}
            </p>
          )}
          {notFound !== null ? null : (
            <div className="flex flex-wrap items-center gap-2">
              {fix ? settingsLink : null}
              <Button
                variant="outline-mono"
                size="sm"
                data-testid="cloud-folder-open"
                onClick={opener.open}
              >
                <FolderOpen aria-hidden="true" />
                <Trans>Open folder</Trans>
              </Button>
              {fix ? null : settingsLink}
            </div>
          )}
        </FolderLinkIndicator>
      )}
      {announcement}
      <span id={noticeDescriptionId} hidden={true}>
        {unseenNotices === 0 ? '' : newNoticesLine(unseenNotices)}
      </span>
    </>
  );
}
