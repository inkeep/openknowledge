import { RouterProvider, useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { keepPageWhenAccountSessionEnds } from '@/lib/brain-session-ended';
import { noteCloudRouteResolved } from '@/lib/offline-service-worker';
import { watchAccountTelemetry } from './account-telemetry';
import { startBrainEntryAtPageLoad } from './brain-entry';
import { installLeavingKeyGate } from './leaving-key-gate';
import { recordResolvedPages } from './record-resolved-pages';
import { createCloudWebRouter } from './router';
import {
  followCloudConnectionInQueries,
  recheckShellAccountSession,
  watchSamePersonReturn,
  watchShellAccountSignOut,
} from './shell-data';
import { settingsViewOf } from './shell-place-state';
import { installCloudStaleBuildPrompt } from './stale-build-prompt';

const router = createCloudWebRouter();
followCloudConnectionInQueries();
startBrainEntryAtPageLoad();
installLeavingKeyGate();
installCloudStaleBuildPrompt();
keepPageWhenAccountSessionEnds(recheckShellAccountSession);
recordResolvedPages(router);
router.subscribe('onResolved', noteCloudRouteResolved);

export function CloudWebRoot() {
  useEffect(watchShellAccountSignOut, []);
  useEffect(watchSamePersonReturn, []);
  useEffect(watchAccountTelemetry, []);
  const settingsPage = useRouterState({
    router,
    select: (state) => settingsViewOf(state.matches.map((match) => match.routeId)) !== null,
  });
  return (
    <>
      <AppErrorBoundary>
        <RouterProvider router={router} />
      </AppErrorBoundary>
      <BrainAccountRecoveryDialog settingsPage={settingsPage} />
    </>
  );
}
