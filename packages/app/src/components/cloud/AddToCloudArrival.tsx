import { parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { HeaderBanner, HeaderBannerArea } from '@/components/HeaderBanner';
import { LazyOverlay } from '@/components/LazySurface';
import { Button } from '@/components/ui/base-button';
import { useShownBrain } from '@/lib/brain-scope';
import { sessionItem } from '@/lib/browser-storage/web-storage';
import { CONVERT_STATUS_POLL_MS, isConvertStageTerminal } from '@/lib/cloud-convert';
import { reportCloudConvertStatus } from '@/lib/cloud-convert-running';
import { queryClient } from '@/lib/data/query-client';
import { readAgain } from '@/lib/data/read-again';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';
import type { AddToCloudBridge } from './AddToCloudDialog';
import { PROBLEM_COPY } from './add-to-cloud-copy';
import { LazyAddToCloudDialog } from './LazyAddToCloudDialog';
import {
  type MoveFailureArrival,
  reportMoveToSource,
  subscribeMoveFailureArrival,
} from './move-failure-arrival';

const closedMove = sessionItem('ok-move-to-cloud-closed-attempt', {
  per: 'app',
  because:
    'one move spans the local brain, the moving-to-cloud page and the cloud brain it creates, so no single brain or account owns whether the window closed it',
});

function recoveryProblem(status: CloudConvertStatus) {
  return status.problem === 'upload-paused' || status.problem === 'move-unconfirmed'
    ? status.problem
    : null;
}

interface ShownMove {
  readonly found: CloudConvertStatus;
  readonly open: boolean;
}

export function AddToCloudArrival({ bridge }: { bridge: AddToCloudBridge }) {
  const { t } = useLingui();
  const shown = useShownBrain();
  const showsLocalBrain = shown?.kind === 'local';
  const shownCloudBrain = shown?.kind === 'cloud' ? shown.brain.brainId : null;
  const [move, setMove] = useState<ShownMove | null>(null);
  if (showsLocalBrain && move !== null) setMove(null);
  const hidden = move?.open === false ? move.found : null;

  const returnToNotice = useRef<string | null>(null);
  const atHome = !showsLocalBrain && shownCloudBrain === null;
  const recovery = atHome && hidden ? recoveryProblem(hidden) : null;
  const watching = hidden !== null && (!isConvertStageTerminal(hidden.stage) || recovery !== null);

  useEffect(() => {
    if (showsLocalBrain) return;
    let cancelled = false;
    let polling = false;
    const findMove = (registered: MoveFailureArrival | null) => {
      if (registered === null && polling) return;
      if (registered === null) polling = true;
      bridge.cloud
        .convertStatus()
        .then((status) => {
          if (cancelled) return;
          if (status === null) {
            if (watching) {
              reportCloudConvertStatus(null);
              setMove(null);
            }
            return;
          }
          const source = reportMoveToSource(status);
          if (registered !== null && registered !== source) return;
          const moved = status.projectUrl ? parseCloudBrainUrl(status.projectUrl) : null;
          const landed = shownCloudBrain !== null && moved?.projectId === shownCloudBrain;
          const failedOnSource = status.stage === 'failed' && source !== null;
          if (shownCloudBrain !== null && !landed && !failedOnSource) {
            if (watching) setMove(null);
            return;
          }
          if (watching) reportCloudConvertStatus(status);
          if (atHome && recoveryProblem(status)) {
            setMove((current) =>
              current?.found.attemptId === status.attemptId &&
              (current.open || current.found.problem === status.problem)
                ? current
                : { found: status, open: false },
            );
            return;
          }
          const closed = closedMove.read();
          const endUnseen = closed === status.attemptId && status.settingsNotMoved === true;
          if (closed?.startsWith(status.attemptId) && !endUnseen) {
            if (isConvertStageTerminal(status.stage)) setMove(null);
            else if (hidden?.attemptId !== status.attemptId || recovery)
              setMove({ found: status, open: false });
            return;
          }
          if (
            isConvertStageTerminal(status.stage) &&
            !failedOnSource &&
            !status.canResume &&
            !endUnseen &&
            (registered !== null || !landed)
          ) {
            if (watching) setMove(null);
            return;
          }
          setMove((current) =>
            current?.open && current.found.attemptId === status.attemptId
              ? current
              : { found: status, open: true },
          );
        })
        .catch((error: unknown) => {
          console.warn('[AddToCloudArrival] convertStatus failed:', error);
        })
        .finally(() => {
          if (registered === null) polling = false;
        });
    };
    const unsubscribe = subscribeMoveFailureArrival((arrival) => {
      if (arrival !== null) findMove(arrival);
    });
    findMove(null);
    const timer = watching ? setInterval(() => findMove(null), CONVERT_STATUS_POLL_MS) : undefined;
    return () => {
      cancelled = true;
      clearInterval(timer);
      unsubscribe();
    };
  }, [bridge, showsLocalBrain, shownCloudBrain, hidden, atHome, recovery, watching]);

  const open =
    move?.open === true &&
    (shownCloudBrain === null ||
      !move.found.projectUrl ||
      parseCloudBrainUrl(move.found.projectUrl)?.projectId === shownCloudBrain);
  const setOpen = (next: boolean, status?: CloudConvertStatus | null) => {
    if (move === null) return;
    const found = status ?? move.found;
    if (!next) {
      closedMove.write(status ? found.attemptId : `${found.attemptId} ended`);
      returnToNotice.current = status && recoveryProblem(status) ? status.attemptId : null;
      void readAgain(queryClient, { queryKey: thisComputerBrainsReadOptions().queryKey });
    }
    setMove({ found, open: next });
  };

  return (
    <>
      {recovery && (
        <HeaderBannerArea
          onFocusLost={() =>
            document
              .querySelector<HTMLElement>('[data-slot="shell-content"]')
              ?.focus({ preventScroll: true })
          }
        >
          <HeaderBanner
            severity="destructive"
            testId="move-recovery"
            detail={t(PROBLEM_COPY[recovery])}
            actions={
              <Button
                variant="outline"
                size="xs"
                onClick={() => setOpen(true)}
                ref={(button) => {
                  if (button && hidden?.attemptId === returnToNotice.current) {
                    returnToNotice.current = null;
                    button.focus({ preventScroll: true });
                  }
                }}
              >
                <Trans>Show details</Trans>
              </Button>
            }
          >
            <Trans>Setup needs attention</Trans>
          </HeaderBanner>
        </HeaderBannerArea>
      )}
      <LazyOverlay open={open} onDismiss={() => setOpen(false)}>
        <LazyAddToCloudDialog
          open={open}
          onOpenChange={setOpen}
          onHide={(status) => setOpen(false, status)}
          bridge={bridge}
          runFound={move?.found ?? null}
        />
      </LazyOverlay>
    </>
  );
}
