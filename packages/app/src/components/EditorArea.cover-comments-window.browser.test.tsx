import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { expectKnownBug } from '../../../../test-support/known-bug.vitest.test-helper';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import {
  backToEditor,
  commentAnswers,
  editorSurface,
  filesToggle,
  informationToggle,
  scrollPageToTop,
  shownCovers,
} from './side-panel-window.test-helper';

const PASSAGE = 'the passage near the end';
const PAGES: Readonly<Record<string, string>> = {
  'note.md': `---\ntitle: Initial\n---\n\n# Note\n\n${'Long paragraph. '.repeat(180)}\n\nFind ${PASSAGE} here.`,
  'late.md': '# Late\n\nLate body.',
  'other.md': '---\ntitle: Elsewhere\n---\n\n# Other\n\nOther body.',
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const comment = (body: string) =>
  page.getByTestId(/^comment-thread-thread-/).filter({ hasText: body });

async function openCommented(options: Partial<BrainWindowOptions> = {}) {
  await openBrainWindow({
    viewport: { width: 1600, height: 700 },
    documents: Object.keys(PAGES),
    documentText: (path) => PAGES[path] ?? '',
    threads: [],
    ...commentAnswers([
      {
        path: 'note.md',
        body: 'On the passage.',
        target: { kind: 'text', quote: PASSAGE, prefix: '', suffix: '' },
      },
      {
        path: 'note.md',
        body: 'On the title.',
        target: { kind: 'property', key: 'title', path: [] },
      },
      { path: 'late.md', body: 'On the late page.', target: { kind: 'document' } },
      { path: 'other.md', body: 'On the other page.', target: { kind: 'document' } },
      {
        path: 'other.md',
        body: 'On the other title.',
        target: { kind: 'property', key: 'title', path: [] },
      },
    ]),
    ...options,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Note', exact: true })).toBeVisible();
  await page.viewport(430, 700);
}

async function openComments() {
  await informationToggle.click();
  await expect.poll(shownCovers).toEqual(['doc-panel']);
  const tab = page.getByRole('tab', { name: 'Comments' });
  if (tab.element().getAttribute('aria-selected') !== 'true') await tab.click();
}

const inThePage = () => document.activeElement === editorSurface();
const marker = () => document.querySelector('button[data-comment-thread]');

test('a comment picked in the cover opens at what it is about, on this page or another, even before that page has its editor', async () => {
  await openCommented();
  await expect.poll(marker).not.toBeNull();
  await filesToggle.click();
  await expect.poll(shownCovers).toEqual(['files']);
  await expect.poll(marker).toBeNull();
  await backToEditor.click();
  await expect.poll(marker).not.toBeNull();
  await openComments();
  await expect.poll(marker).toBeNull();

  const onThePassage = comment('On the passage.');
  await onThePassage.hover();
  await onThePassage.getByRole('button', { name: 'Edit message' }).click();
  await expect.element(page.getByRole('textbox', { name: 'Edit message' })).toHaveFocus();
  expect(shownCovers()).toEqual(['doc-panel']);
  await page.viewport(1600, 700);
  await expect.poll(shownCovers).toEqual([]);
  await onThePassage.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(onThePassage).toHaveFocus();
  await page.viewport(430, 700);
  await openComments();
  await comment('On the title.').getByRole('button', { name: 'title', exact: true }).click();
  await expect.poll(shownCovers).toEqual([]);
  const title = page.getByRole('textbox', { name: 'title value' });
  await expect.element(title).toHaveFocus();
  await expect.element(title).toBeInViewport();

  const passage = page.getByRole('textbox', { name: 'Page content' }).getByText(PASSAGE);
  for (const pick of [
    onThePassage.getByText('On the passage.'),
    onThePassage.getByRole('button', { name: `“${PASSAGE}”` }),
  ]) {
    await scrollPageToTop();
    await expect.element(passage).not.toBeInViewport();
    await openComments();
    await pick.click();
    await expect.poll(shownCovers).toEqual([]);
    await expect.element(passage).toBeInViewport();
    await expect.poll(inThePage).toBe(true);
    await expect.poll(marker).not.toBeNull();
  }

  await openComments();
  await page.getByTestId('panel-scope-project').click();
  await comment('On the other page.').getByText('On the other page.').click();
  await expect.poll(shownCovers).toEqual([]);
  await expect.element(page.getByText('Other body.')).toBeVisible();
  await expect.poll(inThePage).toBe(true);

  const mounting = Promise.withResolvers<void>();
  const yieldToBrowser = scheduler.yield.bind(scheduler);
  onTestFinished(() => {
    mounting.resolve();
    scheduler.yield = yieldToBrowser;
  });
  let heldMounts = 0;
  scheduler.yield = () => {
    heldMounts += 1;
    return mounting.promise.then(yieldToBrowser);
  };
  await openComments();
  window.location.hash = '#/late.md';
  await expect.poll(() => heldMounts).toBeGreaterThan(0);
  await page.getByTestId('panel-scope-doc').click();
  await comment('On the late page.').getByText('On the late page.').click();
  expect(shownCovers()).toEqual(['doc-panel']);
  mounting.resolve();
  await expect.poll(shownCovers).toEqual([]);
  await expect.poll(inThePage).toBe(true);
});

test('a comment on a property of another page opens with the keyboard in that property', {
  tags: ['known-bug'],
  meta: {
    issue: 'https://linear.app/inkeep/issue/PRD-9523',
    owner: 'known-reds',
  },
}, async () => {
  await openCommented();
  await openComments();
  await page.getByTestId('panel-scope-project').click();
  await comment('On the other title.').getByRole('button', { name: 'title', exact: true }).click();
  await expect.poll(shownCovers).toEqual([]);
  const title = page.getByRole('textbox', { name: 'title value' });
  await expect.element(title).toHaveValue('Elsewhere');
  await expect.element(title).toBeInViewport();
  await expect.poll(() => document.activeElement?.tagName).not.toBe('BODY');
  await expectKnownBug(/expected 'editor' to be 'property'/, () =>
    expect
      .poll(() =>
        inThePage()
          ? 'editor'
          : document.activeElement === title.element()
            ? 'property'
            : 'elsewhere',
      )
      .toBe('property'),
  );
});
