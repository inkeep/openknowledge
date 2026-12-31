import {
  type Command,
  commands as coreCommands,
  type Extensions,
  isNodeActive,
} from '@tiptap/core';
import CodeBlock from '@tiptap/extension-code-block';
import { setBlockType } from '@tiptap/pm/commands';
import type { NodeType } from '@tiptap/pm/model';
import { type Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { MarkdownManager } from '../markdown/index.ts';
import { COMMENT_THREAD_MARK_NAME } from './comment-thread-mark.ts';

function restoreCodeText(
  tr: Transaction,
  selection: Selection,
  stepsBefore: number,
  type: NodeType,
  extensions: Extensions,
): void {
  const before = tr.docs[stepsBefore];
  const start = before?.content.findDiffStart(tr.doc.content);
  const end = before?.content.findDiffEnd(tr.doc.content)?.a;
  if (!before || typeof start !== 'number' || end === undefined) return;
  const from = Math.min(start, end) - 1;
  const to = Math.min(Math.max(start, end) + 1, before.content.size);
  let markdown: MarkdownManager | undefined;
  before.nodesBetween(from, to, (block, blockPos) => {
    if (!block.isTextblock) return;
    block.forEach((child, offset) => {
      if (child.isText || child.type === type.schema.linebreakReplacement) return;
      const pos = blockPos + 1 + offset;
      const at = tr.mapping.slice(stepsBefore).map(pos);
      if (tr.doc.resolve(at).parent.type !== type) return;
      markdown ??= new MarkdownManager({ extensions });
      const text = markdown
        .serialize({
          type: 'doc',
          content: [{ type: 'paragraph', content: [child.mark([]).toJSON()] }],
        })
        .replace(/\n$/, '');
      if (text === '') return;
      tr.insert(at, type.schema.text(text, type.allowedMarks(child.marks)));
      if (selection instanceof TextSelection) {
        const kept = (end: number, now: number) =>
          end < pos + child.nodeSize ? Math.min(now, at + Math.max(0, end - pos - 1)) : now;
        const { anchor, head } = tr.selection;
        tr.setSelection(
          TextSelection.create(tr.doc, kept(selection.anchor, anchor), kept(selection.head, head)),
        );
      }
    });
    return false;
  });
}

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
    const keepingText =
      (join: () => Command): (() => Command) =>
      () =>
      (props) => {
        const { dispatch, tr } = props;
        const { selection } = tr;
        const stepsBefore = tr.mapping.maps.length;
        if (!join()(props)) return false;
        if (dispatch)
          restoreCodeText(tr, selection, stepsBefore, this.type, this.editor.options.extensions);
        return true;
      };
    return {
      ...this.parent?.(),
      joinBackward: keepingText(coreCommands.joinBackward),
      joinForward: keepingText(coreCommands.joinForward),
      joinItemBackward: keepingText(coreCommands.joinItemBackward),
      toggleCodeBlock:
        (attributes) =>
        ({ commands, dispatch, state, tr }) => {
          const { selection } = tr;
          const oldStarts = codeStartsInSelection(tr, this.type);
          const stepsBefore = tr.mapping.maps.length;
          if (
            dispatch &&
            selection.ranges.length > 1 &&
            !isNodeActive(state, this.type, attributes)
          ) {
            if (!setBlockType(this.type, attributes)(state)) commands.clearNodes();
            for (const { $from, $to } of tr.selection.ranges.toSorted(
              (a, b) => b.$from.pos - a.$from.pos,
            )) {
              tr.setBlockType($from.pos, $to.pos, this.type, attributes);
            }
            tr.scrollIntoView();
          } else if (!commands.toggleNode(this.name, 'paragraph', attributes)) return false;
          if (dispatch) {
            restoreCodeText(tr, selection, stepsBefore, this.type, this.editor.options.extensions);
            const moved = tr.mapping.slice(stepsBefore);
            joinNewCodeBlocks(tr, this.type, new Set(oldStarts.map((start) => moved.map(start))));
          }
          return true;
        },
    };
  },
});

export const DocumentCodeBlockFidelity = CodeBlockFidelity.extend({
  marks: COMMENT_THREAD_MARK_NAME,
});
