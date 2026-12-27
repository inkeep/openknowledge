import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { XmlElement, XmlFragment } from 'yjs';

function boundFragment(state: EditorState): XmlFragment | null {
  const sync: { type?: unknown } | undefined = ySyncPluginKey.getState(state);
  return sync?.type instanceof XmlFragment ? sync.type : null;
}

function elementsIn(parent: XmlFragment): XmlElement[] {
  return parent.toArray().filter((child) => child instanceof XmlElement);
}

function elementIndexes(node: PmNode): number[] {
  return node.children.flatMap((child, index) => (child.isText ? [] : [index]));
}

export function yElementAtPos(state: EditorState, pos: number): XmlElement | null {
  const fragment = boundFragment(state);
  const node = state.doc.nodeAt(pos);
  if (!fragment || !node) return null;
  const $pos = state.doc.resolve(pos);
  let element: XmlElement | null = null;
  for (let depth = 0; depth <= $pos.depth; depth++) {
    const nth = elementIndexes($pos.node(depth)).indexOf($pos.index(depth));
    if (nth < 0) return null;
    const child = elementsIn(element ?? fragment).at(nth);
    if (!child) return null;
    element = child;
  }
  return element?.nodeName === node.type.name ? element : null;
}

export function posOfYElement(state: EditorState, element: XmlElement): number | null {
  const fragment = boundFragment(state);
  if (!fragment) return null;
  const indexes: number[] = [];
  let current: XmlFragment = element;
  while (current !== fragment) {
    const parent: unknown = current.parent;
    if (!(parent instanceof XmlFragment)) return null;
    const siblings: readonly XmlFragment[] = elementsIn(parent);
    const index = siblings.indexOf(current);
    if (index < 0) return null;
    indexes.unshift(index);
    current = parent;
  }
  let container = state.doc;
  let pos = -1;
  for (const nth of indexes) {
    const index = elementIndexes(container).at(nth);
    if (index === undefined) return null;
    pos += 1;
    for (let i = 0; i < index; i++) pos += container.child(i).nodeSize;
    container = container.child(index);
  }
  return container.type.name === element.nodeName ? pos : null;
}
