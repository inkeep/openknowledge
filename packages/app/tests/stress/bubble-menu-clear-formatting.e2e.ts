import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { type ApiHelpers, expect, selectText, test, waitForActiveProviderSynced } from './_helpers';

function commentedText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const parts: string[] = [];
    window.__activeEditor?.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === 'commentThread')) {
        parts.push(node.text ?? '');
      }
    });
    return parts.join('');
  });
}

function selectedText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) return '';
    const { from, to } = editor.state.selection;
    return editor.state.doc.textBetween(from, to, ' ');
  });
}

function sourceText(page: Page): Promise<string> {
  return page.evaluate(
    () => window.__activeProvider?.document?.getText('source')?.toString() ?? '',
  );
}

async function openPage(page: Page, api: ApiHelpers, markdown: string): Promise<void> {
  const name = `clear-formatting-${randomUUID()}`;
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toContainText('Plain');
}

async function selectPlainParagraph(page: Page, expectedText: string): Promise<void> {
  await page
    .locator('.ProseMirror p', { hasText: 'Plain' })
    .click({ clickCount: 3, position: { x: 4, y: 4 } });
  await expect.poll(() => selectedText(page)).toBe(expectedText);
}

test('Clear formatting removes every toolbar format from the selection and keeps its link and comment', async ({
  page,
  api,
}) => {
  await openPage(
    page,
    api,
    '# Notes\n\nPlain **bold** _italic_ <u>underlined</u> ~~struck~~ `code` ==marked== [link](https://example.com) end.\n\nNext **paragraph** stays.\n',
  );

  await selectText(page, 'underlined');
  await page.getByTestId('comment-bubble-button').click();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .click();
  await page.keyboard.type('Is this still current?');
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).click();
  await expect.poll(() => commentedText(page)).toBe('underlined');

  await selectPlainParagraph(page, 'Plain bold italic underlined struck code marked link end.');
  await page
    .getByTestId('bubble-menu-bar')
    .getByRole('button', { name: 'Clear formatting', exact: true })
    .click();

  await expect
    .poll(() => sourceText(page))
    .toContain(
      'Plain bold italic underlined struck code marked [link](https://example.com) end.\n\nNext **paragraph** stays.',
    );
  await expect.poll(() => commentedText(page)).toBe('underlined');
});

const IS_MAC = process.platform === 'darwin';
const PRIMARY_KEY = IS_MAC
  ? { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91, modifiers: 4 }
  : { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 };
const PRIMARY_MODIFIER: KeyboardEventInit = IS_MAC ? { metaKey: true } : { ctrlKey: true };
const FORMATTED_PARAGRAPH = 'Plain **bold** _italic_ ==marked== [link](https://example.com) end.';
const CLEARED_PARAGRAPH = 'Plain bold italic marked [link](https://example.com) end.';
const BRITISH_PC_LAYOUT: [string, string][] = [
  ['Backquote', '\\'],
  ['Backslash', '#'],
];
const US_OPTION_BACKSLASH = { key: '«', code: 'Backslash', windowsVirtualKeyCode: 220 };

async function openFormattedParagraphSelected(page: Page, api: ApiHelpers): Promise<void> {
  await openPage(page, api, `# Notes\n\n${FORMATTED_PARAGRAPH}\n`);
  await selectPlainParagraph(page, 'Plain bold italic marked link end.');
}

async function pressBackslashChord(
  page: Page,
  backslash: { key: string; code: string; windowsVirtualKeyCode: number },
): Promise<void> {
  const option = { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 };
  const held = PRIMARY_KEY.modifiers | 1;
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...PRIMARY_KEY });
    await session.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      ...option,
      modifiers: held,
    });
    await session.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      ...backslash,
      modifiers: held,
    });
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...backslash, modifiers: held });
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      ...option,
      modifiers: PRIMARY_KEY.modifiers,
    });
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...PRIMARY_KEY, modifiers: 0 });
  } finally {
    await session.detach();
  }
}

function dispatchChord(page: Page, init: KeyboardEventInit): Promise<boolean> {
  return page.evaluate((eventInit) => {
    const editor = document.querySelector('.tiptap-editor .ProseMirror');
    if (!editor) throw new Error('editor not found');
    const event = new KeyboardEvent('keydown', { ...eventInit, bubbles: true, cancelable: true });
    return !editor.dispatchEvent(event);
  }, init);
}

type LayoutWindow = Window & { okLayout?: Map<string, string>; okLayoutReadsHang?: boolean };

function useKeyboardLayout(page: Page, backslashKeys: [string, string][] | null): Promise<void> {
  return page.addInitScript((entries) => {
    const layoutWindow = window as LayoutWindow;
    layoutWindow.okLayout = new Map(entries ?? []);
    Object.defineProperty(navigator, 'keyboard', {
      configurable: true,
      value: entries
        ? {
            getLayoutMap: () =>
              layoutWindow.okLayoutReadsHang
                ? new Promise(() => undefined)
                : Promise.resolve(layoutWindow.okLayout),
          }
        : undefined,
    });
  }, backslashKeys);
}

const KEYBOARD_LAYOUTS: {
  name: string;
  backslashKeys: [string, string][] | null;
  press: (page: Page) => Promise<void>;
}[] = [
  {
    name: 'a US layout',
    backslashKeys: null,
    press: (page) => page.keyboard.press('ControlOrMeta+Alt+Backslash'),
  },
  {
    name: 'British – PC, where Option turns the backslash key into a dead key',
    backslashKeys: BRITISH_PC_LAYOUT,
    press: (page) =>
      pressBackslashChord(page, { key: 'Dead', code: 'Backquote', windowsVirtualKeyCode: 192 }),
  },
];

for (const layout of KEYBOARD_LAYOUTS) {
  test(`Command+Option+Backslash on ${layout.name} clears the same formats as the toolbar button`, async ({
    page,
    api,
  }) => {
    if (layout.backslashKeys) await useKeyboardLayout(page, layout.backslashKeys);
    await openFormattedParagraphSelected(page, api);
    await layout.press(page);

    await expect.poll(() => sourceText(page)).toContain(CLEARED_PARAGRAPH);
  });
}

test('After a layout switch inside the window, the next Command+Option+Backslash uses the new layout', async ({
  page,
  api,
}) => {
  await useKeyboardLayout(page, BRITISH_PC_LAYOUT);
  await openFormattedParagraphSelected(page, api);

  await page.evaluate(() => {
    (window as LayoutWindow).okLayout = new Map([['Backslash', '\\']]);
  });
  await pressBackslashChord(page, US_OPTION_BACKSLASH);

  await expect.poll(() => sourceText(page)).toContain(CLEARED_PARAGRAPH);
});

test('After a layout switch in another app, the first Command+Option+Backslash uses the new layout even when the Option key read is slow', async ({
  page,
  api,
}) => {
  await useKeyboardLayout(page, BRITISH_PC_LAYOUT);
  await openFormattedParagraphSelected(page, api);

  await page.evaluate(async () => {
    const layoutWindow = window as LayoutWindow;
    layoutWindow.okLayout = new Map([['Backslash', '\\']]);
    window.dispatchEvent(new FocusEvent('focus'));
    await new Promise((settled) => setTimeout(settled, 0));
    layoutWindow.okLayoutReadsHang = true;
  });
  await pressBackslashChord(page, US_OPTION_BACKSLASH);

  await expect.poll(() => sourceText(page)).toContain(CLEARED_PARAGRAPH);
});

test('Firefox, which reports Option as AltGraph and has no layout map, clears formatting with Command+Option+Backslash', async ({
  page,
  api,
}) => {
  await useKeyboardLayout(page, null);
  await openFormattedParagraphSelected(page, api);

  const handled = await dispatchChord(page, {
    ...PRIMARY_MODIFIER,
    altKey: true,
    modifierAltGraph: true,
    key: '«',
    code: 'Backslash',
  });

  expect(handled).toBe(true);
  await expect.poll(() => sourceText(page)).toContain(CLEARED_PARAGRAPH);
});

test('A key that types a backslash only with AltGr, as on a German layout, does not clear formatting', async ({
  page,
  api,
}) => {
  await useKeyboardLayout(page, [
    ['Minus', 'ß'],
    ['Backslash', '#'],
  ]);
  await openPage(page, api, '# Notes\n\nPlain **bold** end.\n');
  await selectPlainParagraph(page, 'Plain bold end.');

  const handled = await dispatchChord(page, {
    ...PRIMARY_MODIFIER,
    altKey: true,
    modifierAltGraph: true,
    key: '\\',
    code: 'Minus',
  });

  expect(handled).toBe(false);
  await expect.poll(() => sourceText(page)).toContain('Plain **bold** end.');
});

test('At a caret, Command+Option+Backslash turns off every format for the next typed text', async ({
  page,
  api,
}) => {
  await openPage(page, api, '# Notes\n\nPlain ***both*** end.\n');

  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    let caret = -1;
    editor.state.doc.descendants((node, pos) => {
      if (caret === -1 && node.isText && node.text === 'both') caret = pos + 2;
    });
    if (caret === -1) throw new Error('"both" not found');
    editor.chain().focus().setTextSelection(caret).run();
  });
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toBeFocused();
  await page.keyboard.press('ControlOrMeta+Alt+Backslash');
  await page.keyboard.type('X');

  await expect
    .poll(() =>
      page.evaluate(() => {
        const runs: [string, string[]][] = [];
        window.__activeEditor?.state.doc.descendants((node) => {
          if (node.isTextblock && node.textContent.includes('X')) {
            node.forEach((child) => {
              runs.push([child.text ?? '', child.marks.map((mark) => mark.type.name).sort()]);
            });
            return false;
          }
          return true;
        });
        return runs;
      }),
    )
    .toEqual([
      ['Plain ', []],
      ['bo', ['emphasis', 'strong']],
      ['X', []],
      ['th', ['emphasis', 'strong']],
      [' end.', []],
    ]);
});
