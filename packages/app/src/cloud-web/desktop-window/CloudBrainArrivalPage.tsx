import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { CloudOffIcon, LockIcon } from 'lucide-react';
import { useEffect } from 'react';
import { AppUpdateRequiredBannerWhenRequired } from '@/components/AppUpdateRequiredBanner';
import { useInsideHeaderBannerArea } from '@/components/HeaderBanner';
import { clients } from '@/lib/data/clients/installed-clients';
import { REASON_COPY } from '@/lib/reason-copy';
import { subscribeToReturn } from '@/lib/return-refresh';
import { BrainRetrying } from '../BrainRetrying';
import { requestArrivalFocus } from '../brain-switch';
import { InvitationInPlaceOfUnavailable } from '../InvitationInPlaceOfUnavailable';
import { ShellUnavailablePage } from '../ShellUnavailablePage';
import { useAutomaticRecheck } from '../use-automatic-recheck';
import { useOnReconnect } from '../use-on-reconnect';
import { backgroundProcessRunning } from './background-process-status';
import type { UnshownCloudBrain } from './cloud-brain-entry';
import { DoorwayWaitsForBackgroundProcessPage } from './DoorwayWaitsForBackgroundProcessPage';
import { SignedOutPage } from './SignedOutPage';

function CloudBrainRefused({
  arrivalPath,
  namesPage,
}: {
  arrivalPath: string;
  namesPage: boolean;
}) {
  const { t } = useLingui();
  return (
    <ShellUnavailablePage
      icon={<LockIcon aria-hidden="true" />}
      arrivalPath={arrivalPath}
      title={namesPage ? t`This page isn't available` : t`This brain isn't available`}
      description={
        namesPage ? (
          <Trans context="unavailable page">
            It may have been moved or deleted, or you may not have access to it.
          </Trans>
        ) : (
          <Trans context="unavailable brain">
            It may have been moved or deleted, or you may not have access to it.
          </Trans>
        )
      }
      workspaceAlias={null}
    />
  );
}

export function CloudBrainArrivalPage({
  arrival,
  arrivalPath,
  namesPage,
  brainId,
  documentPath,
}: {
  arrival: UnshownCloudBrain;
  arrivalPath: string;
  namesPage: boolean;
  brainId?: string | null;
  documentPath?: string | null;
}) {
  const { t } = useLingui();
  const insideFrame = useInsideHeaderBannerArea();
  const router = useRouter();
  const tryAgain = () => {
    requestArrivalFocus(arrivalPath);
    void router.invalidate();
  };
  useEffect(() => {
    if (arrival.kind !== 'cannot-say') return;
    const thisComputer = clients().thisComputer;
    if (thisComputer === null) return;
    const { backgroundProcess } = thisComputer;
    let stopped = false;
    let retrying = false;
    let askedAgain = false;
    const retry = () => {
      if (retrying) {
        askedAgain = true;
        return;
      }
      retrying = true;
      void router.invalidate().finally(() => {
        retrying = false;
        if (stopped || !askedAgain) return;
        askedAgain = false;
        retry();
      });
    };
    const retryIfRunning = () => {
      if (backgroundProcessRunning(backgroundProcess.current())) retry();
    };
    const stopBackgroundProcess = backgroundProcess.subscribe(retryIfRunning);
    const stopSignals = clients().signals.subscribe((signal) => {
      if (signal === 'account' || signal === 'resync') retry();
    });
    retryIfRunning();
    return () => {
      stopped = true;
      stopBackgroundProcess();
      stopSignals();
    };
  }, [arrival.kind, router]);
  useEffect(() => {
    if (arrival.kind !== 'refused') return;
    return subscribeToReturn(() => void router.invalidate());
  }, [arrival.kind, router]);
  useAutomaticRecheck(
    arrival.kind === 'unreachable' ? arrival : null,
    () => void router.invalidate(),
  );
  useOnReconnect(() => {
    if (arrival.kind === 'unreachable') void router.invalidate();
  });
  switch (arrival.kind) {
    case 'signed-out':
      return <SignedOutPage arrivalPath={arrivalPath} />;
    case 'refused':
      return (
        <InvitationInPlaceOfUnavailable brainId={brainId} documentPath={documentPath}>
          <CloudBrainRefused arrivalPath={arrivalPath} namesPage={namesPage} />
        </InvitationInPlaceOfUnavailable>
      );
    case 'background-process-needs-you':
      return <DoorwayWaitsForBackgroundProcessPage arrivalPath={arrivalPath} />;
    case 'unreachable':
      if (arrival.retry.kind === 'after' && !arrival.beingApplied)
        return <BrainRetrying onRetry={tryAgain} frameShowsUpdate={insideFrame} />;
      return (
        <>
          {insideFrame ? null : <AppUpdateRequiredBannerWhenRequired />}
          <ShellUnavailablePage
            icon={<CloudOffIcon aria-hidden="true" />}
            arrivalPath={arrivalPath}
            title={t`Couldn't open this brain`}
            description={
              arrival.beingApplied ? (
                t(REASON_COPY.membership_pending())
              ) : (
                <Trans>Check your connection and try again.</Trans>
              )
            }
            workspaceAlias={null}
            onRetry={tryAgain}
          />
        </>
      );
    case 'cannot-say':
      return (
        <ShellUnavailablePage
          icon={<CloudOffIcon aria-hidden="true" />}
          arrivalPath={arrivalPath}
          title={t`Your account couldn't be loaded.`}
          workspaceAlias={null}
          onRetry={tryAgain}
        />
      );
  }
}
