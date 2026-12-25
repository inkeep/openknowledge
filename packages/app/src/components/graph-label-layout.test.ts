import { describe, expect, test } from 'vitest';
import {
  type GraphLabelLayoutLink,
  type GraphLabelLayoutNode,
  planGraphLabels,
} from './graph-label-layout';
import { buildGraphLabelDescriptors } from './graph-label-utils';

function placed(id: string, label: string, x: number, y: number): GraphLabelLayoutNode {
  return { kind: 'doc', linkKind: 'document', id, label, documentPath: id, anchor: null, x, y };
}

function plan({
  nodes,
  links = [],
  activePath = '',
  viewport = { width: 200, height: 120 },
  maxLabels = 8,
  maxLabelWidthPx = 120,
}: {
  nodes: GraphLabelLayoutNode[];
  links?: GraphLabelLayoutLink[];
  activePath?: string;
  viewport?: { width: number; height: number };
  maxLabels?: number;
  maxLabelWidthPx?: number;
}) {
  return planGraphLabels({
    nodes,
    links,
    activePath,
    viewport,
    maxLabels,
    maxLabelWidthPx,
    labelDescriptors: buildGraphLabelDescriptors(nodes),
    measureTextWidthPx: (text) => text.length * 6,
    projectToScreen: (x, y) => ({ x, y }),
    getNodeRadiusPx: () => 6,
  });
}

describe('planGraphLabels', () => {
  test('returns empty array for degenerate inputs', () => {
    expect(plan({ nodes: [] })).toEqual([]);
    expect(
      plan({
        nodes: [placed('alpha', 'Alpha', 50, 50)],
        maxLabels: 0,
      }),
    ).toEqual([]);
    expect(
      plan({
        nodes: [placed('alpha', 'Alpha', 50, 50)],
        viewport: { width: 0, height: 120 },
      }),
    ).toEqual([]);
  });

  test('active node wins when two labels would collide', () => {
    const nodes: GraphLabelLayoutNode[] = [
      placed('active', 'Alpha', 92, 40),
      placed('other', 'Bravo', 108, 40),
    ];

    const placements = plan({ nodes, activePath: 'active', maxLabels: 1 });

    expect(placements).toHaveLength(1);
    expect(placements[0]?.nodeId).toBe('active');
  });

  test('higher-degree node wins a non-active collision', () => {
    const nodes: GraphLabelLayoutNode[] = [
      placed('hub', 'Hub Node', 92, 40),
      placed('leaf', 'Leaf Node', 108, 40),
    ];

    const placements = plan({
      nodes,
      links: [
        { source: 'hub', target: 'doc-a' },
        { source: 'hub', target: 'doc-b' },
      ],
      maxLabels: 1,
    });

    expect(placements).toHaveLength(1);
    expect(placements[0]?.nodeId).toBe('hub');
  });

  test('degree ranking still works when links contain force-graph object refs', () => {
    const nodes: GraphLabelLayoutNode[] = [
      placed('hub', 'Hub Node', 92, 40),
      placed('leaf', 'Leaf Node', 108, 40),
    ];

    const placements = plan({
      nodes,
      links: [
        { source: { id: 'hub' }, target: { id: 'doc-a' } },
        { source: { id: 'hub' }, target: { id: 'doc-b' } },
      ],
      maxLabels: 1,
    });

    expect(placements).toHaveLength(1);
    expect(placements[0]?.nodeId).toBe('hub');
  });

  test('planner chooses a fallback anchor when the preferred anchor would leave the viewport', () => {
    const nodes: GraphLabelLayoutNode[] = [placed('bottom-edge', 'Near Bottom', 60, 92)];

    const placements = plan({
      nodes,
      activePath: 'bottom-edge',
      viewport: { width: 120, height: 120 },
      maxLabels: 1,
    });

    expect(placements).toHaveLength(1);
    expect(placements[0]?.anchor).toBe('top');
  });

  test('planner rejects a label that would cover another node circle', () => {
    const nodes: GraphLabelLayoutNode[] = [
      placed('active', 'Center', 100, 100),
      placed('above', 'Above', 100, 81),
      placed('below', 'Below', 100, 119),
      placed('left', 'Lefty', 79, 100),
      placed('right', 'Right', 121, 100),
    ];

    const placements = plan({
      nodes,
      activePath: 'active',
      viewport: { width: 200, height: 200 },
      maxLabels: 1,
    });

    expect(placements.map((placement) => placement.nodeId)).not.toContain('active');
  });

  test('closer-to-center node wins when active state and degree are equal', () => {
    const nodes: GraphLabelLayoutNode[] = [
      placed('far', 'Near', 20, 20),
      placed('near', 'Near', 100, 60),
    ];

    const placements = plan({
      nodes,
      viewport: { width: 200, height: 120 },
      maxLabels: 1,
    });

    expect(placements).toHaveLength(1);
    expect(placements[0]?.nodeId).toBe('near');
  });

  test('planner honors maxLabels deterministically', () => {
    const nodes: GraphLabelLayoutNode[] = [
      placed('a', 'Node', 60, 120),
      placed('b', 'Node', 120, 60),
      placed('c', 'Node', 180, 120),
    ];

    const placements = plan({
      nodes,
      viewport: { width: 240, height: 240 },
      maxLabels: 2,
    });

    expect(placements.map((placement) => placement.nodeId)).toEqual(['a', 'b']);
  });
});
