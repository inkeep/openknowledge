import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { readRecoveredEdits, resumableHeldPages } from '@/editor/recovered-edits';
import { hostSyncStatus, recoveryCopyOffers } from '@/editor/recovery-copy-offers';
import { currentRecoveryFailure, editsBeingKeptSettled } from '@/editor/recovery-failure';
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

test('plain text keeps the existing create flow rather than offering a draft for review', async () => {
  const reply = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => reply.promise);
  renderWithI18n(<Dialog />);
  await userEvent.fill(name(), 'log.txt');
  await userEvent.click(create());
  expect(screen.queryByRole('textbox', { name: 'Draft body' })).toBeNull();
  await act(async () => pushRoute('#/other.md'));
  reply.resolve(accepted('notes/log.txt'));
  await waitFor(() => expect(created).toHaveBeenCalledWith('notes/log.txt'));
  expect(added).toHaveBeenCalledWith('notes/log.txt', '');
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
  const { reply } = await begin();
  await act(async () => editsBeingKeptSettled());
  const blocked = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
    throw new DOMException('Device full', 'QuotaExceededError');
  });
  try {
    await userEvent.fill(body(), 'Latest');
    await act(async () => editsBeingKeptSettled());
    reply.resolve(accepted('notes/elsewhere.md'));
    await screen.findByRole('alert');
    expect(body()).toHaveValue('Latest');
    expect(body()).toHaveAccessibleDescription(/Keep this window open/);
  } finally {
    blocked.mockRestore();
  }
  await act(async () => {
    currentRecoveryFailure()?.keepAgain?.();
    await editsBeingKeptSettled();
  });
  expect(body()).toHaveAccessibleDescription(/recovery copy/);
  expect(await recovered()).toMatchObject([{ markdown: 'Latest' }]);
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
