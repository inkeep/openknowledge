import type { HocuspocusProvider } from '@hocuspocus/provider';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { type ReactNode, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  __resetCacheForTests,
  __resetRenameSnapshotStore,
  captureRenameSnapshots,
  mountTiptapEditor,
  peekRenameSnapshot,
} from '@/editor/editor-cache';
import { setEditorPath } from '@/editor/extensions/doc-context';
import { ImageInlineZoom } from '@/editor/extensions/image-inline-zoom';
import { toast } from '@/lib/toast';
import { imageRequestsDuring } from '../../tests/foundation/image-requests.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { WarmContentFallback } from './WarmContentFallback';

const NOTICE =
  "Some typing wasn't entered because the document was still loading. Check your document and try again.";

function DuringCommit({ run, children }: { run: () => void; children: ReactNode }) {
  useLayoutEffect(run, [run]);
  return children;
}

function loadingPage(isActive: boolean) {
  return (
    <>
      <BaseToaster />
      <WarmContentFallback html="<p>hello</p>" isActive={isActive} />
    </>
  );
}

const COPIED_PAGE = '<p><a href="#/other.md">a copied link</a></p>';

function Pane({ isActive, typesDuringCommit }: { isActive: boolean; typesDuringCommit?: boolean }) {
  useLayoutEffect(() => {
    if (typesDuringCommit) fireEvent.keyDown(document.body, { key: 'x' });
  }, [typesDuringCommit]);
  return loadingPage(isActive);
}

test('the copied page shows while its editor loads, out of reach of clicks and screen readers, and loading is announced', () => {
  let statusDuringCommit: string | null = null;
  render(
    <DuringCommit
      run={() => {
        statusDuringCommit = document.querySelector('[role="status"]')?.textContent ?? null;
      }}
    >
      <WarmContentFallback html={COPIED_PAGE} isActive />
    </DuringCommit>,
  );

  const link = screen.getByText('a copied link');
  expect(link).toBeVisible();
  expect(link.closest('.tiptap-editor .tiptap.ProseMirror')?.innerHTML).toBe(COPIED_PAGE);
  expect(link.closest('[aria-hidden="true"]')).not.toBeNull();
  const { left, top, width, height } = link.getBoundingClientRect();
  expect(document.elementFromPoint(left + width / 2, top + height / 2)).not.toBe(link);

  const badge = screen.getByTestId('warm-content-loading-badge');
  expect(badge.textContent).toBe('Loading document');
  expect(badge.closest('[aria-busy="true"]')).not.toBeNull();
  expect(badge.closest('[aria-hidden="true"]')).toBeNull();

  expect(statusDuringCommit).toBe('');
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Loading document');
  expect(status.closest('[aria-busy="true"]')).toBeNull();
});

test('a page that loads without a copy to show announces it once', () => {
  render(<WarmContentFallback html={null} isActive />);

  expect(screen.getByRole('status').textContent).toBe('Loading document');
});

describe('typing refused while the copied page shows', () => {
  beforeEach(() => {
    toast.clearAll();
  });

  afterEach(() => {
    toast.clearAll();
    cleanup();
    vi.restoreAllMocks();
  });

  test.each([
    ['paste', () => fireEvent.paste(document.body)],
    ['composition', () => fireEvent.compositionStart(document.body)],
    [
      'beforeinput',
      () =>
        fireEvent(
          document.body,
          new InputEvent('beforeinput', { bubbles: true, data: 'x', inputType: 'insertText' }),
        ),
    ],
  ])('a %s is answered with the notice', async (_name, attempt) => {
    render(loadingPage(true));
    attempt();
    expect(await screen.findByText(NOTICE)).toBeTruthy();
  });

  test('a character typed the moment the copy appears is answered with the notice', async () => {
    const typeX = () => {
      fireEvent.keyDown(document.body, { key: 'x' });
    };
    render(<DuringCommit run={typeX}>{loadingPage(true)}</DuringCommit>);
    expect(await screen.findByText(NOTICE)).toBeTruthy();
  });

  test('an Option character on a Mac is answered with the notice', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    render(loadingPage(true));
    fireEvent.keyDown(document.body, { key: 'é', altKey: true });
    expect(await screen.findByText(NOTICE)).toBeTruthy();
  });

  test('keys that lose no text raise no notice, and the next lost character still does', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    const shown = vi.spyOn(toast, 'show');
    const { rerender } = render(<Pane isActive={false} />);
    fireEvent.keyDown(document.body, { key: 'x' });
    expect(shown, 'in a pane that does not own typing').not.toHaveBeenCalled();

    rerender(<Pane isActive />);
    for (const key of [
      { key: 's', metaKey: true },
      { key: 's', ctrlKey: true },
      { key: 'x', altKey: true },
      { key: 'ArrowLeft', altKey: true },
      { key: 'ArrowLeft' },
    ]) {
      fireEvent.keyDown(document.body, key);
      expect(shown, JSON.stringify(key)).not.toHaveBeenCalled();
    }

    const textarea = document.createElement('textarea');
    const button = document.createElement('button');
    const link = document.createElement('a');
    link.href = '/other';
    const ariaButton = document.createElement('div');
    ariaButton.setAttribute('role', 'button');
    const controls = [textarea, button, link, ariaButton];
    document.body.append(...controls);
    try {
      for (const control of controls) {
        for (const key of ['x', 'Enter', ' ']) fireEvent.keyDown(control, { key });
        expect(shown, control.outerHTML).not.toHaveBeenCalled();
      }
    } finally {
      for (const control of controls) control.remove();
    }

    rerender(<Pane isActive={false} typesDuringCommit />);
    expect(shown, 'as the pane stops owning typing').not.toHaveBeenCalled();
    rerender(<Pane isActive />);

    const altGraph = new KeyboardEvent('keydown', {
      key: '€',
      ctrlKey: true,
      altKey: true,
      modifierAltGraph: true,
      bubbles: true,
    });
    expect(altGraph.getModifierState('AltGraph')).toBe(true);
    fireEvent(document.body, altGraph);
    expect(await screen.findByText(NOTICE)).toBeTruthy();
  });
});

describe('captureRenameSnapshots — inline images', () => {
  afterEach(() => {
    cleanup();
    __resetCacheForTests();
    __resetRenameSnapshotStore();
  });

  test.each([
    {
      image: 'written relative to its page is asked for by the resolved address',
      written: './assets/renamed.svg',
      shown: '/journal/assets/renamed.svg',
      requested: ['/journal/assets/renamed.svg'],
    },
    {
      image: 'whose path climbs above the top folder is not asked for',
      written: '../../renamed-above.svg',
      shown: '/renamed-above.svg',
      requested: [],
    },
  ])('while a renamed page opens, an image $image', async ({ written, shown, requested }) => {
    const fromPath = 'journal/today.md';
    const toPath = 'archive/today.md';
    const ydoc = new Y.Doc();
    ydoc.getText('source').insert(0, `Before ![Plan](${written}) after`);
    const container = document.body.appendChild(document.createElement('div'));
    onTestFinished(() => container.remove());
    mountTiptapEditor({
      documentPath: fromPath,
      container,
      factory: (element) => ({
        editor: new Editor({
          element,
          extensions: [StarterKit, ImageInlineZoom.configure({ inline: true })],
          content: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: 'Before ' },
                  { type: 'image', attrs: { src: written, alt: 'Plan' } },
                ],
              },
            ],
          },
          onBeforeCreate: ({ editor }) => setEditorPath(editor, fromPath),
        }),
        ydoc,
        ytext: ydoc.getText('source'),
        provider: { document: ydoc } as unknown as HocuspocusProvider,
      }),
    });

    const asked = await imageRequestsDuring({ written, shown }, async () => {
      captureRenameSnapshots([{ fromPath, toPath }]);
      render(<WarmContentFallback html={peekRenameSnapshot(toPath)?.html ?? ''} isActive />);
      const image = page.getByAltText('Plan');
      await expect.element(image).toHaveProperty('naturalWidth', requested.length === 0 ? 0 : 8);
    });

    expect(asked).toEqual(requested);
  });
});
