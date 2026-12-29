import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act, within } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { type ComponentType, Fragment, type ReactNode } from 'react';
import { onTestFinished, vi } from 'vitest';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { DocumentEditsContext } from './document-access';
import { EditorContent } from './EditorContent';
import { sharedExtensions } from './extensions/shared';

export function fence(code: string) {
  return ['```mermaid', code, '```'].join('\n');
}

export function hasRenderedLabel(container: ParentNode, label: string): boolean {
  return Array.from(container.querySelectorAll('svg foreignObject, svg text')).some(
    (node) => node.textContent?.trim() === label,
  );
}

export function observeDiagramBounds(visit: (drawing: SVGSVGElement) => void) {
  const restore = new Map<Document, () => void>();

  function observeDocument(owner: Document) {
    const view = owner.defaultView;
    if (view === null || restore.has(owner)) return;

    const prototype = view.SVGGraphicsElement.prototype;
    const original = prototype.getBBox;
    const probe = vi.spyOn(prototype, 'getBBox').mockImplementation(function (
      this: SVGGraphicsElement,
      ...options
    ) {
      const drawing = this.closest('svg');
      if (drawing?.isConnected) visit(drawing);
      return original.apply(this, options);
    });
    restore.set(owner, () => probe.mockRestore());
  }

  const frames = new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (node instanceof HTMLIFrameElement && node.contentDocument) {
          observeDocument(node.contentDocument);
        }
      }
    }
  });
  onTestFinished(() => {
    frames.disconnect();
    for (const restoreBounds of restore.values()) restoreBounds();
  });
  observeDocument(document);
  frames.observe(document.body, { childList: true, subtree: true });
}

export async function renderDiagramPage(
  markdown: string,
  layout?: string,
  Tab: ComponentType<{ children: ReactNode }> = Fragment,
  canEdit = true,
) {
  const editor = new Editor({
    editable: canEdit,
    extensions: sharedExtensions,
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(markdown),
  });
  onTestFinished(() => editor.destroy());
  const view = renderWithPersonalSettings(
    <Tab>
      <section aria-label="Survey page" style={{ height: 320, overflow: 'auto' }}>
        {layout && <style>{layout}</style>}
        <DocumentEditsContext value={canEdit}>
          <EditorContent editor={editor} />
        </DocumentEditsContext>
      </section>
    </Tab>,
  );
  onTestFinished(() => view.unmount());
  await act(() => Promise.resolve());
  if (!editor.view.dom.querySelector('[data-component-type="mermaid"]')) {
    throw new Error('The editor did not mount a Mermaid fence');
  }
  return { editor, viewport: within(view.container).getByRole('region', { name: 'Survey page' }) };
}
