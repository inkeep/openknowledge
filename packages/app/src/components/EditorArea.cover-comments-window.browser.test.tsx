import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { findScrollContainer } from '@/comments/scroll-to-anchor';
import { getDocScrollState } from '@/editor/scroll-restore-coordination';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import { setPropertiesCollapsed } from './properties-collapsed-store';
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
  'other.md': '# Other\n\nOther body.',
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

async function leaveOffAtEndOf(documentPath: string) {
  const scroller = findScrollContainer(editorSurface());
  if (scroller === null) throw new Error('The page does not scroll');
  scroller.scrollTop = scroller.scrollHeight;
  await expect.poll(() => getDocScrollState(documentPath)?.offset).toBeGreaterThan(1000);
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

const RECIPE = `---
${Array.from({ length: 12 }, (_, step) => `step ${step + 1}: Stir`).join('\n')}
cooks:
  - name: Ben
  - name: Cleo
name: Stir-fry
---

# Recipe

${'Recipe body. '.repeat(300)}`;

test('a comment on a property opens with the keyboard in that property, from another page and on its own, and at the text when the property is not there', async () => {
  const pages: Readonly<Record<string, string>> = { 'note.md': '# Note', 'recipe.md': RECIPE };
  await openBrainWindow({
    viewport: { width: 1600, height: 700 },
    documents: Object.keys(pages),
    documentText: (path) => pages[path] ?? '',
    threads: [],
    ...commentAnswers(
      [
        { key: 'cooks', path: [1, 'name'] },
        { key: 'cuisine', path: [] },
      ].map(({ key, path }) => ({
        path: 'recipe.md',
        body: `About the ${key}.`,
        target: { kind: 'property', key, path },
      })),
    ),
  });
  const heading = (name: string) => page.getByRole('heading', { name, exact: true });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(heading('Note')).toBeVisible();
  await page.viewport(430, 700);
  const pick = async (key: string, address: string) => {
    await openComments();
    await page.getByTestId('panel-scope-project').click();
    await comment(`About the ${key}.`).getByRole('button', { name: address, exact: true }).click();
    await expect.element(heading('Recipe')).toBeInTheDocument();
    await expect.poll(shownCovers).toEqual([]);
  };
  const cleo = page.getByRole('textbox', { name: 'name value' }).nth(1);

  for (const from of ['#/note.md', '#/recipe.md', '#/note.md']) {
    window.location.hash = from;
    await expect.element(heading(from === '#/note.md' ? 'Note' : 'Recipe')).toBeInTheDocument();
    await pick('cooks', 'cooks[1].name');
    await expect.element(cleo, { message: `from ${from}` }).toHaveFocus();
    await expect.element(cleo).toHaveValue('Cleo');
    await expect.element(cleo).toBeInViewport();
    if (from === '#/recipe.md') await leaveOffAtEndOf('recipe.md');
  }

  onTestFinished(() => setPropertiesCollapsed(false));
  for (const [missing, key, address] of [
    ['a property that is gone', 'cuisine', 'cuisine'],
    ['Properties collapsed', 'cooks', 'cooks[1].name'],
  ] as const) {
    window.location.hash = '#/note.md';
    await expect.element(heading('Note')).toBeVisible();
    setPropertiesCollapsed(missing === 'Properties collapsed');
    await pick(key, address);
    await expect.poll(inThePage, { message: missing }).toBe(true);
  }
});

function resizePanelBeforeReactRenders() {
  const Observer = window.ResizeObserver;
  const requestFrame = window.requestAnimationFrame;
  onTestFinished(() => {
    window.ResizeObserver = Observer;
    window.requestAnimationFrame = requestFrame;
  });
  let isObserving = false;
  let framesMovedUp = 0;
  window.ResizeObserver = class extends Observer {
    constructor(callback: ResizeObserverCallback) {
      super((entries, observer) => {
        isObserving = true;
        try {
          callback(entries, observer);
        } finally {
          isObserving = false;
        }
      });
    }
  };
  window.requestAnimationFrame = (callback) => {
    if (!isObserving) return requestFrame.call(window, callback);
    framesMovedUp += 1;
    queueMicrotask(() => callback(performance.now()));
    return 0;
  };
  return () => framesMovedUp;
}

test.each([
  ['', null],
  [', also when the panel is resized before the page is drawn', resizePanelBeforeReactRenders],
])(
  'a reply stays open for typing when the window becomes too narrow for the panel%s',
  async (_order, arrange) => {
    const framesMovedUp = arrange?.();
    await openCommented();
    await openComments();
    await page.viewport(1600, 700);
    await expect.poll(shownCovers).toEqual([]);
    await page.getByText('On the passage.', { exact: true }).click();
    const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
    await reply.click();
    await userEvent.keyboard('Next');
    const framesBefore = framesMovedUp?.() ?? 0;

    await page.viewport(430, 700);
    await expect.poll(shownCovers).toEqual(['doc-panel']);
    await userEvent.keyboard(' week');
    expect(reply.element()).toHaveTextContent('Next week');
    if (framesMovedUp !== undefined) expect(framesMovedUp()).toBeGreaterThan(framesBefore);
  },
);
