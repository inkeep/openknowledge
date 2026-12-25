import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  expect,
  placeCaretAtEndOfText,
  stubAgentCatalog,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror):visible';
const DIVIDER = '---';

async function expectSaved(pages: readonly Page[], blocks: readonly string[]) {
  for (const page of pages) {
    await expect
      .poll(() =>
        page.evaluate((divider) => {
          const editor = window.__activeEditor;
          const provider = window.__activeProvider;
          return {
            shown: editor?.state.doc.content.content.map((node) =>
              node.type.name === 'thematicBreak' ? divider : node.textContent,
            ),
            source: provider?.document.getText('source').toString(),
            synced: provider?.isSynced && !provider.hasUnsyncedChanges,
          };
        }, DIVIDER),
      )
      .toEqual({ shown: blocks, source: `${blocks.join('\n\n')}\n`, synced: true });
  }
}

async function deleteFirstBlock(page: Page) {
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('No editor on the page');
    const { doc, tr } = editor.state;
    editor.view.dispatch(tr.delete(0, doc.child(0).nodeSize));
  });
}

test('typing goes on in place each time someone else deletes the paragraph the caret is in', async ({
  api,
  baseURL,
  browser,
  page,
}) => {
  const name = `caret-${randomUUID()}`;
  await api.seedDocs([{ name, markdown: `Alpha\n\nBravo\n\n${DIVIDER}\n` }]);
  const context = await browser.newContext({ baseURL });
  try {
    const peer = await context.newPage();
    const pages = [page, peer];
    for (const writer of pages) {
      await stubAgentCatalog(writer);
      await writer.goto(`/#/${name}.md`);
      await waitForActiveProviderSynced(writer);
      await expect(writer.locator(EDITOR)).toBeEditable();
    }
    await page.bringToFront();
    await placeCaretAtEndOfText(page, 'Alp');

    await deleteFirstBlock(peer);
    await expectSaved(pages, ['Bravo', DIVIDER]);
    await expect(page.locator(EDITOR)).toBeFocused();
    await page.keyboard.type('K');
    await expectSaved(pages, ['KBravo', DIVIDER]);

    await deleteFirstBlock(peer);
    await expectSaved(pages, [DIVIDER]);
    await expect(page.locator(EDITOR)).toBeFocused();
    await page.keyboard.type('Z');
    await expectSaved(pages, ['Z', DIVIDER]);
  } finally {
    await context.close();
  }
});
