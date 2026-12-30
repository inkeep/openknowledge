import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import {
  commentAnswers,
  informationPanel,
  informationToggle,
  shownCovers,
  takesTheClick,
  versionAnswers,
  widthOf,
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

async function openVersionSideways(versionLoads?: Promise<void>) {
  const history = versionAnswers('note.md', ['Newer words.', 'Older words.']);
  const comments = commentAnswers([
    { path: 'note.md', body: 'On the page.', target: { kind: 'document' } },
  ]);
  await openBrainWindow({
    viewport: TURNED,
    documents: ['note.md'],
    threads: [],
    ...comments,
    answerRequest: (url) => {
      const answer = history.answerRequest(url) ?? comments.answerRequest(url);
      if (answer === undefined || versionLoads === undefined) return answer;
      return /\/versions\/[^/]+$/.test(url.pathname) ? versionLoads.then(() => answer) : answer;
    },
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(informationToggle).toBeVisible();
  await page.viewport(PHONE.width, PHONE.height);
  await openSheet('Timeline');
  await page.viewport(TURNED.width, TURNED.height);
  await expect.poll(shownCovers).toEqual([]);
  await page.getByTestId('timeline-entry-open').first().click();
  const diff = page.getByTestId('timeline-diff-pane');
  if (versionLoads) await expect.element(diff).toBeInTheDocument();
  else await expect.element(diff).toMatchTextContent('Newer words.');
}

test.for([
  { turnedTo: PHONE, reading: 'the list' },
  { turnedTo: { width: PHONE.width, height: 450 }, reading: 'the version' },
])(
  'on a phone a History version opened sideways keeps the sheet away after turning back to $turnedTo.height px while reading $reading',
  async ({ turnedTo, reading }, { signal }) => {
    await openVersionSideways();
    const diff = page.getByTestId('timeline-diff-pane');
    if (reading === 'the version') {
      await tap(page.getByTestId('timeline-diff-render-source'));
      await expect.poll(() => informationPanel().contains(document.activeElement)).toBe(false);
    }

    await page.viewport(turnedTo.width, turnedTo.height);
    await expect.poll(() => widthOf(informationPanel())).toBe(0);
    await framesPassed(signal);
    expect(shownCovers()).toEqual([]);
    await tap(page.getByTestId('timeline-diff-close'));
    await expect.element(diff).not.toBeInTheDocument();
    await page.viewport(PHONE.width, PHONE.height);
    await framesPassed(signal);
    expect(shownCovers()).toEqual([]);
    await expect.element(informationToggle).toHaveAttribute('aria-expanded', 'false');
  },
);

test('on a phone a reply begun beside an open History version comes back with its cursor when the phone is turned back', async () => {
  await openVersionSideways();
  await tap(page.getByRole('tab', { name: 'Comments' }));
  await tap(page.getByText('On the page.', { exact: true }));
  const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
  await tap(reply);
  await userEvent.keyboard('Half thought{ArrowLeft>7/}');
  const diff = page.getByTestId('timeline-diff-pane');
  await expect.element(diff).toBeVisible();

  await page.viewport(PHONE.width, PHONE.height);
  await expect.poll(sheet).not.toBeNull();
  await expect.element(diff).toMatchTextContent('Newer words.');
  await expect.element(diff).toBeVisible();
  await expect.element(reply).toHaveFocus();
  await userEvent.keyboard('a ');
  await expect.element(reply).toHaveTextContent('Half a thought');
});

test('on a phone a History version that loads after the turn leaves a reply its cursor in a panel over the whole page', async () => {
  const version = Promise.withResolvers<void>();
  onTestFinished(() => version.resolve());
  await openVersionSideways(version.promise);
  await tap(page.getByRole('tab', { name: 'Comments' }));
  await tap(page.getByText('On the page.', { exact: true }));
  const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
  await tap(reply);
  await userEvent.keyboard('Half a ');
  await page.viewport(PHONE.width, 450);
  await expect.poll(shownCovers).toEqual(['doc-panel']);
  version.resolve();
  const diff = page.getByTestId('timeline-diff-pane');
  await expect.element(diff).toMatchTextContent('Newer words.');
  await expect.element(reply).toHaveFocus();
  await userEvent.keyboard('thought');
  await expect.element(reply).toHaveTextContent('Half a thought');
  expect(shownCovers()).toEqual(['doc-panel']);

  await tap(page.getByRole('button', { name: 'Back to editor' }));
  await expect.poll(shownCovers).toEqual([]);
  await expect.element(diff).toBeVisible();
});

test('turning a phone with Outline open keeps typing in Search', async () => {
  await openBrainWindow({
    viewport: TURNED,
    documents: ['note.md', 'tulips.md'],
    threads: [],
    answerRequest: ({ pathname }) =>
      pathname.endsWith('/search')
        ? Response.json({ items: [{ kind: 'document', path: 'tulips.md', title: 'Tulips' }] })
        : undefined,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(informationToggle).toBeVisible();
  await page.viewport(PHONE.width, PHONE.height);
  await openSheet('Outline');
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const search = page.getByRole('combobox');
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard('tul');
  await expect.element(page.getByRole('option', { name: /Tulips/ })).toBeVisible();

  await page.viewport(844, 390);
  await expect.poll(sheet).toBeNull();
  await userEvent.keyboard('ips');
  expect(search.element()).toHaveValue('tulips');
});

test('turning the phone keeps a new comment on the selected words open for typing', async () => {
  await openBrainWindow({
    viewport: TURNED,
    documents: ['note.md'],
    documentText: () => PASSAGE,
    threads: [],
    ...commentAnswers([]),
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  const passage = page.getByRole('textbox', { name: 'Page content' }).getByText(PASSAGE);
  await expect.element(passage).toBeVisible();
  await page.viewport(PHONE.width, PHONE.height);
  await openSheet('Outline');
  await passage.click();
  await userEvent.keyboard('{Home}{Shift>}{End}{/Shift}');
  await tap(page.getByTestId('comment-bubble-button'));
  const draft = page.getByRole('textbox', { name: 'Add a comment' });
  await expect.element(draft).toHaveFocus();
  await userEvent.keyboard('Bring');

  await page.viewport(844, 390);
  await expect.poll(sheet).toBeNull();
  await userEvent.keyboard(' lunch');
  expect(draft.element()).toHaveTextContent('Bring lunch');
});
