import {
  type CloudAssetStatusEntry,
  type CloudFolderActivityRow,
  type CloudFolderCommandResult,
  type CloudFolderState,
  type CloudFolderStuckDoc,
  type CloudFolderStuckReason,
  type CloudFolderUploadRecheckResult,
  carriedHoldCause,
  cloudFolderAttachmentChangeRejected,
  cloudFolderNewAttachmentRejected,
  cloudFolderRecoveryIsAutomatic,
  cloudFolderStuckRecheckable,
  cloudFolderStuckRetryingSlowly,
  cloudFolderStuckStopped,
  EMPTIED_CONFLICT_DETAIL,
  isCloudFolderStuckReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, t } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Link, useParams, useRouter } from '@tanstack/react-router';
import { ChevronRight, CircleAlert } from 'lucide-react';
import { type ReactElement, useEffect, useId, useRef, useState } from 'react';
import { dismissBrainSettings } from '@/cloud-web/brain-settings-navigation';
import { isPlainActivation } from '@/cloud-web/brain-switch';
import { CloudFolderFilePath } from '@/components/CloudFolderFilePath';
import { CopyLabelButton } from '@/components/copy/CopyLabelButton';
import { useCopyAction } from '@/components/copy/use-copy';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import {
  CollapsibleCard,
  CollapsibleCardContent,
  CollapsibleCardTrigger,
} from '@/components/ui/base-collapsible';
import { currentRoute, pushRouteClosingSettings } from '@/lib/app-route';
import { assetFileName } from '@/lib/asset-file-name';
import { useAssetUploadStatuses } from '@/lib/asset-upload-status';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import {
  errorRowText,
  formatRelative,
  infoRowCopy,
  listedNotices,
  lossNotices,
} from '@/lib/cloud-folder-attention';
import {
  dismissCloudFolderIncident,
  restoreCloudFolderIncident,
} from '@/lib/cloud-folder-dismissals';
import {
  cloudFolderCommandFailureCopy,
  dismissCloudFolderActivity,
  markCloudFolderSeen,
  recheckCloudFolderUpload,
  repairCloudFolderDoc,
  resolveCloudFolderDoc,
  retryCloudFolderDoc,
} from '@/lib/cloud-folder-state';
import {
  cloudFolderStuckDocCopy,
  cloudFolderStuckGroupReasonCopy,
} from '@/lib/cloud-folder-stuck-copy';
import {
  daemonRetryLabel,
  retryCanHelpHold,
  revealDaemonUpload,
} from '@/lib/daemon-upload-actions';
import { hashFromDocPath } from '@/lib/doc-hash';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { revealInFileManagerMessage } from '@/lib/platform-labels';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { setReportBugPrefill } from '@/lib/report-bug-prefill';
import { toIsoString } from '@/lib/time';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { SettingsNavButton } from '@/settings/kit/settings-nav-button';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';

const ACTIVITY_TICK_MS = 30_000;

export interface FolderCommands {
  readonly busy: boolean;
  readonly error: string | null;
  readonly lastFailureMessage: string | null;
  readonly run: (call: () => Promise<CloudFolderCommandResult>) => void;
  readonly fail: (message: string) => void;
}

export function useFolderCommands(): FolderCommands {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFailureMessage, setLastFailureMessage] = useState<string | null>(null);
  const clear = () => {
    setError(null);
    setLastFailureMessage(null);
  };
  return {
    busy,
    error,
    lastFailureMessage,
    fail: setError,
    run: (call) => {
      clear();
      setBusy(true);
      void call()
        .then((result) => {
          if (result.ok) return;
          setError(cloudFolderCommandFailureCopy(result.reason, result.limitBytes));
          setLastFailureMessage(result.message);
        })
        .finally(() => setBusy(false));
    },
  };
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ACTIVITY_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function useFolderNoticesSeen(brainUrl: string, state: CloudFolderState | null): void {
  const unseenBeyondLoss = state !== null && state.unseen > lossNotices(state).length;
  useEffect(() => {
    if (!unseenBeyondLoss) return;
    void markCloudFolderSeen(brainUrl);
  }, [brainUrl, unseenBeyondLoss]);
}

interface DocLinkProps {
  readonly id: string;
  readonly 'aria-labelledby': string;
  readonly 'data-testid': string;
}

type DocLink = (doc: CloudFolderStuckDoc, props: DocLinkProps) => ReactElement;

function useFolderDocLink(): DocLink | null {
  const router = useRouter();
  const { workspace, brain } = useParams({ strict: false });
  if (workspace === undefined || brain === undefined) return null;
  return (doc, props) => {
    const route = hashFromDocPath(DocumentPathSchema.parse(doc.relPath));
    return (
      <Link
        {...props}
        to="/$workspace/$brain/"
        params={{ workspace, brain }}
        hash={route.slice(1)}
        activeOptions={{ exact: true }}
        onClick={(event) => {
          if (!isPlainActivation(event) || event.currentTarget.target === '_blank') return;
          event.preventDefault();
          if (route === currentRoute()) void dismissBrainSettings(router);
          else pushRouteClosingSettings(route);
        }}
      />
    );
  };
}

function isHeldFile(
  doc: CloudFolderStuckDoc,
  statuses: ReadonlyMap<string, CloudAssetStatusEntry>,
): boolean {
  const entry = statuses.get(doc.relPath);
  return (
    entry?.kind === 'status' && entry.status.kind === 'held' && entry.status.reason === doc.reason
  );
}

function recoveryDetailRows(doc: CloudFolderStuckDoc): string[] {
  const recovery = doc.recovery;
  if (recovery === undefined) return ['recovery: not reported by this background process'];
  return [
    `recovery: ${recovery.lifecycle}`,
    `stage: ${recovery.stage}`,
    `attempt limit: ${recovery.retriesUntilResolved === true ? 'none' : recovery.maxAttempts}`,
    `stopped by: ${recovery.stop ?? 'none'}`,
    `identity uncertain: ${recovery.identityUncertain}`,
    `local copy: ${recovery.localCopy ?? 'not reported'}`,
    `unsent local change: ${recovery.unsentLocalChange ?? 'none'}`,
    `next retry: ${doc.nextRetryAt === null ? 'none' : (toIsoString(doc.nextRetryAt) ?? `unreadable (${doc.nextRetryAt})`)}`,
    `no new attempts after: ${recovery.retriesUntilResolved === true ? 'none' : (toIsoString(recovery.deadlineAt) ?? `unreadable (${recovery.deadlineAt})`)}`,
  ];
}

interface StuckRowHandlers {
  readonly busy: boolean;
  readonly docLink: DocLink | null;
  readonly recheckAnswer: (doc: CloudFolderStuckDoc) => RowRecheckAnswer | null;
  readonly onRecheck: (doc: CloudFolderStuckDoc) => void;
  readonly onRetry: (doc: CloudFolderStuckDoc) => void;
  readonly onRepair: (doc: CloudFolderStuckDoc) => void;
  readonly onKeepAsFile: (doc: CloudFolderStuckDoc) => void;
  readonly onOpenFolder: () => void;
  readonly details: (doc: CloudFolderStuckDoc) => string;
  readonly onReport: (doc: CloudFolderStuckDoc) => void;
  readonly onReveal: (doc: CloudFolderStuckDoc) => void;
  readonly onDismiss: (doc: CloudFolderStuckDoc, from: HTMLElement) => void;
}

type StuckAction =
  | 'recheck'
  | 'resolve'
  | 'open-cloud'
  | 'repair'
  | 'download-again'
  | 'keep-as-file'
  | 'open-folder'
  | 'retry'
  | 'try-again'
  | 'details'
  | 'report'
  | 'reveal'
  | 'dismiss';

const ESCALATED_ACTIONS: readonly StuckAction[] = ['repair', 'open-folder', 'details', 'report'];

const STOPPED_ACTIONS: readonly StuckAction[] = ['recheck', 'open-folder', 'details', 'report'];

const HELD_FILE_ACTIONS: readonly StuckAction[] = ['retry', 'reveal', 'dismiss'];

const HELD_REJECTED_FILE_ACTIONS: readonly StuckAction[] = ['retry', 'reveal', 'report', 'dismiss'];

const STUCK_REASON_ACTIONS: Record<CloudFolderStuckReason, readonly StuckAction[]> = {
  conflict: ['resolve'],
  'cloud-conflict-markers': ['open-cloud', 'retry'],
  'path-refused': ['open-folder'],
  permission: ['open-folder', 'retry'],
  'cloud-rejected': ESCALATED_ACTIONS,
  unreachable: ESCALATED_ACTIONS,
  internal: ESCALATED_ACTIONS,
  'too-large': ['reveal', 'dismiss'],
  'cloud-open-too-large': ['retry', 'open-folder'],
  'cloud-open-failed': ['retry', 'open-folder'],
  'page-too-large': ['keep-as-file', 'reveal', 'dismiss'],
  'page-not-utf8': ['keep-as-file', 'reveal', 'dismiss'],
  'cloud-edit-too-large': ['retry', 'open-folder'],
  'cloud-edit-capacity': ['retry', 'open-folder'],
  'project-storage-full': ['retry', 'open-folder'],
  'page-storage-limit': ['retry', 'open-folder'],
  'unsupported-file': ['open-folder'],
  'name-refused': ['open-folder', 'details'],
  'reserved-path': ['open-folder'],
  'cloud-copy-damaged': ['download-again', 'report'],
  'cloud-redirected': ['retry', 'report'],
  'empty-file': ['open-folder'],
  'local-copy-damaged': ['open-folder'],
  'cloud-removed-by-member': ['retry', 'open-folder'],
  'cloud-folder-deleted': ['retry', 'open-folder'],
  'not-uploader': ['retry', 'open-folder'],
  'lost-access': ['retry', 'open-folder'],
  'changes-too-often': ['try-again', 'reveal'],
  symlink: ['reveal', 'dismiss'],
  'special-file': ['reveal', 'dismiss'],
  'inbound-floor': ['dismiss'],
  'secret-floor': ['reveal', 'dismiss'],
  'name-clash': ['open-folder', 'dismiss'],
  'name-unsupported-here': ['dismiss'],
};

const UNKNOWN_REASON_ACTIONS: readonly StuckAction[] = ['open-folder', 'dismiss'];

type RowRecheckAnswer = Extract<CloudFolderUploadRecheckResult, 'wait' | 'compare'> | 'checking';

const RECHECK_ANSWER_COPY: Record<RowRecheckAnswer, () => string> = {
  checking: () => t`Checking the cloud…`,
  wait: () => t`Folder sync isn't ready to check this file. Try again in a moment.`,
  compare: () =>
    t`Trying again could duplicate the document or overwrite changes. Compare your file with the brain in the app, where the document may be at another path, before you change either copy.`,
};

function showRecheckEnded(
  doc: CloudFolderStuckDoc,
  result: Exclude<CloudFolderUploadRecheckResult, RowRecheckAnswer>,
): void {
  const name = renderEntityName(assetFileName(doc.relPath));
  if (result === 'synced') {
    toast.show({
      scope: 'brain',
      title: renderLocalizedMessage(msg({ message: '{name} is synced' }), { name }),
      tone: 'success',
    });
    return;
  }
  toast.show({
    scope: 'brain',
    title: renderLocalizedMessage(
      msg({ message: '{name} is no longer stopped, so there was nothing to check' }),
      { name },
    ),
    tone: 'info',
  });
}

const STUCK_ACTION_IS_PRIMARY: Readonly<Record<StuckAction, boolean>> = {
  recheck: true,
  resolve: true,
  'open-cloud': false,
  repair: true,
  'download-again': true,
  'keep-as-file': true,
  'open-folder': false,
  retry: false,
  'try-again': false,
  details: false,
  report: false,
  reveal: false,
  dismiss: false,
};

function offersAction(doc: CloudFolderStuckDoc, action: StuckAction): boolean {
  if (action === 'recheck') return cloudFolderStuckRecheckable(doc);
  if (action === 'retry') return retryCanHelpHold(doc.reason);
  if (action === 'keep-as-file') return doc.canKeepAsFile !== false;
  if (action === 'details' && doc.reason === 'name-refused') return doc.detail !== null;
  return true;
}

function stuckActions(reason: string, automatic: boolean): readonly StuckAction[] {
  const actions = isCloudFolderStuckReason(reason)
    ? STUCK_REASON_ACTIONS[reason]
    : UNKNOWN_REASON_ACTIONS;
  return automatic ? actions.filter((action) => action !== 'repair') : actions;
}

function StuckDetailsButton({
  details,
  path,
  variant,
}: {
  details: () => string;
  path: string;
  variant: 'outline' | 'outline-mono';
}) {
  const { t } = useLingui();
  const action = useCopyAction(details);
  return (
    <CopyLabelButton
      action={action}
      label={t`Copy details`}
      aria-label={t`Copy details for ${path}`}
      variant={variant}
      size="xs"
    />
  );
}

function StuckActionButton({
  action,
  doc,
  rowId,
  handlers,
  besidePrimary,
}: {
  action: StuckAction;
  doc: CloudFolderStuckDoc;
  rowId: string;
  handlers: StuckRowHandlers;
  besidePrimary: boolean;
}) {
  const label = {
    id: `${rowId}-${action}`,
    'aria-labelledby': `${rowId}-${action} ${rowId}-path`,
  };
  const outline = besidePrimary ? 'outline-mono' : 'outline';
  const ghost = besidePrimary ? 'ghost-mono' : 'ghost';
  switch (action) {
    case 'recheck':
      return (
        <Button
          {...label}
          size="xs"
          disabled={handlers.busy}
          focusableWhenDisabled
          data-testid="cloud-folder-stuck-recheck"
          onClick={() => handlers.onRecheck(doc)}
        >
          <Trans>Check again</Trans>
        </Button>
      );
    case 'resolve':
      return handlers.docLink === null ? null : (
        <SettingsNavButton
          variant="default"
          size="xs"
          render={handlers.docLink(doc, { ...label, 'data-testid': 'cloud-folder-stuck-resolve' })}
        >
          <Trans>Resolve</Trans>
        </SettingsNavButton>
      );
    case 'open-cloud':
      return handlers.docLink === null ? null : (
        <SettingsNavButton
          variant={outline}
          size="xs"
          render={handlers.docLink(doc, {
            ...label,
            'data-testid': 'cloud-folder-stuck-open-cloud',
          })}
        >
          <Trans>Open in cloud</Trans>
        </SettingsNavButton>
      );
    case 'repair':
      return (
        <Button
          {...label}
          size="xs"
          disabled={handlers.busy}
          focusableWhenDisabled
          data-testid="cloud-folder-stuck-repair"
          onClick={() => handlers.onRepair(doc)}
        >
          <Trans>Repair this file</Trans>
        </Button>
      );
    case 'download-again':
      return (
        <Button
          {...label}
          size="xs"
          disabled={handlers.busy}
          focusableWhenDisabled
          data-testid="cloud-folder-stuck-download-again"
          onClick={() => handlers.onRepair(doc)}
        >
          <Trans>Download again</Trans>
        </Button>
      );
    case 'keep-as-file':
      return (
        <Button
          {...label}
          size="xs"
          disabled={handlers.busy}
          focusableWhenDisabled
          data-testid="cloud-folder-stuck-keep-as-file"
          onClick={() => handlers.onKeepAsFile(doc)}
        >
          <Trans>Keep as read-only file</Trans>
        </Button>
      );
    case 'open-folder':
      return (
        <Button
          {...label}
          size="xs"
          variant={outline}
          data-testid="cloud-folder-stuck-open-folder"
          onClick={handlers.onOpenFolder}
        >
          <Trans>Open folder</Trans>
        </Button>
      );
    case 'retry':
      return (
        <Button
          {...label}
          size="xs"
          variant={outline}
          disabled={handlers.busy}
          focusableWhenDisabled
          data-testid="cloud-folder-stuck-retry"
          onClick={() => handlers.onRetry(doc)}
        >
          {daemonRetryLabel(isCloudFolderStuckReason(doc.reason) ? doc.reason : null)}
        </Button>
      );
    case 'try-again':
      return (
        <Button
          {...label}
          size="xs"
          variant={outline}
          disabled={handlers.busy}
          focusableWhenDisabled
          data-testid="cloud-folder-stuck-try-again"
          onClick={() => handlers.onRetry(doc)}
        >
          <Trans>Try again</Trans>
        </Button>
      );
    case 'details':
      return (
        <StuckDetailsButton
          details={() => handlers.details(doc)}
          path={escapeNameForDisplay(doc.relPath)}
          variant={outline}
        />
      );
    case 'report':
      return (
        <Button
          {...label}
          size="xs"
          variant={outline}
          data-testid="cloud-folder-stuck-report"
          onClick={() => handlers.onReport(doc)}
        >
          <Trans>Report problem</Trans>
        </Button>
      );
    case 'reveal':
      return (
        <Button
          {...label}
          size="xs"
          variant={outline}
          data-testid="cloud-folder-stuck-reveal"
          onClick={() => handlers.onReveal(doc)}
        >
          {renderLocalizedMessage(revealInFileManagerMessage(window.okDesktop?.platform))}
        </Button>
      );
    case 'dismiss':
      return (
        <Button
          {...label}
          size="xs"
          variant={ghost}
          data-testid="cloud-folder-stuck-dismiss"
          onClick={(event) => handlers.onDismiss(doc, event.currentTarget)}
        >
          <Trans>Dismiss</Trans>
        </Button>
      );
  }
}

function StuckRowActions({
  doc,
  held,
  automatic,
  rowId,
  handlers,
}: {
  doc: CloudFolderStuckDoc;
  held: boolean;
  automatic: boolean;
  rowId: string;
  handlers: StuckRowHandlers;
}) {
  if (
    doc.owner === 'system' &&
    !cloudFolderStuckStopped(doc) &&
    !cloudFolderStuckRetryingSlowly(doc)
  )
    return null;
  const actions = (
    doc.owner === 'system'
      ? STOPPED_ACTIONS
      : cloudFolderNewAttachmentRejected(doc)
        ? HELD_REJECTED_FILE_ACTIONS
        : held && !cloudFolderAttachmentChangeRejected(doc)
          ? HELD_FILE_ACTIONS
          : stuckActions(doc.reason, automatic)
  ).filter((action) => offersAction(doc, action));
  const besidePrimary = actions.some((action) => STUCK_ACTION_IS_PRIMARY[action]);
  return (
    <div className="flex flex-wrap items-center gap-1">
      {actions.map((action) => (
        <StuckActionButton
          key={action}
          action={action}
          doc={doc}
          rowId={rowId}
          handlers={handlers}
          besidePrimary={besidePrimary}
        />
      ))}
    </div>
  );
}

type StuckListItem =
  | { readonly kind: 'row'; readonly doc: CloudFolderStuckDoc }
  | {
      readonly kind: 'group';
      readonly key: string;
      readonly folder: string;
      readonly lead: CloudFolderStuckDoc;
      readonly docs: readonly CloudFolderStuckDoc[];
    };

type StuckGroupItem = Extract<StuckListItem, { kind: 'group' }>;

function parentFolder(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash === -1 ? '' : relPath.slice(0, slash);
}

function stuckItemKey(doc: CloudFolderStuckDoc): string {
  if (doc.owner === 'system') return JSON.stringify(['file', doc.incidentId]);
  const carried = carriedHoldCause(doc);
  return carried === null
    ? JSON.stringify([
        'folder',
        parentFolder(doc.relPath),
        doc.reason,
        doc.shape,
        doc.detail === EMPTIED_CONFLICT_DETAIL,
      ])
    : JSON.stringify(['carried', parentFolder(doc.relPath), carried]);
}

function stuckListItems(stuck: readonly CloudFolderStuckDoc[]): StuckListItem[] {
  const buckets = new Map<
    string,
    { readonly lead: CloudFolderStuckDoc; readonly docs: CloudFolderStuckDoc[] }
  >();
  for (const doc of stuck) {
    const key = stuckItemKey(doc);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, { lead: doc, docs: [doc] });
    else bucket.docs.push(doc);
  }
  return Array.from(
    buckets,
    ([key, { lead, docs }]): StuckListItem =>
      docs.length === 1
        ? { kind: 'row', doc: lead }
        : {
            kind: 'group',
            key,
            folder: parentFolder(lead.relPath),
            lead,
            docs,
          },
  );
}

function StuckRow({
  doc,
  held,
  automatic,
  handlers,
  card,
}: {
  doc: CloudFolderStuckDoc;
  held: boolean;
  automatic: boolean;
  handlers: StuckRowHandlers;
  card: boolean;
}) {
  const rowId = useId();
  const copy = cloudFolderStuckDocCopy(doc);
  const answer = handlers.recheckAnswer(doc);
  return (
    <li
      className={cn(
        'flex min-w-0 flex-col gap-1 px-4 py-3',
        card && 'rounded-lg border',
        card && held && 'border-destructive/40',
      )}
      data-testid="cloud-folder-stuck-row"
      data-incident={doc.incidentId}
      data-reason={doc.reason}
      data-owner={doc.owner}
      data-recovery={doc.recovery?.lifecycle}
      data-doc={doc.documentPath}
      data-attention={held ? 'true' : undefined}
    >
      <span className="flex min-w-0 items-start gap-1">
        {held ? (
          <CircleAlert aria-hidden="true" className="mt-0.75 size-3.5 shrink-0 text-destructive" />
        ) : null}
        <CloudFolderFilePath
          path={doc.relPath}
          id={`${rowId}-path`}
          className="text-sm"
          data-testid="cloud-folder-stuck-path"
        />
      </span>
      <span
        className="wrap-break-word text-1sm text-muted-foreground"
        data-testid="cloud-folder-stuck-reason"
      >
        {copy.reason}
      </span>
      {copy.nextStep === null ? null : (
        <span className="text-1sm text-muted-foreground" data-testid="cloud-folder-stuck-next-step">
          {copy.nextStep}
        </span>
      )}
      <StuckRowActions
        doc={doc}
        held={held}
        automatic={automatic}
        rowId={rowId}
        handlers={handlers}
      />
      {answer !== null || offersAction(doc, 'recheck') ? (
        <span
          role="status"
          className="text-1sm empty:sr-only"
          data-testid="cloud-folder-stuck-recheck-answer"
        >
          {answer === null ? null : RECHECK_ANSWER_COPY[answer]()}
        </span>
      ) : null}
    </li>
  );
}

function DisclosureChevron() {
  return (
    <ChevronRight
      aria-hidden="true"
      className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none rtl:-scale-x-100 rtl:group-data-panel-open:rotate-90"
    />
  );
}

function StuckGroup({
  group,
  statuses,
  automatic,
  handlers,
}: {
  group: StuckGroupItem;
  statuses: ReadonlyMap<string, CloudAssetStatusEntry>;
  automatic: boolean;
  handlers: StuckRowHandlers;
}) {
  const { t } = useLingui();
  const folderId = useId();
  const attention = group.docs.some((doc) => isHeldFile(doc, statuses));
  const folder =
    group.folder === '' ? t`Top of the brain` : `${escapeNameForDisplay(group.folder)}/`;
  const fileCount = group.docs.length;
  return (
    <CollapsibleCard
      render={<li />}
      data-testid="cloud-folder-stuck-group"
      data-group={group.key}
      data-reason={group.lead.reason}
      data-count={fileCount}
      data-attention={attention ? 'true' : undefined}
    >
      <CollapsibleCardTrigger>
        <DisclosureChevron />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-1">
            {attention ? (
              <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
            ) : null}
            <span
              id={folderId}
              className="truncate font-medium"
              title={folder}
              data-testid="cloud-folder-stuck-group-folder"
            >
              {folder}
            </span>
            <span
              className="ms-1 shrink-0 text-muted-foreground"
              data-testid="cloud-folder-stuck-group-count"
            >
              <Plural value={fileCount} one="# file" other="# files" />
            </span>
          </span>
          <span
            className="text-1sm text-muted-foreground"
            data-testid="cloud-folder-stuck-group-reason"
          >
            {cloudFolderStuckGroupReasonCopy(group.lead)}
          </span>
        </span>
      </CollapsibleCardTrigger>
      <CollapsibleCardContent>
        <ul aria-labelledby={folderId} className="divide-y">
          {group.docs.map((doc) => (
            <StuckRow
              key={doc.incidentId}
              doc={doc}
              held={isHeldFile(doc, statuses)}
              automatic={automatic}
              handlers={handlers}
              card={false}
            />
          ))}
        </ul>
      </CollapsibleCardContent>
    </CollapsibleCard>
  );
}

function StuckList({
  stuck,
  statuses,
  automatic,
  handlers,
}: {
  stuck: readonly CloudFolderStuckDoc[];
  statuses: ReadonlyMap<string, CloudAssetStatusEntry>;
  automatic: boolean;
  handlers: StuckRowHandlers;
}) {
  const { t } = useLingui();
  return (
    <ul
      className="flex flex-col gap-2"
      aria-label={t`Files that are not syncing`}
      data-testid="cloud-folder-stuck"
    >
      {stuckListItems(stuck).map((item) =>
        item.kind === 'row' ? (
          <StuckRow
            key={item.doc.incidentId}
            doc={item.doc}
            held={isHeldFile(item.doc, statuses)}
            automatic={automatic}
            handlers={handlers}
            card
          />
        ) : (
          <StuckGroup
            key={item.key}
            group={item}
            statuses={statuses}
            automatic={automatic}
            handlers={handlers}
          />
        ),
      )}
    </ul>
  );
}

function DismissedRow({
  doc,
  onShowAgain,
}: {
  doc: CloudFolderStuckDoc;
  onShowAgain: (doc: CloudFolderStuckDoc) => void;
}) {
  const rowId = useId();
  return (
    <li className="flex min-w-0 items-start gap-3 px-4 py-3">
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <CloudFolderFilePath path={doc.relPath} id={`${rowId}-path`} className="text-sm" />
        <span className="wrap-break-word text-1sm text-muted-foreground">
          {cloudFolderStuckDocCopy(doc).reason}
        </span>
      </span>
      <Button
        id={`${rowId}-show`}
        aria-labelledby={`${rowId}-show ${rowId}-path`}
        size="xs"
        variant="outline"
        onClick={() => onShowAgain(doc)}
      >
        <Trans>Show again</Trans>
      </Button>
    </li>
  );
}

function DismissedFiles({
  files,
  onShowAgain,
}: {
  files: readonly CloudFolderStuckDoc[];
  onShowAgain: (doc: CloudFolderStuckDoc) => void;
}) {
  const { t } = useLingui();
  const fileCount = files.length;
  return (
    <CollapsibleCard data-testid="cloud-folder-dismissed">
      <CollapsibleCardTrigger>
        <DisclosureChevron />
        <span className="font-medium">
          <Trans>Dismissed</Trans>
        </span>{' '}
        <span className="text-muted-foreground">
          <Plural value={fileCount} one="# file" other="# files" />
        </span>
      </CollapsibleCardTrigger>
      <CollapsibleCardContent>
        <ul aria-label={t`Dismissed`} className="divide-y">
          {files.map((doc) => (
            <DismissedRow key={doc.incidentId} doc={doc} onShowAgain={onShowAgain} />
          ))}
        </ul>
      </CollapsibleCardContent>
    </CollapsibleCard>
  );
}

function survivingRow(from: HTMLElement): Element | null {
  const row = from.closest('li');
  return row?.nextElementSibling ?? row?.previousElementSibling ?? null;
}

function closedGroupOf(stuck: readonly CloudFolderStuckDoc[], incidentId: string): Element | null {
  for (const item of stuckListItems(stuck)) {
    if (item.kind === 'group' && item.docs.some((doc) => doc.incidentId === incidentId))
      return document.querySelector(`li[data-group="${CSS.escape(item.key)}"]`);
  }
  return null;
}

function firstControl(row: Element): HTMLElement | null {
  return row.querySelector<HTMLElement>('a[href], button:not(:disabled)');
}

export function FolderStuckFiles({
  projectUrl: brainUrl,
  state,
  dismissed,
  commands,
  onOpenFolder,
  onLastDismissed,
}: {
  readonly projectUrl: string;
  readonly state: CloudFolderState;
  readonly dismissed: readonly CloudFolderStuckDoc[];
  readonly commands: FolderCommands;
  readonly onOpenFolder: () => void;
  readonly onLastDismissed: () => void;
}) {
  const statuses = useAssetUploadStatuses();
  const docLink = useFolderDocLink();
  const refocusIncident = useRef<string | null>(null);
  const [recheck, setRecheck] = useState<{
    readonly incidentId: string;
    readonly relPath: string;
    readonly result: RowRecheckAnswer;
  } | null>(null);
  useEffect(() => {
    const incident = refocusIncident.current;
    if (incident === null) return;
    refocusIncident.current = null;
    const row = document.querySelector(`li[data-incident="${CSS.escape(incident)}"]`);
    const shown = row ?? closedGroupOf(state.stuck, incident);
    if (shown === null || shown.contains(document.activeElement)) return;
    firstControl(shown)?.focus();
  });
  if (state.stuck.length === 0 && dismissed.length === 0) return null;
  const handlers: StuckRowHandlers = {
    busy: commands.busy,
    docLink,
    recheckAnswer: (doc) =>
      recheck?.incidentId === doc.incidentId &&
      recheck.relPath === doc.relPath &&
      (recheck.result === 'checking' || cloudFolderStuckRecheckable(doc))
        ? recheck.result
        : null,
    onRecheck: (doc) => {
      const { incidentId, relPath } = doc;
      setRecheck({ incidentId, relPath, result: 'checking' });
      const generation = getBrainScopeGeneration();
      commands.run(async () => {
        const outcome = await recheckCloudFolderUpload(brainUrl, relPath);
        if (generation !== getBrainScopeGeneration()) return { ok: true };
        if (!outcome.ok) {
          setRecheck(null);
          return outcome;
        }
        if (outcome.result === 'synced' || outcome.result === 'not-stopped') {
          setRecheck(null);
          showRecheckEnded(doc, outcome.result);
        } else {
          setRecheck({ incidentId, relPath, result: outcome.result });
        }
        return { ok: true };
      });
    },
    onRetry: (doc) => commands.run(() => retryCloudFolderDoc(brainUrl, doc.documentPath)),
    onRepair: (doc) => commands.run(() => repairCloudFolderDoc(brainUrl, doc.documentPath)),
    onKeepAsFile: (doc) =>
      commands.run(() => resolveCloudFolderDoc(brainUrl, doc.documentPath, { strategy: 'file' })),
    onOpenFolder,
    details: (doc) => {
      const rows = [
        `incident: ${doc.incidentId}`,
        `reason: ${doc.reason}`,
        `owner: ${doc.owner}`,
        `detail: ${doc.detail ?? ''}`,
        `attempts: ${doc.attempts}`,
        `since: ${toIsoString(doc.since) ?? `unreadable (${doc.since})`}`,
        ...recoveryDetailRows(doc),
      ];
      if (commands.lastFailureMessage !== null)
        rows.push(`message: ${commands.lastFailureMessage}`);
      return rows.join('\n');
    },
    onReport: (doc) => {
      setReportBugPrefill(
        [
          `Cloud sync incident ${doc.incidentId}`,
          `reason: ${doc.reason}`,
          ...(doc.reason === 'cloud-copy-damaged'
            ? [`failed check: ${doc.failedCheck ?? 'not recorded'}`]
            : []),
          `owner: ${doc.owner}`,
          `attempts: ${doc.attempts}`,
          ...recoveryDetailRows(doc),
        ].join('\n'),
      );
      emitLocalMenuAction('report-bug', { launcherBorne: true });
    },
    onReveal: (doc) => {
      void revealDaemonUpload(doc.relPath);
    },
    onDismiss: (doc, from) => {
      const survivor = survivingRow(from);
      const control = survivor === null ? null : firstControl(survivor);
      if (survivor === null || control === null) {
        onLastDismissed();
      } else {
        control.focus();
        refocusIncident.current = survivor.getAttribute('data-incident');
      }
      dismissCloudFolderIncident(brainUrl, doc.incidentId);
    },
  };
  return (
    <SettingsSectionLayout entry="folderSync.stuckFiles" searchUnit="whole">
      <div className="flex flex-col gap-2">
        {state.stuck.length === 0 ? null : (
          <StuckList
            stuck={state.stuck}
            statuses={statuses}
            automatic={cloudFolderRecoveryIsAutomatic(state)}
            handlers={handlers}
          />
        )}
        {dismissed.length === 0 ? null : (
          <DismissedFiles
            files={dismissed}
            onShowAgain={(doc) => {
              refocusIncident.current = doc.incidentId;
              restoreCloudFolderIncident(brainUrl, doc.incidentId);
            }}
          />
        )}
      </div>
    </SettingsSectionLayout>
  );
}

function NoticeRow({
  row,
  now,
  pauseReason,
}: {
  readonly row: CloudFolderActivityRow;
  readonly now: number;
  readonly pauseReason: CloudFolderState['pauseReason'];
}) {
  const { i18n } = useLingui();
  const time = (
    <span className="shrink-0 text-muted-foreground tabular-nums">
      {formatRelative(row.at, now, i18n.locale)}
    </span>
  );
  const rowClass = cn('flex items-baseline gap-2 px-4 py-2 text-1sm', row.unseen && 'bg-accent/60');
  const path = escapeNameForDisplay(row.path);
  if (row.kind === 'info') {
    const trashedPath = row.reason === 'asset-trashed' ? row.detail : null;
    return (
      <li className={rowClass} data-unseen={row.unseen ? 'true' : undefined}>
        <div className="min-w-0 flex-1 wrap-break-word">
          {infoRowCopy(row)}
          {trashedPath && (
            <>
              <div className="mt-1 select-text text-muted-foreground">
                {renderFilePath(trashedPath)}
              </div>
              <Button
                className="mt-2"
                size="xs"
                variant="outline"
                onClick={() => void revealDaemonUpload({ trashedPath, displayPath: path })}
              >
                {renderLocalizedMessage(revealInFileManagerMessage(window.okDesktop?.platform))}
                <span className="sr-only">{path}</span>
              </Button>
            </>
          )}
        </div>
        {time}
      </li>
    );
  }
  const detail = errorRowText(row, pauseReason);
  return (
    <li className={rowClass} data-unseen={row.unseen ? 'true' : undefined}>
      <span className="min-w-0 truncate" title={path}>
        {path}
      </span>
      <span className="ms-auto shrink-0 text-muted-foreground">
        <Trans>Error</Trans>
      </span>
      <span
        className="min-w-12 max-w-fit flex-1 truncate text-muted-foreground"
        title={detail}
        data-testid="cloud-folder-notice-detail"
      >
        {detail}
      </span>
      {time}
    </li>
  );
}

export function FolderNotices({ state }: { readonly state: CloudFolderState }) {
  const { t } = useLingui();
  const now = useNow();
  const notices = listedNotices(state);
  if (notices.length === 0) return null;
  const currentSignIn = notices.find((row) => row.reason === 'auth');
  return (
    <SettingsSectionLayout entry="folderSync.notices" searchUnit="whole">
      <ul
        className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border"
        aria-label={t`Folder sync notices`}
        data-testid="cloud-folder-notices"
      >
        {notices.map((row) => (
          <NoticeRow
            key={row.id}
            row={row}
            now={now}
            pauseReason={row === currentSignIn ? state.pauseReason : null}
          />
        ))}
      </ul>
    </SettingsSectionLayout>
  );
}

export function FolderLossNotices({
  projectUrl: brainUrl,
  state,
  onDismissed,
  onDismissRefused,
}: {
  readonly projectUrl: string;
  readonly state: CloudFolderState;
  readonly onDismissed: () => void;
  readonly onDismissRefused: (message: string) => void;
}) {
  const { t, i18n } = useLingui();
  const now = useNow();
  const rows = lossNotices(state);
  const onDismiss = (rowId: string) => {
    void dismissCloudFolderActivity(brainUrl, rowId).then(onDismissed, () =>
      onDismissRefused(t`Could not dismiss the notice. Try again.`),
    );
  };
  return (
    <>
      {rows.length === 0 ? null : (
        <ul
          className="flex flex-col gap-1"
          aria-label={t`Possible lost edits`}
          data-testid="cloud-folder-loss-notices"
        >
          {rows.map((row) => (
            <li
              className="flex items-start gap-2 rounded-lg bg-muted px-4 py-2 text-1sm"
              key={row.id}
              data-testid="cloud-folder-loss-notice"
            >
              <span className="min-w-0 flex-1">{infoRowCopy(row)}</span>
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {formatRelative(row.at, now, i18n.locale)}
              </span>
              <Button
                variant="ghost-mono"
                size="xs"
                className="shrink-0"
                aria-label={t`Dismiss the notice about unsaved edits`}
                data-testid="cloud-folder-loss-notice-dismiss"
                onClick={() => onDismiss(row.id)}
              >
                <Trans>Dismiss</Trans>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="sr-only" role="status" data-testid="folder-sync-loss-announcement">
        {rows[0] === undefined ? '' : infoRowCopy(rows[0])}
      </p>
    </>
  );
}
