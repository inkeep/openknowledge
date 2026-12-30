import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import type { List, Root as MdastRoot, Parents, RootContent, Table } from 'mdast';
import { defaultHandlers, type Info, type State } from 'mdast-util-to-markdown';
import { mayRunOutOfReadings } from './single-dollar-math-writer.ts';

declare const serializeBlockMemoBrand: unique symbol;

export interface SerializeBlockMemo {
  readonly [serializeBlockMemoBrand]: true;
}

export type SerializeBlockMemoOutcome =
  | 'reused'
  | 'no-match'
  | 'phrasing-root'
  | 'cold'
  | 'key-changed'
  | 'block-marks'
  | 'adjacent-root-text';

export interface SerializeBlockMemoReport {
  readonly outcome: SerializeBlockMemoOutcome;
  readonly reusedBlocks: number;
  readonly convertedBlocks: number;
}

interface SerializeBlockMemoKey {
  readonly processor: object;
  readonly nodeHandlers: object | undefined;
  readonly freshnessDerive: boolean;
  readonly definedLabels: string;
}

interface MemoizedBlock {
  readonly children: RootContent[];
  readonly flow: boolean;
}

interface SerializeBlockMemoState {
  key: SerializeBlockMemoKey | undefined;
  blocks: readonly PmNode[];
  converted: readonly MemoizedBlock[];
  strings: WeakMap<RootContent, string>;
  rows: WeakMap<object, unknown>;
  onReport: ((report: SerializeBlockMemoReport) => void) | undefined;
}

const memoStates = new WeakMap<SerializeBlockMemo, SerializeBlockMemoState>();

const rootStringCaches = new WeakMap<MdastRoot, WeakMap<RootContent, string>>();

const writtenRowCaches = new WeakMap<List | Table, WeakMap<object, unknown>>();

export function writeRowOnce<Written>(
  block: List | Table,
  index: number,
  info: Info,
  write: () => Written,
): Written {
  const row = block.children[index];
  const startsAtLeftEdge = info.now.column === 1 && info.lineShift === 0;
  const cache = startsAtLeftEdge ? writtenRowCaches.get(block) : undefined;
  if (cache === undefined || row === undefined) return write();
  const known = cache.get(row) as { readonly written: Written } | undefined;
  if (known !== undefined) return known.written;
  const written = write();
  cache.set(row, { written });
  return written;
}

export function createSerializeBlockMemo(
  onReport?: (report: SerializeBlockMemoReport) => void,
): SerializeBlockMemo {
  const memo = Object.freeze({}) as SerializeBlockMemo;
  memoStates.set(memo, emptyState(onReport));
  return memo;
}

function emptyState(onReport: SerializeBlockMemoState['onReport']): SerializeBlockMemoState {
  return {
    key: undefined,
    blocks: [],
    converted: [],
    strings: new WeakMap(),
    rows: new WeakMap(),
    onReport,
  };
}

function sameKey(a: SerializeBlockMemoKey, b: SerializeBlockMemoKey): boolean {
  return (
    a.processor === b.processor &&
    a.nodeHandlers === b.nodeHandlers &&
    a.freshnessDerive === b.freshnessDerive &&
    a.definedLabels === b.definedLabels
  );
}

function reuseOutcome(
  previousKey: SerializeBlockMemoKey | undefined,
  reusable: boolean,
  reusedBlocks: number,
): SerializeBlockMemoOutcome {
  if (previousKey === undefined) return 'cold';
  if (!reusable) return 'key-changed';
  return reusedBlocks > 0 ? 'reused' : 'no-match';
}

function hasAdjacentRootText(children: readonly RootContent[]): boolean {
  for (let index = 0; index + 1 < children.length; index++) {
    if (children[index].type === 'text' && children[index + 1].type === 'text') return true;
  }
  return false;
}

const ROOT_CONTAINER_PROBE = {
  containerFlow: () => 'flow',
  containerPhrasing: () => 'phrasing',
} as unknown as State;

const ROOT_PROBE_INFO: Info = {
  before: '\n',
  after: '\n',
  now: { line: 1, column: 1 },
  lineShift: 0,
};

function compactBlockChildren(children: RootContent[]): RootContent[] {
  const compact = children.slice();
  const pending = [compact];
  for (let nodes = pending.pop(); nodes !== undefined; nodes = pending.pop()) {
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index];
      if (!('children' in node)) continue;
      const copy = { ...node };
      copy.children = node.children.slice();
      nodes[index] = copy;
      pending.push(copy.children);
    }
  }
  return compact;
}

const MIN_REUSED_ROWS = 4;

function convertRows(
  previous: PmNode | undefined,
  previousConverted: MemoizedBlock | undefined,
  block: PmNode,
  convertBlock: (block: PmNode) => RootContent[],
): RootContent[] | undefined {
  const [before] = previousConverted?.children ?? [];
  if (
    previous === undefined ||
    (before?.type !== 'list' && before?.type !== 'table') ||
    before.children.length !== previous.childCount ||
    block.childCount <= MIN_REUSED_ROWS ||
    !previous.sameMarkup(block) ||
    !convertsRowByRow(previous) ||
    !convertsRowByRow(block)
  )
    return undefined;
  const limit = Math.min(previous.childCount, block.childCount);
  let above = 0;
  while (above < limit && previous.child(above).eq(block.child(above))) above++;
  let below = 0;
  while (
    below < limit - above &&
    previous.child(previous.childCount - 1 - below).eq(block.child(block.childCount - 1 - below))
  )
    below++;
  const isHeadKept = above > 0;
  const edited = block.children.slice(above, block.childCount - below);
  if (edited.length === 0 && !isHeadKept) return undefined;
  const converted = convertBlock(
    block.copy(Fragment.fromArray(isHeadKept ? [block.child(0), ...edited] : edited)),
  );
  const [after] = converted;
  if (
    converted.length !== 1 ||
    (after?.type !== 'list' && after?.type !== 'table') ||
    after.type !== before.type ||
    after.children.length !== edited.length + Number(isHeadKept)
  )
    return undefined;
  const rows: readonly object[] = before.children;
  const compact = compactBlockChildren(after.children as unknown as RootContent[]);
  return [
    {
      ...after,
      children: [
        ...rows.slice(0, above),
        ...compact.slice(Number(isHeadKept)),
        ...rows.slice(rows.length - below),
      ],
    } as RootContent,
  ];
}

function convertsRowByRow(block: PmNode): boolean {
  let formulas = 0;
  let hasMergedCells = false;
  block.descendants(({ type, attrs }) => {
    if (type.name === 'mathInline' && attrs.sourceDelimiter === '$') formulas++;
    if (attrs.colspan > 1 || attrs.rowspan > 1) hasMergedCells = true;
  });
  return !hasMergedCells && !mayRunOutOfReadings(formulas);
}

function memoizeBlock(children: RootContent[]): MemoizedBlock {
  const probe = defaultHandlers.root(
    { type: 'root', children },
    undefined,
    ROOT_CONTAINER_PROBE,
    ROOT_PROBE_INFO,
  );
  return { children: compactBlockChildren(children), flow: probe === 'flow' };
}

export function assembleMemoizedRoot(
  memo: SerializeBlockMemo,
  doc: PmNode,
  key: SerializeBlockMemoKey,
  convertBlock: (block: PmNode) => RootContent[],
): MdastRoot | undefined {
  const state = memoStates.get(memo);
  if (!state) return undefined;
  const blocks: PmNode[] = [];
  let blockCarriesMarks = false;
  doc.forEach((block) => {
    blocks.push(block);
    if (block.marks.length > 0) blockCarriesMarks = true;
  });
  if (blockCarriesMarks) {
    memoStates.set(memo, emptyState(state.onReport));
    state.onReport?.({ outcome: 'block-marks', reusedBlocks: 0, convertedBlocks: blocks.length });
    return undefined;
  }

  const reusable = state.key !== undefined && sameKey(state.key, key);
  const previous = reusable ? state.blocks : [];
  const limit = Math.min(previous.length, blocks.length);
  let prefix = 0;
  while (prefix < limit && previous[prefix].eq(blocks[prefix])) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    previous[previous.length - 1 - suffix].eq(blocks[blocks.length - 1 - suffix])
  ) {
    suffix++;
  }

  const converted: MemoizedBlock[] = [];
  for (let index = 0; index < blocks.length; index++) {
    if (index < prefix) {
      converted.push(state.converted[index]);
    } else if (index >= blocks.length - suffix) {
      converted.push(state.converted[previous.length - (blocks.length - index)]);
    } else {
      const isStandIn = index < previous.length - suffix;
      const rows = convertRows(
        isStandIn ? previous[index] : undefined,
        isStandIn ? state.converted[index] : undefined,
        blocks[index],
        convertBlock,
      );
      converted.push(
        rows ? { children: rows, flow: true } : memoizeBlock(convertBlock(blocks[index])),
      );
    }
  }

  const children: RootContent[] = [];
  let flow = true;
  for (const block of converted) {
    if (!block.flow) flow = false;
    for (const child of block.children) children.push(child);
  }
  if (!flow && hasAdjacentRootText(children)) {
    memoStates.set(memo, emptyState(state.onReport));
    state.onReport?.({
      outcome: 'adjacent-root-text',
      reusedBlocks: 0,
      convertedBlocks: blocks.length,
    });
    return undefined;
  }

  const strings = reusable ? state.strings : new WeakMap<RootContent, string>();
  const rows = reusable ? state.rows : new WeakMap<object, unknown>();
  memoStates.set(memo, { key, blocks, converted, strings, rows, onReport: state.onReport });
  const reusedBlocks = prefix + suffix;
  state.onReport?.({
    outcome: flow ? reuseOutcome(state.key, reusable, reusedBlocks) : 'phrasing-root',
    reusedBlocks,
    convertedBlocks: blocks.length - reusedBlocks,
  });
  const root: MdastRoot = { type: 'root', children };
  if (flow) {
    rootStringCaches.set(root, strings);
    for (const child of children)
      if (child.type === 'list' || child.type === 'table') writtenRowCaches.set(child, rows);
  }
  return root;
}

export function memoizedRootHandler(
  node: MdastRoot,
  parent: Parents | undefined,
  state: State,
  info: Info,
): string {
  const strings = rootStringCaches.get(node);
  if (!strings) return defaultHandlers.root(node, parent, state, info);
  return memoizedContainerFlow(node, state, info, strings);
}

function memoizedContainerFlow(
  parent: MdastRoot,
  state: State,
  info: Info,
  strings: WeakMap<RootContent, string>,
): string {
  const indexStack = state.indexStack;
  const children = parent.children;
  const tracker = state.createTracker(info);
  const results: string[] = [];
  const lastIndex = children.length - 1;

  indexStack.push(-1);

  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    indexStack[indexStack.length - 1] = index;
    const position = tracker.current();
    const cacheable = index !== lastIndex && position.now.column === 1 && position.lineShift === 0;
    let serialized = cacheable ? strings.get(child) : undefined;
    if (serialized === undefined) {
      serialized = state.handle(child, parent, state, {
        before: '\n',
        after: '\n',
        ...position,
      });
      if (cacheable) strings.set(child, serialized);
    }
    results.push(tracker.move(serialized));

    if (child.type !== 'list') {
      state.bulletLastUsed = undefined;
    }

    if (index < lastIndex) {
      results.push(tracker.move(flowBetween(child, children[index + 1], parent, state)));
    }
  }

  indexStack.pop();

  return results.join('');
}

function flowBetween(
  left: RootContent,
  right: RootContent,
  parent: MdastRoot,
  state: State,
): string {
  let index = state.join.length;

  while (index--) {
    const result = state.join[index](left, right, parent, state);

    if (result === true || result === 1) {
      break;
    }

    if (typeof result === 'number') {
      return '\n'.repeat(1 + result);
    }

    if (result === false) {
      return '\n\n<!---->\n\n';
    }
  }

  return '\n\n';
}
