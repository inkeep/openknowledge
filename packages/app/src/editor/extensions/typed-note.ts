import { withoutMarkdownComments } from '@inkeep/openknowledge-core/markdown';
import { Extension } from '@tiptap/core';
import { type EditorState, TextSelection } from '@tiptap/pm/state';
import { isInTable } from '@tiptap/pm/tables';
import { undoManagerOf } from '../undo-isolation';
import { getEditorContentMarkdownManager } from '../utils/md-singleton';

const CURSOR = '\uA66E';

const leavesOutCursor = (markdown: string): boolean =>
  !withoutMarkdownComments(markdown).includes(CURSOR);

function wouldPartNote({ selection, schema }: EditorState): boolean {
  if (!(selection instanceof TextSelection)) return false;
  const { $from, $to } = selection;
  const { content, textContent, type } = $from.parent;
  if (type.name !== 'paragraph' || !textContent.includes('%%')) return false;
  if (!$from.sameParent($to)) return false;
  const line = content
    .cut(0, $from.parentOffset)
    .addToEnd(schema.text(CURSOR))
    .append(content.cut($to.parentOffset));
  const markdown = getEditorContentMarkdownManager().serialize({
    type: 'doc',
    content: [type.create(null, line).toJSON()],
  });
  return (
    leavesOutCursor(markdown) &&
    !leavesOutCursor(markdown.replace(CURSOR, `${CURSOR}\n\n${CURSOR}`))
  );
}

export const TypedNotes = Extension.create({
  name: 'typedNotes',

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor: { state, commands } }) => {
        if (isInTable(state) || !wouldPartNote(state)) return false;
        undoManagerOf(state)?.stopCapturing();
        return commands.setHardBreak();
      },
    };
  },
});
