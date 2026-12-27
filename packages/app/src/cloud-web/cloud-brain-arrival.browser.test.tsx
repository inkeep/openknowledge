import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import type { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { advanceTime, useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import {
  expectDocumentShown,
  HANDBOOK,
  HANDBOOK_PATH,
  openCloudBrainPageAt,
  textOf,
  treeRow,
} from './cloud-brain-page.test-helper';
import type { UnroutedAnswer } from './cloud-web-shell.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';

const pane = page.getByTestId('editor-pane:pane-main');
const newFile = pane.getByRole('button', { name: 'New file', exact: true });
const loadingDocument = page.getByRole('status', { name: 'Loading document', exact: true });
const brainLink = page.getByRole('link', { name: HANDBOOK.name, exact: true });

function createdDocumentAnswer(path: string): Response {
  return Response.json(
    {
      document: documentItem(path),
      etag: '"r1"',
      summary: null,
      brokenLinks: [],
      brokenLinkSuppression: null,
      hints: [],
    } satisfies PublicApiOutputs['brains']['documents']['create'],
    { status: 201 },
  );
}

const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });

async function searchPalette(query: string): Promise<void> {
  await page.getByRole('button', { name: `Search ${HANDBOOK.name}`, exact: true }).click();
  await palette.getByRole('combobox').fill(query);
}

async function enterBrainWithListingHeld(
  documents: readonly string[],
  prepare: (fake: SettingsApiFake) => unknown = () => {},
  unrouted?: UnroutedAnswer,
) {
  let listing: ReturnType<SettingsApiFake['hold']> | undefined;
  const opened = await openCloudBrainPageAt('/acme', {
    documents,
    unrouted,
    prepare: (fake) => {
      prepare(fake);
      listing = fake.hold('brains.files.list', {
        only: ({ params }) => params.recursive === 'true',
      });
    },
  });
  await brainLink.first().click();
  await listing?.reached;
  await expect.element(loadingDocument).toBeVisible();
  await expect.element(newFile).not.toBeInTheDocument();
  return { ...opened, release: () => listing?.release() };
}

test('a brain shows its README once its file list is in, and stays empty after the last tab is closed until it is entered again', async () => {
  const { release, shownAt } = await enterBrainWithListingHeld(['README.md', 'notes/plan.md']);
  release();
  await expectDocumentShown('README.md');
  await expect.element(newFile).not.toBeInTheDocument();

  await page.getByTestId('editor-tab-close-button').click();
  await expect.element(newFile).toBeVisible();
  await expect.element(loadingDocument).not.toBeInTheDocument();
  await expect
    .element(page.getByText(textOf('README.md'), { exact: true }))
    .not.toBeInTheDocument();

  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await shownAt('/acme');
  await brainLink.first().click();
  await expectDocumentShown('README.md');
});

test.each([
  { brain: 'a brain with no files', documents: [] },
  { brain: 'a brain with no landing document', documents: ['notes/plan.md'] },
])('$brain offers New file once its file list is in', async ({ documents }) => {
  const { release } = await enterBrainWithListingHeld(documents);
  release();
  await expect.element(newFile).toBeVisible();
  await expect.element(loadingDocument).not.toBeInTheDocument();
});

test('a brain whose first file list fails offers New file', async () => {
  const { release } = await enterBrainWithListingHeld(['README.md'], (fake) =>
    fake.failEvery('brains.files.list', { status: 400, code: 'BAD_REQUEST' }),
  );
  release();
  await expect.element(newFile).toBeVisible();
  await expect.element(newFile).toBeEnabled();
  await expect.element(loadingDocument).not.toBeInTheDocument();
});

test('a page made from New tab before the first file list is in stays open', async () => {
  const { release } = await enterBrainWithListingHeld(
    ['README.md'],
    (fake) => fake.failEvery('brains.search', { status: 500 }),
    (url, init) =>
      init.method === 'POST' && url.pathname.endsWith('/documents')
        ? Promise.resolve(createdDocumentAnswer('untitled.md'))
        : undefined,
  );
  await page.getByRole('button', { name: 'New tab', exact: true }).click();
  await expectDocumentShown('untitled.md');
  release();
  await searchPalette('README');
  await expect.element(page.getByTestId('command-palette-nav-file-README.md')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(palette).not.toBeInTheDocument();
  expect(
    document.querySelector('[data-editor-tab-id="untitled.md"]')?.getAttribute('aria-current'),
  ).toBe('page');
  await expectDocumentShown('untitled.md');
  await expect
    .element(page.getByText(textOf('README.md'), { exact: true }))
    .not.toBeInTheDocument();
});

test('what is typed right after a click on New tab goes into the page, before the server has answered', async () => {
  const answer = Promise.withResolvers<Response>();
  const { release } = await enterBrainWithListingHeld([], undefined, (url, init) =>
    init.method === 'POST' && url.pathname.endsWith('/documents') ? answer.promise : undefined,
  );
  await page.getByRole('button', { name: 'New tab', exact: true }).click();
  await userEvent.keyboard(' Plan for it');
  const written = page.getByRole('textbox', { name: 'Page content' });
  await expect.poll(() => written.query()?.textContent).toContain(' Plan for it');
  answer.resolve(createdDocumentAnswer('untitled.md'));
  await expectDocumentShown('untitled.md');
  expect(written.element().textContent).toContain(' Plan for it');
  expect(page.getByTestId('editor-tab-close-button').elements()).toHaveLength(1);
  release();
});

test('dotfiles stay out of the file tree until this device shows them, from the tree menu or the palette', async () => {
  await openCloudBrainPageAt(`${HANDBOOK_PATH}/`, {
    documents: ['visible.md', '.gitignore', '.github/workflows/ci.yml'],
  });
  await expect.element(treeRow('visible.md')).toBeVisible();
  await expect.element(treeRow('.gitignore')).not.toBeInTheDocument();
  await expect.element(treeRow('.github')).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'Tree view options', exact: true }).click();
  await page.getByTestId('tree-options-show-hidden-files').click();
  await userEvent.keyboard('{Escape}');
  await expect.element(treeRow('.gitignore')).toBeVisible();
  await expect.element(treeRow('.github')).toBeVisible();

  await searchPalette('hidden files');
  await page.getByTestId('command-palette-toggle-show-hidden-files').click();
  await expect.element(treeRow('.gitignore')).not.toBeInTheDocument();
  await expect.element(treeRow('visible.md')).toBeVisible();
});

const LONGEST_RECONNECT_WAIT_MS = 30_000;

test('a brain that refuses the person says so at its address, in the frame of its workspace', async () => {
  const address = '/acme/no-such-brain/';
  await openCloudBrainPageAt(address);
  await expect
    .element(page.getByRole('heading', { name: "This brain isn't available", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole('navigation', { name: 'Workspace', exact: true }))
    .toBeVisible();
  const main = page.getByRole('main');
  await expect
    .element(main.getByRole('link', { name: 'Go to Home', exact: true }))
    .toHaveAttribute('href', '/acme');
  await expect
    .element(main.getByRole('button', { name: 'Report a bug', exact: true }))
    .toBeVisible();
  expect(main.element().textContent).not.toContain('no-such-brain');
  expect(window.location.pathname).toBe(address);
});

test('a dropped live connection reads the server again once it is back', async () => {
  const sockets: FakeCollabSocket[] = [];
  const { fake } = await openCloudBrainPageAt(`${HANDBOOK_PATH}/~/README.md`, {
    documents: ['README.md'],
    WebSocket: brainDocumentSocket(textOf, (socket) => sockets.push(socket)),
  });
  await expectDocumentShown('README.md');
  const statusReads = () =>
    fake.requests.filter(({ operation }) => operation === 'brains.server.status.get').length;
  await expect.poll(statusReads).toBeGreaterThan(0);
  const before = statusReads();
  useControlledTime();
  for (const socket of sockets) socket.closeFromServer(1006, '');
  await advanceTime(LONGEST_RECONNECT_WAIT_MS);
  await expect.poll(statusReads).toBeGreaterThan(before);
});

const UNSAFE_CHARACTERS = {
  'a right-to-left override': '\u202E',
  'a left-to-right isolate': '\u2066',
  'a C1 next line': '\u0085',
  'a tab': '\t',
  'a line separator': '\u2028',
  'a zero-width space': '\u200B',
  'a byte order mark': '\uFEFF',
};

test('the file tree writes out the unsafe characters of a name, and opens the file by its stored name', async () => {
  const names = Object.entries(UNSAFE_CHARACTERS).map(([label, character], index) => ({
    label,
    character,
    written: `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    path: `invoice-${index}${character}fdp.md`,
    index,
  }));
  await openCloudBrainPageAt(`${HANDBOOK_PATH}/`, { documents: names.map(({ path }) => path) });
  for (const { label, character, written, index } of names) {
    const row = treeRow(`invoice-${index}${written}fdp.md`);
    await expect.element(row, { message: label }).toBeVisible();
    expect(row.element().textContent, label).not.toContain(character);
  }
  const [spoof] = names;
  if (spoof === undefined) throw new Error('No name was listed');
  await treeRow(`invoice-0${spoof.written}fdp.md`).click();
  await expect
    .poll(() => decodeURIComponent(window.location.pathname))
    .toBe(`${HANDBOOK_PATH}/~/${spoof.path}`);
  await expectDocumentShown(spoof.path);
});
