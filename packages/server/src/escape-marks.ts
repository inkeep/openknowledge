import { Fragment, type Node as PMNode } from '@tiptap/pm/model';

export function withoutEscapeMarks(node: PMNode): PMNode {
  if (node.isText) return node.mark(node.type.schema.marks.escapeMark.removeFromSet(node.marks));
  return node.copy(Fragment.fromArray(node.children.map(withoutEscapeMarks)));
}
