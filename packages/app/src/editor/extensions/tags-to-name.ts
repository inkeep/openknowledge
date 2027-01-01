import type { Node } from '@tiptap/pm/model';

export const tagsToName = new WeakSet<Node>();

export function isTagWithoutName(node: Node | null): node is Node {
  return node?.type.name === 'tag' && node.attrs.value === '';
}
