import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Outlet, useMatch, useRouter } from '@tanstack/react-router';
import { useEffect, useEffectEvent } from 'react';
import { BrainProviders } from '@/App';
import { MoveStartAcceptedContext } from '@/components/cloud/move-failure-arrival';
import { enterBrain } from '@/lib/brain-scope';
import { useRecordFirstOpen } from '@/lib/data/opened-brains';
import { queryClient } from '@/lib/data/query-client';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { DeviceBrainSettingsHost } from '@/settings/root/DeviceBrainSettingsHost';
import { folderBrainSettingsPlace } from '@/settings/root/folder-brain-settings-place';
import { localBrainRecordReadOptions } from '@/settings/root/local-brain-record';
import { BrainConnecting } from '../BrainConnecting';
import { BrainEditorSurface } from '../BrainEditorSurface';
import { BrainShown } from '../BrainShown';
import { BrainSkeleton } from '../BrainSkeleton';
import { LazyLocalBrainSettingsDialog } from '../LazyBrainSettingsDialogs';
import { LocalBrainFirstImport } from '../LocalBrainFirstImport';
import { LocalBrainFolderMissing } from '../LocalBrainFolderMissing';
import { LocalBrainSettingsOpener } from '../LocalBrainSettingsOpener';
import { localBrainPath } from '../this-computer-paths';
import { FollowLocalBrainServer } from './FollowLocalBrainServer';
import { LocalBrainOpenFailed } from './LocalBrainOpenFailed';
import { goToThisComputerHome } from './local-brain-navigation';
import {
  reviewingUnavailableBrain,
  UnavailableBrainDeleteButton,
  useWindowDeletesBrains,
} from './UnavailableBrainDeleteHost';
import { LocalBrainDeletionHold, useLocalBrainOpen } from './use-local-brain-open';
import { localBrainsBridge } from './window-bridge';

export function LocalBrainOpenPage({ brainId }: { brainId: DeviceBrainId }) {
  const { t } = useLingui();
  const router = useRouter();
  const editorShown =
    useMatch({ from: '/this-device/$brainId/', shouldThrow: false }) !== undefined;
  const listed = useQuery(thisComputerBrainsReadOptions()).data?.find(
    (brain) => brain.id === brainId,
  );
  const brainName = listed?.name ?? t`this brain`;
  const goHome = () => void goToThisComputerHome(router);
  const deleteAction = useWindowDeletesBrains() ? (
    <UnavailableBrainDeleteButton brainId={brainId} cause="folder-missing" />
  ) : undefined;
  const brain = { host: 'device', brainId } as const;
  const record = localBrainRecordReadOptions(folderBrainSettingsPlace(brain));
  const saved = useQuery({ ...record, enabled: false });
  const arrivalName = listed?.name ?? saved.data?.name;
  const open = useLocalBrainOpen(brainId, (server) => {
    enterBrain({ brain, server });
    queryClient.query(record).catch(() => undefined);
  });
  const { state } = open;
  useRecordFirstOpen(state.kind === 'ready' ? brain : undefined);
  const onRemoval = useEffectEvent((id: DeviceBrainId) => {
    if (id !== brainId || reviewingUnavailableBrain(brainId) || open.deletionHeld()) return;
    open.reopening.fail({
      kind: 'not-on-this-computer',
      message: t`This brain is no longer available.`,
    });
  });
  useEffect(() => localBrainsBridge().onBrainDeleted((event) => onRemoval(event.brainId)), []);

  switch (state.kind) {
    case 'opening':
      return state.retryingAfter?.kind === 'folder-not-found' ? (
        <LocalBrainFolderMissing
          brainName={brainName}
          folder={state.retryingAfter.folder}
          deleteAction={deleteAction}
          tryAgain={() => open.tryAgain()}
          goHome={goHome}
          retryPending
        />
      ) : (
        <BrainSkeleton />
      );
    case 'importing':
      return (
        <LocalBrainFirstImport
          brainName={brainName}
          progress={state.progress}
          cancel={() => {
            open.cancel();
            goHome();
          }}
        />
      );
    case 'ready':
      return (
        <DeviceBrainSettingsHost brain={brain}>
          <BrainProviders connecting={<BrainConnecting />}>
            <FollowLocalBrainServer
              brainId={brainId}
              server={state.server}
              reopening={open.reopening}
            />
            <LocalBrainSettingsOpener>
              <MoveStartAcceptedContext value={open.recordMoveStart}>
                {editorShown && arrivalName && (
                  <BrainShown brainPath={localBrainPath(brainId)} alias={arrivalName} />
                )}
                <BrainEditorSurface editorShown={editorShown} />
                <Outlet />
                <LocalBrainDeletionHold value={open.holdReopen}>
                  <LazyLocalBrainSettingsDialog brainId={brainId} />
                </LocalBrainDeletionHold>
              </MoveStartAcceptedContext>
            </LocalBrainSettingsOpener>
          </BrainProviders>
        </DeviceBrainSettingsHost>
      );
    case 'failed':
      return state.failure.kind === 'folder-not-found' ? (
        <LocalBrainFolderMissing
          brainName={brainName}
          folder={state.failure.folder}
          deleteAction={deleteAction}
          tryAgain={() => open.tryAgain()}
          goHome={goHome}
        />
      ) : (
        <LocalBrainOpenFailed
          brainId={brainId}
          brainName={brainName}
          lastKnownFolder={listed?.folder ?? null}
          failure={state.failure}
          tryAgain={open.tryAgain}
          goHome={goHome}
        />
      );
  }
}
