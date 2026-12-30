import { getSchema } from '@tiptap/core';
import { setBlockType, wrapIn } from '@tiptap/pm/commands';
import { Fragment, type NodeType, type Node as PmNode } from '@tiptap/pm/model';
import {
  type Command,
  EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import { addColumnAfter, addRowAfter, deleteRow } from '@tiptap/pm/tables';
import { canJoin, canSplit, ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import {
  absolutePositionToRelativePosition,
  redo,
  relativePositionToAbsolutePosition,
  undo,
  updateYFragment,
  ySyncPlugin,
  ySyncPluginKey,
  yUndoPlugin,
  yUndoPluginKey,
} from '@tiptap/y-tiptap';
import fc from 'fast-check';
import { assert, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from './extensions/shared.ts';
import { MarkdownManager } from './markdown/index.ts';

const schema = getSchema(sharedExtensions);
const markdown = new MarkdownManager({ extensions: sharedExtensions });
const REMOTE = Symbol('remote');

const BLOCKS = blocksOf(`# Title with **bold** and [[Page|alias]] #tag

Some *text* with \`code\`, ~~gone~~, [link](https://example.com "t"), ![img](a.png), $x^2$ and a note[^1].

[^1]: The note

    with a second paragraph.

- one
- two
  - nested **deep**

    more text

1. first

- [ ] open task

> quoted
>
> - list in quote

| A | B |
| - | -: |
| 1 | two **x** |
| [[W]] | \`c\` |

\`\`\`ts
const a = 1;
\`\`\`

<Callout type="info">

Inside the callout.

- item in callout

</Callout>

<Excalidraw src="./board.excalidraw" />

![[embed.png]]

%%
a block comment
%%

Text with <Badge>inline part</Badge> and %%hidden%% end.

$$
E = mc^2
$$

[ref]: https://example.com "Title"

***

<Tabs>
<Tab title="One">

Tab body one

</Tab>
</Tabs>

<Broken
`);

function nodeType(name: string): NodeType {
  const type = schema.nodes[name];
  assert(type);
  return type;
}

function blocksOf(text: string): PmNode[] {
  return schema.nodeFromJSON(markdown.parseWithFallback(text)).children.slice();
}

interface PluginView {
  update?: (view: Page, previous: EditorState) => void;
  destroy?: () => void;
}

class Page {
  state: EditorState;
  lastChange: Transaction | null = null;
  private readonly pluginViews: PluginView[] = [];

  constructor(state: EditorState) {
    this.state = state;
    for (const plugin of state.plugins) {
      const pluginView = plugin.spec.view?.(this as never) as PluginView | undefined;
      if (pluginView) this.pluginViews.push(pluginView);
    }
  }

  dispatch(tr: Transaction): void {
    const previous = this.state;
    this.lastChange = tr;
    this.state = this.state.apply(tr);
    for (const pluginView of this.pluginViews) pluginView.update?.(this, previous);
  }

  hasFocus(): boolean {
    return true;
  }

  someProp(): undefined {
    return undefined;
  }

  destroy(): void {
    for (const pluginView of this.pluginViews) pluginView.destroy?.();
  }
}

interface Writer {
  readonly doc: Y.Doc;
  readonly page: Page;
  readonly sent: Uint8Array[];
  readonly pauseTyping: () => void;
}

function sharedPage(blocks: readonly PmNode[]): Uint8Array {
  const doc = new Y.Doc();
  updateYFragment(
    doc,
    doc.getXmlFragment('default'),
    schema.topNodeType.create(null, Fragment.from(blocks.slice())),
    { mapping: new Map(), isOMark: new Map() },
  );
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

function openPage(shared: Uint8Array, clientID: number, plugins: readonly Plugin[] = []): Writer {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, shared, REMOTE);
  doc.clientID = clientID;
  const sent: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) sent.push(update);
  });
  const page = new Page(
    EditorState.create({
      schema,
      plugins: [ySyncPlugin(doc.getXmlFragment('default')), yUndoPlugin(), ...plugins],
    }),
  );
  const undoManager: Y.UndoManager = yUndoPluginKey.getState(page.state).undoManager;
  undoManager.captureTimeout = Number.POSITIVE_INFINITY;
  return { doc, page, sent, pauseTyping: () => undoManager.stopCapturing() };
}

function close({ doc, page }: Writer): void {
  page.destroy();
  doc.destroy();
}

function bindingOf({ page }: Writer) {
  return ySyncPluginKey.getState(page.state).binding;
}

function replaceWholePageOnEveryChange(writer: Writer): void {
  Object.defineProperty(bindingOf(writer), '_tr', {
    get: () => {
      const tr = writer.page.state.tr.setMeta('addToHistory', false);
      const sameButOtherNodes = tr.doc.children.map((block) =>
        block.isText ? block : block.type.create(block.attrs, block.content, block.marks),
      );
      tr.doc = tr.doc.copy(Fragment.from(sameButOtherNodes));
      return tr;
    },
  });
}

type Pick = (count: number) => number;

function anyOf<T>(list: readonly T[], pick: Pick): T {
  const item = list[pick(list.length)];
  assert(item !== undefined);
  return item;
}

function nodesOf(doc: PmNode, wanted: (node: PmNode) => boolean): { node: PmNode; pos: number }[] {
  const found: { node: PmNode; pos: number }[] = [];
  doc.descendants((node, pos) => {
    if (wanted(node)) found.push({ node, pos });
  });
  return found;
}

function anyTextPosition(doc: PmNode, pick: Pick): number {
  const blocks = nodesOf(doc, (node) => node.isTextblock);
  if (blocks.length === 0) return 0;
  const { node, pos } = anyOf(blocks, pick);
  return pos + 1 + pick(node.content.size + 1);
}

function twoTextPositions(doc: PmNode, pick: Pick): [from: number, to: number] {
  const a = anyTextPosition(doc, pick);
  const b = anyTextPosition(doc, pick);
  return [Math.min(a, b), Math.max(a, b)];
}

function blockStart(doc: PmNode, index: number): number {
  return doc.children.slice(0, index).reduce((start, block) => start + block.nodeSize, 0);
}

function anySelection(doc: PmNode, pick: Pick): Selection {
  const kind = pick(5);
  if (kind === 0) {
    const nodes = nodesOf(doc, (node) => !node.isText && NodeSelection.isSelectable(node));
    if (nodes.length > 0) return NodeSelection.create(doc, anyOf(nodes, pick).pos);
  }
  const [from, to] = twoTextPositions(doc, pick);
  return kind < 3
    ? Selection.near(doc.resolve(from))
    : TextSelection.between(doc.resolve(from), doc.resolve(to));
}

type Edit = (state: EditorState, pick: Pick, dispatch: (tr: Transaction) => void) => void;

function press(command: (pick: Pick) => Command): Edit {
  return (state, pick, dispatch) => {
    command(pick)(state, dispatch);
  };
}

const EDITS: Readonly<Record<string, Edit>> = {
  'types at the caret': ({ tr }, pick, dispatch) =>
    dispatch(tr.insertText(anyOf(['a', 'word ', '😀', '|'], pick))),
  'types elsewhere': ({ doc, tr }, pick, dispatch) =>
    dispatch(tr.insertText('b', anyTextPosition(doc, pick))),
  'deletes letters': ({ doc, tr }, pick, dispatch) => {
    const end = anyTextPosition(doc, pick);
    const length = Math.min(1 + pick(6), doc.resolve(end).parentOffset);
    dispatch(tr.delete(end - length, end));
  },
  'deletes a selection': ({ doc, tr }, pick, dispatch) =>
    dispatch(tr.deleteRange(...twoTextPositions(doc, pick))),
  'splits a block': ({ doc, tr }, pick, dispatch) => {
    const at = anyTextPosition(doc, pick);
    const depth = 1 + pick(2);
    if (canSplit(doc, at, depth)) dispatch(tr.split(at, depth));
  },
  'joins two blocks': ({ doc, tr }, pick, dispatch) => {
    const { pos } = anyOf(
      nodesOf(doc, (node) => node.isBlock),
      pick,
    );
    if (canJoin(doc, pos)) dispatch(tr.join(pos));
  },
  'formats text': ({ doc, tr }, pick, dispatch) => {
    const mark = anyOf(
      [
        schema.mark('strong'),
        schema.mark('code'),
        schema.mark('link', { href: 'https://example.com' }),
        schema.mark('commentThread', { threadId: `thread-${pick(3)}` }),
      ],
      pick,
    );
    dispatch(tr.addMark(...twoTextPositions(doc, pick), mark));
  },
  'changes an attribute': ({ doc, tr }, pick, dispatch) => {
    const withAttributes = nodesOf(doc, ({ attrs }) => Object.keys(attrs).length > 0);
    if (withAttributes.length === 0) return;
    const { node, pos } = anyOf(withAttributes, pick);
    const name = anyOf(Object.keys(node.attrs), pick);
    if (/span|colwidth/.test(name)) return;
    const value = anyOf([null, true, 'changed', 3], pick);
    dispatch(tr.setNodeMarkup(pos, undefined, { ...node.attrs, [name]: value }, node.marks));
  },
  'adds a block': ({ doc, tr }, pick, dispatch) =>
    dispatch(tr.insert(blockStart(doc, pick(doc.childCount + 1)), anyOf(BLOCKS, pick))),
  'replaces or removes a block': ({ doc, tr }, pick, dispatch) => {
    const index = pick(doc.childCount);
    const from = blockStart(doc, index);
    dispatch(
      tr.replaceWith(from, from + doc.child(index).nodeSize, pick(2) ? anyOf(BLOCKS, pick) : []),
    );
  },
  'moves a block': ({ doc, tr }, pick, dispatch) => {
    const block = doc.child(pick(doc.childCount));
    const from = blockStart(doc, doc.children.indexOf(block));
    tr.delete(from, from + block.nodeSize);
    dispatch(tr.insert(blockStart(tr.doc, pick(tr.doc.childCount + 1)), block));
  },
  'wraps in a container': press((pick) =>
    wrapIn(nodeType(anyOf(['blockquote', 'commentBlock', 'jsxComponent'], pick))),
  ),
  'changes the kind of a block': press((pick) =>
    setBlockType(nodeType(anyOf(['paragraph', 'heading', 'codeBlock'], pick))),
  ),
  'changes a table': press((pick) => anyOf([addRowAfter, addColumnAfter, deleteRow], pick)),
};

const REFUSALS_OF_THE_EDITOR = ['RangeError', 'ReplaceError', 'TransformError'];
const made = new Set<string>();

function edit({ page }: Writer, pick: Pick): void {
  if (pick(2) === 0) page.dispatch(page.state.tr.setSelection(anySelection(page.state.doc, pick)));
  const kind = anyOf(Object.keys(EDITS), pick);
  const change = allowedEdit(page.state, EDITS[kind], pick);
  if (!change?.docChanged) return;
  made.add(kind);
  page.dispatch(change);
}

function allowedEdit(state: EditorState, attempt: Edit | undefined, pick: Pick) {
  let change: Transaction | null = null;
  try {
    attempt?.(state, pick, (tr) => {
      tr.doc.check();
      change = tr;
    });
  } catch (error) {
    if (error instanceof Error && REFUSALS_OF_THE_EDITOR.includes(error.name)) return null;
    throw error;
  }
  return change as Transaction | null;
}

function changeFrom({ page }: Writer, cause: () => void): Transaction | null {
  page.lastChange = null;
  cause();
  return page.lastChange;
}

function replacesWholePage({ steps: [step], before }: Transaction): boolean {
  return step instanceof ReplaceStep && step.from === 0 && step.to === before.content.size;
}

function whatSomebodySees(writer: Writer, anchors: readonly Y.RelativePosition[]) {
  const { doc, selection } = writer.page.state;
  const { mapping, type } = bindingOf(writer);
  const shown = new Set<unknown>();
  doc.descendants((node) => {
    shown.add(node);
  });
  const known = [...mapping.values()].filter((node) => !Array.isArray(node));
  return {
    page: doc.toJSON(),
    selection: selection.toJSON(),
    anchors: anchors.map((anchor) =>
      relativePositionToAbsolutePosition(writer.doc, type, anchor, mapping),
    ),
    nodesTheBindingKnows: known.length,
    ofThoseOnThePage: known.filter((node) => shown.has(node)).length,
    sent: writer.sent.map((update) => Buffer.from(update).toString('base64')),
  };
}

test('changes by others and by oneself end as if every change replaced the whole page', () => {
  let smallerSteps = 0;
  fc.assert(
    fc.property(fc.gen(), (generate) => {
      const pick: Pick = (count) => generate(fc.nat, { max: Math.max(0, count - 1) });
      const shared = sharedPage(Array.from({ length: 1 + pick(6) }, () => anyOf(BLOCKS, pick)));
      const me = openPage(shared, 100);
      const yardstick = openPage(shared, 100);
      replaceWholePageOnEveryChange(yardstick);
      const other = openPage(shared, 200);
      const waiting: Uint8Array[] = [];
      const anchors: Y.RelativePosition[] = [];
      const arrive = (cause: (writer: Writer) => void) => {
        const mine = changeFrom(me, () => cause(me));
        const whole = changeFrom(yardstick, () => cause(yardstick));
        if (whole?.docChanged) expect(replacesWholePage(whole)).toBe(true);
        if (mine?.docChanged && !replacesWholePage(mine)) smallerSteps += 1;
      };
      try {
        for (let round = 0; round < 20; round++) {
          const turn = pick(10);
          const picked: number[] = [];
          const remembering: Pick = (count) => {
            const value = pick(count);
            picked.push(value);
            return value;
          };
          const repeating: Pick = () => picked.shift() ?? 0;
          if (turn < 4) {
            edit(other, pick);
            waiting.push(...other.sent.splice(0));
          } else if (turn < 7) {
            const updates = waiting.splice(0, 1 + pick(3));
            if (updates.length === 0) continue;
            const update = Y.mergeUpdates(updates);
            arrive((writer) => Y.applyUpdate(writer.doc, update, REMOTE));
          } else if (turn < 9) {
            if (pick(2) === 0) for (const writer of [me, yardstick]) writer.pauseTyping();
            edit(me, remembering);
            edit(yardstick, repeating);
          } else {
            const step = pick(3) === 0 ? redo : undo;
            arrive((writer) => step(writer.page.state));
          }
          const { mapping, type } = bindingOf(me);
          const at = pick(me.page.state.doc.content.size + 1);
          anchors.push(absolutePositionToRelativePosition(at, type, mapping));
          expect(whatSomebodySees(me, anchors)).toEqual(whatSomebodySees(yardstick, anchors));
          for (const update of me.sent.splice(0)) Y.applyUpdate(other.doc, update, REMOTE);
          yardstick.sent.length = 0;
        }
      } finally {
        for (const writer of [me, yardstick, other]) close(writer);
      }
    }),
    { numRuns: 400, seed: 16245 },
  );
  expect(smallerSteps).toBeGreaterThan(0);
  expect(Object.keys(EDITS).filter((kind) => !made.has(kind))).toEqual([]);
});

test('a letter somebody else types leaves what is marked in other blocks alone', () => {
  const markedKey = new PluginKey<DecorationSet>('marked');
  const marked = new Plugin<DecorationSet>({
    key: markedKey,
    state: {
      init: () => DecorationSet.empty,
      apply: (tr, marks) => tr.getMeta(markedKey) ?? marks.map(tr.mapping, tr.doc),
    },
  });
  const shared = sharedPage(blocksOf('First.\n\nSecond.\n\nThird.\n'));
  const me = openPage(shared, 100, [marked]);
  const other = openPage(shared, 200);
  onTestFinished(() => {
    for (const writer of [me, other]) close(writer);
  });
  const markedText = () =>
    (markedKey.getState(me.page.state)?.find() ?? []).map(({ from, to }) =>
      me.page.state.doc.textBetween(from, to),
    );
  const words = nodesOf(me.page.state.doc, (node) => node.isTextblock).map(({ node, pos }) =>
    Decoration.inline(pos + 1, pos + 1 + node.content.size, { class: 'found' }),
  );
  me.page.dispatch(
    me.page.state.tr.setMeta(markedKey, DecorationSet.create(me.page.state.doc, words)),
  );
  expect(markedText()).toEqual(['First.', 'Second.', 'Third.']);

  other.page.dispatch(other.page.state.tr.insertText('X', blockStart(other.page.state.doc, 1) + 1));
  for (const update of other.sent) Y.applyUpdate(me.doc, update, REMOTE);

  expect(me.page.state.doc.child(1).textContent).toBe('XSecond.');
  expect(markedText()).toEqual(['First.', 'Third.']);
});
