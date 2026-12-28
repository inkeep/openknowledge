import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { expect, onTestFinished } from 'vitest';
import { V1CommentAnchors } from '@/comments/v1-anchor-decorations';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { DocumentEditsContext } from '../document-access';
import { setEditorPath } from '../extensions/doc-context';
import { sharedExtensions } from '../extensions/shared';
import { createEditorClipboard } from './editor-clipboard';

export const markdown = new MarkdownManager({ extensions: coreExtensions });

function ClipboardEditor({
  source,
  documentPath,
  readOnly,
  onReady,
}: {
  source: string;
  documentPath: string | null;
  readOnly: boolean;
  onReady: (editor: Editor) => void;
}) {
  const [clipboard] = useState(() => createEditorClipboard({}));
  const editor = useEditor({
    extensions: [...sharedExtensions, V1CommentAnchors],
    immediatelyRender: true,
    editable: !readOnly,
    content: markdown.parse(source),
    editorProps: clipboard.editorProps,
    onBeforeCreate: ({ editor }) => setEditorPath(editor, documentPath),
    onCreate: ({ editor }) => {
      clipboard.attach(editor.view);
      onReady(editor);
    },
  });
  return (
    <CollaborationSessionContext value={null}>
      <DocumentEditsContext value={readOnly ? false : null}>
        <EditorContent editor={editor} />
      </DocumentEditsContext>
    </CollaborationSessionContext>
  );
}

export async function mountClipboardEditor(
  source: string,
  documentPath: string | null = null,
  { readOnly = false } = {},
) {
  let mounted: Editor | undefined;
  const render = renderWithPersonalSettings(
    <ClipboardEditor
      source={source}
      documentPath={documentPath}
      readOnly={readOnly}
      onReady={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => render.unmount());
  await expect.poll(() => mounted?.view.dom.isConnected).toBe(true);
  const editor = mounted;
  if (!editor) throw new Error('The clipboard editor did not mount');
  return editor;
}

export function dispatchClipboardEvent(
  editor: Editor,
  kind: 'copy' | 'cut' | 'paste',
  clipboardData: DataTransfer,
) {
  const event = new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true });
  editor.view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}
