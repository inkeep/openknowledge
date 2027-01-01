import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  CheckBrainDeletionAnswer,
  DeleteOpenBrainAnswer,
  DeleteOpenBrainRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { holdShownLocalBrainServer } from '@/lib/brain-scope';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { localItem } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import type { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { toast } from '@/lib/toast';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './desktop-window/brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window/desktop-window.test-helper';
import { desktopWindowRouter } from './desktop-window/window-router';
import { localBrain } from './this-mac-home.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_BRAIN = { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) } as const;

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test("a local brain's settings address in a main desktop window opens that section over the brain, with the brain's sections beside it", async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare: signedOutThisComputer,
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  await desktopWindowRouter().navigate({
    to: '/this-device/$brainId/',
    params: { brainId: BRAIN_ID },
    search: { settings: 'preferences' },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  const dialog = await screen.findByRole('dialog', { name: 'Files and links' });
  const sections = within(dialog).getByRole('navigation', { name: 'Brain settings' });
  expect(within(sections).getByRole('link', { name: 'Files and links' }).getAttribute('href')).toBe(
    `/this-device/${BRAIN_ID}/?settings=preferences`,
  );
  expect(within(dialog).getByRole('button', { name: 'Close' })).toBeVisible();
});

const OTHER_BRAIN_ID = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';
const LINKS = 'validation.links';

async function openFolderPreferences() {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const fake = installSettingsApi({
    brainSettings: {
      [BRAIN_ID]: { stored: { [LINKS]: 'off' } },
      [OTHER_BRAIN_ID]: { stored: { [LINKS]: 'on' } },
    },
  });
  onTestFinished(() => fake.uninstall());
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      const localFetch = endpoint.inputs.fetch;
      vi.spyOn(endpoint.inputs, 'fetch').mockImplementation((url, init) =>
        new URL(url).origin === BRAIN_SERVER && new URL(url).pathname.endsWith('/settings')
          ? fetch(url, init)
          : localFetch(url, init),
      );
    },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  const preferences = async (brainId: string) => {
    await desktop.router.navigate({
      to: '/this-device/$brainId/',
      params: { brainId },
      search: { settings: 'preferences' },
    });
    await desktop.shownAt(`/this-device/${brainId}/`);
    return screen.findByRole('combobox', { name: 'Broken internal links' });
  };
  const trigger = await preferences(BRAIN_ID);
  const writes = () =>
    fake.requests.filter(({ operation }) => operation === 'brains.settings.update');
  return { fake, trigger, preferences, writes };
}

test('a queued setting change stays with its originating folder brain', async () => {
  const { fake, trigger, preferences, writes } = await openFolderPreferences();
  const first = fake.hold('brains.settings.update');
  onTestFinished(first.release);
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole('option', { name: 'Show' }));
  await first.reached;
  await vi.waitFor(() => expect(fake.brainSettings.get(BRAIN_ID)?.stored[LINKS]).toBe('on'));
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole('option', { name: "Don't show" }));
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(2));

  await preferences(OTHER_BRAIN_ID);
  await vi.waitFor(() =>
    expect(
      fake.requests.some(
        ({ operation, url }) =>
          operation === 'brains.settings.get' &&
          new URL(url).pathname === `/v1/brains/${OTHER_BRAIN_ID}/settings`,
      ),
    ).toBe(true),
  );
  first.release();
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(writes().map(({ url }) => new URL(url).pathname)).toEqual([
    `/v1/brains/${BRAIN_ID}/settings`,
  ]);
  expect(fake.brainSettings.get(OTHER_BRAIN_ID)?.stored[LINKS]).toBe('on');
  expect(queryClient.getMutationCache().getAll().at(-1)?.state.error).toMatchObject({
    failure: { kind: 'superseded' },
  });
});

test('a setting changed while the shown folder brain reconnects is reported not saved', async () => {
  const { trigger, writes } = await openFolderPreferences();
  onTestFinished(holdShownLocalBrainServer());
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole('option', { name: 'Show' }));
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0));

  expect(writes()).toHaveLength(0);
  expect(queryClient.getMutationCache().getAll().at(-1)?.state.error).toMatchObject({
    failure: { kind: 'failed' },
  });
  expect(await screen.findAllByText('Not saved')).not.toHaveLength(0);
});

test('a folder setting held until pagehide is sent once with keepalive', async () => {
  const { trigger, writes } = await openFolderPreferences();
  trigger.focus();
  await screen.findByRole('option', { name: 'Show', hidden: true });
  await userEvent.keyboard('s');
  await vi.waitFor(() => expect(trigger.textContent).toBe('Show'));
  expect(writes()).toHaveLength(0);

  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
  await vi.waitFor(() => expect(writes()).toHaveLength(1));
  trigger.blur();
  await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(writes()).toMatchObject([
    {
      params: { brainId: BRAIN_ID },
      body: { set: { [LINKS]: 'on' } },
      keepalive: true,
    },
  ]);
});

test("a local brain's Folder sync page shows the brain's folder and reveals it in the file manager", async () => {
  const folder = '/Users/ada/Field notes';
  const showItemInFolder = vi.fn<OkDesktopBridge['shell']['showItemInFolder']>(async () => {});
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    prepare(endpoint) {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('brains.list', () => ({
        items: [
          {
            id: BRAIN_ID,
            name: 'Field notes',
            description: '',
            lastOpenedAt: null,
            createdAt: null,
            folder,
            availability: { kind: 'available' },
          },
        ],
        nextCursor: null,
      }));
    },
    members: { shell: { showItemInFolder } as unknown as OkDesktopBridge['shell'] },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  await desktopWindowRouter().navigate({
    to: '/this-device/$brainId/',
    params: { brainId: BRAIN_ID },
    search: { settings: 'folder-sync' },
  });
  await window.shownAt(`/this-device/${BRAIN_ID}/`);

  const dialog = await screen.findByRole('dialog', { name: 'Folder sync' });
  expect(within(dialog).getByRole('link', { name: 'Folder sync' }).getAttribute('href')).toBe(
    `/this-device/${BRAIN_ID}/?settings=folder-sync`,
  );
  expect((await screen.findByTestId('folder-sync-path')).getAttribute('title')).toBe(folder);
  expect(
    screen.getByText('This brain is kept as files in this folder on this device.'),
  ).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Reveal in Finder' }));
  expect(showItemInFolder.mock.calls).toEqual([[folder]]);
});

async function openGeneral(
  deleteOpenBrain?: (request: DeleteOpenBrainRequest) => Promise<DeleteOpenBrainAnswer>,
  folder = '/brains/Field notes',
  checkBrainDeletion: () => CheckBrainDeletionAnswer | Promise<CheckBrainDeletionAnswer> = () => ({
    kind: 'absent',
  }),
  windowKind: 'main' | 'note' = 'main',
) {
  const sockets: FakeCollabSocket[] = [];
  const brain = { WebSocket: brainDocumentSocket('Notes', (socket) => sockets.push(socket)) };
  serveBrainToThePage(brain);
  const fake = installSettingsApi({
    localBrain: {
      kind: 'local',
      id: BRAIN_ID,
      name: 'Journal',
      alias: null,
      description: '',
      folder,
    },
  });
  onTestFinished(() => fake.uninstall());
  const list = vi.fn(() => ({
    items: [localBrain(BRAIN_ID, 'Journal', { folder })],
    nextCursor: null,
  }));
  const desktop = await openDesktopWindow({
    windowKind,
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: {
      deleteOpenBrain,
      checkBrainDeletion,
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      endpoint.answerLocal('brains.list', list);
      const localFetch = endpoint.inputs.fetch;
      vi.spyOn(endpoint.inputs, 'fetch').mockImplementation((url, init) =>
        url === `${BRAIN_SERVER}/v1/brains/${BRAIN_ID}` ? fetch(url, init) : localFetch(url, init),
      );
    },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  await desktop.router.navigate({
    to: '/this-device/$brainId/',
    params: { brainId: BRAIN_ID },
    search: { settings: 'general' },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  const edit = await screen.findByRole('button', { name: 'Edit name' });
  return { desktop, fake, list, edit, sockets };
}

test('saving a local brain name reads this computer’s brain list again', async () => {
  const { fake, list, edit } = await openGeneral();
  edit.focus();
  await userEvent.keyboard('{Enter}');
  const field = page
    .getByRole('dialog', { name: 'Edit name' })
    .getByRole('textbox', { name: 'Name' });
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue('Journal');
  await field.fill('Field guide');
  const before = list.mock.calls.length;
  expect(before).toBeGreaterThan(0);
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('region', { name: 'Brain details' }).getByText('Field guide'))
    .toBeVisible();
  await expect.poll(() => list.mock.calls.length).toBeGreaterThan(before);
  expect(
    fake.requests
      .filter(({ operation }) => operation === 'brains.update')
      .map(({ url, body }) => ({ url, body })),
  ).toEqual([{ url: `${BRAIN_SERVER}/v1/brains/${BRAIN_ID}`, body: { name: 'Field guide' } }]);
});

test("General in a note's own window, which cannot delete a brain, offers no Delete brain", async () => {
  await openGeneral(undefined, undefined, undefined, 'note');
  const dialog = page.getByRole('dialog', { name: 'General' });
  await expect.element(dialog.getByRole('button', { name: 'Edit description' })).toBeVisible();
  await expect
    .element(dialog.getByRole('button', { name: 'Delete brain' }))
    .not.toBeInTheDocument();
  await expect.element(dialog.getByRole('region', { name: 'Danger zone' })).not.toBeInTheDocument();
});

async function confirmDeletion() {
  const zone = page.getByRole('region', { name: 'Danger zone' });
  await expect.element(zone).toBeVisible();
  await zone.getByRole('button', { name: 'Delete brain' }).click();
  return page.getByRole('alertdialog', { name: 'Delete Journal?' });
}

test('deleting a local brain requires its name, moves its folder to Trash and returns to Home', async () => {
  const { desktop, list } = await openGeneral(async () => ({
    kind: 'deleted',
    folder: { path: '/brains/Field notes', outcome: 'moved_to_trash' },
  }));
  const dialog = await confirmDeletion();
  await expect.element(dialog.getByText('/brains/Field notes')).toBeVisible();
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(/Existing backups are kept.*moves this folder to the Trash/);
  await expect.element(dialog.getByRole('checkbox')).not.toBeChecked();
  const confirm = dialog.getByRole('button', { name: 'Delete brain' });
  await dialog.getByRole('textbox').fill('Other');
  await expect.element(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(desktop.bridge.requests.deleteOpenBrain).toEqual([]);
  await confirmDeletion();
  await dialog.getByRole('textbox').fill('Journal');
  const before = list.mock.calls.length;
  await confirm.click();
  await desktop.shownAt('/this-device/');
  expect(desktop.bridge.requests.deleteOpenBrain).toEqual([
    { brainId: BRAIN_ID, moveFolderToTrash: true, confirmedFolder: '/brains/Field notes' },
  ]);
  await expect.poll(() => list.mock.calls.length).toBeGreaterThan(before);
  await expect
    .element(page.getByText('Journal deleted. Your folder was moved to the Trash.'))
    .toBeVisible();
});

test('when Trash refuses the folder after the server stops, the dialog can retry with the folder kept', async () => {
  const first = Promise.withResolvers<DeleteOpenBrainAnswer>();
  const { desktop, sockets } = await openGeneral(async ({ moveFolderToTrash }) =>
    moveFolderToTrash
      ? first.promise
      : {
          kind: 'deleted',
          folder: { path: '/brains/Field notes', outcome: 'kept' },
        },
  );
  const dialog = await confirmDeletion();
  const keep = dialog.getByRole('checkbox', { name: 'Keep the folder on this device' });
  const confirm = dialog.getByRole('button', { name: 'Delete brain' });
  await dialog.getByRole('textbox').fill('Journal');
  await confirm.click();
  await expect.poll(() => desktop.bridge.requests.deleteOpenBrain.length).toBe(1);
  expect(sockets.length).toBeGreaterThan(0);
  const opens = desktop.bridge.requests.open.length;
  for (const socket of sockets) socket.closeFromServer(1001, 'Stopped');
  await userEvent.keyboard('{Escape}{Enter}');
  await expect.element(keep).toBeDisabled();
  first.resolve({
    kind: 'refused',
    refusal: {
      reason: 'trash-refused',
      trash: 'permission-denied',
      detail: null,
      message: 'Denied',
    },
  });
  await expect
    .element(dialog.getByText(/Couldn't move the folder to the Trash. The brain wasn't deleted/))
    .toBeVisible();
  await keep.click();
  await expect
    .element(dialog.getByText('The folder and its files stay where they are.'))
    .toBeVisible();
  await confirm.click();
  await desktop.shownAt('/this-device/');
  expect(desktop.bridge.requests.deleteOpenBrain).toEqual([
    { brainId: BRAIN_ID, moveFolderToTrash: true, confirmedFolder: '/brains/Field notes' },
    { brainId: BRAIN_ID, moveFolderToTrash: false, confirmedFolder: '/brains/Field notes' },
  ]);
  expect(desktop.bridge.requests.open).toHaveLength(opens);
});

test.each(['deleted', 'error'] as const)(
  'deleting with a missing folder returns Home without moving any files (%s reply)',
  async (kind) => {
    let listed = true;
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
      answers: {
        open: () => ({ kind: 'failed', failure: { kind: 'folder-not-found', folder: '/missing' } }),
        checkBrainDeletion: () =>
          listed
            ? {
                kind: 'eligible',
                brainId: LOCAL_BRAIN.brainId,
                cause: 'folder-missing',
                name: 'Journal',
                confirmationValue: 'Journal',
                lastKnownFolder: '/missing',
              }
            : { kind: 'absent' },
        deleteUnavailableBrain: () => {
          listed = false;
          return kind === 'error'
            ? { kind, message: 'Lost reply' }
            : {
                kind,
                folder: { path: '/missing', outcome: 'already_gone' },
              };
        },
      },
      prepare(endpoint) {
        signedOutThisComputer(endpoint);
        endpoint.answerLocal('brains.list', () => ({
          items: listed ? [localBrain(BRAIN_ID, 'Journal', { folder: '/missing' })] : [],
          nextCursor: null,
        }));
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Delete brain' }));
    const dialog = page.getByRole('alertdialog', { name: 'Delete Journal?' });
    await expect.element(dialog.getByText(/connect the drive first/)).toBeVisible();
    await expect.element(dialog.getByRole('checkbox')).not.toBeInTheDocument();
    await dialog.getByRole('textbox').fill('Journal');
    await dialog.getByRole('button', { name: 'Delete brain' }).click();
    if (kind === 'error') {
      await expect.element(dialog.getByText(/couldn't confirm whether/)).toBeVisible();
      await dialog.getByRole('button', { name: 'Check status' }).click();
    }
    await desktop.shownAt('/this-device/');
    await expect.element(page.getByText('Journal deleted')).toBeVisible();
    expect(desktop.bridge.requests.deleteUnavailableBrain).toEqual([
      { brainId: BRAIN_ID, expectedCause: 'folder-missing' },
    ]);
  },
);

test('an unanswered deletion refreshes the list, blocks a repeat and resumes the stopped brain on cancel', async () => {
  const { desktop, sockets, list } = await openGeneral(async () => ({
    kind: 'error',
    message: 'Lost reply',
  }));
  const dialog = await confirmDeletion();
  await dialog.getByRole('textbox').fill('Journal');
  const confirm = dialog.getByRole('button', { name: 'Delete brain' });
  const before = list.mock.calls.length;
  const opens = desktop.bridge.requests.open.length;
  await confirm.click();
  await expect
    .element(dialog.getByText(/We couldn't confirm whether this brain was deleted/))
    .toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await expect.poll(() => list.mock.calls.length).toBeGreaterThan(before);
  for (const socket of sockets) socket.closeFromServer(1001, 'Stopped');
  expect(desktop.bridge.requests.open).toHaveLength(opens);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => desktop.bridge.requests.open.length).toBe(opens + 1);
  expect(desktop.bridge.requests.deleteOpenBrain).toHaveLength(1);
});

async function submitDeletion() {
  const dialog = await confirmDeletion();
  await dialog.getByRole('textbox').fill('Journal');
  await dialog.getByRole('button', { name: 'Delete brain' }).click();
  return dialog;
}

test('a delete that first saved pages the folder was missing says where they are, and the notice stays', async () => {
  const saved = '/Users/ada/.openknowledge/edit-backups/deleted-brains/Journal 2027-01-01';
  const show = vi.spyOn(toast, 'show');
  onTestFinished(() => show.mockRestore());
  const { desktop } = await openGeneral(async () => ({
    kind: 'deleted',
    folder: { path: '/brains/Field notes', outcome: 'moved_to_trash' },
    savedPages: { folder: saved, count: 2 },
  }));
  await submitDeletion();
  await desktop.shownAt('/this-device/');
  await expect
    .element(page.getByText('Journal deleted. Your folder was moved to the Trash.'))
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        `The latest changes to 2 pages weren't in the folder, so those pages were saved to ${saved}.`,
      ),
    )
    .toBeVisible();
  expect(show).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ lifetime: { kind: 'until-closed' } }),
  );
});

test.each(['on navigation', 'after unmount'])(
  'Back cancels deletion when the save finishes %s',
  async (timing) => {
    const { desktop } = await openGeneral();
    const saving = Promise.withResolvers<void>();
    const save = vi.fn(() => saving.promise);
    onTestFinished(registerBrainSessionRecovery({ save, resume: () => {} }));
    const dialog = await submitDeletion();
    await expect.poll(() => save.mock.calls.length).toBe(1);
    const back = Promise.withResolvers<void>();
    onTestFinished(
      desktop.router.history.subscribe(({ action }) => {
        if (action.type === 'BACK') back.resolve();
      }),
    );
    desktop.router.history.back();
    await back.promise;
    if (timing === 'after unmount') await expect.element(dialog).not.toBeInTheDocument();
    else expect(dialog.element()).toBeInTheDocument();
    saving.resolve();
    await expect.poll(() => queryClient.isMutating()).toBe(0);
    expect(desktop.bridge.requests.deleteOpenBrain).toEqual([]);
  },
);

test('Back during deletion waits for the refusal before reopening the stopped brain', async () => {
  const pending = Promise.withResolvers<DeleteOpenBrainAnswer>();
  const { desktop, sockets } = await openGeneral(() => pending.promise);
  const dialog = await submitDeletion();
  const { requests } = desktop.bridge;
  await expect.poll(() => requests.deleteOpenBrain.length).toBe(1);
  const opens = requests.open.length;
  for (const socket of sockets) socket.closeFromServer(1001, 'Stopped');
  desktop.router.history.back();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(requests.open).toHaveLength(opens);
  pending.resolve({
    kind: 'refused',
    refusal: {
      reason: 'trash-refused',
      trash: 'permission-denied',
      detail: null,
      message: 'Denied',
    },
  });
  await expect.poll(() => requests.open.length).toBe(opens + 1);
});

test('a partial deletion after Back tells the user the folder moved to Trash', async () => {
  const pending = Promise.withResolvers<DeleteOpenBrainAnswer>();
  const { desktop } = await openGeneral(() => pending.promise);
  const dialog = await submitDeletion();
  await expect.poll(() => desktop.bridge.requests.deleteOpenBrain.length).toBe(1);
  desktop.router.history.back();
  await expect.element(dialog).not.toBeInTheDocument();
  pending.resolve({
    kind: 'refused',
    refusal: {
      reason: 'not-deleted',
      folder: { path: '/brains/Field notes', outcome: 'moved_to_trash' },
      message: 'Locked',
    },
  });
  await expect.element(page.getByText(/Your folder was moved to the Trash/)).toBeVisible();
});

test('a missing list entry after a lost reply requires an explicit status check', async () => {
  const { desktop, list } = await openGeneral(async () => {
    list.mockReturnValue({ items: [], nextCursor: null });
    return { kind: 'error', message: 'Lost reply' };
  });
  const session = localItem('omnibar-recents-v1', { per: 'brain', brain: LOCAL_BRAIN });
  if (!session) throw new Error('Expected a scoped storage key');
  session.write('saved');
  onTestFinished(() => {
    session.remove();
  });
  const dialog = await submitDeletion();
  await expect.element(dialog.getByText(/couldn't confirm whether/)).toBeVisible();
  expect(session.read()).toBe('saved');
  expect(desktop.bridge.requests.checkBrainDeletion).toEqual([]);
  await dialog.getByRole('button', { name: 'Check status' }).click();
  await desktop.shownAt('/this-device/');
  expect(desktop.bridge.requests.checkBrainDeletion).toEqual([{ brainId: BRAIN_ID }]);
  expect(session.read()).toBeNull();
  await expect.element(page.getByText('Journal deleted')).toBeVisible();
});

test('a status check after a lost reply says when it could not check, and lets a brain still in use be deleted again without losing the lost delete', async () => {
  let answer = Promise.withResolvers<CheckBrainDeletionAnswer>();
  const { desktop } = await openGeneral(
    async () => ({ kind: 'error', message: 'Lost reply' }),
    undefined,
    () => answer.promise,
  );
  const dialog = await submitDeletion();
  await expect.element(dialog.getByText(/couldn't confirm whether/)).toBeVisible();
  const check = dialog.getByRole('button', { name: 'Check status' });
  await check.click();
  await expect
    .element(dialog.getByRole('status').filter({ hasText: 'Checking' }))
    .toBeInTheDocument();
  await expect.element(dialog.getByText('Deleting')).not.toBeInTheDocument();
  answer.resolve({ kind: 'unavailable', message: 'No reply' });
  await expect.element(dialog.getByText("Couldn't check this brain. Try again.")).toBeVisible();
  await expect.element(check).toBeEnabled();

  answer = Promise.withResolvers<CheckBrainDeletionAnswer>();
  answer.resolve({ kind: 'in-use', otherWindow: true });
  await check.click();
  await expect.element(dialog.getByRole('button', { name: 'Delete brain' })).toBeEnabled();
  await expect.element(dialog.getByText(/couldn't confirm whether/)).not.toBeInTheDocument();
  await expect
    .element(dialog.getByText('Close the other window before deleting this brain.'))
    .toBeVisible();
  await dialog.getByRole('button', { name: 'Go to window' }).click();
  expect(desktop.bridge.requests.focusOtherWindow).toEqual([{ brainId: BRAIN_ID }]);
  expect(desktop.bridge.requests.checkBrainDeletion).toEqual([
    { brainId: BRAIN_ID },
    { brainId: BRAIN_ID },
  ]);

  desktop.bridge.sendDeleted({ kind: 'brain-deleted', brainId: LOCAL_BRAIN.brainId });
  await desktop.shownAt('/this-device/');
  await expect.element(page.getByText('Journal deleted')).toBeVisible();
});

test('a status check after a lost reply that finds the brain running in this window offers deleting it again without naming another window', async () => {
  const { desktop } = await openGeneral(
    async () => ({ kind: 'error', message: 'Lost reply' }),
    undefined,
    async () => ({ kind: 'in-use', otherWindow: false }),
  );
  const dialog = await submitDeletion();
  await expect.element(dialog.getByText(/couldn't confirm whether/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Check status' }).click();
  await expect.element(dialog.getByRole('button', { name: 'Delete brain' })).toBeEnabled();
  await expect.element(dialog.getByText(/couldn't confirm whether/)).not.toBeInTheDocument();
  expect(desktop.bridge.requests.checkBrainDeletion).toEqual([{ brainId: BRAIN_ID }]);
  expect(dialog.getByText(/Close the (note|other) window/).query()).toBeNull();
  expect(dialog.getByRole('button', { name: 'Go to window' }).query()).toBeNull();
});

test('a retry after the folder was moved only deletes the remaining brain data', async () => {
  const { desktop } = await openGeneral(async ({ moveFolderToTrash }) =>
    moveFolderToTrash
      ? {
          kind: 'refused',
          refusal: {
            reason: 'not-deleted',
            folder: { path: '/brains/Field notes', outcome: 'moved_to_trash' },
            message: 'Locked',
          },
        }
      : { kind: 'deleted', folder: { path: '/brains/Field notes', outcome: 'already_gone' } },
  );
  const dialog = await submitDeletion();
  await expect.element(dialog.getByText(/Your folder was moved to the Trash/)).toBeVisible();
  await expect.element(dialog.getByRole('checkbox')).not.toBeInTheDocument();
  await dialog.getByRole('button', { name: 'Delete brain' }).click();
  await desktop.shownAt('/this-device/');
  expect(desktop.bridge.requests.deleteOpenBrain).toEqual([
    { brainId: BRAIN_ID, moveFolderToTrash: true, confirmedFolder: '/brains/Field notes' },
    { brainId: BRAIN_ID, moveFolderToTrash: false, confirmedFolder: '/brains/Field notes' },
  ]);
});

test('an unsupported deletion asks for a restart without offering a retry or an outcome check', async () => {
  await openGeneral(async () => ({
    kind: 'refused',
    refusal: { reason: 'host-update-required' },
  }));
  const dialog = await submitDeletion();
  await expect.element(dialog.getByText(/Restart OpenKnowledge to finish updating/)).toBeVisible();
  await expect.element(dialog.getByRole('button', { name: 'Delete brain' })).toBeDisabled();
  await expect
    .element(dialog.getByRole('button', { name: 'Check status' }))
    .not.toBeInTheDocument();
});

test('a blocking Git operation is named', async () => {
  await openGeneral(async () => ({
    kind: 'refused',
    refusal: { reason: 'not-stopped', cause: 'git-operation', message: 'Busy' },
  }));
  const dialog = await submitDeletion();
  await expect.element(dialog.getByText(/Git operation/)).toBeVisible();
});

test('a replacement folder is identified and keeping it makes no claim about Trash', async () => {
  const folder = '/brains/Field\u202enotes';
  const { desktop } = await openGeneral(
    async ({ moveFolderToTrash }) =>
      moveFolderToTrash
        ? {
            kind: 'refused',
            refusal: { reason: 'folder-not-confirmed', finding: 'changed', message: 'Changed' },
          }
        : { kind: 'deleted', folder: { path: folder, outcome: 'unconfirmed' } },
    folder,
  );
  const dialog = await confirmDeletion();
  await expect.element(dialog.getByText('/brains/Field\\u202enotes')).toBeVisible();
  await dialog.getByRole('textbox').fill('Journal');
  const confirm = dialog.getByRole('button', { name: 'Delete brain' });
  await confirm.click();
  await expect
    .element(dialog.getByText(/Something else is at this folder's location/))
    .toBeVisible();
  await dialog.getByRole('checkbox').click();
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(/The folder and its files stay where they are/);
  await confirm.click();
  await desktop.shownAt('/this-device/');
  await expect
    .element(
      page.getByText(
        "Journal deleted. OpenKnowledge couldn't verify the folder. Check its location.",
      ),
    )
    .toBeVisible();
});

test('a fresh in-use refusal lets the editor reconnect and offers the other window', async () => {
  const { desktop, sockets } = await openGeneral(async () => ({
    kind: 'refused',
    refusal: { reason: 'in-use', otherWindow: true, message: 'Open' },
  }));
  const dialog = await submitDeletion();
  const go = dialog.getByRole('button', { name: 'Go to window' });
  await expect.element(go).toBeVisible();
  const opens = desktop.bridge.requests.open.length;
  expect(sockets.length).toBeGreaterThan(0);
  for (const socket of sockets) socket.closeFromServer(1001, 'Stopped');
  await expect.poll(() => desktop.bridge.requests.open.length).toBe(opens + 1);
  await go.click();
  expect(desktop.bridge.requests.focusOtherWindow).toEqual([{ brainId: BRAIN_ID }]);
});

test('a receipt from another client removes the displayed editor and offers Home', async () => {
  const { desktop } = await openGeneral();
  const session = localItem('omnibar-recents-v1', { per: 'brain', brain: LOCAL_BRAIN });
  if (!session) throw new Error('Expected a scoped storage key');
  session.write('saved');
  onTestFinished(() => {
    session.remove();
  });
  desktop.bridge.sendDeleted({ kind: 'brain-deleted', brainId: LOCAL_BRAIN.brainId });
  await expect
    .element(page.getByRole('heading', { name: "This brain isn't on this computer" }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await desktop.shownAt('/this-device/');
  expect(session.read()).toBeNull();
});

test('a late receipt resolves a lost Settings reply without another delete or a manual status check', async () => {
  const { desktop } = await openGeneral(async () => ({ kind: 'error', message: 'Reply lost' }));
  const dialog = await submitDeletion();
  await expect.element(dialog.getByRole('button', { name: 'Check status' })).toBeVisible();
  desktop.bridge.sendDeleted({
    kind: 'brain-deleted',
    brainId: LOCAL_BRAIN.brainId,
    requestId: 'finished',
  });
  await desktop.shownAt('/this-device/');
  await expect.element(dialog).not.toBeInTheDocument();
  expect(desktop.bridge.requests.deleteOpenBrain).toHaveLength(1);
  expect(desktop.bridge.requests.checkBrainDeletion).toEqual([]);
});
