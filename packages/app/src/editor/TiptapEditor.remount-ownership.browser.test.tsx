import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Messages } from '@lingui/core';
import { act, cleanup } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Activity, Suspense } from 'react';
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
import { createEditorClipboard } from './clipboard';
import { CARET_LABEL_VISIBLE_MS } from './cursor-label-visibility';
import { __resetCacheForTests, mountTiptapEditor, type TiptapCacheEntry } from './editor-cache';
import { __resetMountPromiseCache } from './mount-promise';
import { buildExtensionList, TiptapEditor } from './TiptapEditor';
import { seedFragmentParagraph } from './y-fragment-seed.test-helper';
import { toRelativePosition, ySyncPositions } from './ysync-positions';

const DOC_NAME = 'remount-ownership-doc';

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

  function tree(mountKey: string, mode: 'visible' | 'hidden' | 'source' = 'visible') {
    return (
      <PageListProvider enabled={false}>
        <Activity mode={mode === 'hidden' ? 'hidden' : 'visible'}>
          <Suspense fallback={null}>
            <TiptapEditor
              key={mountKey}
              provider={entry.provider}
              isSourceMode={mode === 'source'}
              portalTarget={portalTarget}
            />
          </Suspense>
        </Activity>
      </PageListProvider>
    );
  }

  async function mount(key: string) {
    let view: ReturnType<typeof renderWithI18n> | undefined;
    await act(async () => {
      view = renderWithI18n(tree(key));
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

  test('a page that comes back after another one was closed keeps a line wrapped by hand, on screen and while one types', async () => {
    const { editor, provider } = entry;
    const result = await mount('doc');
    editor.view.dispatch(editor.state.tr.insertText('Cold start\n', 1));
    await act(async () => {
      result.rerender(tree('doc', 'hidden'));
    });
    new Editor({
      element: document.createElement('div'),
      extensions: buildExtensionList({
        provider,
        clipboard: createEditorClipboard({}),
        ctorStart: 0,
      }),
    }).destroy();

    await act(async () => {
      result.rerender(tree('doc'));
    });
    const topOf = (pos: number) => editor.view.coordsAtPos(pos).top;
    expect(topOf(editor.state.doc.content.size - 1)).toBeGreaterThan(topOf(1));

    editor.view.focus();
    editor.commands.setTextSelection(1 + 'Cold start'.length);
    await userEvent.keyboard('x');
    expect(editor.state.doc.textContent).toBe('Cold startx\nWarm destination');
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
