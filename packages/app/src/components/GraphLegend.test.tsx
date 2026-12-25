import type { ReactElement, ReactNode } from 'react';
import { describe, expect, test } from 'vitest';

const PALETTE = ['#101010', '#202020', '#303030'];

type ElementWithChildren = ReactElement<{ children?: ReactNode }>;

function childrenArray(node: ReactNode): ReactNode[] {
  return Array.isArray(node) ? node : [node];
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (!node || typeof node !== 'object') {
    return '';
  }
  const element = node as ElementWithChildren;
  return childrenArray(element.props.children).map(textContent).join('');
}

describe('GraphLegend', () => {
  test('returns null when there are no clusters', async () => {
    const { GraphLegend } = await import('./GraphLegend');
    expect(GraphLegend({ clusters: [], clusterPalette: PALETTE, variant: 'docked' })).toBeNull();
  });

  test.each([
    { variant: 'docked', listed: 6, rest: '+ 6 more' },
    { variant: 'fullscreen', listed: 10, rest: '+ 2 more' },
  ] as const)(
    'the $variant legend lists $listed clusters and counts the others',
    async ({ variant, listed, rest }) => {
      const { GraphLegend } = await import('./GraphLegend');
      const clusters = Array.from({ length: 12 }, (_, index) => `Cluster ${index + 1}`);
      const legend = GraphLegend({
        clusters,
        clusterPalette: PALETTE,
        variant,
      }) as ElementWithChildren;

      const [title, rows, overflow] = childrenArray(legend.props.children);
      expect(textContent(title)).toBe('Clusters');
      expect(childrenArray(rows).map(textContent)).toEqual(clusters.slice(0, listed));
      expect(textContent(overflow)).toBe(rest);
    },
  );

  test('colors each cluster swatch with the color the canvas gives that cluster', async () => {
    const { GraphLegend } = await import('./GraphLegend');
    const { clusterColor } = await import('./graph-colors');
    const clusters = ['Alpha', 'Beta', 'Gamma'];
    const legend = GraphLegend({
      clusters,
      clusterPalette: PALETTE,
      variant: 'fullscreen',
    }) as ElementWithChildren;

    const rows = childrenArray(childrenArray(legend.props.children)[1]) as ElementWithChildren[];
    expect(rows.map((row) => textContent(childrenArray(row.props.children)[1]))).toEqual(clusters);
    for (const row of rows) {
      const [swatch, label] = childrenArray(row.props.children) as [
        ReactElement<{ style: { backgroundColor: string } }>,
        ReactNode,
      ];
      expect(swatch.props.style.backgroundColor).toBe(clusterColor(textContent(label), PALETTE));
    }
  });
});
