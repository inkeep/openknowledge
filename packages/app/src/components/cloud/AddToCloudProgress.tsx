import { cloudConvertWaitingFileCount } from '@inkeep/openknowledge-core/desktop-bridge';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { AlertTriangle, Check, Circle, CircleCheck, CircleX, CloudCheck } from 'lucide-react';
import { useId } from 'react';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { useCopyAction } from '@/components/copy/use-copy';
import { Progress } from '@/components/ui/base-progress';
import { Spinner } from '@/components/ui/spinner';
import { TextLink } from '@/components/ui/text-link';
import type { CloudConvertStage, CloudConvertStatus } from '@/lib/desktop-bridge-types';
import { cn } from '@/lib/utils';
import { cloudMoveProblem, STAGE_LABELS } from './add-to-cloud-copy';

const ACTIVE_STAGES = [
  'preparing',
  'creating',
  'exporting',
  'uploading',
  'checking',
  'connecting',
] as const;

type ActiveStage = (typeof ACTIVE_STAGES)[number];

type StageState = 'done' | 'current' | 'pending';

function isActiveStage(stage: CloudConvertStage): stage is ActiveStage {
  return (ACTIVE_STAGES as readonly string[]).includes(stage);
}

interface AddToCloudProgressProps {
  status: CloudConvertStatus;
  showFolderStage: boolean;
}

function StageRow({ stage, state }: { stage: ActiveStage; state: StageState }) {
  const { t } = useLingui();
  return (
    <li
      className="flex items-center gap-2.5 text-sm"
      data-testid={`add-to-cloud-stage-${stage}`}
      data-state={state}
      aria-current={state === 'current' ? 'step' : undefined}
    >
      {state === 'done' ? (
        <Check aria-hidden="true" className="size-4 shrink-0 text-success" />
      ) : state === 'current' ? (
        <Spinner aria-hidden="true" role="presentation" className="shrink-0 text-primary" />
      ) : (
        <Circle aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/60" />
      )}
      <span
        className={cn(
          'flex-1',
          state === 'current' ? 'font-medium text-foreground' : 'text-muted-foreground',
        )}
      >
        {t(STAGE_LABELS[stage])}
      </span>
      <span
        className={cn(
          'text-xs',
          state === 'done'
            ? 'text-success'
            : state === 'current'
              ? 'text-primary'
              : 'text-muted-foreground',
        )}
      >
        {state === 'done' ? (
          <Trans>Done</Trans>
        ) : state === 'current' ? (
          <Trans>In progress</Trans>
        ) : (
          <Trans>Not started</Trans>
        )}
      </span>
    </li>
  );
}

export function CloudDestination({
  brainUrl,
  kind,
}: {
  brainUrl: string;
  kind: 'current' | 'unused' | 'previous';
}) {
  const { t } = useLingui();
  const addressId = useId();
  const copy = useCopyAction(brainUrl, { valueId: addressId });
  return (
    <>
      <div className="flex items-start gap-1">
        <p className="min-w-0 break-all text-foreground" data-testid="add-to-cloud-project-url">
          {kind === 'previous' ? (
            <Trans>
              Previous cloud brain address:{' '}
              <bdi dir="ltr" id={addressId} translate="no">
                {brainUrl}
              </bdi>
            </Trans>
          ) : (
            <Trans>
              Cloud brain address:{' '}
              <bdi dir="ltr" id={addressId} translate="no">
                {brainUrl}
              </bdi>
            </Trans>
          )}
        </p>
        <CopyButton
          action={copy}
          label={kind === 'previous' ? t`Copy previous brain URL` : t`Copy brain URL`}
        />
      </div>
      <CopyFailureLine action={copy} />
      {kind !== 'current' ? (
        <p className="text-foreground">
          <Trans>
            An unused cloud brain can still hold its address and count toward your plan.
          </Trans>
        </p>
      ) : null}
    </>
  );
}

export function AddToCloudProgress({ status, showFolderStage }: AddToCloudProgressProps) {
  const { t, i18n } = useLingui();
  const numberFormat = new Intl.NumberFormat(i18n.locale || undefined);
  const stages = ACTIVE_STAGES.filter((stage) => showFolderStage || stage !== 'connecting');
  const settingsNote = status.settingsNotMoved ? (
    <p className="text-foreground">
      <Trans>
        Brain settings still need attention. They didn't move, so choose them again in the cloud
        brain's settings.
      </Trans>
    </p>
  ) : null;

  if (status.stage === 'ready') {
    const waitingFiles = cloudConvertWaitingFileCount(status.waiting);
    return (
      <div
        className="flex items-start gap-3 rounded-md border border-success/40 px-3 py-3 text-sm"
        data-testid="add-to-cloud-ready"
      >
        <CloudCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
        <div className="flex flex-col gap-1">
          <p className="font-medium text-foreground">
            <Trans>This brain is now in the cloud</Trans>
          </p>
          {settingsNote}
          <p className="text-muted-foreground">
            {waitingFiles > 0 ? (
              <Plural
                value={waitingFiles}
                one="# file still needs attention. The move didn't change it, and it doesn't sync until it's resolved or fixed. The app switches to the cloud brain automatically."
                other="# files still need attention. The move didn't change them, and they don't sync until they're resolved or fixed. The app switches to the cloud brain automatically."
              />
            ) : status.settingsNotMoved ? (
              <Trans>The app switches to the cloud brain automatically.</Trans>
            ) : (
              <Trans>
                The app switches to the cloud brain automatically. There's nothing else to do.
              </Trans>
            )}
          </p>
        </div>
      </div>
    );
  }

  if (status.stage === 'stopped') {
    return (
      <div
        className="flex items-start gap-3 rounded-md border border-border bg-muted/40 px-3 py-3 text-sm"
        data-testid="add-to-cloud-stopped"
      >
        <CircleCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="flex flex-col gap-1">
          <p className="font-medium text-foreground">
            <Trans>Setup stopped</Trans>
          </p>
          <p className="text-muted-foreground">
            <Trans>Your files are still on this computer.</Trans>
          </p>
          {status.projectUrl !== null ? (
            <CloudDestination brainUrl={status.projectUrl} kind="unused" />
          ) : null}
        </div>
      </div>
    );
  }

  if (status.stage === 'needs-attention' || status.stage === 'failed') {
    const needsAttention = status.stage === 'needs-attention';
    const problem = status.problem ?? 'unexpected';
    const planLimit = problem === 'plan-limit' ? status.planLimit : null;
    const billingUrl = planLimit?.billing.access === 'manage' ? planLimit.billing.url : null;
    const detail =
      (problem === 'unexpected' ||
        problem === 'cloud-unavailable' ||
        problem === 'cloud-open-failed' ||
        problem === 'folder-sync-not-started') &&
      status.message
        ? status.message
        : null;
    const brainUrl = status.projectUrl;
    return (
      <div
        className={cn(
          'flex items-start gap-3 rounded-md border px-3 py-3 text-sm',
          needsAttention
            ? 'border-warning/40 bg-warning/10'
            : 'border-destructive/40 bg-destructive/10',
        )}
        data-testid={needsAttention ? 'add-to-cloud-needs-attention' : 'add-to-cloud-failed'}
      >
        {needsAttention ? (
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
        ) : (
          <CircleX aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
        )}
        <div className="flex flex-col gap-1">
          <p className={cn('font-medium', needsAttention ? 'text-warning' : 'text-destructive')}>
            {needsAttention ? (
              <Trans>Setup needs attention</Trans>
            ) : (
              <Trans>Setup didn't finish</Trans>
            )}
          </p>
          <p className="text-foreground" data-testid="add-to-cloud-problem">
            {cloudMoveProblem(status, t)}
          </p>
          {billingUrl !== null ? (
            <p>
              <TextLink href={billingUrl} external data-testid="add-to-cloud-billing-link">
                <Trans>Open Billing</Trans>
              </TextLink>
            </p>
          ) : null}
          {detail !== null ? (
            <p
              className="break-words text-1sm text-muted-foreground"
              data-testid="add-to-cloud-problem-detail"
            >
              <Trans>Details: {detail}</Trans>
            </p>
          ) : null}
          {brainUrl !== null && (!status.canResume || problem === 'cloud-open-failed') ? (
            <CloudDestination
              brainUrl={brainUrl}
              kind={!needsAttention && problem !== 'move-unconfirmed' ? 'unused' : 'current'}
            />
          ) : null}
          {problem === 'folder-sync-not-started' ? (
            <p className="text-muted-foreground">
              <Trans>
                If you close this, you can start folder sync later in the cloud brain's Folder sync
                settings.
              </Trans>
            </p>
          ) : status.canResume && problem !== 'cloud-open-failed' ? (
            <p className="text-muted-foreground">
              <Trans>
                Try again before closing this window. You won't be able to reconnect this folder
                here after you close it.
              </Trans>
            </p>
          ) : null}
          {settingsNote}
        </div>
      </div>
    );
  }

  const currentIndex = isActiveStage(status.stage) ? stages.indexOf(status.stage) : -1;
  const progress = status.progress;
  const done = progress === null ? '' : numberFormat.format(progress.done);
  const total = progress === null ? '' : numberFormat.format(progress.total);
  const stageLabel = t(STAGE_LABELS[status.stage]);

  return (
    <div className="flex flex-col gap-4" data-testid="add-to-cloud-progress">
      <ol className="flex flex-col gap-2" aria-label={t`Setup steps`}>
        {stages.map((stage, index) => (
          <StageRow
            key={stage}
            stage={stage}
            state={index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'pending'}
          />
        ))}
      </ol>
      {progress !== null && progress.total > 0 ? (
        <div className="flex flex-col gap-1.5" data-testid="add-to-cloud-progress-counts">
          <Progress
            value={Math.min(progress.done, progress.total)}
            max={progress.total}
            aria-label={t`${stageLabel} progress`}
            aria-valuetext={t`${done} of ${total}`}
          />
          <span className="text-xs tabular-nums text-muted-foreground">
            <Trans>
              {done} of {total}
            </Trans>
          </span>
        </div>
      ) : null}
      <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-1sm text-muted-foreground">
        <Trans>Editing is paused while this brain moves to the cloud.</Trans>
      </p>
    </div>
  );
}
