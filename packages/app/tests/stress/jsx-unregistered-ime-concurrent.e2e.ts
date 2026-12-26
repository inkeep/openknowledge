import { randomUUID } from 'node:crypto';
import type { EditorView } from '@codemirror/view';
import type { CDPSession, Page } from '@playwright/test';
import { expectKnownBug } from '../../../../test-support/known-bug.test-helper';
import type { ApiHelpers } from './_helpers';
import { expect, selectAllAndWaitForSelection, settleFrames, test } from './_helpers';

interface FallbackNode {
  type: { name: string };
  attrs: Record<string, unknown>;
  textContent: string;
}

const GLYPH = '日本語';
const MARKER = 'CONCURRENTZZZ';

async function setupBox(page: Page, api: ApiHelpers): Promise<string> {
  const documentPath = `ime-${randomUUID().slice(0, 8)}`;
  await api.createPage(`${documentPath}.md`);
  await api.testReset(documentPath);
  await api.replaceDoc(documentPath, '<CustomWidget>\n\nAAA\n\n</CustomWidget>\n');
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced), null, {
    timeout: 15_000,
  });
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
  await page.waitForFunction(
    () => {
      const ed = window.__activeEditor;
      if (!ed) return false;
      let ok = false;
      ed.state.doc.descendants((n: FallbackNode) => {
        if (
          n.type.name === 'rawMdxFallback' &&
          (n.attrs?.reason as string)?.includes('CustomWidget')
        )
          ok = true;
      });
      return ok;
    },
    null,
    { timeout: 8_000 },
  );
  await page.locator('.raw-mdx-fallback-wrapper .cm-content').first().waitFor();
  return documentPath;
}

async function readYtext(page: Page): Promise<string> {
  return page.evaluate(
    () => window.__activeProvider?.document?.getText('source')?.toString() ?? '',
  );
}

async function readEditorText(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeEditor?.state.doc.textContent ?? '');
}

async function readBox(page: Page): Promise<{ shown: string; stored: string }> {
  return page.evaluate(() => {
    const shown =
      document.querySelector('.raw-mdx-fallback-wrapper .cm-content')?.textContent ?? '';
    let stored = '';
    window.__activeEditor?.state.doc.descendants((n: FallbackNode) => {
      if (n.type.name === 'rawMdxFallback') stored += n.textContent;
    });
    return { shown, stored: stored.replaceAll('\n', '') };
  });
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function focusCmAtEnd(page: Page): Promise<void> {
  const selector = '.raw-mdx-fallback-wrapper .cm-content';
  const content = page.locator(selector);
  await content.click();
  await selectAllAndWaitForSelection(page, selector);
  await page.keyboard.press('ArrowRight');
  await expect
    .poll(() =>
      content.evaluate((node) => {
        const view = (node as Element & { cmTile?: { root: { view: EditorView } } }).cmTile?.root
          .view;
        if (!view) return null;
        const { anchor, head } = view.state.selection.main;
        const end = view.state.doc.length;
        return { focused: view.hasFocus, anchorFromEnd: anchor - end, headFromEnd: head - end };
      }),
    )
    .toEqual({ focused: true, anchorFromEnd: 0, headFromEnd: 0 });
}

async function installCompositionProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __imeDepth: number };
    w.__imeDepth = 0;
    document.addEventListener('compositionstart', () => (w.__imeDepth += 1), true);
    document.addEventListener('compositionend', () => (w.__imeDepth -= 1), true);
  });
}

async function composing(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as unknown as { __imeDepth: number }).__imeDepth > 0);
}

async function beginComposition(cdp: CDPSession): Promise<void> {
  await cdp.send('Input.imeSetComposition', {
    text: GLYPH,
    selectionStart: GLYPH.length,
    selectionEnd: GLYPH.length,
  });
}

async function commitComposition(cdp: CDPSession): Promise<void> {
  await cdp.send('Input.insertText', { text: GLYPH });
}

test.describe('with another edit that arrives before the commit', () => {
  test.describe.configure({ retries: 0 });

  test('FR-B3 Observer-B edit mid-composition: box stays mounted (live PM→CM seam), no glyph drop/dup, concurrent survives', {
    tag: '@known-bug',
    annotation: [
      { type: 'issue', description: 'https://linear.app/inkeep/issue/PRD-15985' },
      { type: 'owner', description: 'known-reds' },
    ],
  }, async ({ page, api }) => {
    await setupBox(page, api);

    await page.evaluate(() => {
      const cm = document.querySelector('.raw-mdx-fallback-wrapper .cm-content');
      if (cm) (cm as HTMLElement).dataset.imeProbe = 'MOUNTED';
    });

    await focusCmAtEnd(page);
    await installCompositionProbe(page);
    const cdp = await page.context().newCDPSession(page);
    try {
      await beginComposition(cdp);
      expect(await composing(page)).toBe(true);

      await page.evaluate((mark) => {
        const yt = window.__activeProvider?.document?.getText('source');
        if (!yt) throw new Error('no Y.Text');
        yt.insert(yt.toString().indexOf('</CustomWidget>'), `${mark} `);
      }, MARKER);
      await expect.poll(() => readEditorText(page)).toContain(MARKER);
      await settleFrames(page);

      const tag = await page.evaluate(
        () =>
          (document.querySelector('.raw-mdx-fallback-wrapper .cm-content') as HTMLElement | null)
            ?.dataset.imeProbe ?? null,
      );
      expect(tag).toBe('MOUNTED');
      expect(await composing(page)).toBe(true);

      await commitComposition(cdp);
      await expect
        .poll(
          async () => {
            const { shown, stored } = await readBox(page);
            return shown === stored || { shown, stored };
          },
          { message: 'the commit reaches the editor before another key is pressed' },
        )
        .toBe(true);
      await page.keyboard.press('!');
      await expect.poll(() => readYtext(page)).toContain('!');
      await expect.poll(() => readEditorText(page)).toContain('!');

      await expect.poll(() => readYtext(page)).toContain(GLYPH);
      await expect
        .poll(async () => occurrences(await readYtext(page), GLYPH))
        .toBe(occurrences(await readEditorText(page), GLYPH));
      const yt = await readYtext(page);
      expect(yt.includes(MARKER)).toBe(true);
      await expectKnownBug(/Received: 2/, () => {
        expect(occurrences(yt, GLYPH)).toBe(1);
      });
    } finally {
      await cdp.detach();
    }
  });
});
