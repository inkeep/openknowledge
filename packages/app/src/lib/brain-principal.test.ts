import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installShellClients, showSignedInAccount } from '@/cloud-web/shell-data';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  getBrowserBrainPrincipal,
  getBrowserBrainPrincipalReply,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from './brain-capabilities';
import {
  readCloudBrainPrincipal,
  readLocalBrainPrincipal,
  refreshBrowserBrainAccess,
} from './brain-principal';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from './brain-role-principal.test-helper';
import { enterLoneFile, getBrainScope, switchBrainScope } from './brain-scope';
import { queryClient } from './data/query-client';
import { resetPageAccountForTests } from './page-account';

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_BRAIN_ID = '22222222-3333-4444-8555-666666666666';
const BRAIN_PATH = '/acme/notes';
const PERSON = 'principal-reader';
const EDITABLE = { canEdit: true, canComment: true };
const VIEW_ONLY = { canEdit: false, canComment: false };

function openPage(page: { okDesktop?: object } = {}): void {
  const location = new URL(`${BRAIN_PATH}/`, 'https://cloud.test');
  vi.stubGlobal('window', Object.assign(new EventTarget(), { Event, location, ...page }));
}

function openBrainWithNothingBound(): void {
  switchBrainScope({ brainPath: BRAIN_PATH });
  setBrowserBrainId(BRAIN_ID);
}

beforeEach(() => {
  openPage();
  openBrainWithNothingBound();
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', PERSON));
  setBrowserBrainEntryAccess(EDITABLE);
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  queryClient.clear();
  resetPageAccountForTests();
});

type BrainReply = Omit<ReturnType<typeof brainAnswerFor>, 'status'> & { readonly status: string };

function answerReads(brain: () => BrainReply | Promise<BrainReply>, account: Principal) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const { href } = new URL(input instanceof Request ? input.url : String(input));
    asked.push(href);
    if (href === 'https://cloud.test/v1/me') return Response.json(accountAnswerFor(account));
    if (href === `https://cloud.test/v1/brains/${BRAIN_ID}`) return Response.json(await brain());
    throw new Error(`Unexpected request to ${href}`);
  });
  return asked;
}

function brainReadReplies() {
  const pending: Array<(access: Principal) => void> = [];
  const asked = answerReads(
    async () => {
      const { promise, resolve } = Promise.withResolvers<Principal>();
      pending.push(resolve);
      return brainAnswerFor(BRAIN_ID, await promise);
    },
    brainPrincipalFor('editor', PERSON),
  );
  return {
    asked,
    async answer(index: number, access: Principal) {
      await vi.waitFor(() => expect(pending[index]).toBeDefined());
      pending[index]?.(access);
    },
  };
}

test('on the web, an edit-access refresh reads the brain at the account root, so an editor whose workspace went read-only is view-only while the control plane still allows editing', async () => {
  const replies = brainReadReplies();
  expect(getBrowserBrainAccess()).toEqual(EDITABLE);

  const refreshed = refreshBrowserBrainAccess();
  await replies.answer(0, brainPrincipalInReadOnlyWorkspace('editor', PERSON));

  expect(await refreshed).toEqual(VIEW_ONLY);
  expect(replies.asked).toEqual([`https://cloud.test/v1/brains/${BRAIN_ID}`]);
  expect(getBrowserBrainAccess()).toEqual(VIEW_ONLY);
  expect(getBrowserBrainPrincipal()?.id).toBe(PERSON);
  expect(getBrowserBrainPrincipalReply()).toMatchObject({
    capabilities: { edit: { allowed: false, reasons: ['workspace_read_only'] } },
  });
});

test('the newest refresh decides when an older read answers last, and both callers get its answer', async () => {
  const replies = brainReadReplies();

  const older = refreshBrowserBrainAccess();
  const newer = refreshBrowserBrainAccess();
  await replies.answer(1, brainPrincipalFor('editor', PERSON));
  expect(await newer).toEqual(EDITABLE);
  await replies.answer(0, brainPrincipalInReadOnlyWorkspace('editor', PERSON));

  expect(await older).toEqual(EDITABLE);
  expect(getBrowserBrainAccess()).toEqual(EDITABLE);
});

test('a read that answers after a switch to another brain leaves the new brain without that answer', async () => {
  const replies = brainReadReplies();

  const refreshed = refreshBrowserBrainAccess();
  await vi.waitFor(() => expect(replies.asked).toHaveLength(1));
  switchBrainScope({ ...getBrainScope() });
  setBrowserBrainId(OTHER_BRAIN_ID);
  await replies.answer(0, brainPrincipalInReadOnlyWorkspace('editor', PERSON));
  await refreshed;

  expect(getBrowserBrainPrincipal()).toBeNull();
});

test('opening a brain takes who you are from the account the shell already holds and reads only the brain', async () => {
  const held = brainPrincipalFor('editor', 'held-account');
  const asked = answerReads(() => brainAnswerFor(BRAIN_ID, held), held);
  openBrainWithNothingBound();
  installShellClients();
  showSignedInAccount(accountAnswerFor(held));

  const principal = await readCloudBrainPrincipal();

  expect(asked).toEqual([`https://cloud.test/v1/brains/${BRAIN_ID}`]);
  expect(principal).toMatchObject({
    id: 'held-account',
    displayName: held.displayName,
    source: 'authenticated',
    capabilities: held.capabilities,
  });
});

test('opening a brain with no account held reads the account beside the brain', async () => {
  const person = brainPrincipalFor('viewer', 'unheld-account');
  const asked = answerReads(() => brainAnswerFor(BRAIN_ID, person), person);
  openBrainWithNothingBound();

  const principal = await readCloudBrainPrincipal();

  expect(asked.toSorted()).toEqual([
    `https://cloud.test/v1/brains/${BRAIN_ID}`,
    'https://cloud.test/v1/me',
  ]);
  expect(principal).toMatchObject({ id: 'unheld-account', capabilities: person.capabilities });
});

test.each([
  ['still being set up', { status: 'pending', ...brainCapabilities({ kind: 'setting_up' }) }],
  ['reopening', { status: 'reopening', ...brainCapabilities({ kind: 'reopening' }) }],
  [
    'whose creation failed',
    { status: 'failed', ...brainCapabilities({ kind: 'creation_failed' }) },
  ],
  [
    'suspended',
    {
      status: 'suspended',
      ...brainCapabilities({
        kind: 'role',
        standing: 'member',
        role: 'viewer',
        workspaceReadOnly: false,
      }),
    },
  ],
])(
  'a brain %s opens as nobody, and a refresh that reads it keeps the access already given',
  async (_state, unready) => {
    const person = brainPrincipalFor('editor', PERSON);
    answerReads(() => ({ ...brainAnswerFor(BRAIN_ID, person), ...unready }), person);

    expect(await refreshBrowserBrainAccess()).toEqual(EDITABLE);
    openBrainWithNothingBound();
    setBrowserBrainId(null);
    setBrowserBrainId(BRAIN_ID);

    expect(await readCloudBrainPrincipal()).toBeNull();
  },
);

test('a desktop file reads identity from its own server without account cookies', async () => {
  openPage({ okDesktop: { config: {} } });
  const server = 'http://127.0.0.1:45123';
  const path = '/fixture/note.md';
  enterLoneFile(
    { origin: server, documentName: 'note', fileName: 'note.md', path },
    await loneFileDigest(path),
  );
  const requested: { url: string; credentials: RequestCredentials | undefined }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push({ url: String(input), credentials: init?.credentials });
    return Response.json({
      localIdentity: {
        id: 'file-person',
        displayName: 'File person',
        displayEmail: '',
        source: 'synthesized',
      },
    });
  });
  expect(await readLocalBrainPrincipal()).toMatchObject({ id: 'file-person' });
  expect(requested).toEqual([{ url: `${server}/v1/brains/local/bootstrap`, credentials: 'omit' }]);
});
