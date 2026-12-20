import { Trans, useLingui } from '@lingui/react/macro';
import { type FocusEvent, useId, useLayoutEffect, useRef } from 'react';
import { renderEntityNameList } from '@/components/entity-name';
import { UpdateBlob } from '@/components/UpdateBlob';
import { UpdateDownloadPercent, UpdateDownloadTrack } from '@/components/UpdateDownloadTrack';
import {
  downloadingBody,
  gettingLatestBody,
  relaunchingBody,
  relaunchingDescription,
  toastABody,
} from '@/components/UpdateNotices.shared';
import { Alert, AlertButton } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/spinner';
import { appDownloadUrl } from '@/lib/app-download-url';
import type { OkDesktopBridge, OkUpdateCheckFailure } from '@/lib/desktop-bridge-types';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { cn } from '@/lib/utils';
import { SettingsBrowserLink } from '@/settings/kit/settings-browser-link';
import { SettingsSearchOmitted } from '@/settings/search/settings-search';
import {
  offeredControls,
  type SyncPausedControls,
  type SyncPausedUpdateStep,
  updateStepMood,
} from './sync-paused-update-step';

interface UpdateOffer {
  readonly step: SyncPausedUpdateStep;
  readonly check: () => void;
}

export function SyncPausedForUpdateNotice({
  brains,
  bridge,
  offer,
}: {
  readonly brains: readonly string[];
  readonly bridge: OkDesktopBridge;
  readonly offer: UpdateOffer | null;
}) {
  const titleId = useId();
  const focus = useFocusKeptOnOffer(offer === null ? null : offeredControls(offer.step));
  if (brains.length === 0) return null;
  const step = offer?.step ?? null;
  const download = step?.kind === 'downloading' ? step : null;
  return (
    <SettingsSearchOmitted>
      <Alert
        {...focus}
        role="group"
        aria-labelledby={titleId}
        tabIndex={-1}
        variant="warning"
        className="text-start"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="size-7 shrink-0 self-start" aria-hidden="true">
            {download ? null : <UpdateBlob mood={updateStepMood(step)} size={28} />}
          </div>
          <div className="flex min-w-0 basis-48 grow flex-col gap-1">
            <p id={titleId} className="font-medium">
              <PausedTitle brains={brains} />
            </p>
            <p>
              {bridge.platform === 'darwin' ? (
                <Trans>
                  Update OpenKnowledge to resume syncing. Your changes are still on this Mac.
                </Trans>
              ) : (
                <Trans>
                  Update OpenKnowledge to resume syncing. Your changes are still on this computer.
                </Trans>
              )}
            </p>
            {offer === null ? null : (
              <div className="flex items-baseline justify-between gap-3">
                <p
                  role="status"
                  className={cn('empty:sr-only', offer.step.kind === 'checking' && 'sr-only')}
                >
                  <UpdateStepText step={offer.step} />
                </p>
                {download === null || download.percent === null ? null : (
                  <UpdateDownloadPercent percent={download.percent} />
                )}
              </div>
            )}
            {download === null ? null : (
              <div className="pt-3">
                <UpdateDownloadTrack percent={download.percent} />
              </div>
            )}
          </div>
          {offer === null ? null : (
            <StepActions
              step={offer.step}
              check={offer.check}
              downloadUrl={appDownloadUrl(bridge)}
            />
          )}
        </div>
      </Alert>
    </SettingsSearchOmitted>
  );
}

function PausedTitle({ brains }: { readonly brains: readonly string[] }) {
  const { i18n } = useLingui();
  const names = renderEntityNameList(brains, i18n.locale);
  return <Trans>Sync paused for {names}</Trans>;
}

export function UpdateStepText({ step }: { readonly step: SyncPausedUpdateStep }) {
  switch (step.kind) {
    case 'relaunch':
    case 'ready':
      return renderLocalizedMessage(toastABody(step.version));
    case 'getting-latest':
      return renderLocalizedMessage(gettingLatestBody);
    case 'relaunching':
      return (
        <>
          {renderLocalizedMessage(relaunchingBody)} {renderLocalizedMessage(relaunchingDescription)}
        </>
      );
    case 'checking':
      return <Trans>Checking for updates</Trans>;
    case 'downloading':
      return renderLocalizedMessage(downloadingBody(step.version));
    case 'manual-download': {
      const { version } = step;
      return version === null ? (
        <Trans>This copy of OpenKnowledge can't update itself.</Trans>
      ) : (
        <Trans>Version {version} is available to download.</Trans>
      );
    }
    case 'none-newer':
      return <Trans>No newer version was found.</Trans>;
    case 'failed':
      return <FailureText reason={step.reason} />;
    case 'checks-unavailable':
    case 'update':
      return null;
  }
}

function FailureText({ reason }: { readonly reason: OkUpdateCheckFailure }) {
  switch (reason) {
    case 'offline':
      return <Trans>Couldn't check for updates because this device is offline.</Trans>;
    case 'timed-out':
      return (
        <Trans>
          Couldn't check for updates because the update server took too long to respond.
        </Trans>
      );
    case 'restart-needed':
      return (
        <Trans>
          OpenKnowledge can't check again until it restarts. Quit and reopen it, then check again.
        </Trans>
      );
    case 'download-failed':
      return <Trans>The update couldn't be downloaded.</Trans>;
    case 'other':
      return <Trans>Couldn't check for updates.</Trans>;
  }
}

function StepActions({ step, check, downloadUrl }: UpdateOffer & { readonly downloadUrl: string }) {
  const controls = offeredControls(step);
  if (controls === null) return null;
  if (controls === 'link')
    return (
      <SettingsBrowserLink href={downloadUrl} variant="outline-mono" className="text-foreground">
        <Trans>Download</Trans>
      </SettingsBrowserLink>
    );
  const checking = step.kind === 'checking';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <AlertButton
        disabled={checking}
        focusableWhenDisabled
        onClick={step.kind === 'relaunch' ? step.relaunch : check}
      >
        {checking ? <Spinner aria-hidden="true" /> : null}
        <span>
          <StepButtonLabel step={step} />
        </span>
      </AlertButton>
      {controls === 'button-and-link' ? (
        <SettingsBrowserLink href={downloadUrl} variant="ghost-mono" className="text-foreground">
          <Trans>Download</Trans>
        </SettingsBrowserLink>
      ) : null}
    </div>
  );
}

function StepButtonLabel({ step }: { readonly step: SyncPausedUpdateStep }) {
  switch (step.kind) {
    case 'relaunch':
      return <Trans>Relaunch</Trans>;
    case 'checking':
      return <Trans>Checking for updates</Trans>;
    case 'update':
      return <Trans>Update</Trans>;
    default:
      return <Trans>Check again</Trans>;
  }
}

function useFocusKeptOnOffer(controls: SyncPausedControls) {
  const ref = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  useLayoutEffect(() => {
    const notice = ref.current;
    if (notice === null || !held.current) return;
    const focused = document.activeElement;
    if (focused !== notice && notice.contains(focused)) return;
    const offered = controls === null ? null : notice.querySelector<HTMLElement>('button, a');
    (offered ?? notice).focus();
  }, [controls]);
  return {
    ref,
    onFocus: () => {
      held.current = true;
    },
    onBlur: ({ currentTarget, relatedTarget }: FocusEvent<HTMLDivElement>) => {
      held.current = currentTarget.contains(relatedTarget);
    },
  };
}
