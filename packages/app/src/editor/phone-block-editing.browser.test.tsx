import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { PageListProvider } from '@/components/PageListContext';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentCodeBlockFidelity } from './extensions/code-block';
import { JsxComponent } from './extensions/jsx-component';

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

const manager = new MarkdownManager({ extensions: sharedExtensions });

const APP_BLOCKS = [JsxComponent, DocumentCodeBlockFidelity];
const extensions = sharedExtensions.map(
  (extension) => APP_BLOCKS.find(({ name }) => name === extension.name) ?? extension,
);

function openOnPhone(phone: typeof ANDROID) {
  const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(phone.platform);
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(phone.userAgent);
  onTestFinished(() => {
    platform.mockRestore();
    userAgent.mockRestore();
  });
  const editor = new Editor({ extensions, content: manager.parse('Start\n') });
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
}

function editNatively(command: 'insertParagraph' | 'insertText', value?: string): void {
  // oxlint-disable-next-line typescript/no-deprecated -- execCommand runs the browser's own editing on the current selection, the DOM change a phone keyboard leaves for the editor to read
  document.execCommand(command, false, value);
}
