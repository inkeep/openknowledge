import { type Editor, Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { captureExternalDrop } from '@/components/external-drop-entries';
import { admitAssetUpload, uploadAndInsert } from '../image-upload/index.ts';
import { folderDropMessage } from '../image-upload/upload-failure.ts';
import { messageCopy, toastUploadFailure } from '../image-upload/upload-refusal-copy.ts';
import { positionOutsideSelfClosingComponent } from './self-closing-component-selection';

function insertDroppedFiles(editor: Editor, files: readonly File[], pos: number): void {
  const insertPos = positionOutsideSelfClosingComponent(editor.state.doc, pos);
  const batch = Symbol();
  for (const file of files) {
    uploadAndInsert(file, editor, insertPos, { entry: 'drop', batch });
  }
}

export function takeDroppedFiles(editor: Editor, files: readonly File[], pos: number): void {
  if (admitAssetUpload(editor, files)) insertDroppedFiles(editor, files, pos);
}

export const PageFolderDrop = Extension.create({
  name: 'pageFolderDrop',
  priority: 101,
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey('pageFolderDrop'),
        props: {
          handleDrop(view, event) {
            const transfer = event.dataTransfer;
            if (!transfer) return false;
            const roots = captureExternalDrop(transfer);
            if (!roots.some((root) => root.kind === 'folder')) return false;
            event.preventDefault();
            const files = roots.flatMap((root) => (root.kind === 'file' ? [root.file] : []));
            if (!admitAssetUpload(editor, files)) return true;
            toastUploadFailure(() => messageCopy(folderDropMessage()));
            if (files.length > 0) {
              const dropPos = view.posAtCoords({ left: event.clientX, top: event.clientY });
              insertDroppedFiles(editor, files, dropPos?.pos ?? 0);
            }
            return true;
          },
        },
      }),
    ];
  },
});
