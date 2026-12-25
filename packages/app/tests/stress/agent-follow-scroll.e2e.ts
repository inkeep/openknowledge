import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  blockMarker,
  expect,
  generateTallDoc,
  scrollWysiwygBlockToTop,
  test,
} from './_helpers';

const BLOCKS = 120;
const FLASH = '.ok-agent-insert-flash';

const block = (page: Page, index: number) =>
  page.locator('.ProseMirror:not(.composer-prosemirror)').getByText(blockMarker(index));
const following = (page: Page) => page.locator('[data-follow-pill]');

function editBlocks(markdown: string, indexes: readonly number[]): string {
  return indexes.reduce(
    (text, index) =>
      text.replace(new RegExp(`(\\*\\*${blockMarker(index)}\\*\\* )(\\w)`), (_, marker, letter) =>
        letter === 'x' ? `${marker}X` : `${marker}x`,
      ),
    markdown,
  );
}

function topOf(page: Page, index: number): Promise<number> {
  return block(page, index).evaluate((element) => Math.round(element.getBoundingClientRect().top));
}

async function markEachFlash(page: Page): Promise<void> {
  await page.addInitScript((flash) => {
    new MutationObserver(() => {
      if (document.querySelector(flash) !== null)
        document.documentElement.dataset.flashSeen = 'yes';
    }).observe(document, { subtree: true, childList: true, attributeFilter: ['class'] });
  }, FLASH);
}

async function flashToFinish(page: Page, whoseWrite: string): Promise<void> {
  await expect(page.locator('html'), `${whoseWrite} reaches the page`).toHaveAttribute(
    'data-flash-seen',
    'yes',
  );
  await expect(page.locator(FLASH)).toHaveCount(0);
  await page.evaluate(() => document.documentElement.removeAttribute('data-flash-seen'));
}

async function openTallPage(page: Page, api: ApiHelpers) {
  const name = `agent-follow-scroll-${randomUUID().slice(0, 8)}`;
  const other = `${name}-other`;
  const { markdown } = generateTallDoc({ blockCount: BLOCKS });
  await api.seedDocs([
    { name, markdown: 'Empty for now\n' },
    { name: other, markdown: 'Another page\n' },
  ]);
  await markEachFlash(page);
  let written = markdown;
  const writes = async (...blocks: number[]) => {
    written = editBlocks(written, blocks);
    await api.writeAsAgent(name, written, { agentId: 'follow-scroll', agentName: 'Claude' });
  };
  await page.goto(`/#/${other}.md`);
  await expect(page.getByText('Another page')).toBeVisible();
  await writes();
  await page.goto(`/#/${name}.md`);
  await expect(block(page, 0)).toBeInViewport();
  return { name, other, writes };
}

test("an agent's write brings its place into view, unless you already see part of it or you are typing", async ({
  page,
  api,
}) => {
  const { name, other, writes } = await openTallPage(page, api);
  await flashToFinish(page, 'the write made just before opening');
  await expect(block(page, 0), 'opening a page just written stays at its top').toBeInViewport();

  await page.goto(`/#/${other}.md`);
  await expect(page.getByText('Another page')).toBeVisible();
  await writes(110);
  await page.goto(`/#/${name}.md`);
  await expect(block(page, 110), 'coming back finds what was written meanwhile').toBeInViewport();
  await flashToFinish(page, 'the write made while you were away');

  await block(page, 110).click();
  const typingAt = await topOf(page, 110);
  await writes(10);
  await flashToFinish(page, 'the write made while you type');
  expect(await topOf(page, 110), 'a write leaves you where you type').toBe(typingAt);
  await expect(following(page)).toHaveCount(0);

  await page.getByRole('tab', { name: 'Outline' }).click();
  await scrollWysiwygBlockToTop(page, blockMarker(40));
  await writes(80);
  await expect(block(page, 80), 'a first write below the screen is followed').toBeInViewport();
  await expect(following(page)).toContainText('Claude');
  await flashToFinish(page, 'the write below the screen');

  await scrollWysiwygBlockToTop(page, blockMarker(40));
  const readingAt = await topOf(page, 40);
  await writes(1, BLOCKS - 1);
  await flashToFinish(page, 'the write across the whole page');
  expect(await topOf(page, 40), 'a write around what you read leaves you there').toBe(readingAt);
});

test('with following off, only the agent you follow moves you, to where its write starts', async ({
  page,
  api,
}) => {
  await page.addInitScript(() => localStorage.setItem('ok-acp-follow-file-v1', '0'));
  const { writes } = await openTallPage(page, api);
  await flashToFinish(page, 'the write made just before opening');
  const readingAt = await topOf(page, 0);

  await writes(80);
  await flashToFinish(page, 'the write of an agent you do not follow');
  expect(await topOf(page, 0)).toBe(readingAt);

  await page.getByRole('button', { name: 'Follow Claude', exact: true }).click();
  await expect(following(page)).toContainText('Claude');
  const tallerThanTheScreen = Array.from({ length: 50 }, (_, index) => 60 + index);
  await writes(...tallerThanTheScreen);

  await expect(block(page, 60)).toBeInViewport();
  await expect(block(page, 109)).not.toBeInViewport();
});
