import { RouterProvider, useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { watchAccountTelemetry } from '../account-telemetry';
import { watchNewWindowGestures } from '../new-window-gesture';
import { isRouteWithoutEdits } from '../shell-place-state';
import { DesktopWindowDialogs } from './DesktopWindowDialogs';
import { NothingDrawnYet } from './DesktopWindowPage';
import { startSignIn } from './sign-in-action';
import type { DesktopWindowStart } from './start-desktop-window';

export function DesktopWindowRoot({ start }: { start: DesktopWindowStart }) {
  const { bridge, router, targets } = start;
  useEffect(watchAccountTelemetry, []);
  useEffect(() => watchNewWindowGestures(document), []);
  useEffect(() => subscribeLocalMenuAction(['sign-in'], startSignIn), []);
  useEffect(() => targets?.follow(router), [router, targets]);
  const withoutEdits = useRouterState({
    router,
    select: (state) => isRouteWithoutEdits(state.matches.map((match) => match.routeId)),
  });
  const nothingRouted = useRouterState({ router, select: (state) => state.matches.length === 0 });
  return (
    <>
      <AppErrorBoundary>
        <RouterProvider router={router} />
      </AppErrorBoundary>
      {nothingRouted && <NothingDrawnYet />}
      <BrainAccountRecoveryDialog withoutEdits={withoutEdits} />
      <DesktopWindowDialogs bridge={bridge} />
    </>
  );
}
