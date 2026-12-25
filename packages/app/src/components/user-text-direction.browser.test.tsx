import { expect, onTestFinished, test } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { openPaneWindow } from './pane-window.test-helper';

const LATIN = 'Hello world!';
const ARABIC = 'خطط مرحبا!';
const LATIN_FILE = 'Plans!.md';
const ARABIC_FILE = 'خطط!.md';

function leftOf(element: Element, character: string): number {
  const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
    const at = node.nodeValue?.indexOf(character) ?? -1;
    if (at === -1) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + character.length);
    return range.getBoundingClientRect().left;
  }
  throw new Error(`"${character}" is not in "${element.textContent}"`);
}

function readsFromTheLeft(text: Locator, first: string): boolean {
  const element = text.element();
  return leftOf(element, first) < leftOf(element, '!');
}

test('what a person wrote reads in its own direction whatever the direction of the interface, and the browser may check its spelling', async () => {
  const root = document.documentElement;
  const interfaceDirection = root.dir;
  onTestFinished(() => {
    root.dir = interfaceDirection;
  });
  await openPaneWindow({
    documents: [LATIN_FILE, ARABIC_FILE],
    documentText: () => `${LATIN}\n\n${ARABIC}`,
  });
  const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
  const tab = (name: string) => page.getByRole('button', { name, exact: true });
  await row(LATIN_FILE).dblClick();
  await row(ARABIC_FILE).dblClick();
  const expectOwnDirections = async (surface: Locator) => {
    const written = (text: string) => surface.getByText(text, { exact: true });
    await expect.element(written(LATIN)).toBeVisible();
    for (const direction of ['rtl', 'ltr']) {
      root.dir = direction;
      expect(
        {
          latin: [written(LATIN), row(LATIN_FILE), tab(LATIN_FILE)].map((text) =>
            readsFromTheLeft(text, 'l'),
          ),
          arabic: [written(ARABIC), row(ARABIC_FILE), tab(ARABIC_FILE)].map((text) =>
            readsFromTheLeft(text, 'ط'),
          ),
        },
        `in a ${direction} interface`,
      ).toEqual({ latin: [true, true, true], arabic: [false, false, false] });
    }
  };

  const editor = page.getByRole('textbox', { name: 'Page content' });
  await expectOwnDirections(editor);
  expect(editor.element()).toMatchObject({ isContentEditable: true, spellcheck: true });

  await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
  await expectOwnDirections(page.getByRole('textbox', { name: 'Markdown source' }));
});
