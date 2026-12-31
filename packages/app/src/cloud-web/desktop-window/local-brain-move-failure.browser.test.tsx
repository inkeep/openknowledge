import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core/protocol-version';
import {
  type BrainOpenAnswer,
  HOLD_TYPING_FOR_MOVE,
  MOVE_TO_CLOUD_ENDED,
} from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { pickerBridge, READY_PREVIEW } from '@/components/cloud/convert-destination.test-helper';
import { LazyAddToCloudDialog } from '@/components/cloud/LazyAddToCloudDialog';
import { clientPersistenceDbName, UNKNOWN_BRANCH_SENTINEL } from '@/editor/client-persistence';
import { persistMode, readInitialMode } from '@/editor/use-editor-mode';
import { getShownBrain } from '@/lib/brain-scope';
import { openStoredDatabase, storedDatabaseExists } from '@/lib/browser-storage/indexed-db';
import { BRAIN_ID } from '@/lib/cloud-brain-window.test-helper';
import { CONVERT_STATUS_POLL_MS } from '@/lib/cloud-convert';
import { cloudBrainAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import type { CloudConvertStatus } from '@/lib/desktop-bridge-types';
import { answerAsAnEmptyCloudBrain } from '@/lib/desktop-cloud-host.test-helper';
import type { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';
import { brainStorageScope } from '@/lib/storage-scope';
import { BRAIN_SERVER_FACTS } from '@/test-utils/brain-server-reads.test-helper';
import {
  advanceTime,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import { openBrainSettingsSection } from '../brain-settings-navigation';
import { localBrain } from '../this-mac-home.test-helper';
import { brainDocumentSocket, servedDocuments } from './brain-document-socket.test-helper';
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

const DESTINATION = cloudBrainBaseUrl(DESKTOP_CLOUD_SERVER, BRAIN_ID);
const REFUSAL: BrainOpenAnswer = {
  kind: 'failed',
  failure: { kind: 'moved-to-cloud', conversion: { state: 'converting', projectUrl: DESTINATION } },
};

beforeAll(async () => {
  await LazyAddToCloudDialog.preload();
});

afterEach(cleanup);

type MoveEnding = Pick<CloudConvertStatus, 'stage' | 'problem' | 'message'> &
  Partial<Pick<CloudConvertStatus, 'canResume'>>;

const READY: MoveEnding = { stage: 'ready', problem: null, message: null };

const ANOTHER_IMPORT: MoveEnding = {
  stage: 'failed',
  problem: 'unexpected',
  message: 'Another import attempt is in progress.',
};

async function sourceWindow(
  ending: MoveEnding = ANOTHER_IMPORT,
  reopen: BrainOpenAnswer | Promise<BrainOpenAnswer> = REFUSAL,
  note = 'Source note',
) {
  makeTimeSkippable();
  const source = localBrain(crypto.randomUUID(), READY_PREVIEW.projectName, {
    folder: READY_PREVIEW.folder,
  });
  const brainId = parseDeviceBrainId(source.id);
  if (!brainId) throw new Error('Expected the id of a brain on this computer');
  const sourcePath = `/this-device/${source.id}/`;
  const collabOpened = Promise.withResolvers<FakeCollabSocket>();
  const served = servedDocuments();
  const brain = {
    answer: (url: URL) =>
      url.pathname === `/v1/brains/${source.id}`
        ? Response.json({
            kind: 'local',
            id: source.id,
            name: source.name,
            description: '',
            folder: source.folder,
          })
        : undefined,
    WebSocket: brainDocumentSocket(
      note,
      (socket) => {
        if (new URL(socket.url).pathname === '/collab') collabOpened.resolve(socket);
      },
      undefined,
      served,
    ),
  };
  serveBrainToThePage(brain);
  const attemptId = crypto.randomUUID();
  let status: CloudConvertStatus | null = null;
  let uploading: CloudConvertStatus = {
    attemptId,
    stage: 'uploading',
    problem: null,
    message: null,
    progress: null,
    planLimit: null,
    projectUrl: DESTINATION,
    canStop: true,
    canResume: false,
    waiting: [],
  };
  const fail = () => {
    status = { ...uploading, ...ending, canStop: false };
  };
  const convertStatus = vi.fn(async () => status);
  const open = vi
    .fn<() => BrainOpenAnswer | Promise<BrainOpenAnswer>>()
    .mockReturnValueOnce({ kind: 'ready', origin: BRAIN_SERVER })
    .mockImplementation(() => {
      fail();
      return reopen;
    });
  const shell = await openDesktopWindow({
    windowKind: 'main',
    startAddress: sourcePath,
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('brains.list', () => ({ items: [source], nextCursor: null }));
      for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const) {
        endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
      }
    },
    answers: {
      open,
      recentBrains: () => [],
      deleteOpenBrain: async () => ({
        kind: 'refused',
        refusal: { reason: 'busy', message: 'A move of this brain to the Cloud is under way.' },
      }),
    },
    beforeStart() {
      const desktop = window.okDesktop;
      if (!desktop) throw new Error('Expected an installed window bridge');
      Object.assign(desktop.config, { mcpLauncher: 'cloud' });
      Object.assign(desktop.cloud, pickerBridge(READY_PREVIEW.workspaces).cloud, {
        convertStatus,
        convertResume: async () => ({ ok: false, reason: 'unavailable' }),
        convertStart: async () => {
          status = uploading;
          return { ok: true, attemptId };
        },
      });
    },
  });
  await shell.shownAt(sourcePath);
  await expect.element(page.getByTestId('local-project-chip')).toBeVisible();
  const stopServer = async () => {
    const connection = await collabOpened.promise;
    await act(async () => connection.closeFromServer(1006, ''));
  };
  return {
    shell,
    served,
    connection: collabOpened.promise,
    open,
    brainId,
    stopServer,
    finishMove() {
      status = { ...uploading, ...READY, canStop: false };
    },
    async startMove() {
      await page.getByTestId('local-project-chip').click();
      await page.getByTestId('local-project-start-sync').click();
      await expect.element(page.getByTestId('add-to-cloud-review-button')).toBeEnabled();
      await page.getByTestId('add-to-cloud-review-button').click();
      await page.getByRole('button', { name: 'Move to cloud', exact: true }).click();
      await expect.element(page.getByRole('button', { name: 'Stop setup' })).toBeEnabled();
    },
    async retryFromAnotherWindow() {
      status = { ...uploading, stage: 'failed', problem: 'local-busy', canStop: false };
      await advanceTime(CONVERT_STATUS_POLL_MS);
      await expect.element(page.getByTestId('add-to-cloud-failed')).toBeVisible();
      uploading = { ...uploading, attemptId: crypto.randomUUID() };
      status = uploading;
    },
    async refuseReopen() {
      await stopServer();
      await expect
        .element(page.getByText('This brain is moving to the cloud', { exact: true }))
        .toBeInTheDocument();
      expect(shell.bridge.requests.open.map((request) => request.brainId)).toEqual([
        source.id,
        source.id,
      ]);
      expect(getShownBrain()).toBeNull();
      expect(shell.router.state.resolvedLocation?.pathname).toBe(sourcePath);
    },
    async goHome() {
      await page.getByTestId('add-to-cloud-hide').click();
      fail();
      shell.bridge.sendTarget({ kind: 'home', place: { host: 'device' } });
      await shell.shownAt('/this-device/');
    },
    async settleStatusReads() {
      await act(async () => {
        await Promise.all(convertStatus.mock.results.map((result) => result.value));
      });
    },
  };
}

function holdTyping(brainId: string, hold: boolean) {
  const detail: { brainId: string; hold: boolean; saved?: Promise<string> } = { brainId, hold };
  window.dispatchEvent(new CustomEvent(HOLD_TYPING_FOR_MOVE, { detail }));
  return detail.saved;
}

async function openNoteIn(view: 'Page' | 'Markdown') {
  await page.getByRole('link', { name: /^note Edited/ }).click();
  await expect.element(page.getByText('Source note', { exact: true })).toBeVisible();
  if (view === 'Page') return page.getByText(/^Source note/);
  const priorMode = readInitialMode();
  onTestFinished(() => persistMode(priorMode));
  await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
  return page.getByRole('textbox', { name: 'Markdown source' });
}

test.each(['Page', 'Markdown'] as const)(
  '%s takes no more keys while a move stops the local server, and takes them again when the move ends early',
  async (view) => {
    const { brainId } = await sourceWindow();
    const text = await openNoteIn(view);
    await text.click();
    await userEvent.keyboard('{ControlOrMeta>}{Home}{/ControlOrMeta}{End}A');
    expect(text.element().textContent).toBe('Source noteA');

    const saved = holdTyping(brainId, true);
    await userEvent.keyboard('B');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(text.element().textContent).toBe('Source noteA');
    await expect(saved).resolves.toBe('saved');

    holdTyping(brainId, false);
    await text.click();
    await userEvent.keyboard('{End}C');
    expect(text.element().textContent).toBe('Source noteAC');
  },
);

test('Replace changes nothing on a page that is held for a move', async () => {
  const { brainId } = await sourceWindow();
  const text = await openNoteIn('Page');
  await text.click();
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  const bar = page.getByTestId('find-replace-bar');
  await bar.getByRole('textbox', { name: 'Find', exact: true }).fill('note');
  await bar.getByRole('button', { name: 'Show replace', exact: true }).click();
  await bar.getByRole('textbox', { name: 'Replace', exact: true }).fill('page');
  const replaceAll = bar.getByRole('button', { name: 'Replace all matches', exact: true });

  await expect(holdTyping(brainId, true)).resolves.toBe('saved');
  await replaceAll.click();
  expect(text.element().textContent).toBe('Source note');

  holdTyping(brainId, false);
  await replaceAll.click();
  await expect.element(page.getByText('Source page', { exact: true })).toBeVisible();
});

test('a page that works keeps a property still being entered when a move of its brain has ended', async () => {
  const { brainId } = await sourceWindow();
  await openNoteIn('Page');
  await page.getByRole('button', { name: 'Add properties' }).click();
  const name = page.getByRole('textbox', { name: 'New property name', exact: true });
  await name.fill('status');

  await act(async () => {
    window.dispatchEvent(new CustomEvent(MOVE_TO_CLOUD_ENDED, { detail: { brainId } }));
  });

  await expect.element(name).toHaveValue('status');
});

const sourceOnServer = ({ served }: Awaited<ReturnType<typeof sourceWindow>>) =>
  [...served.documents.values()].map((document) => document.getText('source').toString()).join();

test('a property value still being typed is saved before the page stops taking keys', async () => {
  const source = await sourceWindow(undefined, undefined, '---\nstatus: Alpha\n---\n\nSource note');
  await openNoteIn('Page');
  const value = page.getByRole('textbox', { name: 'status value' });
  await value.click();
  await userEvent.keyboard('{End}Beta');
  expect(sourceOnServer(source)).toContain('status: Alpha\n');

  await expect(holdTyping(source.brainId, true)).resolves.toBe('saved');
  expect(sourceOnServer(source)).toContain('status: AlphaBeta\n');

  holdTyping(source.brainId, false);
  await expect.element(value).toHaveValue('AlphaBeta');
});

test('a diagram label still being typed is saved before the page stops taking keys', async () => {
  const source = await sourceWindow(
    undefined,
    undefined,
    'Source note\n\n```mermaid\nflowchart LR\nA[Harbor] --> B[Road]\n```',
  );
  await openNoteIn('Page');
  const label = page.getByText('Harbor', { exact: true });
  await expect.element(label).toBeVisible();
  await label.dblClick();
  await expect
    .poll(() => document.activeElement?.closest('.ok-mermaid-svg [contenteditable="true"]'))
    .toBeTruthy();
  const blocksOnServer = () =>
    [...source.served.documents.values()]
      .flatMap((document) => document.getXmlFragment('default').toArray())
      .map((block) => block instanceof Y.XmlElement && block.getAttributes());
  const labeled = (name: string) =>
    expect.objectContaining({ props: { chart: `flowchart LR\nA[${name}] --> B[Road]` } });
  vi.setTimerTickMode('manual');
  await userEvent.keyboard('Pier');
  expect(blocksOnServer()).toContainEqual(labeled('Harbor'));

  const saved = holdTyping(source.brainId, true);
  vi.setTimerTickMode('interval');
  await expect(saved).resolves.toBe('saved');
  expect(blocksOnServer()).toContainEqual(labeled('Pier'));
});

async function noteWithUnconfirmedLetters() {
  const source = await sourceWindow();
  const text = await openNoteIn('Page');
  await text.click();
  const connection = await source.connection;
  const lateAnswers: Parameters<typeof connection.receive>[0][] = [];
  const receive = vi.spyOn(connection, 'receive').mockImplementation((answer) => {
    lateAnswers.push(answer);
  });
  await userEvent.keyboard('{End}A');
  await page.getByRole('button', { name: 'Add properties' }).click();
  return {
    source,
    confirmLetters() {
      receive.mockRestore();
      for (const answer of lateAnswers) connection.receive(answer);
    },
  };
}

test('a first property that waits for earlier letters is saved with them', async () => {
  const { source, confirmLetters } = await noteWithUnconfirmedLetters();
  await page.getByRole('textbox', { name: 'New property name', exact: true }).fill('status');
  await page
    .getByTestId('add-property-row')
    .getByRole('textbox', { name: 'status value', exact: true })
    .fill('Alpha');
  await page.getByTestId('add-property-commit').click();
  await expect.element(page.getByTestId('add-property-notice')).toBeVisible();

  const saved = holdTyping(source.brainId, true);
  confirmLetters();

  await expect(saved).resolves.toBe('saved');
  expect(sourceOnServer(source)).toContain('status: Alpha');
});

test('a first tag still being typed is saved with the letters before it', async () => {
  const { source, confirmLetters } = await noteWithUnconfirmedLetters();
  await page.getByRole('textbox', { name: 'tags value', exact: true }).click();
  await userEvent.keyboard('harbor');

  const saved = holdTyping(source.brainId, true);
  confirmLetters();

  await expect(saved).resolves.toBe('saved');
  expect(sourceOnServer(source)).toContain('harbor');
});

test('a letter that the local server has not confirmed does not count as saved', async () => {
  const { brainId, served } = await sourceWindow();
  const text = await openNoteIn('Page');
  await text.click();
  served.receivesTyping = false;
  await userEvent.keyboard('{End}A');

  const saved = holdTyping(brainId, true);
  await advanceTime(10_000);

  await expect(saved).resolves.toBe('unsaved');
});

test('the page takes keys again in the brain that comes back after a stopped move', async () => {
  const source = await sourceWindow();
  await expect(holdTyping(source.brainId, true)).resolves.toBe('saved');
  await source.refuseReopen();
  source.open.mockReturnValueOnce({ kind: 'ready', origin: BRAIN_SERVER });
  source.shell.bridge.sendTarget({
    kind: 'brain',
    brain: { host: 'device', brainId: source.brainId },
    reopenAfterMove: true,
  });

  const text = await openNoteIn('Page');
  await text.click();
  await userEvent.keyboard('{End}A');
  expect(text.element().textContent).toBe('Source noteA');
});

test('shows the failure reason and retry action when the move has already failed as the local brain leaves the window', async () => {
  const source = await sourceWindow();
  await source.startMove();
  await source.refuseReopen();
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain("Setup didn't finish");
  expect(dialog.textContent).toContain('Another import attempt is in progress.');
  expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(within(dialog).getByTestId('add-to-cloud-close')).toBeEnabled();
});

test('the source window keeps its moving page when its first arrival read finds a sealed move that needs attention', async () => {
  const source = await sourceWindow({
    stage: 'needs-attention',
    problem: 'local-busy',
    message: 'The brain folder is locked by another process.',
  });
  await source.startMove();
  await source.refuseReopen();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect.poll(() => location.pathname).toBe('/this-device/');
});

test('going Home from the source leaves Home usable when the same move has failed', async () => {
  const source = await sourceWindow();
  await source.startMove();
  await source.goHome();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('going Home from the source leaves Home usable when the same move stops after the cloud brain is sealed', async () => {
  const source = await sourceWindow({
    stage: 'needs-attention',
    problem: 'local-busy',
    message: 'The brain folder is locked by another process.',
  });
  await source.startMove();
  await source.goHome();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a second window on the source can use the refused-open page when the move it did not start fails', async () => {
  const other = await sourceWindow();
  await other.refuseReopen();
  await other.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect.poll(() => location.pathname).toBe('/this-device/');
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('the window that started an earlier move stays on the refused-open page when another window retries the same destination', async () => {
  const source = await sourceWindow();
  await source.startMove();
  await source.retryFromAnotherWindow();
  await source.refuseReopen();
  await source.settleStatusReads();
  expect(screen.queryByRole('dialog')).toBeNull();
  await page.getByRole('button', { name: 'Go to Home' }).click();
  await expect.poll(() => location.pathname).toBe('/this-device/');
});

test.each(['already ready', 'poll', 'resume'] as const)(
  'Open in cloud opens the finished brain in the source window (%s)',
  async (when) => {
    const source = await sourceWindow(
      when === 'already ready'
        ? READY
        : when === 'poll'
          ? { stage: 'uploading', problem: null, message: null }
          : { stage: 'needs-attention', problem: 'unexpected', message: null, canResume: true },
    );
    await source.startMove();
    await source.stopServer();
    if (when !== 'already ready') {
      const resume = page.getByTestId('add-to-cloud-resume');
      await expect
        .element(when === 'resume' ? resume : page.getByTestId('add-to-cloud-hide'))
        .toBeVisible();
      source.finishMove();
      if (when === 'resume') await resume.click();
      else await advanceTime(CONVERT_STATUS_POLL_MS);
      await expect.element(page.getByTestId('add-to-cloud-ready')).toBeVisible();
      await page.getByTestId('add-to-cloud-close').click();
    }
    await expect
      .element(page.getByText('This brain moved to the cloud', { exact: true }), { timeout: 5000 })
      .toBeVisible();
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    serveMovedBrain(source.shell);
    await page.getByRole('link', { name: 'Open in cloud' }).click();
    await source.shell.shownAt('/acme/notes/');
  },
);

async function movedBrainPage(windowKind: 'main' | 'note', projectUrl: string) {
  const shell = await openDesktopWindow({
    windowKind,
    startAddress: `/this-device/${crypto.randomUUID()}/#/note.md`,
    prepare: signedOutThisComputer,
    answers: {
      open: () => ({
        kind: 'failed',
        failure: { kind: 'moved-to-cloud', conversion: { state: 'converted', projectUrl } },
      }),
    },
  });
  return { shell, link: page.getByRole('link', { name: 'Open in cloud' }) };
}

function movedBrainOn(server: string) {
  return { kind: 'brain', brain: { host: 'cloud', server, brainId: BRAIN_ID } };
}

test.each([DESKTOP_CLOUD_SERVER, 'https://other-cloud.example'])(
  'Open in cloud in a note window asks for a window of its own on the saved server (%s)',
  async (server) => {
    const { shell, link } = await movedBrainPage('note', cloudBrainBaseUrl(server, BRAIN_ID));
    await link.click();
    expect(shell.bridge.requests.openWindow).toEqual([movedBrainOn(server)]);
    await expect.element(link).toBeVisible();
  },
);

test('Open in cloud in a main window opens a new window on Cmd or middle click and shows sign-in on a plain click when signed out', async () => {
  const { shell, link } = await movedBrainPage('main', DESTINATION);
  const target = movedBrainOn(DESKTOP_CLOUD_SERVER);
  await link.click({ modifiers: ['Meta'] });
  expect(shell.bridge.requests.openWindow).toEqual([target]);
  await link.click({ button: 'middle' });
  expect(shell.bridge.requests.openWindow).toEqual([target, target]);
  await expect.element(link).toBeVisible();
  await link.click();
  await expect.element(page.getByRole('heading', { name: "You're signed out" })).toBeVisible();
  expect(shell.bridge.requests.openWindow).toEqual([target, target]);
});

function serveMovedBrain(shell: OpenedDesktopWindow) {
  const [workspace] = READY_PREVIEW.workspaces;
  const record = {
    ...cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: workspace.workspaceId, alias: 'notes' }),
    workspaceAlias: workspace.alias,
    workspaceName: workspace.name,
  };
  answerAsAnEmptyCloudBrain(shell.endpoint);
  for (const operation of [
    'workspaces.get',
    'brains.site.pages.list',
    'brains.members.list',
  ] as const)
    shell.endpoint.answerCloud(operation, () => shell.endpoint.stateAnswer('cloud_unreachable'));
  shell.endpoint.answerCloud('brains.server.get', () => ({
    ...BRAIN_SERVER_FACTS,
    protocolVersion: PROTOCOL_VERSION,
  }));
  shell.endpoint.answerCloud('brains.get', (request) =>
    new URL(request.url).pathname === `/v1/brains/${BRAIN_ID}`
      ? Response.json({ ...record, url: 'https://cloud.example/acme/notes/' })
      : new Response(null, { status: 404 }),
  );
  shell.endpoint.answerCloud('workspaces.brains.get', () => record);
  shell.endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
  shell.endpoint.answerCloud('me.brains.markOpened', () => ({
    brainId: BRAIN_ID,
    lastOpenedAt: '2026-12-04T12:00:00Z',
  }));
  shell.endpoint.answerCloud('workspaces.brains.list', () => ({
    items: [record],
    nextCursor: null,
  }));
}

async function startNoteMove(source: Awaited<ReturnType<typeof sourceWindow>>) {
  serveMovedBrain(source.shell);
  await page.getByRole('link', { name: /^note Edited/ }).click();
  await expect.element(page.getByText('Source note', { exact: true })).toBeVisible();
  await source.startMove();
}

function sendCloudTarget(shell: OpenedDesktopWindow) {
  shell.bridge.sendTarget({
    kind: 'brain',
    reopenAfterMove: true,
    brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: BRAIN_ID },
  });
}

async function expectCloudArrival(shell: OpenedDesktopWindow) {
  await expect
    .poll(() => shell.router.state.resolvedLocation?.pathname, { timeout: 10000 })
    .toBe('/acme/notes/');
  await expect.element(page.getByTestId('add-to-cloud-ready')).toBeVisible();
  expect(getShownBrain()?.kind).toBe('cloud');
}

test('the cloud brain opens even when Settings still shows a refused delete', async () => {
  const source = await sourceWindow(READY);
  const { shell } = source;
  await startNoteMove(source);
  await page.getByTestId('add-to-cloud-hide').click();
  await openBrainSettingsSection(shell.router, 'general');
  await page
    .getByRole('region', { name: 'Danger zone' })
    .getByRole('button', { name: 'Delete brain' })
    .click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('textbox').fill(READY_PREVIEW.projectName);
  await dialog.getByRole('button', { name: 'Delete brain' }).click();
  await expect.element(dialog.getByText(/This brain is busy with other work/)).toBeVisible();
  await source.stopServer();
  source.finishMove();
  sendCloudTarget(shell);
  await expectCloudArrival(shell);
  expect(shell.bridge.requests.deleteOpenBrain).toHaveLength(1);
});

test.each(['before', 'after'] as const)(
  'opens the moved brain when Cloud arrives %s the local reopen answer',
  async (when) => {
    const reopen = Promise.withResolvers<BrainOpenAnswer>();
    const source = await sourceWindow(READY, reopen.promise);
    const { shell } = source;
    await startNoteMove(source);
    const name = clientPersistenceDbName({
      storageScope: brainStorageScope(),
      branch: UNKNOWN_BRANCH_SENTINEL,
      documentPath: 'note.md',
    });
    if (!name) throw new Error('Expected a local document cache');
    await expect.poll(() => storedDatabaseExists(name), { timeout: 5000 }).toBe(true);
    const handle = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = openStoredDatabase(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    onTestFinished(() => handle.close());
    const clearing = new Promise<void>((resolve) => {
      handle.onversionchange = () => resolve();
    });
    await source.stopServer();
    await expect.poll(() => shell.bridge.requests.open.length).toBe(2);
    if (when === 'after') {
      reopen.resolve(REFUSAL);
      await clearing;
    }
    const info = vi.spyOn(console, 'info');
    onTestFinished(() => info.mockRestore());
    sendCloudTarget(shell);
    await expect
      .poll(() => info.mock.calls, { timeout: 5000 })
      .toContainEqual([expect.stringContaining('[cloud-arrival] shown')]);
    if (when === 'before') {
      reopen.resolve(REFUSAL);
      await clearing;
    }
    expect(getShownBrain()?.kind).toBe('local');
    handle.close();
    await expectCloudArrival(shell);
  },
);
