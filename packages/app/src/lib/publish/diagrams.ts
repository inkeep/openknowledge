import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import type { Editor } from '@tiptap/core';
import {
  configForChart,
  DEFAULT_SURFACES,
  mermaidConfigFor,
} from '@/editor/components/mermaid-theme';
import { loadMermaid } from '@/lib/mermaid-renderer';
import type { PublishDiagram } from './site-api';

type MermaidModule = Awaited<ReturnType<typeof loadMermaid>>;

function mermaidChartsOf(editor: Editor): string[] {
  const charts: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'jsxComponent' || node.attrs.componentName !== 'MermaidFence')
      return true;
    const props = node.attrs.props as Record<string, unknown> | undefined;
    const chart = props?.chart;
    if (typeof chart === 'string' && chart.trim() !== '') charts.push(chart);
    return false;
  });
  return charts;
}

function mermaidSourceHash(chart: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(chart.replace(/\r\n?/g, '\n').trim()));
}

// precedent #project-scope-as-one-unit app-wide: only the order of drawing with the page's one renderer, no brain's data.
let lastTurn: Promise<unknown> = Promise.resolve();

function inTurn<T>(draw: () => Promise<T>): Promise<T> {
  const turn = lastTurn.then(draw);
  lastTurn = turn.catch(() => undefined);
  return turn;
}

export async function drawDiagram(
  mermaid: MermaidModule,
  mode: 'light' | 'dark',
  chart: string,
  name: string | number,
  settings?: { gantt: { useWidth: number } },
): Promise<string | undefined> {
  try {
    const { svg } = await inTurn(() => {
      const config = configForChart(mermaidConfigFor(DEFAULT_SURFACES[mode]), chart);
      mermaid.initialize({ ...config, ...settings } as Parameters<MermaidModule['initialize']>[0]);
      return mermaid.render(`ok-publish-${mode}-${name}-${Date.now()}`, chart);
    });
    return svg;
  } catch (error) {
    console.warn(
      '[diagram] a diagram did not draw',
      error instanceof Error ? error.name : typeof error,
    );
    return undefined;
  }
}

export async function drawDiagrams(editor: Editor): Promise<PublishDiagram[]> {
  const charts = mermaidChartsOf(editor);
  if (charts.length === 0) return [];
  const mermaid = await loadMermaid(document);
  const drawn = new Map<string, PublishDiagram>();
  let index = 0;
  for (const chart of charts) {
    const sourceHash = await mermaidSourceHash(chart);
    if (drawn.has(sourceHash)) continue;
    const light = await drawDiagram(mermaid, 'light', chart, index);
    const dark = await drawDiagram(mermaid, 'dark', chart, index);
    index += 1;
    if (light !== undefined && dark !== undefined)
      drawn.set(sourceHash, { sourceHash, light, dark });
  }
  return [...drawn.values()];
}
