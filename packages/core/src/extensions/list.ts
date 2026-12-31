import {
  type Command,
  getSplittedAttributes,
  InputRule,
  mergeAttributes,
  Node,
  wrappingInputRule,
} from '@tiptap/core';
import type { NodeType, Node as PmNode } from '@tiptap/pm/model';
import {
  liftListItem as pmLiftListItem,
  sinkListItem as pmSinkListItem,
  wrapInList as pmWrapInList,
} from '@tiptap/pm/schema-list';
import {
  EditorState,
  Plugin,
  PluginKey,
  type Command as PmCommand,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import { findWrapping, Transform } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { withoutCommentsInText } from '../markdown/raw-html.ts';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    list: {
      toggleBulletList: () => ReturnType;
      toggleOrderedList: () => ReturnType;
      toggleTaskList: () => ReturnType;
    };
  }
}

function isBulletList(node: PmNode): boolean {
  return node.type.name === 'list' && !node.attrs.ordered;
}

function hasTaskItems(node: PmNode): boolean {
  let found = false;
  node.forEach((child) => {
    if (child.type.name === 'listItem' && child.attrs.checked !== null) {
      found = true;
    }
  });
  return found;
}

function withSelection(state: EditorState, from: number, to: number): EditorState {
  const { doc } = state;
  const selection = TextSelection.between(doc.resolve(from), doc.resolve(to));
  return Object.create(state, { selection: { value: selection } });
}

function selectedLines(state: EditorState): EditorState | null {
  const { $from, $to, empty } = state.selection;
  const { nodeAfter } = $from;
  if (nodeAfter?.type.name === 'list' && $from.pos + nodeAfter.nodeSize === $to.pos)
    return withSelection(state, $from.pos, $to.pos);

  const startsAtLineEnd = $from.parent.content.size > 0 && $from.pos === $from.end();
  const endsAtLineStart = $to.parent.content.size > 0 && $to.pos === $to.start();
  if (empty || (!startsAtLineEnd && !endsAtLineStart)) return state;
  const from = startsAtLineEnd ? $from.after() : $from.pos;
  const to = endsAtLineStart ? $to.before() : $to.pos;
  if (from === to) return withSelection(state, $from.pos, $from.pos);
  const lines = withSelection(state, from, to);
  return lines.selection.from < from || lines.selection.to > to ? null : lines;
}

function toggleListKind(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  listType: NodeType,
  itemType: NodeType,
  ordered: boolean,
): boolean {
  const list = activeList(state.selection);
  if (!list) return pmWrapInList(listType, { ordered })(state, dispatch);

  const { $from, $to } = state.selection;
  const listEnd = list.pos + list.node.nodeSize - 1;
  const lines = $to.pos > listEnd ? withSelection(state, $from.pos, listEnd) : state;
  const chosen = $from.blockRange(lines.selection.$to, (node) => node === list.node);
  if (!chosen) return false;
  const boxes: number[] = [];
  list.node.forEach((item, offset, index) => {
    const isChosen = index >= chosen.startIndex && index < chosen.endIndex;
    if (isChosen && item.attrs.checked !== null) boxes.push(list.pos + 1 + offset);
  });

  const sameKind = list.node.attrs.ordered === ordered;
  if (sameKind && boxes.length === 0) return pmLiftListItem(itemType)(lines, dispatch);
  if (!dispatch) return true;
  const { tr } = state;
  if (!sameKind) tr.setNodeAttribute(list.pos, 'ordered', ordered);
  for (const box of boxes) tr.setNodeAttribute(box, 'checked', null);
  dispatch(tr);
  return true;
}

function withCheckboxes(tr: Transaction, items: readonly PmNode[], start: number): Transaction {
  let pos = start;
  for (const item of items) {
    if (item.attrs.checked === null) tr.setNodeAttribute(pos, 'checked', false);
    pos += item.nodeSize;
  }
  return tr;
}

function toggleToDoList(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  listType: NodeType,
  itemType: NodeType,
  isMarked: boolean,
): boolean {
  const list = activeList(state.selection);

  if (!list) {
    const { $from, $to } = state.selection;
    const lines = $from.blockRange($to);
    return pmWrapInList(listType, { ordered: false })(
      state,
      dispatch &&
        ((tr) => {
          const made = lines && tr.doc.nodeAt(lines.start);
          dispatch(made ? withCheckboxes(tr, made.children, lines.start + 1) : tr);
        }),
    );
  }

  const isTaskList = isBulletList(list.node) && hasTaskItems(list.node);
  if (isMarked || isTaskList) {
    const { $from, $to } = state.selection;
    const end = $from.end(list.depth);
    const lines = $to.pos > end ? withSelection(state, $from.pos, end) : state;
    const selected = $from.blockRange(lines.selection.$to, (node) => node === list.node);
    if (!selected) return false;
    const items = list.node.children.slice(selected.startIndex, selected.endIndex);
    if (items.every((item) => item.attrs.checked !== null)) {
      const lift = pmLiftListItem(itemType);
      if (!dispatch || !list.node.attrs.ordered || selected.endIndex === list.node.childCount)
        return lift(lines, dispatch);
      const before = state.tr.steps.length;
      return lift(lines, (tr) => {
        const next = tr.doc.resolve(tr.mapping.slice(before).map(selected.end));
        if (next.index() === 0)
          tr.setNodeAttribute(next.before(), 'start', list.node.attrs.start + selected.startIndex);
        dispatch(tr);
      });
    }
    dispatch?.(withCheckboxes(state.tr, items, selected.start));
    return true;
  }

  if (!dispatch) return true;
  const tr = state.tr.setNodeMarkup(list.pos, undefined, { ...list.node.attrs, ordered: false });
  dispatch(withCheckboxes(tr, list.node.children, list.pos + 1));
  return true;
}

function toggleLines(kind: 'bullet' | 'ordered' | 'task'): Command {
  return ({ state, tr, dispatch }) => {
    const { list, listItem, heading, paragraph } = state.schema.nodes;
    if (!list || !listItem) return false;
    const toggle: PmCommand = (current, send) =>
      kind === 'task'
        ? toggleToDoList(current, send, list, listItem, !state.selection.empty)
        : toggleListKind(current, send, list, listItem, kind === 'ordered');

    const lines = selectedLines(state);
    if (!lines) return false;
    const { selection } = lines;
    const range = selection.$from.blockRange(selection.$to);
    if (!range || activeList(selection)) return toggle(lines, dispatch);
    const preparation = new Transform(tr.doc);
    tr.doc.nodesBetween(range.start, range.end, (node, pos, parent) => {
      if (parent !== range.parent) return;
      if (node.type === heading) preparation.setNodeMarkup(pos, paragraph);
      return false;
    });
    const { $to } = selection;
    const depth = range.depth + 1;
    if ($to.depth > depth && $to.node(depth).type === list) {
      const ending = $to.node(depth);
      const count = $to.indexAfter(depth);
      if (count < ending.childCount) {
        const split = $to.after(depth + 1);
        preparation.split(split);
        if (ending.attrs.ordered)
          preparation.setNodeAttribute(split + 1, 'start', ending.attrs.start + count);
      }
    }
    if (!preparation.docChanged) return toggle(lines, dispatch);

    const prepared = EditorState.create({
      doc: preparation.doc,
      selection: selection.map(preparation.doc, preparation.mapping),
    });
    if (!dispatch) return toggle(prepared);
    return toggle(prepared, (result) => {
      for (const step of [...preparation.steps, ...result.steps]) tr.step(step);
      dispatch(tr.scrollIntoView());
    });
  };
}

function activeList({ $from, $to }: Selection, holdsBothEnds = false) {
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    const { name } = node.type;
    const holdsEnd = $to.pos <= $from.end(depth);
    if (name === 'list' && (holdsEnd || !holdsBothEnds))
      return { node, depth, pos: $from.before(depth) };
    if (holdsEnd && (name === 'table' || name === 'codeBlock')) return;
  }
}

export function selectedListKind(state: EditorState) {
  const selection = selectedLines(state)?.selection;
  const list = selection && activeList(selection, true);
  const range = list && selection.$from.blockRange(selection.$to, (node) => node === list.node);
  if (!range) return;
  const items = list.node.children.slice(range.startIndex, range.endIndex);
  return {
    ordered: list.node.attrs.ordered === true,
    task: items.every((item) => item.attrs.checked !== null),
  };
}

function sinkListItemKeepingListKind(
  itemType: NodeType,
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
): boolean {
  const { $from, $to } = state.selection;
  const sunk = $from.blockRange($to, (node) => node.firstChild?.type === itemType);
  const itemAbove = sunk?.parent.maybeChild(sunk.startIndex - 1);
  if (!sunk || !itemAbove) return false;

  return pmSinkListItem(itemType)(
    state,
    dispatch &&
      ((tr) => {
        const itemAbovePos = sunk.start - itemAbove.nodeSize;
        const above = tr.doc.nodeAt(itemAbovePos);
        const nested = above?.lastChild;
        if (above && nested) {
          const nestedPos = itemAbovePos + above.nodeSize - 1 - nested.nodeSize;
          if (itemAbove.lastChild?.type !== sunk.parent.type) {
            const { ordered, bulletMarker, listMarkerDelimiter } = sunk.parent.attrs;
            tr.setNodeMarkup(nestedPos, undefined, {
              ...nested.attrs,
              ordered,
              bulletMarker,
              listMarkerDelimiter,
            });
          }
          const firstSunk = nested.childCount - (sunk.endIndex - sunk.startIndex);
          nested.forEach((_item, offset, index) => {
            if (index >= firstSunk) {
              tr.setNodeAttribute(nestedPos + 1 + offset, 'sourceOrdinal', null);
            }
          });
        }
        dispatch(tr);
      }),
  );
}

function isCheckedMarker(marker: string | undefined): boolean {
  return marker === 'x' || marker === 'X';
}

function uppercaseMarker(marker: string | undefined): 'X' | null {
  return marker === 'X' ? 'X' : null;
}

function applyTaskItemRule(
  state: EditorState,
  range: { from: number; to: number },
  checked: boolean,
  checkboxChar: 'X' | null,
): boolean {
  const listType = state.schema.nodes.list;
  if (!listType) return false;

  const $from = state.doc.resolve(range.from);
  const itemDepth = $from.depth - 1;

  if (
    itemDepth > 0 &&
    $from.node(itemDepth).type.name === 'listItem' &&
    $from.index(itemDepth) === 0
  ) {
    const item = $from.node(itemDepth);
    state.tr.delete(range.from, range.to).setNodeMarkup($from.before(itemDepth), undefined, {
      ...item.attrs,
      checked,
      sourceCheckboxChar: checkboxChar,
    });
    return true;
  }

  const blockRange = $from.blockRange();
  if (!blockRange) return false;
  const wrapping = findWrapping(blockRange, listType, { ordered: false });
  if (!wrapping) return false;

  const tr = state.tr;
  tr.wrap(blockRange, wrapping);
  tr.delete(tr.mapping.map(range.from), tr.mapping.map(range.to));

  const $item = tr.doc.resolve(tr.mapping.map(range.from));
  for (let d = $item.depth; d > 0; d--) {
    const parentNode = $item.node(d);
    if (parentNode.type.name === 'listItem') {
      tr.setNodeMarkup($item.before(d), undefined, {
        ...parentNode.attrs,
        checked,
        sourceCheckboxChar: checkboxChar,
      });
      break;
    }
  }
  return true;
}

export function setTaskBranchChecked(
  tr: Transaction,
  itemPos: number,
  item: PmNode,
  checked: boolean,
): Transaction {
  tr.setNodeAttribute(itemPos, 'checked', checked);
  item.descendants((node, offset) => {
    const isTask = node.type.name === 'listItem' && node.attrs.checked !== null;
    if (isTask && node.attrs.checked !== checked) {
      tr.setNodeAttribute(itemPos + 1 + offset, 'checked', checked);
    }
  });
  return tr;
}

function isOutOfTurnBelowNumberedList(state: EditorState, line: number, typed: number): boolean {
  const above = state.doc.resolve(state.doc.resolve(line).before()).nodeBefore;
  if (above?.type.name !== 'list' || !above.attrs.ordered) return false;
  const { start } = above.attrs;
  const startsEachItemWithOne = typed === 1 && start === 1;
  return !startsEachItemWithOne && typed !== start + above.childCount;
}

export const BULLET_INPUT_RE = /^\s*([-+*])\s$/;
export const ORDERED_INPUT_RE = /^\s*(\d+)([.)])\s$/;
export const TASK_MARKER_INPUT_RE = /^\s*[-*+]\s\[([ xX]?)\]\s$/;
export const TASK_BARE_INPUT_RE = /^\s*\[([ xX]?)\]\s$/;

export const ListNode = Node.create({
  name: 'list',
  group: 'block list',
  content: 'listItem+',
  priority: 60,

  addAttributes() {
    return {
      ordered: { default: false },
      start: { default: 1 },
      spread: { default: false },
      bulletMarker: { default: null },
      listMarkerDelimiter: { default: null },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'ul',
        getAttrs: () => ({ ordered: false }),
      },
      {
        tag: 'ol',
        getAttrs: (el) => ({
          ordered: true,
          start: (el as HTMLElement).getAttribute('start')
            ? Number((el as HTMLElement).getAttribute('start'))
            : 1,
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const tag = node.attrs.ordered ? 'ol' : 'ul';
    const extraAttrs: Record<string, unknown> = {};
    if (node.attrs.ordered && node.attrs.start !== 1) {
      extraAttrs.start = node.attrs.start;
    }
    return [tag, mergeAttributes(HTMLAttributes, extraAttrs), 0];
  },

  addCommands() {
    return {
      toggleBulletList: () => toggleLines('bullet'),
      toggleOrderedList: () => toggleLines('ordered'),
      toggleTaskList: () => toggleLines('task'),
    };
  },

  addInputRules() {
    const numbered = wrappingInputRule({
      find: ORDERED_INPUT_RE,
      type: this.type,
      getAttributes: (match) => ({
        ordered: true,
        start: Number(match[1]),
        listMarkerDelimiter: match[2],
      }),
      joinPredicate: (_match, node) => node.attrs.ordered === true,
    });
    return [
      wrappingInputRule({
        find: BULLET_INPUT_RE,
        type: this.type,
        getAttributes: (match) => ({
          ordered: false,
          bulletMarker: match[1],
        }),
        joinPredicate: ([, sign], node) =>
          node.attrs.ordered === false && (sign === '+') === (node.attrs.bulletMarker === '+'),
      }),
      new InputRule({
        find: ORDERED_INPUT_RE,
        handler: (typed) =>
          isOutOfTurnBelowNumberedList(typed.state, typed.range.from, Number(typed.match[1]))
            ? null
            : numbered.handler(typed),
      }),
      new InputRule({
        find: TASK_MARKER_INPUT_RE,
        handler: ({ state, range, match }) =>
          applyTaskItemRule(state, range, isCheckedMarker(match[1]), uppercaseMarker(match[1]))
            ? undefined
            : null,
      }),
      new InputRule({
        find: TASK_BARE_INPUT_RE,
        handler: ({ state, range, match }) =>
          applyTaskItemRule(state, range, isCheckedMarker(match[1]), uppercaseMarker(match[1]))
            ? undefined
            : null,
      }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-8': () => this.editor.commands.toggleBulletList(),
      'Mod-Shift-7': () => this.editor.commands.toggleOrderedList(),
      'Mod-Shift-9': () => this.editor.commands.toggleTaskList(),
    };
  },
});

const UNREAD_SELECTOR =
  '[aria-hidden="true"], [data-comment-mark], [data-diff-deleted], semantics > :not(annotation)';

function shownWords(node: globalThis.Node): string {
  if (node instanceof HTMLImageElement) return withoutCommentsInText(node.alt);
  if (node instanceof HTMLBRElement) return '\n';
  return node instanceof Text ? node.data : '';
}

function firstLineOf(block: Element): string {
  const { FILTER_ACCEPT, FILTER_REJECT, SHOW_ELEMENT, SHOW_TEXT } = NodeFilter;
  const walker = document.createTreeWalker(block, SHOW_ELEMENT | SHOW_TEXT, (node) =>
    node instanceof Element && node.matches(UNREAD_SELECTOR) ? FILTER_REJECT : FILTER_ACCEPT,
  );
  let line = '';
  while (walker.nextNode()) {
    const words = shownWords(walker.currentNode);
    const rest = line ? words : words.trimStart();
    const end = rest.indexOf('\n');
    if (end !== -1) return (line + rest.slice(0, end)).trim();
    line += rest;
  }
  return line.trim();
}

const PICTURES = new Set(['img', 'CommonMarkImage', 'WikiEmbedImage']);

function belongsToLabel({ type, attrs, content }: PmNode): boolean {
  if (type.name === 'paragraph') return content.size === 0;
  return (
    type.name === 'table' || (type.name === 'jsxComponent' && PICTURES.has(attrs.componentName))
  );
}

function isTask(item: PmNode | null): boolean {
  return item !== null && item.attrs.checked !== null && item.attrs.checked !== undefined;
}

export interface ListItemOptions {
  emptyTaskLabel?: () => string;
  dispatchToggle: (view: EditorView, tr: Transaction) => void;
}

function repeatedSigns(list: PmNode, index: number): readonly string[] {
  const { ordered, start, bulletMarker } = list.attrs;
  if (ordered) return [`${Number(start) + index}.`, `${Number(start) + index})`];
  if (list.child(index).attrs.checked !== null) return [];
  return bulletMarker === '+' ? ['+'] : ['-', '*'];
}

const typedMarker = new PluginKey('typedMarker');
const typedSigns = new PluginKey<string | null>('typedSigns');
const SPACED_DIVIDER_RE = /^([-*])( \1){2,}$/;

function insertSpacedDivider(
  view: EditorView,
  dispatch: ListItemOptions['dispatchToggle'],
  typed: string,
) {
  const { selection, schema } = view.state;
  const { $from, empty } = selection;
  const { paragraph, thematicBreak, listItem } = schema.nodes;
  if (view.composing || !empty || $from.pos !== $from.end() || !thematicBreak) return false;
  const line = $from.parent;
  if (line.type !== paragraph || line.childCount > 1) return false;
  if (line.firstChild && (!line.firstChild.isText || line.firstChild.marks.length)) return false;

  const item = $from.node(-1);
  const inList = item.type === listItem;
  const depth = inList ? $from.depth - 2 : $from.depth;
  if (typed ? depth === 1 : !inList) return false;
  let literalSigns = line.textContent + typed;
  if (inList) {
    const list = $from.node(-2);
    if (item.attrs.checked !== null || item.childCount !== 1) return false;
    if (!isBulletList(list) || list.childCount !== 1) return false;
    for (let d = depth - 1; d > 0; d--) {
      if ($from.node(d).type === listItem) return false;
    }
    const signs = typedSigns.getState(view.state);
    if (!signs) return false;
    literalSigns = `${signs} ${literalSigns}`;
  }
  const sourceRaw = literalSigns.trimEnd();
  if (!SPACED_DIVIDER_RE.test(sourceRaw)) return false;

  const start = $from.before(depth);
  const literal = paragraph.create(null, schema.text(literalSigns));
  const signs = view.state.tr.replaceWith(start, $from.after(depth), literal);
  view.dispatch(signs.setSelection(TextSelection.create(signs.doc, start + literal.nodeSize - 1)));
  if (!view.state.doc.eq(signs.doc) || !view.state.selection.eq(signs.selection)) return true;

  const { $from: cursor, from, to } = view.state.selection;
  const tr = view.state.tr.delete(cursor.start(), from);
  tr.insert(cursor.before(), thematicBreak.create({ sourceRaw }));
  dispatch(view, tr.setMeta(typedMarker, { transform: tr, from, to }).scrollIntoView());
  return true;
}

export const ListItemNode = Node.create<ListItemOptions>({
  name: 'listItem',
  content: 'paragraph block*',
  defining: true,

  addOptions() {
    return { dispatchToggle: (view, tr) => view.dispatch(tr) };
  },

  addAttributes() {
    return {
      checked: { default: null },
      spread: { default: false },
      sourceMarkerSpacing: { default: null, rendered: false },
      sourceOrdinal: { default: null, rendered: false, keepOnSplit: false },
      sourceCheckboxChar: { default: null, rendered: false },
      sourceContinuationIndent: { default: null, rendered: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'li',
        getAttrs: (el) => {
          const checkbox = (el as HTMLElement).querySelector('input[type="checkbox"]');
          return {
            checked: checkbox ? (checkbox as HTMLInputElement).checked : null,
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    if (node.attrs.checked !== null) {
      return [
        'li',
        mergeAttributes(HTMLAttributes, {
          dir: 'auto',
          'data-type': 'taskItem',
          'data-checked': node.attrs.checked ? 'true' : 'false',
        }),
        [
          'label',
          { contenteditable: 'false' },
          [
            'input',
            {
              type: 'checkbox',
              ...(node.attrs.checked ? { checked: 'checked' } : {}),
            },
          ],
        ],
        ['div', 0],
      ];
    }
    return ['li', mergeAttributes(HTMLAttributes, { dir: 'auto' }), 0];
  },

  addProseMirrorPlugins() {
    const { type } = this;
    const signsOfLine = new Plugin<string | null>({
      key: typedSigns,
      state: {
        init: () => null,
        apply(tr, last, before) {
          const signs = tr.getMeta(typedSigns);
          if (signs) return signs;
          const previous = before.selection.$from;
          const next = tr.selection.$from;
          const startsList = previous.node(-1)?.type !== type && next.node(-1)?.type === type;
          if (startsList && !next.parent.content.size) {
            const sign = previous.parent.textContent.trim();
            return /^[-+*]$/.test(sign) ? sign : null;
          }
          if (!last) return null;
          if (next.parent === previous.parent) return last;
          if (previous.parent.content.size || tr.mapping.map(previous.pos, -1) !== next.start())
            return null;
          return /^[-+*]$/.test(next.parent.textContent) ? last : null;
        },
      },
    });
    type Undo = { transform: Transaction; from: number; to: number } | null;
    const rule: Plugin<Undo> = new Plugin<Undo>({
      key: typedMarker,
      isInputRules: true,
      state: {
        init: () => null,
        apply: (tr, last) => tr.getMeta(rule) ?? (tr.docChanged || tr.selectionSet ? null : last),
      },
      props: {
        handleTextInput: (view, from, to, text, insert) => {
          if (from !== to || view.composing || (text !== ' ' && !/[-*]$/.test(text))) return false;
          if (text !== ' ') {
            return (
              view.state.selection.from === from &&
              insertSpacedDivider(view, this.options.dispatchToggle, text)
            );
          }
          const pos = view.state.doc.resolve(from);
          if (pos.node(-1)?.type !== this.type || pos.node(-1).childCount !== 1) return false;
          if (pos.end() !== from || pos.parent.childCount !== 1) return false;
          const signs = repeatedSigns(pos.node(-2), pos.index(-2));
          if (pos.nodeBefore?.marks.length || !signs.includes(pos.parent.textContent)) return false;
          const earlier = typedSigns.getState(view.state);
          const typed = insert();
          view.dispatch(typed);
          if (!view.state.doc.eq(typed.doc)) return true;
          const tr = view.state.tr.delete(pos.start(), to + 1);
          if (earlier) tr.setMeta(typedSigns, `${earlier} ${pos.parent.textContent}`);
          this.options.dispatchToggle(view, tr.setMeta(rule, { transform: tr, from, to }));
          return true;
        },
      },
    });
    return [rule, signsOfLine];
  },

  addNodeView() {
    const { dispatchToggle, emptyTaskLabel = () => 'Checkbox' } = this.options;
    return ({ node, getPos, editor, HTMLAttributes }) => {
      const li = document.createElement('li');
      li.dir = 'auto';
      Object.entries(
        mergeAttributes(
          HTMLAttributes,
          node.attrs.checked !== null
            ? { 'data-type': 'taskItem', 'data-checked': String(!!node.attrs.checked) }
            : {},
        ),
      ).forEach(([key, val]) => {
        if (val != null) li.setAttribute(key, String(val));
      });

      let checkboxLabel: HTMLLabelElement | null = null;
      let checkbox: HTMLInputElement | null = null;
      const contentDiv = document.createElement('div');

      const syncDisabled = () => {
        if (checkbox) checkbox.disabled = !editor.isEditable;
      };
      let nameObserver: MutationObserver | undefined;

      if (node.attrs.checked !== null) {
        checkboxLabel = document.createElement('label');
        checkboxLabel.contentEditable = 'false';

        checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = !!node.attrs.checked;
        syncDisabled();
        const syncName = () => {
          const title = contentDiv.firstElementChild;
          const name = title ? firstLineOf(title) : node.child(0).textContent.trim();
          checkbox?.setAttribute('aria-label', name || emptyTaskLabel());
        };
        syncName();
        nameObserver = new MutationObserver(syncName);
        nameObserver.observe(contentDiv, {
          childList: true,
          characterData: true,
          attributeFilter: ['alt'],
          subtree: true,
        });
        editor.on('update', syncDisabled);

        checkbox.addEventListener('change', () => {
          const pos = getPos();
          if (pos === undefined || typeof pos !== 'number') return;
          dispatchToggle(
            editor.view,
            setTaskBranchChecked(editor.view.state.tr, pos, node, checkbox?.checked ?? false),
          );
        });

        checkboxLabel.addEventListener('mousedown', (press) => {
          const { view } = editor;
          if (!view.hasFocus()) return;
          press.preventDefault();
          const pos = getPos();
          if (view.state.selection.empty || typeof pos !== 'number') return;
          const inItem = Selection.findFrom(view.state.doc.resolve(pos + 1), 1, true);
          if (inItem) view.dispatch(view.state.tr.setSelection(inItem));
        });

        checkboxLabel.appendChild(checkbox);
        li.appendChild(checkboxLabel);
      }

      li.appendChild(contentDiv);

      return {
        dom: li,
        contentDOM: contentDiv,
        update(updatedNode: PmNode) {
          if (updatedNode.type !== node.type) return false;
          if ((updatedNode.attrs.checked !== null) !== (node.attrs.checked !== null)) {
            return false;
          }
          if (checkbox && updatedNode.attrs.checked !== null) {
            checkbox.checked = !!updatedNode.attrs.checked;
            checkbox.disabled = !editor.isEditable;
            li.setAttribute('data-checked', String(!!updatedNode.attrs.checked));
          }
          node = updatedNode;
          return true;
        },
        stopEvent: (event: Event) =>
          event instanceof KeyboardEvent &&
          event.target === checkbox &&
          !(
            (event.ctrlKey || event.metaKey) &&
            (/^[yz]$/i.test(event.key) || event.code === 'KeyZ' || event.code === 'KeyY')
          ),
        destroy() {
          nameObserver?.disconnect();
          editor.off('update', syncDisabled);
        },
      };
    };
  },

  addKeyboardShortcuts() {
    const moveItems = (lift: boolean) => {
      if (!activeList(this.editor.state.selection, true)) return false;
      return this.editor.commands.command(({ state, dispatch }) => {
        const lines = selectedLines(state);
        if (!lines || !activeList(lines.selection, true)) return false;
        return lift
          ? pmLiftListItem(this.type)(lines, dispatch)
          : sinkListItemKeepingListKind(this.type, lines, dispatch);
      });
    };
    return {
      Enter: () => {
        if (insertSpacedDivider(this.editor.view, this.options.dispatchToggle, '')) return true;
        const { $from, $to } = this.editor.state.selection;
        const item = $from.depth >= 2 ? $from.node(-1) : null;
        const isInItem = item?.type.name === this.name && $from.sameParent($to);
        const isInTask = isInItem && item.attrs.checked !== null;
        const startsNewTask = isInTask && $to.pos === $to.end();
        if (
          isInItem &&
          item.childCount > 1 &&
          $from.pos === $to.pos &&
          $to.pos === $to.end() &&
          $from.parentOffset > 0 &&
          $from.index(-1) === 0 &&
          item.children.slice(1).every(belongsToLabel)
        ) {
          const { tr, storedMarks, schema } = this.editor.state;
          const { attributes, splittableMarks } = this.editor.extensionManager;
          const attrs = getSplittedAttributes(attributes, this.name, item.attrs);
          const next = this.type.create(
            { ...attrs, ...(isInTask && { checked: false }) },
            schema.nodes.paragraph.create(),
          );
          const pos = $from.after(-1);
          tr.insert(pos, next);
          tr.setSelection(TextSelection.create(tr.doc, pos + 2));
          tr.ensureMarks(
            (storedMarks ?? $from.marks()).filter((mark) =>
              splittableMarks.includes(mark.type.name),
            ),
          );
          this.editor.view.dispatch(tr.scrollIntoView());
          return true;
        }
        const opensLineAbove = isInTask && !startsNewTask && $from.pos === $from.start(-1) + 1;
        return this.editor
          .chain()
          .splitListItem(this.name, startsNewTask ? { checked: false } : {})
          .command(({ tr }) => {
            if (opensLineAbove) {
              const { storedMarks } = tr;
              tr.setNodeAttribute($from.before(-1), 'checked', false).setStoredMarks(storedMarks);
            }
            const { $from: $now } = tr.selection;
            const leavesSublist = $now.depth < $from.depth && $now.depth >= 2;
            if (leavesSublist && isTask($now.node(-2).maybeChild($now.index(-2) - 1)))
              tr.setNodeAttribute($now.before(-1), 'checked', false);
            return true;
          })
          .run();
      },
      Tab: () => moveItems(false),
      'Shift-Tab': () => moveItems(true),
    };
  },
});

export const List = ListNode;
export const ListItem = ListItemNode;
