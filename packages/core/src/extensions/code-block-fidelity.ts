import CodeBlock from '@tiptap/extension-code-block';
import type { NodeType } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { COMMENT_THREAD_MARK_NAME } from './comment-thread-mark.ts';

function codeStartsInSelection({ doc, selection }: Transaction, type: NodeType): number[] {
  const starts: number[] = [];
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.type === type) starts.push(pos + 1);
  });
  return starts;
}

function joinNewCodeBlocks(tr: Transaction, type: NodeType, oldStarts: ReadonlySet<number>): void {
  const { from, to } = tr.selection;
  const seams: number[] = [];
  let hasLineBreak = false;
  let endOfLastNew = -1;
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type !== type || oldStarts.has(pos + 1)) return;
    hasLineBreak ||= node.textContent.includes('\n');
    if (pos === endOfLastNew) seams.push(pos);
    endOfLastNew = pos + node.nodeSize;
  });
  const between = tr.doc.type.schema.text(hasLineBreak ? '\n\n' : '\n');
  for (const seam of seams.reverse()) {
    tr.insert(seam - 1, between).join(seam + between.nodeSize);
  }
}

export const CodeBlockFidelity = CodeBlock.extend({
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      fenceDelimiter: { default: '`' },
      fenceLength: { default: 3 },
      meta: { default: null },
      sourceStyle: { default: 'fenced' },
      sourceClosingFenceLength: { default: null, rendered: false },
      sourceUnclosedFence: { default: false, rendered: false },
      sourceFenceIndent: { default: null, rendered: false },
      sourceInfoPadding: { default: null, rendered: false },
      sourceIndents: { default: null, rendered: false },
    };
  },

  addCommands() {
    return {
      ...this.parent?.(),
      toggleCodeBlock:
        (attributes) =>
        ({ commands, dispatch, tr }) => {
          const oldStarts = codeStartsInSelection(tr, this.type);
          const stepsBefore = tr.mapping.maps.length;
          const toggled = commands.toggleNode(this.name, 'paragraph', attributes);
          if (toggled && dispatch) {
            const moved = tr.mapping.slice(stepsBefore);
            joinNewCodeBlocks(tr, this.type, new Set(oldStarts.map((start) => moved.map(start))));
          }
          return toggled;
        },
    };
  },
});

export const DocumentCodeBlockFidelity = CodeBlockFidelity.extend({
  marks: COMMENT_THREAD_MARK_NAME,
});
