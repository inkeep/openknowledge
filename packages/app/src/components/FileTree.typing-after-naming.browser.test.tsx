import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { configure, getConfig } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getEditorForDoc } from '@/editor/active-editor';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { BRAIN_NOTE_TEXT } from './brain-window.test-helper';
import {
  addFromOutside,
  type ChangeAnswer,
  held,
  inTurn,
  nameField,
  openFilesWindow,
  refused,
  row,
  shownAddress,
  tab,
} from './file-tree-changes.test-helper';
import { eventually } from './file-tree-window.test-helper';

const TYPED = 'Why the fox?{Enter}It jumpz{Backspace}s.';
const LINES = ['Why the fox?', 'It jumps.'];
const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const NETWORK_ERROR = 'Network error — please try again';
const NO_CHANGES = 'You cannot change this brain.';
const appliedButUnanswered: ChangeAnswer = (apply) => {
  apply();
  throw new TypeError('Failed to fetch');
};
const neverSent: ChangeAnswer = () => {
  throw publicApiCallNotSent(new TypeError('Failed to fetch'));
};

async function nameNewFile(name: string): Promise<void> {
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  await nameField('Untitled.md').fill(name);
}

async function openPage(name: string): Promise<void> {
  await row(name).click();
  await expect.element(page.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();
}

async function dragBothIntoNotes(open: string): Promise<void> {
  await row(open === 'alpha.md' ? 'beta.md' : 'alpha.md').click({ modifiers: ['Shift'] });
  await userEvent.dragAndDrop(row('beta.md'), row('notes'));
}

async function nameOpenPage(name: string): Promise<void> {
  await openPage('source.md');
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await nameField('source.md').fill(name);
}

function linesOf(path: string): (string | null)[] {
  const editor = Array.from(
    document.querySelectorAll(
      `[data-ok-activity-host="${path}"] :is(.ProseMirror, [data-text-doc-editor] .cm-content)`,
    ),
  ).find((candidate) => candidate.checkVisibility());
  return Array.from(editor?.children ?? [], (line) => line.textContent);
}

function pageWithTheCursor(): string | null {
  const editor = document.activeElement?.closest('[contenteditable="true"]');
  return editor?.closest('[data-ok-activity-host]')?.getAttribute('data-ok-activity-host') ?? null;
}

function typeOnceTheTabShows(name: string, letter: string): Promise<string | null> {
  const typedInto = Promise.withResolvers<string | null>();
  const typing = new MutationObserver(() => {
    if (tab(name).elements().length === 0) return;
    typing.disconnect();
    typedInto.resolve(pageWithTheCursor());
    // oxlint-disable-next-line typescript/no-deprecated -- only execCommand types before the next step of the page change
    document.execCommand('insertText', false, letter);
  });
  typing.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => typing.disconnect());
  return typedInto.promise;
}

function fileSearch() {
  return page.getByRole('textbox', { name: 'Search files', exact: true });
}

test.each([
  { what: 'a new page', change: 'create', path: 'Ideas.md', name: nameNewFile, kept: [] },
  { what: 'a new text file', change: 'create', path: 'ideas.py', name: nameNewFile, kept: [] },
  { what: 'a new Makefile', change: 'create', path: 'Makefile', name: nameNewFile, kept: [] },
  {
    what: 'the open page',
    change: 'rename',
    path: 'Ideas.md',
    name: nameOpenPage,
    kept: [BRAIN_NOTE_TEXT],
  },
] as const)(
  'what is typed right after naming $what is in it, also while the server has not answered',
  async ({ change, path, name, kept }) => {
    const answer = held();
    await openFilesWindow({ documents: ['source.md'], changes: { [change]: answer.answer } });
    await name(path);

    await userEvent.keyboard(`{Enter}${TYPED}`);
    expect(fileSearch().elements()).toEqual([]);
    answer.release();

    await eventually(pageWithTheCursor).toBe(path);
    await userEvent.keyboard('!');
    const [first, last] = LINES;
    await eventually(() => linesOf(path)).toEqual([first, `${last}!${kept.join('')}`]);
    expect(shownAddress()).toBe(path);
  },
);

test('a new Makefile takes typing before the file list refreshes', async () => {
  const previous = getConfig().reactStrictMode;
  configure({ reactStrictMode: true });
  onTestFinished(() => configure({ reactStrictMode: previous }));
  const answer = held();
  const { holdListings } = await openFilesWindow({
    documents: ['source.md'],
    changes: { create: answer.answer },
  });
  await openPage('source.md');
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(search.getByRole('combobox')).toHaveFocus();
  await userEvent.keyboard('New file');
  await search.getByRole('option', { name: /^New file/ }).click();
  const path = 'tools/Makefile';
  await page.getByRole('dialog', { name: 'New file' }).getByRole('textbox').fill(path);
  const refresh = holdListings();
  await userEvent.keyboard('{Enter}all');
  answer.release();
  const editor = page.getByRole('textbox', { name: 'Makefile — text editor' });
  await expect.element(editor).toHaveFocus();
  refresh();
  await userEvent.keyboard(':');
  await eventually(() => linesOf(path)).toEqual(['all:']);
});

test('Select all marks the letters that wait for a new file, and no command changes another file meanwhile', async () => {
  const answer = held();
  const { sent, paths } = await openFilesWindow({
    documents: ['source.md'],
    changes: { create: answer.answer },
  });
  await nameNewFile('ideas.py');

  await userEvent.keyboard('{Enter}ab');
  for (const key of ['z', 'y', 'a', 'c', 'x', 'd', '{Backspace}'])
    await userEvent.keyboard(`{ControlOrMeta>}${key}{/ControlOrMeta}`);
  await userEvent.keyboard('{Delete}c');
  expect(page.getByRole('alertdialog').elements()).toEqual([]);
  answer.release();

  await eventually(pageWithTheCursor).toBe('ideas.py');
  await eventually(() => linesOf('ideas.py')).toEqual(['c']);
  expect(sent.map(({ change }) => change)).toEqual(['create']);
  expect(paths().toSorted()).toEqual(['ideas.py', 'source.md']);
});

test('a rename that the server refuses leaves what was typed after it out of the page, and Files searches again', async () => {
  const answer = held();
  await openFilesWindow({ documents: ['source.md'], changes: { rename: answer.answer } });
  await nameOpenPage('Ideas.md');

  await userEvent.keyboard('{Enter}typed');
  answer.release(refused(NO_CHANGES));
  await expect.element(page.getByText(NO_CHANGES, { exact: true })).toBeVisible();

  expect(linesOf('source.md')).toEqual([BRAIN_NOTE_TEXT]);
  expect(fileSearch().elements()).toEqual([]);
  await userEvent.keyboard('so');
  await expect.element(fileSearch()).toHaveValue('so');
});

test.each([
  { what: 'a page renamed to a text file', from: 'source.md', path: 'ideas.py', text: 'Kept.' },
  { what: 'a text file renamed to a page', from: 'source.py', path: 'Ideas.md', text: 'Kept.' },
  {
    what: 'a renamed slide deck',
    from: 'source.md',
    path: 'Ideas.md',
    text: '---\nslides: true\n---\n\nKept.',
  },
])(
  'what is typed right after the rename is in $what, with the cursor',
  async ({ from, path, text }) => {
    const answer = held();
    await openFilesWindow({
      documents: [from],
      documentText: () => text,
      changes: { rename: answer.answer },
    });
    await row(from).click();
    await expect.element(page.getByText('Kept.').first()).toBeVisible();
    await row(from).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await nameField(from).fill(path);

    await userEvent.keyboard('{Enter}be');
    answer.release();
    await eventually(pageWithTheCursor).toBe(path);
    await userEvent.keyboard('fore');

    await eventually(() => document.activeElement?.textContent).toContain('before');
    expect(document.activeElement?.textContent).toContain('Kept.');
  },
);

test('a click into the page while its rename is on its way puts what was typed there first', async () => {
  const answer = held();
  await openFilesWindow({ documents: ['source.md'], changes: { rename: answer.answer } });
  await nameOpenPage('Ideas.md');
  const shown = `one ${BRAIN_NOTE_TEXT}`;

  await userEvent.keyboard('{Enter}one ');
  await page.getByText(BRAIN_NOTE_TEXT).click();
  await eventually(() => linesOf('source.md')).toEqual([shown]);
  await eventually(() => getEditorForDoc('source.md')?.state.selection.head).toBe(shown.length + 1);
  await userEvent.keyboard(' two');
  answer.release();

  await eventually(pageWithTheCursor).toBe('Ideas.md');
  await eventually(() => linesOf('Ideas.md')).toEqual([`${shown} two`]);
});

test('what is typed right after the New file shortcut on a row is in the untitled page', async () => {
  const answer = held();
  await openFilesWindow({ documents: ['source.md'], changes: { create: answer.answer } });
  await row('source.md').click();
  await expect.element(page.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();

  await userEvent.keyboard(`{ControlOrMeta>}n{/ControlOrMeta}${TYPED}`);
  await eventually(pageWithTheCursor).toBe('untitled.md');
  await eventually(() => linesOf('untitled.md')).toEqual(LINES);
});

test('what is typed after a refused text file is in no later file of that name', async () => {
  const answer = held();
  const { files } = await openFilesWindow({
    documents: ['source.md'],
    changes: { create: answer.answer },
  });
  await nameNewFile('ideas.py');
  await userEvent.keyboard('{Enter}ab');
  answer.release(refused(NO_CHANGES));
  await expect.element(page.getByText(NO_CHANGES, { exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');

  await addFromOutside(files, 'ideas.py');
  await row('ideas.py').click();
  await eventually(() => linesOf('ideas.py')).toEqual([BRAIN_NOTE_TEXT]);
});

test.each([
  { named: 'Ideas.md', stored: 'Ideas 2.md' },
  { named: 'ideas.py', stored: 'ideas 2.py' },
])(
  'what is typed right after naming $named is in $stored when the server stores it there, also when an arrow key ended the wait',
  async ({ named, stored }) => {
    const document = documentItem(stored);
    const { files } = await openFilesWindow({
      documents: ['source.md'],
      documentText: () => '',
      changes: {
        create: () => {
          files.add(document);
          return Response.json({ document }, { status: 201 });
        },
      },
    });
    await nameNewFile(named);

    await userEvent.keyboard('{Enter}ab{ArrowDown}');

    await eventually(() => linesOf(stored)).toEqual(['ab']);
  },
);

test('what is typed while a new page changes to the name that the server gave it is in it', async () => {
  const stored = 'Ideas 2.md';
  const document = documentItem(stored);
  const answer = held();
  const { files } = await openFilesWindow({
    documents: ['source.md'],
    documentText: () => '',
    changes: { create: answer.answer },
  });
  await nameNewFile('Ideas.md');
  await userEvent.keyboard('{Enter}a');
  await eventually(pageWithTheCursor).toBe('Ideas.md');
  const typedInto = typeOnceTheTabShows(stored, 'b');

  answer.release(() => {
    files.add(document);
    return Response.json({ document }, { status: 201 });
  });
  await eventually(pageWithTheCursor).toBe(stored);
  await userEvent.keyboard('c');

  await eventually(() => linesOf(stored)).toEqual(['abc']);
  expect(await typedInto).toBe('Ideas.md');
});

test('what is typed while another page opens is not in the page that is left', async () => {
  await openFilesWindow({ documents: ['source.md', 'other.md'] });
  await openPage('source.md');
  await page.getByText(BRAIN_NOTE_TEXT, { exact: true }).click();
  const typedInto = typeOnceTheTabShows('other.md', 'b');

  location.hash = '#/other.md';

  expect(await typedInto).toBe('source.md');
  expect(linesOf('source.md')).toEqual([BRAIN_NOTE_TEXT]);
});

test('what is typed for a text file is in it, also when a new page was started before the server answered', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['source.md'],
    changes: { create: inTurn(answer.answer) },
  });
  await nameNewFile('ideas.py');

  await userEvent.keyboard('{Enter}ab{ControlOrMeta>}n{/ControlOrMeta}cd');
  await eventually(() => linesOf('untitled.md')).toEqual(['cd']);
  answer.release();

  await eventually(() => linesOf('ideas.py')).toEqual(['ab']);
});

test('what is typed for a text file whose answer was lost is in it once it is opened', async () => {
  await openFilesWindow({
    documents: ['source.md'],
    changes: { create: appliedButUnanswered },
  });
  await nameNewFile('ideas.py');
  await userEvent.keyboard('{Enter}ab');
  await expect.element(page.getByText(NETWORK_ERROR)).toBeVisible();

  await row('ideas.py').click();
  await eventually(() => linesOf('ideas.py')).toEqual(['ab']);
});

test.each([
  {
    what: 'renaming the open page',
    path: 'Ideas.md',
    move: async () => {
      await nameOpenPage('Ideas.md');
      await userEvent.keyboard('{Enter}');
    },
  },
  {
    what: 'dragging the open page',
    path: 'notes/source.md',
    move: async () => {
      await openPage('source.md');
      await userEvent.dragAndDrop(row('source.md'), row('notes'));
    },
  },
])(
  'what is typed after $what waits when the answer is lost, and is in the page once its new place is known',
  async ({ path, move }) => {
    await openFilesWindow({
      documents: ['source.md', 'notes/draft.md'],
      changes: { rename: appliedButUnanswered },
    });
    await move();
    await userEvent.keyboard('be');
    await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
    await userEvent.keyboard('fore');

    const provider = window.__activeProvider ?? expect.unreachable('no page is connected');
    emitProviderEvent(provider, 'authenticationFailed', { reason: `rename-redirect:${path}` });

    await eventually(pageWithTheCursor).toBe(path);
    await eventually(() => linesOf(path)).toEqual([`before${BRAIN_NOTE_TEXT}`]);
    expect(fileSearch().elements()).toEqual([]);
  },
);

test('what is typed after a rename that could not be sent is in the page under its old name', async () => {
  await openFilesWindow({ documents: ['source.md'], changes: { rename: neverSent } });
  await nameOpenPage('Ideas.md');

  await userEvent.keyboard('{Enter}ab');
  await expect.element(page.getByText(NETWORK_ERROR).first()).toBeVisible();
  await page.getByText(BRAIN_NOTE_TEXT).click();

  await eventually(() => linesOf('source.md')).toEqual([`ab${BRAIN_NOTE_TEXT}`]);
});

test.each([
  {
    fate: 'is in it when it moved before the other was refused',
    open: 'alpha.md',
    refusedFirst: false,
    path: 'notes/alpha.md',
    typed: 'ab',
  },
  {
    fate: 'is in it when it stayed because the other was refused first',
    open: 'beta.md',
    refusedFirst: true,
    path: 'beta.md',
    typed: 'ab',
  },
  {
    fate: 'is left out when its own move was refused',
    open: 'alpha.md',
    refusedFirst: true,
    path: 'alpha.md',
    typed: '',
  },
])(
  'what is typed for the open page after dragging it with another file $fate',
  async ({ open, refusedFirst, path, typed }) => {
    const answer = held();
    const { sentPaths } = await openFilesWindow({
      documents: ['alpha.md', 'beta.md', 'notes/draft.md'],
      changes: { rename: inTurn(answer.answer, refused(NO_CHANGES)) },
    });
    await openPage(open);
    await dragBothIntoNotes(open);
    await eventually(() => sentPaths('rename')).toEqual(['notes/alpha.md']);

    await userEvent.keyboard('ab');
    answer.release(refusedFirst ? refused(NO_CHANGES) : undefined);

    await expect.element(page.getByText(NO_CHANGES).first()).toBeVisible();
    const shown = `${typed}${BRAIN_NOTE_TEXT}`;
    await eventually(() => linesOf(path)).toEqual([shown]);
    expect(fileSearch().elements()).toEqual([]);
    await page.getByText(shown).click();
    await eventually(pageWithTheCursor).toBe(path);
    await userEvent.keyboard('!');
    await eventually(() => linesOf(path)).toEqual([`${shown}!`]);
  },
);

test('what is typed after Undo has moved the open page back is in it, also when the other file is refused', async () => {
  const answer = held();
  const now: ChangeAnswer = (apply) => apply();
  const { sentPaths } = await openFilesWindow({
    documents: ['alpha.md', 'beta.md', 'notes/draft.md'],
    trashRetentionDays: 30,
    changes: { rename: inTurn(now, now, answer.answer, refused(NO_CHANGES)) },
  });
  await openPage('beta.md');
  await dragBothIntoNotes('beta.md');
  await eventually(shownAddress).toBe('notes/beta.md');
  await row('beta.md').click();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await eventually(() => sentPaths('rename')).toHaveLength(3);
  expect(sentPaths('rename').at(-1)).toBe('beta.md');

  await userEvent.keyboard('ab');
  answer.release();

  await eventually(() => linesOf('beta.md')).toEqual([`ab${BRAIN_NOTE_TEXT}`]);
  expect(sentPaths('rename')).toHaveLength(4);
});

const LONG_PAGE = `See [[#Details]]\n\n${'Introduction.\n\n'.repeat(30)}## Details\n\n${'Example.\n\n'.repeat(40)}`;

function region(name: string) {
  return page.getByRole('region', { name, exact: true });
}

function headingBelowTop(name: string): number {
  const pane = region(name);
  const heading = pane.getByRole('heading', { name: 'Details', exact: true });
  return heading.element().getBoundingClientRect().top - pane.element().getBoundingClientRect().top;
}

async function expectSpaceScrollsPastTheHeading(name: string): Promise<void> {
  await expect.element(region(name)).toHaveFocus();
  await eventually(() => Math.abs(headingBelowTop(name))).toBeLessThan(150);
  await userEvent.keyboard('{ }');
  await eventually(() => headingBelowTop(name)).toBeLessThan(-150);
  await expect
    .element(page.getByRole('button', { name: 'Wiki link: Details' }))
    .toBeInTheDocument();
}

test('Space after following a heading and renaming the page scrolls past the heading and keeps the link', async () => {
  await openFilesWindow({ documents: ['source.md'], documentText: () => LONG_PAGE });
  await row('source.md').dblClick();
  await page.getByRole('button', { name: 'Wiki link: Details' }).click();
  await expect.element(region('source.md')).toHaveFocus();
  await eventually(() => Math.abs(headingBelowTop('source.md'))).toBeLessThan(150);

  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await nameField('source.md').fill('Summary');
  await userEvent.keyboard('{Enter}');

  await expectSpaceScrollsPastTheHeading('Summary.md');
});

test.each([
  { cursor: 'was never placed', place: async () => {} },
  {
    cursor: 'was left further up',
    place: async () => {
      await page.getByText('Introduction.').first().click();
      await eventually(pageWithTheCursor).toBe('source.md');
    },
  },
])(
  'a letter after renaming a page scrolled away from a cursor that $cursor changes nothing until one clicks into the text',
  async ({ place }) => {
    await openFilesWindow({ documents: ['source.md'], documentText: () => LONG_PAGE });
    await row('source.md').dblClick();
    const heading = page.getByRole('heading', { name: 'Details', exact: true });
    await expect.element(heading).toBeInTheDocument();
    await place();
    heading.element().scrollIntoView({ block: 'start' });
    await eventually(() => Math.abs(headingBelowTop('source.md'))).toBeLessThan(150);
    const lines = linesOf('source.md');

    await row('source.md').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await nameField('source.md').fill('Summary');
    await userEvent.keyboard('{Enter}');
    await eventually(shownAddress).toBe('Summary.md');
    await eventually(() =>
      document.activeElement
        ?.closest('[data-ok-activity-host]')
        ?.getAttribute('data-ok-activity-host'),
    ).toBe('Summary.md');
    await userEvent.keyboard('x');

    expect(linesOf('Summary.md')).toEqual(lines);

    await heading.click();
    await userEvent.keyboard('{End}!');
    await expect.element(page.getByRole('heading', { name: 'Details!' })).toBeVisible();
  },
);

test('clicking back into the text while renaming a page being read keeps the caret for typing', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['source.md'],
    documentText: () => 'See [[#Details]]\n\n## Details\n\nAt noon.',
    changes: { rename: answer.answer },
  });
  await row('source.md').dblClick();
  await page.getByRole('button', { name: 'Wiki link: Details' }).click();
  await expect.element(page.getByRole('region', { name: 'source.md', exact: true })).toHaveFocus();
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await nameField('source.md').fill('Summary');
  await userEvent.keyboard('{Enter}');
  await page.getByText('At noon.').click();
  await userEvent.keyboard('{End} First');
  answer.release();
  await eventually(pageWithTheCursor).toBe('Summary.md');
  await userEvent.keyboard(' second');
  await eventually(() => linesOf('Summary.md')).toContain('At noon. First second');
});

test('following a heading while the rename is on its way keeps Space scrolling and the link', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['source.md'],
    documentText: () => LONG_PAGE,
    changes: { rename: answer.answer },
  });
  await row('source.md').dblClick();
  await page.getByText('Introduction.').first().click();
  await eventually(pageWithTheCursor).toBe('source.md');
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await nameField('source.md').fill('Summary');
  await userEvent.keyboard('{Enter}');
  await page.getByRole('button', { name: 'Wiki link: Details' }).click();
  await expect.element(region('source.md')).toHaveFocus();
  await eventually(() => Math.abs(headingBelowTop('source.md'))).toBeLessThan(150);
  answer.release();

  await expectSpaceScrollsPastTheHeading('Summary.md');
});

test.each([
  { from: 'source.py', reads: '.cm-scroller' },
  { from: 'source.md', reads: '.editor-doc-scroll' },
])(
  'Space scrolls the text file that $from becomes while it is being read',
  async ({ from, reads }) => {
    const text = Array.from({ length: 200 }, (_, line) => `line ${line}`).join('\n\n');
    await openFilesWindow({ documents: ['other.md', from], documentText: () => text });
    await row(from).dblClick();
    await eventually(shownAddress).toBe(from);
    await row('other.md').dblClick();
    await eventually(shownAddress).toBe('other.md');
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await page.getByTestId(`command-palette-nav-file-${from}`).click();
    await eventually(() => document.activeElement?.matches(reads)).toBe(true);

    await row(from).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await nameField(from).fill('ideas.py');
    await userEvent.keyboard('{Enter}');

    const scroller = () =>
      document.querySelector(
        '[data-ok-activity-host="ideas.py"] [data-text-doc-editor] .cm-scroller',
      );
    await eventually(() => scroller()?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(scroller());
    await userEvent.keyboard('{ }');
    await eventually(() => scroller()?.scrollTop).toBeGreaterThan(100);
  },
);
