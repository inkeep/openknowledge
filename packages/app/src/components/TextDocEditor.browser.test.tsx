import type { HocuspocusProvider } from '@hocuspocus/provider';
import { within } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { publishAskComposerHeight } from '@/editor/ask-composer-inset';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { getFullPageCmEntryForDoc, getMarkdownSourceViewForDoc } from '@/editor/full-page-cm-views';
import { revealSearchHit } from '@/editor/reveal-search-hit';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TextDocEditor } from './TextDocEditor';
import { loadCodeHighlight } from './text-viewer-languages';

const DOC_NAME = 'notes/scratch.txt';

const HOST_SELECTOR = FULL_PAGE_CM_HOST_SELECTORS.textDocEditor;

function mountTextDocEditor(documentPath = DOC_NAME) {
  const document = new Y.Doc();
  const awareness = new Awareness(document);
  const provider = {
    document,
    awareness,
    on() {},
    off() {},
  } as unknown as HocuspocusProvider;
  const view = renderWithI18n(<TextDocEditor documentPath={documentPath} provider={provider} />);
  onTestFinished(() => {
    view.unmount();
    awareness.destroy();
    document.destroy();
  });
  return view;
}

const CONTROL_DOC_NAME = 'notes/c1\u0085ctl.txt';

describe('TextDocEditor accessible name', () => {
  test('shows a control character in the file name as a visible escape', () => {
    const { container } = mountTextDocEditor(CONTROL_DOC_NAME);

    const labels = [...container.querySelectorAll('[aria-label]')].map((element) =>
      element.getAttribute('aria-label'),
    );
    expect(labels).toContain('c1\\u0085ctl.txt — text editor');
    expect(labels.join('')).not.toContain('\u0085');
  });
});

describe('TextDocEditor host contract', () => {
  test('names the CodeMirror textbox', async () => {
    const { container, unmount } = mountTextDocEditor();

    expect(
      await within(container).findByRole('textbox', { name: 'scratch.txt — text editor' }),
    ).toBe(container.querySelector('.cm-content'));

    unmount();
  });

  test('shows syntax colors in a Rakefile inside a folder', async () => {
    await loadCodeHighlight('Rakefile', '', null);
    const path = 'tools/Rakefile';
    const { container } = mountTextDocEditor(path);
    const view = getFullPageCmEntryForDoc(path)?.view;
    if (!view) throw new Error('the text editor did not mount');
    view.dispatch({ changes: { from: 0, insert: 'puts "ready"' } });
    const text = within(container).getByRole('textbox');
    const colors = () =>
      Array.from(text.querySelectorAll('span'), (token) => getComputedStyle(token).color);
    await expect.poll(() => new Set(colors()).size).toBeGreaterThan(1);
  });

  test('the replace keys open Find with its Replace field, and are kept from the browser in that field too', async () => {
    const { container } = mountTextDocEditor();
    const keptFromBrowser: boolean[] = [];
    const listening = new AbortController();
    onTestFinished(() => listening.abort());
    window.addEventListener(
      'keydown',
      ({ key, defaultPrevented }) => {
        if (key !== 'Control' && key !== 'Meta' && key !== 'Alt')
          keptFromBrowser.push(defaultPrevented);
      },
      { signal: listening.signal },
    );
    const replaceKeys = /Mac/.test(navigator.platform)
      ? '{Meta>}{Alt>}f{/Alt}{/Meta}'
      : '{Control>}h{/Control}';

    await userEvent.click(within(container).getByRole('textbox'));
    await userEvent.keyboard(replaceKeys);
    const replace = await within(container).findByRole('textbox', { name: 'Replace' });
    expect(within(container).getByRole('textbox', { name: 'Find' })).toBe(document.activeElement);
    await userEvent.click(replace);
    await userEvent.keyboard(replaceKeys);
    expect(keptFromBrowser).toEqual([true, true]);
  });

  test('the last line of a long file scrolls clear of the Ask AI box', () => {
    const askBoxHeight = 90;
    publishAskComposerHeight(askBoxHeight);
    onTestFinished(() => publishAskComposerHeight(null));
    const { container } = mountTextDocEditor();
    Object.assign(container.style, { position: 'fixed', inset: '0 0 auto', height: '300px' });
    const view = getFullPageCmEntryForDoc(DOC_NAME)?.view;
    if (view === undefined) throw new Error('the text editor did not mount');
    view.dispatch({ changes: { from: 0, insert: `${'line\n'.repeat(200)}last line` } });

    view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;

    const lastLine = view.coordsAtPos(view.state.doc.length);
    expect(view.scrollDOM.scrollTop).toBeGreaterThan(0);
    expect(lastLine?.bottom).toBeLessThanOrEqual(
      container.getBoundingClientRect().bottom - askBoxHeight,
    );
  });

  test('a search result marks its words where they run over a line break, with the cursor behind them', async () => {
    window.location.hash = `#/${DOC_NAME}`;
    onTestFinished(() => {
      window.location.hash = '';
    });
    const { container } = mountTextDocEditor();
    const view = getFullPageCmEntryForDoc(DOC_NAME)?.view;
    if (view === undefined) throw new Error('the text editor did not mount');
    view.dispatch({ changes: { from: 0, insert: 'Read the water\nlevel at noon.\n' } });

    revealSearchHit(DOC_NAME, 'water level', 'Read the water level at noon.');

    await expect
      .poll(() =>
        [...container.querySelectorAll('.cm-searchMatch-selected')].map((mark) => mark.textContent),
      )
      .toEqual(['water', 'level']);
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe('Read the water\nlevel');
  });

  test('registers its CodeMirror under the text document host until unmount', () => {
    const { container, unmount } = mountTextDocEditor();

    expect(container.querySelector(HOST_SELECTOR)).not.toBeNull();
    const entry = getFullPageCmEntryForDoc(DOC_NAME);

    expect(
      entry,
      'an editable text doc that registers nothing is unreachable from the composer caret reveal, ' +
        'so opening the composer over a mid-document caret buries it',
    ).not.toBeNull();
    expect(entry?.host).toBe('textDocEditor');
    expect(
      entry?.view.scrollDOM,
      'the registered view must be the CodeMirror this component mounted, and its scrollDOM must ' +
        'be the element the textDocEditor scrollport selector matches',
    ).toBe(container.querySelector(`${HOST_SELECTOR} .cm-scroller`));

    expect(
      getMarkdownSourceViewForDoc(DOC_NAME),
      'a text doc CodeMirror holds no markdown, so the markdown outline and landing resolvers must ' +
        'not find it here',
    ).toBeNull();

    unmount();

    expect(
      getFullPageCmEntryForDoc(DOC_NAME),
      'a registration that outlives its view leaves the reveal scrolling a destroyed CodeMirror',
    ).toBeNull();
  });
});
