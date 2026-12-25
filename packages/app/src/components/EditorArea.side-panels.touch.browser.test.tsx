import { beforeEach, expect, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import {
  commentAnswers,
  informationPanel,
  informationToggle,
  shownCovers,
  takesTheClick,
  versionAnswers,
} from './side-panel-window.test-helper';

const PASSAGE = 'A passage below the fold.';
const PHONE = { width: 390, height: 700 };
const TURNED = { width: 1440, height: 700 };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

async function tap(target: Locator) {
  await expect.element(target).toBeVisible();
  await expect.poll(() => takesTheClick(target.element())).toBe(true);
  await tapElementCenter(target.element());
}

const sheet = () => document.querySelector('[data-doc-panel-stacked]');

async function openSheet(tab: string) {
  await tap(informationToggle);
  await expect.poll(sheet).not.toBeNull();
  await tap(page.getByRole('tab', { name: tab }));
}

test('on a phone the comments sheet leaves the passage in view above it, and turning the phone keeps a half-written edit', async () => {
  const comments = commentAnswers([
    {
      path: 'note.md',
      body: 'On the passage.',
      target: { kind: 'text', quote: PASSAGE, prefix: '', suffix: '' },
    },
  ]);
  await openBrainWindow({
    viewport: TURNED,
    documents: ['note.md'],
    documentText: () => `# Note\n\n${'Filler paragraph.\n\n'.repeat(30)}${PASSAGE}`,
    threads: [],
    ...comments,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  const passage = page.getByRole('textbox', { name: 'Page content' }).getByText(PASSAGE);
  await expect.element(passage).toBeInTheDocument();
  await page.viewport(PHONE.width, PHONE.height);
  expect(matchMedia('(pointer: coarse) and (hover: none)').matches).toBe(true);
  await openSheet('Comments');
  await expect.element(passage).not.toBeInViewport();
  await tap(page.getByText('On the passage.', { exact: true }));
  await expect.poll(() => takesTheClick(passage.element())).toBe(true);
  expect(sheet()).not.toBeNull();

  await tap(page.getByRole('button', { name: 'Edit message' }));
  const field = page.getByRole('textbox', { name: 'Edit message' });
  await expect.element(field).toHaveFocus();
  await field.fill('Half a thought');
  await page.viewport(TURNED.width, TURNED.height);
  await expect.poll(sheet).toBeNull();
  await expect.element(field).toHaveTextContent('Half a thought');
  await expect.element(field).toHaveFocus();
  expect(informationPanel().contains(field.element())).toBe(true);
});

test('on a phone a History version closes the sheet and shows its diff, readable or not, and a sheet put away stays away when the phone turns', async () => {
  const history = versionAnswers('note.md', ['Newer words.', 'Older words.']);
  await openBrainWindow({
    viewport: TURNED,
    documents: ['note.md'],
    threads: [],
    answerRequest: history.answerRequest,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(informationToggle).toBeVisible();
  await page.viewport(PHONE.width, PHONE.height);
  const entry = page.getByTestId('timeline-entry-open').first();
  const diff = page.getByTestId('timeline-diff-pane');
  const close = page.getByTestId('timeline-diff-close');
  await openSheet('Timeline');
  history.readable = false;
  await tap(entry);
  await expect.poll(sheet).toBeNull();
  await tap(close);
  await expect.element(diff).not.toBeInTheDocument();

  history.readable = true;
  await tap(informationToggle);
  await expect
    .element(page.getByRole('tab', { name: 'Timeline' }))
    .toHaveAttribute('aria-selected', 'true');
  await tap(entry);
  await expect.element(diff).toMatchTextContent('Newer words.');
  await expect.poll(sheet).toBeNull();
  await expect.element(close).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(diff).not.toBeInTheDocument();
  await expect.element(informationToggle).toHaveAttribute('aria-expanded', 'false');

  await tap(informationToggle);
  await expect.poll(sheet).not.toBeNull();
  await tap(informationToggle);
  await expect.poll(sheet).toBeNull();
  await page.viewport(TURNED.width, TURNED.height);
  await expect.element(informationToggle).toHaveAttribute('aria-expanded', 'false');
  expect(shownCovers()).toEqual([]);
});
