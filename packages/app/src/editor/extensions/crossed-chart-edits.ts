import { mergeTextLines } from '@inkeep/openknowledge-core/utils/text-line-merge';
import { type Editor, Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { getItem, type ID, Item, type Transaction, XmlElement, type YEvent } from 'yjs';
import { ySyncPositions } from '../ysync-positions';
import { autonomousFragmentEditAllowed } from './autonomous-fragment-edit';

const MAX_KEPT_CHARS = 500_000;
const MERGE_BUDGET = 1_000_000;
const CROSSED_CHART_EDITS_ORIGIN = Object.freeze({ kind: 'crossed-chart-edits' } as const);

type DiagramAttributes = { props: Record<string, unknown>; sourceDirty: boolean };

function chartOf(props: unknown): string | undefined {
  if (typeof props !== 'object' || props === null || !('chart' in props)) return undefined;
  return typeof props.chart === 'string' ? props.chart : undefined;
}

function diagramKind(chart: string): string | undefined {
  const lines = chart
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('%%'));
  const header = lines[0] === '---' ? lines.indexOf('---', 1) + 1 : 0;
  const kind = lines[header]?.split(/\s/, 1)[0];
  return kind === 'graph' ? 'flowchart' : kind;
}

function lineCounts(chart: string): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const text of chart.split('\n')) {
    const line = text.trim();
    if (line !== '') counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function keepsLinesBothKept(base: string, arrived: string, mine: string, both: string): boolean {
  const counts = [arrived, mine, both].map(lineCounts);
  return [...lineCounts(base)].every(([line, before]) => {
    const [here, there, now] = counts.map((count) => count.get(line));
    return here !== before || there !== before || now === before;
  });
}

function joinCharts(base: string, arrived: string, mine: string): string {
  const kinds = new Set([base, arrived, mine].map(diagramKind));
  if (kinds.size > 1) return arrived;
  const merge = mergeTextLines(base, arrived, mine, MERGE_BUDGET);
  if (merge.kind === 'over-budget') return arrived;
  return keepsLinesBothKept(base, arrived, mine, merge.text) ? merge.text : arrived;
}

class UnseenChartWrites {
  #base = '';
  #writes: { readonly id: ID; readonly chart: string }[] = [];

  add(id: ID, before: string, chart: string): void {
    if (this.#writes.at(-1)?.chart !== before) {
      this.#base = before;
      this.#writes = [];
    }
    this.#writes.push({ id, chart });
    let kept = this.#writes.reduce((sum, write) => sum + write.chart.length, 0);
    while (kept > MAX_KEPT_CHARS && this.#writes.length > 1) {
      kept -= this.#writes[0].chart.length;
      this.#seen(0);
    }
  }

  joinedWith(arrived: Item, chart: string, store: Parameters<typeof getItem>[0]): string {
    if (this.#writes.length === 0) return chart;
    this.#forgetWhatWasSeen(arrived, store);
    const last = this.#writes.at(-1);
    if (last === undefined) return chart;
    this.#writes = [];
    return joinCharts(this.#base, chart, last.chart);
  }

  #forgetWhatWasSeen(arrived: Item, store: Parameters<typeof getItem>[0]): void {
    let at = arrived.origin;
    while (at !== null) {
      const { client, clock } = at;
      const item = getItem(store, at);
      const seen = this.#writes.findLastIndex(
        ({ id }) => id.client === client && id.clock <= clock && id.clock >= item.id.clock,
      );
      if (seen >= 0) {
        this.#seen(seen);
        return;
      }
      at = item instanceof Item ? item.origin : null;
    }
  }

  #seen(index: number): void {
    this.#base = this.#writes[index].chart;
    this.#writes = this.#writes.slice(index + 1);
  }
}

function joinCrossedCharts(
  editor: Editor,
  view: EditorView,
  unseen: WeakMap<XmlElement, UnseenChartWrites>,
): (() => void) | undefined {
  const sync = ySyncPositions(view.state);
  if (sync === null) return undefined;
  const { doc, type } = sync;
  const joined = new Map<XmlElement<DiagramAttributes>, string>();
  const canWrite = () => view.editable && autonomousFragmentEditAllowed(editor);

  const read = (events: YEvent<typeof type>[], { local }: Transaction): void => {
    for (const event of events) {
      const block: unknown = event.target;
      const change = event.keys.get('props');
      if (change === undefined || !(block instanceof XmlElement)) continue;
      if (block.getAttribute('componentName') !== 'MermaidFence') continue;
      const item = block._map.get('props');
      const chart = chartOf(block.getAttribute('props'));
      if (item === undefined || chart === undefined) continue;
      const writes = unseen.get(block);
      if (local) {
        const before = chartOf(change.oldValue);
        if (before === undefined || before === chart) continue;
        const kept = writes ?? new UnseenChartWrites();
        kept.add(item.lastId, before, chart);
        unseen.set(block, kept);
      } else if (writes !== undefined && canWrite()) {
        const both = writes.joinedWith(item, chart, doc.store);
        if (both !== chart) joined.set(block, both);
      }
    }
  };

  const write = (): void => {
    if (joined.size === 0) return;
    const charts = [...joined];
    joined.clear();
    doc.transact(() => {
      for (const [block, chart] of charts) {
        block.setAttribute('props', { ...block.getAttribute('props'), chart });
        block.setAttribute('sourceDirty', true);
      }
    }, CROSSED_CHART_EDITS_ORIGIN);
  };

  type.observeDeep(read);
  doc.on('afterAllTransactions', write);
  return () => {
    type.unobserveDeep(read);
    doc.off('afterAllTransactions', write);
  };
}

export const CrossedChartEdits = Extension.create({
  name: 'crossedChartEdits',
  addProseMirrorPlugins() {
    const { editor } = this;
    const unseen = new WeakMap<XmlElement, UnseenChartWrites>();
    return [new Plugin({ view: (view) => ({ destroy: joinCrossedCharts(editor, view, unseen) }) })];
  },
});
