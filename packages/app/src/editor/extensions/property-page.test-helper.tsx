import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { type ReactNode, useState } from 'react';
import { expect, onTestFinished, vi } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { ParkingActivity } from '@/lib/activity-park';
import { composeAndWriteRawBody, replaceRawBody } from '../../../../server/src/bridge-intake.ts';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { registerEditor, unregisterEditor } from '../active-editor';
import { createEditorClipboard } from '../clipboard/editor-clipboard';
import { EditorDocumentActivityProvider } from '../document-activity-context';
import { EditorContent } from '../EditorContent';
import { applyRemoteChange, buildSeededPatternDProvider } from '../pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from '../TiptapEditor';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { setEditorPath } from './doc-context';

export interface PropertyPage {
  readonly editor: Editor;
  readonly saved: () => string;
  readonly otherWriter: (markdown: string) => void;
}

export function openPropertyPage(
  documentPath: string,
  markdown: string,
  around: (editorContent: ReactNode) => ReactNode = (editorContent) => editorContent,
): PropertyPage {
  const resolver = { resolveEmbed: () => null, sourcePath: documentPath };
  const shared = buildSeededPatternDProvider('property-page', (doc) =>
    replaceRawBody(doc, markdown, resolver),
  );
  shared.provider.configuration.name = documentPath;
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: shared.provider,
      clipboard: createEditorClipboard({}),
      ctorStart: 0,
    }),
  );
  editor.mount(document.createElement('div'));
  const { schema } = editor;
  setEditorPath(editor, documentPath);
  registerEditor(documentPath, editor);
  onTestFinished(() => {
    unregisterEditor(documentPath, editor);
    editor.destroy();
    shared.cleanup();
  });
  renderWithI18n(
    <>
      {around(<EditorContent editor={editor} />)}
      <BaseToaster />
    </>,
  );
  return {
    editor,
    saved: () =>
      getSharedMarkdownManager().serialize(
        yXmlFragmentToProseMirrorRootNode(shared.fragment, schema).toJSON(),
      ),
    otherWriter: (next) =>
      applyRemoteChange(shared.ydoc, (remote) =>
        composeAndWriteRawBody(remote, next, 'agent', resolver),
      ),
  };
}

export function pageTab(documentPath: string) {
  let setShown: (shown: boolean) => void = () => {};
  let setFocused: (focused: boolean) => void = () => {};
  function PageTab({ children }: { children: ReactNode }) {
    const [shown, set] = useState(true);
    const [focused, focus] = useState(true);
    setShown = set;
    setFocused = focus;
    return (
      <ParkingActivity visible={shown}>
        <EditorDocumentActivityProvider active={shown && focused} documentPath={documentPath}>
          {children}
        </EditorDocumentActivityProvider>
      </ParkingActivity>
    );
  }
  return {
    PageTab,
    focusOtherPane: () => act(() => setFocused(false)),
    leave: () => act(() => setShown(false)),
    comeBack: () => act(() => setShown(true)),
  };
}

export const propertiesPanel = (): Locator => page.getByRole('dialog', { name: / Properties$/ });

export async function openProperties(name: string): Promise<Locator> {
  const gear = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>(
      `.ProseMirror [data-component-name="${name}"] [data-jsx-gear]`,
    );
    if (found === null) throw new Error(`the page shows no ${name}`);
    return found;
  });
  act(() => gear.click());
  const panel = propertiesPanel();
  await expect.element(panel).toBeVisible();
  return panel;
}
