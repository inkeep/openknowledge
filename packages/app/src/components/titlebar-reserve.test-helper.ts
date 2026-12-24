export function titlebarReservePx(element: Element, side: 'left' | 'right'): number {
  const probe = document.createElement('div');
  probe.style.position = 'absolute';
  probe.style.width = `var(--ok-titlebar-reserve-${side})`;
  element.append(probe);
  const width = Number.parseFloat(getComputedStyle(probe).width);
  probe.remove();
  return width;
}
