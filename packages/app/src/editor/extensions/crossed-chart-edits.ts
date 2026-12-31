import { mergeTextLines } from '@inkeep/openknowledge-core/utils/text-line-merge';
import { parseYamlDiagram } from '@mermaid-js/diagram-json/language';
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
  const kind = lines[header]?.split(/\s|%%/, 1)[0];
  return kind === 'graph' ? 'flowchart' : kind;
}

function repeatedYamlKeys(chart: string): Set<string> {
  const { root } = parseYamlDiagram(chart).model;
  const pending = root ? [root] : [];
  const repeated = new Set<string>();
  for (const node of pending) {
    if (node.type === 'array') {
      for (const item of node.items) pending.push(item);
    } else if (node.type === 'object') {
      const seen = new Set<string>();
      for (const { key, value } of node.members) {
        if (seen.has(key)) repeated.add(value.ast);
        seen.add(key);
        pending.push(value);
      }
    }
  }
  return repeated;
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

const CLOSES: Record<string, string> = { '"': '"', '|': '|', '[': ']', '(': ')', '{': '}' };
const MARKS = /["|[\](){}]|--+[->ox]|==+[=>ox]|-\.+->?|~~~+|&/g;

function linksOf(chart: string): string[] {
  return chart.split('\n').flatMap((line) => {
    if (line.trimStart().startsWith('%%')) return [];
    let links = 0;
    let shared = 0;
    let code = '';
    let from = 0;
    let closer: string | undefined;
    for (const { 0: mark, index } of line.matchAll(MARKS)) {
      if (closer === undefined) code += line.slice(from, index);
      from = index + mark.length;
      if (closer !== undefined) {
        if (mark === closer) closer = undefined;
      } else if (mark in CLOSES) closer = CLOSES[mark];
      else {
        code += mark;
        if (mark === '&') shared++;
        else links++;
      }
    }
    if (closer === undefined) code += line.slice(from);
    return links === 0 ? [] : new Array<string>(links + shared).fill(code.replace(/\s+/g, ''));
  });
}

function styledLinks(chart: string): Set<number> {
  const styles = [...chart.matchAll(/^[ \t]*linkStyle[ \t]+(\d[\d, \t]*)/gm)];
  return new Set(styles.flatMap(([, links]) => links.split(',').map(Number)));
}

function stylesALostLink(both: string, arrived: string, mine: string): boolean {
  const links = linksOf(both);
  const sides = [arrived, mine].map((side) => ({
    links: linksOf(side),
    styled: styledLinks(side),
  }));
  return [...styledLinks(both)].some((at) => {
    const styling = sides.filter(({ styled }) => styled.has(at));
    return (
      styling.length > 0 &&
      styling.every(
        (side) =>
          links.length < side.links.length &&
          side.links.slice(0, at + 1).some((link, i) => link !== links[i]),
      )
    );
  });
}

function joinCharts(base: string, arrived: string, mine: string): JoinedCharts {
  const refused = { chart: arrived, keepsMine: false };
  const kind = diagramKind(base);
  if (diagramKind(arrived) !== kind || diagramKind(mine) !== kind) return refused;
  const merge = mergeTextLines(base, arrived, mine, MERGE_BUDGET, { joinsWords: true });
  if (merge.kind === 'over-budget') return refused;
  const { text } = merge;
  if ((kind === 'yaml' || kind === 'yaml-beta') && text !== arrived && text !== mine) {
    const repeated = repeatedYamlKeys(text);
    if (repeated.size) {
      const existing = repeatedYamlKeys(base);
      for (const key of repeated) if (!existing.has(key)) return refused;
    }
  }
  if (!keepsLinesBothKept(base, arrived, mine, text) || stylesALostLink(text, arrived, mine))
    return refused;
  return { chart: text, keepsMine: merge.kind === 'merged' || !merge.losesTheirs };
}

interface JoinedCharts {
  readonly chart: string;
  readonly keepsMine: boolean;
}

interface ShownChart {
  readonly id: ID | null;
  readonly chart: string;
  readonly mine: boolean;
}

class ShownCharts {
  #shown: ShownChart[] = [];

  wrote(item: Item, before: string, chart: string): void {
    if (this.#shown.length === 0 && before === '') return;
    if (this.#shown.at(-1)?.chart !== before)
      this.#shown = [{ ...beforeThat(item), chart: before }];
    this.#show({ id: item.lastId, chart, mine: true });
  }

  arrived(
    item: Item,
    before: string | undefined,
    chart: string,
    store: Parameters<typeof getItem>[0],
    canWrite: boolean,
  ): string {
    if (this.#shown.length === 0 && before) this.#show({ ...beforeThat(item), chart: before });
    const both = this.#joinedWith(item, chart, store);
    if (both !== chart && !canWrite) return chart;
    this.#show({ id: item.lastId, chart, mine: false });
    return both;
  }

  #joinedWith(arrived: Item, chart: string, store: Parameters<typeof getItem>[0]): string {
    const missed = this.#shown.slice(this.#newestSeenBy(arrived, store));
    const stood = missed.at(-1)?.chart ?? chart;
    const madeOn = missed.at(0)?.chart ?? chart;
    let withoutMine: JoinedCharts = { chart: madeOn, keepsMine: true };
    missed.forEach((shown, at) => {
      if (at === 0 || shown.mine) return;
      const next = joinCharts(missed[at - 1].chart, shown.chart, withoutMine.chart);
      withoutMine = { ...next, keepsMine: next.keepsMine && withoutMine.keepsMine };
    });
    if (withoutMine.keepsMine && withoutMine.chart === stood) return chart;
    const both = joinCharts(withoutMine.chart, chart, stood);
    if (withoutMine.keepsMine && both.keepsMine) return both.chart;
    const all = joinCharts(madeOn, chart, stood);
    return all.keepsMine ? all.chart : both.chart;
  }

  #newestSeenBy({ origin }: Item, store: Parameters<typeof getItem>[0]): number {
    let at = origin;
    while (at !== null) {
      const { client, clock } = at;
      const item = getItem(store, at);
      const seen = this.#shown.findLastIndex(
        ({ id }) => id?.client === client && id.clock <= clock && id.clock >= item.id.clock,
      );
      if (seen >= 0) return seen;
      at = item instanceof Item ? item.origin : null;
    }
    return 0;
  }

  #show(shown: ShownChart): void {
    this.#shown.push(shown);
    let kept = this.#shown.reduce((sum, { chart }) => sum + chart.length, 0);
    while (kept > MAX_KEPT_CHARS && this.#shown.length > 2) {
      kept -= this.#shown.shift()?.chart.length ?? 0;
    }
  }
}

function beforeThat({ left }: Item): Pick<ShownChart, 'id' | 'mine'> {
  return { id: left?.lastId ?? null, mine: false };
}

function joinCrossedCharts(
  editor: Editor,
  view: EditorView,
  shown: WeakMap<XmlElement, ShownCharts>,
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
      const charts = shown.get(block) ?? new ShownCharts();
      shown.set(block, charts);
      const before = chartOf(change.oldValue);
      if (local) {
        if (before !== undefined && before !== chart) charts.wrote(item, before, chart);
      } else {
        const both = charts.arrived(item, before, chart, doc.store, canWrite());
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
    const shown = new WeakMap<XmlElement, ShownCharts>();
    return [new Plugin({ view: (view) => ({ destroy: joinCrossedCharts(editor, view, shown) }) })];
  },
});
