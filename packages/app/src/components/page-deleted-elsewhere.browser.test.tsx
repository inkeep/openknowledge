import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BRAIN_SERVER } from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { connectBrainApi } from '@/lib/brain-api-support';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { pathDeleteForGood, pathTrash } from '@/lib/data/brain-actions';
import { queryClient } from '@/lib/data/query-client';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { sendFileDelete } from '@/lib/keyed-file-change';
import { KEYED_FILE_CHANGE_TIMING } from '@/lib/keyed-file-change-timing';
import { isNoticeActive, toastId } from '@/lib/toast';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import {
  noticeTitlesUntilNow,
  recordNoticeAttachments,
  shownNotices,
} from './ui/base-toast.test-helper';

const MESSAGE = 'Closed gone.md because it was deleted elsewhere.';
const STORED_COPY_READ_LIMIT_MS = 10_000;

type FilesStandIn = Awaited<ReturnType<typeof openBrainWindow>>['files'];

function deletionOf(files: FilesStandIn): [URL, RequestInit] {
  const id = files.idAt('gone.md');
  return [new URL(`${BRAIN_SERVER}/v1/brains/local/documents/${id}`), { method: 'DELETE' }];
}

async function openTwoPages(options: Pick<BrainWindowOptions, 'answerRequest'> = {}) {
  const { files } = await openBrainWindow({
    ...options,
    viewport: { width: 1600, height: 900 },
    documents: ['stay.md', 'gone.md'],
    documentText: (path) => path,
    threads: [],
  });
  const editor = page.getByRole('textbox', { name: 'Page content', exact: true });
  for (const path of ['stay.md', 'gone.md']) {
    await page.getByRole('treeitem', { name: path, exact: true }).dblClick();
    await expect.element(page.getByRole('button', { name: path, exact: true })).toBeVisible();
  }
  await expect.element(editor).toHaveTextContent('gone.md');
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The open page has no connection');
  const deleteElsewhere = () => {
    files.answer(...deletionOf(files));
    emitProviderEvent(provider, 'authenticationFailed', { reason: 'doc-deleted' });
  };
  return { files, editor, provider, deleteElsewhere };
}

test('a page deleted elsewhere is named until one closes the notice, and what is typed then stays out of the page that takes its place', async () => {
  const { editor, deleteElsewhere } = await openTwoPages();
  await page.getByRole('button', { name: 'stay.md', exact: true }).click();
  await expect.element(editor).toHaveTextContent('stay.md');
  await editor.click();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  await page.getByRole('button', { name: 'gone.md', exact: true }).click();
  await expect.element(editor).toHaveTextContent('gone.md');
  await editor.click();
  deleteElsewhere();

  await expect.element(editor).toHaveTextContent('stay.md');
  await expect.poll(shownNotices).toEqual([{ title: MESSAGE, type: 'info', description: null }]);
  expect(isNoticeActive(toastId('closed-elsewhere:gone.md'), 'until-closed')).toBe(true);
  expect(document.activeElement?.closest('[data-editor-region]')).toBeNull();
  await userEvent.keyboard('Next');
  expect(editor.element().textContent).toBe('stay.md');
});

test('the message stays when one goes to another brain', async () => {
  const { deleteElsewhere } = await openTwoPages();
  deleteElsewhere();
  await expect.poll(shownNotices).toHaveLength(1);
  act(() => switchBrainScope(getBrainScope()));
  expect(shownNotices()).toHaveLength(1);
});

test('a file list without the page that arrives before its copy is cleared still leaves one message', async () => {
  const { editor, deleteElsewhere } = await openTwoPages();
  expect(currentDocumentIndex().listedPath('gone.md')).toBeDefined();
  const persistence = await vi.waitFor(
    () => {
      const opened = window.__providerPool?.peek('gone.md');
      if (opened?.kind !== 'active' || opened.persistence === null)
        throw new Error('The open page keeps no copy on this device');
      return opened.persistence;
    },
    { timeout: STORED_COPY_READ_LIMIT_MS },
  );
  const listed = Promise.withResolvers<void>();
  onTestFinished(() => listed.resolve());
  const clear = persistence.clearData.bind(persistence);
  const clearing = vi
    .spyOn(persistence, 'clearData')
    .mockImplementation((...input) => listed.promise.then(() => clear(...input)));
  const notices = recordNoticeAttachments();
  await editor.click();
  deleteElsewhere();
  await expect.poll(() => clearing.mock.calls.length).toBe(1);
  act(() => emitDocumentsChanged(['files']));
  await expect.poll(() => currentDocumentIndex().listedPath('gone.md')).toBeUndefined();
  await act(async () => {});
  expect(clearing).toHaveBeenCalledOnce();
  listed.resolve();
  await clearing.mock.results[0]?.value;

  await expect.element(editor).toHaveTextContent('stay.md');
  await expect.poll(notices).toEqual([MESSAGE]);
});

test.each([
  { action: 'Trash', send: pathTrash.send, answer: 'arrives' },
  { action: 'permanent delete', send: pathDeleteForGood.send, answer: 'arrives' },
  { action: 'Trash', send: pathTrash.send, answer: 'is lost' },
])(
  'after $action in Storage whose answer $answer, the server closing the page adds no notice',
  async ({ send, answer }) => {
    const { files, editor, provider } = await openTwoPages({
      answerRequest: (url, init, files) => {
        if (init.method !== 'DELETE' || answer === 'arrives') return undefined;
        files.answer(url, init);
        throw new TypeError('Failed to fetch');
      },
    });
    const path = 'gone.md';
    const id = files.idAt(path);
    if (!id) throw new Error('Expected the open page to have an ID');
    const { api, brainId } = await connectBrainApi('except-outputs');
    const sent = send(
      { accountApi: api, brainApi: () => api },
      {
        layer: 'project',
        accountId: 'owner',
        workspaceId: 'workspace',
        brainId,
        brainPath: '/team/notes',
      },
      { kind: 'file', id, path },
      queryClient,
    );
    if (answer === 'arrives') await sent;
    else await expect(sent).rejects.toThrow();
    expect(files.idAt(path)).toBeUndefined();
    emitProviderEvent(provider, 'authenticationFailed', { reason: 'doc-deleted' });
    await expect.element(editor).toHaveTextContent('stay.md');
    expect(await noticeTitlesUntilNow()).toEqual([]);
  },
);

test('after a delete in Files whose lost answer is sent again and finds the page gone, the server closing the page adds no notice', async () => {
  const answered: (number | 'lost')[] = [];
  const { files, editor, provider } = await openTwoPages({
    answerRequest: (url, init, files) => {
      if (init.method !== 'DELETE') return undefined;
      const answer = files.answer(url, init);
      if (answered.length === 0) {
        answered.push('lost');
        throw new TypeError('Failed to fetch');
      }
      if (answer === undefined) throw new Error(`No answer for ${url.pathname}`);
      answered.push(answer.status);
      return answer;
    },
  });
  const path = 'gone.md';
  const id = files.idAt(path);
  if (!id) throw new Error('Expected the open page to have an ID');
  const outcome = await sendFileDelete(
    { item: { kind: 'file', id, path } },
    {},
    { ...KEYED_FILE_CHANGE_TIMING, wait: async () => true },
  );
  expect(outcome).toMatchObject({ ok: false, unconfirmed: true });
  expect(answered).toEqual(['lost', 404]);
  emitProviderEvent(provider, 'authenticationFailed', { reason: 'doc-deleted' });
  await expect.element(editor).toHaveTextContent('stay.md');
  expect(await noticeTitlesUntilNow()).toEqual([]);
});
