import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { AllSelection, NodeSelection, type Selection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';
import { buildAxisSelection } from './table-controls/table-axis-selection';

const ANDROID = vi.hoisted(() => {
  const identity = {
    platform: 'Linux armv81',
    userAgent:
      'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36',
  };
  for (const [key, value] of Object.entries(identity))
    Object.defineProperty(navigator, key, { configurable: true, get: () => value });
  return identity;
});

const PHONES = {
  Android: ANDROID,
  iPhone: {
    platform: 'iPhone',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  },
};

const DESKTOP = {
  platform: 'Linux x86_64',
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
};

const RUNAWAY_REBUILDS = 200;

const manager = new MarkdownManager({ extensions: coreExtensions });

function openOnPhone(phone: typeof ANDROID) {
  const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(phone.platform);
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(phone.userAgent);
  onTestFinished(() => {
    platform.mockRestore();
    userAgent.mockRestore();
  });
  const editor = new Editor({ extensions: sharedExtensions, content: manager.parse('Start\n') });
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <PageListProvider enabled={false}>
      <EditorContent editor={editor} />
    </PageListProvider>,
  );
  act(() => editor.view.focus());
  expect(editor.isFocused).toBe(true);

  let rebuilds = 0;
  const observer = new MutationObserver((records) => {
    rebuilds += records.length;
    if (rebuilds <= RUNAWAY_REBUILDS) return;
    platform.mockReturnValue(DESKTOP.platform);
    userAgent.mockReturnValue(DESKTOP.userAgent);
  });
  observer.observe(editor.view.dom, { childList: true });
  onTestFinished(() => observer.disconnect());

  return {
    editor,
    rebuilds: () => rebuilds,
    show: (source: string) => act(() => editor.commands.setContent(manager.parse(source))),
    markdown: () => manager.serialize(editor.getJSON()),
  };
}

const BLOCKS = {
  'a callout': {
    source: '> [!NOTE] Packing list\n> Bring warm boots\n',
    texts: ['Bring warm boots'],
    callouts: 1,
  },
  'a callout inside a callout': {
    source:
      '<Callout>\n\nBring warm boots\n\n<Callout>\n\nCheck the forecast\n\n</Callout>\n\n</Callout>\n',
    texts: ['Bring warm boots', 'Check the forecast'],
    callouts: 2,
  },
  'a code block': {
    source: '```js\nconst boots = "warm";\n```\n',
    texts: ['const boots'],
    callouts: 0,
  },
};

for (const [name, phone] of Object.entries(PHONES)) {
  for (const [block, { source, texts, callouts }] of Object.entries(BLOCKS)) {
    test(`${name} shows ${block} in a focused page and leaves the text alone`, async () => {
      const { editor, rebuilds, show, markdown } = openOnPhone(phone);
      const wrapped = `${source}\nThe plan for a day: ski in the daytime,\nthen do one evening activity.\n`;

      show(wrapped);

      for (const text of [...texts, 'The plan for a day'])
        await expect.element(page.getByText(text, { exact: false })).toBeVisible();
      expect(editor.view.dom.querySelectorAll('[data-component-name$="Callout"]')).toHaveLength(
        callouts,
      );
      expect(rebuilds()).toBeLessThan(RUNAWAY_REBUILDS);
      expect(markdown()).toBe(wrapped);
    });
  }

  test(`${name} native Enter splits a line in a code block and keeps typing on the new line`, async () => {
    const { editor, show, markdown } = openOnPhone(phone);
    show('```\nfirst second\nthird\n```\n');
    await expect.element(page.getByText(/first second/)).toBeVisible();
    act(() => {
      editor.commands.setTextSelection(1 + 'first'.length);
      editor.view.focus();
    });

    editNatively('insertParagraph');
    await vi.waitFor(() => expect(markdown()).toBe('```\nfirst\n second\nthird\n```\n'));
    editNatively('insertText', 'X');

    await vi.waitFor(() => expect(markdown()).toBe('```\nfirst\nX second\nthird\n```\n'));
  });

  test.each([
    ['Delete', '> [!NOTE]\n> Bring for a day\n', { command: 'Delete' }],
    ['typed text', '> [!NOTE]\n> Bring Xfor a day\n', { text: 'X' }],
  ])(
    `${name} native %s from a callout into the text below keeps one callout`,
    async (_, expected, edit) => {
      const { editor, show, markdown } = openOnPhone(phone);
      show('> [!NOTE]\n> Bring warm boots\n\nThe plan for a day\n');
      await expect.element(page.getByText('The plan for a day')).toBeVisible();
      act(() => {
        editor.commands.setTextSelection({
          from: textPosition(editor, 'warm boots'),
          to: textPosition(editor, 'for a day'),
        });
        editor.view.focus();
      });

      await editThroughTheBrowser(edit);

      await vi.waitFor(() => expect(markdown()).toBe(expected));
    },
  );
}

const CALLOUT_AND_TEXT = '> [!NOTE]\n> Bring warm boots\n\nThe plan for a day\n';

function selectNodeAround(editor: Editor, text: string, typeName: string): Selection {
  const $inside = editor.state.doc.resolve(textPosition(editor, text));
  for (let depth = $inside.depth; depth > 0; depth -= 1)
    if ($inside.node(depth).type.name === typeName)
      return NodeSelection.create(editor.state.doc, $inside.before(depth));
  throw new Error(`No ${typeName} around ${text}`);
}

test.each<[string, string, (editor: Editor) => Selection | null]>([
  ['the whole page', CALLOUT_AND_TEXT, ({ state }) => new AllSelection(state.doc)],
  [
    'a row of table cells',
    '| Item | Count |\n| --- | --- |\n| Boots | 2 |\n| Hats | 3 |\n',
    (editor) => buildAxisSelection(editor.state.doc, textPosition(editor, 'Boots'), 'row'),
  ],
  [
    'a selected callout',
    CALLOUT_AND_TEXT,
    (editor) => selectNodeAround(editor, 'Bring warm boots', 'jsxComponent'),
  ],
])(
  'two texts in a row from an emoji panel or dictation over %s do what the same key presses do',
  async (_, source, selectionIn) => {
    const { editor, show, markdown } = openOnPhone(ANDROID);
    const selectAfresh = () => {
      show(source);
      act(() => {
        const selection = selectionIn(editor);
        if (selection === null) throw new Error('Nothing to select');
        editor.view.dispatch(editor.state.tr.setSelection(selection));
        editor.view.focus();
      });
    };
    selectAfresh();
    await userEvent.keyboard('Hey you');
    const typed = { markdown: markdown(), selection: editor.state.selection.toJSON() };
    expect(typed.markdown).not.toBe(source);

    selectAfresh();
    await editThroughTheBrowser({ text: 'Hey' });
    await editThroughTheBrowser({ text: ' you' });

    await vi.waitFor(() =>
      expect({ markdown: markdown(), selection: editor.state.selection.toJSON() }).toEqual(typed),
    );
  },
);

async function editThroughTheBrowser(edit: { command: string } | { text: string }): Promise<void> {
  if ('text' in edit) {
    await cdp().send('Input.insertText', edit);
    return;
  }
  await cdp().send('Input.dispatchKeyEvent', { type: 'rawKeyDown', commands: [edit.command] });
  await cdp().send('Input.dispatchKeyEvent', { type: 'keyUp' });
}

function editNatively(command: 'insertParagraph' | 'insertText', value?: string): void {
  // oxlint-disable-next-line typescript/no-deprecated -- execCommand runs the browser's own editing on the current selection, the DOM change a phone keyboard leaves for the editor to read
  document.execCommand(command, false, value);
}

test('a letter taken off the end of a link, which Android reports late, is typed anew in the link', async () => {
  const { editor, show, markdown } = openOnPhone(PHONES.Android);
  show('see the [guidd](https://example.com/guide)\n');
  act(() => void editor.commands.setTextSelection(editor.state.doc.content.size - 1));
  const textRightAfter = vi.fn(() => editor.state.doc.textContent);
  editor.view.dom.addEventListener('beforeinput', () => setTimeout(textRightAfter), { once: true });

  const key = { type: 'keyDown', key: 'Unidentified', windowsVirtualKeyCode: 229 } as const;
  await cdp().send('Input.dispatchKeyEvent', { ...key, commands: ['deleteBackward'] });
  await expect.poll(() => editor.state.doc.textContent).toBe('see the guid');
  expect(textRightAfter).toHaveReturnedWith('see the guidd');
  await userEvent.keyboard('e now');

  expect(markdown()).toBe('see the [guide](https://example.com/guide) now\n');
});
