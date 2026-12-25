import { useLingui } from '@lingui/react/macro';
import { type ComponentProps, type ReactNode, Suspense, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { LazyAgentThreadClientBinder, LazySessionsHost } from './AgentsPanel';
import { RegionErrorBoundary } from './RegionErrorBoundary';

type WaitingLaunch = Pick<ComponentProps<typeof LazySessionsHost>, 'launch' | 'onLaunchTaken'>;

function RefuseLaunch({ launch, onLaunchTaken }: WaitingLaunch) {
  useEffect(() => {
    if (launch == null) return;
    launch.receipt?.settle(false);
    onLaunchTaken?.(launch);
  }, [launch, onLaunchTaken]);
  return null;
}

function PaneRegion({
  surface,
  container,
  launch,
  onLaunchTaken,
  children,
}: Pick<ComponentProps<typeof LazySessionsHost>, 'surface' | 'container'> &
  WaitingLaunch & {
    readonly children: ReactNode;
  }) {
  const { t } = useLingui();
  return (
    <RegionErrorBoundary
      title={
        surface === 'agents-panel'
          ? t`Couldn't display your chats`
          : t`Couldn't display the terminal`
      }
      frame={(fallback) => (
        <>
          <RefuseLaunch launch={launch} onLaunchTaken={onLaunchTaken} />
          {container == null ? null : createPortal(fallback, container)}
        </>
      )}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </RegionErrorBoundary>
  );
}

export function SessionsHostRegion(props: ComponentProps<typeof LazySessionsHost>) {
  return (
    <PaneRegion
      surface={props.surface}
      container={props.container}
      launch={props.launch}
      onLaunchTaken={props.onLaunchTaken}
    >
      <LazySessionsHost {...props} />
    </PaneRegion>
  );
}

export function AgentThreadClientRegion({ container }: { readonly container: HTMLElement | null }) {
  return (
    <PaneRegion surface="agents-panel" container={container}>
      <LazyAgentThreadClientBinder />
    </PaneRegion>
  );
}
