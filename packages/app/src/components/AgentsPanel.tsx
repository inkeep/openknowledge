import { useLingui } from '@lingui/react/macro';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { PaneCard } from '@/components/ui/pane-card';
import { useLocalBrainMismatch } from '@/lib/brain-capabilities';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { cn } from '@/lib/utils';

export const LazyAgentThreadClientBinder = lazyWithPreload(() =>
  import('./acp/AgentThreadClientBinder').then((mod) => ({
    default: mod.AgentThreadClientBinder,
  })),
);

export const LazySessionsHost = lazyWithPreload(() =>
  import('./SessionsHost').then((mod) => ({ default: mod.SessionsHost })),
);

export function AgentsPanelMount({
  ref,
  variant,
  shown,
  children,
}: {
  readonly ref: Ref<HTMLElement>;
  readonly variant?: ComponentProps<typeof PaneCard>['variant'];
  readonly shown: boolean;
  readonly children?: ReactNode;
}) {
  const { t } = useLingui();
  const mismatch = useLocalBrainMismatch();
  return (
    <PaneCard pane="agents" variant={variant}>
      <section
        ref={ref}
        data-agents-panel-mount=""
        aria-label={t`Agent panel`}
        inert={!shown || mismatch}
        className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', mismatch && 'opacity-50')}
      >
        {children}
      </section>
    </PaneCard>
  );
}
