import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { OK_INTERNAL_CLIPBOARD_MIME } from '@/editor/clipboard/comment-scrub';
import { recordKeyRepeats } from '@/editor/gesture-recorder.test-helper';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import {
  readRecoveredEdits,
  recoveredEditsDatabaseName,
  resumableHeldPages,
} from '@/editor/recovered-edits';
import { hostSyncStatus, recoveryCopyOffers } from '@/editor/recovery-copy-offers';
import { editsBeingKeptSettled } from '@/editor/recovery-failure';
import { cancelRenameFocusIntent } from '@/editor/rename-focus-intent';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import { pushRoute } from '@/lib/app-route';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let pool: ProviderPool;
const added = vi.fn();
const created = vi.fn();
vi.mock('@/components/PageListContext', async (load) => ({
  ...(await load<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble({ addPage: added }),
}));
vi.mock('@/editor/DocumentContext', async (load) => ({
  ...(await load<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () => ({ providerPool: pool }),
}));
const { NewItemDialog } = await import('./NewItemDialog');
await import('@/editor/clipboard/source-clipboard');
const address = location.href;
const text = 'Moon 🌓\n\nA **second** paragraph.';
const original = 'notes/plan.md';
const accepted = (path = original) =>
  Response.json({ document: documentItem(path) }, { status: 201 });
const collision = () => publicApiError(409, 'DOCUMENT_ALREADY_EXISTS', 'File already exists.');
const name = () => screen.getByRole('textbox', { name: 'File name' });
const body = () => screen.getByRole('textbox', { name: 'Draft body' });
const create = () => screen.getByRole('button', { name: 'Create' });
let brainId: string;
const recovered = () =>
  readRecoveredEdits({ namespace: null, storageScope: localBrainScope(brainId) });

expectPageListDoublesToConform('usePageList');

beforeEach(() => {
  setBrainRuntime(true);
  brainId = crypto.randomUUID();
  setBrowserBrainId(brainId);
  history.replaceState(null, '', '#/origin.md');
  pool = new ProviderPool(3, 'ws://localhost:1/collab', { storageScope: localBrainScope(brainId) });
});

afterEach(() => {
  cleanup();
  pool.dispose();
  cancelRenameFocusIntent();
  setBrowserBrainId(null);
  setBrainRuntime(false);
  switchBrainScope({ brainPath: null });
  history.replaceState(null, '', address);
  toast.clearAll();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function Dialog() {
  const [open, setOpen] = useState(true);
  return (
    <NewItemDialog
      open={open}
      onOpenChange={setOpen}
      kind="file"
      initialDir="notes"
      suggestedName="plan"
      onCreated={created}
    />
  );
}

async function begin() {
  const reply = Promise.withResolvers<Response>();
  const requests: Request[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return reply.promise;
  });
  const mounted = renderWithI18n(<Dialog />);
  await userEvent.click(await screen.findByRole('button', { name: 'Create' }));
  expect(body()).toHaveFocus();
  expect(body()).toHaveAccessibleDescription('Draft only');
  expect(screen.getByText('Draft only')).toBeVisible();
  await userEvent.fill(body(), text);
  expect(name()).toHaveAttribute('readonly');
  expect(pool.peek(original)).toBeNull();
  expect(added).not.toHaveBeenCalled();
  expect(created).not.toHaveBeenCalled();
  expect(location.hash).toBe('#/origin.md');
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(await requests[0]?.json()).toMatchObject({ path: original, content: '' });
  return { reply, requests, mounted };
}

test('Undo removes just the last paste and the recovery copy keeps the raised digits', async () => {
  const { reply } = await begin();
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', '1675 €');
  clipboardData.setData('text/html', '16<sup>75 €</sup>');
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  const paste = () =>
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
  fireEvent(body(), paste());
  fireEvent(body(), paste());
  expect(body()).toHaveValue('16⁷⁵ €16⁷⁵ €');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  reply.resolve(collision());
  await screen.findByRole('alert');
  await editsBeingKeptSettled();
  expect(await recovered()).toMatchObject([{ markdown: '16⁷⁵ €' }]);
});

test('a sheet that brings a picture of its cells is pasted as a table, without a warning', async () => {
  renderWithI18n(<BaseToaster />);
  const { reply } = await begin();
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', 'Size\tCount\nSmall\t8');
  clipboardData.setData(
    'text/html',
    '<table><tr><th>Size</th><th>Count</th></tr><tr><td>Small</td><td>8</td></tr></table>',
  );
  clipboardData.items.add(new File(['PNG'], 'image.png', { type: 'image/png' }));
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  fireEvent(
    body(),
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  await userEvent.keyboard('Check stock');
  expect(body()).toHaveValue(
    '| Size  | Count |\n| ----- | ----- |\n| Small | 8     |\n\nCheck stock',
  );
  reply.resolve(collision());
  await screen.findByRole('alert');
  expect(screen.queryByText(/^Couldn't upload/)).toBeNull();
});

test('a line copied from another page keeps its end, so that the next words start a new one', async () => {
  const { reply } = await begin();
  const clipboardData = new DataTransfer();
  clipboardData.setData(OK_INTERNAL_CLIPBOARD_MIME, 'A **bold** plan\n');
  clipboardData.setData('text/plain', 'A **bold** plan\n');
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  fireEvent(
    body(),
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  await userEvent.keyboard('Next step.');
  expect(body()).toHaveValue('A **bold** plan\nNext step.');
  reply.resolve(collision());
  await screen.findByRole('alert');
});

test.each(['bird.png', 'list.txt'])(
  'a pasted %s is refused before the new page opens, and the selected words stay',
  async (fileName) => {
    renderWithI18n(<BaseToaster />);
    const { reply } = await begin();
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['file'], fileName));
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    const isLeftToBrowser = fireEvent(
      body(),
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
    expect(isLeftToBrowser).toBe(false);
    expect(
      await screen.findByText(
        (_, notice) => notice?.textContent === `Couldn't upload ${fileName}.`,
      ),
    ).toBeVisible();
    expect(screen.getByText(fileName).localName).toBe('bdi');
    expect(screen.getByText('Paste again once the page is open.')).toBeVisible();
    expect(body()).toHaveValue(text);
    reply.resolve(collision());
    await screen.findByRole('alert');
  },
);

test.each([
  {
    brings: 'a web address alone',
    fill: (data: DataTransfer) => data.setData('text/uri-list', 'https://example.com/list'),
    written: 'https://example.com/list',
  },
  {
    brings: 'a picture from the web with its address',
    fill: (data: DataTransfer) => {
      data.setData('text/uri-list', 'https://example.com/bird.png');
      data.setData('text/html', '<img src="https://example.com/bird.png" alt="Bird">');
      data.items.add(new File(['PNG'], 'bird.png', { type: 'image/png' }));
    },
    written: '![Bird](https://example.com/bird.png)',
  },
])('$brings goes into the draft, and no file is refused', async ({ fill, written }) => {
  renderWithI18n(<BaseToaster />);
  const { reply } = await begin();
  const clipboardData = new DataTransfer();
  fill(clipboardData);
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  fireEvent(
    body(),
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  expect(body()).toHaveValue(written);
  reply.resolve(collision());
  await screen.findByRole('alert');
  expect(screen.queryByText(/^Couldn't upload/)).toBeNull();
});

test.each([
  { reason: 'collision', refuse: collision },
  { reason: 'permission refusal', refuse: () => publicApiError(403, 'FORBIDDEN', 'Not allowed.') },
])(
  'a $reason keeps the name and editable body until an explicit correction',
  async ({ refuse }) => {
    const { reply, requests } = await begin();
    reply.resolve(refuse());
    await screen.findByRole('alert');
    expect(name()).toHaveValue('plan');
    expect(body()).toHaveValue(text);
    expect(requests).toHaveLength(1);
    expect(create()).toBeEnabled();
    expect(added).not.toHaveBeenCalled();
    expect(location.hash).toBe('#/origin.md');
    await userEvent.fill(name(), 'chosen.txt');
    expect(create()).toBeDisabled();
    expect(screen.getByText('Give this draft a .md or .mdx file name.')).toBeVisible();
    await userEvent.fill(name(), 'chosen');
    const retry = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(await request.json()).toMatchObject({ path: 'notes/chosen.md', content: '' });
      return collision();
    });
    vi.stubGlobal('fetch', retry);
    await userEvent.click(create());
    await screen.findByRole('alert');
    expect(retry).toHaveBeenCalledOnce();
    expect(body()).toHaveValue(text);
    expect(name()).toHaveValue('chosen');
    await editsBeingKeptSettled();
    expect(await recovered()).toMatchObject([{ documentPath: 'notes/chosen.md', markdown: text }]);
  },
);

test('moving away does not turn a definite refusal into an unknown outcome', async () => {
  const { reply } = await begin();
  await act(async () => pushRoute('#/other.md'));
  reply.resolve(collision());
  expect(await screen.findByRole('alert')).toHaveTextContent('File already exists.');
  expect(create()).toBeEnabled();
  expect(body()).toHaveValue(text);
  expect(location.hash).toBe('#/other.md');
});

test('an empty text file still finishes creation when the route changes', async () => {
  const reply = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => reply.promise);
  renderWithI18n(<Dialog />);
  await userEvent.fill(name(), 'log.txt');
  await userEvent.click(create());
  expect(body()).toHaveFocus();
  expect(body()).toHaveValue('');
  await act(async () => pushRoute('#/other.md'));
  reply.resolve(accepted('notes/log.txt'));
  await waitFor(() => expect(created).toHaveBeenCalledWith('notes/log.txt'));
  expect(added).toHaveBeenCalledWith('notes/log.txt', '');
});

test.each<[string, () => Promise<Response>]>([
  ['taken', async () => collision()],
  ['not answered', async () => Promise.reject(new TypeError('Failed to fetch'))],
])(
  'a text file whose name is %s takes another name while nothing is written',
  async (_what, answer) => {
    vi.stubGlobal('fetch', answer);
    renderWithI18n(<Dialog />);
    await userEvent.fill(name(), 'log.txt');
    await userEvent.click(create());
    await screen.findByRole('alert');
    await userEvent.keyboard('diary');
    expect(name()).toHaveValue('diary.txt');
    expect(body()).toHaveValue('');
    expect(create()).toBeEnabled();
  },
);

test('typing goes on in a recoverable text draft while its name is refused', async () => {
  const reply = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => reply.promise);
  const dialog = renderWithI18n(<Dialog />);
  await userEvent.fill(name(), 'log.txt');
  await userEvent.click(create());
  await userEvent.keyboard('first');
  reply.resolve(collision());
  await screen.findByRole('alert');
  await userEvent.keyboard('{Enter}second');
  expect(name()).toHaveValue('log.txt');
  expect(body()).toHaveValue('first\nsecond');
  dialog.unmount();
  await editsBeingKeptSettled();
  expect(await recovered()).toMatchObject([
    { documentPath: 'notes/log.txt', editorKind: 'text', markdown: 'first\nsecond' },
  ]);
});

test('a sheet pasted into a new text file is left to the browser, and a picture takes no words away', async () => {
  vi.stubGlobal('fetch', async () => collision());
  renderWithI18n(<Dialog />);
  await userEvent.fill(name(), 'prices.csv');
  await userEvent.click(create());
  await screen.findByRole('alert');
  await userEvent.fill(body(), 'city,rank');
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  const isLeftToBrowser = (clipboardData: DataTransfer) =>
    fireEvent(
      body(),
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  const sheet = new DataTransfer();
  sheet.setData('text/plain', 'Size\tCount');
  sheet.setData('text/html', '<table><tr><td>Size</td><td>Count</td></tr></table>');
  expect(isLeftToBrowser(sheet)).toBe(true);
  const picture = new DataTransfer();
  picture.items.add(new File(['PNG'], 'bird.png', { type: 'image/png' }));
  expect(isLeftToBrowser(picture)).toBe(false);
  expect(body()).toHaveValue('city,rank');
});

test('a text draft can still become a text file after a page name was refused', async () => {
  vi.stubGlobal('fetch', async () => collision());
  renderWithI18n(<Dialog />);
  await userEvent.fill(name(), 'first.csv');
  await userEvent.click(create());
  await screen.findByRole('alert');
  await userEvent.fill(body(), 'city,rank');
  const replaceName = async (next: string) => {
    await userEvent.click(name());
    await userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${next}`);
    expect(name()).toHaveValue(next);
  };
  await replaceName('notes.md');
  await userEvent.click(create());
  await screen.findByRole('alert');
  await replaceName('final.csv');
  expect(create()).toBeEnabled();
  expect(body()).toHaveValue('city,rank');
});

test('a text file that was not answered cannot be sent again once something is written, and closing keeps a copy', async () => {
  const reply = Promise.withResolvers<Response>();
  const send = vi.fn(() => reply.promise);
  vi.stubGlobal('fetch', send);
  const dialog = renderWithI18n(<Dialog />);
  await userEvent.fill(name(), 'log.txt');
  await userEvent.click(create());
  await userEvent.keyboard('first');
  await waitFor(() => expect(send).toHaveBeenCalled());
  reply.reject(new TypeError('Failed to fetch'));
  await screen.findByRole('alert');
  expect(create()).toBeDisabled();
  expect(name()).toHaveAttribute('readonly');
  expect(body()).toHaveValue('first');
  dialog.unmount();
  await editsBeingKeptSettled();
  expect(await recovered()).toMatchObject([
    { documentPath: 'notes/log.txt', editorKind: 'text', markdown: 'first' },
  ]);
});

test.each(['wrong path', 'leave and return', 'unknown outcome'])(
  '%s cannot redirect the draft or create again',
  async (scenario) => {
    const { reply, requests } = await begin();
    const refresh = vi.fn();
    onTestFinished(subscribeToDocumentsChanged(refresh));
    if (scenario === 'leave and return') {
      await act(async () => pushRoute('#/other.md'));
      await act(async () => pushRoute('#/origin.md'));
    }
    reply.resolve(
      scenario === 'wrong path'
        ? accepted('notes/plan-2.md')
        : scenario === 'unknown outcome'
          ? Response.json({ document: { path: original } })
          : accepted(),
    );
    await screen.findByRole('alert');
    expect(create()).toBeDisabled();
    await act(async () => editsBeingKeptSettled());
    expect(body()).toHaveAccessibleDescription(/recovery copy/);
    if (scenario !== 'unknown outcome') expect(refresh).toHaveBeenCalledWith(['files'], {});
    fireEvent.keyDown(name(), { key: 'Enter' });
    expect(requests).toHaveLength(1);
    expect(name()).toHaveValue('plan');
    expect(body()).toHaveValue(text);
    expect(pool.peek(original)).toBeNull();
    expect(added).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
    expect(location.hash).toBe('#/origin.md');
  },
);

test('an empty draft does not promise a recovery copy', async () => {
  const { reply } = await begin();
  await userEvent.fill(body(), '');
  reply.resolve(accepted('notes/elsewhere.md'));
  await screen.findByRole('alert');
  expect(body()).toHaveAccessibleDescription('Draft only');
  await editsBeingKeptSettled();
  expect(await recovered()).toEqual([]);
});

test('a failed device save tells the writer to keep the dialog open until Try again works', async () => {
  const { reply, requests } = await begin();
  await act(async () => editsBeingKeptSettled());
  const database = recoveredEditsDatabaseName({
    namespace: null,
    storageScope: localBrainScope(brainId),
  });
  const put = IDBObjectStore.prototype.put;
  const dialog = within(screen.getByRole('dialog', { name: 'New file' }));
  const heights: number[] = [];
  const saving: boolean[] = [];
  const blocked = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    const request = put.call(this, value, key);
    if (this.transaction.db.name === database && this.name === 'edits') {
      heights.push(body().getBoundingClientRect().top);
      saving.push(dialog.queryByRole('button', { name: 'Try again', busy: true }) !== null);
      this.transaction.abort();
    }
    return request;
  });
  try {
    await userEvent.fill(body(), 'Latest');
    await act(async () => editsBeingKeptSettled());
    reply.resolve(accepted('notes/elsewhere.md'));
    await screen.findByRole('alert');
    expect(body()).toHaveValue('Latest');
    expect(body()).toHaveAccessibleDescription(/Keep this window open/);
    expect(dialog.getByText(/Keep this window open while/)).not.toBeVisible();
    expect(body()).not.toHaveAccessibleDescription(/while your edits are saved/);
    const attempts = heights.length;
    await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
    await act(async () => editsBeingKeptSettled());
    expect(heights.length).toBeGreaterThan(attempts);
    expect(body()).toHaveValue('Latest');
    expect(body()).toHaveAccessibleDescription(/Keep this window open/);
    pool.dispose();
    pool = new ProviderPool(3, 'ws://localhost:1/collab', {
      storageScope: localBrainScope(brainId),
    });
    expect(pool.hasUnsavedWork()).toBe(true);
    const top = body().getBoundingClientRect().top;
    heights.length = 0;
    saving.length = 0;
    await userEvent.keyboard('{End} plus an edit');
    await act(async () => editsBeingKeptSettled());
    expect(heights.length).toBeGreaterThan(0);
    expect(new Set(heights)).toEqual(new Set([top]));
    expect(new Set(saving)).toEqual(new Set([true]));
    const other = pool.startNamedPageDraft('notes/other.md');
    other.update('A separate draft');
    await act(async () => editsBeingKeptSettled());
    other.leave();
  } finally {
    blocked.mockRestore();
  }
  await userEvent.click(
    within(screen.getByRole('dialog', { name: 'New file' })).getByRole('button', {
      name: 'Try again',
    }),
  );
  await act(async () => editsBeingKeptSettled());
  expect(body()).toHaveAccessibleDescription(/recovery copy/);
  expect(await recovered()).toMatchObject([{ markdown: 'Latest plus an edit' }]);
  expect(pool.unsavedWorkReport().documentPaths).toEqual(['notes/other.md']);
  expect(requests).toHaveLength(1);
  expect(create()).toBeDisabled();
  expect(added).not.toHaveBeenCalled();
});

test('Enter leaves the draft empty, and a taken name gets the focus back', async () => {
  const reply = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => reply.promise);
  renderWithI18n(<Dialog />);
  await userEvent.click(name());
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(body()).toHaveFocus());
  await userEvent.keyboard('---');
  expect(body()).toHaveValue('---');
  await userEvent.fill(body(), '');
  reply.resolve(collision());
  await screen.findByRole('alert');
  await waitFor(() => expect(name()).toHaveFocus());
  await editsBeingKeptSettled();
  expect(await recovered()).toEqual([]);
});

test('a held Enter submits once and leaves the draft empty', async () => {
  const first = Promise.withResolvers<Response>();
  const answer = vi.fn(async () => collision()).mockReturnValueOnce(first.promise);
  vi.stubGlobal('fetch', answer);
  const enters = recordKeyRepeats('Enter');
  renderWithI18n(<Dialog />);
  await userEvent.click(name());
  await userEvent.keyboard('{Enter>3/}');
  expect(enters()).toEqual([false, true, true]);
  expect(body()).toHaveFocus();
  expect(body()).toHaveValue('');
  first.resolve(collision());
  await waitFor(() => expect(name()).toHaveFocus());
  fireEvent.keyDown(name(), { key: 'Enter', repeat: true });
  expect(name()).toHaveFocus();
  expect(answer).toHaveBeenCalledOnce();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(name()).toHaveFocus());
  await userEvent.click(body());
  await userEvent.keyboard('{Enter}');
  expect(body()).toHaveValue('\n');
});

test('a taken name can become a code file while the draft is empty', async () => {
  const replies = [collision(), accepted('notes/plan.py')];
  const paths: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    paths.push((await new Request(input, init).json()).path);
    return replies.shift();
  });
  renderWithI18n(<Dialog />);
  await userEvent.click(name());
  await userEvent.keyboard('{Enter}');
  await screen.findByRole('alert');
  await userEvent.fill(name(), 'plan.py');
  expect(create()).toBeEnabled();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(created).toHaveBeenCalledWith('notes/plan.py'));
  expect(paths).toEqual([original, 'notes/plan.py']);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await editsBeingKeptSettled();
  expect(await recovered()).toEqual([]);
});

test('composition can finish before a refusal returns focus to the form', async () => {
  const { reply } = await begin();
  fireEvent.compositionStart(body());
  await act(async () => reply.resolve(collision()));
  expect(body()).toHaveFocus();
  expect(name()).toHaveAttribute('readonly');
  fireEvent.input(body(), { target: { value: '明日' } });
  fireEvent.compositionEnd(body());
  await screen.findByRole('alert');
  expect(body()).toHaveValue('明日');
});

test('closing a pending draft keeps only a recovery copy, never a replayable creation', async () => {
  onTestFinished(hostSyncStatus(null));
  const { reply } = await begin();
  await userEvent.keyboard('{Escape}');
  await act(async () => reply.resolve(accepted()));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(added).not.toHaveBeenCalled();
  expect(created).not.toHaveBeenCalled();
  expect(pool.peek(original)).toBeNull();
  expect(location.hash).toBe('#/origin.md');
  await editsBeingKeptSettled();
  expect(await recovered()).toMatchObject([
    { documentPath: original, markdown: text, reason: 'named-page-draft' },
  ]);
  expect(resumableHeldPages(await recovered()).size).toBe(0);
  expect(recoveryCopyOffers().map((copy) => copy.documentPath)).toContain(original);
  setBrowserBrainId(crypto.randomUUID());
  expect(recoveryCopyOffers().map((copy) => copy.documentPath)).not.toContain(original);
});

test('a brain switch during creation hides the draft and keeps it in its original scope', async () => {
  const { reply, mounted } = await begin();
  const kept = editsBeingKeptSettled();
  const next = crypto.randomUUID();
  await act(async () => {
    switchBrainScope({ brainPath: '/other' });
    setBrowserBrainId(next);
    reply.resolve(accepted());
  });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  mounted.unmount();
  await kept;
  expect(await recovered()).toMatchObject([{ documentPath: original, markdown: text }]);
  expect(
    await readRecoveredEdits({ namespace: null, storageScope: localBrainScope(next) }),
  ).toEqual([]);
  expect(added).not.toHaveBeenCalled();
  expect(created).not.toHaveBeenCalled();
});
