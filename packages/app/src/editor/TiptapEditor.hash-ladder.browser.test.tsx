import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { OUTLINE_NAV_EVENT } from '@/components/OutlinePanel';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { pushRoute } from '@/lib/app-route';
import { hashFromDocPath, pushHashWithoutNavigation } from '@/lib/doc-hash';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { REPEAT_ANCHOR_NAV_EVENT } from './anchor-navigation-event';
import { sharedExtensions } from './extensions/shared';
import { twoFrames } from './extensions/table-editor.test-helper';

const originalUrl = window.location.href;
const DOC_NAME = 'hash-ladder-doc';
const DOC_PATH = storedDocumentPath('hash-ladder-doc.md');
const HANGUL_HEADING = '한국어';
const SETTLES = { timeout: 10_000 };

interface MountedEditor {
  editor: Editor;
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: HocuspocusProvider;
}
let editorEntry: MountedEditor | null = null;

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
expectPageListDoublesToConform('usePageList', 'useOptionalPageList');

vi.mock('./DocumentContext', () => ({
  useOptionalDocumentContext: () => null,
  useDocumentContext: () => ({
    principal: null,
    activePath: DOC_NAME,
    recycleDocument: () => {},
    openTarget: () => {},
  }),
}));
let mounted: Promise<MountedEditor>;
vi.mock('./mount-promise', () => ({
  mountTiptapEditorPromise: () => mounted,
}));

const { TiptapEditor } = await import('./TiptapEditor');

function makeProvider(ydoc: Y.Doc): HocuspocusProvider {
  return {
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: DOC_NAME },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

describe('TiptapEditor deep-link hash ladder', () => {
  let host: HTMLElement;
  let portalTarget: HTMLElement;
  let scrollIntoView: MockInstance<Element['scrollIntoView']>;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    portalTarget = document.createElement('div');
    document.body.appendChild(portalTarget);

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('source');
    ytext.insert(0, `# Target Heading\n\nbody\n\n# ${HANGUL_HEADING}\n\nmore`);
    const editor = new Editor({
      element: host,
      extensions: sharedExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'heading',
            attrs: { level: 1 },
            content: [{ type: 'text', text: 'Target Heading' }],
          },
          { type: 'paragraph', content: [{ type: 'text', text: 'body' }] },
          {
            type: 'heading',
            attrs: { level: 1 },
            content: [{ type: 'text', text: HANGUL_HEADING }],
          },
          { type: 'paragraph', content: [{ type: 'text', text: 'more' }] },
        ],
      },
    });
    editorEntry = { editor, ydoc, ytext, provider: makeProvider(ydoc) };
    mounted = Promise.resolve(editorEntry);

    scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    window.history.replaceState(null, '', `#/${DOC_NAME}#target-heading`);
  });

  afterEach(() => {
    cleanup();
    editorEntry?.editor.destroy();
    editorEntry?.provider.awareness?.destroy();
    editorEntry?.ydoc.destroy();
    editorEntry = null;
    host.remove();
    portalTarget.remove();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', originalUrl);
  });

  function tree(isSourceMode: boolean) {
    const entry = editorEntry;
    if (!entry) throw new Error('editor entry not prepared');
    return (
      <Suspense fallback={null}>
        <TiptapEditor
          provider={entry.provider}
          isSourceMode={isSourceMode}
          portalTarget={portalTarget}
        />
      </Suspense>
    );
  }

  async function renderEditor(
    isSourceMode: boolean,
  ): Promise<ReturnType<typeof render> | undefined> {
    let result: ReturnType<typeof render> | undefined;
    await act(async () => {
      result = render(tree(isSourceMode));
    });
    return result;
  }

  function headingById(id: string): HTMLElement {
    const heading = editorEntry?.editor.view.dom.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (!heading) throw new Error(`no heading rendered with id ${id}`);
    return heading;
  }

  async function openLongPage(html: string): Promise<void> {
    window.history.replaceState(null, '', `#/${DOC_NAME}`);
    portalTarget.dataset.testid = 'editor-scroll-container';
    portalTarget.tabIndex = -1;
    portalTarget.style.cssText = 'height: 180px; width: 640px; overflow: auto';
    editorEntry?.editor.commands.setContent(html);
    await renderEditor(false);
    await document.fonts.ready;
  }

  const paragraphs = '<p>Plant the seeds.</p>'.repeat(30);
  const belowPaneTop = (id: string) =>
    Math.round(
      headingById(id).getBoundingClientRect().top - portalTarget.getBoundingClientRect().top,
    ) + 0;

  test('Back returns to a heading after a jump to the next, then to the passage before the first jump', async () => {
    await openLongPage(`${paragraphs}<h1>Garden</h1>${paragraphs}<h1>Harvest</h1>${paragraphs}`);
    portalTarget.scrollTop = 123;

    pushRoute(`#/${DOC_NAME}#garden`);
    await expect.poll(() => belowPaneTop('garden'), SETTLES).toBe(0);
    await userEvent.wheel(portalTarget, { delta: { y: 90 } });
    await expect.poll(() => belowPaneTop('garden'), SETTLES).toBeLessThan(0);
    pushRoute(`#/${DOC_NAME}#harvest`);
    await expect.poll(() => belowPaneTop('harvest'), SETTLES).toBe(0);
    await twoFrames();

    window.history.back();
    await expect.poll(() => belowPaneTop('garden'), SETTLES).toBe(0);
    editorEntry?.editor.view.focus();
    window.history.back();
    await expect.poll(() => portalTarget.scrollTop, SETTLES).toBe(123);
    expect(document.activeElement).toBe(portalTarget);

    const end = editorEntry?.editor.state.doc.content.size ?? 0;
    editorEntry?.editor.commands.insertContentAt(end, '<p>A colleague adds this.</p>');
    expect(portalTarget.textContent).toContain('A colleague adds this.');
    expect(portalTarget.scrollTop).toBe(123);

    window.history.forward();
    await expect.poll(() => belowPaneTop('garden'), SETTLES).toBe(0);
  });

  test('Back goes to the end of a page that has become shorter than the passage', async () => {
    await openLongPage(`<h1>Garden</h1>${paragraphs}${paragraphs}`);
    portalTarget.scrollTop = portalTarget.scrollHeight;
    const passage = portalTarget.scrollTop;
    pushRoute(`#/${DOC_NAME}#garden`);
    await expect.poll(() => belowPaneTop('garden'), SETTLES).toBe(0);

    editorEntry?.editor.commands.setContent(`<h1>Garden</h1>${paragraphs}`);
    const end = () => portalTarget.scrollHeight - portalTarget.clientHeight;
    expect(end()).toBeLessThan(passage);
    window.history.back();
    await expect.poll(() => portalTarget.scrollTop, SETTLES).toBeGreaterThan(0);
    await expect.poll(() => end() - portalTarget.scrollTop, SETTLES).toBeLessThanOrEqual(1);
  });

  test('scrolls the hash anchor into view in visual mode', async () => {
    await renderEditor(false);
    expect(scrollIntoView.mock.contexts).toContain(headingById('target-heading'));
  });

  test('waits in source mode and picks the hash up on the flip back out of it', async () => {
    const result = await renderEditor(true);
    expect(scrollIntoView).not.toHaveBeenCalled();

    await act(async () => {
      result?.rerender(tree(false));
    });

    expect(scrollIntoView).toHaveBeenCalled();
  });

  test('an explicit outline URL is handled by the ordinal writer, not retried by the anchor ladder', async () => {
    window.history.replaceState(null, '', hashFromDocPath(DOC_PATH));
    await renderEditor(false);
    scrollIntoView.mockClear();
    await act(async () => {
      pushHashWithoutNavigation(hashFromDocPath(DOC_PATH, 'target-heading'), 'permanent');
      window.dispatchEvent(
        new CustomEvent(OUTLINE_NAV_EVENT, {
          detail: {
            documentPath: DOC_NAME,
            index: 0,
            slug: 'target-heading',
            occurrence: 0,
            mode: 'wysiwyg',
          },
        }),
      );
    });
    const ordinalCalls = scrollIntoView.mock.calls.length;
    expect(ordinalCalls).toBe(1);
    await act(async () => {
      editorEntry?.editor.commands.setTextSelection(1);
    });
    expect(scrollIntoView.mock.calls.length).toBe(ordinalCalls);
  });

  test('a decomposed-jamo hash anchor scrolls the heading whose id is composed', async () => {
    const composed = HANGUL_HEADING.normalize('NFC');
    const decomposed = HANGUL_HEADING.normalize('NFD');
    expect(decomposed).not.toBe(composed);
    window.history.replaceState(null, '', hashFromDocPath(DOC_PATH, decomposed));

    await renderEditor(false);

    expect(scrollIntoView.mock.contexts).toContain(headingById(composed));
    expect(scrollIntoView.mock.contexts).not.toContain(headingById('target-heading'));
  });

  test('a link to the second of two headings with one name scrolls to the second', async () => {
    const editor = editorEntry?.editor;
    editor?.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'heading',
      attrs: { level: 1 },
      content: [{ type: 'text', text: 'Target Heading' }],
    });
    window.history.replaceState(null, '', hashFromDocPath(DOC_PATH, 'target-heading-1'));

    await renderEditor(false);

    const headings = [...(editor?.view.dom.querySelectorAll('h1') ?? [])];
    expect(headings.map((heading) => heading.textContent)).toEqual([
      'Target Heading',
      HANGUL_HEADING,
      'Target Heading',
    ]);
    expect(scrollIntoView.mock.contexts).toEqual([headings[2]]);
  });

  test('the repeat-anchor event scrolls the heading the hash already names again', async () => {
    await renderEditor(false);
    const heading = headingById('target-heading');
    expect(scrollIntoView.mock.contexts).toContain(heading);
    scrollIntoView.mockClear();

    act(() => {
      window.dispatchEvent(new Event(REPEAT_ANCHOR_NAV_EVENT));
    });

    expect(scrollIntoView.mock.contexts).toEqual([heading]);
  });
});
