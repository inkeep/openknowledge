const EDGES = {
  'to right': ['left', 'right'],
  'to left': ['right', 'left'],
  'to bottom': ['top', 'bottom'],
} as const;

type Edge = 'left' | 'right' | 'top' | 'bottom';

export function fadeLengths(mask: string): Partial<Record<Edge, number>> {
  const gradient = mask.match(/^linear-gradient\((?:(to \w+), )?(.+)\)$/);
  if (gradient === null) throw new Error(`The element has no single fade: ${mask}`);
  const [start, end] = EDGES[(gradient[1] ?? 'to bottom') as keyof typeof EDGES];
  const stops = [...gradient[2].matchAll(/rgba?\(([^)]*)\)([^,]*(?:\([^)]*\))?)/g)].map(
    ([, colour, position]) => ({
      alpha: Number(colour.split(',')[3] ?? 1),
      position: position.trim(),
    }),
  );
  const [first, afterFirst] = stops;
  const [beforeLast, last] = stops.slice(-2);
  const beforeTheEnd = beforeLast.position.match(/^calc\(100% - ([\d.]+)px\)$/);
  return {
    [start]: first.alpha < 1 ? Number.parseFloat(afterFirst.position) : 0,
    [end]: last.alpha < 1 ? Number(beforeTheEnd?.[1] ?? 0) : 0,
  };
}

export function fadedEdges(element: Element): Edge[] {
  const lengths = fadeLengths(getComputedStyle(element).maskImage);
  return (Object.keys(lengths) as Edge[]).filter((edge) => lengths[edge] !== 0);
}
