import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import Collaboration from '@tiptap/extension-collaboration';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { expect, onTestFinished } from 'vitest';
import type * as Y from 'yjs';
import { V1CommentAnchors } from '@/comments/v1-anchor-decorations';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { DocumentEditsContext } from '../document-access';
import { setEditorPath } from '../extensions/doc-context';
import { RedoKeys } from '../extensions/redo-keys';
import { sharedExtensions } from '../extensions/shared';
import { createEditorClipboard } from './editor-clipboard';
import type { LinkToOwnPage } from './handle-paste';

export const markdown = new MarkdownManager({ extensions: coreExtensions });

function ClipboardEditor({
  source,
  documentPath,
  readOnly,
  shared,
  linkToOwnPage,
  onReady,
}: {
  source: string;
  documentPath: string | null;
  readOnly: boolean;
  shared: Y.Doc | undefined;
  linkToOwnPage: LinkToOwnPage | undefined;
  onReady: (editor: Editor) => void;
}) {
  const [clipboard] = useState(() => createEditorClipboard({ linkToOwnPage }));
  const editor = useEditor({
    extensions: [
      ...sharedExtensions,
      V1CommentAnchors,
      ...(shared ? [RedoKeys, Collaboration.configure({ document: shared })] : []),
    ],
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
  {
    readOnly = false,
    shared,
    linkToOwnPage,
  }: { readOnly?: boolean; shared?: Y.Doc; linkToOwnPage?: LinkToOwnPage } = {},
) {
  let mounted: Editor | undefined;
  const render = renderWithPersonalSettings(
    <ClipboardEditor
      source={source}
      documentPath={documentPath}
      readOnly={readOnly}
      shared={shared}
      linkToOwnPage={linkToOwnPage}
      onReady={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => render.unmount());
  await expect.poll(() => mounted?.view.dom.isConnected).toBe(true);
  const editor = mounted;
  if (!editor) throw new Error('The clipboard editor did not mount');
  if (shared) editor.commands.setContent(markdown.parse(source));
  return editor;
}

export function dispatchClipboardEvent(
  editor: Editor,
  kind: 'copy' | 'cut' | 'paste',
  clipboardData: DataTransfer,
) {
  const event = new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true });
  if (event.clipboardData !== clipboardData)
    Object.defineProperty(event, 'clipboardData', { value: clipboardData });
  editor.view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}
