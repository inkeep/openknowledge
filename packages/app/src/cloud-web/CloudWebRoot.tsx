import { RouterProvider, useRouterState } from '@tanstack/react-router';
import { use, useEffect } from 'react';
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
import { isRouteWithoutEdits } from './shell-place-state';
import { installCloudStaleBuildPrompt } from './stale-build-prompt';

const router = createCloudWebRouter();
followCloudConnectionInQueries();
startBrainEntryAtPageLoad();
installLeavingKeyGate();
installCloudStaleBuildPrompt();
keepPageWhenAccountSessionEnds(recheckShellAccountSession);
recordResolvedPages(router);
router.subscribe('onResolved', noteCloudRouteResolved);
router.history.subscribe(router.load);
const firstLoad = router.load().catch(console.error);

export function CloudWebRoot() {
  const hasPageToDraw = useRouterState({ router, select: ({ matches }) => matches.length > 0 });
  if (!hasPageToDraw) use(firstLoad);
  return <CloudWebApp />;
}

function CloudWebApp() {
  useEffect(watchShellAccountSignOut, []);
  useEffect(watchSamePersonReturn, []);
  useEffect(watchAccountTelemetry, []);
  const withoutEdits = useRouterState({
    router,
    select: (state) => isRouteWithoutEdits(state.matches.map((match) => match.routeId)),
  });
  return (
    <>
      <AppErrorBoundary>
        <RouterProvider router={router} />
      </AppErrorBoundary>
      <BrainAccountRecoveryDialog withoutEdits={withoutEdits} />
    </>
  );
}
