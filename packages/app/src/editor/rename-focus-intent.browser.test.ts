import { EditorView } from '@codemirror/view';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { Editor, type Extensions, isMacOS, type JSONContent } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { eventually } from '@/components/file-tree-window.test-helper';
import { markdownSourceCollab } from '@/components/text-source-collab';
import { pushRoute } from '@/lib/app-route';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';
import { registerEditor, unregisterEditor } from './active-editor';
import { markdown, mountClipboardEditor } from './clipboard/clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from './clipboard/comment-scrub';
import { installPasteWithoutFormattingMenuRoute } from './clipboard/plain-paste-request';
import { createSourceClipboardExtension } from './clipboard/source-clipboard';
import { DOCUMENT_SCROLL_HOST_CLASS } from './document-scrollports';
import { setEditorDocument } from './extensions/doc-context';
import { fullPageCmCommands } from './full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from './full-page-cm-views';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
} from './image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  hasPendingCloudUploads,
} from './image-upload/cloud-upload-queue';
import { sourceUploads } from './image-upload/source-upload';
import { isPageTakingTyping } from './page-taking-typing';
import {
  beginCreatedFileFocus,
  beginDomOwnedRenameFocus,
  beginExplicitRenameFocus,
  cancelRenameFocusIntent,
  claimRenameFocus,
  clearRenameFocusIdentity,
  dropRenameFocus,
  dropTypingForRefusedPage,
  finishRenameFocus,
  getRenameFocusTarget,
  isExplicitRenameOf,
  moveCreatedFileFocus,
  publishRenameFocusIdentity,
  resolveExplicitRenameFocus,
  takeWaitingFocusAlong,
} from './rename-focus-intent';
import { dropTargetsSlideDeck } from './sidebar-drop-source';
import { sourceModeSetup } from './source-mode-setup';

const mod = isMacOS() ? 'Meta' : 'Control';
const chord = (keys: string) => `{${mod}>}${keys}{/${mod}}`;
const undo = chord('z');
const redoWithShift = chord('{Shift>}Z{/Shift}');
const redo = isMacOS() ? redoWithShift : chord('y');
const undoInCyrillic = { key: 'я', code: 'KeyZ', windowsVirtualKeyCode: 90 };
const selectAllInGreek = { key: 'α', code: 'KeyA', windowsVirtualKeyCode: 65 };
const originalUrl = window.location.href;

async function press(command: string | typeof undoInCyrillic): Promise<void> {
  if (typeof command === 'string') return userEvent.keyboard(command);
  const key = { ...command, modifiers: isMacOS() ? 4 : 2 };
  await cdp().send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
  await cdp().send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

afterEach(() => {
  window.history.replaceState(null, '', originalUrl);
  clearRenameFocusIdentity();
  document.body.replaceChildren();
});

function treeWithFocusBesideAnEditor() {
  const tree = document.createElement('file-tree-container');
  tree.tabIndex = 0;
  const destination = document.createElement('div');
  destination.tabIndex = 0;
  document.body.append(tree, destination);
  tree.focus();
  expect(document.activeElement).toBe(tree);
  return { tree, destination };
}

test.each([
  { opens: 'wysiwyg', shown: 'after', becomes: 'wysiwyg', named: 'Named' },
  { opens: 'source', shown: 'before', becomes: 'source', named: 'Named' },
  { opens: 'text', shown: 'after', becomes: 'text', named: 'Named' },
  { opens: 'wysiwyg', shown: 'before', becomes: 'text', named: 'test.py' },
  { opens: 'source', shown: 'after', becomes: 'text', named: 'test.py' },
] as const)(
  'a new $becomes page shown as $opens $shown it is named gets the focus once it is $named',
  ({ opens, shown, becomes, named }) => {
    const { destination } = treeWithFocusBesideAnEditor();
    const show = () => publishRenameFocusIdentity({ documentPath: 'Untitled', mode: opens });

    if (shown === 'before') show();
    beginExplicitRenameFocus('Untitled');
    if (shown === 'after') show();
    resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: named }]);
    publishRenameFocusIdentity({ documentPath: named, mode: becomes });
    claimRenameFocus(named, becomes, true, {}, destination, true, () => destination.focus());

    expect(document.activeElement).toBe(destination);
  },
);

test('receives editor focus when only the resolved destination publishes an identity', () => {
  const destination = document.createElement('div');
  destination.tabIndex = 0;
  document.body.append(destination);

  beginExplicitRenameFocus('Untitled');
  resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'Named' }]);
  publishRenameFocusIdentity({ documentPath: 'Named', mode: 'wysiwyg' });
  claimRenameFocus('Named', 'wysiwyg', true, {}, destination, true, () => destination.focus());

  expect(document.activeElement).toBe(destination);
});

test.each(['a control', 'another document'])(
  'abandons a rename request with unbound editor mode when the user chooses %s',
  (choice) => {
    const tree = document.createElement('file-tree-container');
    tree.tabIndex = 0;
    const control = document.createElement('input');
    const destination = document.createElement('div');
    destination.tabIndex = 0;
    document.body.append(tree, control, destination);
    tree.focus();
    expect(document.activeElement).toBe(tree);

    beginExplicitRenameFocus('Untitled');
    resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'Named' }]);
    expect(getRenameFocusTarget()).toBe('Named');
    if (choice === 'a control') control.focus();
    else publishRenameFocusIdentity({ documentPath: 'Other', mode: 'wysiwyg' });
    publishRenameFocusIdentity({ documentPath: 'Named', mode: 'wysiwyg' });
    claimRenameFocus('Named', 'wysiwyg', true, {}, destination, true, () => destination.focus());

    expect(document.activeElement).toBe(choice === 'a control' ? control : tree);
  },
);

test.each([
  { path: 'test.py', shown: 'wysiwyg', mode: 'text' },
  { path: 'test.py', shown: 'source', mode: 'text' },
  { path: 'Named.md', shown: 'text', mode: 'wysiwyg' },
  { path: 'Named.md', shown: 'wysiwyg', mode: 'source' },
] as const)(
  'a created $path takes the cursor in its $mode editor when the page shown before was in a $shown editor',
  ({ path, shown, mode }) => {
    const { row } = filesWithTheFocus();
    const destination = editorDom();
    publishRenameFocusIdentity({ documentPath: 'shown', mode: shown });

    beginCreatedFileFocus(path);
    publishRenameFocusIdentity({ documentPath: path, mode });
    claimRenameFocus(path, mode, true, {}, destination, true, () => destination.focus());

    expect(document.activeElement).toBe(destination);
    expect(row.matches(':focus')).toBe(false);
  },
);

test('a renamed page leaves the cursor alone once it was switched to its other editor meanwhile', () => {
  const { tree } = filesWithTheFocus();
  const destination = editorDom();
  publishRenameFocusIdentity({ documentPath: 'old.md', mode: 'wysiwyg' });

  beginExplicitRenameFocus('old.md');
  publishRenameFocusIdentity({ documentPath: 'old.md', mode: 'source' });
  resolveExplicitRenameFocus([{ fromPath: 'old.md', toPath: 'new.md' }]);
  publishRenameFocusIdentity({ documentPath: 'new.md', mode: 'wysiwyg' });
  claimRenameFocus('new.md', 'wysiwyg', true, {}, destination, true, () => destination.focus());

  expect(document.activeElement).toBe(tree);
});

test('Ctrl+V on a file in Files reaches Files while a page is being renamed', async () => {
  const { reached } = filesWithTheFocus();
  publishRenameFocusIdentity({ documentPath: 'old.md', mode: 'wysiwyg' });
  beginExplicitRenameFocus('old.md');

  await userEvent.keyboard('{Control>}v{/Control}');

  expect(reached).toContain('v');
});

test('a keydown that carries no key, as browser autofill sends, raises no error and keeps the rename focus request', () => {
  const { tree, destination } = treeWithFocusBesideAnEditor();

  beginExplicitRenameFocus('Untitled');
  publishRenameFocusIdentity({ documentPath: 'Untitled', mode: 'wysiwyg' });
  resolveExplicitRenameFocus([{ fromPath: 'Untitled', toPath: 'Named' }]);
  const errors: unknown[] = [];
  const recordError = (event: ErrorEvent) => errors.push(event.error);
  window.addEventListener('error', recordError);
  tree.dispatchEvent(new Event('keydown', { bubbles: true, cancelable: true }));
  window.removeEventListener('error', recordError);
  publishRenameFocusIdentity({ documentPath: 'Named', mode: 'wysiwyg' });
  claimRenameFocus('Named', 'wysiwyg', true, {}, destination, true, () => destination.focus());

  expect(errors).toEqual([]);
  expect(document.activeElement).toBe(destination);
});

test("a rename started from the sidebar is known as this person's own, before and after the server answers", () => {
  expect(isExplicitRenameOf('plan')).toBe(false);
  beginExplicitRenameFocus('plan');
  expect(isExplicitRenameOf('plan')).toBe(true);
  expect(isExplicitRenameOf('other')).toBe(false);
  resolveExplicitRenameFocus([{ fromPath: 'plan', toPath: 'roadmap' }]);
  expect(isExplicitRenameOf('plan')).toBe(true);
  clearRenameFocusIdentity();
  expect(isExplicitRenameOf('plan')).toBe(false);
});

test('a rename follows the new path before the page listing catches up and stops on other navigation', async () => {
  window.history.replaceState(null, '', '#/plan.md');
  beginExplicitRenameFocus('plan.md');
  resolveExplicitRenameFocus([{ fromPath: 'plan.md', toPath: 'roadmap.md' }]);

  async function navigate(hash: string) {
    const changed = new Promise<void>((resolve) => {
      window.addEventListener('hashchange', () => resolve(), { once: true });
    });
    window.location.hash = hash;
    await changed;
  }

  await navigate('#/roadmap.md');
  expect(getRenameFocusTarget()).toBe('roadmap.md');
  await navigate('#/roadmap.mdx');
  expect(getRenameFocusTarget()).toBeNull();
});

function editorDom(): HTMLDivElement {
  const element = document.createElement('div');
  element.contentEditable = 'true';
  element.tabIndex = 0;
  document.body.appendChild(element);
  return element;
}

function openPage(documentPath: string, extensions: Extensions = [StarterKit]): Editor {
  const host = document.createElement('div');
  host.setAttribute('data-ok-activity-host', documentPath);
  document.body.append(host);
  const editor = new Editor({ element: host, extensions });
  registerEditor(documentPath, editor);
  onTestFinished(() => {
    unregisterEditor(documentPath, editor);
    editor.destroy();
  });
  return editor;
}

function storedPage(id: string, written = ''): Y.Doc {
  const stored = new Y.Doc();
  stored.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, id);
  stored.getText('source').insert(0, written);
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(written)]);
  stored.getXmlFragment('default').insert(0, [paragraph]);
  onTestFinished(() => stored.destroy());
  return stored;
}

function openStoredPage(documentPath: string, stored: Y.Doc): Editor {
  const document = new Y.Doc();
  Y.applyUpdate(document, Y.encodeStateAsUpdate(stored));
  const editor = openPage(documentPath, [
    StarterKit.configure({ undoRedo: false }),
    Collaboration.configure({ document }),
  ]);
  setEditorDocument(editor, document);
  onTestFinished(() => document.destroy());
  return editor;
}

function registeredSource() {
  return openPage('old').view.dom;
}

function filesWithTheFocus() {
  const tree = document.createElement('file-tree-container');
  const root = tree.attachShadow({ mode: 'open' });
  const row = document.createElement('button');
  const field = document.createElement('input');
  root.append(row, field);
  document.body.append(tree);
  const reached: string[] = [];
  row.addEventListener('keydown', ({ key }) => reached.push(key));
  row.addEventListener('paste', () => reached.push('paste'));
  row.focus();
  return { tree, row, field, reached };
}

async function openPageWithClipboard(documentPath: string): Promise<Editor> {
  const editor = await mountClipboardEditor('', documentPath, { shared: new Y.Doc() });
  editor.view.dom.parentElement?.setAttribute('data-ok-activity-host', documentPath);
  registerEditor(documentPath, editor);
  onTestFinished(() => unregisterEditor(documentPath, editor));
  return editor;
}

function takeSourceCursor(written: string | Y.Doc = '', documentPath = 'New.md') {
  const provider = new HocuspocusProvider({ ...UNCONNECTED_SOCKET, name: documentPath });
  const source = provider.document.getText('source');
  if (typeof written === 'string') source.insert(0, written);
  else Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(written));
  const undoManager = new Y.UndoManager(source, { captureTimeout: Number.POSITIVE_INFINITY });
  const view = new EditorView({
    parent: document.body,
    doc: source.toString(),
    extensions: [
      sourceModeSetup,
      markdownSourceCollab(source, undoManager),
      dropTargetsSlideDeck,
      sourceUploads.of({ documentPath, undoManager, singleFile: false, provider }),
      createSourceClipboardExtension(),
    ],
  });
  registerFullPageCmView(documentPath, view, 'sourceEditor', fullPageCmCommands);
  onTestFinished(() => {
    unregisterFullPageCmView(documentPath, view);
    view.destroy();
    provider.destroy();
    provider.document.destroy();
  });
  publishRenameFocusIdentity({ documentPath, mode: 'source' });
  claimRenameFocus(documentPath, 'source', true, {}, view.contentDOM, true, () => view.focus());
  return view;
}

async function newPageText(mode: 'source' | 'wysiwyg', written = '') {
  if (mode === 'source') return takeSourceCursor(written).state.doc.toString();
  const editor = await openPageWithClipboard('New.md');
  if (written) editor.commands.insertContent(written);
  return takeTheCursor('New.md', editor).getText();
}

function paste(target: EventTarget, content: string | Record<string, string> | File): void {
  const clipboardData = new DataTransfer();
  if (content instanceof File) clipboardData.items.add(content);
  else {
    const texts = typeof content === 'string' ? { 'text/plain': content } : content;
    for (const [type, text] of Object.entries(texts)) clipboardData.setData(type, text);
  }
  target.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true }),
  );
}

function takeTheCursor(documentPath: string, editor = openPage(documentPath)): Editor {
  publishRenameFocusIdentity({ documentPath, mode: 'wysiwyg' });
  claimRenameFocus(documentPath, 'wysiwyg', true, {}, editor.view.dom, true, () =>
    editor.view.focus(),
  );
  return editor;
}

describe('rename focus handoff', () => {
  test('transfers real ProseMirror DOM focus only once after the destination becomes active', () => {
    const source = registeredSource();
    const destination = editorDom();
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    source.focus();
    beginDomOwnedRenameFocus('old', 'new');
    source.remove();
    expect(document.activeElement).toBe(document.body);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    const mount = {};
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => source.focus()),
    ).toBe(false);
    expect(document.activeElement).toBe(destination);
  });

  test('keeps focus through a transient draft-to-saved TipTap remount and then consumes once', () => {
    const source = registeredSource();
    const transient = editorDom();
    const settled = editorDom();
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    source.focus();
    beginDomOwnedRenameFocus('old', 'new');
    source.remove();
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    const firstMount = {};
    expect(
      claimRenameFocus('new', 'wysiwyg', true, firstMount, transient, false, () =>
        transient.focus(),
      ),
    ).toBe(true);
    expect(document.activeElement).toBe(transient);
    expect(claimRenameFocus('new', 'wysiwyg', true, firstMount, transient, false, () => {})).toBe(
      false,
    );
    transient.remove();
    expect(document.activeElement).toBe(document.body);
    const settledMount = {};
    expect(
      claimRenameFocus('new', 'wysiwyg', true, settledMount, settled, true, () => settled.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(settled);
    expect(claimRenameFocus('new', 'wysiwyg', true, settledMount, settled, true, () => {})).toBe(
      false,
    );
  });

  test('keeps the destination identity until a stable first mount settles', async () => {
    const destination = editorDom();
    const mount = {};
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(getRenameFocusTarget()).toBe('new');
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, false, () =>
        destination.focus(),
      ),
    ).toBe(true);
    expect(getRenameFocusTarget()).toBe('new');
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(false);
    expect(getRenameFocusTarget()).toBe('new');
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBeNull();
    expect(document.activeElement).toBe(destination);
  });

  test('refocuses a settled view when its layout effects replay before passive settlement', async () => {
    const destination = editorDom();
    const mount = {};
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
    destination.blur();
    expect(document.activeElement).toBe(document.body);
    expect(
      claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('keeps a claimed intent while its Activity is hidden', async () => {
    const host = document.createElement('div');
    const destination = editorDom();
    host.append(destination);
    document.body.append(host);
    const mount = {};
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    claimRenameFocus('new', 'wysiwyg', true, mount, destination, true, () => destination.focus());
    host.style.display = 'none';
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBe('new');
    host.style.display = '';
    finishRenameFocus(mount, destination);
    await Promise.resolve();
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('does not arm an auth handoff when an unrelated control owns focus', () => {
    const source = registeredSource();
    const control = document.createElement('input');
    document.body.appendChild(control);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    control.focus();
    beginDomOwnedRenameFocus('old', 'new');
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(claimRenameFocus('new', 'wysiwyg', true, {}, source, true, () => source.focus())).toBe(
      false,
    );
    expect(document.activeElement).toBe(control);
  });

  test('an explicit request survives body focus, then cancels on a later control focus or pointer action', () => {
    const control = document.createElement('input');
    document.body.appendChild(control);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    control.focus();
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    control.blur();
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(document.activeElement).toBe(document.body);
    control.focus();
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    control.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
  });

  test('tree restoration during an in-flight local rename does not cancel explicit focus', () => {
    const control = document.createElement('input');
    const tree = document.createElement('file-tree-container');
    tree.tabIndex = 0;
    const destination = editorDom();
    document.body.append(control, tree);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    control.focus();
    beginExplicitRenameFocus('old');
    tree.focus();
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(
      claimRenameFocus('new', 'wysiwyg', true, {}, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
  });

  test('cursor keys on the handoff body keep the destination focus request', () => {
    const destination = editorDom();
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      expect(getRenameFocusTarget()).toBe('new');
    }
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    expect(
      claimRenameFocus('new', 'wysiwyg', true, {}, destination, true, () => destination.focus()),
    ).toBe(true);
    expect(document.activeElement).toBe(destination);
  });

  test('a failed older reconcile cannot cancel a newer focus request', () => {
    const source = registeredSource();
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    source.focus();
    const firstGeneration = beginDomOwnedRenameFocus('old', 'first');
    const nextGeneration = beginDomOwnedRenameFocus('old', 'second');
    expect(firstGeneration).not.toBeNull();
    expect(nextGeneration).not.toBe(firstGeneration);
    cancelRenameFocusIntent(firstGeneration);
    expect(getRenameFocusTarget()).toBe('second');
    cancelRenameFocusIntent(null);
    expect(getRenameFocusTarget()).toBe('second');
    cancelRenameFocusIntent(nextGeneration);
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('a warm destination scroll click keeps focus intent, but a control click cancels it', () => {
    const host = document.createElement('div');
    host.dataset.okActivityHost = 'new';
    const scroll = document.createElement('div');
    scroll.dataset.testid = 'editor-scroll-container';
    const control = document.createElement('button');
    host.append(scroll, control);
    document.body.append(host);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    scroll.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(getRenameFocusTarget()).toBe('new');
    control.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(getRenameFocusTarget()).toBeNull();
  });

  test('real keyboard navigation or route change cancels an in-flight request', async () => {
    const control = document.createElement('input');
    document.body.appendChild(control);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    control.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, control, true, () => {})).toBe(false);

    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    window.history.replaceState({}, '', '#/other');
    await Promise.resolve();
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, control, true, () => {})).toBe(false);
  });

  test('navigation, mode switch, supersession, and unmatched response dispose stale requests', () => {
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'old', toPath: 'new' }]);
    publishRenameFocusIdentity({ documentPath: 'other', mode: 'source' });
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'source' });
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'source' });
    beginExplicitRenameFocus('old');
    resolveExplicitRenameFocus([{ fromPath: 'unrelated', toPath: 'new' }]);
    expect(claimRenameFocus('new', 'source', true, {}, document.body, true, () => {})).toBe(false);
  });
});

describe.each(['wysiwyg', 'source'] as const)(
  'another page opens under the name that a renamed page had in between (%s)',
  (mode) => {
    const BEFORE = 'Meet at ';
    const AFTER = ' today.';

    function open(documentPath: string, stored: Y.Doc) {
      if (mode === 'source') {
        const view = takeSourceCursor(stored, documentPath);
        const leave = () => {
          unregisterFullPageCmView(documentPath, view);
          view.destroy();
        };
        const caretTo = (anchor: number) => view.dispatch({ selection: { anchor } });
        return { dom: view.contentDOM, text: () => view.state.doc.toString(), leave, caretTo };
      }
      const editor = takeTheCursor(documentPath, openStoredPage(documentPath, stored));
      const leave = () => {
        unregisterEditor(documentPath, editor);
        editor.destroy();
      };
      const caretTo = (offset: number) => editor.commands.setTextSelection(offset + 1);
      return { dom: editor.view.dom, text: () => editor.getText(), leave, caretTo };
    }

    async function typeWhileRenamed() {
      const renamed = storedPage('renamed', BEFORE + AFTER);
      const page = open('draft.md', renamed);
      page.dom.focus();
      page.caretTo(BEFORE.length);
      beginDomOwnedRenameFocus('draft.md', 'proposal.md');
      page.leave();
      await userEvent.keyboard('no');
      return renamed;
    }

    test('the cursor and every letter go on to the renamed page', async () => {
      const renamed = await typeWhileRenamed();
      const other = open('proposal.md', storedPage('other'));
      expect(other.dom.contains(document.activeElement)).toBe(false);
      await userEvent.keyboard('o');
      expect(other.text()).toBe('');

      takeWaitingFocusAlong('proposal.md', 'final.md');
      const page = open('final.md', renamed);
      await userEvent.keyboard('n');
      expect(page.text()).toBe(`${BEFORE}noon${AFTER}`);
      expect(other.text()).toBe('');
    });

    test('after Escape the letters still wait for the renamed page', async () => {
      const renamed = await typeWhileRenamed();
      await userEvent.keyboard('{Escape}');
      expect(open('proposal.md', storedPage('other')).text()).toBe('');
      expect(open('final.md', renamed).text()).toBe(`${BEFORE}no${AFTER}`);
    });

    test('a click into the other page types there and leaves the waiting letters to theirs', async () => {
      const renamed = await typeWhileRenamed();
      const other = open('proposal.md', storedPage('other'));
      await userEvent.click(other.dom);
      await userEvent.keyboard('yes');
      expect(other.text()).toBe('yes');
      expect(open('final.md', renamed).text()).toBe(`${BEFORE}no${AFTER}`);
    });
  },
);

describe('typing after clicking New tab while the page opens', () => {
  function newTabButton() {
    const button = document.createElement('button');
    button.textContent = 'New tab';
    document.body.append(button);
    const created: string[] = [];
    button.onclick = () => {
      const documentPath = `Page ${created.length + 1}.md`;
      created.push(documentPath);
      beginCreatedFileFocus(documentPath);
    };
    return { button, created };
  }

  test('Space and Enter go into the page and a second click makes another page', async () => {
    const { button, created } = newTabButton();
    await userEvent.click(button);
    await userEvent.keyboard('I ');
    publishRenameFocusIdentity({ documentPath: 'Page 1.md', mode: 'wysiwyg' });
    await userEvent.keyboard('see blue.{Enter}And green.');
    expect(created).toEqual(['Page 1.md']);

    await userEvent.click(button);
    await userEvent.keyboard('Next');
    expect(created).toEqual(['Page 1.md', 'Page 2.md']);
    expect(takeTheCursor('Page 2.md').getText()).toBe('Next');
    expect(takeTheCursor('Page 1.md').getHTML()).toBe('<p>I see blue.</p><p>And green.</p>');
  });

  test.each(['ArrowRight', 'Tab', 'Escape'])(
    '%s ends the wait and keeps the earlier letters',
    async (key) => {
      const { button } = newTabButton();
      const reached: (readonly [key: string, isHeld: boolean])[] = [];
      button.onkeydown = ({ key, defaultPrevented }) => reached.push([key, defaultPrevented]);
      await userEvent.click(button);
      await userEvent.keyboard(`ab{${key}}cd`);
      expect(reached[0]).toEqual([key, false]);
      expect(takeTheCursor('Page 1.md').getText()).toBe('ab');
    },
  );
});

describe('typing on after "Create page", while the page is being made', () => {
  function cardWithCreateButton() {
    const card = document.createElement('div');
    card.role = 'dialog';
    card.tabIndex = -1;
    const create = document.createElement('button');
    create.textContent = 'Create page';
    let isCreating = false;
    create.onclick = () => {
      if (isCreating) return;
      isCreating = true;
      beginCreatedFileFocus('New.md');
    };
    const askAi = document.createElement('input');
    askAi.ariaLabel = 'Ask AI';
    card.append(create);
    document.body.append(card, askAi);
    return { card, create, askAi };
  }

  test.each(['wysiwyg', 'source'] as const)(
    'Shift at paste time keeps literal text after Shift is released (%s)',
    async (mode) => {
      const { create } = cardWithCreateButton();
      await userEvent.click(create);
      await userEvent.keyboard('{Shift>}');
      paste(create, {
        [OK_INTERNAL_CLIPBOARD_MIME]: '%%note%%**save**',
        'text/plain': '**save**',
        'text/html': '<p><strong>save</strong></p>',
      });
      await userEvent.keyboard('{/Shift}');

      expect(await newPageText(mode)).toBe('**save**');
    },
  );

  test('no letter is lost when the button goes first and its card gets the focus', async () => {
    const { card, create } = cardWithCreateButton();
    await userEvent.click(create);
    await userEvent.keyboard('150 ');

    create.remove();
    card.focus();
    await userEvent.keyboard('rolls ');
    card.remove();
    await userEvent.keyboard('today');

    expect(takeTheCursor('New.md').getText()).toBe('150 rolls today');
  });

  test('letters typed into a new page that took the cursor by itself come after those that wait for it', async () => {
    const { create } = cardWithCreateButton();
    await userEvent.click(create);
    await userEvent.keyboard('Jo');

    const editor = openPage('New.md');
    editor.view.focus();
    await userEvent.keyboard(' brings a washer');

    expect(takeTheCursor('New.md', editor).getText()).toBe('Jo brings a washer');
  });

  test('a paste reaches the new page also from a button that swallows every key meanwhile', async () => {
    const orders = openPage('Orders.md');
    orders.chain().setContent('<p>150 rolls</p>').selectAll().run();
    orders.view.focus();
    await userEvent.copy();
    const { create } = cardWithCreateButton();
    create.onkeydown = (press) => press.preventDefault();
    await userEvent.click(create);

    await userEvent.paste();
    await userEvent.keyboard(' ok');

    expect(takeTheCursor('New.md').getText()).toBe('150 rolls ok');
  });

  test('a copied address with only a URI list reaches the new page', async () => {
    const { create } = cardWithCreateButton();
    await userEvent.click(create);

    paste(create, { 'text/uri-list': 'https://example.org/room' });

    expect(await newPageText('wysiwyg')).toBe('https://example.org/room');
  });

  test.each<[string, Record<string, string>, string, string]>([
    ['words with a blank behind them', { 'text/plain': 'Room 1 ' }, '2 pm', 'Room 1 2 pm'],
    [
      'rows of a spreadsheet',
      { 'text/plain': 'Soil\tpH\nClay\t6.8\n' },
      '',
      '| Soil | pH |\n| - | - |\n| Clay | 6.8 |',
    ],
    [
      'rows of a spreadsheet that begin with a dotted date',
      { 'text/plain': '14. 11. 2028\tTrain\n15. 11. 2028\tBus\n' },
      '',
      '| 14. 11. 2028 | Train |\n| - | - |\n| 15. 11. 2028 | Bus |',
    ],
    [
      'a passage of a web page',
      { 'text/html': '<h2>Costs</h2><p>See <b>below</b></p>', 'text/plain': 'Costs\nSee below' },
      '',
      '## Costs\n\nSee **below**',
    ],
  ])('%s, pasted meanwhile, read as in a page that is open', async (_what, copied, typed, page) => {
    const { create } = cardWithCreateButton();
    await userEvent.click(create);

    paste(create, copied);
    if (typed) await userEvent.keyboard(typed);

    const editor = takeTheCursor('New.md', await openPageWithClipboard('New.md'));
    expect(markdown.serialize(editor.getJSON()).trimEnd()).toBe(page);
  });

  test.each(['wysiwyg', 'source'] as const)(
    'a screenshot goes only to the new page even with Shift down when it opens (%s)',
    async (mode) => {
      const cloud = lifecycleCloud();
      installTestCloudUploadQueue();
      vi.stubGlobal('fetch', cloud.fetch);
      onTestFinished(() => {
        __resetCloudUploadQueueForTests();
        setBrowserBrainId(null);
        vi.unstubAllGlobals();
      });
      const old = await openPageWithClipboard('Orders.md');
      old.commands.setContent('<p>Bath mats</p>');
      old.view.focus();
      const { create } = cardWithCreateButton();
      await userEvent.click(create);

      paste(old.view.dom, new File([assetBytes('png')], 'meter.png', { type: 'image/png' }));
      create.remove();
      await userEvent.keyboard('{Shift>}');
      const page =
        mode === 'source'
          ? takeSourceCursor()
          : takeTheCursor('New.md', await openPageWithClipboard('New.md'));
      await userEvent.keyboard('{/Shift}');

      const written = () =>
        page instanceof EditorView ? page.state.doc.toString() : markdown.serialize(page.getJSON());
      await eventually(written).toContain('meter.png');
      await eventually(hasPendingCloudUploads).toBe(false);
      expect(written()).toContain('meter.png');
      expect(cloud.createBodies.map(({ target }) => target)).toMatchObject([
        { name: 'meter.png', parentDocumentPath: 'New.md' },
      ]);
      expect(old.getHTML()).toBe('<p>Bath mats</p>');
    },
  );

  describe.each(['wysiwyg', 'source'] as const)('%s', (mode) => {
    test.each<[string, Parameters<typeof press>[0], string]>([
      ['Undo takes a paste back', undo, 'Bring Room 16'],
      ['Undo takes back what was typed behind a paste', `!${undo}`, 'Bring Room 14Room 16'],
      ['Select all lets the next words replace the first', chord('a'), 'Room 16'],
      ['Redo restores an undone paste', undo + redo, 'Bring Room 14Room 16'],
      ['Redo with Shift restores it, too', undo + redoWithShift, 'Bring Room 14Room 16'],
      ['Undo in Cyrillic', undoInCyrillic, 'Bring Room 16'],
      ['Select all in Greek', selectAllInGreek, 'Room 16'],
    ])('%s, pressed while the page is being made', async (_what, command, expected) => {
      const { create } = cardWithCreateButton();
      await userEvent.click(create);
      await userEvent.keyboard('Bring ');
      paste(create, 'Room 14');

      await press(command);
      await userEvent.keyboard('Room 16');

      expect(await newPageText(mode)).toBe(expected);
    });
  });

  describe.each(['wysiwyg', 'source'] as const)('beside a colleague (%s)', (mode) => {
    test.each<[string, Parameters<typeof press>[0]]>([
      ['Select all', chord('a')],
      ['Select all in Greek', selectAllInGreek],
      ['Undo', undo],
    ])('%s leaves their words and what was typed alone', async (_what, command) => {
      const { create } = cardWithCreateButton();
      await userEvent.click(create);
      create.remove();
      await userEvent.keyboard('Room ');
      paste(document.body, '14');
      await press(command);
      await userEvent.keyboard('{Backspace}5');

      const text = await newPageText(mode, 'Sam booked a train');
      expect(['Room 15Sam booked a train', 'Sam booked a trainRoom 15']).toContain(text);
    });
  });

  test.each<[string, string, JSONContent[], string]>([
    ['a picture', '![Plan](plan.png)', [{ type: 'paragraph' }], 'plan.png'],
    ['an empty code block', '```js\n```', [], '```js'],
  ])(
    'Select all leaves %s that a colleague has put into the new page',
    async (_what, written, below, stays) => {
      const { create } = cardWithCreateButton();
      await userEvent.click(create);
      await userEvent.keyboard(`${chord('a')}Room 16`);

      const editor = await openPageWithClipboard('New.md');
      const { content = [] } = markdown.parse(written);
      editor.commands.setContent({ type: 'doc', content: [...content, ...below] });
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      const text = markdown.serialize(takeTheCursor('New.md', editor).getJSON());
      expect(text).toContain(stays);
      expect(text).toContain('Room 16');
    },
  );

  test.each([
    ['Latin', chord('a')],
    ['Greek', selectAllInGreek],
  ])('Select all (%s) before any words leaves the old page alone', async (_letters, command) => {
    const old = openPage('Orders.md');
    old.commands.setContent('<p>Bath mats</p>');
    old.view.focus();
    const { create } = cardWithCreateButton();
    await userEvent.click(create);
    const reached: string[] = [];
    create.addEventListener('keydown', ({ key }) => reached.push(key));

    await press(command);
    await userEvent.keyboard('Fresh');

    expect(reached.filter((key) => key !== mod)).toEqual([]);
    expect(old.getText()).toBe('Bath mats');
    expect(takeTheCursor('New.md').getText()).toBe('Fresh');
  });

  test('a held Markdown paste leaves Paste without formatting for the next paste', async () => {
    onTestFinished(installPasteWithoutFormattingMenuRoute({ dispatch: async () => undefined }));
    const { create } = cardWithCreateButton();
    await userEvent.click(create);
    const copy = { 'text/plain': 'save', 'text/markdown': '**save**' };
    paste(create, copy);
    emitLocalMenuAction('paste-without-formatting');

    const page = takeSourceCursor();
    expect(page.state.doc.toString()).toBe('**save**');
    paste(page.contentDOM, copy);
    expect(page.state.doc.toString()).toBe('**save**save');
  });

  test('a second press on the button keeps what is typed for the page', async () => {
    const { create } = cardWithCreateButton();
    await userEvent.dblClick(create);
    await userEvent.keyboard('150 rolls');

    expect(takeTheCursor('New.md').getText()).toBe('150 rolls');
  });

  test('a click into another box ends the wait, and the box keeps what is typed there', async () => {
    const { create, askAi } = cardWithCreateButton();
    await userEvent.click(create);
    await userEvent.keyboard('150');
    await userEvent.click(askAi);
    await userEvent.keyboard('Who?');

    expect(askAi.value).toBe('Who?');
    expect(takeTheCursor('New.md').getText()).toBe('150');
    expect(askAi).toHaveFocus();
  });

  const showPage = (documentPath: string) => {
    publishRenameFocusIdentity({ documentPath, mode: 'wysiwyg' });
    window.history.replaceState(null, '', `#/${documentPath}`);
  };

  test('no letter is lost when somebody else renames the page one comes from meanwhile', async () => {
    showPage('old.md');
    const { create } = cardWithCreateButton();
    await userEvent.click(create);
    await userEvent.keyboard('meet at ');

    beginDomOwnedRenameFocus('old.md', 'renamed.md');
    showPage('renamed.md');
    await userEvent.keyboard('noon');

    expect(takeTheCursor('New.md').getText()).toBe('meet at noon');
  });

  test.each<[string, () => void]>([
    ['another page', () => showPage('other.md')],
    ['a folder', () => pushRoute('#/team/')],
    [
      'another page after somebody else renamed the one they came from',
      () => {
        beginDomOwnedRenameFocus('old.md', 'renamed.md');
        showPage('renamed.md');
        showPage('other.md');
      },
    ],
    [
      'the page they came from, once the new one has been in front',
      () => {
        showPage('New.md');
        showPage('old.md');
      },
    ],
  ])('the wait ends when the person goes to %s by a key or a menu', async (_where, go) => {
    showPage('old.md');
    const { create } = cardWithCreateButton();
    await userEvent.click(create);
    await userEvent.keyboard('meet at ');
    const reached: string[] = [];
    const note = ({ key }: KeyboardEvent) => reached.push(key);
    document.addEventListener('keydown', note);
    onTestFinished(() => document.removeEventListener('keydown', note));

    go();
    await expect.poll(isPageTakingTyping).toBe(false);
    await userEvent.keyboard('x');

    expect(reached).toEqual(['x']);
    expect(takeTheCursor('New.md').getText()).toBe('meet at ');
  });

  test('no letter is lost when the page they came from, just opened, is drawn after the press', async () => {
    showPage('other.md');
    window.history.replaceState(null, '', '#/old.md');
    const { create } = cardWithCreateButton();
    await userEvent.click(create);
    await userEvent.keyboard('meet at ');

    showPage('old.md');
    await userEvent.keyboard('noon');

    expect(takeTheCursor('New.md').getText()).toBe('meet at noon');
  });

  test('a new page that somebody else renames before it is up gets the letters under its new name', async () => {
    const { create } = cardWithCreateButton();
    await userEvent.click(create);
    await userEvent.keyboard('meet at ');

    beginDomOwnedRenameFocus('New.md', 'Newer.md');
    await userEvent.keyboard('noon');

    expect(takeTheCursor('Newer.md').getText()).toBe('meet at noon');
  });

  test('a press on another node of the graph that made the page ends the wait', async () => {
    const graph = document.createElement('div');
    graph.role = 'listbox';
    graph.tabIndex = 0;
    const node = document.createElement('span');
    node.textContent = 'Another node';
    node.onpointerdown = (press) => press.preventDefault();
    node.onmousedown = (press) => press.preventDefault();
    graph.append(node);
    document.body.append(graph);
    const reached: string[] = [];
    graph.onkeydown = ({ key }) => reached.push(key);
    graph.focus();
    beginCreatedFileFocus('New.md');
    await userEvent.keyboard('150');

    await userEvent.click(node);
    await userEvent.keyboard('{Enter}');

    expect(reached).toEqual(['Enter']);
    expect(takeTheCursor('New.md').getText()).toBe('150');
  });
});

describe('typing on after Enter in the name field, before the page takes the cursor', () => {
  test('letters, Enter, Backspace and pasted text reach the new page once and in order, and none reaches Files', async () => {
    const { row, reached } = filesWithTheFocus();
    beginCreatedFileFocus('New.md');

    await userEvent.keyboard('Thx{Backspace}e{Enter}');
    paste(row, 'pasted ');
    row.blur();
    await userEvent.keyboard('end');
    const pageBeingRead = document.createElement('section');
    pageBeingRead.className = DOCUMENT_SCROLL_HOST_CLASS;
    pageBeingRead.tabIndex = -1;
    document.body.append(pageBeingRead);
    pageBeingRead.focus();
    await userEvent.keyboard('ig{ArrowLeft}n{End}');
    const created = takeTheCursor('New.md');
    await userEvent.keyboard('!');

    expect(created.getHTML()).toBe('<p>The</p><p>pasted ending!</p>');
    expect(reached).toEqual([]);
  });

  test('a paste right after the button that makes the page goes into it, not over what the old page has selected', async () => {
    const old = openPage('Orders.md');
    old.chain().setContent('<p>Bath mats</p>').selectAll().run();
    old.view.focus();
    const create = document.createElement('button');
    document.body.append(create);
    create.focus();
    beginCreatedFileFocus('New.md');

    paste(old.view.dom, '150 rolls');
    await userEvent.keyboard(' ok');

    expect(takeTheCursor('New.md').getText()).toBe('150 rolls ok');
    expect(old.getText()).toBe('Bath mats');
  });

  test.each<[Parameters<typeof press>[0], string, string?]>([
    [undo, 'ab'],
    [undoInCyrillic, 'ab'],
    [redoWithShift, 'abcd', undo],
    [chord('y'), 'abcd', undo],
    [chord('a'), ''],
    [chord('c'), 'abcd'],
    [chord('x'), 'abcd'],
    [chord('d'), 'abcd'],
    ['{Control>}{Backspace}{/Control}', 'abcd'],
    ['{Meta>}{Backspace}{/Meta}', 'abcd'],
    ['{Delete}', 'abcd'],
  ])(
    '%s reaches Files only when nothing waits for the new page',
    async (command, remaining, before = '') => {
      const { row, reached } = filesWithTheFocus();
      const reachedDocument: string[] = [];
      const note = ({ key }: KeyboardEvent) => reachedDocument.push(key);
      document.addEventListener('keydown', note, true);
      onTestFinished(() => document.removeEventListener('keydown', note, true));
      const modifiers = ['Control', 'Meta', 'Shift'];
      const commandsAmong = (keys: string[]) => keys.filter((key) => !modifiers.includes(key));

      beginCreatedFileFocus('New.md');
      await userEvent.keyboard('ab');
      paste(row, 'cd');
      if (before) await userEvent.keyboard(before);
      reachedDocument.length = 0;
      await press(command);
      expect(commandsAmong(reachedDocument)).toEqual([]);
      await userEvent.keyboard('!');
      const created = takeTheCursor('New.md', await openPageWithClipboard('New.md'));
      expect(created.getText()).toBe(`${remaining}!`);

      row.focus();
      beginCreatedFileFocus('Next.md');
      await press(command);
      expect(commandsAmong(reachedDocument)).toHaveLength(1);
      expect(commandsAmong(reached)).toHaveLength(1);
    },
  );

  test.each(['z', 'a'])(
    '%s in the open page stays with it while letters wait for its new name',
    async (key) => {
      const source = openPage('old.md');
      const reached: string[] = [];
      source.view.dom.addEventListener('keydown', ({ key }) => reached.push(key));
      publishRenameFocusIdentity({ documentPath: 'old.md', mode: 'wysiwyg' });
      source.view.focus();
      beginDomOwnedRenameFocus('old.md', 'new.md');

      await userEvent.keyboard(`a${chord(key)}`);

      expect(reached).toEqual([mod, key]);
    },
  );

  test('the letters are in the new page as soon as it has the cursor, without another key', async () => {
    filesWithTheFocus();
    beginCreatedFileFocus('New.md');
    await userEvent.keyboard('ab');

    const created = openPage('New.md');
    publishRenameFocusIdentity({ documentPath: 'New.md', mode: 'wysiwyg' });
    created.view.focus();

    await expect.poll(() => created.getText()).toBe('ab');
  });

  test('keys typed before the server answers a rename reach the renamed page', async () => {
    const { reached } = filesWithTheFocus();
    publishRenameFocusIdentity({ documentPath: 'old.md', mode: 'wysiwyg' });
    const rename = beginExplicitRenameFocus('old.md');

    await userEvent.keyboard('be');
    resolveExplicitRenameFocus([{ fromPath: 'old.md', toPath: 'new.md' }], rename);
    await userEvent.keyboard('fore');

    expect(takeTheCursor('new.md').getText()).toBe('before');
    expect(reached).toEqual([]);
  });

  test.each(['ArrowDown', 'Tab', 'Escape'])(
    '%s works in Files as always and ends the wait, and what was typed before it stays with the new page',
    async (key) => {
      const { reached } = filesWithTheFocus();
      const other = openPage('other.md');
      beginCreatedFileFocus('New.md');

      await userEvent.keyboard(`ab{${key}}`);
      expect(reached).toEqual([key]);

      publishRenameFocusIdentity({ documentPath: 'other.md', mode: 'wysiwyg' });
      expect(takeTheCursor('New.md').getText()).toBe('ab');
      expect(other.getText()).toBe('');
    },
  );

  test('a page chosen meanwhile gets none of the letters', async () => {
    const { tree, reached } = filesWithTheFocus();
    beginCreatedFileFocus('New.md');
    await userEvent.keyboard('ab');

    tree.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    const other = takeTheCursor('other.md');
    await userEvent.keyboard('c');

    expect(other.getText()).toBe('');
    expect(reached).toEqual(['c']);
    expect(takeTheCursor('New.md').getText()).toBe('ab');
  });

  test.each(['while they wait', 'after a click elsewhere'])(
    'a new page that the server stores under another name gets the letters there, also %s',
    async (when) => {
      const { tree } = filesWithTheFocus();
      beginCreatedFileFocus('New.md');
      await userEvent.keyboard('ab');
      if (when === 'after a click elsewhere')
        tree.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));

      moveCreatedFileFocus('New.md', 'New-2.md');

      expect(takeTheCursor('New-2.md').getText()).toBe('ab');
    },
  );

  test.each(['at once', 'after a click elsewhere'])(
    'a refused name lets the letters go, also for a later page of that name, when it is refused %s',
    async (when) => {
      const { tree, reached } = filesWithTheFocus();
      const request = beginCreatedFileFocus('New.md');
      await userEvent.keyboard('ab');
      if (when === 'after a click elsewhere')
        tree.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));

      dropRenameFocus(request);
      await userEvent.keyboard('c');

      expect(reached).toEqual(['c']);
      expect(takeTheCursor('New.md').getText()).toBe('');
    },
  );

  test.each([
    { opensBeforeItIsMade: true, kept: '' },
    { opensBeforeItIsMade: false, kept: 'ab' },
  ])(
    'an address found to have no page drops the letters set aside for it, but keeps those of a page that was asked for: %o',
    async ({ opensBeforeItIsMade, kept }) => {
      const { tree } = filesWithTheFocus();
      beginCreatedFileFocus('New.md', { opensBeforeItIsMade });
      await userEvent.keyboard('ab');
      tree.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));

      dropTypingForRefusedPage('New.md');

      expect(takeTheCursor('New.md').getText()).toBe(kept);
    },
  );

  test('once a rename is confirmed, letters whose wait ends go into the renamed page, not into the old one still on screen', async () => {
    const { row } = filesWithTheFocus();
    const old = openPage('old.md');
    publishRenameFocusIdentity({ documentPath: 'old.md', mode: 'wysiwyg' });
    beginExplicitRenameFocus('old.md');
    await userEvent.keyboard('ab');
    resolveExplicitRenameFocus([{ fromPath: 'old.md', toPath: 'new.md' }]);

    row.blur();
    row.focus();

    expect(takeTheCursor('new.md').getText()).toBe('ab');
    expect(old.getText()).toBe('');
  });

  test('files named one after the other each get their own letters, whichever opens first', async () => {
    const { row } = filesWithTheFocus();
    for (const [path, letters] of [
      ['First.md', 'ab'],
      ['Second.md', 'cd'],
      ['Third.md', 'ef'],
    ] as const) {
      beginCreatedFileFocus(path);
      row.focus();
      await userEvent.keyboard(letters);
    }

    expect(takeTheCursor('Second.md').getText()).toBe('cd');
    expect(takeTheCursor('First.md').getText()).toBe('ab');
    expect(takeTheCursor('Third.md').getText()).toBe('ef');
  });

  test('a name refused while the next file waits takes only its own letters with it', async () => {
    filesWithTheFocus();
    const first = beginCreatedFileFocus('First.md');
    await userEvent.keyboard('ab');
    beginCreatedFileFocus('Second.md');
    await userEvent.keyboard('cd');

    dropRenameFocus(first);
    await userEvent.keyboard('e');

    expect(takeTheCursor('Second.md').getText()).toBe('cde');
    expect(takeTheCursor('First.md').getText()).toBe('');
  });

  test('a file named again gets only what is typed after its last naming', async () => {
    const { tree } = filesWithTheFocus();
    beginCreatedFileFocus('New.md');
    await userEvent.keyboard('ab');
    tree.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));

    beginCreatedFileFocus('New.md');
    await userEvent.keyboard('cd');

    expect(takeTheCursor('New.md').getText()).toBe('cd');
  });

  test.each(['wysiwyg', 'source'] as const)(
    'letters whose wait ended before anybody knew that the page opens as %s go into that editor, not into the hidden one',
    async (shown) => {
      filesWithTheFocus();
      beginCreatedFileFocus('New.md');
      await userEvent.keyboard('ab{ArrowDown}');

      const visual = openPage('New.md');
      const source = new EditorView({ parent: document.body });
      registerFullPageCmView('New.md', source, 'sourceEditor', fullPageCmCommands);
      onTestFinished(() => {
        unregisterFullPageCmView('New.md', source);
        source.destroy();
      });
      for (const [mode, dom] of [
        ['source', source.contentDOM],
        ['wysiwyg', visual.view.dom],
      ] as const)
        claimRenameFocus('New.md', mode, mode === shown, {}, dom, true, () => dom.focus());

      expect({ source: source.state.doc.toString(), wysiwyg: visual.getText() }).toEqual({
        source: '',
        wysiwyg: '',
        [shown]: 'ab',
      });
    },
  );

  test.each(['while they wait', 'after a click elsewhere'])(
    'letters stay out of a page of the same name in another brain that opens %s',
    async (when) => {
      const { tree } = filesWithTheFocus();
      beginCreatedFileFocus('New.md');
      await userEvent.keyboard('ab');
      if (when === 'after a click elsewhere')
        tree.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));

      switchBrainScope({ brainPath: '/other' });
      onTestFinished(() => switchBrainScope({ brainPath: null }));

      expect(takeTheCursor('New.md').getText()).toBe('');
    },
  );

  test('without an answer Files gets its keys back after half a minute', async () => {
    const { reached } = filesWithTheFocus();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    beginCreatedFileFocus('New.md');
    await userEvent.keyboard('a');
    expect(reached).toEqual([]);

    vi.advanceTimersByTime(30_000);
    await userEvent.keyboard('b');

    expect(reached).toEqual(['b']);
  });

  test.each(['Board.excalidraw', 'Flow.mmd'])(
    'Files keeps its keys for a new %s, which opens without a cursor',
    async (path) => {
      const { reached } = filesWithTheFocus();
      beginCreatedFileFocus(path);
      await userEvent.keyboard('a');
      expect(reached).toEqual(['a']);
    },
  );

  test('a name field in Files keeps what is typed into it', async () => {
    const { field } = filesWithTheFocus();
    beginCreatedFileFocus('New.md');
    field.focus();
    await userEvent.keyboard('ab');
    expect(field.value).toBe('ab');
  });
});
