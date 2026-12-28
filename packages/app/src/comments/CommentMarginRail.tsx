// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { commentThreadStatusOf, isCommentAuthor } from '@inkeep/openknowledge-core/comments-api';
import type { CommentThreadRange } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { EditorView } from '@tiptap/pm/view';
import type { Editor } from '@tiptap/react';
import { ChevronDown, ChevronUp, MessageSquare } from 'lucide-react';
import { type CSSProperties, type PointerEvent, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/base-button';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { freezableHeaderCellAt } from '@/editor/frozen-header-geometry';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { useTimelineDiffView } from '@/lib/timeline-diff-store';
import { useEditorPaneOnScreen } from '@/lib/use-editor-pane-on-screen';
import { cn } from '@/lib/utils';
import { commentAuthorLabel, writtenByViewer } from './comment-author-label';
import { draftFromCommentMessage } from './comment-mention-draft';
import { findPropertyPanel, propertyRowRect, scrollPropertyRowIntoView } from './property-row-rect';
import { useCommentsAvailable } from './provider';
import {
  clipBox,
  clippingAncestors,
  findScrollContainer,
  scrollAnchorIntoView,
  scrollportInsetTop,
} from './scroll-to-anchor';
import {
  emitOpenThread,
  pointAtThread,
  releaseThread,
  toggleThread,
  useOpenThread,
} from './thread-bus';
import { useMentionableAgents } from './use-mentionable-agents';
import { commentThreadLocator, locateCommentThreadRanges } from './v1-lifecycle';
import { useCommentThreads as useV1CommentThreads } from './v1-store';

const RAIL_WIDTH = 34;
const MARKER_COLUMN_WIDTH = 28;
const MIN_SCRUB_ZONE_WIDTH = RAIL_WIDTH - MARKER_COLUMN_WIDTH;
const MAX_SCRUB_ZONE_WIDTH = 16;
const TICK_WIDTH = 6;
const POINTED_TICK_WIDTH = 10;
const PREVIEW_GAP = 8;
const ICON_H = 30;
const MARKER_SIZE = 24;
const OPEN_MARKER_CLASSES =
  'bg-primary/10 text-foreground hover:bg-primary/15 dark:hover:bg-primary/15 hover:text-foreground not-forced-colors:[&_svg]:text-primary outline-current -outline-offset-2 forced-colors:outline-solid forced-colors:outline-2 contrast-more:outline-solid contrast-more:outline-2';
const JUMP_H = 32;
const GAP = 4;
const OVERLAY_SCROLLBAR_ROOM = 16;
const MIN_BAND_HEIGHT = (JUMP_H + GAP) * 2 + ICON_H;
const MARKER_REACH = JUMP_H + GAP + ICON_H;

interface RailBox {
  top: number;
  height: number;
  left: number;
  width: number;
}

export interface RailCluster {
  id: string;
  threadIds: readonly string[];
  top: number;
}

export interface RailLayout {
  clusters: readonly RailCluster[];
  above: readonly string[];
  below: readonly string[];
  ordered: readonly { id: string; y: number }[];
}

interface PinnedHeader {
  tableTop: number;
  travel: number;
}

interface RailLine {
  id: string;
  y: number;
  pinned: PinnedHeader | null;
}

interface RailGeometry {
  rail: RailBox;
  paneTop: number;
  paneLeft: number;
  track: boolean;
  lines: ReadonlyMap<string, RailLine>;
  bandTop: number;
  scrollHeight: number;
  textTop: number;
  textBottom: number;
  insetTop: number;
  insetBottom: number;
  markerLeft: number;
  layerTop: number;
}

interface RailView {
  geometry: RailGeometry;
  layout: RailLayout;
}

interface RailTick {
  id: string;
  top: number;
  inView: boolean;
}

export function railBand(
  rect: { top: number; height: number },
  insetTop: number,
): { top: number; height: number } {
  return { top: rect.top + insetTop, height: Math.max(0, rect.height - insetTop) };
}

export function clipBand(
  band: { top: number; height: number },
  clip: { top: number; bottom: number },
): { top: number; height: number } {
  const top = Math.max(band.top, clip.top);
  const bottom = Math.min(band.top + band.height, clip.bottom);
  return { top, height: Math.max(0, bottom - top) };
}

const MIN_PANE_WIDTH = 260;

export function railLeft(
  rect: { left: number; right: number },
  clipRight: number,
  width: number,
): number | null {
  const right = Math.min(rect.right, clipRight);
  if (right - rect.left < MIN_PANE_WIDTH) return null;
  return right - width;
}

export function railPlacement(
  pane: { left: number; right: number },
  scrollbarRoom: number,
  textRight: number,
  clipRight: number,
): { left: number; width: number; track: boolean } | null {
  const trackRight = Math.min(pane.right - scrollbarRoom, clipRight);
  const zone = Math.min(MAX_SCRUB_ZONE_WIDTH, trackRight - textRight - MARKER_COLUMN_WIDTH);
  if (zone >= MIN_SCRUB_ZONE_WIDTH) {
    const width = MARKER_COLUMN_WIDTH + zone;
    const left = railLeft({ left: pane.left, right: pane.right - scrollbarRoom }, clipRight, width);
    return left === null ? null : { left, width, track: true };
  }
  const left = railLeft({ left: pane.left, right: textRight + RAIL_WIDTH }, clipRight, RAIL_WIDTH);
  return left === null ? null : { left, width: RAIL_WIDTH, track: false };
}

function textColumnRight(dom: HTMLElement): number {
  return dom.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(dom).paddingRight);
}

function horizontalClipRight(el: HTMLElement): number {
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    if (getComputedStyle(node).overflowX !== 'visible') {
      return node.getBoundingClientRect().right;
    }
    node = node.parentElement;
  }
  return window.innerWidth;
}

export function layoutRail(
  targets: readonly { id: string; y: number }[],
  railTop: number,
  railHeight: number,
): RailLayout {
  const placed = new Set<string>();
  const ordered = [...targets]
    .sort((a, b) => a.y - b.y)
    .filter(({ id }) => {
      if (placed.has(id)) return false;
      placed.add(id);
      return true;
    });
  const railBottom = railTop + railHeight;
  const above = ordered
    .filter(({ y }) => y < railTop)
    .map(({ id }) => id)
    .reverse();
  const below = ordered.filter(({ y }) => y > railBottom).map(({ id }) => id);
  const minTop = railTop + (above.length > 0 ? JUMP_H + GAP : 0);
  const maxTop = railBottom - ICON_H - (below.length > 0 ? JUMP_H + GAP : 0);
  const clusters: { id: string; threadIds: string[]; top: number }[] = [];
  for (const { id, y } of ordered) {
    if (y < railTop || y > railBottom) continue;
    const top = Math.min(maxTop, Math.max(y - ICON_H / 2, minTop));
    const previous = clusters.at(-1);
    if (previous !== undefined && top < previous.top + ICON_H + GAP) {
      previous.threadIds.push(id);
    } else {
      clusters.push({ id, threadIds: [id], top });
    }
  }
  return { clusters, above, below, ordered };
}

export function railTrackOffset(
  documentY: number,
  scrollHeight: number,
  trackHeight: number,
): number {
  if (scrollHeight <= 0) return 0;
  return Math.min(1, Math.max(0, documentY / scrollHeight)) * trackHeight;
}

function railLineOf(view: EditorView, range: CommentThreadRange, toContent: number): RailLine {
  const y = view.coordsAtPos(range.from).top + toContent;
  const header = freezableHeaderCellAt(view.domAtPos(range.from).node);
  if (header === null) return { id: range.threadId, y, pinned: null };
  const table = header.table.getBoundingClientRect();
  const shift = new DOMMatrixReadOnly(getComputedStyle(header.cell).transform).m42;
  return {
    id: range.threadId,
    y: y - shift,
    pinned: {
      tableTop: table.top + toContent,
      travel: Math.max(0, table.height - header.headerRow.getBoundingClientRect().height),
    },
  };
}

function lineAtScroll({ y, pinned }: RailLine, scrollTop: number): number {
  if (pinned === null) return y;
  return y + Math.min(pinned.travel, Math.max(0, scrollTop - pinned.tableTop));
}

function sameNodes(a: readonly HTMLElement[], b: readonly HTMLElement[]): boolean {
  return a.length === b.length && a.every((node, index) => node === b[index]);
}

function ancestorsInPage(element: HTMLElement | null): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (
    let node = element?.parentElement ?? null;
    node !== null && node !== document.body;
    node = node.parentElement
  ) {
    found.push(node);
  }
  return found;
}

function railMembership({ clusters, above, below }: RailLayout): string {
  return JSON.stringify([clusters.map(({ threadIds }) => threadIds), above, below]);
}

function V1CommentMarginRail({
  editor,
  documentPath,
  docId,
}: {
  editor: Editor;
  documentPath: string;
  docId: string;
}) {
  const { t } = useLingui();
  const snapshot = useV1CommentThreads(docId);
  const principalId = useOptionalDocumentContext()?.principal?.id ?? null;
  const agents = useMentionableAgents();
  const activeId = useOpenThread();
  const [railView, setRailView] = useState<RailView | null>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const editorPaneOnScreen = useEditorPaneOnScreen();
  const timelineDiff = useTimelineDiffView();

  useEffect(() => {
    const view = getEditorView(editor);
    if (!view) return;
    const container = findScrollContainer(view.dom);
    const layer = layerRef.current;
    if (!container || !layer) return;
    const open = new Map(
      snapshot.threads
        .filter((thread) => commentThreadStatusOf(thread) === 'open')
        .map((thread) => [thread.id, thread]),
    );
    const editorRoot = view.dom.closest('.tiptap-editor');
    editorRoot?.toggleAttribute('data-comment-markers', open.size > 0);

    let geometry: RailGeometry | null = null;
    let membership = '';
    let frame = 0;
    let stale = false;
    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (stale) measure();
        else followScroll();
      });
    };
    const onChange = () => {
      stale = true;
      schedule();
    };
    const observer = new ResizeObserver(onChange);
    let clippers: HTMLElement[] = [];
    const watchClippers = (next: HTMLElement[]) => {
      if (sameNodes(next, clippers)) return;
      for (const node of clippers) {
        node.removeEventListener('scroll', onChange);
        observer.unobserve(node);
      }
      for (const node of next) {
        node.addEventListener('scroll', onChange, { passive: true });
        observer.observe(node);
      }
      clippers = next;
    };

    const nodesMoved = new MutationObserver(onChange);
    let propertyPanel: HTMLElement | null = null;
    let surroundings: HTMLElement[] = [];
    const watchSurroundings = () => {
      const nextPanel = findPropertyPanel(container);
      const next = ancestorsInPage(layer.parentElement);
      if (nextPanel === propertyPanel && sameNodes(next, surroundings)) return;
      nodesMoved.disconnect();
      for (const node of next) nodesMoved.observe(node, { childList: true });
      if (nextPanel !== null) nodesMoved.observe(nextPanel, { childList: true, subtree: true });
      if (nextPanel !== propertyPanel) {
        if (propertyPanel !== null) observer.unobserve(propertyPanel);
        if (nextPanel !== null) observer.observe(nextPanel);
      }
      propertyPanel = nextPanel;
      surroundings = next;
    };

    let resolved: { doc: typeof editor.state.doc; ranges: CommentThreadRange[] } | null = null;
    const measure = () => {
      stale = false;
      watchClippers(clippingAncestors(container));
      watchSurroundings();
      const { doc } = editor.state;
      if (resolved?.doc !== doc)
        resolved = { doc, ranges: locateCommentThreadRanges(doc, [...open.values()]) };
      const rect = container.getBoundingClientRect();
      const toContent = container.scrollTop - rect.top;
      const lines = new Map<string, RailLine>();
      const addLine = (line: RailLine) => {
        const known = lines.get(line.id);
        if (known === undefined || line.y < known.y) lines.set(line.id, line);
      };
      for (const thread of open.values()) {
        if (thread.target.kind !== 'property') continue;
        const propertyRect = propertyRowRect(thread.target, container);
        if (propertyRect === null) continue;
        addLine({
          id: thread.id,
          y: propertyRect.top + propertyRect.height / 2 + toContent,
          pinned: null,
        });
      }
      for (const range of resolved.ranges) {
        try {
          addLine(railLineOf(view, range, toContent));
        } catch {}
      }
      const placement = railPlacement(
        rect,
        Math.max(container.offsetWidth - container.clientWidth, OVERLAY_SCROLLBAR_ROOM),
        textColumnRight(view.dom),
        horizontalClipRight(container),
      );
      const band = clipBand(railBand(rect, scrollportInsetTop(container)), clipBox(clippers));
      if (placement === null || band.height < MIN_BAND_HEIGHT) {
        geometry = null;
        setRailView(null);
        return;
      }
      const text = view.dom.getBoundingClientRect();
      const layerBox = layer.getBoundingClientRect();
      const viewportTop = rect.top + container.clientTop;
      geometry = {
        rail: { top: band.top, height: band.height, left: placement.left, width: placement.width },
        paneTop: rect.top,
        paneLeft: rect.left,
        track: placement.track,
        lines,
        bandTop: band.top - rect.top,
        scrollHeight: container.scrollHeight,
        textTop: text.top + toContent,
        textBottom: text.bottom + toContent,
        insetTop: band.top - viewportTop,
        insetBottom: viewportTop + container.clientHeight - (band.top + band.height),
        markerLeft: placement.left - layerBox.left,
        layerTop: layerBox.top + toContent,
      };
      show(geometry, layoutAtScroll(geometry));
    };
    const layoutAtScroll = ({ lines, bandTop, rail }: RailGeometry) =>
      layoutRail(
        [...lines.values()].map((line) => ({
          id: line.id,
          y: lineAtScroll(line, container.scrollTop),
        })),
        container.scrollTop + bandTop,
        rail.height,
      );
    const show = (measured: RailGeometry, layout: RailLayout) => {
      membership = railMembership(layout);
      setRailView({ geometry: measured, layout });
    };
    const followScroll = () => {
      if (geometry === null) return;
      const pane = container.getBoundingClientRect();
      const textTop = view.dom.getBoundingClientRect().top - pane.top + container.scrollTop;
      if (
        Math.abs(textTop - geometry.textTop) > 1 ||
        Math.abs(pane.top - geometry.paneTop) > 1 ||
        Math.abs(pane.left - geometry.paneLeft) > 1
      ) {
        measure();
        return;
      }
      const layout = layoutAtScroll(geometry);
      if (railMembership(layout) !== membership) show(geometry, layout);
    };

    measure();
    window.addEventListener('resize', onChange);
    container.addEventListener('scroll', schedule, { passive: true });
    observer.observe(container);
    observer.observe(view.dom);
    editor.on('update', onChange);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      editorRoot?.removeAttribute('data-comment-markers');
      window.removeEventListener('resize', onChange);
      container.removeEventListener('scroll', schedule);
      for (const node of clippers) node.removeEventListener('scroll', onChange);
      nodesMoved.disconnect();
      observer.disconnect();
      editor.off('update', onChange);
    };
  }, [editor, snapshot.threads]);

  function scrollToThread(threadId: string) {
    const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
    if (thread === undefined) return;
    if (thread.target.kind === 'property')
      scrollPropertyRowIntoView(thread.target, { root: findScrollContainer(layerRef.current) });
    else scrollAnchorIntoView(editor, commentThreadLocator(thread), documentPath);
  }

  function jumpTo(threadId: string) {
    toggleThread(threadId, () => {
      scrollToThread(threadId);
      emitOpenThread(threadId);
    });
  }

  function openThread(threadId: string) {
    if (threadId === activeId) scrollToThread(threadId);
    else jumpTo(threadId);
  }

  function selectCluster(threadIds: readonly string[]) {
    if (threadIds.length === 1) {
      jumpTo(threadIds[0]);
      return;
    }
    const current = activeId === null ? -1 : threadIds.indexOf(activeId);
    openThread(threadIds[(current + 1) % threadIds.length]);
  }

  function previewOf(threadId: string) {
    const first = snapshot.threads.find((thread) => thread.id === threadId)?.messages[0];
    if (first === undefined) return { author: t`Unknown`, text: '' };
    const own = principalId !== null && isCommentAuthor(first, principalId);
    return {
      author: writtenByViewer(first, principalId)
        ? t`You`
        : commentAuthorLabel(first) || t`Unknown`,
      text: draftFromCommentMessage(first, own ? agents : []).body,
    };
  }

  const shown =
    editorPaneOnScreen &&
    timelineDiff?.documentPath !== documentPath &&
    railView !== null &&
    railView.geometry.lines.size > 0;

  return (
    <div
      ref={layerRef}
      className="pointer-events-none relative z-30 row-start-1 h-0 self-start print:hidden"
    >
      {shown && (
        <>
          <RailMarkers view={railView} activeId={activeId} onSelect={selectCluster} />
          {createPortal(
            <RailEnds view={railView} previewOf={previewOf} onOpen={openThread} />,
            document.body,
          )}
        </>
      )}
    </div>
  );
}

function RailMarkers({
  view: { geometry, layout },
  activeId,
  onSelect,
}: {
  view: RailView;
  activeId: string | null;
  onSelect: (threadIds: readonly string[]) => void;
}) {
  const { t } = useLingui();
  const markers = layout.clusters.flatMap((cluster) => {
    const line = geometry.lines.get(cluster.id);
    return line === undefined ? [] : [{ cluster, line }];
  });
  return markers.map(({ cluster, line }) => (
    <RailMarker
      key={cluster.id}
      threadIds={cluster.threadIds}
      left={geometry.markerLeft}
      line={line.y - geometry.layerTop}
      header={
        line.pinned === null
          ? null
          : {
              travel: line.pinned.travel,
              stopTop: line.y - MARKER_REACH - line.pinned.tableTop,
            }
      }
      textBottom={geometry.textBottom - geometry.layerTop}
      stopTop={geometry.insetTop + (layout.above.length > 0 ? JUMP_H + GAP : 0)}
      stopBottom={geometry.insetBottom + (layout.below.length > 0 ? JUMP_H + GAP : 0)}
      open={activeId !== null && cluster.threadIds.includes(activeId)}
      label={
        cluster.threadIds.length > 1
          ? clusterLabel(cluster.threadIds.length)
          : cluster.id === activeId
            ? t`Close comment`
            : t`Open comment`
      }
      onSelect={() => onSelect(cluster.threadIds)}
    />
  ));
}

function railTicks({ geometry, layout }: RailView): readonly RailTick[] | null {
  const offScreen = new Set([...layout.above, ...layout.below]);
  if (!geometry.track || offScreen.size === 0) return null;
  return [...geometry.lines.values()].map(({ id, y }) => ({
    id,
    top: railTrackOffset(y, geometry.scrollHeight, geometry.rail.height),
    inView: !offScreen.has(id),
  }));
}

function RailEnds({
  view,
  previewOf,
  onOpen,
}: {
  view: RailView;
  previewOf: (threadId: string) => { author: string; text: string };
  onOpen: (threadId: string) => void;
}) {
  const { rail } = view.geometry;
  const { above, below } = view.layout;
  const ticks = railTicks(view);
  return (
    <div
      className="pointer-events-none fixed z-30"
      style={{ top: rail.top, height: rail.height, left: rail.left, width: rail.width }}
    >
      {above.length > 0 && (
        <RailJump direction="up" count={above.length} top={0} onSelect={() => onOpen(above[0])} />
      )}
      {below.length > 0 && (
        <RailJump
          direction="down"
          count={below.length}
          top={rail.height - JUMP_H}
          onSelect={() => onOpen(below[0])}
        />
      )}
      {ticks !== null && (
        <RailScrubTrack
          width={rail.width - MARKER_COLUMN_WIDTH}
          ticks={ticks}
          previewOf={previewOf}
          onPick={onOpen}
        />
      )}
    </div>
  );
}

function clusterLabel(count: number): string {
  return plural(count, { one: '# comment here', other: '# comments here' });
}

function RailJump({
  direction,
  count,
  top,
  onSelect,
}: {
  direction: 'up' | 'down';
  count: number;
  top: number;
  onSelect: () => void;
}) {
  const Icon = direction === 'up' ? ChevronUp : ChevronDown;
  return (
    <Button
      type="button"
      variant="ghost"
      aria-label={
        direction === 'up'
          ? plural(count, { one: '# comment above', other: '# comments above' })
          : plural(count, { one: '# comment below', other: '# comments below' })
      }
      className={cn(
        'pointer-events-auto absolute left-0 flex h-8 w-7 flex-col items-center justify-center gap-0 rounded-full bg-muted p-0 text-2xs text-muted-foreground tabular-nums leading-none hover:bg-accent',
        direction === 'down' && 'flex-col-reverse',
      )}
      style={{ top }}
      onClick={onSelect}
    >
      <Icon className="size-3" aria-hidden="true" />
      {count}
    </Button>
  );
}

function RailMarker({
  threadIds,
  left,
  line,
  header,
  textBottom,
  stopTop,
  stopBottom,
  open,
  label,
  onSelect,
}: {
  threadIds: readonly string[];
  left: number;
  line: number;
  header: { travel: number; stopTop: number } | null;
  textBottom: number;
  stopTop: number;
  stopBottom: number;
  open: boolean;
  label: string;
  onSelect: () => void;
}) {
  const threadId = threadIds[0];
  const travel = header?.travel ?? 0;
  const slotTop = line - MARKER_REACH;
  const lastLine = line + travel;
  const slotBottom = Math.max(lastLine + ICON_H / 2, Math.min(lastLine + MARKER_REACH, textBottom));
  useEffect(() => () => releaseThread('hover', threadId), [threadId]);
  return (
    <div
      className="absolute"
      style={{
        top: slotTop,
        left,
        width: MARKER_COLUMN_WIDTH,
        height: slotBottom - slotTop,
      }}
    >
      <div
        className={cn(header !== null && 'sticky')}
        style={{ height: slotBottom - slotTop - travel, top: header?.stopTop }}
      >
        <div style={{ height: MARKER_REACH - ICON_H / 2 }} />
        <div className="sticky" style={{ height: ICON_H, top: stopTop, bottom: stopBottom }}>
          <Button
            type="button"
            variant="ghost"
            aria-label={label}
            className={cn(
              'pointer-events-auto absolute size-6 rounded-md p-0 font-medium text-xs tabular-nums transition-colors',
              open && OPEN_MARKER_CLASSES,
            )}
            style={{
              top: (ICON_H - MARKER_SIZE) / 2,
              left: (MARKER_COLUMN_WIDTH - MARKER_SIZE) / 2,
            }}
            data-comment-thread={threadIds.join(' ')}
            onClick={onSelect}
            onPointerEnter={() => pointAtThread('hover', threadId)}
            onPointerLeave={() => releaseThread('hover', threadId)}
          >
            {threadIds.length > 1 ? threadIds.length : <MessageSquare className="size-3.5" />}
          </Button>
        </div>
      </div>
    </div>
  );
}

function RailScrubTrack({
  width,
  ticks,
  previewOf,
  onPick,
}: {
  width: number;
  ticks: readonly RailTick[];
  previewOf: (threadId: string) => { author: string; text: string };
  onPick: (threadId: string) => void;
}) {
  const [pointed, setPointed] = useState<{ id: string; top: number } | null>(null);
  const scrubbing = useRef(false);
  const pointedId = pointed?.id ?? null;
  const pointedTickWidth = Math.min(POINTED_TICK_WIDTH, width);

  useEffect(() => {
    if (pointedId === null) return;
    pointAtThread('hover', pointedId);
    return () => releaseThread('hover', pointedId);
  }, [pointedId]);

  function nearestTick(event: PointerEvent<HTMLDivElement>) {
    const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
    let nearest = ticks[0];
    for (const tick of ticks) {
      if (Math.abs(tick.top - y) < Math.abs(nearest.top - y)) nearest = tick;
    }
    return nearest;
  }

  const preview = pointed === null ? null : previewOf(pointed.id);

  return (
    <div
      aria-hidden="true"
      data-testid="comment-scrub-track"
      className="pointer-events-auto absolute inset-y-0 right-0 cursor-pointer touch-none pointer-coarse:hidden"
      style={{ width, '--scrub-tick-grow': pointedTickWidth / TICK_WIDTH } as CSSProperties}
      onPointerMove={(event) => {
        const { id, top } = nearestTick(event);
        setPointed({ id, top });
      }}
      onPointerLeave={() => {
        if (!scrubbing.current) setPointed(null);
      }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        scrubbing.current = true;
      }}
      onPointerUp={(event) => {
        if (!scrubbing.current) return;
        scrubbing.current = false;
        onPick(nearestTick(event).id);
      }}
      onPointerCancel={() => {
        scrubbing.current = false;
        setPointed(null);
      }}
    >
      {ticks.map((tick) => (
        <div
          key={tick.id}
          className={cn(
            'absolute right-0 h-0.5 origin-right rounded-full transition-[scale,background-color] duration-150 ease-out-strong motion-reduce:transition-[background-color]',
            pointedId !== null && 'scale-x-(--scrub-tick-grow)',
            tick.id === pointedId
              ? 'scale-y-200 bg-foreground'
              : tick.inView
                ? 'bg-info'
                : 'bg-muted-foreground/60',
          )}
          style={{ top: tick.top, width: TICK_WIDTH }}
        />
      ))}
      {pointed !== null && preview !== null && (
        <div
          className="pointer-events-none absolute w-56 -translate-y-1/2 rounded-md border bg-popover px-2.5 py-1.5 text-popover-foreground shadow-md"
          style={{ top: pointed.top, right: pointedTickWidth + PREVIEW_GAP }}
        >
          <p className="truncate font-medium text-xs">{preview.author}</p>
          <p className="line-clamp-2 text-muted-foreground text-xs">{preview.text}</p>
        </div>
      )}
    </div>
  );
}

export function CommentMarginRail(props: {
  editor: Editor;
  documentPath: string;
  docId: string | null;
}) {
  const available = useCommentsAvailable();
  if (!available || props.docId === null) return null;
  return <V1CommentMarginRail {...props} docId={props.docId} />;
}
