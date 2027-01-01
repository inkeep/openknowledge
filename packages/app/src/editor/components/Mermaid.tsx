import { Trans, useLingui } from '@lingui/react/macro';
import type { PanzoomObject } from '@panzoom/panzoom';
import type { Diagnostic, TextEdit } from '@visimer/core';
import type { CanvasEditor, MermaidCanvasView, MermaidLike } from '@visimer/dom';
import { AlertTriangle } from 'lucide-react';
import { type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { createActivityParks, useActivityPark } from '@/lib/activity-park.tsx';
import { chunkLoadCopy } from '@/lib/chunk-load-copy.ts';
import { isChunkLoadError, isChunkLoadMessage } from '@/lib/chunk-load-error.ts';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { matchesKeyboardShortcut, shortcutKey } from '@/lib/keyboard-shortcuts';
import { loadMermaid, MermaidResourceLoadError } from '@/lib/mermaid-renderer';
import { lightDrawings } from '@/lib/pdf-print-picture';
import { drawDiagram } from '@/lib/publish/diagrams';
import { createRetryingLoader } from '@/lib/retrying-loader.ts';
import { cn } from '@/lib/utils.ts';
import { useEditorTakesEdits } from '../document-access';
import { DiagramFind } from '../find-replace/DiagramFind';
import { setNodeAttrsKeepingSelection } from '../set-node-attrs.ts';
import { saveOpenLabels, showsRefusedLabel, trackDiagramCanvas } from './focused-diagram-edit';
import { ganttLayout } from './inline-gantt';
import { scheduleInlineMermaid } from './inline-mermaid-admission';
import { registerFirstLayout } from './inline-mermaid-layout';
import { useJsxComponentHost } from './jsx-host-context.tsx';
import { DEFAULT_PANZOOM_VIEWPORT, MermaidNavigation } from './MermaidNavigation';
import {
  configForChart,
  type MermaidSurfaces,
  mermaidConfigFor,
  sameSurfaces,
  useMermaidSurfaces,
} from './mermaid-theme';

export interface MermaidSourceBinding {
  canEdit: boolean;
  commitChart: (next: string, edits: readonly TextEdit[]) => string;
  currentChart?: () => string | undefined;
  onHistoryShortcut?: (direction: 'undo' | 'redo') => void;
}

export interface MermaidViewHandle {
  followSource: (chart: string) => void;
  whenWritesSettle: () => Promise<boolean>;
  hasOpenLabel: () => boolean;
  showsRefusedLabel: () => boolean;
  commitEdit: () => Promise<boolean>;
}

interface MermaidProps {
  ref?: Ref<MermaidViewHandle>;
  documentPath?: string;
  chart?: string;
  className?: string;
  editBinding?: MermaidSourceBinding;
  onExpand?: () => void;
  fullScreen?: boolean;
  onDone?: () => void;
}

type RenderState =
  | { status: 'rendering' | 'ready' }
  | { status: 'error'; error: string }
  | { status: 'stale-chunk' };

const MERMAID_ZOOM_MIN = 0.5;
const MERMAID_ZOOM_MAX = 4;
const MERMAID_ZOOM_STEP = 0.25;

export function compensatedMaxScale(paintedWidth: number, viewBoxWidth: number): number {
  if (viewBoxWidth <= 0 || paintedWidth <= 0) return MERMAID_ZOOM_MAX;
  const displayScale = paintedWidth / viewBoxWidth;
  return Math.max(MERMAID_ZOOM_MAX, MERMAID_ZOOM_MAX / displayScale);
}

const loadWysiwyg = createRetryingLoader(() => import('@visimer/dom'));

export const loadPanzoom = createRetryingLoader(() =>
  import('@panzoom/panzoom').then((mod) => mod.default),
);

const CANVAS_CONTAINED_EVENTS = [
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'pointerdown',
  'pointerup',
  'keydown',
  'keyup',
  'keypress',
] as const;

interface MermaidRenderInputs {
  id: string;
  chart: string;
  theme: unknown;
}

async function drawInLight(
  container: HTMLElement,
  { editor, resolveInstalledRender }: MermaidCanvas,
): Promise<Element | null> {
  const shown = container.querySelector<SVGSVGElement>('.mw-svg-host > svg');
  if (!shown) return null;
  const theme = resolveInstalledRender(shown.id)?.theme ?? 'dark';
  if (theme !== 'dark') return null;
  const chart = editor.code;
  const { columnWidth } = shown.dataset;
  const mermaid = await loadMermaid(document);
  const gantt = columnWidth ? { gantt: { useWidth: Number(columnWidth) } } : undefined;
  const drawn = document.createElement('template');
  drawn.innerHTML = (await drawDiagram(mermaid, 'light', chart, shown.id, gantt)) ?? '';
  const svg = drawn.content.querySelector('svg');
  if (!svg) return null;
  svg.style.maxWidth = `${svg.viewBox.baseVal.width}px`;
  if (columnWidth) svg.dataset.columnWidth = columnWidth;
  return svg;
}

function trackMermaidRenderInputs(
  mermaid: MermaidLike,
  container: HTMLElement,
  onInstalled: () => void,
) {
  let config: Record<string, unknown> = {};
  let candidate: MermaidRenderInputs | undefined;
  let installed: MermaidRenderInputs | undefined;

  function resolveInstalledRender(id: string): MermaidRenderInputs | undefined {
    if (candidate?.id === id) {
      installed = candidate;
      candidate = undefined;
    }
    return installed?.id === id ? installed : undefined;
  }

  const renderer: MermaidLike = {
    initialize(next) {
      config = next;
      mermaid.initialize(next);
    },
    parse: (code, options) => mermaid.parse(code, options),
    async render(id, chart) {
      const inputs = { id, chart, theme: config.theme };
      if (id.startsWith('mw-render-')) {
        const svg = container.querySelector('svg');
        if (svg) resolveInstalledRender(svg.id);
        candidate = inputs;
      }
      mermaid.initialize(configForChart(config, chart));
      const diagram = await mermaid.render(id, chart);
      return {
        ...diagram,
        bindFunctions(host) {
          diagram.bindFunctions?.(host);
          if (container.contains(host)) {
            installed = inputs;
            onInstalled();
          }
        },
      };
    },
  };
  return { renderer, resolveInstalledRender };
}

interface MermaidPanzoom {
  instance: PanzoomObject;
  controls: PanzoomObject;
  target: SVGElement;
  rendered: MermaidRenderInputs | undefined;
  maxScaleObserver: ResizeObserver | null;
}

interface MermaidCanvas {
  editor: CanvasEditor;
  view: MermaidCanvasView;
  gantt: ReturnType<typeof ganttLayout> | undefined;
  surfaces: MermaidSurfaces;
  resolveInstalledRender: (id: string) => MermaidRenderInputs | undefined;
  panzoom: MermaidPanzoom | null;
  stopSaving?: () => void;
  droppedWhenHidden?: boolean;
}

function diagramInPage(host: ReturnType<typeof useJsxComponentHost>) {
  const pos = host?.getPos();
  if (!host || typeof pos !== 'number') return undefined;
  const node = host.editor.state.doc.nodeAt(pos);
  if (node?.type.name !== 'jsxComponent') return undefined;
  return { pos, node, props: (node.attrs.props as Record<string, unknown>) ?? {} };
}

function saveLabelInPage(
  canvas: HTMLElement | null,
  isBound: boolean,
  host: ReturnType<typeof useJsxComponentHost>,
  shown: MermaidCanvas | null,
): void {
  if (!canvas?.querySelector('[contenteditable="true"]')) return;
  if (isBound || diagramInPage(host)?.props.chart === shown?.editor.code) saveOpenLabels(canvas);
}

function destroyPanzoom(panzoom: MermaidPanzoom | null): void {
  panzoom?.instance.destroy();
  panzoom?.maxScaleObserver?.disconnect();
}

function destroyMermaidCanvas(canvas: MermaidCanvas): void {
  destroyPanzoom(canvas.panzoom);
  canvas.view.destroy();
}

const PARKED_CANVAS_LIMIT = 32;

const canvasParks = createActivityParks<HTMLElement, MermaidCanvas>({
  capacity: PARKED_CANVAS_LIMIT,
  dispose: destroyMermaidCanvas,
});

const READY_STATE: RenderState = { status: 'ready' };

export function MermaidView({
  ref,
  documentPath,
  chart = '',
  className,
  editBinding,
  onExpand,
  fullScreen = false,
  onDone,
}: MermaidProps) {
  const [state, setState] = useState<RenderState>({ status: 'rendering' });
  const [diagnostics, setDiagnostics] = useState<Diagnostic[] | null>(null);
  const [staleDrawing, setStaleDrawing] = useState(false);
  const noticesRef = useRef<HTMLDivElement>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const surfaces = useMermaidSurfaces();
  const host = useJsxComponentHost();
  const canvasPark = useActivityPark(canvasParks);
  const hostTakesEdits = useEditorTakesEdits(host?.editor);
  const canEdit = editBinding ? editBinding.canEdit : hostTakesEdits;
  const canvasRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef(host);
  useLayoutEffect(() => {
    hostRef.current = host;
  }, [host]);
  const editBindingRef = useRef(editBinding);
  useLayoutEffect(() => {
    editBindingRef.current = editBinding;
  }, [editBinding]);
  const chartRef = useRef(chart);
  useLayoutEffect(() => {
    chartRef.current = chart;
  }, [chart]);
  const canEditRef = useRef(canEdit);
  useLayoutEffect(() => {
    canEditRef.current = canEdit;
  }, [canEdit]);
  const surfacesRef = useRef(surfaces);
  useLayoutEffect(() => {
    surfacesRef.current = surfaces;
  }, [surfaces]);
  const activeCanvasRef = useRef<MermaidCanvas | null>(null);
  const coldLayout = useRef<ReturnType<typeof registerFirstLayout> | null>(null);
  useImperativeHandle(
    ref,
    () => ({
      followSource: (next) => {
        const editor = activeCanvasRef.current?.editor;
        if (!editor || coldLayout.current?.cold || !next.trim() || next === editor.code) return;
        editor.setCode(next, 'external');
      },
      whenWritesSettle: async () => {
        const canvas = activeCanvasRef.current;
        const settled = (await canvas?.view.whenWritesSettle()) ?? true;
        return settled && !canvas?.droppedWhenHidden;
      },
      hasOpenLabel: () => Boolean(canvasRef.current?.querySelector('[contenteditable="true"]')),
      showsRefusedLabel: () => Boolean(canvasRef.current && showsRefusedLabel(canvasRef.current)),
      commitEdit: async () => activeCanvasRef.current?.view.commitEdit() ?? true,
    }),
    [],
  );
  useLayoutEffect(
    () => () =>
      saveLabelInPage(
        canvasRef.current,
        Boolean(editBindingRef.current),
        hostRef.current,
        activeCanvasRef.current,
      ),
    [],
  );
  const panzoomRef = useRef<PanzoomObject | null>(null);
  const [panzoomFailed, setPanzoomFailed] = useState(false);
  const loadFailedRef = useRef(false);

  const hasChart = Boolean(chart.trim());
  const inline = host !== null && !fullScreen && !editBinding;
  const standalone = !fullScreen && editBinding !== undefined;
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadAttempt;
    const container = canvasRef.current;
    if (!hasChart || !container) return;
    let disposed = false;
    let finishAdmission: (() => void) | undefined;
    let canvas: MermaidCanvas | null = null;
    let hasRendered = false;
    let lastCanvasEdit: string | undefined;
    let chartWhenHidden: string | undefined;
    const keepWhenHidden = !fullScreen;
    const offs: Array<() => void> = [];

    function commitChartSource(newChart: string, edits: readonly TextEdit[]): string | undefined {
      const binding = editBindingRef.current;
      if (binding) {
        return binding.commitChart(newChart, edits);
      }
      const h = hostRef.current;
      const diagram = diagramInPage(h);
      if (!h || !diagram) return undefined;
      const { pos, node, props } = diagram;
      try {
        h.editor.view.dispatch(
          setNodeAttrsKeepingSelection(h.editor.state.tr, pos, {
            ...node.attrs,
            props: { ...props, chart: newChart },
            sourceDirty: true,
          }),
        );
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
      }
    }

    function currentChart(): unknown {
      const binding = editBindingRef.current;
      return binding ? binding.currentChart?.() : diagramInPage(hostRef.current)?.props.chart;
    }

    const attachPanzoom = (target: MermaidCanvas): void => {
      const svgElement = container.querySelector<SVGElement>('svg');
      const previous = target.panzoom;
      if (previous?.target === svgElement) return;
      const rendered = svgElement ? target.resolveInstalledRender(svgElement.id) : undefined;
      let startViewport = DEFAULT_PANZOOM_VIEWPORT;
      if (
        previous?.rendered &&
        rendered &&
        (previous.rendered.chart === rendered.chart || rendered.chart === lastCanvasEdit) &&
        previous.rendered.theme === rendered.theme
      ) {
        const { x, y } = previous.instance.getPan();
        startViewport = { startX: x, startY: y, startScale: previous.instance.getScale() };
      }
      target.panzoom = null;
      panzoomRef.current = null;
      destroyPanzoom(previous);
      if (svgElement?.namespaceURI !== 'http://www.w3.org/2000/svg') return;
      const viewBox = (svgElement as Partial<SVGSVGElement>).viewBox?.baseVal;
      if (viewBox && viewBox.width > 0) svgElement.style.maxWidth = `${viewBox.width}px`;
      loadPanzoom()
        .then((Panzoom) => {
          if (disposed || canvas !== target) return;
          if (container.querySelector('svg') !== svgElement) return;
          if (target.panzoom?.target === svgElement) return;
          destroyPanzoom(target.panzoom);
          const instance = Panzoom(svgElement, {
            ...DEFAULT_PANZOOM_VIEWPORT,
            startScale: startViewport.startScale,
            canvas: true,
            cursor: 'inherit',
            maxScale: Math.max(MERMAID_ZOOM_MAX, startViewport.startScale),
            minScale: MERMAID_ZOOM_MIN,
            noBind: true,
            origin: '50% 50%',
            relative: true,
            step: MERMAID_ZOOM_STEP,
            touchAction: 'auto',
          });
          if (startViewport.startX !== 0 || startViewport.startY !== 0) {
            instance.pan(startViewport.startX, startViewport.startY, {
              animate: false,
              force: true,
              relative: false,
            });
          }
          let nominalMaxScale = MERMAID_ZOOM_MAX;
          const refreshMaxScale = () => {
            instance.setOptions({ maxScale: Math.max(nominalMaxScale, instance.getScale()) });
          };
          function withCurrentMaxScale<Args extends unknown[], Result>(
            zoom: (...args: Args) => Result,
          ) {
            return (...args: Args): Result => {
              refreshMaxScale();
              return zoom.apply(instance, args);
            };
          }
          const controls: PanzoomObject = {
            ...instance,
            zoom: withCurrentMaxScale(instance.zoom),
            zoomIn: withCurrentMaxScale(instance.zoomIn),
            zoomOut: withCurrentMaxScale(instance.zoomOut),
            reset: withCurrentMaxScale(instance.reset),
          };
          const panzoom: MermaidPanzoom = {
            instance,
            controls,
            target: svgElement,
            rendered,
            maxScaleObserver: null,
          };
          target.panzoom = panzoom;
          panzoomRef.current = controls;
          setPanzoomFailed(false);
          try {
            if (viewBox && viewBox.width > 0) {
              const vbW = viewBox.width;
              let openAtReadingSize =
                fullScreen &&
                !previous &&
                matchMedia('(pointer: coarse) and (width < 40rem)').matches;
              const applyMaxScale = (width: number, height: number) => {
                if (target.panzoom !== panzoom) return;
                if (width <= 0) return;
                try {
                  nominalMaxScale = compensatedMaxScale(width, vbW);
                  refreshMaxScale();
                  if (openAtReadingSize && height > 0) {
                    openAtReadingSize = false;
                    const readingScale = Math.max(vbW / width, viewBox.height / height);
                    if (readingScale > 1)
                      instance.zoom(Math.min(3, readingScale), { animate: false });
                  }
                } catch (err) {
                  console.warn('[Mermaid] maxScale compensation failed:', err);
                }
              };
              const bounds = svgElement.getBoundingClientRect();
              applyMaxScale(bounds.width, bounds.height);
              if (typeof ResizeObserver !== 'undefined') {
                const ro = new ResizeObserver((entries) => {
                  const rect = entries[0]?.contentRect;
                  if (rect) applyMaxScale(rect.width, rect.height);
                });
                ro.observe(svgElement);
                panzoom.maxScaleObserver = ro;
              }
            }
          } catch (err) {
            console.warn('[Mermaid] maxScale observer setup failed:', err);
          }
        })
        .catch((err) => {
          console.warn('[Mermaid] panzoom setup failed:', err);
          if (!disposed) setPanzoomFailed(true);
        });
    };

    function bind(target: MermaidCanvas): void {
      canvas = target;
      activeCanvasRef.current = target;
      const showDiagnostics = () => {
        const details = target.editor.diagnostics.filter(
          (entry) => entry.severity === 'warning' || entry.code || entry.errorCode || entry.span,
        );
        if (!details.length && noticesRef.current?.contains(document.activeElement)) {
          container?.focus({ preventScroll: true });
        }
        setDiagnostics(details.length ? details : null);
        setStaleDrawing(target.view.renderError !== null);
      };
      showDiagnostics();
      offs.push(
        target.editor.on('diagnostics', (entries) => {
          if (entries.some((entry) => entry.source === 'core')) showDiagnostics();
        }),
      );
      if (target.gantt) offs.push(target.gantt.watch(target.view));
      if (container) {
        lightDrawings.set(container, () => drawInLight(container, target));
        trackDiagramCanvas(container, {
          commitEdit: () => target.view.commitEdit(),
          saveOpenLabel: () =>
            saveLabelInPage(container, Boolean(editBindingRef.current), hostRef.current, target),
        });
      }
      panzoomRef.current = target.panzoom?.controls ?? null;
      target.droppedWhenHidden = false;
      target.stopSaving?.();
      target.stopSaving = target.editor.on('change', ({ code, edits, origin }) => {
        lastCanvasEdit = origin === 'canvas' ? code : undefined;
        if (origin === 'external') return;
        if (chartWhenHidden !== undefined) {
          if (currentChart() !== chartWhenHidden) {
            target.droppedWhenHidden = true;
            return;
          }
          chartWhenHidden = code;
        }
        const committedChart = commitChartSource(code, edits);
        if (committedChart !== undefined && committedChart !== target.editor.code) {
          target.editor.setCode(committedChart, 'external');
        }
      });
      offs.push(
        target.view.on('render', ({ ok, error }) => {
          if (disposed) return;
          showDiagnostics();
          coldLayout.current?.finish(container ?? undefined);
          finishAdmission?.();
          if (ok) {
            hasRendered = true;
            setState(READY_STATE);
            attachPanzoom(target);
          } else if (hasRendered) {
            return;
          } else if (error && isChunkLoadMessage(error)) {
            console.warn('[Mermaid] diagram type failed to load:', error);
            setState({ status: 'stale-chunk' });
          } else {
            setState({ status: 'error', error: error ?? '' });
          }
        }),
      );
    }

    const parked = canvasPark?.reclaim(container);
    if (parked) {
      hasRendered = true;
      bind(parked);
      container
        .querySelector<HTMLElement>('[contenteditable="true"][data-mw-focused]')
        ?.focus({ preventScroll: true });
      setState(READY_STATE);
      if ((parked.panzoom?.target ?? null) !== container.querySelector('svg'))
        attachPanzoom(parked);
    } else {
      setState({ status: 'rendering' });
      const layout =
        inline || standalone
          ? registerFirstLayout(inline ? container.ownerDocument : container)
          : null;
      coldLayout.current = layout;
      const start = () => {
        void loadPanzoom().catch(() => undefined);
        Promise.all([loadMermaid(container.ownerDocument), loadWysiwyg(), layout?.prepare()])
          .then(([mermaid, dom]) => {
            if (disposed) return;
            const editor = dom.createEditor({ code: chartRef.current });
            const canvasSurfaces = surfacesRef.current;
            const gantt = shell ? ganttLayout(shell, editor) : undefined;
            const { renderer, resolveInstalledRender } = trackMermaidRenderInputs(
              layout ? layout.renderer(mermaid, inline ? gantt?.measure : undefined) : mermaid,
              container,
              () => {
                if (activeCanvasRef.current?.editor !== editor) return;
                layout?.finish(container);
                finishAdmission?.();
                setStaleDrawing(false);
              },
            );
            const view = new dom.MermaidCanvasView({
              editor,
              container,
              mermaid: renderer,
              mermaidConfig: mermaidConfigFor(canvasSurfaces),
              readOnly: !canEditRef.current,
              accentColor: 'var(--ring)',
            });
            bind({
              editor,
              view,
              gantt,
              surfaces: canvasSurfaces,
              resolveInstalledRender,
              panzoom: null,
            });
          })
          .catch((err) => {
            if (disposed) return;
            layout?.finish();
            finishAdmission?.();
            loadFailedRef.current = true;
            if (err instanceof MermaidResourceLoadError || isChunkLoadError(err)) {
              console.warn('[Mermaid] diagram renderer failed to load:', err);
              setState({ status: 'stale-chunk' });
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            setState({ status: 'error', error: msg });
          });
      };
      const shell = shellRef.current;
      if (inline && shell) finishAdmission = scheduleInlineMermaid(shell, start);
      else start();
    }

    return () => {
      disposed = true;
      coldLayout.current?.finish();
      coldLayout.current = null;
      finishAdmission?.();
      for (const off of offs) off();
      activeCanvasRef.current = null;
      panzoomRef.current = null;
      if (!canvas) return;
      if (!canvasPark || !hasRendered || !keepWhenHidden) {
        canvas.stopSaving?.();
        destroyMermaidCanvas(canvas);
        return;
      }
      chartWhenHidden = canvas.editor.code;
      void canvas.view.whenWritesSettle().finally(canvas.stopSaving);
      canvasPark.park(container, canvas);
    };
  }, [hasChart, loadAttempt, canvasPark, fullScreen, inline, standalone]);

  useLayoutEffect(() => {
    if (state.status === 'ready') activeCanvasRef.current?.gantt?.fitLabels();
  }, [state.status]);

  useLayoutEffect(() => {
    const canvas = activeCanvasRef.current;
    if (!canvas || !coldLayout.current?.cold) return;
    const changed = chart !== canvas.editor.code;
    if (changed) canvas.editor.setCode(chart, 'external');
    if (!sameSurfaces(canvas.surfaces, surfaces)) {
      canvas.surfaces = surfaces;
      canvas.view.setMermaidConfig(mermaidConfigFor(surfaces));
    } else if (changed) void canvas.view.render();
  }, [chart, surfaces]);

  useEffect(() => {
    const canvas = activeCanvasRef.current;
    if (canvas && chart !== canvas.editor.code) {
      canvas.editor.setCode(chart, 'external');
    } else if (!canvas && loadFailedRef.current && chart.trim()) {
      loadFailedRef.current = false;
      setLoadAttempt((n) => n + 1);
    }
  }, [chart]);

  useEffect(() => {
    activeCanvasRef.current?.view.setReadOnly(!canEdit);
  }, [canEdit]);

  useEffect(() => {
    const canvas = activeCanvasRef.current;
    if (!canvas || sameSurfaces(canvas.surfaces, surfaces)) return;
    canvas.surfaces = surfaces;
    canvas.view.setMermaidConfig(mermaidConfigFor(surfaces));
  }, [surfaces]);

  useEffect(() => {
    const container = canvasRef.current;
    if (!container || !canEdit || !hasChart) return;
    const stop = (e: Event) => {
      if (
        e instanceof KeyboardEvent &&
        e.type === 'keydown' &&
        ((fullScreen && e.key === 'Escape') ||
          matchesKeyboardShortcut(e, 'find') ||
          matchesKeyboardShortcut(e, 'find-next') ||
          matchesKeyboardShortcut(e, 'find-previous'))
      )
        return;
      e.stopPropagation();
    };
    const handleLabelKey = (e: KeyboardEvent) => {
      const label = e.target;
      if (!(label instanceof HTMLElement) || !label.isContentEditable) return;
      if (e.key === 'Escape') e.preventDefault();
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        shortcutKey(e) === 'a' &&
        !isNativeImeCompositionKey(e)
      ) {
        e.preventDefault();
        label.ownerDocument.getSelection()?.selectAllChildren(label);
      }
    };
    let heldPointer: number | undefined;
    const holdBlock = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') heldPointer = e.pointerId;
    };
    const releaseBlock = (e: PointerEvent) => {
      if (e.pointerId === heldPointer) heldPointer = undefined;
    };
    const keepBlockStill = (e: DragEvent) => {
      if (heldPointer === undefined) return;
      if (!(e.target instanceof Node) || !e.target.contains(container)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const page = container.ownerDocument;
    page.addEventListener('dragstart', keepBlockStill, true);
    page.addEventListener('pointerup', releaseBlock, true);
    page.addEventListener('pointercancel', releaseBlock, true);
    container.addEventListener('keydown', handleLabelKey, true);
    container.addEventListener('pointerdown', holdBlock, true);
    for (const type of CANVAS_CONTAINED_EVENTS) container.addEventListener(type, stop);
    return () => {
      container.removeEventListener('keydown', handleLabelKey, true);
      container.removeEventListener('pointerdown', holdBlock, true);
      page.removeEventListener('dragstart', keepBlockStill, true);
      page.removeEventListener('pointerup', releaseBlock, true);
      page.removeEventListener('pointercancel', releaseBlock, true);
      for (const type of CANVAS_CONTAINED_EVENTS) container.removeEventListener(type, stop);
    };
  }, [canEdit, hasChart, fullScreen]);

  const claimsHistoryShortcuts = editBinding?.onHistoryShortcut !== undefined;
  useEffect(() => {
    const canvasHost = canvasRef.current?.parentElement;
    if (!canvasHost || !claimsHistoryShortcuts || !hasChart) return;
    const claim = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || shortcutKey(e) !== 'z') return;
      const target = e.target;
      if (!(target instanceof HTMLElement) || !canvasRef.current?.contains(target)) return;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        return;
      e.preventDefault();
      e.stopPropagation();
      editBindingRef.current?.onHistoryShortcut?.(e.shiftKey ? 'redo' : 'undo');
    };
    canvasHost.addEventListener('keydown', claim, true);
    return () => canvasHost.removeEventListener('keydown', claim, true);
  }, [claimsHistoryShortcuts, hasChart]);

  if (!hasChart) {
    return (
      <div
        className={cn(
          'mermaid mermaid-placeholder flex min-h-16 w-full items-center justify-center rounded-md border border-dashed border-border/60 bg-muted/10 px-3 py-6 text-sm text-muted-foreground',
          className,
        )}
        data-component-type="mermaid"
      >
        <span className="mermaid-empty">
          <Trans>Empty diagram</Trans>
        </span>
      </div>
    );
  }

  const showCanvas = state.status === 'ready';
  const failed = state.status === 'error' || state.status === 'stale-chunk';

  return (
    <div
      ref={shellRef}
      className={cn(
        'mermaid',
        inline && state.status === 'rendering' && 'grid min-h-64 place-items-center',
        showCanvas &&
          'mermaid-ready flex h-full min-h-64 w-full flex-col overflow-hidden rounded-md border border-border/60 bg-background',
        failed && 'mermaid-error',
        state.status === 'rendering' && 'mermaid-rendering',
        className,
      )}
      data-component-type="mermaid"
      title={state.status === 'error' ? state.error : undefined}
    >
      {inline && state.status === 'rendering' && (
        <span className="text-sm text-muted-foreground" contentEditable={false}>
          <Trans>Loading preview</Trans>
        </span>
      )}
      {failed && (
        <>
          <div
            role="alert"
            className="mermaid-error-message mb-2 flex items-start gap-2 rounded border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12px] text-destructive"
          >
            <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden />
            <div className="min-w-0">
              {state.status === 'error' ? (
                <>
                  <div className="font-medium">
                    <Trans>Mermaid diagram failed to render.</Trans>
                  </div>
                  {diagnostics ? (
                    <DiagramDiagnostics entries={diagnostics} />
                  ) : (
                    <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] opacity-90">
                      {state.error}
                    </pre>
                  )}
                </>
              ) : (
                <StaleChunkNotice />
              )}
            </div>
          </div>
          <pre className="mermaid-error-source">{chart}</pre>
        </>
      )}
      <div
        contentEditable={false}
        className={cn(
          'relative min-h-0 flex-1 overflow-hidden bg-muted/20',
          showCanvas ? 'flex' : 'hidden',
          diagnostics?.some((entry) => entry.severity === 'error') && '[&_.mw-error-badge]:hidden!',
          staleDrawing && 'print:[&_.mw-svg-host]:hidden!',
        )}
      >
        <div ref={canvasRef} className="ok-mermaid-svg flex min-h-0 flex-1" />
        {showCanvas && (
          <DiagramFind
            expanded={fullScreen}
            documentPath={documentPath}
            canvas={canvasRef}
            inline={inline}
            panzoom={panzoomRef}
          />
        )}
        {showCanvas && (
          <MermaidNavigation
            canvas={canvasRef}
            panzoom={panzoomRef}
            dedicated={standalone || fullScreen}
            onExpand={onExpand}
            onDone={onDone}
            unavailable={panzoomFailed}
          />
        )}
      </div>
      <div
        ref={noticesRef}
        aria-live="polite"
        aria-atomic="true"
        contentEditable={false}
        className={cn('shrink-0', !staleDrawing && 'print:hidden')}
      >
        {showCanvas && diagnostics && <DiagramDiagnostics entries={diagnostics} underDrawing />}
      </div>
    </div>
  );
}

function DiagramDiagnostics({
  entries,
  underDrawing = false,
}: {
  entries: Diagnostic[];
  underDrawing?: boolean;
}) {
  const { t } = useLingui();
  return (
    <ul
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to scroll long lists of diagram diagnostics.
      tabIndex={underDrawing ? 0 : undefined}
      aria-label={t`Mermaid diagram`}
      className={cn(
        'space-y-1 text-xs text-foreground',
        underDrawing &&
          'subtle-scrollbar max-h-24 overflow-auto border-t border-border/60 px-3 py-2 print:max-h-none print:overflow-visible',
      )}
    >
      {entries.map((entry) => (
        <li
          key={`${entry.line}:${entry.column}:${entry.code}:${entry.message}`}
          className="flex items-start gap-2"
        >
          <AlertTriangle
            aria-hidden
            className={cn(
              'mt-0.5 size-3.5 shrink-0',
              entry.severity === 'error' ? 'text-destructive' : 'text-warning',
            )}
          />
          <div className="min-w-0 break-words">
            <span className="me-2 font-medium">
              {entry.severity === 'warning'
                ? t`Warning`
                : underDrawing
                  ? t`Mermaid diagram failed to render.`
                  : t`Error`}
            </span>
            {entry.line && entry.column && (
              <span className="me-2 font-medium">{t`Line ${entry.line}, column ${entry.column}`}</span>
            )}
            {entry.source === 'core' && isChunkLoadMessage(entry.message) ? (
              <StaleChunkNotice />
            ) : (
              entry.message
            )}
            {(entry.code || entry.errorCode) && (
              <code className="ms-2 text-muted-foreground">{entry.code ?? entry.errorCode}</code>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function StaleChunkNotice() {
  const copy = chunkLoadCopy();
  return (
    <>
      <div className="font-medium">{copy.title}</div>
      <p className="mt-1 text-muted-foreground">{copy.summary}</p>
      <Button size="sm" variant="outline" className="mt-2" onClick={() => window.location.reload()}>
        <Trans>Reload</Trans>
      </Button>
    </>
  );
}

export function MermaidLightbox({
  chart,
  open,
  onOpenChange,
}: {
  chart: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const host = useJsxComponentHost();
  const canEdit = useEditorTakesEdits(host?.editor);
  const viewRef = useRef<MermaidViewHandle>(null);
  const refusedAtPress = useRef<boolean>(undefined);
  const closing = useRef(false);
  useEffect(() => {
    if (!open) return;
    const notePress = () => {
      refusedAtPress.current = viewRef.current?.showsRefusedLabel();
    };
    window.addEventListener('pointerdown', notePress, true);
    window.addEventListener('keydown', notePress, true);
    return () => {
      window.removeEventListener('pointerdown', notePress, true);
      window.removeEventListener('keydown', notePress, true);
    };
  }, [open]);
  async function close() {
    if (closing.current) return;
    closing.current = true;
    const view = viewRef.current;
    const alreadyRefused = refusedAtPress.current ?? view?.showsRefusedLabel();
    refusedAtPress.current = undefined;
    const written = (await view?.commitEdit()) ?? true;
    closing.current = false;
    if ((written && !view?.showsRefusedLabel()) || alreadyRefused) onOpenChange(false);
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else void close();
      }}
    >
      <DialogContent
        className="h-[calc(100dvh-5rem)] w-[calc(100dvw-5rem)] max-sm:h-[calc(100dvh-2rem)] max-sm:w-[calc(100dvw-1rem)] max-w-none gap-0 p-2 pt-10 duration-200 sm:max-w-none"
        style={{ '--tw-enter-scale': '0.92', '--tw-exit-scale': '0.92' } as React.CSSProperties}
      >
        <DialogTitle className="sr-only">{t`Mermaid diagram`}</DialogTitle>
        {canEdit ? null : (
          <span className="absolute top-2 left-3 flex h-7 items-center text-xs text-muted-foreground">
            {t`View only`}
          </span>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <MermaidView
            ref={viewRef}
            chart={chart}
            fullScreen
            className="min-h-0"
            onDone={() => void close()}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
