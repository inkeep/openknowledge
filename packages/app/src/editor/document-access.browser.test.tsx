import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { type Editor, getSchema, type NodeViewProps } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { pressBeside } from '@/components/ui/press-beside.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from '@/lib/brain-role-principal.test-helper';
import { toast } from '@/lib/toast';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { dragPointer } from '../../tests/foundation/native-pointer.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { getEditorForDoc } from './active-editor';
import { EDITOR_BUBBLE_MENU_KEY } from './bubble-menu/bubble-menu-key';

const poolEntries: unknown[] = [];
const codeEditorLoad = vi.hoisted(() => ({ current: Promise.withResolvers<void>() }));

vi.mock('./extensions/RawMdxFallbackCMView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./extensions/RawMdxFallbackCMView')>();
  const { createElement, use } = await import('react');
  return {
    ...actual,
    RawMdxFallbackView: (props: NodeViewProps) => {
      use(codeEditorLoad.current.promise);
      return createElement(actual.RawMdxFallbackView, props);
    },
  };
});

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => pageListDouble(),
}));
vi.mock(import('@/lib/brain-listing'), () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));
vi.mock('@/components/ExcalidrawDocEditor', () => ({
  ExcalidrawDocEditor: () => <div data-testid="drawing-editor" />,
}));
vi.mock('@/components/DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { EditorActivityPool } = await import('@/components/EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { PropertyProvider } = await import('@/components/PropertyContext');
const { markReadOnlyDocumentProvider } = await import('./read-only-document');
const { __resetCacheForTests } = await import('./editor-cache');
const { setCommentsAvailable, __resetCommentsAvailabilityForTests } = await import(
  '@/comments/provider'
);
const { emitStartComment } = await import('@/comments/thread-bus');
const { sharedExtensions } = await import('./extensions/shared');

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const PAGE = 'handbook/notes';
const TEXT_FILE = 'handbook/config.json';
const DRAWING = 'handbook/board.excalidraw';
const DIAGRAM = 'handbook/flow.mmd';
const DIAGRAM_SOURCE = 'graph TD\n  A[Start] --> B[Finish]\n';
const FRONTMATTER = '---\nowner: Dana\n---\n';
const BODY = 'Shared notes for the team';
const realFetch = globalThis.fetch;
const created: Y.Doc[] = [];

type ClientState = 'file view' | 'Project Viewer' | 'Project Editor';

const FILE_ACCESS: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: BRAIN_ID,
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath(PAGE),
  documentPath: PAGE,
  docExt: '.md',
  principalId: 'principal-reader',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function enter(state: ClientState) {
  if (state === 'file view') return;
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor(state === 'Project Viewer' ? 'viewer' : 'editor'));
}

function workspaceBecomesReadOnly() {
  bindBrowserBrainPrincipal(brainPrincipalInReadOnlyWorkspace('editor', 'principal-editor'));
}

function workspaceBecomesEditable() {
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
}

function pageDocument(): Y.Doc {
  const document = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(BODY)]);
  document.getXmlFragment('default').insert(0, [paragraph]);
  document.getText('source').insert(0, `${BODY}\n`);
  return document;
}

function pageWithBlocksDocument(markdown: string): Y.Doc {
  const document = new Y.Doc();
  const json = new MarkdownManager({
    extensions: sharedExtensions,
    unknownComponents: 'source',
  }).parse(markdown);
  prosemirrorJSONToYXmlFragment(
    getSchema(sharedExtensions),
    json,
    document.getXmlFragment('default'),
  );
  document.getText('source').insert(0, markdown);
  return document;
}

function pageWithPropertiesDocument(): Y.Doc {
  const document = pageDocument();
  document.getText('source').insert(0, FRONTMATTER);
  return document;
}

function drawingDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, '{"type":"excalidraw","elements":[]}\n');
  return document;
}

function textDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, '{"team":"handbook"}\n');
  return document;
}

function openEntry(state: ClientState, documentPath: string, document: Y.Doc) {
  created.push(document);
  const provider = {
    document,
    awareness: new Awareness(document),
    configuration: { name: documentPath },
    on: () => {},
    off: () => {},
  };
  if (state === 'file view') markReadOnlyDocumentProvider(provider as never);
  poolEntries.push({
    documentPath,
    provider,
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  });
  return provider;
}

async function mount(
  state: ClientState,
  documentPath: string,
  isSourceMode = false,
  { settings = {}, inPane = false }: { settings?: StoredValues; inPane?: boolean } = {},
) {
  const pool = (
    <EditorActivityPool
      activePath={documentPath}
      focusedPath={documentPath}
      isSourceMode={isSourceMode}
      onRecycle={() => {}}
    />
  );
  await act(async () => {
    renderWithPersonalSettings(
      <FileAccessContext value={state === 'file view' ? FILE_ACCESS : null}>
        <PropertyProvider>
          <ConflictsProvider>
            {inPane ? <section data-editor-pane-id="pane">{pool}</section> : pool}
          </ConflictsProvider>
        </PropertyProvider>
      </FileAccessContext>,
      settings,
    );
  });
}

async function openPage(state: ClientState) {
  enter(state);
  const document = pageDocument();
  const provider = openEntry(state, PAGE, document);
  await mount(state, PAGE);
  const editor = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.ProseMirror');
    expect(element?.textContent).toContain(BODY);
    return element as HTMLElement;
  });
  return { document, editor, provider };
}

function pageText(document: Y.Doc): string {
  return document.getXmlFragment('default').toString();
}

function pasteEvent(data: DataTransfer): ClipboardEvent {
  return new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
}

async function selectBody(editor: HTMLElement) {
  await userEvent.tripleClick(editor.querySelector('p') as HTMLElement);
  await waitFor(() => expect(window.getSelection()?.toString()).toContain(BODY));
}

function bubbleMenu(): Element | null {
  return window.document.querySelector('[data-testid="bubble-menu-bar"]');
}

function mountedEditor(): Editor {
  const mounted = getEditorForDoc(PAGE);
  if (mounted === null) throw new Error('The page has no mounted editor.');
  return mounted;
}

function anotherPersonAdds(document: Y.Doc, text: string, origin?: unknown): Y.Doc {
  const remote = new Y.Doc();
  created.push(remote);
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  remote.getXmlFragment('default').insert(1, [paragraph]);
  Y.applyUpdate(document, Y.encodeStateAsUpdate(remote), origin);
  return remote;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

afterEach(() => {
  cleanup();
  for (const bubble of window.document.querySelectorAll('[data-testid="bubble-menu-bar"]'))
    bubble.remove();
  __resetCacheForTests();
  __resetCommentsAvailabilityForTests();
  setBrowserBrainId(null);
  for (const document of created) document.destroy();
  created.length = 0;
  poolEntries.length = 0;
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function stubConflicts() {
  globalThis.fetch = (() => Promise.resolve(Response.json({ conflicts: [] }))) as typeof fetch;
}

const VIEWER_AND_EDITOR = [
  { state: 'Project Viewer', edits: false },
  { state: 'Project Editor', edits: true },
] as const satisfies readonly { state: ClientState; edits: boolean }[];

test.each([{ state: 'file view', edits: false }, ...VIEWER_AND_EDITOR] as const)(
  'a page opened in the $state takes typing, pasted text, comments and formatting: $edits',
  async ({ state, edits }) => {
    stubConflicts();
    const notices = vi.spyOn(toast, 'show');
    const { document, editor } = await openPage(state);
    expect(editor.getAttribute('contenteditable')).toBe(String(edits));
    expect(editor.getAttribute('aria-readonly')).toBe(String(!edits));

    await userEvent.click(editor);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} typed here');
    const text = new DataTransfer();
    text.setData('text/plain', ' pasted words');
    editor.dispatchEvent(pasteEvent(text));
    if (edits) {
      await waitFor(() => expect(pageText(document)).toContain('typed here pasted words'));
    } else {
      const image = new DataTransfer();
      image.items.add(
        new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' }),
      );
      editor.dispatchEvent(pasteEvent(image));
      await nextFrame();
      expect(pageText(document)).toBe(`<paragraph>${BODY}</paragraph>`);
      expect(editor.textContent).toBe(BODY);
      expect(notices).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
    }

    await selectBody(editor);
    const { view } = mountedEditor();
    act(() => view.dispatch(view.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'show')));
    expect(bubbleMenu() !== null).toBe(edits);

    act(() => setCommentsAvailable(true));
    act(() => emitStartComment(mountedEditor()));
    if (edits) expect(await screen.findByRole('textbox', { name: 'Add a comment' })).toBeTruthy();
    else {
      await nextFrame();
      expect(screen.queryByRole('textbox', { name: 'Add a comment' })).toBeNull();
    }
  },
);

async function openFile(
  state: ClientState,
  documentPath: string,
  document: Y.Doc,
  isSourceMode = false,
) {
  stubConflicts();
  enter(state);
  openEntry(state, documentPath, document);
  await mount(state, documentPath, isSourceMode);
}

async function sourceContent(text: string): Promise<HTMLElement> {
  return waitFor(
    () => {
      const element = window.document.querySelector<HTMLElement>('.cm-content');
      expect(element?.textContent).toContain(text);
      return element as HTMLElement;
    },
    { timeout: 15_000 },
  );
}

describe.each(VIEWER_AND_EDITOR)('a text file opened in the $state', ({ state, edits }) => {
  test(`opens in its text editor, which ${edits ? 'takes' : 'does not take'} typing`, async () => {
    const document = textDocument();
    await openFile(state, TEXT_FILE, document);
    const content = await sourceContent('handbook');
    expect(window.document.querySelector('[data-text-doc-editor]')).not.toBeNull();
    expect(content.getAttribute('contenteditable')).toBe(String(edits));
    await userEvent.click(content);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}typed');
    if (edits) {
      await waitFor(() => expect(document.getText('source').toString()).toContain('typed'));
      act(() => workspaceBecomesReadOnly());
      await waitFor(() =>
        expect(window.document.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe(
          'false',
        ),
      );
    } else {
      await nextFrame();
      expect(document.getText('source').toString()).not.toContain('typed');
      expect(content.textContent).not.toContain('typed');
      document.getText('source').insert(0, 'from a peer ');
      await waitFor(() => expect(content.textContent).toContain('from a peer'));
    }
  });
});

test('a drawing opens in the drawing editor', async () => {
  await openFile('Project Editor', DRAWING, drawingDocument());
  expect(await screen.findByTestId('drawing-editor')).toBeTruthy();
  expect(window.document.querySelector('.cm-content')).toBeNull();
});

function diagramDocument(): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, DIAGRAM_SOURCE);
  return document;
}

async function diagramNode(label: string): Promise<Element> {
  return waitFor(
    () => {
      const node = [
        ...window.document.querySelectorAll('[data-mermaid-doc-editor] [data-mw-entity]'),
      ].find((element) => element.textContent?.includes(label));
      expect(node).toBeDefined();
      return node as Element;
    },
    { timeout: 15_000 },
  );
}

function labelEditor(): HTMLElement | null {
  return window.document.querySelector<HTMLElement>(
    '[data-mermaid-doc-editor] [contenteditable="true"]',
  );
}

test.each(VIEWER_AND_EDITOR)(
  'a Mermaid diagram opened in the $state shows the drawing and takes a label edit: $edits',
  async ({ state, edits }) => {
    const document = diagramDocument();
    await openFile(state, DIAGRAM, document);
    expect(window.document.querySelector('.cm-content')).toBeNull();
    await userEvent.dblClick(await diagramNode('Start'));
    if (edits) {
      await waitFor(() => expect(labelEditor()).not.toBeNull());
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Begin{Enter}');
      await waitFor(() => expect(document.getText('source').toString()).toContain('Begin'));
      return;
    }
    await nextFrame();
    expect(labelEditor()).toBeNull();
    await userEvent.keyboard('Begin{Enter}');
    await nextFrame();
    expect(document.getText('source').toString()).toBe(DIAGRAM_SOURCE);
    document.getText('source').insert(DIAGRAM_SOURCE.length, '  B --> C[Shipped]\n');
    expect(await diagramNode('Shipped')).toBeTruthy();
  },
);

async function openPageWithProperties(state: ClientState) {
  stubConflicts();
  setCommentsAvailable(true);
  enter(state);
  const document = pageWithPropertiesDocument();
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  const owner = await screen.findByRole('textbox', { name: 'owner value' });
  return { document, owner: owner as HTMLTextAreaElement };
}

function editByAnotherPerson(document: Y.Doc, from: string, to: string) {
  const remote = new Y.Doc();
  created.push(remote);
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
  const source = remote.getText('source');
  const at = source.toString().indexOf(from);
  remote.transact(() => {
    source.delete(at, from.length);
    source.insert(at, to);
  });
  Y.applyUpdate(document, Y.encodeStateAsUpdate(remote), { savedCopy: true });
}

async function openPageWithDiagram(state: ClientState, source: string): Promise<Y.Doc> {
  enter(state);
  const document = pageWithBlocksDocument(`${BODY}\n\n\`\`\`mermaid\n${source}\`\`\`\n`);
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  return document;
}

function diagramChart(document: Y.Doc): string {
  const block = document
    .getXmlFragment('default')
    .toArray()
    .find((child) => child instanceof Y.XmlElement && child.nodeName === 'jsxComponent');
  const props = block instanceof Y.XmlElement ? block.getAttribute('props') : undefined;
  return (props as { chart?: string } | undefined)?.chart ?? '';
}

function inFullscreen(selector: string): Element[] {
  return [...window.document.querySelectorAll(`[role="dialog"] ${selector}`)];
}

async function openFullScreenNode(state: ClientState, label: string, source = DIAGRAM_SOURCE) {
  const document = await openPageWithDiagram(state, source);
  expect(diagramChart(document)).toBe(source.trimEnd());
  const controls = await screen.findByRole(
    'toolbar',
    { name: 'Mermaid diagram controls' },
    { timeout: 15_000 },
  );
  await userEvent.click(within(controls).getByRole('button', { name: 'Expand diagram' }));
  const node = await waitFor(
    () => {
      const found = inFullscreen('[data-mw-entity]').find((element) =>
        element.textContent?.includes(label),
      );
      expect(found).toBeDefined();
      return found as Element;
    },
    { timeout: 15_000 },
  );
  return { document, node, fullscreen: screen.getByRole('dialog', { name: 'Mermaid diagram' }) };
}

async function escapeFromNode(node: Element, fullscreen: Element) {
  await userEvent.click(node);
  await waitFor(() => expect(fullscreen.contains(window.document.activeElement)).toBe(true));
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Mermaid diagram' })).toBeNull());
}

function removeFocusedElementsWithoutBlurAsFirefoxDoes(dialog: Element) {
  const listeners = new AbortController();
  onTestFinished(() => listeners.abort());
  window.addEventListener(
    'blur',
    (event) => {
      if (!dialog.hasAttribute('data-open')) event.stopImmediatePropagation();
    },
    { capture: true, signal: listeners.signal },
  );
}

test('a press beside the fullscreen view of a Mermaid block saves the label being edited', async () => {
  const { document, node, fullscreen } = await openFullScreenNode(
    'Project Editor',
    'Ada',
    'sequenceDiagram\n  participant Ada\n  participant Bo\n  Ada->>Bo: Hello\n',
  );
  removeFocusedElementsWithoutBlurAsFirefoxDoes(fullscreen);
  await userEvent.dblClick(node);
  await waitFor(() => expect(inFullscreen('[contenteditable="true"]')).not.toHaveLength(0));
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Grace');
  await pressBeside('dialog-overlay');
  await waitFor(() => expect(fullscreen.isConnected).toBe(false));
  expect(diagramChart(document)).toContain('Grace');
});

test('the fullscreen view of a Mermaid block takes a label edit from a Project Editor', async () => {
  const { document, node, fullscreen } = await openFullScreenNode('Project Editor', 'Start');
  expect(within(fullscreen).queryByText('View only')).toBeNull();
  await userEvent.dblClick(node);
  await waitFor(() => expect(inFullscreen('[contenteditable="true"]')).not.toHaveLength(0));
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(inFullscreen('[contenteditable="true"]')).toHaveLength(0));
  expect(fullscreen.isConnected).toBe(true);
  expect(fullscreen).toHaveAttribute('data-open');
  expect(diagramChart(document)).toBe(DIAGRAM_SOURCE.trimEnd());

  await userEvent.dblClick(node);
  await waitFor(() => expect(inFullscreen('[contenteditable="true"]')).not.toHaveLength(0));
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}Begin{Enter}');
  await waitFor(() => expect(diagramChart(document)).toContain('A[Begin]'));
});

test('the fullscreen view of a Mermaid block is view only for a Project Viewer, and Escape closes it', async () => {
  const { document, node, fullscreen } = await openFullScreenNode('Project Viewer', 'Start');
  expect(within(fullscreen).getByText('View only')).toBeTruthy();
  await userEvent.dblClick(node);
  await nextFrame();
  expect(inFullscreen('[contenteditable="true"]')).toHaveLength(0);
  await userEvent.keyboard('Begin{Enter}');
  await nextFrame();
  expect(diagramChart(document)).toBe(DIAGRAM_SOURCE.trimEnd());
  await escapeFromNode(node, fullscreen);
});

test('Escape closes the fullscreen view of a Mermaid block after a node is selected', async () => {
  const { node, fullscreen } = await openFullScreenNode('Project Editor', 'Start');
  await escapeFromNode(node, fullscreen);
});

describe.each(VIEWER_AND_EDITOR)(
  'properties of a page opened in the $state',
  ({ state, edits }) => {
    test(
      edits ? 'show edit controls and take an edit' : 'show live values with no edit controls',
      async () => {
        const { document, owner } = await openPageWithProperties(state);
        const panel = screen.getByTestId('property-panel');
        expect(owner.value).toBe('Dana');
        const controls = [
          'add-property-trigger',
          'property-remove-button',
          'property-drag-handle',
          'property-comment-button',
        ].map((testId) => panel.querySelector(`[data-testid="${testId}"]`) !== null);
        expect(controls).toEqual([edits, edits, edits, edits]);
        expect(panel.querySelector('[data-testid="type-icon-button"]') !== null).toBe(edits);
        expect(owner.readOnly).toBe(!edits);
        await userEvent.click(owner);
        await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}son{Enter}');
        if (edits) {
          await waitFor(() => expect(document.getText('source').toString()).toContain('Danason'));
          return;
        }
        await nextFrame();
        expect(document.getText('source').toString()).toContain('owner: Dana\n');
        editByAnotherPerson(document, 'Dana', 'Ravi');
        await waitFor(() => expect(owner.value).toBe('Ravi'));
      },
    );
  },
);

test('a file view shows live edits and refuses every change made in it', async () => {
  stubConflicts();
  const { document, editor, provider } = await openPage('file view');
  act(() => mountedEditor().commands.insertContent('refused before'));
  const remote = anotherPersonAdds(document, 'Added by the owner', provider);
  await waitFor(() => expect(editor.textContent).toContain('Added by the owner'));
  act(() => mountedEditor().commands.insertContent('refused after'));

  expect(editor.textContent).toContain(BODY);
  expect(editor.textContent).not.toContain('refused');
  expect(pageText(document)).toBe(pageText(remote));
});

test('an open page follows brain permission changes in place, and still shows what others write', async () => {
  stubConflicts();
  const { document, editor } = await openPage('Project Editor');
  const mounted = mountedEditor();
  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('false'));
  expect(editor.getAttribute('aria-readonly')).toBe('true');
  await userEvent.click(editor);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} refused');
  act(() => mounted.commands.insertContent('refused command'));
  anotherPersonAdds(document, 'An authorized peer edit');
  await waitFor(() => expect(editor.textContent).toContain('An authorized peer edit'));
  expect(pageText(document)).not.toContain('refused');

  act(() => workspaceBecomesEditable());
  await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('true'));
  expect(getEditorForDoc(PAGE)).toBe(mounted);
  await userEvent.click(editor);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} restored');
  await waitFor(() => expect(pageText(document)).toContain('restored'));
});

async function openPageWithBlocks(
  markdown: string,
  state: ClientState = 'Project Editor',
): Promise<Y.Doc> {
  enter(state);
  const document = pageWithBlocksDocument(`${BODY}\n\n${markdown}\n`);
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  return document;
}

test("an open page's Embed resize handles and block controls follow brain permission changes without remounting", async () => {
  await openPageWithBlocks('<Embed src="http://127.0.0.1:9/embed" />');
  const embed = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.ok-embed');
    expect(element).not.toBeNull();
    return element as HTMLElement;
  });
  const resizeHandles = () => embed.querySelectorAll('[aria-label^="Resize"]').length;
  const block = embed.closest<HTMLElement>('[data-component-name]');
  const embedGear = () => block?.querySelector('[data-jsx-gear]');
  expect(resizeHandles()).toBeGreaterThan(0);
  expect(embedGear()).not.toBeNull();
  expect(block?.draggable).toBe(true);

  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(resizeHandles()).toBe(0));
  expect(embedGear()).toBeNull();
  expect(block?.draggable).toBe(false);
  expect(window.document.querySelector('.ok-embed')).toBe(embed);

  act(() => workspaceBecomesEditable());
  await waitFor(() => expect(resizeHandles()).toBeGreaterThan(0));
  expect(embedGear()).not.toBeNull();
  expect(block?.draggable).toBe(true);
  expect(window.document.querySelector('.ok-embed')).toBe(embed);
});

test('a table opened by a Project Viewer who becomes a Project Editor gets column resizing without remounting', async () => {
  await openPageWithBlocks('| Task | Owner |\n| --- | --- |\n| Review | Dana |', 'Project Viewer');
  const heading = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.ProseMirror th');
    expect(element).not.toBeNull();
    return element as HTMLElement;
  });
  const pointAtColumnBorder = () => {
    const { right, top } = heading.getBoundingClientRect();
    heading.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: right - 2, clientY: top + 8 }),
    );
    return window.document.querySelector('.column-resize-handle');
  };
  expect(pointAtColumnBorder()).toBeNull();

  act(() => {
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'principal-viewer'));
  });
  await waitFor(() => expect(heading.isContentEditable).toBe(true));
  await waitFor(() => expect(pointAtColumnBorder()).not.toBeNull());
  expect(heading.isConnected).toBe(true);
});

test.each([
  { place: 'on the page', open: '', close: '' },
  {
    place: 'in an Accordion',
    open: '<Accordion title="Weeks" defaultOpen={true}>',
    close: '</Accordion>',
  },
])(
  'a reader reaches the columns of a wide table $place with the keyboard, past a table that fits, until they can edit the page',
  async ({ open, close }) => {
    const row = (label: string) =>
      `| ${Array.from({ length: 40 }, (_, column) => `${label} ${column + 1}`).join(' | ')} |`;
    const table = `${row('Week')}\n|${' --- |'.repeat(40)}\n${row('[Plan](https://example.test)')}`;
    const fitting = '| Task | Owner |\n| --- | --- |\n| Review | Dana |';
    await openPageWithBlocks(`${fitting}\n\n${open}\n\n${table}\n\n${close}`, 'Project Viewer');
    const scroller = await screen.findByRole('group', { name: 'Table' });
    expect(screen.getByText('Dana').closest('.tableWrapper')?.hasAttribute('tabindex')).toBe(false);
    await userEvent.click(screen.getByText(BODY));
    const stopsBeforeTheTable = open === '' ? 0 : 1;
    for (let stop = 0; stop <= stopsBeforeTheTable; stop++) await userEvent.keyboard('{Tab}');
    expect(window.document.activeElement).toBe(scroller);
    await userEvent.keyboard('{ArrowRight}');
    await waitFor(() => expect(scroller.scrollLeft).toBeGreaterThan(0));

    act(() => {
      bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'principal-viewer'));
    });
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Table' })).toBeNull());
    expect(scroller.isConnected).toBe(true);
    expect(scroller.hasAttribute('tabindex')).toBe(false);
  },
);

const QUOTE = 'Bring the marquee poles';
const BLOCKS_WITH_TEXT = [
  ['a GFM callout', `> [!note] Fair\n> ${QUOTE}`],
  ['a Callout', `<Callout>\n\n${QUOTE}\n\n</Callout>`],
  ['an Accordion', `<Accordion title="Fair" defaultOpen>\n\n${QUOTE}\n\n</Accordion>`],
  ['an HTML details block', `<details open>\n<summary>Fair</summary>\n\n${QUOTE}\n\n</details>`],
  ['a Tab', `<Tabs>\n<Tab name="Fair">\n\n${QUOTE}\n\n</Tab>\n</Tabs>`],
  ['an aligned block', `<div align="center">\n\n${QUOTE}\n\n</div>`],
  ['a Mirror Source', `<MirrorSource name="fair">\n\n${QUOTE}\n\n</MirrorSource>`],
  ['a quote', `> ${QUOTE}`],
  ['a paragraph', QUOTE],
] as const;

function boxOfText(paragraph: HTMLElement, words: string): DOMRect {
  const text = paragraph.firstChild;
  const start = text?.textContent?.indexOf(words) ?? -1;
  if (!text || start === -1) throw new Error(`"${words}" is not in the paragraph`);
  const range = window.document.createRange();
  range.setStart(text, start);
  range.setEnd(text, start + words.length);
  return range.getBoundingClientRect();
}

test.each(BLOCKS_WITH_TEXT)(
  'on a page a person may only read, the mouse highlights text in %s',
  async (_name, markdown) => {
    stubConflicts();
    enter('Project Viewer');
    openEntry('Project Viewer', PAGE, pageWithBlocksDocument(`${BODY}\n\n${markdown}\n`));
    await mount('Project Viewer', PAGE);
    const paragraph = await waitFor(() => {
      const found = [...window.document.querySelectorAll<HTMLElement>('.ProseMirror p')].find(
        (element) => element.textContent === QUOTE,
      );
      expect(found?.getClientRects().length).toBeGreaterThan(0);
      return found as HTMLElement;
    });
    await window.document.fonts.ready;
    const middleOf = (words: string) => {
      const word = boxOfText(paragraph, words);
      const box = paragraph.getBoundingClientRect();
      return {
        position: {
          x: word.left + word.width / 2 - box.left,
          y: word.top + word.height / 2 - box.top,
        },
      };
    };
    const highlighted = () => window.getSelection()?.toString().trim();
    const line = boxOfText(paragraph, QUOTE);
    const clientY = line.top + line.height / 2;

    await dragPointer(
      { clientX: line.left + 1, clientY },
      { clientX: line.left + 20, clientY },
      { clientX: line.right + 3, clientY },
    );
    await expect.poll(highlighted).toBe(QUOTE);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    await userEvent.dblClick(paragraph, middleOf('marquee'));
    await expect.poll(highlighted).toBe('marquee');
    await userEvent.tripleClick(paragraph, middleOf('poles'));
    await expect.poll(highlighted).toBe(QUOTE);
  },
);

test.each(BLOCKS_WITH_TEXT.slice(0, 7))(
  'on a page a person may only read, a drag from between two lines of %s highlights text',
  async (_name, markdown) => {
    stubConflicts();
    enter('Project Viewer');
    const twoLines = markdown.startsWith('>')
      ? `${markdown}\n>\n> Second line`
      : markdown.replace(QUOTE, `${QUOTE}\n\nSecond line`);
    openEntry('Project Viewer', PAGE, pageWithBlocksDocument(`${BODY}\n\n${twoLines}\n`));
    await mount('Project Viewer', PAGE);
    const [first, second] = await waitFor(() => {
      const lines = [QUOTE, 'Second line'].map((text) =>
        [...window.document.querySelectorAll<HTMLElement>('.ProseMirror p')].find(
          (element) => element.textContent === text && element.getClientRects().length > 0,
        ),
      );
      expect(lines.every(Boolean)).toBe(true);
      return lines as HTMLElement[];
    });
    await window.document.fonts.ready;
    const from = boxOfText(first, QUOTE);
    const clientY = (from.bottom + boxOfText(second, 'Second line').top) / 2;

    await dragPointer(
      { clientX: from.left + 60, clientY },
      { clientX: from.left + 56, clientY },
      { clientX: from.left + 40, clientY },
      { clientX: from.left + 1, clientY: from.top + from.height / 2 },
    );

    await expect.poll(() => window.getSelection()?.toString()).toContain(QUOTE);
  },
);

async function openFormulaProperties() {
  await openPageWithBlocks('Euler wrote $x^2$ once.');
  const formula = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>('.math-inline-trigger');
    expect(element).not.toBeNull();
    return element as HTMLElement;
  });
  await userEvent.click(formula);
  return screen.findByRole('dialog', { name: 'Inline Math Properties' });
}

test('Inline Math Properties closes when a brain permission change makes the page read-only', async () => {
  await openFormulaProperties();
  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(screen.queryByText('Inline Math Properties')).toBeNull());

  const editor = mountedEditor();
  expect(editor.state.selection.empty).toBe(true);
  expect(editor.state.selection.$from.nodeAfter?.text).toBe(' once.');
  act(() => workspaceBecomesEditable());
  await waitFor(() => expect(editor.isEditable).toBe(true));
  expect(screen.queryByText('Inline Math Properties')).toBeNull();
});

test('a read-only change clears the formula selection even if focus leaves during close', async () => {
  const panel = await openFormulaProperties();
  const field = window.document.body.appendChild(window.document.createElement('input'));
  onTestFinished(() => field.remove());
  const exit = panel.animate({ opacity: [1, 0] }, 1000);
  exit.pause();
  onTestFinished(() => exit.cancel());

  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(panel).toHaveAttribute('data-closed'));
  field.focus();
  expect(field).toHaveFocus();
  exit.finish();
  await waitFor(() => expect(panel).not.toBeInTheDocument());
  expect(mountedEditor().state.selection.empty).toBe(true);
  expect(field).toHaveFocus();
});

async function pointAtBlock(selector: string) {
  await userEvent.hover(
    await waitFor(
      () => {
        const block = window.document.querySelector(`.ProseMirror ${selector}`);
        expect(block).not.toBeNull();
        expect(block).not.toHaveTextContent('Loading preview');
        return block as Element;
      },
      { timeout: 15_000 },
    ),
  );
}

describe('what is open on a page when the right to edit ends and comes back', () => {
  withAppStylesheet();

  test.each([
    {
      block: 'an HTML preview',
      markdown: '```html preview w=480px h=200px\n<p>Harvest board</p>\n```',
      point: '.ok-codeblock-preview',
      title: 'Edit source',
      saved: 'Harvest board',
      typed: '<p>Autumn board</p>',
    },
    {
      block: 'a Mermaid diagram',
      markdown: '```mermaid\ngraph TD\n```',
      point: '[data-component-name="MermaidFence"]',
      title: /^Edit .+ source$/,
      saved: 'graph TD',
      typed: 'graph LR',
    },
    {
      block: 'a formula',
      markdown: '$$\nx^2\n$$',
      point: '[data-component-name="DollarMath"]',
      title: /^Edit .+ source$/,
      saved: 'x^2',
      typed: 'y^2',
    },
  ])(
    'Edit source of $block keeps what was typed, refuses to save while the page takes no edits, and saves it afterwards',
    async ({ markdown, point, title, saved, typed }) => {
      const document = await openPageWithBlocks(markdown);
      const stored = () =>
        JSON.stringify(
          document
            .getXmlFragment('default')
            .toArray()
            .map((node) => [
              node.toString(),
              node instanceof Y.XmlElement ? node.getAttribute('props') : null,
            ]),
        );
      await pointAtBlock(point);
      await userEvent.click(screen.getByRole('button', { name: title }));
      const source = await screen.findByRole('textbox', { name: title }, { timeout: 15_000 });
      await userEvent.fill(source, typed);

      act(() => workspaceBecomesReadOnly());
      const save = await screen.findByRole('button', { name: 'Save changes' });
      await waitFor(() => expect(save).toHaveAttribute('aria-disabled', 'true'));
      await userEvent.click(source);
      await userEvent.keyboard('{ControlOrMeta>}{Enter}{/ControlOrMeta}');
      await nextFrame();
      expect(screen.getByRole('textbox', { name: title })).toBe(source);
      expect(source).toHaveTextContent(typed);
      expect(stored()).toContain(saved);

      act(() => workspaceBecomesEditable());
      await waitFor(() => expect(save).not.toHaveAttribute('aria-disabled', 'true'));
      await userEvent.click(save);
      await waitFor(() => expect(stored()).toContain(typed));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: title })).toBeNull());
    },
  );

  test.each([
    {
      panel: 'the language menu of a code block',
      control: () => screen.getByRole('combobox', { name: /^Code block language:/ }),
      shown: () => screen.queryByRole('listbox', { name: 'Code block language' }),
    },
    {
      panel: 'the settings of a code block',
      control: () => screen.getByRole('button', { name: 'Code block settings' }),
      shown: () => screen.queryByRole('dialog', { name: 'Code block settings' }),
    },
  ])('$panel closes and stays closed', async ({ control, shown }) => {
    await openPageWithBlocks('```js\nconst a = 1;\n```');
    await pointAtBlock('.ok-codeblock-pre');
    await userEvent.click(control());
    await waitFor(() => expect(shown()).not.toBeNull());

    act(() => workspaceBecomesReadOnly());
    await waitFor(() => expect(shown()).toBeNull());

    act(() => workspaceBecomesEditable());
    await waitFor(() =>
      expect(window.document.querySelector('.ProseMirror')).toHaveAttribute(
        'contenteditable',
        'true',
      ),
    );
    await nextFrame();
    await nextFrame();
    expect(shown()).toBeNull();
  });

  test.each([
    {
      name: 'a tab',
      markdown:
        '<Tabs>\n<Tab label="Mac">\nOn a Mac.\n</Tab>\n<Tab label="Web">\nIn a browser.\n</Tab>\n</Tabs>',
      saved: 'Mac',
      field: 'Tab label',
    },
    {
      name: 'an accordion',
      markdown: '<Accordion title="Supplies">\n\nTwo crates.\n\n</Accordion>',
      saved: 'Supplies',
      field: 'Title',
    },
  ])(
    '$name being renamed goes back to its saved name and stays there',
    async ({ markdown, saved, field }) => {
      await openPageWithBlocks(markdown);
      const renaming = () => screen.queryByRole('textbox', { name: field });
      await userEvent.dblClick(await screen.findByText(saved));
      await waitFor(() => expect(renaming()).toHaveFocus());
      await userEvent.keyboard('Laptop');

      act(() => workspaceBecomesReadOnly());
      await waitFor(() => expect(renaming()).toBeNull());
      expect(screen.getByText(saved)).toBeVisible();

      act(() => workspaceBecomesEditable());
      await nextFrame();
      expect(renaming()).toBeNull();
      expect(screen.getByText(saved)).toBeVisible();
    },
  );

  test.each([
    {
      block: 'an embed',
      markdown:
        '<Embed src="http://127.0.0.1:9/embed" title="Harvest board" width="50%" height="200px" />',
      frame: 'Harvest board',
      box: '.ok-embed',
      width: '50%',
    },
    {
      block: 'an HTML preview',
      markdown: '```html preview w=240px h=200px\n<p>Harvest board</p>\n```',
      frame: 'HTML preview',
      box: '.ok-codeblock-preview',
      width: '240px',
    },
  ])(
    '$block being resized goes back to its saved size and stops following the pointer',
    async ({ markdown, frame, box, width }) => {
      await openPageWithBlocks(markdown);
      const resized = (await screen.findByTitle(frame)).closest<HTMLElement>(box);
      if (resized === null) throw new Error(`${frame} has no box to resize`);
      const saved = resized.getBoundingClientRect().width;
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Resize r', hidden: true }), {
        clientX: 400,
      });
      fireEvent.pointerMove(window, { clientX: 440 });
      expect(resized.getBoundingClientRect().width).toBe(saved + 40);

      act(() => workspaceBecomesReadOnly());
      fireEvent.pointerMove(window, { clientX: 470 });
      fireEvent.pointerUp(window, { clientX: 470 });

      expect(resized.style.width).toBe(width);
      expect(resized.getBoundingClientRect().width).toBe(saved);
      expect(window.document.body.style.cursor).toBe('');
    },
  );
});

test('an open source view follows brain permission changes', async () => {
  const document = pageDocument();
  await openFile('Project Editor', PAGE, document, true);
  const content = await sourceContent(BODY);
  expect(content.getAttribute('contenteditable')).toBe('true');
  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('false'));
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} refused');
  await nextFrame();
  expect(document.getText('source').toString()).not.toContain('refused');
  window.document.getSelection()?.selectAllChildren(content);
  await waitFor(() => {
    const cut = new DataTransfer();
    content.dispatchEvent(
      new ClipboardEvent('cut', { clipboardData: cut, bubbles: true, cancelable: true }),
    );
    expect(cut.getData('text/plain')).toContain(BODY);
  });
  const pasted = new DataTransfer();
  pasted.setData('text/html', '<p>refused <b>paste</b></p>');
  content.dispatchEvent(pasteEvent(pasted));
  expect(document.getText('source').toString()).toBe(`${BODY}\n`);
  expect(content.textContent).toContain(BODY);
  act(() => workspaceBecomesEditable());
  await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('true'));
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} restored');
  await waitFor(() => expect(document.getText('source').toString()).toContain('restored'));
});

test('an open Mermaid source pane follows brain permission changes', async () => {
  const document = diagramDocument();
  await openFile('Project Editor', DIAGRAM, document, true);
  const content = await sourceContent('Finish');
  expect(content.getAttribute('contenteditable')).toBe('true');
  act(() => workspaceBecomesReadOnly());
  await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('false'));
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}typed');
  await nextFrame();
  expect(document.getText('source').toString()).toBe(DIAGRAM_SOURCE);
  expect(content.textContent).not.toContain('typed');
});

test('a source view parked while editable reopens read-only after a downgrade', async () => {
  const document = pageDocument();
  await openFile('Project Editor', PAGE, document, true);
  expect((await sourceContent(BODY)).getAttribute('contenteditable')).toBe('true');
  cleanup();
  act(() => workspaceBecomesReadOnly());
  await mount('Project Editor', PAGE, true);
  const content = await sourceContent(BODY);
  expect(content.getAttribute('contenteditable')).toBe('false');
  await userEvent.click(content);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} refused');
  await nextFrame();
  expect(document.getText('source').toString()).not.toContain('refused');
});

describe('while the brain finishes opening', () => {
  const CHECKING = { phase: 'checking', done: 1, total: 10 } as const;
  const FAILED = {
    phase: 'failed',
    failures: [{ file: 'handbook/notes.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  } as const;

  afterEach(() => {
    act(() => setBrainOpenState(BRAIN_OPEN));
  });

  test('a page takes no typing during the check or after a failed one but shows what the server sends, then takes typing in place at the open', async () => {
    stubConflicts();
    act(() => setBrainOpenState(CHECKING));
    const { document, editor } = await openPage('Project Editor');
    const mounted = getEditorForDoc(PAGE);
    expect(editor.getAttribute('contenteditable')).toBe('false');
    await userEvent.click(editor);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} held');
    anotherPersonAdds(document, 'Imported during the check', { savedCopy: true });
    await waitFor(() => expect(editor.textContent).toContain('Imported during the check'));
    expect(pageText(document)).not.toContain('held');

    act(() => setBrainOpenState(FAILED));
    await nextFrame();
    expect(editor.getAttribute('contenteditable')).toBe('false');

    act(() => setBrainOpenState(BRAIN_OPEN));
    await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('true'));
    expect(getEditorForDoc(PAGE)).toBe(mounted);
    await userEvent.click(editor);
    await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta} typed after');
    await waitFor(() => expect(pageText(document)).toContain('typed after'));
  });

  test('an unknown component keeps its source box and its bytes when the brain finishes opening', async () => {
    stubConflicts();
    act(() => setBrainOpenState(CHECKING));
    enter('Project Editor');
    const markdown = '<Steps>\n\n<Step>\n\nOriginal step body.\n\n</Step>\n\n</Steps>\n';
    const document = pageWithBlocksDocument(markdown);
    openEntry('Project Editor', PAGE, document);
    codeEditorLoad.current.resolve();
    await mount('Project Editor', PAGE);
    const mounted = getEditorForDoc(PAGE);
    const editor = await waitFor(() => {
      const element = window.document.querySelector<HTMLElement>('.ProseMirror');
      expect(element?.textContent).toContain('Original step body.');
      return element as HTMLElement;
    });
    expect(editor.getAttribute('contenteditable')).toBe('false');
    await nextFrame();

    act(() => setBrainOpenState(BRAIN_OPEN));
    await waitFor(() => expect(editor.getAttribute('contenteditable')).toBe('true'));
    await waitFor(() =>
      expect(editor.querySelector('.raw-mdx-fallback-cm .cm-content')).not.toBeNull(),
    );
    expect(getEditorForDoc(PAGE)).toBe(mounted);
    expect(document.getText('source').toString()).toBe(markdown);
  });

  test.each([
    ['a page in source mode', PAGE, pageDocument, BODY],
    ['a Mermaid diagram in source mode', DIAGRAM, diagramDocument, 'Finish'],
  ])(
    '%s takes no typing during the check, then takes it in place at the open',
    async (_name, documentPath, build, shown) => {
      const document = build();
      act(() => setBrainOpenState(CHECKING));
      await openFile('Project Editor', documentPath, document, true);
      const content = await sourceContent(shown);
      const before = document.getText('source').toString();
      expect(content.getAttribute('contenteditable')).toBe('false');
      await userEvent.click(content);
      await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}held');
      await nextFrame();
      expect(document.getText('source').toString()).toBe(before);

      act(() => setBrainOpenState(BRAIN_OPEN));
      await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('true'));
      expect(content.isConnected).toBe(true);
      await userEvent.click(content);
      await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}typed');
      await waitFor(() => expect(document.getText('source').toString()).toContain('typed'));
    },
  );
});

const BROKEN = '<Foo>Broken block</Bar>';

function malformedPageDocument(): Y.Doc {
  const document = pageDocument();
  const block = new Y.XmlElement('rawMdxFallback');
  block.setAttribute('reason', 'Expected a closing tag for <Foo>');
  block.insert(0, [new Y.XmlText(BROKEN)]);
  document.getXmlFragment('default').insert(1, [block]);
  document.getText('source').insert(document.getText('source').length, `\n${BROKEN}\n`);
  return document;
}

async function openMalformedPage(state: ClientState) {
  stubConflicts();
  enter(state);
  const document = malformedPageDocument();
  openEntry(state, PAGE, document);
  await mount(state, PAGE);
  const block = await waitFor(() => {
    const element = window.document.querySelector<HTMLElement>(
      '[data-raw-mdx-source-text], .raw-mdx-fallback-wrapper',
    );
    expect(element?.textContent).toContain(BROKEN);
    return element as HTMLElement;
  });
  return { document, block };
}

function blockSource(document: Y.Doc): string {
  const block = document.getXmlFragment('default').get(1);
  if (!(block instanceof Y.XmlElement)) throw new Error('The page lost its malformed block');
  return block.toArray().join('');
}

function loadingSource(): HTMLTextAreaElement | null {
  return window.document.querySelector('[data-raw-mdx-source-text] textarea');
}

async function loadedSource(): Promise<HTMLElement> {
  codeEditorLoad.current.resolve();
  return sourceContent(BROKEN);
}

const READ_ONLY_NAME = 'Broken MDX source: Expected a closing tag for <Foo>';

function blockAffordances() {
  const wrapper = window.document.querySelector('.raw-mdx-fallback-wrapper');
  return {
    deleteButton: screen.queryByRole('button', { name: 'Delete block' }) !== null,
    draggable: wrapper?.getAttribute('draggable') === 'true',
    dragHandle: wrapper?.hasAttribute('data-drag-handle') === true,
  };
}

describe('a malformed MDX block', () => {
  beforeEach(() => {
    codeEditorLoad.current = Promise.withResolvers<void>();
  });

  test('whose code editor cannot be downloaded shows its source and says part of the app did not load, beside a page that still takes typing', async () => {
    codeEditorLoad.current.promise.catch(() => {});
    const { document, block } = await openMalformedPage('Project Editor');
    await act(async () => {
      codeEditorLoad.current.reject(new TypeError('Failed to fetch dynamically imported module'));
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't load part of the app");
    const shown = window.document.querySelector('[data-raw-mdx-source-text]');
    expect(shown?.contains(alert)).toBe(true);
    expect(shown?.querySelector('pre')?.textContent).toBe(BROKEN);
    expect(shown?.hasAttribute('aria-busy')).toBe(false);
    expect(block.isConnected || shown?.isConnected).toBe(true);
    await userEvent.click(screen.getByText(BODY));
    await userEvent.keyboard('{End} still typing');
    await waitFor(() => expect(pageText(document)).toContain('still typing'));
  });

  test('entered with the arrow key while its code editor loads has the caret in that editor once it is there', async () => {
    await openMalformedPage('Project Editor');
    await userEvent.click(screen.getByText(BODY));
    await userEvent.keyboard('{End}');
    await nextFrame();
    await userEvent.keyboard('{ArrowRight}');

    const content = await loadedSource();

    await waitFor(() => expect(window.document.activeElement).toBe(content));
  });

  test('stops taking typing while its code editor loads when access is downgraded in place', async () => {
    const { document, block } = await openMalformedPage('Project Editor');
    expect(loadingSource()).not.toBeNull();
    const downgrade = act(() => workspaceBecomesReadOnly());
    expect(loadingSource()).toBeNull();
    expect(block.isConnected).toBe(true);
    expect(block.querySelector('pre')?.textContent).toBe(BROKEN);
    await downgrade;
    await act(workspaceBecomesEditable);
    await page.getByRole('textbox', { name: /Editing broken MDX source/ }).click();
    await userEvent.keyboard('{End} restored');
    await waitFor(() => expect(blockSource(document)).toContain(' restored'));
  });

  test('carries typing from the loading source into the code editor', async () => {
    const { document } = await openMalformedPage('Project Editor');
    const source = loadingSource();
    if (source === null) throw new Error('The loading block took no typing');
    await userEvent.click(source);
    await userEvent.keyboard('{End} early');
    await waitFor(() => expect(blockSource(document)).toBe(`${BROKEN} early`));
    const content = await loadedSource();
    await waitFor(() => expect(content.textContent).toBe(`${BROKEN} early`));
  });

  test('with its code editor loaded follows a downgrade and an upgrade in place', async () => {
    const { document } = await openMalformedPage('Project Editor');
    const content = await loadedSource();
    expect(content.getAttribute('contenteditable')).toBe('true');
    act(() => workspaceBecomesReadOnly());
    await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('false'));
    expect(screen.getByRole('textbox', { name: READ_ONLY_NAME })).toBe(content);
    expect(blockAffordances()).toEqual({
      deleteButton: false,
      draggable: false,
      dragHandle: false,
    });
    await userEvent.click(content);
    await userEvent.keyboard('{End} refused');
    await nextFrame();
    expect(blockSource(document)).toBe(BROKEN);
    expect(content.textContent).toBe(BROKEN);
    act(() => workspaceBecomesEditable());
    await waitFor(() => expect(content.getAttribute('contenteditable')).toBe('true'));
    expect(content.isConnected).toBe(true);
    expect(blockAffordances()).toEqual({ deleteButton: true, draggable: true, dragHandle: true });
    await userEvent.click(content);
    await userEvent.keyboard('{End} restored');
    await waitFor(() => expect(blockSource(document)).toContain(' restored'));
  });
});

describe("the edges of a page's text", () => {
  withAppStylesheet();

  const ARABIC = 'ملاحظات مشتركة للفريق';

  async function openMarkdownAt(width: number, markdown: string) {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(width, 800);
    enter('Project Editor');
    openEntry('Project Editor', PAGE, pageWithBlocksDocument(markdown));
  }

  async function firstLine(selector: string, text: string): Promise<Element> {
    return waitFor(() => {
      const line = window.document.querySelector(selector);
      expect(line?.textContent).toContain(text);
      return line as Element;
    });
  }

  async function edgesIn(lineSelector: string, isSourceMode: boolean, text: string) {
    await mount('Project Editor', PAGE, isSourceMode, { inPane: true });
    const line = await firstLine(lineSelector, text);
    const words = window.document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode();
    if (words === null) throw new Error('the line holds no text');
    const firstLetter = window.document.createRange();
    firstLetter.setStart(words, 0);
    firstLetter.setEnd(words, 1);
    const letter = firstLetter.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    cleanup();
    return window.document.documentElement.dir === 'rtl'
      ? { start: letter.right, end: box.left }
      : { start: letter.left, end: box.right };
  }

  async function bothAt(width: number, lines: number, lang: 'en' | 'ar') {
    const root = window.document.documentElement;
    const before = { lang: root.lang, dir: root.dir };
    onTestFinished(() => void Object.assign(root, before));
    Object.assign(root, { lang, dir: lang === 'ar' ? 'rtl' : 'ltr' });
    const text = lang === 'ar' ? ARABIC : BODY;
    await openMarkdownAt(width, `${text}\n`.repeat(lines));
    return {
      visual: await edgesIn('.ProseMirror > p', false, text),
      source: await edgesIn('.cm-line', true, text),
    };
  }

  test.each([
    { width: 1_300, lines: 1, lang: 'en' },
    { width: 1_300, lines: 1_200, lang: 'en' },
    { width: 900, lines: 1, lang: 'en' },
    { width: 600, lines: 1, lang: 'en' },
    { width: 1_300, lines: 1, lang: 'ar' },
  ] as const)(
    'are the same in both editors in a pane of $width pixels with $lines lines in $lang',
    async ({ width, lines, lang }) => {
      const { visual, source } = await bothAt(width, lines, lang);
      expect(source.start).toBeCloseTo(visual.start, 0);
      expect(source.end).toBeCloseTo(visual.end, 0);
    },
  );

  test.each([
    { lines: 1_200, lang: 'en' },
    { lines: 1, lang: 'ar' },
  ] as const)(
    'end at the same place where line numbers are wider than the margin ($lines lines in $lang)',
    async ({ lines, lang }) => {
      const { visual, source } = await bothAt(600, lines, lang);
      expect(source.end).toBeCloseTo(visual.end, 0);
    },
  );

  test('leave the space beside a line to the editor, so that a page dropped there goes in', async () => {
    await openMarkdownAt(1_300, `${BODY}\n`.repeat(3));
    await mount('Project Editor', PAGE, true, { inPane: true });
    const line = await firstLine('.cm-line', BODY);
    const { top, height } = line.getBoundingClientRect();
    const content = line.closest('.cm-content');
    const paneEnd = line.closest('.cm-scroller')?.getBoundingClientRect().right ?? 0;
    for (const x of [line.getBoundingClientRect().right + 2, paneEnd - 2])
      expect(window.document.elementFromPoint(x, top + height / 2)).toBe(content);
  });

  test('without word wrap, the line numbers leave a line that is scrolled sideways in reach', async () => {
    await openMarkdownAt(1_300, `${BODY} `.repeat(200));
    await mount('Project Editor', PAGE, true, {
      settings: { 'editor.wordWrap': false },
      inPane: true,
    });
    const line = await firstLine('.cm-line', BODY);
    await waitFor(() => expect(window.document.querySelector('.cm-lineWrapping')).toBeNull());
    const scroller = window.document.querySelector('.cm-scroller') as Element;
    scroller.scrollLeft = 2_000;
    const { top, height } = line.getBoundingClientRect();
    const nearTheStart = scroller.getBoundingClientRect().left + 100;
    expect(
      window.document.elementFromPoint(nearTheStart, top + height / 2)?.closest('.cm-line'),
    ).toBe(line);
  });
});
