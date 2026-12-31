import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { CloudBrainIdentitySchema, type DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { useRouteContext, useRouter } from '@tanstack/react-router';
import { CircleAlertIcon } from 'lucide-react';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { useUpdateChecksAvailable } from '@/lib/desktop-about-watch';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { isPlainActivation } from '../brain-switch';
import { brainLinkMarker, openBrainInNewWindow } from '../new-window-gesture';
import { ShellPageState } from '../ShellPageState';
import { usePresentedRoute } from '../use-shell-location';
import { BackgroundProcessRetry } from './BackgroundProcessRetry';
import { cloudBrainHref } from './brain-arrival';
import { brainOpenFailureMessage, brainOpenFailureTitle } from './brain-open-failure-copy';
import { UnavailableBrainDeleteButton, useWindowDeletesBrains } from './UnavailableBrainDeleteHost';
import { goToWindowTarget } from './window-targets';

export function LocalBrainOpenFailed({
  brainId,
  brainName,
  lastKnownFolder,
  failure,
  tryAgain,
  goHome,
}: {
  brainId: DeviceBrainId;
  brainName: string;
  lastKnownFolder: string | null;
  failure: Exclude<BrainOpenFailure, { kind: 'folder-not-found' }>;
  tryAgain: (stopHolder: boolean) => void;
  goHome: () => void;
}) {
  const { brainPath } = usePresentedRoute();
  const router = useRouter();
  const mainWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind === 'main',
  });
  const deletesBrains = useWindowDeletesBrains();
  const cause = failure.kind === 'cannot-open' ? failure.unopenableCause : undefined;
  const newer = cause === 'newer-version';
  const bridge = window.okDesktop;
  const checks = useUpdateChecksAvailable(
    newer && bridge?.config.updateEligibility === 'vendor' ? bridge : undefined,
  );
  const retry =
    failure.kind === 'could-not-start' ||
    (failure.kind === 'cannot-open' &&
      !cause &&
      failure.retryable !== false &&
      failure.recordRefusal !== 'unbound' &&
      (!failure.lockRefusal || failure.lockRefusal.reason === 'busy'));
  const message = brainOpenFailureMessage(failure);
  const destination =
    failure.kind === 'moved-to-cloud' && failure.conversion.state === 'converted'
      ? parseCloudBrainUrl(failure.conversion.projectUrl)
      : null;
  const movedBrain =
    destination === null
      ? null
      : CloudBrainIdentitySchema.parse({
          host: 'cloud',
          server: destination.origin,
          brainId: destination.projectId,
        });
  return (
    <ShellPageState
      kind="recovery"
      icon={<CircleAlertIcon aria-hidden="true" />}
      arrivalPath={brainPath}
      announcement="alert"
      unopened
      title={
        cause
          ? renderLocalizedMessage(msg({ message: "Couldn't open {brainName}" }), {
              brainName: renderEntityName(brainName),
            })
          : brainOpenFailureTitle(failure)
      }
      description={
        cause ? (
          <>
            {newer ? (
              <>
                <span>
                  <Trans>
                    This brain was saved by a newer version of OpenKnowledge. Updating OpenKnowledge
                    may open it.
                  </Trans>
                </span>
                {bridge?.config.updateEligibility === 'self-managed' ? (
                  <p>
                    <Trans>Rebuild from newer source and reopen the app</Trans>
                  </p>
                ) : null}
              </>
            ) : (
              <span>
                <Trans>This brain's local database is damaged.</Trans>
              </span>
            )}
            {lastKnownFolder === null ? null : (
              <p>
                <Trans>Last known folder</Trans> {renderFilePath(lastKnownFolder)}
              </p>
            )}
          </>
        ) : message === null ? undefined : (
          <span dir="auto" className="wrap-anywhere">
            {message}
          </span>
        )
      }
    >
      <div className="flex flex-wrap justify-center gap-2">
        {failure.kind === 'held-by-another-app' && failure.canStopHolder ? (
          <Button onClick={() => tryAgain(true)}>
            <Trans>Stop it and open here</Trans>
          </Button>
        ) : null}
        {newer && checks ? (
          <Button
            onClick={() =>
              void goToWindowTarget(router, {
                kind: 'settings',
                section: 'about',
                checkForUpdates: true,
              })
            }
          >
            <Trans>Check for updates</Trans>
          </Button>
        ) : null}
        {retry ? (
          <Button onClick={() => tryAgain(false)}>
            <Trans>Try again</Trans>
          </Button>
        ) : null}
        {failure.kind === 'background-process-needs-you' ? (
          <BackgroundProcessRetry afterTryAgain={() => tryAgain(false)} />
        ) : null}
        {movedBrain !== null ? (
          <a
            href={cloudBrainHref(movedBrain, undefined)}
            {...brainLinkMarker(movedBrain)}
            onClick={(event) => {
              if (!isPlainActivation(event)) return;
              event.preventDefault();
              if (mainWindow) void goToWindowTarget(router, { kind: 'brain', brain: movedBrain });
              else openBrainInNewWindow(movedBrain);
            }}
            className={buttonVariants()}
          >
            <Trans>Open in cloud</Trans>
          </a>
        ) : null}
        <Button variant={cause && !checks ? 'default' : 'outline-mono'} onClick={goHome}>
          <Trans>Go to Home</Trans>
        </Button>
      </div>
      {cause && deletesBrains ? (
        <UnavailableBrainDeleteButton brainId={brainId} cause={cause} />
      ) : null}
    </ShellPageState>
  );
}
