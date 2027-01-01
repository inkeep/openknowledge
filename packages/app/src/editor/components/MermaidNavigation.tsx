import { Toolbar } from '@base-ui/react/toolbar';
import { useLingui } from '@lingui/react/macro';
import type { PanzoomObject } from '@panzoom/panzoom';
import { Hand, Maximize2, Minus, Plus, Scan } from 'lucide-react';
import { type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { OPT_OUT_ATTR } from '@/editor/clipboard/clipboard-sanitize';
import { DOCUMENT_SCROLL_HOST_SELECTOR, focusPageForReading } from '@/editor/document-scrollports';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { cn } from '@/lib/utils';

export const DEFAULT_PANZOOM_VIEWPORT = { startX: 0, startY: 0, startScale: 1 };

function reset(pz: PanzoomObject | null, reduced: boolean) {
  pz?.reset({ ...DEFAULT_PANZOOM_VIEWPORT, relative: false, animate: !reduced });
}

interface NavigationProps {
  canvas: RefObject<HTMLDivElement | null>;
  panzoom: RefObject<PanzoomObject | null>;
  dedicated: boolean;
  unavailable: boolean;
  onExpand?: () => void;
  onDone?: () => void;
}

function drawingBounds(svg: SVGSVGElement) {
  const viewBox = svg.viewBox.baseVal;
  const matrix = svg.getScreenCTM();
  if (!matrix || !viewBox.width || !viewBox.height) return svg.getBoundingClientRect();
  const origin = new DOMPoint(viewBox.x, viewBox.y).matrixTransform(matrix);
  return {
    left: origin.x,
    top: origin.y,
    width: viewBox.width * matrix.a,
    height: viewBox.height * matrix.d,
  };
}

function midpoint(points: Map<number, PointerEvent>) {
  const [a, b] = points.values();
  if (!b) return { x: a.clientX, y: a.clientY, distance: 0 };
  return {
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
  };
}

export function MermaidNavigation({
  canvas,
  panzoom,
  dedicated,
  unavailable,
  onExpand,
  onDone,
}: NavigationProps) {
  const { t } = useLingui();
  const [exploring, setExploring] = useState(false);
  const active = dedicated || exploring;
  const expanded = !!onDone;
  const drag = useRef<{ from: PointerEvent; moved: boolean } | null>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const entry = useRef<HTMLButtonElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const overview = useRef<HTMLButtonElement>(null);
  const reduced = useReducedMotion();

  useLayoutEffect(() => {
    if (!exploring && restoreFocus.current) {
      entry.current?.focus({ preventScroll: true });
      restoreFocus.current = false;
    }
    const host = canvas.current;
    const controls = toolbar.current;
    const map = overview.current;
    if (!host || !controls || !map || unavailable) return;
    const frame = host.parentElement;
    const points = new Map<number, PointerEvent>();
    const navigationClasses = [
      'touch-none',
      'cursor-grab',
      'active:cursor-grabbing',
      'ring-inset',
      'ring-2',
      'ring-ring',
      'bg-[radial-gradient(var(--border)_1px,transparent_1px)]',
      'bg-size-[16px_16px]',
    ];
    if (active) host.classList.add(...navigationClasses);
    let lastSvg: SVGSVGElement | null = null;

    const updateMap = () => {
      const svg = host.querySelector('svg');
      if (!svg || !active || !map.firstElementChild) {
        map.hidden = true;
        return;
      }
      const rect = drawingBounds(svg);
      const box = host.getBoundingClientRect();
      const fits =
        !rect.width || !rect.height || (rect.width <= box.width && rect.height <= box.height);
      if (fits && map.ownerDocument.activeElement === map)
        resetButton.current?.focus({ preventScroll: true });
      map.hidden = fits;
      if (fits) return;
      const scale = Math.min(120 / rect.width, 72 / rect.height);
      map.style.width = rect.width * scale + 'px';
      map.style.height = rect.height * scale + 'px';
      const marker = map.firstElementChild;
      if (marker instanceof HTMLElement) {
        marker.style.left = ((box.left - rect.left) / rect.width) * 100 + '%';
        marker.style.top = ((box.top - rect.top) / rect.height) * 100 + '%';
        marker.style.width = (box.width / rect.width) * 100 + '%';
        marker.style.height = (box.height / rect.height) * 100 + '%';
      }
      if (lastSvg !== svg) {
        lastSvg = svg;
        const tiles = [...svg.querySelectorAll('[data-mw-entity],.node,.actor')].map((node) => {
          const tile = document.createElement('span');
          const r = node.getBoundingClientRect();
          tile.style.cssText = `position:absolute;background:currentColor;opacity:.4;left:${((r.left - rect.left) / rect.width) * 100}%;top:${((r.top - rect.top) / rect.height) * 100}%;width:${(r.width / rect.width) * 100}%;height:${(r.height / rect.height) * 100}%`;
          return tile;
        });
        map.replaceChildren(marker, ...tiles);
      }
    };
    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      const across =
        e.currentTarget === controls && (e.key === 'ArrowLeft' || e.key === 'ArrowRight');
      if (expanded && across) return;
      if (!active) {
        if (!across) return;
        const buttons = [...controls.querySelectorAll<HTMLButtonElement>('button:enabled')].filter(
          (button) => button.getClientRects().length,
        );
        const current = buttons.findIndex((button) => button === e.target);
        if (current < 0) return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.key === 'ArrowLeft' ? -1 : 1;
        buttons[(current + step + buttons.length) % buttons.length]?.focus();
        return;
      }
      if (
        e.target instanceof Element &&
        e.target.closest('input, textarea, .mw-canvas [contenteditable="true"], .mw-popover')
      )
        return;
      const pz = panzoom.current;
      if (!pz) return;
      const pan = (x: number, y: number) =>
        pz.pan(x, y, { animate: !reduced, duration: 200, easing: 'ease-out', relative: true });
      const actions: Record<string, () => void> = {
        ArrowLeft: () => pan(48, 0),
        ArrowRight: () => pan(-48, 0),
        ArrowUp: () => pan(0, 48),
        ArrowDown: () => pan(0, -48),
        '+': () => pz.zoomIn({ animate: !reduced }),
        '=': () => pz.zoomIn({ animate: !reduced }),
        '-': () => pz.zoomOut({ animate: !reduced }),
        '0': () => reset(pz, reduced),
      };
      if (e.key === 'Escape' && exploring) {
        restoreFocus.current = true;
        setExploring(false);
      } else if (Object.hasOwn(actions, e.key)) {
        actions[e.key]();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    const outside = (e: Event) => {
      if (frame && !e.composedPath().includes(frame)) {
        restoreFocus.current = e.type === 'scroll' && frame.contains(document.activeElement);
        setExploring(false);
      }
    };
    const zoomAt = (pz: PanzoomObject, factor: number, x: number, y: number) => {
      const before = pz.getScale();
      pz.zoom(before * factor, { animate: false });
      const offset = 1 / pz.getScale() - 1 / before;
      const r = host.getBoundingClientRect();
      pz.pan((x - r.left - r.width / 2) * offset, (y - r.top - r.height / 2) * offset, {
        relative: true,
        animate: false,
      });
    };
    const down = (e: PointerEvent) => {
      if (
        e.button !== 0 ||
        !(e.target instanceof Element) ||
        !e.target.closest('.mw-svg-host') ||
        e.target.closest('a, input, textarea, .mw-canvas [contenteditable="true"], .mw-popover')
      )
        return;
      if (e.pointerType === 'touch') {
        if (!active) return;
        e.stopPropagation();
        if (panzoom.current && points.size < 2) points.set(e.pointerId, e);
      } else {
        if (!panzoom.current) return;
        if (active && e.altKey && e.target.closest('[data-mw-entity]'))
          host.focus({ preventScroll: true });
        if (e.altKey || e.target.closest('[data-mw-entity]')) return;
        const { activeElement } = host.ownerDocument;
        const isFieldOpen = activeElement?.matches(':read-write') && !activeElement.contains(host);
        const keysStayIn = active ? frame : host;
        if (!isFieldOpen && !keysStayIn?.contains(activeElement))
          focusPageForReading(host.closest<HTMLElement>(DOCUMENT_SCROLL_HOST_SELECTOR));
        e.preventDefault();
        drag.current = { from: e, moved: false };
      }
    };
    const move = (e: PointerEvent) => {
      const pz = panzoom.current;
      if (!pz) return;
      if (drag.current && !(e.buttons & 1)) drag.current = null;
      if (drag.current?.from.pointerId === e.pointerId) {
        const { from: pressed, moved } = drag.current;
        const dx = e.clientX - pressed.clientX;
        const dy = e.clientY - pressed.clientY;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        if (!moved) {
          host.setPointerCapture(e.pointerId);
          if (!dedicated) setExploring(true);
          host.focus({ preventScroll: true });
        }
        drag.current = { from: e, moved: true };
        pz.pan(dx / pz.getScale(), dy / pz.getScale(), { relative: true, animate: false });
      } else if (points.has(e.pointerId)) {
        if (!host.hasPointerCapture(e.pointerId)) host.setPointerCapture(e.pointerId);
        const prev = midpoint(points);
        points.set(e.pointerId, e);
        const next = midpoint(points);
        if (prev.distance && next.distance) {
          zoomAt(pz, next.distance / prev.distance, prev.x, prev.y);
        }
        pz.pan((next.x - prev.x) / pz.getScale(), (next.y - prev.y) / pz.getScale(), {
          relative: true,
          animate: false,
        });
      }
    };
    const up = (e: PointerEvent) => {
      points.delete(e.pointerId);
      if (drag.current?.from.pointerId === e.pointerId) drag.current = null;
    };
    const wheel = (e: WheelEvent) => {
      const pz = panzoom.current;
      if (!pz || !active) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        zoomAt(pz, Math.exp(-Math.max(-40, Math.min(40, e.deltaY)) * 0.01), e.clientX, e.clientY);
      } else {
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? host.clientHeight : 1;
        const scale = pz.getScale();
        pz.pan((-e.deltaX * unit) / scale, (-e.deltaY * unit) / scale, { relative: true });
      }
    };
    const jump = (event: MouseEvent) => {
      const pz = panzoom.current;
      const svg = host.querySelector('svg');
      if (!pz || !svg) return;
      const r = map.getBoundingClientRect(),
        b = drawingBounds(svg),
        v = host.getBoundingClientRect();
      const x = event.detail ? (event.clientX - r.left) / r.width : 0.5;
      const y = event.detail ? (event.clientY - r.top) / r.height : 0.5;
      pz.pan(
        (v.left + v.width / 2 - b.left - x * b.width) / pz.getScale(),
        (v.top + v.height / 2 - b.top - y * b.height) / pz.getScale(),
        { relative: true, animate: false },
      );
    };
    const controller = new AbortController();
    const { signal } = controller;
    const capture = { capture: true, signal };
    host.addEventListener('wheel', wheel, { passive: false, signal });
    let gestureScale = 1;
    host.addEventListener(
      'gesturestart',
      (e) => {
        if (!active || points.size) return;
        e.preventDefault();
        gestureScale = 1;
      },
      { signal },
    );
    host.addEventListener(
      'gesturechange',
      (e) => {
        const pz = panzoom.current;
        if (
          !active ||
          points.size ||
          !pz ||
          !('scale' in e) ||
          typeof e.scale !== 'number' ||
          !('clientX' in e) ||
          typeof e.clientX !== 'number' ||
          !('clientY' in e) ||
          typeof e.clientY !== 'number'
        )
          return;
        e.preventDefault();
        zoomAt(pz, e.scale / gestureScale, e.clientX, e.clientY);
        gestureScale = e.scale;
      },
      { signal },
    );
    frame?.addEventListener('pointerdown', down, capture);
    host.addEventListener('pointermove', move, capture);
    host.ownerDocument.addEventListener('pointerup', up, capture);
    host.ownerDocument.addEventListener('pointercancel', up, capture);
    host.addEventListener(
      'lostpointercapture',
      (e) => {
        if (e.target === host) up(e);
      },
      capture,
    );
    host.addEventListener('panzoomchange', updateMap, capture);
    host.addEventListener(
      'transitionend',
      (event) => {
        if (event.propertyName === 'transform' && event.target === host.querySelector('svg'))
          updateMap();
      },
      { signal },
    );
    host.addEventListener('keydown', keys, { signal });
    controls.addEventListener('keydown', keys, { signal });
    map.addEventListener('keydown', keys, { signal });
    if (exploring) {
      document.addEventListener('pointerdown', outside, capture);
      document.addEventListener('focusin', outside, capture);
      document.addEventListener('scroll', outside, capture);
    }
    map.addEventListener('click', jump, { signal });
    const resize = new ResizeObserver(updateMap);
    resize.observe(host);
    return () => {
      host.classList.remove(...navigationClasses);
      controller.abort();
      resize.disconnect();
    };
  }, [active, canvas, panzoom, exploring, dedicated, expanded, unavailable, reduced]);

  const panLabel = t`Pan & zoom`;
  const expandLabel = t`Expand diagram`;
  const fitLabel = t`Reset view`;
  const overviewLabel = t`Diagram overview`;
  const showZoom = active || !onExpand;
  const Controls = expanded ? Toolbar.Root : 'div';
  const control = expanded ? <Toolbar.Button focusableWhenDisabled={false} /> : undefined;
  const icon = {
    render: control,
    type: 'button',
    size: 'icon',
    variant: 'ghost',
    disabled: unavailable,
    className: 'pointer-coarse:size-11',
  } as const;
  return (
    <>
      <Button
        variant="outline-mono"
        ref={overview}
        hidden
        type="button"
        aria-label={overviewLabel}
        title={overviewLabel}
        className="absolute bottom-16 left-3 z-10 min-h-11 min-w-11 cursor-crosshair overflow-hidden rounded-md border bg-background shadow-sm [&[hidden]]:hidden p-0"
      >
        <i className="pointer-events-none absolute z-10 border-2 border-ring bg-accent/30 shadow-[0_0_0_150px_#7774]" />
      </Button>
      <Controls
        ref={toolbar}
        role="toolbar"
        aria-label={t`Mermaid diagram controls`}
        data-testid="mermaid-actions"
        {...{ [OPT_OUT_ATTR]: 'true' }}
        className={cn(
          'absolute right-2 bottom-2 flex items-center gap-0.5 rounded-xl border bg-background p-1 shadow-sm',
          active && 'border-ring',
          onExpand &&
            !active &&
            'max-sm:pointer-coarse:inset-0 max-sm:pointer-coarse:border-0 max-sm:pointer-coarse:bg-transparent max-sm:pointer-coarse:shadow-none',
        )}
      >
        {onExpand && !active && (
          <Button
            {...icon}
            disabled={false}
            title={expandLabel}
            aria-label={expandLabel}
            onClick={onExpand}
            className="max-sm:pointer-coarse:size-full max-sm:pointer-coarse:touch-manipulation max-sm:pointer-coarse:items-end max-sm:pointer-coarse:justify-end max-sm:pointer-coarse:bg-transparent max-sm:pointer-coarse:p-2"
          >
            <span className="max-sm:pointer-coarse:rounded-lg max-sm:pointer-coarse:border max-sm:pointer-coarse:bg-background max-sm:pointer-coarse:p-3">
              <Maximize2 className="size-4" aria-hidden />
            </span>
          </Button>
        )}
        {!active && (
          <Button
            ref={entry}
            type="button"
            variant="ghost-mono"
            size="sm"
            className={cn(onExpand && 'max-sm:pointer-coarse:hidden')}
            disabled={unavailable}
            onClick={() => {
              setExploring(true);
              canvas.current?.focus({ preventScroll: true });
            }}
          >
            <Hand aria-hidden />
            {panLabel}
          </Button>
        )}
        {showZoom && (
          <>
            <Button
              {...icon}
              title={t`Zoom out`}
              aria-label={t`Zoom out`}
              onClick={() => panzoom.current?.zoomOut({ animate: !reduced })}
            >
              <Minus aria-hidden />
            </Button>
            <Button
              {...icon}
              title={t`Zoom in`}
              aria-label={t`Zoom in`}
              onClick={() => panzoom.current?.zoomIn({ animate: !reduced })}
            >
              <Plus aria-hidden />
            </Button>
            <Button
              {...icon}
              ref={resetButton}
              title={fitLabel}
              aria-label={fitLabel}
              onClick={() => reset(panzoom.current, reduced)}
            >
              <Scan aria-hidden />
            </Button>
          </>
        )}
        {(exploring || onDone) && (
          <Button
            render={control}
            type="button"
            size="sm"
            className="pointer-coarse:h-11"
            onClick={() => {
              if (onDone) onDone();
              else {
                restoreFocus.current = true;
                setExploring(false);
              }
            }}
          >{t`Done`}</Button>
        )}
      </Controls>
    </>
  );
}
