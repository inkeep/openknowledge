export function measuredRange(match: StaticRange): Range {
  const range = match.startContainer.ownerDocument?.createRange() ?? new Range();
  range.setStart(match.startContainer, match.startOffset);
  range.setEnd(match.endContainer, match.endOffset);
  return range;
}

function fallbackMarks(ranges: readonly StaticRange[], active: boolean) {
  const byFrame = new Map<HTMLElement, StaticRange[]>();
  for (const match of ranges) {
    const frame =
      match.startContainer.parentElement?.closest<HTMLElement>('.ok-mermaid-svg')?.parentElement;
    if (!frame) continue;
    const group = byFrame.get(frame) ?? [];
    group.push(match);
    byFrame.set(frame, group);
  }
  const cleanups: (() => void)[] = [];
  for (const [frame, group] of byFrame) {
    const layer = document.createElement('div');
    layer.dataset.diagramFindMarks = '';
    layer.setAttribute('aria-hidden', 'true');
    layer.className = 'pointer-events-none absolute inset-0 z-10 overflow-hidden';
    frame.append(layer);
    function paint() {
      const box = frame.getBoundingClientRect();
      const marks: HTMLElement[] = [];
      for (const match of group) {
        if (!match.startContainer.isConnected || !match.endContainer.isConnected) continue;
        for (const rect of measuredRange(match).getClientRects()) {
          const mark = document.createElement('span');
          if (active) mark.dataset.diagramFindActive = '';
          mark.className = active
            ? 'absolute bg-primary/35 outline outline-primary forced-colors:outline-[Highlight]'
            : 'absolute bg-primary/20 forced-colors:outline forced-colors:outline-[Highlight]';
          Object.assign(mark.style, {
            left: `${rect.left - box.left}px`,
            top: `${rect.top - box.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          });
          marks.push(mark);
        }
      }
      layer.replaceChildren(...marks);
    }
    let animation = 0;
    function followTransform() {
      paint();
      animation = frame
        .getAnimations({ subtree: true })
        .some(
          (motion) =>
            motion instanceof CSSTransition &&
            motion.transitionProperty === 'transform' &&
            motion.playState === 'running',
        )
        ? requestAnimationFrame(followTransform)
        : 0;
    }
    function transitionStarted(event: TransitionEvent) {
      if (!animation && event.propertyName === 'transform')
        animation = requestAnimationFrame(followTransform);
    }
    paint();
    const observer = new ResizeObserver(paint);
    observer.observe(frame);
    frame.addEventListener('panzoomchange', paint, true);
    frame.addEventListener('transitionrun', transitionStarted, true);
    frame.addEventListener('transitionend', paint, true);
    cleanups.push(() => {
      observer.disconnect();
      frame.removeEventListener('panzoomchange', paint, true);
      cancelAnimationFrame(animation);
      frame.removeEventListener('transitionrun', transitionStarted, true);
      frame.removeEventListener('transitionend', paint, true);
      layer.remove();
    });
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

export function marksChanged(change: MutationRecord): boolean {
  if (change.target instanceof Element && change.target.closest('[data-diagram-find-marks]'))
    return true;
  const children = [...change.addedNodes, ...change.removedNodes];
  return (
    children.length > 0 &&
    children.every(
      (node) => node instanceof HTMLElement && node.hasAttribute('data-diagram-find-marks'),
    )
  );
}

export function paintRanges(name: string, ranges: readonly StaticRange[], active: boolean) {
  if (!ranges.length) return () => {};
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined')
    return fallbackMarks(ranges, active);
  const registry = CSS.highlights;
  const highlight = registry.get(name) ?? new Highlight();
  if (active) highlight.priority = 1;
  for (const range of ranges) highlight.add(range);
  registry.set(name, highlight);
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (!highlight.size && registry.get(name) === highlight) registry.delete(name);
  };
}
