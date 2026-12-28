import { Toolbar } from '@base-ui/react/toolbar';
import { useLingui } from '@lingui/react/macro';
import type { PanzoomObject } from '@panzoom/panzoom';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  RefreshCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { RefObject } from 'react';
import { Button } from '@/components/ui/base-button';
import { useReducedMotion } from '@/hooks/use-reduced-motion';

const PAN_STEP = 48;

export function PanzoomControls({
  panzoomRef,
  unavailable,
}: {
  panzoomRef: RefObject<PanzoomObject | null>;
  unavailable: boolean;
}) {
  const { t } = useLingui();
  const reducedMotion = useReducedMotion();
  const panButtonProps = {
    render: <Button size="icon-sm" variant="secondary" className="border-border" />,
    focusableWhenDisabled: false,
  };
  const labels = {
    zoomIn: t`Zoom in`,
    zoomOut: t`Zoom out`,
    reset: t`Reset view`,
    panUp: t`Pan up`,
    panDown: t`Pan down`,
    panLeft: t`Pan left`,
    panRight: t`Pan right`,
  };

  const panBy = (x: number, y: number) => {
    panzoomRef.current?.pan(x, y, {
      animate: !reducedMotion,
      duration: 200,
      easing: 'ease-out',
      relative: true,
    });
  };

  return (
    <Toolbar.Root
      className="absolute right-3 bottom-3 grid grid-cols-3 gap-1"
      data-testid="excalidraw-lightbox-actions"
      aria-label={t`Board controls`}
      disabled={unavailable}
    >
      <span aria-hidden="true" />
      <Toolbar.Button
        {...panButtonProps}
        title={labels.panUp}
        aria-label={labels.panUp}
        onClick={() => panBy(0, PAN_STEP)}
      >
        <ArrowUp className="size-4" aria-hidden="true" />
      </Toolbar.Button>
      <Toolbar.Button
        {...panButtonProps}
        title={labels.zoomIn}
        aria-label={labels.zoomIn}
        onClick={() => panzoomRef.current?.zoomIn()}
      >
        <ZoomIn className="size-4" aria-hidden="true" />
      </Toolbar.Button>
      <Toolbar.Button
        {...panButtonProps}
        title={labels.panLeft}
        aria-label={labels.panLeft}
        onClick={() => panBy(PAN_STEP, 0)}
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
      </Toolbar.Button>
      <Toolbar.Button
        {...panButtonProps}
        title={labels.reset}
        aria-label={labels.reset}
        onClick={() => panzoomRef.current?.reset()}
      >
        <RefreshCcw className="size-4" aria-hidden="true" />
      </Toolbar.Button>
      <Toolbar.Button
        {...panButtonProps}
        title={labels.panRight}
        aria-label={labels.panRight}
        onClick={() => panBy(-PAN_STEP, 0)}
      >
        <ArrowRight className="size-4" aria-hidden="true" />
      </Toolbar.Button>
      <span aria-hidden="true" />
      <Toolbar.Button
        {...panButtonProps}
        title={labels.panDown}
        aria-label={labels.panDown}
        onClick={() => panBy(0, -PAN_STEP)}
      >
        <ArrowDown className="size-4" aria-hidden="true" />
      </Toolbar.Button>
      <Toolbar.Button
        {...panButtonProps}
        title={labels.zoomOut}
        aria-label={labels.zoomOut}
        onClick={() => panzoomRef.current?.zoomOut()}
      >
        <ZoomOut className="size-4" aria-hidden="true" />
      </Toolbar.Button>
    </Toolbar.Root>
  );
}
