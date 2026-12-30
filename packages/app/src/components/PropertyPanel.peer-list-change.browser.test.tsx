import { HocuspocusProvider } from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { fireEvent } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  lifecycleCloud,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import { __resetCloudUploadQueueForTests } from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { PropertyProvider } from './PropertyContext';
import { PropertyPanel } from './PropertyPanel';
import { BaseToaster } from './ui/base-toast';

withAppStylesheet();

type Items = ReadonlyArray<Record<string, unknown> | string>;

const A = { name: 'A' };
const B = { name: 'B' };
const C = { name: 'C' };
const NEW = { name: 'New' };
const LIST_CHANGED = 'The list changed, so this was not saved. Check it and try again.';

const UPLOAD_STEP = { timeout: 10_000 };

const pageWith = (items: Items) => `---\nitems: ${JSON.stringify(items)}\n---\n`;

function renderList(items: Items) {
  const provider = new HocuspocusProvider({
    ...UNCONNECTED_SOCKET,
    name: `peer-list-${crypto.randomUUID()}`,
  });
  onTestFinished(() => provider.destroy());
  const source = provider.document.getText('source');
  source.insert(0, pageWith(items));
  const peer = new Y.Doc();
  onTestFinished(() => peer.destroy());

  renderWithI18n(
    <>
      <PropertyProvider>
        <PropertyPanel provider={provider} />
      </PropertyProvider>
      <BaseToaster />
    </>,
  );

  return {
    readItems: () => readFmMap(source.toString()).items,
    peerWrites(next: Items) {
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(provider.document));
      const peerSource = peer.getText('source');
      peer.transact(() => {
        peerSource.delete(0, peerSource.length);
        peerSource.insert(0, pageWith(next));
      });
      Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(peer), 'peer');
    },
  };
}

const button = (name: string) => page.getByRole('button', { name, exact: true });
const item = (place: number) => page.getByTestId('array-item').nth(place - 1);
const field = (place: number, name: string, role: 'textbox' | 'spinbutton' = 'textbox') =>
  item(place).getByRole(role, { name: `${name} value`, exact: true });
const shownNames = () =>
  page
    .getByTestId('array-item')
    .elements()
    .map((row) => row.querySelector('textarea')?.value);

function hidePage() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  visibility.mockRestore();
}

async function clickBeforeRedraw(control: Locator, change: () => void) {
  await expect.element(control).toBeInTheDocument();
  const element = control.element() as HTMLElement;
  change();
  element.click();
}

function serveEmojiData() {
  const realFetch = globalThis.fetch;
  const answers: Record<string, unknown> = {
    'data.json': [{ emoji: '🎉', group: 8, label: 'party popper', version: 0.6 }],
    'messages.json': {
      groups: [{ key: 'activities', message: 'activities', order: 8 }],
      subgroups: [],
      skinTones: [],
    },
  };
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const file = url.split('/emojibase-data@latest/en/')[1];
    return file === undefined
      ? realFetch(input, init)
      : Promise.resolve(Response.json(answers[file]));
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('frimousse/data/en');
    sessionStorage.removeItem('frimousse/metadata');
  });
}

function holdUploads() {
  const previousUrl = window.location.href;
  window.history.replaceState(
    null,
    '',
    '/projects/12345678-1234-4234-8234-123456789012#/docs/note.md',
  );
  publishListedDocuments(['docs/note.md']);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true });
  const cloud = lifecycleCloud({ folder: 'docs' });
  const { goOnline, queue } = installOfflineCloudUploadQueue(cloud.fetch);
  onTestFinished(() => {
    window.history.replaceState(null, '', previousUrl);
    __resetPageListCacheForTests();
    __resetCloudUploadQueueForTests();
    __resetFileOpsCapabilityStoreForTests();
    setBrowserBrainEntryAccess(null);
  });
  const waiting = () => [...queue.jobs().values()].some((job) => job.phase.kind === 'waiting');
  const finished = () => cloud.routes.some((route) => route.endsWith('/complete'));
  return { goOnline, waiting, finished };
}

async function openCoverChooser(place: number) {
  const input = item(place).element().querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error('the cover file input did not render');
  const opened = vi.spyOn(input, 'click').mockImplementation(() => undefined);
  await item(place).getByRole('button', { name: 'Upload cover' }).click();
  expect(opened).toHaveBeenCalledOnce();
  return () =>
    userEvent.upload(input, new File([assetBytes('png')], 'party.png', { type: 'image/png' }));
}

describe('PropertyPanel — a click on a list that someone else just changed', () => {
  test.for([
    { label: 'an item that moved down', shown: [A, B, C], live: [NEW, A, B, C], place: 3, now: 4 },
    { label: 'the only item, when another arrived', shown: [A], live: [A, NEW], place: 1, now: 1 },
  ])('Remove on $label removes nothing', async ({ shown, live, place, now }) => {
    const { readItems, peerWrites } = renderList(shown);

    await clickBeforeRedraw(button(`Remove item ${place}`), () => peerWrites(live));

    expect(readItems()).toEqual(live);
    await expect.element(item(now).getByText(LIST_CHANGED)).toBeVisible();
  });
});

describe('PropertyPanel — a drag in a list that someone else changes meanwhile', () => {
  test.for([
    { label: 'an item', grip: 'Drag item 1 to reorder' },
    { label: 'a property of an item', grip: 'Drag name to reorder' },
  ])('dropping $label moves nothing', async ({ grip }) => {
    const shown = [{ ...A, year: 1 }, B];
    const { readItems, peerWrites } = renderList(shown);
    const handle = item(1).getByRole('button', { name: grip });
    await expect.element(handle).toBeInTheDocument();
    (handle.element() as HTMLElement).focus();
    await userEvent.keyboard(' ');
    await expect.element(handle).toHaveAttribute('aria-pressed', 'true');

    const live = [{ ...A, year: 1 }, C];
    peerWrites(live);
    await expect.poll(shownNames).toEqual(['A', 'C']);
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(page.getByText(/is over|was moved over/).first()).toBeInTheDocument();
    await userEvent.keyboard(' ');

    await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
    expect(readItems()).toEqual(live);
  });
});

describe('PropertyPanel — text typed for a list item that someone else replaces', () => {
  test.for([
    { name: 'role', saved: 'writer', other: 'critic', typed: 'editor', now: 'editor' },
    { name: 'count', saved: 1, other: 2, typed: '42', now: 42, role: 'spinbutton' as const },
    {
      name: 'due',
      saved: '2026-01-05',
      other: '2026-01-06',
      typed: 'Feb 7, 2026',
      now: '2026-02-07',
    },
    { name: 'labels', saved: ['one'], other: ['three'], typed: 'two', now: ['three', 'two'] },
    { name: 'icon', saved: 'a.png', other: 'c.png', typed: 'b.png', now: 'b.png' },
    { name: 'cover', saved: 'a.png', other: 'c.png', typed: 'b.png', now: 'b.png' },
  ])(
    'stays in $name with the reason, and Enter saves it but leaving the field or hiding the page does not',
    async ({ name, saved, other, typed, now, role }) => {
      const { readItems, peerWrites } = renderList([{ ...A, [name]: saved }, B]);
      const input = field(1, name, role);
      await input.fill(String(typed));

      const live = [{ ...C, [name]: other }, B];
      peerWrites(live);
      await expect.poll(shownNames).toEqual(['C', 'B']);
      await field(2, 'name').click();

      expect(readItems()).toEqual(live);
      await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
      await expect.element(input).toHaveValue(typed);
      await input.click();
      await field(2, 'name').click();
      await expect.element(input).toHaveValue(typed);
      expect(readItems()).toEqual(live);
      hidePage();
      expect(readItems()).toEqual(live);
      await expect.element(input).toHaveValue(typed);

      await input.click();
      await userEvent.keyboard('{Enter}');
      await expect.poll(readItems).toEqual([{ ...C, [name]: now }, B]);
    },
  );

  test.for([
    {
      name: 'count',
      saved: 1,
      typed: '12.',
      shared: 12,
      theirs: 12,
      rest: '50',
      role: 'spinbutton' as const,
    },
    {
      name: 'count',
      saved: 1,
      typed: '12.',
      shared: 12,
      theirs: 48,
      rest: '50',
      role: 'spinbutton' as const,
    },
    {
      name: 'due',
      saved: '2026-01-05',
      typed: '1/5/',
      shared: '2026-01-05',
      theirs: '2026-01-05',
      rest: '2027',
    },
  ])(
    'going on in $name after a look at another window does not change the item with $theirs that someone else put there',
    async ({ name, saved, typed, shared, theirs, rest, role }) => {
      const { readItems, peerWrites } = renderList([{ ...A, [name]: saved }, B]);
      const input = field(1, name, role);
      await input.fill(typed);
      fireEvent.blur(input.element());
      await expect.poll(readItems).toEqual([{ ...A, [name]: shared }, B]);
      const live = [{ ...C, [name]: theirs }, B];
      peerWrites(live);
      await expect.poll(shownNames).toEqual(['C', 'B']);

      await userEvent.keyboard(rest);
      await field(2, 'name').click();

      expect(readItems()).toEqual(live);
      await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
      await expect.element(input).toHaveValue(`${typed}${rest}`);
    },
  );

  test('going on after a look at another window saves the rest in the same item', async () => {
    const { readItems } = renderList([{ ...A, count: 1 }, B]);
    const input = field(1, 'count', 'spinbutton');
    await input.fill('12.');
    fireEvent.blur(input.element());
    await expect.poll(readItems).toEqual([{ ...A, count: 12 }, B]);

    await userEvent.keyboard('50');
    await field(2, 'name').click();

    await expect.poll(readItems).toEqual([{ ...A, count: 12.5 }, B]);

    await input.fill('7.');
    fireEvent.blur(input.element());
    await expect.poll(readItems).toEqual([{ ...A, count: 7 }, B]);
    await input.fill('12.5');
    await field(2, 'name').click();

    await expect.poll(readItems).toEqual([{ ...A, count: 12.5 }, B]);
  });

  test('an entry refused at a look at another window is added with one Enter', async () => {
    const { readItems, peerWrites } = renderList([{ ...A, labels: ['one'] }, B]);
    const input = field(1, 'labels');
    await input.fill('two');
    peerWrites([{ ...C, labels: ['three'] }, B]);
    await expect.poll(shownNames).toEqual(['C', 'B']);
    fireEvent.blur(input.element());
    await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();

    await userEvent.keyboard('{Enter}');

    await expect.poll(readItems).toEqual([{ ...C, labels: ['three', 'two'] }, B]);
    await expect.element(input).toHaveValue('');
  });

  test('correcting an invalid number still checks the item where typing began, also after the page was hidden', async () => {
    const { readItems, peerWrites } = renderList([{ ...A, count: 1 }, B]);
    const input = field(1, 'count', 'spinbutton');
    await input.fill('32 or 33');
    hidePage();
    const live = [{ ...C, count: 2 }, B];
    peerWrites(live);
    await expect.poll(shownNames).toEqual(['C', 'B']);
    await userEvent.keyboard('{Enter}');
    expect(input.element()).toBeInvalid();

    await input.fill('32');
    await field(2, 'name').click();

    expect(readItems()).toEqual(live);
    await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
    expect(input.element()).toHaveValue('32');
  });

  test('a new name for a property stays with the reason, and Enter saves it but leaving the field does not', async () => {
    const { readItems, peerWrites } = renderList([A, B]);
    await item(1).getByRole('button', { name: 'name', exact: true }).click();
    const input = page.getByRole('textbox', { name: 'Rename name' });
    await input.fill('title');

    peerWrites([C, B]);
    await expect.element(field(1, 'name')).toHaveValue('C');
    for (let leaves = 0; leaves < 2; leaves += 1) {
      await input.click();
      await field(2, 'name').click();
      await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
      await expect.element(input).toHaveValue('title');
      expect(readItems()).toEqual([C, B]);
    }

    await input.click();
    await userEvent.keyboard('{Enter}');
    await expect.poll(readItems).toEqual([{ title: 'C' }, B]);
  });

  test('a new property stays with the reason, and Add saves it into the item that is shown now', async () => {
    const { readItems, peerWrites } = renderList([A, B]);
    await button('Add property to items[0]').click();
    await page.getByTestId('add-property-name-input').fill('role');
    await page.getByRole('textbox', { name: 'role value', exact: true }).fill('editor');

    peerWrites([C, B]);
    await expect.poll(shownNames).toEqual(['C', 'B']);
    const add = page.getByRole('button', { name: 'Add', exact: true });
    await add.click();
    await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
    expect(readItems()).toEqual([C, B]);

    await add.click();
    await expect.poll(readItems).toEqual([{ ...C, role: 'editor' }, B]);
  });
});

describe('PropertyPanel — a menu opened for a list item that someone else replaces', () => {
  const fields = { role: 'x', due: '2026-01-05', icon: '' };

  test.for([
    {
      label: 'a type',
      open: 'role type: Text. Click to change.',
      choice: () => page.getByRole('menuitemradio', { name: 'List' }),
    },
    {
      label: 'a date',
      open: 'Open date picker for due',
      choice: () => page.getByRole('button', { name: /January 9.*2026/ }),
    },
    {
      label: 'an emoji',
      open: 'Open emoji picker for icon',
      choice: () => page.getByText('🎉'),
      pick: async () => {
        await page.getByPlaceholder('Search emoji').fill('party popper');
        await userEvent.keyboard('{Enter}');
      },
    },
  ])(
    '$label chosen there changes nothing',
    async ({ open, choice, pick = () => choice().click() }) => {
      serveEmojiData();
      const { readItems, peerWrites } = renderList([{ ...A, ...fields }, B]);
      await item(1).getByRole('button', { name: open }).click();
      await expect.element(choice()).toBeVisible();

      const live = [{ ...C, ...fields }, B];
      peerWrites(live);
      await expect.poll(shownNames).toEqual(['C', 'B']);
      await pick();

      await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
      expect(readItems()).toEqual(live);
    },
  );
});

test('PropertyPanel — a type chosen for a list of text values that someone else changed meanwhile changes nothing', async () => {
  const { readItems, peerWrites } = renderList(['one']);
  await button('items type: List. Click to change.').click();
  const text = page.getByRole('menuitemradio', { name: 'Text' });
  await expect.element(text).toBeVisible();

  peerWrites(['two', 'one']);
  await expect.element(button('Remove two')).toBeInTheDocument();
  await text.click();

  await expect.element(page.getByText(LIST_CHANGED)).toBeVisible();
  expect(readItems()).toEqual(['two', 'one']);
});

describe('PropertyPanel — a cover picked for a list item', () => {
  const withCover = (entry: { name: string }) => ({ ...entry, cover: '' });
  const before = [withCover(A), withCover(B)];

  test.for([
    { label: 'the upload runs and its item is replaced', replacedBy: [withCover(C), withCover(B)] },
    { label: 'the upload runs and its item is removed', replacedBy: [withCover(B)] },
    { label: 'the upload runs and its item loses its cover', replacedBy: [C, withCover(B)] },
    {
      label: 'the file chooser is open and its item is replaced',
      replacedBy: [withCover(C), withCover(B)],
      whileChoosing: true,
    },
  ])('is not saved when $label', async ({ replacedBy, whileChoosing = false }) => {
    const { goOnline, waiting, finished } = holdUploads();
    const { readItems, peerWrites } = renderList(before);
    const choose = await openCoverChooser(1);
    if (whileChoosing) peerWrites(replacedBy);
    await choose();
    await expect.poll(waiting, UPLOAD_STEP).toBe(true);
    if (!whileChoosing) peerWrites(replacedBy);
    await expect.poll(shownNames).toEqual(replacedBy.map(({ name }) => name));
    goOnline();

    await expect.poll(finished, UPLOAD_STEP).toBe(true);
    await expect.element(page.getByText(LIST_CHANGED)).toBeVisible();
    expect(readItems()).toEqual(replacedBy);
  });

  test('is saved when you edit that item yourself and someone else edits another one meanwhile', async () => {
    const { goOnline, waiting } = holdUploads();
    const { readItems, peerWrites } = renderList(before);
    await (await openCoverChooser(1))();
    await expect.poll(waiting, UPLOAD_STEP).toBe(true);

    await field(1, 'name').fill('A2');
    await field(2, 'name').click();
    await expect.poll(readItems).toEqual([withCover({ name: 'A2' }), withCover(B)]);
    peerWrites([withCover(NEW), withCover({ name: 'A2' }), withCover(C)]);
    goOnline();

    await expect
      .poll(readItems, UPLOAD_STEP)
      .toEqual([withCover(NEW), { name: 'A2', cover: '/docs/party.png' }, withCover(C)]);
  });
});

test('PropertyPanel — typed text stays with its item when one update edits that item and adds another', async () => {
  const { readItems, peerWrites } = renderList([A, { ...B, role: 'x' }, C]);
  await field(2, 'role').fill('editor');

  const live = [A, { ...B, role: 'y' }, C, NEW];
  peerWrites(live);
  await expect.poll(shownNames).toEqual(['A', 'B', 'C', 'New']);
  await field(3, 'name').click();

  await expect.element(item(2).getByText(LIST_CHANGED)).toBeVisible();
  await expect.element(field(2, 'role')).toHaveValue('editor');
  expect(readItems()).toEqual(live);
});

test('PropertyPanel — a refused value is saved by leaving the field once you changed its list yourself', async () => {
  const { readItems, peerWrites } = renderList([{ ...A, labels: ['one'] }, B]);
  await field(1, 'labels').fill('two');
  peerWrites([{ ...C, labels: ['three', 'four'] }, B]);
  await expect.poll(shownNames).toEqual(['C', 'B']);
  await field(2, 'name').click();
  await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();

  await button('Remove three').click();
  await expect.element(item(1).getByText(LIST_CHANGED)).not.toBeInTheDocument();
  await field(1, 'labels').click();
  await field(2, 'name').click();

  await expect.poll(readItems).toEqual([{ ...C, labels: ['four', 'two'] }, B]);
});

test('PropertyPanel — a date picked after a refused one takes its place in the field', async () => {
  const due = '2026-01-05';
  const { readItems, peerWrites } = renderList([{ ...A, due }, B]);
  await field(1, 'due').fill('2026-01-07');
  peerWrites([{ ...C, due }, B]);
  await expect.poll(shownNames).toEqual(['C', 'B']);
  await field(2, 'name').click();
  await expect.element(item(1).getByText(LIST_CHANGED)).toBeVisible();
  const picked = [{ ...C, due: '2026-01-09' }, B];

  await item(1).getByRole('button', { name: 'Open date picker for due' }).click();
  await page.getByRole('button', { name: /January 9.*2026/ }).click();

  await expect.poll(readItems).toEqual(picked);
  await field(1, 'due').click();
  await userEvent.keyboard('{Enter}');
  expect(readItems()).toEqual(picked);
});

test('PropertyPanel — typed text follows its item when one update moves the items and edits another', async () => {
  const { readItems, peerWrites } = renderList([
    { ...A, role: 'x' },
    { ...B, role: 'x' },
    { ...C, role: 'x' },
  ]);
  await field(1, 'role').fill('editor');

  peerWrites([
    { ...C, role: 'y' },
    { ...A, role: 'x' },
    { ...B, role: 'x' },
  ]);
  await expect.poll(shownNames).toEqual(['C', 'A', 'B']);
  await expect.element(field(2, 'role')).toHaveValue('editor');
  await field(3, 'name').click();

  await expect.poll(readItems).toEqual([
    { ...C, role: 'y' },
    { ...A, role: 'editor' },
    { ...B, role: 'x' },
  ]);
});
