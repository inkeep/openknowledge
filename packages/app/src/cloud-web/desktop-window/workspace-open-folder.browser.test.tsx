import { parseCloudBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  type PublicApiOutputs,
  type UnknownVariant,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type {
  CreateFromFolderAnswer,
  CreateFromFolderRequest,
  FolderOpenAnswer,
} from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cloudBrainAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { CREATOR_PLAN, TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { documentItem, filesAnswer } from '@/test-utils/file-items.test-helper';
import { shellQueries } from '../shell-data';
import { localBrain } from '../this-mac-home.test-helper';
import { SETTING_UP_POLL_MS } from '../workspace-home-state';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  type OpenedDesktopWindow,
  openDesktopWindow,
} from './desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_BRAIN_ID = issued(parseDeviceBrainId('5d0b7c3e-8a14-4f62-9b2d-6e1f0a7c4b93'));
const CLOUD_BRAIN_ID = issued(parseCloudBrainId('0195ca00-0000-7000-8000-0000000000a1'));
const CREATED: CreateFromFolderAnswer = {
  kind: 'created',
  brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: CLOUD_BRAIN_ID },
};
const FOLDER = '/Users/ada/Documents/Field notes';

type ListedWorkspace = Exclude<
  PublicApiOutputs['workspaces']['list']['items'][number],
  UnknownVariant
>;

function workspace(
  fields: Pick<ListedWorkspace, 'id' | 'name' | 'alias'> & { readonly kind: 'personal' | 'team' },
  brainCreation: 'allowed' | 'no-role' | 'full' = 'allowed',
): ListedWorkspace {
  return {
    ...fields,
    description: '',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    role: 'member',
    plan: fields.kind === 'personal' ? CREATOR_PLAN : TEAMS_PRO_PLAN,
    trial: null,
    billing: null,
    basePlanId: null,
    capabilities: {
      ...workspaceCapabilities(
        workspaceCapabilityInputs({
          workspaceKind: fields.kind,
          permissions: {
            membership: 'applied',
            granted: new Set(brainCreation === 'no-role' ? [] : ['can_create_brains']),
          },
          limits: brainCreation === 'full' ? { brainCount: { used: 1, maximum: 1 } } : {},
        }),
      ).capabilities,
      leave: { allowed: true, reasons: [] },
    },
  };
}

const ACME = workspace({ id: 'org-acme', name: 'Acme', alias: 'acme', kind: 'team' });
const ACME_FULL = workspace({ id: 'org-acme', name: 'Acme', alias: 'acme', kind: 'team' }, 'full');
const ACME_WITHOUT_ROLE = workspace(
  { id: 'org-acme', name: 'Acme', alias: 'acme', kind: 'team' },
  'no-role',
);
const ADA = workspace({ id: 'org-ada', name: 'Ada', alias: 'ada', kind: 'personal' });
const GALLERY = workspace(
  { id: 'org-gallery', name: 'Gallery', alias: 'gallery', kind: 'team' },
  'no-role',
);

interface FolderWindow {
  readonly startAddress: '/acme' | '/acme/trip-journal/' | '/ada' | '/gallery' | '/this-device/';
  readonly folder?: string | readonly [string, ...(string | Error)[]];
  readonly workspaces?: readonly ListedWorkspace[];
  readonly createFromFolder?: (
    request: CreateFromFolderRequest,
  ) => CreateFromFolderAnswer | Promise<CreateFromFolderAnswer>;
  readonly brainIsReady?: () => boolean;
}

async function folderWindow({
  startAddress,
  folder = FOLDER,
  workspaces = [ACME, ADA, GALLERY],
  createFromFolder = () => CREATED,
  brainIsReady = () => true,
}: FolderWindow): Promise<OpenedDesktopWindow> {
  const brain = { WebSocket: brainDocumentSocket('A note') };
  serveBrainToThePage(brain);
  let picks = 0;
  const shell = await openDesktopWindow({
    windowKind: 'main',
    startAddress,
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('brains.list', () => ({
        items: [localBrain(LOCAL_BRAIN_ID, 'Field notes', { folder: FOLDER })],
        nextCursor: null,
      }));
      endpoint.answerCloud('workspaces.list', () =>
        Response.json({ items: workspaces, nextCursor: null }),
      );
      const tripJournalFields = () => ({
        ...cloudBrainAnswer({
          brainId: CLOUD_BRAIN_ID,
          workspaceId: ACME.id,
          alias: 'trip-journal',
        }),
        workspaceAlias: ACME.alias,
        workspaceName: ACME.name,
        ...(brainIsReady()
          ? {}
          : { status: 'pending', role: null, ...brainCapabilities({ kind: 'setting_up' }) }),
      });
      endpoint.answerCloud('workspaces.brains.list', () =>
        Response.json({ items: brainIsReady() ? [] : [tripJournalFields()], nextCursor: null }),
      );
      const tripJournal = () => Response.json(tripJournalFields());
      endpoint.answerCloud('brains.get', tripJournal);
      endpoint.answerCloud('workspaces.brains.get', tripJournal);
      endpoint.answerCloud('me.brains.markOpened', () => ({
        brainId: CLOUD_BRAIN_ID,
        lastOpenedAt: '2026-12-04T12:00:00Z',
      }));
      endpoint.answerCloud('brains.server.get', () => ({
        serverInstanceId: 'trip-journal',
        runtimeVersion: '0.0.0-unknown',
        protocolVersion: 1,
        serves: {
          history: false,
          comments: false,
          search: false,
          uploads: false,
          trash: false,
          deleteUndo: false,
          linkGraph: false,
          agentThreads: false,
          skillMoves: false,
        },
        uploadLimits: null,
        trashRetentionDays: null,
        collaborationKeepAlive: null,
        editorOpenByteLimit: null,
      }));
      endpoint.answerCloud(
        'brains.files.list',
        filesAnswer([documentItem('note.md', { size: 1, title: 'note' })]),
      );
      endpoint.answerCloud('brains.settings.get', () => ({ settings: {} }));
      endpoint.answerCloud('brains.skills.list', () => ({
        items: [],
        nextCursor: null,
        etag: null,
        hostAliases: {},
      }));
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      endpoint.answerCloud('workspaces.get', () => endpoint.stateAnswer('cloud_unreachable'));
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const) {
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
      }
    },
    answers: {
      openFolder: (request): FolderOpenAnswer => {
        if (request.selection !== undefined)
          return { kind: 'ready', origin: BRAIN_SERVER, brainId: LOCAL_BRAIN_ID };
        const folders = typeof folder === 'string' ? ([folder] as const) : folder;
        const picked = folders[picks] ?? folders[0];
        picks += 1;
        if (picked instanceof Error) throw picked;
        return { kind: 'selected', id: `pick-${picks}`, folder: picked };
      },
      createFromFolder,
      open: () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
    },
    beforeStart() {
      const desktop = window.okDesktop;
      if (!desktop) throw new Error('Expected an installed window bridge');
      Object.assign(desktop.config, { mcpLauncher: 'cloud' });
    },
  });
  await shell.shownAt(startAddress);
  return shell;
}

async function chooseFolder(
  name?: string,
  folderName = 'Field notes',
): Promise<ReturnType<typeof within>> {
  const openFolder = await waitFor(() =>
    within(screen.getByRole('main', { hidden: true })).getByRole('button', {
      name: /^Open folder/,
    }),
  );
  await userEvent.click(openFolder);
  const dialog = within(await screen.findByRole('dialog', { name: 'Open a folder' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  const field = dialog.getByRole('textbox', { name: 'Brain name' });
  await waitFor(() => expect(field).toHaveValue(folderName));
  if (name !== undefined) {
    await userEvent.clear(field);
    await userEvent.type(field, name);
  }
  return dialog;
}

const THREE_FILES: CreateFromFolderAnswer = {
  kind: 'consent-needed',
  files: 3,
  bytes: 32_841,
  countComplete: true,
};

async function refreshWorkspaces(shell: OpenedDesktopWindow, items: ListedWorkspace[]) {
  shell.endpoint.answerCloud('workspaces.list', () => Response.json({ items, nextCursor: null }));
  await act(() =>
    queryClient.refetchQueries({
      queryKey: shellQueries(SETTINGS_API_ACCOUNT.id).workspaces().queryKey,
    }),
  );
}

test('File → Open folder on Home asks before uploading to the active workspace', async () => {
  const shell = await folderWindow({ startAddress: '/ada', createFromFolder: () => THREE_FILES });
  await screen.findByRole('button', { name: 'Workspace: Ada. Switch workspace' });

  shell.sendMenuAction('open-folder');
  const dialog = await screen.findByRole('dialog', { name: 'Open a folder' });
  expect(dialog).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Ada (ada). Only you can open it.',
  );
  await userEvent.click(within(dialog).getByRole('button', { name: 'Browse' }));
  await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));

  await within(dialog).findByRole('button', { name: 'Upload' });
  expect(shell.bridge.requests.createFromFolder).toEqual([
    expect.objectContaining({ workspaceId: ADA.id, uploadConsent: false }),
  ]);
});

test('File → Open folder lets a team member choose This Mac without sending the folder to Cloud', async () => {
  const shell = await folderWindow({ startAddress: '/acme' });
  await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' });
  shell.sendMenuAction('open-folder');
  const shown = await screen.findByRole('dialog', { name: 'Open a folder' });
  const dialog = within(shown);
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  const picker = dialog.getByRole('combobox', { name: 'Workspace' });
  expect(picker).toHaveTextContent('Acme (acme)');
  await userEvent.click(picker);
  await screen.findByRole('option', { name: 'Ada (ada)' });
  expect(screen.queryByRole('option', { name: 'Gallery (gallery)' })).toBeNull();
  await userEvent.click(screen.getByRole('option', { name: 'This Mac' }));

  expect(shown).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain on This Mac.',
  );
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Field notes');
  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));

  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(shell.bridge.requests.createFromFolder).toEqual([]);
});

test('changing workspace after Back keeps the folder and name and asks again for the new audience', async () => {
  const shell = await folderWindow({
    startAddress: '/ada',
    createFromFolder: (request) => (request.uploadConsent ? CREATED : THREE_FILES),
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', {
    name: /in Ada \(ada\)\. Only you can open it/,
  });
  expect(dialog.queryByRole('combobox')).toBeNull();
  await userEvent.click(dialog.getByRole('button', { name: 'Back' }));
  await userEvent.click(dialog.getByRole('combobox', { name: 'Workspace' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Acme (acme)' }));
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload turns the folder into a brain named Trip journal in Acme (acme). Everyone in Acme (acme) can open and edit it.',
  });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.workspaceId,
      request.name,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', ADA.id, 'Trip journal', false],
    ['pick-1', ACME.id, 'Trip journal', false],
    ['pick-1', ACME.id, 'Trip journal', true],
  ]);
});

test('teams whose names look alike stay distinguishable in the picker and the upload question', async () => {
  const sales = { ...ACME, id: 'org-acme-2', name: 'Acme (acme)', alias: 'sales' };
  const spacedLikeSales = { ...ACME, id: 'org-acme-3', name: 'Acme (acme)  (sales)', alias: 'ops' };
  const shell = await folderWindow({
    startAddress: '/acme',
    workspaces: [ACME, sales, spacedLikeSales],
    createFromFolder: () => THREE_FILES,
  });
  const dialog = await chooseFolder();
  await userEvent.click(dialog.getByRole('combobox', { name: 'Workspace' }));
  await screen.findByRole('option', { name: 'Acme (acme) (sales)' });
  expect(screen.getAllByRole('option').map((option) => option.innerText)).toEqual([
    'This Mac',
    'Acme (acme)',
    'Acme (acme) (sales)',
    'Acme (acme) (sales) (ops)',
  ]);
  await userEvent.click(screen.getByRole('option', { name: 'Acme (acme) (sales)' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: /in Acme \(acme\) \(sales\)\. Everyone in Acme \(acme\) \(sales\) can open and edit it\./,
  });
  expect(shell.bridge.requests.createFromFolder).toEqual([
    expect.objectContaining({ workspaceId: 'org-acme-2' }),
  ]);
});

test('typing a workspace name on the closed picker selects that workspace', async () => {
  await folderWindow({ startAddress: '/acme' });
  const dialog = await chooseFolder();
  const picker = dialog.getByRole('combobox', { name: 'Workspace' });
  await userEvent.click(picker);
  await screen.findByRole('option', { name: 'Ada (ada)' });
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('option')).toBeNull());
  await waitFor(() => expect(picker).toHaveFocus());

  await userEvent.keyboard('ad');

  await waitFor(() => expect(picker).toHaveTextContent('Ada (ada)'));
  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Ada (ada). Only you can open it.',
  );
});

test('when the workspaces cannot be read, the dialog says so and Try again brings them back', async () => {
  retryReadsAtOnce();
  const shell = await folderWindow({ startAddress: '/this-device/' });
  shell.endpoint.answerCloud('workspaces.list', () =>
    shell.endpoint.stateAnswer('cloud_unreachable'),
  );
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.id).workspaces();
  await act(() => queryClient.resetQueries({ queryKey }));
  const dialog = await chooseFolder();

  await dialog.findByText("Couldn't load workspaces.");
  expect(dialog.getByRole('button', { name: 'Open folder' })).toBeEnabled();
  await act(() => queryClient.refetchQueries({ queryKey }));
  const tryAgain = dialog.getByRole('button', { name: 'Try again' });
  await waitFor(() => expect(tryAgain).not.toHaveAttribute('aria-disabled', 'true'));
  shell.endpoint.answerCloud('workspaces.list', () =>
    Response.json({ items: [ACME, ADA], nextCursor: null }),
  );
  await userEvent.click(tryAgain);

  const picker = await dialog.findByRole('combobox', { name: 'Workspace' });
  expect(picker).toHaveTextContent('This Mac');
  expect(dialog.queryByText("Couldn't load workspaces.")).toBeNull();
  await waitFor(() =>
    expect(screen.getByRole('dialog', { name: 'Open a folder' })).toContainElement(
      document.activeElement as HTMLElement,
    ),
  );
});

test('when this app cannot read the workspace list, the dialog says to update and local opening still works', async () => {
  const shell = await folderWindow({ startAddress: '/this-device/' });
  shell.endpoint.answerCloud('workspaces.list', () =>
    Response.json({ items: 'a shape from a newer server', nextCursor: null }),
  );
  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.id).workspaces();
  await act(() => queryClient.resetQueries({ queryKey }));
  const dialog = await chooseFolder();

  expect((await dialog.findByText(/^Couldn't load workspaces\./)).textContent).toMatch(
    /Update the OpenKnowledge desktop app, then try again\.$/,
  );
  expect(dialog.getByRole('link', { name: 'Download' })).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));
  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
});

test.each([
  { change: 'that is gone', after: [ADA, GALLERY] },
  {
    change: 'that also got a new name',
    after: [{ ...ACME_WITHOUT_ROLE, name: 'Acme Studio' }, ADA, GALLERY],
  },
])(
  'a workspace $change when the app is refused stops being offered, with the refusal said once and focus kept in the dialog',
  async ({ after }) => {
    const shell = await folderWindow({
      startAddress: '/acme',
      createFromFolder: () => {
        shell.endpoint.answerCloud('workspaces.list', () =>
          Response.json({ items: after, nextCursor: null }),
        );
        return { kind: 'refused', reason: 'no-permission' };
      },
    });
    const dialog = await chooseFolder();
    await refreshWorkspaces(shell, [{ ...ACME, name: 'Acme Labs' }, ADA]);
    await waitFor(() =>
      expect(dialog.getByRole('combobox', { name: 'Workspace' })).toHaveTextContent(
        'Acme Labs (acme)',
      ),
    );

    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
        'Choose another workspace.',
      ),
    );
    expect(dialog.getByRole('alert')).toHaveTextContent(
      "You can't create a brain in Acme Labs (acme).",
    );
    const submit = dialog.getByRole('button', { name: 'Continue' });
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    expect(submit).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(shell.bridge.requests.createFromFolder).toHaveLength(1);
    expect(dialog.getByRole('combobox', { name: 'Workspace' })).toBeEnabled();
  },
);

test('a folder in Documents that macOS keeps from the app names the setting, and Continue works once it is on', async () => {
  let allowed = false;
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () =>
      allowed ? THREE_FILES : { kind: 'refused', reason: 'folder-unreadable' },
  });
  const dialog = await chooseFolder();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  expect(await dialog.findByRole('alert')).toHaveTextContent(
    "OpenKnowledge couldn't read this folder. macOS may be blocking it. Turn on Documents Folder in System Settings > Privacy & Security > Files & Folders > OpenKnowledge, then try again.",
  );

  allowed = true;
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  expect(shell.bridge.requests.createFromFolder).toHaveLength(2);
});

test('a workspace that fills up at the upload question says to go back for another one', async () => {
  const shell = await folderWindow({ startAddress: '/acme', createFromFolder: () => THREE_FILES });
  const dialog = await chooseFolder();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });

  await refreshWorkspaces(shell, [ACME_FULL, ADA]);

  await dialog.findByText(
    "You can't create a brain in Acme (acme). Go back to choose another workspace.",
  );
  expect(dialog.getByRole('button', { name: 'Upload' })).toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(dialog.getByRole('button', { name: 'Back' }));
  expect(dialog.getByRole('combobox', { name: 'Workspace' })).toBeEnabled();
});

test('a made brain still finishes after its workspace fills up, and points at another folder once the right to create brains or the workspace is gone', async () => {
  const answers: CreateFromFolderAnswer[] = [
    THREE_FILES,
    { kind: 'made-not-syncing', reason: 'try-again' },
    { kind: 'made-not-syncing', reason: 'try-again' },
  ];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  await dialog.findByText(/Try again to finish it\.$/);

  await refreshWorkspaces(shell, [{ ...ACME_FULL, name: 'Acme Labs' }, ADA]);
  await waitFor(() =>
    expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
      /into a brain in Acme Labs \(acme\)\./,
    ),
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(shell.bridge.requests.createFromFolder).toHaveLength(3));
  expect(shell.bridge.requests.createFromFolder.at(-1)).toEqual(
    expect.objectContaining({
      selection: { id: 'pick-1' },
      workspaceId: ACME.id,
      name: 'Trip journal',
      uploadConsent: true,
    }),
  );
  await dialog.findByText(/Try again to finish it\.$/);

  await refreshWorkspaces(shell, [{ ...ACME_WITHOUT_ROLE, name: 'Acme Labs' }, ADA]);

  await dialog.findByText(
    "The brain was made, but this folder isn't syncing with it yet. You can't create a brain in Acme Labs (acme). Use Browse to choose another folder.",
  );
  expect(dialog.getByRole('button', { name: 'Continue' })).toHaveAttribute('aria-disabled', 'true');

  await refreshWorkspaces(shell, [ADA]);

  await dialog.findByText(
    "The brain was made, but this folder isn't syncing with it yet. This workspace is no longer available. Use Browse to choose another folder.",
  );
  expect(dialog.queryByRole('alert')).toBeNull();
  expect(dialog.getByRole('button', { name: 'Browse' })).toBeEnabled();
});

test('This Mac Home lets the user choose a personal workspace before continuing', async () => {
  const shell = await folderWindow({
    startAddress: '/this-device/',
    createFromFolder: () => THREE_FILES,
  });
  const dialog = await chooseFolder();
  const picker = await dialog.findByRole('combobox', { name: 'Workspace' });
  expect(picker).toHaveTextContent('This Mac');
  await userEvent.click(picker);
  await userEvent.click(await screen.findByRole('option', { name: 'Ada (ada)' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: /in Ada \(ada\)\. Only you can open it/,
  });
  expect(shell.bridge.requests.createFromFolder).toEqual([
    expect.objectContaining({ workspaceId: ADA.id, uploadConsent: false }),
  ]);
});

test('a workspace removed while the picker is open requires an explicit new choice', async () => {
  const shell = await folderWindow({ startAddress: '/ada' });
  const dialog = await chooseFolder();
  const picker = dialog.getByRole('combobox', { name: 'Workspace' });
  await userEvent.click(picker);
  await userEvent.click(await screen.findByRole('option', { name: 'Acme (acme)' }));
  await userEvent.click(picker);
  await screen.findByRole('option', { name: 'Acme (acme)' });

  await refreshWorkspaces(shell, [ADA]);
  await dialog.findByText("You can't create a brain in Acme (acme). Choose another workspace.");
  expect(dialog.getByRole('button', { name: 'Continue', hidden: true })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  expect(shell.bridge.requests.createFromFolder).toEqual([]);

  await userEvent.click(await screen.findByRole('option', { name: 'This Mac' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));
  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(shell.bridge.requests.createFromFolder).toEqual([]);
});

test('choosing This Mac after the last workspace is gone keeps focus in the dialog', async () => {
  const shell = await folderWindow({ startAddress: '/ada' });
  const dialog = await chooseFolder();
  await refreshWorkspaces(shell, []);
  await userEvent.click(dialog.getByRole('combobox', { name: 'Workspace' }));
  await userEvent.click(await screen.findByRole('option', { name: 'This Mac' }));

  await waitFor(() => expect(dialog.queryByRole('combobox')).toBeNull());
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Browse' })).toHaveFocus());
  expect(dialog.getByRole('button', { name: 'Open folder' })).toBeEnabled();
});

test('File → Open folder inside a Cloud brain names its workspace and audience', async () => {
  const shell = await folderWindow({ startAddress: '/acme/trip-journal/' });
  await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' });

  shell.sendMenuAction('open-folder');

  expect(await screen.findByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Acme (acme). Everyone in Acme (acme) can open and edit it.',
  );
});

test('File → Open folder stays local without permission to create brains in the workspace, and says so', async () => {
  const shell = await folderWindow({ startAddress: '/gallery' });
  await screen.findByRole('button', { name: 'Workspace: Gallery. Switch workspace' });

  shell.sendMenuAction('open-folder');
  const shown = await screen.findByRole('dialog', { name: 'Open a folder' });
  expect(shown).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain on This Mac.',
  );
  const dialog = within(shown);
  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));

  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(shell.bridge.requests.createFromFolder).toEqual([]);
});

test('Continue on a workspace Home asks before anything uploads, then Upload makes the Cloud brain from the folder and the window lands on it', async () => {
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: (request) => (request.uploadConsent ? CREATED : THREE_FILES),
  });
  const dialog = await chooseFolder('Trip journal');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  const summary = await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload turns the folder into a brain named Trip journal in Acme (acme). Everyone in Acme (acme) can open and edit it.',
  });
  await waitFor(() => expect(summary).toHaveFocus());
  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Acme (acme).',
  );
  expect(dialog.getAllByText(/can open and edit it\./)).toHaveLength(1);
  expect(
    dialog.getByText('The folder stays where it is and keeps syncing with the brain.'),
  ).toBeVisible();
  expect(shell.bridge.requests.createFromFolder).toEqual([
    expect.objectContaining({
      selection: { id: 'pick-1' },
      name: 'Trip journal',
      workspaceId: 'org-acme',
      uploadConsent: false,
    }),
  ]);

  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(screen.queryByRole('dialog', { name: 'Open a folder' })).toBeNull();
  expect(shell.bridge.requests.createFromFolder.at(-1)).toEqual(
    expect.objectContaining({ selection: { id: 'pick-1' }, uploadConsent: true }),
  );
  expect(shell.bridge.requests.openFolder.map((request) => request.selection)).toEqual([undefined]);
});

test('Upload closes the dialog on a brain Cloud is still setting up, which then opens by itself', async () => {
  let ready = false;
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: (request) => (request.uploadConsent ? CREATED : THREE_FILES),
    brainIsReady: () => ready,
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await userEvent.click(await dialog.findByRole('button', { name: 'Upload' }));

  await screen.findByRole('heading', { name: 'Setting up trip-journal' });
  expect(screen.queryByRole('dialog', { name: 'Open a folder' })).toBeNull();
  expect(screen.getByText("This brain opens here by itself when it's ready.")).toBeVisible();

  await shell.shownAt('/acme/trip-journal/');
  expect(screen.queryByRole('navigation', { name: 'File sidebar' })).toBeNull();

  ready = true;
  await screen.findByRole(
    'navigation',
    { name: 'File sidebar' },
    { timeout: 10 * SETTING_UP_POLL_MS },
  );
  expect(screen.queryByRole('heading', { name: 'Setting up trip-journal' })).toBeNull();
});

test('Back from the upload question returns to the folder and name as they were, and nothing is created', async () => {
  const shell = await folderWindow({ startAddress: '/acme', createFromFolder: () => THREE_FILES });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });

  await userEvent.click(dialog.getByRole('button', { name: 'Back' }));

  await waitFor(() => expect(dialog.getByRole('button', { name: 'Browse' })).toHaveFocus());
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');
  expect(dialog.getByText(/Field notes$/)).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
  expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  expect(shell.bridge.requests.createFromFolder.map((request) => request.uploadConsent)).toEqual([
    false,
  ]);
});

test('an empty folder becomes the Cloud brain on Continue, with no upload question, after the dialog has said who can open it', async () => {
  const shell = await folderWindow({ startAddress: '/acme' });
  const dialog = await chooseFolder();
  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Acme (acme). Everyone in Acme (acme) can open and edit it.',
  );

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(shell.bridge.requests.createFromFolder).toEqual([
    expect.objectContaining({ name: 'Field notes', uploadConsent: false }),
  ]);
});

test('in a personal workspace the upload question says only the person can open the brain', async () => {
  await folderWindow({ startAddress: '/ada', createFromFolder: () => THREE_FILES });
  const dialog = await chooseFolder();

  expect(screen.getByRole('dialog', { name: 'Open a folder' })).toHaveAccessibleDescription(
    'Turn an existing folder on your computer into a brain in Ada (ada). Only you can open it.',
  );

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload turns the folder into a brain named Field notes in Ada (ada). Only you can open it.',
  });
  expect(dialog.getAllByText(/can open it\./)).toHaveLength(1);
});

test('when the count stops short, the upload question says the folder holds at least that many files and at least that much data', async () => {
  await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => ({
      kind: 'consent-needed',
      files: 200_000,
      bytes: 3 * 1024 ** 3,
      countComplete: false,
    }),
  });
  const dialog = await chooseFolder();

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: 'The folder holds at least 200,000 files (at least 3 GiB). Upload turns the folder into a brain named Field notes in Acme (acme). Everyone in Acme (acme) can open and edit it.',
  });
});

test.each([
  [
    'folder-in-use',
    'This folder already syncs with a brain. Use Browse to choose another folder.',
    'Field notes',
  ],
  ['no-permission', "You can't create a brain in Acme (acme).", 'Field notes'],
  [
    'brain-already-made',
    "This folder already has a cloud brain. Once it's ready, check People and access. In Brain settings → Folder sync, choose this folder if the brain is empty. Otherwise, choose an empty folder.",
    'Field notes',
  ],
  ['folder-gone', 'That folder is no longer there. Use Browse to choose a folder.', ''],
] as const)(
  'a %s refusal keeps the dialog open and says what to do',
  async (reason, message, nameAfter) => {
    await folderWindow({
      startAddress: '/acme',
      createFromFolder: () => ({ kind: 'refused', reason }),
    });
    const dialog = await chooseFolder();

    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

    expect((await dialog.findByRole('alert')).textContent).toBe(message);
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue(nameAfter);
    expect(dialog.queryByRole('group', { name: /^The folder holds/ })).toBeNull();
  },
);

test('renaming the brain keeps the instruction to choose a different folder', async () => {
  await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => ({ kind: 'refused', reason: 'folder-in-use' }),
  });
  const dialog = await chooseFolder();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  const guidance = 'This folder already syncs with a brain. Use Browse to choose another folder.';
  await dialog.findByText(guidance);

  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  await userEvent.clear(name);
  await userEvent.type(name, 'Letters');

  expect(dialog.getByText(guidance)).toBeVisible();
});

test('an app too old for the cloud says to update, keeps the folder and name, and Continue after the update makes the brain', async () => {
  const answers: CreateFromFolderAnswer[] = [{ kind: 'refused', reason: 'update-app' }, CREATED];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  expect((await dialog.findByRole('alert')).textContent).toBe(
    'The cloud needs a newer version of OpenKnowledge. Update the app, then try again.',
  );
  expect(dialog.getByText(/Field notes$/)).toBeVisible();
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.name,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', 'Trip journal', false],
    ['pick-1', 'Trip journal', false],
  ]);
});

test.each([
  [
    'a folder that is gone',
    (): CreateFromFolderAnswer => ({ kind: 'refused', reason: 'folder-gone' }),
    'That folder is no longer there. Use Browse to choose a folder.',
    '',
    'Browse',
  ],
  [
    'a brain made but not syncing yet',
    (): CreateFromFolderAnswer => ({ kind: 'made-not-syncing', reason: 'try-again' }),
    "The brain was made, but this folder isn't syncing with it yet. Try again to finish it.",
    'Trip journal',
    'Continue',
  ],
  [
    'a failed request',
    (): CreateFromFolderAnswer => ({
      kind: 'failed',
      failure: { kind: 'cannot-open', message: 'The folder could not be read.' },
    }),
    'The folder could not be read.',
    'Trip journal',
    'Continue',
  ],
  [
    'a request that never answered',
    (): CreateFromFolderAnswer => {
      throw new Error('Control socket closed.');
    },
    "Couldn't create the brain. Try again.",
    'Trip journal',
    'Continue',
  ],
] as const)(
  'after Upload, %s returns to the folder step with the reason shown and focus on a control there',
  async (_answer, uploaded, message, nameAfter, focused) => {
    await folderWindow({
      startAddress: '/acme',
      createFromFolder: (request) => (request.uploadConsent ? uploaded() : THREE_FILES),
    });
    const dialog = await chooseFolder('Trip journal');
    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
    await dialog.findByRole('group', { name: /^The folder holds/ });

    await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));

    expect((await dialog.findByRole('alert')).textContent).toBe(message);
    expect(dialog.queryByRole('group', { name: /^The folder holds/ })).toBeNull();
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue(nameAfter);
    await waitFor(() => expect(dialog.getByRole('button', { name: focused })).toHaveFocus());
  },
);

test.each([
  ['no-permission', 'Try again to finish it.'],
  ['folder-gone', 'Try again to finish it.'],
  [
    'git-branches',
    "A Git repository in this folder can't be synced as it is. Check it in Git, then try again.",
  ],
  [
    'folder-unreadable',
    "OpenKnowledge couldn't read this folder. macOS may be blocking it. Turn on Documents Folder in System Settings > Privacy & Security > Files & Folders > OpenKnowledge, then try again.",
  ],
] as const)(
  'a brain made but not syncing (%s) says the brain was made, and Continue finishes it with the consent already given',
  async (reason, next) => {
    const answers: CreateFromFolderAnswer[] = [
      THREE_FILES,
      { kind: 'made-not-syncing', reason },
      CREATED,
    ];
    const shell = await folderWindow({
      startAddress: '/acme',
      createFromFolder: () => {
        const answer = answers.shift();
        if (answer === undefined) throw new Error('no answer left for this request');
        return answer;
      },
    });
    const dialog = await chooseFolder('Trip journal');
    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
    await dialog.findByRole('group', { name: /^The folder holds/ });
    await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));

    expect((await dialog.findByRole('alert')).textContent).toBe(
      `The brain was made, but this folder isn't syncing with it yet. ${next}`,
    );
    expect(dialog.getByText(/Field notes$/)).toBeVisible();
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');

    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

    await shell.shownAt('/acme/trip-journal/');
    expect(
      shell.bridge.requests.createFromFolder.map((request) => [
        request.selection.id,
        request.uploadConsent,
      ]),
    ).toEqual([
      ['pick-1', false],
      ['pick-1', true],
      ['pick-1', true],
    ]);
  },
);

test('a brain made from an empty folder that now holds files asks before Continue uploads them, and Upload finishes that same brain', async () => {
  let calls = 0;
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: (request) => {
      calls += 1;
      if (calls === 1) return { kind: 'made-not-syncing', reason: 'try-again' };
      return request.uploadConsent ? CREATED : THREE_FILES;
    },
  });
  const dialog = await chooseFolder();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  expect((await dialog.findByRole('alert')).textContent).toBe(
    "The brain was made, but this folder isn't syncing with it yet. Try again to finish it.",
  );

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload turns the folder into a brain named Field notes in Acme (acme). Everyone in Acme (acme) can open and edit it.',
  });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  await shell.shownAt('/acme/trip-journal/');
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', false],
    ['pick-1', false],
    ['pick-1', true],
  ]);
});

test('after a brain was made, browsing to its folder again keeps its workspace and name and asks again before uploading, and another folder starts afresh', async () => {
  let calls = 0;
  const shell = await folderWindow({
    startAddress: '/acme',
    folder: [FOLDER, '/Users/ada/Documents/Recipes', FOLDER],
    createFromFolder: (request) => {
      calls += 1;
      if (!request.uploadConsent) return THREE_FILES;
      return calls === 2 ? { kind: 'made-not-syncing', reason: 'try-again' } : CREATED;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  const picker = () => dialog.getByRole('combobox', { name: 'Workspace' });
  const name = () => dialog.getByRole('textbox', { name: 'Brain name' });
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  await dialog.findByRole('alert');
  expect(picker()).toBeDisabled();
  expect(name()).toBeDisabled();

  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  await waitFor(() => expect(name()).toHaveValue('Recipes'));
  expect(name()).toBeEnabled();
  expect(dialog.queryByRole('alert')).toBeNull();
  await userEvent.click(picker());
  await userEvent.click(await screen.findByRole('option', { name: 'Ada (ada)' }));

  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  await waitFor(() => expect(name()).toHaveValue('Trip journal'));
  expect(picker()).toHaveTextContent('Acme (acme)');
  expect(picker()).toBeDisabled();
  expect(name()).toBeDisabled();
  expect(dialog.getByRole('alert')).toHaveTextContent(
    "The brain was made, but this folder isn't syncing with it yet. Try again to finish it.",
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', {
    name: 'The folder holds 3 files (32.1 KiB). Upload turns the folder into a brain named Trip journal in Acme (acme). Everyone in Acme (acme) can open and edit it.',
  });
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.workspaceId,
      request.name,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', ACME.id, 'Trip journal', false],
    ['pick-1', ACME.id, 'Trip journal', true],
    ['pick-3', ACME.id, 'Trip journal', false],
  ]);
});

test('a new upload question replaces the approval already given, so Continue after Back asks again', async () => {
  const answers: CreateFromFolderAnswer[] = [
    THREE_FILES,
    { kind: 'made-not-syncing', reason: 'try-again' },
    THREE_FILES,
    THREE_FILES,
  ];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  await dialog.findByRole('alert');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });

  await userEvent.click(dialog.getByRole('button', { name: 'Back' }));
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Trip journal');
  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toBeDisabled();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', { name: /^The folder holds/ });
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.workspaceId,
      request.name,
      request.uploadConsent,
    ]),
  ).toEqual([
    [ACME.id, 'Trip journal', false],
    [ACME.id, 'Trip journal', true],
    [ACME.id, 'Trip journal', true],
    [ACME.id, 'Trip journal', false],
  ]);
});

test('when an unfinished brain is gone, the dialog asks for another name, and the new brain needs its own upload approval', async () => {
  const answers: CreateFromFolderAnswer[] = [
    THREE_FILES,
    { kind: 'made-not-syncing', reason: 'try-again' },
    { kind: 'refused', reason: 'brain-gone' },
    THREE_FILES,
  ];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  await dialog.findByRole('alert');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByText(
    'The brain made from this folder can no longer be finished. Check your workspace for an existing brain before choosing a different name.',
  );
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  expect(name).toBeEnabled();
  expect(dialog.getByRole('combobox', { name: 'Workspace' })).toBeEnabled();
  expect(dialog.getByRole('combobox', { name: 'Workspace' })).toHaveTextContent('Acme (acme)');
  await userEvent.clear(name);
  await userEvent.type(name, 'Trip journal 2');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('group', { name: /a brain named Trip journal 2 in Acme/ });
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [request.name, request.uploadConsent]),
  ).toEqual([
    ['Trip journal', false],
    ['Trip journal', true],
    ['Trip journal', true],
    ['Trip journal 2', false],
  ]);
});

test('when an unfinished brain is gone, its folder keeps its workspace until another is picked, and other folders keep the last one picked', async () => {
  const answers: CreateFromFolderAnswer[] = [
    { kind: 'made-not-syncing', reason: 'try-again' },
    { kind: 'refused', reason: 'brain-gone' },
  ];
  await folderWindow({
    startAddress: '/acme',
    folder: [
      FOLDER,
      '/Users/ada/Documents/Recipes',
      FOLDER,
      '/Users/ada/Documents/Letters',
      FOLDER,
    ],
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  const picker = () => dialog.getByRole('combobox', { name: 'Workspace' });
  const name = () => dialog.getByRole('textbox', { name: 'Brain name' });
  const browseTo = async (folder: string) => {
    await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
    await waitFor(() => expect(name()).toHaveValue(folder));
  };
  const pickAda = async () => {
    await userEvent.click(picker());
    await userEvent.click(await screen.findByRole('option', { name: 'Ada (ada)' }));
  };
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByText(/Try again to finish it\.$/);
  await browseTo('Recipes');
  await pickAda();
  await browseTo('Trip journal');

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByText(/^The brain made from this folder can no longer be finished\./);
  expect(picker()).toHaveTextContent('Acme (acme)');
  expect(picker()).toBeEnabled();

  await browseTo('Letters');
  expect(picker()).toHaveTextContent('Ada (ada)');

  await browseTo('Trip journal');
  expect(dialog.getByRole('alert').textContent).toContain('before choosing a different name');
  expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
  expect(picker()).toHaveTextContent('Acme (acme)');
  expect(picker()).toBeEnabled();
  await pickAda();
  expect(picker()).toHaveTextContent('Ada (ada)');
});

test('after approval expires during setup, Continue requests a new question for the existing brain', async () => {
  const answers: CreateFromFolderAnswer[] = [
    { ...THREE_FILES, approvalId: 'first' },
    { kind: 'made-not-syncing', reason: 'try-again', needsApproval: true },
  ];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => answers.shift() ?? THREE_FILES,
  });
  const dialog = await chooseFolder();
  const click = (name: string) => userEvent.click(dialog.getByRole('button', { name }));
  await click('Continue');
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await click('Upload');
  await dialog.findByText(/Try again to finish it/);
  await click('Continue');
  await dialog.findByRole('group', { name: /^The folder holds/ });
  expect(shell.bridge.requests.createFromFolder.at(-1)).toMatchObject({ uploadConsent: false });
  expect(shell.bridge.requests.createFromFolder.at(-1)?.approvalId).toBeUndefined();
});

test('after an approved retry is refused, another Continue asks before uploading to a replacement', async () => {
  const answers: CreateFromFolderAnswer[] = [
    { ...THREE_FILES, approvalId: 'question-1' },
    { kind: 'made-not-syncing', reason: 'try-again' },
    { kind: 'refused', reason: 'try-again' },
  ];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: (request) =>
      answers.shift() ?? (request.uploadConsent ? CREATED : THREE_FILES),
  });
  const dialog = await chooseFolder();
  const click = (name: string) => userEvent.click(dialog.getByRole('button', { name }));
  await click('Continue');
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await click('Upload');
  await dialog.findByText(/Try again to finish it/);
  await click('Continue');
  await dialog.findByText("Couldn't create the brain. Try again.");
  await click('Continue');
  expect(shell.bridge.requests.createFromFolder.map((call) => call.uploadConsent)).toEqual([
    false,
    true,
    true,
    false,
  ]);
  expect(shell.bridge.requests.createFromFolder.map((call) => call.approvalId)).toEqual([
    undefined,
    'question-1',
    'question-1',
    undefined,
  ]);
  await dialog.findByRole('group', { name: /^The folder holds/ });
});

test('editing back to a refused name restores its recovery after another name failed', async () => {
  const answers: CreateFromFolderAnswer[] = [
    { kind: 'refused', reason: 'brain-gone' },
    { kind: 'refused', reason: 'try-again' },
  ];
  await folderWindow({ startAddress: '/acme', createFromFolder: () => answers.shift() ?? CREATED });
  const dialog = await chooseFolder();
  const submit = dialog.getByRole('button', { name: 'Continue' });
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  await userEvent.click(submit);
  await dialog.findByText(/can no longer be finished/);
  await userEvent.clear(name);
  await userEvent.type(name, 'Letters');
  await userEvent.click(submit);
  await dialog.findByText("Couldn't create the brain. Try again.");
  await userEvent.clear(name);
  await userEvent.type(name, 'Field notes');
  expect(submit).toBeDisabled();
  expect(dialog.getByRole('alert').textContent).toContain('Check your workspace');
});

test('typing through a rejected name keeps the later folder warning', async () => {
  const answers: CreateFromFolderAnswer[] = [
    { kind: 'refused', reason: 'brain-gone' },
    { kind: 'refused', reason: 'folder-in-use' },
  ];
  await folderWindow({ startAddress: '/acme', createFromFolder: () => answers.shift() ?? CREATED });
  const dialog = await chooseFolder();
  const submit = dialog.getByRole('button', { name: 'Continue' });
  const name = dialog.getByRole('textbox', { name: 'Brain name' });
  const recovery = /can no longer be finished/;
  const warning = /This folder already syncs/;
  await userEvent.click(submit);
  await dialog.findByText(recovery);
  await userEvent.clear(name);
  await userEvent.type(name, 'Letters');
  await userEvent.click(submit);
  await dialog.findByText(warning);

  await userEvent.clear(name);
  await userEvent.type(name, 'Field notes');
  expect(submit).toBeDisabled();
  expect(dialog.getByText(recovery)).toBeVisible();
  expect(dialog.getByText(warning)).toBeVisible();

  await userEvent.type(name, ' 2');
  expect(submit).toBeEnabled();
  expect(dialog.queryByText(recovery)).toBeNull();
  expect(dialog.getByText(warning)).toBeVisible();
});

test('a failed Browse after a refusal reports the picker failure and keeps the rejected choice blocked', async () => {
  const shell = await folderWindow({
    startAddress: '/acme',
    folder: [FOLDER, new Error('Picker unavailable'), '/Users/ada/Documents/Letters'],
    createFromFolder: () => ({ kind: 'refused', reason: 'brain-gone' }),
  });
  const dialog = await chooseFolder();
  const click = (name: string) => userEvent.click(dialog.getByRole('button', { name }));
  await click('Continue');
  await dialog.findByText(/can no longer be finished/);
  await click('Browse');
  await dialog.findByText("Couldn't choose a folder. Use Browse to try again.");
  expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await click('Browse');
  await waitFor(() =>
    expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveValue('Letters'),
  );
  expect(dialog.getByRole('button', { name: 'Continue' })).toBeEnabled();
  expect(shell.bridge.requests.createFromFolder).toHaveLength(1);
});

test.each(['brain-already-made', 'brain-gone'] as const)(
  'browsing back to a refused folder keeps the %s recovery and ends the last-slot exception',
  async (reason) => {
    const answers: CreateFromFolderAnswer[] = [
      { kind: 'made-not-syncing', reason: 'try-again' },
      { kind: 'refused', reason },
    ];
    const shell = await folderWindow({
      startAddress: '/acme',
      folder: [FOLDER, '/Users/ada/Documents/Letters', FOLDER],
      createFromFolder: () => {
        const next = answers.shift();
        if (!next) throw new Error('unexpected request');
        return next;
      },
    });
    const dialog = await chooseFolder();
    const click = async (name: string) => userEvent.click(dialog.getByRole('button', { name }));
    await click('Continue');
    await dialog.findByText(/Try again to finish it/);
    await refreshWorkspaces(shell, [ACME_FULL, ADA]);
    await click('Continue');
    const guidance =
      reason === 'brain-already-made' ? /People and access/ : /before choosing a different name/;
    await dialog.findByText(guidance);
    const name = dialog.getByRole('textbox', { name: 'Brain name' });
    await userEvent.clear(name);
    await userEvent.type(name, 'New name');
    expect(dialog.getByRole('button', { name: 'Continue' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await click('Browse');
    await waitFor(() => expect(name).toHaveValue('Letters'));
    await click('Browse');
    await waitFor(() => expect(name).toHaveValue('Field notes'));
    expect(dialog.getByRole('alert').textContent).toMatch(guidance);
    expect(dialog.getByRole('combobox', { name: 'Workspace' })).toBeEnabled();
    expect(shell.bridge.requests.createFromFolder).toHaveLength(2);
  },
);

test('each unfinished folder comes back with its own workspace and name, and neither changes the choice for other folders', async () => {
  const shell = await folderWindow({
    startAddress: '/acme',
    folder: [FOLDER, '/Users/ada/Documents/Recipes', FOLDER, '/Users/ada/Documents/Letters'],
    createFromFolder: () => ({ kind: 'made-not-syncing', reason: 'try-again' }),
  });
  const dialog = await chooseFolder('Trip journal');
  const picker = () => dialog.getByRole('combobox', { name: 'Workspace' });
  const name = () => dialog.getByRole('textbox', { name: 'Brain name' });
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByText(/Try again to finish it\.$/);

  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  await waitFor(() => expect(name()).toHaveValue('Recipes'));
  await userEvent.click(picker());
  await userEvent.click(await screen.findByRole('option', { name: 'Ada (ada)' }));
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByText(/Try again to finish it\.$/);

  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  await waitFor(() => expect(name()).toHaveValue('Trip journal'));
  expect(picker()).toHaveTextContent('Acme (acme)');
  expect(picker()).toBeDisabled();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(shell.bridge.requests.createFromFolder).toHaveLength(3));
  await dialog.findByText(/Try again to finish it\.$/);

  await userEvent.click(dialog.getByRole('button', { name: 'Browse' }));
  await waitFor(() => expect(name()).toHaveValue('Letters'));
  expect(picker()).toHaveTextContent('Ada (ada)');
  expect(picker()).toBeEnabled();
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [request.workspaceId, request.name]),
  ).toEqual([
    [ACME.id, 'Trip journal'],
    [ADA.id, 'Recipes'],
    [ACME.id, 'Trip journal'],
  ]);
});

test('an unfinished brain whose workspace goes away at the upload question says to go back for another folder', async () => {
  let calls = 0;
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      calls += 1;
      return calls === 1 ? { kind: 'made-not-syncing', reason: 'try-again' } : THREE_FILES;
    },
  });
  const dialog = await chooseFolder();
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByText(/Try again to finish it\.$/);
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });

  await refreshWorkspaces(shell, [ADA]);

  await dialog.findByText(
    "The brain was made, but this folder isn't syncing with it yet. This workspace is no longer available. Go back to choose another folder.",
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Back' }));
  await dialog.findByText(/Use Browse to choose another folder\.$/);
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Browse' })).toHaveFocus());
});

test('Continue after a brain was made takes the reason down while it runs, shows it again when the same reason comes back, and the next Continue still carries the consent already given', async () => {
  const signIn: CreateFromFolderAnswer = { kind: 'made-not-syncing', reason: 'sign-in' };
  const retry = Promise.withResolvers<CreateFromFolderAnswer>();
  const answers: Array<CreateFromFolderAnswer | Promise<CreateFromFolderAnswer>> = [
    THREE_FILES,
    signIn,
    retry.promise,
    CREATED,
  ];
  const shell = await folderWindow({
    startAddress: '/acme',
    createFromFolder: () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('no answer left for this request');
      return answer;
    },
  });
  const dialog = await chooseFolder('Trip journal');
  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  await dialog.findByRole('group', { name: /^The folder holds/ });
  await userEvent.click(dialog.getByRole('button', { name: 'Upload' }));
  const message =
    "The brain was made, but this folder isn't syncing with it yet. Sign in to your cloud account, then try again.";
  expect((await dialog.findByRole('alert')).textContent).toBe(message);

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await dialog.findByRole('button', { name: 'Creating' });
  expect(dialog.queryByRole('alert')).toBeNull();
  retry.resolve(signIn);
  expect((await dialog.findByRole('alert')).textContent).toBe(message);

  await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));

  await shell.shownAt('/acme/trip-journal/');
  expect(
    shell.bridge.requests.createFromFolder.map((request) => [
      request.selection.id,
      request.uploadConsent,
    ]),
  ).toEqual([
    ['pick-1', false],
    ['pick-1', true],
    ['pick-1', true],
    ['pick-1', true],
  ]);
});

test('a folder name longer than a brain name may be keeps Continue off and says how long the name may be', async () => {
  const long = 'a'.repeat(121);
  await folderWindow({ startAddress: '/acme', folder: `/Users/ada/Documents/${long}` });
  const dialog = await chooseFolder(undefined, long);

  expect(dialog.getByRole('textbox', { name: 'Brain name' })).toHaveAccessibleDescription(
    'Keep the name to 120 characters or fewer.',
  );
  expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
});

test('Open folder on This Mac still opens the folder as a brain on this computer and never asks Cloud', async () => {
  const shell = await folderWindow({ startAddress: '/this-device/' });
  const dialog = await chooseFolder();

  await userEvent.click(dialog.getByRole('button', { name: 'Open folder' }));

  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(shell.bridge.requests.createFromFolder).toEqual([]);
});

test('on This Mac a folder name longer than a brain name may be, left as it is, still opens the folder and sends no name of its own', async () => {
  const long = 'a'.repeat(121);
  const shell = await folderWindow({
    startAddress: '/this-device/',
    folder: `/Users/ada/Documents/${long}`,
  });
  const dialog = await chooseFolder(undefined, long);

  expect(dialog.getByRole('textbox', { name: 'Brain name' })).not.toHaveAttribute(
    'aria-invalid',
    'true',
  );
  expect(dialog.queryByText(/^Keep the name to/)).toBeNull();
  const open = dialog.getByRole('button', { name: 'Open folder' });
  expect(open).toBeEnabled();

  await userEvent.click(open);

  await shell.shownAt(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(shell.bridge.requests.openFolder.map((request) => request.selection)).toEqual([
    undefined,
    { id: 'pick-1' },
  ]);
});
