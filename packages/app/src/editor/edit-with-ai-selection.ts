import { Slice } from '@tiptap/pm/model';
import { CellSelection } from '@tiptap/pm/tables';
import type { Editor } from '@tiptap/react';
import { sliceToDocJson, wrapAsTableFragment } from './clipboard/serialize.ts';
import { getSharedMarkdownManager } from './utils/md-singleton.ts';

export function serializeWysiwygSelection(editor: Editor): string {
  const { selection, schema } = editor.state;
  const slice = selection.content();
  const selected =
    selection instanceof CellSelection
      ? new Slice(wrapAsTableFragment(slice.content, schema), 0, 0)
      : slice;
  return getSharedMarkdownManager().serialize(sliceToDocJson(selected, schema)).trim();
}
