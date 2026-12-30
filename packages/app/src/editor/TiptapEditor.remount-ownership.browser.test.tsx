import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Messages } from '@lingui/core';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Activity, type ComponentProps, Suspense } from 'react';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { PageListProvider } from '@/components/PageListContext';
import { i18n } from '@/lib/i18n';
import russian from '@/locales/ru/messages.json';
import { PresenceBar } from '@/presence/PresenceBar';
import type { HumanParticipant } from '@/presence/participant-model';
import {
  advanceTime,
  makeTimeSkippable,
  useControlledTime,
} from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { registerEditor, unregisterEditor } from './active-editor';
import { createEditorClipboard } from './clipboard';
import { CARET_LABEL_VISIBLE_MS } from './cursor-label-visibility';
import {
  __resetCacheForTests,
  __resetRenameSnapshotStore,
  mountTiptapEditor,
  storeRenameSnapshot,
  type TiptapCacheEntry,
} from './editor-cache';
import { __resetMountPromiseCache } from './mount-promise';
import {
  beginDomOwnedRenameFocus,
  clearRenameFocusIdentity,
  publishRenameFocusIdentity,
} from './rename-focus-intent';
import { buildExtensionList, TiptapEditor } from './TiptapEditor';
import { seedFragmentParagraph } from './y-fragment-seed.test-helper';
import { toRelativePosition, ySyncPositions } from './ysync-positions';

const DOC_NAME = 'remount-ownership-doc';

type ClaimedFocus = Pick<
  ComponentProps<typeof TiptapEditor>,
  'canClaimRenameFocus' | 'renameFocusSettled'
>;

type DocumentContext = ReturnType<typeof import('./DocumentContext').useDocumentContext>;

vi.mock('./DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./DocumentContext')>()),
  useDocumentContext: () =>
    ({
      principal: null,
      activeProvider: null,
      activePath: DOC_NAME,
      recycleDocument: () => {},
      openTarget: () => {},
      systemProvider: null,
    }) satisfies Pick<
      DocumentContext,
      | 'principal'
      | 'activeProvider'
      | 'activePath'
      | 'recycleDocument'
      | 'openTarget'
      | 'systemProvider'
    >,
}));

function makeProvider(ydoc: Y.Doc): HocuspocusProvider {
  return {
    document: ydoc,
    awareness: new Awareness(ydoc),
    configuration: { name: DOC_NAME },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

describe('TiptapEditor remount over one cached editor', () => {
  let portalTarget: HTMLElement;
  let entry: TiptapCacheEntry;

  beforeEach(() => {
    const construction = document.createElement('div');
    portalTarget = document.createElement('div');
    portalTarget.style.display = 'contents';
    const ydoc = new Y.Doc();
    seedFragmentParagraph(ydoc, 'Warm destination');
    const provider = makeProvider(ydoc);
    const editor = new Editor({
      element: construction,
      extensions: buildExtensionList({
        provider,
        clipboard: createEditorClipboard({}),
        ctorStart: 0,
      }),
    });
    entry = mountTiptapEditor({
      documentPath: DOC_NAME,
      container: construction,
      factory: () => ({
        editor,
        ydoc,
        ytext: ydoc.getText('source'),
        provider,
      }),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    __resetMountPromiseCache();
    __resetCacheForTests();
    entry.provider.awareness?.destroy();
    entry.ydoc.destroy();
  });

  function tree(
    mountKey: string,
    mode: 'visible' | 'hidden' | 'source' = 'visible',
    focus?: ClaimedFocus,
  ) {
    return (
      <PageListProvider enabled={false}>
        <Activity mode={mode === 'hidden' ? 'hidden' : 'visible'}>
          <Suspense fallback={null}>
            <TiptapEditor
              key={mountKey}
              provider={entry.provider}
              isSourceMode={mode === 'source'}
              portalTarget={portalTarget}
              {...focus}
            />
          </Suspense>
        </Activity>
      </PageListProvider>
    );
  }

  async function mount(key: string, focus?: ClaimedFocus) {
    let view: ReturnType<typeof renderWithI18n> | undefined;
    await act(async () => {
      view = renderWithI18n(tree(key, 'visible', focus));
    });
    assert(view);
    await expect.element(page.getByText('Warm destination')).toBeVisible();
    return view;
  }

  function attachedEditorDom(): HTMLElement {
    return entry.editor.view.dom;
  }

  test('switching to Markdown cancels a link shortcut before the selection toolbar appears', async ({
    onTestFinished,
  }) => {
    const result = await mount('doc');
    const { editor } = entry;
    vi.stubGlobal('okDesktop', {});
    const clipboard = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue('');
    onTestFinished(() => clipboard.mockRestore());
    editor.view.focus();
    useControlledTime();
    editor.commands.setTextSelection({ from: 1, to: 5 });
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    expect(clipboard).toHaveBeenCalled();
    const toolbar = page.getByRole('toolbar', { name: 'Selection' });
    expect(toolbar.query()).toBeNull();

    result.rerender(tree('doc', 'source'));
    await advanceTime(1000);
    expect(toolbar.query()).toBeNull();
    editor.view.dom.blur();
    result.rerender(tree('doc'));
    await advanceTime(1000);
    expect(toolbar.query()).toBeNull();
    editor.view.focus();
    await advanceTime(1000);
    expect(editor.state.selection.toJSON()).toMatchObject({ anchor: 1, head: 5 });
    expect(toolbar.getByRole('button', { name: 'Insert link' }).query()).not.toBeNull();
  });

  test('hover reveals a translated peer label and parking releases it until the editor returns', async ({
    onTestFinished,
  }) => {
    makeTimeSkippable();
    i18n.load('ru', russian.messages as unknown as Messages);
    i18n.activate('ru');
    const remote = new Awareness(new Y.Doc());
    onTestFinished(() => {
      remote.doc.destroy();
      i18n.activate('en');
    });
    const result = await mount('doc');
    const sync = ySyncPositions(entry.editor.state);
    const awareness = entry.provider.awareness;
    assert(sync && awareness);
    const peer: HumanParticipant = {
      kind: 'human',
      clientId: remote.clientID,
      tabCount: 1,
      currentDoc: DOC_NAME,
      lastActiveAt: 1,
      user: {
        type: 'human',
        tabId: 'nick-tab',
        principalId: 'nick',
        color: '#2563eb',
        name: 'Guest',
        fallbackRole: 'guest',
      },
    };
    const head = toRelativePosition(sync, 5);
    remote.setLocalState({ user: peer.user, cursor: { anchor: head, head } });
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(remote, [remote.clientID]), 'remote');
    const label = () => portalTarget.querySelector('.collaboration-cursor__label');
    await expect.poll(() => label()?.textContent).toBe('Гость');
    const first = label();
    assert(first);
    await advanceTime(CARET_LABEL_VISIBLE_MS);
    expect(first).not.toHaveClass('is-temporarily-visible');
    const avatars = renderWithI18n(<PresenceBar current={[peer]} crossDoc={[]} />);
    await page.getByRole('button', { name: 'Следовать · Гость' }).hover();
    expect(first).toHaveClass('is-temporarily-visible');
    avatars.unmount();
    await act(async () => result.rerender(tree('doc', 'hidden')));
    await expect.poll(() => first.parentElement).toBeNull();
    act(() => i18n.activate('en'));
    expect(first).toHaveTextContent('Гость');
    await act(async () => result.rerender(tree('doc')));
    await expect.poll(() => label()?.textContent).toBe('Guest');
  });

  test('a keyed remount keeps the editor in the document and inside the portal target', async () => {
    const result = await mount('new-doc');
    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);

    await act(async () => {
      result.rerender(tree('listed-doc'));
    });

    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);
    expect(attachedEditorDom().closest('[data-ok-editor-parking]')).toBeNull();
  });

  test('words typed right through two renames stand where one was writing, though another page left its cursor under the new name', async ({
    onTestFinished,
  }) => {
    const { editor } = entry;
    const underFirstName = new Y.Doc();
    Y.applyUpdate(underFirstName, Y.encodeStateAsUpdate(entry.ydoc));
    const element = document.body.appendChild(document.createElement('div'));
    const beforeTheRename = new Editor({
      element,
      extensions: buildExtensionList({
        provider: makeProvider(underFirstName),
        clipboard: createEditorClipboard({}),
        ctorStart: 0,
      }),
    });
    registerEditor('first-name', beforeTheRename);
    onTestFinished(() => {
      clearRenameFocusIdentity();
      __resetRenameSnapshotStore();
    });
    publishRenameFocusIdentity({ documentPath: 'first-name', mode: 'wysiwyg' });
    beforeTheRename.commands.setTextSelection('Warm '.length + 1);
    beforeTheRename.view.focus();
    beginDomOwnedRenameFocus('first-name', DOC_NAME);
    storeRenameSnapshot(DOC_NAME, {
      html: null,
      scrollTop: 0,
      selection: { type: 'text', anchor: 2, head: 2 },
    });
    publishRenameFocusIdentity({ documentPath: DOC_NAME, mode: 'wysiwyg' });
    unregisterEditor('first-name', beforeTheRename);
    beforeTheRename.destroy();
    underFirstName.destroy();
    element.remove();

    const arriving = { canClaimRenameFocus: true, renameFocusSettled: false };
    const result = await mount('doc', arriving);
    await userEvent.keyboard('one ');
    await expect.poll(() => editor.getText()).toBe('Warm one destination');
    await act(async () =>
      result.rerender(tree('doc', 'visible', { ...arriving, renameFocusSettled: true })),
    );
    await userEvent.keyboard('two ');

    await expect.poll(() => editor.getText()).toBe('Warm one two destination');
  });

  test('hiding the Activity still parks the editor, and revealing it restores the editor', async () => {
    const result = await mount('doc');
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);

    await act(async () => {
      result.rerender(tree('doc', 'hidden'));
    });
    expect(attachedEditorDom().isConnected).toBe(false);
    expect(attachedEditorDom().closest('[data-ok-editor-parking]')).not.toBeNull();

    await act(async () => {
      result.rerender(tree('doc'));
    });
    expect(attachedEditorDom().isConnected).toBe(true);
    expect(portalTarget.contains(attachedEditorDom())).toBe(true);
  });
});
