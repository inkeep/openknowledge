import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { writeAccountBoundCopy } from '@/editor/account-bound-copy-io';
import { clientPersistenceDbName, UNKNOWN_BRANCH_SENTINEL } from '@/editor/client-persistence';
import {
  beginPendingDraftDiscard,
  beginPendingDraftMove,
  notePendingDraftCopied,
  PendingDraftCopyKeptError,
  withPendingDrafts,
} from '@/editor/pending-draft-moves';
import { cloudBrainScope } from '@/editor/stored-names.test-helper';
import { messageContent } from '@/lib/named-message';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  bindPendingBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from './brain-capabilities';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { createPageRequest } from './create-page-request';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { __resetDocumentListInflightForTests, fetchDocumentListShared } from './documents-fetch';
import { presentPendingBrain } from './pending-brain-presentation';
import { pagesMadeDuringSetup, recordAcceptedBrain } from './pending-brain-record';
import {
  deletePendingDraftPath,
  type PendingDraftDeletion,
  type PendingDraftRename,
  renamePendingDraftPath,
} from './pending-draft-file-ops';

const accountId = 'creator';
const brainId = '11111111-2222-4333-8444-666666666666';
const scope = { accountId, storageScope: cloudBrainScope(accountId, brainId, location.origin) };
const branch = UNKNOWN_BRANCH_SENTINEL;

function copyName(documentPath: string): string {
  return (
    clientPersistenceDbName({ ...scope, branch, documentPath }) ??
    expect.unreachable('a Cloud brain names its copies')
  );
}

async function keepDraft(documentPath: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  await writeAccountBoundCopy({ ...scope, branch, documentPath }, state);
}

const succeeds = async () => {};

function renameFile(
  fromPath: string,
  toPath: string,
  move: Parameters<typeof renamePendingDraftPath>[2] = succeeds,
) {
  return renamePendingDraftPath(brainId, { kind: 'file', fromPath, toPath }, move);
}

function deleteFile(
  path: string,
  discard: Parameters<typeof deletePendingDraftPath>[2] = succeeds,
) {
  return deletePendingDraftPath(brainId, { kind: 'file', path }, discard);
}

function refusalOf(result: PendingDraftRename | PendingDraftDeletion): string {
  if (result.kind !== 'refused') throw new Error(`expected a refusal, got ${result.kind}`);
  return renderedMessageText(messageContent(result.message));
}

const nameIsTaken = {
  ok: false,
  error: { kind: 'http', status: 409, title: 'Something with that name already exists.' },
};

async function listedNames() {
  const { entries } = await fetchDocumentListShared({ fresh: true });
  return entries.map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.kind));
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: parseCloudServer(location.origin) ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
  onTestFinished(enterCloudWebPage());
  switchBrainScope({ brainPath: '/team/drafts' });
  __resetDocumentListInflightForTests();
  setBrowserBrainId(brainId);
  bindPendingBrainPrincipal({
    id: accountId,
    displayName: 'Creator',
    displayEmail: 'creator@example.test',
    display_name: 'Creator',
    display_email: 'creator@example.test',
    source: 'authenticated',
    createdAt: '2026-11-15T00:00:00.000Z',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  recordAcceptedBrain(accountId, {
    brainId,
    workspaceId: 'workspace',
    workspaceAlias: 'team',
    alias: 'drafts',
    name: 'Drafts',
    description: '',
    createdAt: Date.now(),
    audience: 'team',
  });
  presentPendingBrain(brainId);
});

afterEach(async () => {
  presentPendingBrain(null);
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  window.localStorage.clear();
  await Promise.all(
    ['untitled.md', 'ideas.md', 'notes.md'].map(
      (documentPath) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(copyName(documentPath));
          request.onsuccess = () => resolve();
          request.onerror = () => resolve();
        }),
    ),
  );
});

test('a draft renamed while its Brain is set up is listed only under its new name', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(await renameFile('untitled.md', 'ideas.md')).toEqual({
    kind: 'renamed',
    renamed: [{ fromPath: 'untitled.md', toPath: 'ideas.md' }],
  });
  expect(await listedNames()).toEqual(['ideas.md']);
});

test('a draft can change only the letter case of its own name', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(await renameFile('untitled.md', 'Untitled.md')).toEqual({
    kind: 'renamed',
    renamed: [{ fromPath: 'untitled.md', toPath: 'Untitled.md' }],
  });
  expect(await listedNames()).toEqual(['Untitled.md']);
});

test.each([
  ['CON.md', "CON.md can't be used as a file name."],
  ['__skill__/global/ideas.md', 'That name is reserved. Choose another.'],
  ['notes/ideas.md', 'Move to a folder. Available when setup finishes.'],
  ['ideas.mdx', 'Change file type. Available when setup finishes.'],
  ['Plan.md', 'Plan.md clashes with plan.md, whose name differs only by letter case or accents.'],
])('renaming a draft to %s is refused, and the draft keeps its name', async (toPath, reason) => {
  await createPageRequest({ path: 'untitled.md' });
  await createPageRequest({ path: 'plan.md' });
  const move = vi.fn(succeeds);

  expect(refusalOf(await renameFile('untitled.md', toPath, move))).toBe(reason);
  expect(move).not.toHaveBeenCalled();
  expect(await listedNames()).toEqual(['plan.md', 'untitled.md']);
});

test('only a page kept on this device can be renamed or deleted while its Brain is set up, and a folder waits', async () => {
  await createPageRequest({ path: 'untitled.md' });
  const change = vi.fn(succeeds);

  expect(refusalOf(await renameFile('elsewhere.md', 'ideas.md', change))).toBe(
    'Failed to rename path',
  );
  expect(refusalOf(await deleteFile('elsewhere.md', change))).toBe('Failed to delete path');
  const waits = { kind: 'refused', message: 'Available when setup finishes.' };
  expect(
    await renamePendingDraftPath(
      brainId,
      { kind: 'folder', fromPath: 'notes', toPath: 'ideas' },
      change,
    ),
  ).toEqual(waits);
  expect(await deletePendingDraftPath(brainId, { kind: 'folder', path: 'notes' }, change)).toEqual(
    waits,
  );
  expect(change).not.toHaveBeenCalled();
  expect(await listedNames()).toEqual(['untitled.md']);
});

test('once setup has finished, a rename and a delete go to the server instead', async () => {
  await createPageRequest({ path: 'untitled.md' });
  presentPendingBrain(null);
  const change = vi.fn(succeeds);

  expect(await renameFile('untitled.md', 'ideas.md', change)).toEqual({ kind: 'setup-finished' });
  expect(await deleteFile('untitled.md', change)).toEqual({ kind: 'setup-finished' });
  expect(change).not.toHaveBeenCalled();
});

test('a deleted draft leaves the page list', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(await deleteFile('untitled.md')).toEqual({
    kind: 'deleted',
    deletedPaths: ['untitled.md'],
  });
  expect(await listedNames()).toEqual([]);
});

const showAnotherBrain = async () => switchBrainScope({ brainPath: '/team/other' });

test('a rename that completes after another brain is shown still renames the page kept for setup', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(await renameFile('untitled.md', 'ideas.md', showAnotherBrain)).toMatchObject({
    kind: 'renamed',
  });
  expect(pagesMadeDuringSetup(accountId, brainId)).toEqual(['ideas.md']);
});

test('a delete that completes after another brain is shown still drops the page kept for setup', async () => {
  await createPageRequest({ path: 'untitled.md' });

  expect(await deleteFile('untitled.md', showAnotherBrain)).toMatchObject({ kind: 'deleted' });
  expect(pagesMadeDuringSetup(accountId, brainId)).toEqual([]);
});

test('a draft whose move fails keeps its old name in the list, and the failure is reported', async () => {
  await createPageRequest({ path: 'untitled.md' });

  const result = await renameFile('untitled.md', 'ideas.md', () =>
    Promise.reject(new Error('the device refused the write')),
  );

  expect(refusalOf(result)).toBe(
    'Couldn’t rename untitled.md. It’s still saved on this device under its old name.',
  );
  expect(await listedNames()).toEqual(['untitled.md']);
});

test('a draft whose discard fails stays listed, and the failure is reported', async () => {
  await createPageRequest({ path: 'untitled.md' });

  const result = await deleteFile('untitled.md', () =>
    Promise.reject(new Error('the device refused the delete')),
  );

  expect(refusalOf(result)).toBe('Couldn’t delete untitled.md. It’s still saved on this device.');
  expect(await listedNames()).toEqual(['untitled.md']);
});

test.each([
  {
    cutOff: 'before its new copy was complete',
    copied: false,
    listed: 'untitled.md',
    held: 'ideas.md',
  },
  {
    cutOff: 'after its new copy was complete',
    copied: true,
    listed: 'ideas.md',
    held: 'untitled.md',
  },
])(
  'a rename cut off $cutOff lists only $listed, and no new page can take $held until it is settled',
  async ({ copied, listed, held }) => {
    const move = { branch, fromDocumentPath: 'untitled.md', toDocumentPath: 'ideas.md' };
    await keepDraft('untitled.md', 'Written before the rename');
    beginPendingDraftMove(scope, move);
    await keepDraft('ideas.md', 'Written before the rename');
    if (copied) notePendingDraftCopied(scope, move);

    expect(await listedNames()).toEqual([listed]);
    expect(await createPageRequest({ path: held })).toEqual(nameIsTaken);
  },
);

test('the name of a deleted draft whose copy is still kept cannot be taken by a new page', async () => {
  await keepDraft('untitled.md', 'Written before the delete');
  beginPendingDraftDiscard(scope, { branch, documentPath: 'untitled.md' });

  expect(await listedNames()).toEqual([]);
  expect(await createPageRequest({ path: 'untitled.md' })).toEqual(nameIsTaken);
});

test('a rename or a delete whose old copy is left behind is done, with a warning', async () => {
  await createPageRequest({ path: 'untitled.md' });

  const result = await renameFile('untitled.md', 'ideas.md', () =>
    Promise.reject(new PendingDraftCopyKeptError('untitled.md', 'ideas.md', new Error('blocked'))),
  );
  expect({
    ...result,
    warning: result.kind === 'renamed' ? renderedMessageText(result.warning) : undefined,
  }).toEqual({
    kind: 'renamed',
    renamed: [{ fromPath: 'untitled.md', toPath: 'ideas.md' }],
    warning:
      'Renamed. The old copy of untitled.md couldn’t be removed from this device yet, so that name stays taken for now.',
  });
  expect(await listedNames()).toEqual(['ideas.md']);

  const deletion = await deleteFile('ideas.md', () =>
    Promise.reject(new PendingDraftCopyKeptError('ideas.md', null, new Error('blocked'))),
  );
  expect({
    ...deletion,
    warning: deletion.kind === 'deleted' ? renderedMessageText(deletion.warning) : undefined,
  }).toEqual({
    kind: 'deleted',
    deletedPaths: ['ideas.md'],
    warning:
      'Deleted. ideas.md won’t reach the brain, but its copy couldn’t be removed from this device yet.',
  });
  expect(await listedNames()).toEqual([]);
});

test('a delete waits for another tab holding the drafts, and does nothing once the brain has changed', async () => {
  await createPageRequest({ path: 'untitled.md' });
  const held = Promise.withResolvers<void>();
  const holding = withPendingDrafts(scope, () => held.promise);
  const discard = vi.fn(succeeds);

  const deleting = deleteFile('untitled.md', discard);
  await expect.poll(async () => (await navigator.locks.query()).pending?.length).toBe(1);
  switchBrainScope(getBrainScope());
  held.resolve();
  await holding;

  expect(refusalOf(await deleting)).toBe('Failed to delete path');
  expect(discard).not.toHaveBeenCalled();
});
