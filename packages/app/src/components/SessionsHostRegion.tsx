import { useLingui } from '@lingui/react/macro';
import { type ComponentProps, type ReactNode, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { LazyAgentThreadClientBinder, LazySessionsHost } from './AgentsPanel';
import { RegionErrorBoundary } from './RegionErrorBoundary';

function PaneRegion({
  surface,
  container,
  children,
}: Pick<ComponentProps<typeof LazySessionsHost>, 'surface' | 'container'> & {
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
      frame={(fallback) => (container == null ? null : createPortal(fallback, container))}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </RegionErrorBoundary>
  );
}

export function SessionsHostRegion(props: ComponentProps<typeof LazySessionsHost>) {
  return (
    <PaneRegion surface={props.surface} container={props.container}>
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
