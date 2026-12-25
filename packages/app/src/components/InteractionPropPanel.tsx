/**
 * We can't use `<PopoverTrigger>` directly because chips render as plain DOM (precedent #activity-suspense-use-promise — 768
 * React portals collapses to one singleton).
 */

import type { VirtualElement } from '@floating-ui/dom';
import type { FC, ReactNode } from 'react';
import { isInteractionElement } from '@/editor/interaction-layer';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent } from './ui/base-popover';
import { TooltipProvider } from './ui/base-tooltip';

type InteractionPropPanelKind =
  | 'internal-link'
  | 'wiki-link'
  | 'raw-mdx-fallback'
  | 'jsx-component';

function reachedRelatedControl(
  event: Event,
  nodeId: string,
  belongsToPanel?: (element: Element) => boolean,
): boolean {
  const reached = event instanceof FocusEvent ? event.relatedTarget : event.target;
  return (
    reached instanceof Element &&
    (reached.closest('[data-ok-layer-spawned]') !== null ||
      isInteractionElement(reached, nodeId) ||
      belongsToPanel?.(reached) === true)
  );
}

interface InteractionPropPanelProps {
  nodeId: string;
  kind: InteractionPropPanelKind;
  ariaLabel: string;
  ariaDescribedBy?: string;
  onDeactivate: () => void;
  belongsToPanel?: (element: Element) => boolean;
  children: ReactNode;
  triggerReference: VirtualElement;
  layout?: 'standard' | 'wide';
  className?: string;
  'data-slot'?: string;
}

export const InteractionPropPanel: FC<InteractionPropPanelProps> = ({
  nodeId,
  kind,
  ariaLabel,
  ariaDescribedBy,
  onDeactivate,
  belongsToPanel,
  children,
  triggerReference,
  layout = 'standard',
  className,
  'data-slot': dataSlot,
}) => {
  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (
          (details.reason === 'outside-press' || details.reason === 'focus-out') &&
          reachedRelatedControl(details.event, nodeId, belongsToPanel)
        ) {
          details.cancel();
          return;
        }
        onDeactivate();
      }}
    >
      <PopoverContent
        anchor={triggerReference}
        side="bottom"
        align="start"
        sideOffset={8}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        data-ok-prop-panel={kind}
        data-ok-declines-keyboard=""
        data-slot={dataSlot}
        initialFocus={false}
        finalFocus={false}
        className={cn(
          'ok-interaction-prop-panel pointer-events-auto block p-3',
          layout === 'wide' ? 'w-[min(720px,calc(100%-1rem))]' : 'w-80',
          className,
        )}
      >
        <TooltipProvider disableHoverablePopup>{children}</TooltipProvider>
      </PopoverContent>
    </Popover>
  );
};
