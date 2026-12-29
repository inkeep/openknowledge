import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { offlineWithoutServer } from '@/lib/server-reachability';
import type { BrainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { sentFileDelete } from './file-tree-delete-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';
import { noticeTitlesUntilNow, recordNoticeAttachments } from './ui/base-toast.test-helper';

const FILE_ERROR =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge could not move the file to the trash (EBUSY: resource busy or locked). Delete it again once that error clears.';
const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';

type DeleteAnswer = (trash: () => Response) => Response | Promise<Response>;

const trashed: DeleteAnswer = (trash) => trash();

function refusedByTrash(): Response {
  const envelope = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', FILE_ERROR, undefined, {
    reason: 'storage_error',
    type: 'urn:openknowledge:error:trash-failed',
    committed: false,
  });
  return new Response(envelope.body, envelope);
}

function unconfirmedByGateway(): Response {
  const envelope = publicApiErrorEnvelope('GATEWAY_TIMEOUT', 'Gateway Timeout');
  return new Response(envelope.body, envelope);
}

function neverAnswered(): Response {
  throw new TypeError('Failed to fetch');
}

function held() {
  const answered = Promise.withResolvers<DeleteAnswer>();
  onTestFinished(() => answered.resolve(refusedByTrash));
  const answer: DeleteAnswer = (trash) => answered.promise.then((settled) => settled(trash));
  return { answer, release: answered.resolve };
}

async function openTrashWindow(answerDelete: DeleteAnswer, firstOpening?: Promise<void>) {
  const deletes: string[] = [];
  let listings = 0;
  const heldListing = Promise.withResolvers<void>();
  let listingHold: Promise<void> | undefined;
  let openedFiles: BrainFilesStandIn | undefined;
  const { files } = await openPaneWindow({
    documents: ['source.md', 'other.md', 'notes/Ideas.md'],
    documentOpened: (path) =>
      openedFiles !== undefined && openedFiles.idAt(path) === undefined
        ? Promise.withResolvers<void>().promise
        : firstOpening,
    answerRequest: (url, init, files) => {
      const answered = () => files.answer(url, init) ?? Response.error();
      if (url.pathname.endsWith('/files') && listingHold !== undefined) {
        listings += 1;
        heldListing.resolve();
        return listingHold.then(answered);
      }
      const sent = sentFileDelete(url, init);
      if (sent === undefined) return undefined;
      const item = files.listed().find(({ id }) => id === sent.id);
      if (item === undefined || sent.permanent) throw new Error(`Unexpected delete of ${sent.id}`);
      deletes.push(item.path);
      return answerDelete(answered);
    },
  });
  openedFiles = files;
  return {
    files,
    deletes,
    listings: () => listings,
    heldListing: heldListing.promise,
    holdListings: () => {
      const gate = Promise.withResolvers<void>();
      onTestFinished(() => gate.resolve());
      listingHold = gate.promise;
      return () => {
        listingHold = undefined;
        gate.resolve();
      };
    },
  };
}

const SENDS_OF_A_LOST_CHANGE = 4;

beforeEach(() => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  return () => online.mockRestore();
});

function row(path: string) {
  return page.getByRole('treeitem', { name: path, exact: true });
}

async function confirmTrash(): Promise<void> {
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
}

async function moveToTrash(path: string): Promise<void> {
  await row(path).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await confirmTrash();
}

test('a folder delete that leaves attachments in place says where they stayed and offers Undo', async () => {
  const detail = '2 attachments are still in “notes” on this computer.';
  await openTrashWindow(async (trash) =>
    Response.json({
      ...(await trash().json()),
      warnings: [{ code: 'attachments_left_in_folder', detail }],
    }),
  );

  await moveToTrash('notes');

  await expect.element(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await expect
    .element(
      page.getByText(
        'Some attachments are still in their folder on this computer. OpenKnowledge keeps trying to move them.',
        { exact: true },
      ),
    )
    .toBeVisible();
});

test('Move to Trash takes the row away before the server answers, and offers Undo once it does', async () => {
  const pending = held();
  const server = await openTrashWindow(pending.answer);

  await moveToTrash('source.md');

  await expect.poll(() => server.deletes).toEqual(['source.md']);
  await expect.element(row('source.md')).not.toBeInTheDocument();
  expect(page.getByText('Moved source.md to the Trash', { exact: true }).elements()).toHaveLength(
    0,
  );

  pending.release(trashed);

  await expect
    .element(page.getByText('Moved source.md to the Trash', { exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await expect.element(row('source.md')).not.toBeInTheDocument();
  await expect.element(row('other.md')).toBeVisible();
});

test.each([
  { trashedItem: 'source.md', open: 'source.md', notice: 'Moved source.md to the Trash' },
  { trashedItem: 'notes', open: 'notes/Ideas.md', notice: 'Moved notes/ to the Trash' },
])(
  'the server closing the open page before Trash of $trashedItem answers leaves only the Undo notice',
  async ({ trashedItem, open, notice }) => {
    const pending = held();
    const server = await openTrashWindow(pending.answer);
    window.location.hash = `#/${open}`;
    await expect.poll(() => window.__providerPool?.getActivePath()).toBe(open);
    const tab = page.getByRole('button', { name: open, exact: true });
    await expect.element(tab).toBeVisible();
    const provider = window.__activeProvider;
    if (!provider) throw new Error('The open page has no connection');
    const notices = recordNoticeAttachments();
    await moveToTrash(trashedItem);
    await expect.poll(() => server.deletes).toEqual([trashedItem]);
    emitProviderEvent(provider, 'authenticationFailed', { reason: 'doc-deleted' });
    await expect.element(tab).not.toBeInTheDocument();
    pending.release(trashed);
    await expect.element(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
    expect(notices()).toEqual([notice]);
  },
);

async function openThenClose(path: string): Promise<void> {
  window.location.hash = `#/${path}`;
  await expect.poll(() => window.__providerPool?.peek(path)?.hasSynced).toBe(true);
  window.location.hash = '#/other.md';
  await expect.poll(() => window.__providerPool?.getActivePath()).toBe('other.md');
  await page.getByRole('button', { name: path, exact: true }).hover();
  await page.getByRole('button', { name: `Close ${path}`, exact: true }).click();
  await expect.poll(() => window.__providerPool?.peek(path)).toBeNull();
}

async function goBackTo(path: string): Promise<void> {
  window.history.back();
  await expect.poll(() => window.__providerPool?.getActivePath()).toBe(path);
}

async function noticesOnceServerCloses(path: string): Promise<string[]> {
  if (!window.__activeProvider) throw new Error('The deleted page has no connection');
  const pageBehind = page.getByRole('region', { name: 'other.md', exact: true });
  await expect.element(page.getByRole('button', { name: path, exact: true })).toBeVisible();
  await expect.element(pageBehind).not.toBeInTheDocument();
  const refused = new Set<unknown>();
  const refuseEachConnection = () => {
    const provider = window.__providerPool?.peek(path)?.provider;
    if (!provider || refused.has(provider)) return;
    refused.add(provider);
    emitProviderEvent(provider, 'authenticationFailed', { reason: 'doc-deleted' });
  };
  refuseEachConnection();
  const server = setInterval(refuseEachConnection, 10);
  try {
    await expect.element(pageBehind).toBeVisible();
  } finally {
    clearInterval(server);
  }
  return noticeTitlesUntilNow();
}

function closedAsDeletedElsewhere(path: string): string {
  return `Closed ${path.split('/').at(-1)} because it was deleted elsewhere.`;
}

function undoButton() {
  return page.getByRole('button', { name: 'Undo', exact: true });
}

test.each([
  { trashedItem: 'source.md', visited: 'source.md' },
  { trashedItem: 'notes', visited: 'notes/Ideas.md' },
])(
  'Back to $visited, closed before Trash of $trashedItem, does not say it was deleted elsewhere',
  async ({ trashedItem, visited }) => {
    await openTrashWindow(trashed);
    await openThenClose(visited);
    await moveToTrash(trashedItem);
    await expect.element(undoButton()).toBeVisible();
    await goBackTo(visited);
    expect(await noticesOnceServerCloses(visited)).not.toContain(closedAsDeletedElsewhere(visited));
  },
);

test.each(['before', 'after'])(
  'Back to a page that still opens while Trash of its folder is on its way does not say it was deleted elsewhere when the server closes it %s its answer, nor on a later visit',
  async (closed) => {
    const visited = 'notes/Ideas.md';
    const pending = held();
    const server = await openTrashWindow(pending.answer);
    const elsewhere = closedAsDeletedElsewhere(visited);
    await openThenClose(visited);
    await moveToTrash('notes');
    await expect.poll(() => server.deletes).toEqual(['notes']);
    await goBackTo(visited);
    await expect.poll(() => window.__providerPool?.peek(visited)?.hasSynced).toBe(true);
    if (closed === 'before')
      expect(await noticesOnceServerCloses(visited)).not.toContain(elsewhere);
    const releaseListings = server.holdListings();
    pending.release(trashed);
    await server.heldListing;
    if (closed === 'after') expect(await noticesOnceServerCloses(visited)).not.toContain(elsewhere);
    releaseListings();
    await expect.element(undoButton()).toBeVisible();

    window.location.hash = `#/${visited}`;
    await expect.poll(() => window.__providerPool?.getActivePath()).toBe(visited);
    expect(await noticesOnceServerCloses(visited)).not.toContain(elsewhere);
  },
);

test.each([
  { trashedItem: 'source.md', visited: 'source.md' },
  { trashedItem: 'notes', visited: 'notes/Ideas.md' },
])(
  'Back to $visited says it was deleted elsewhere when it came back from Trash of $trashedItem, was open here again, and somebody else then deleted it',
  async ({ trashedItem, visited }) => {
    const server = await openTrashWindow(trashed);
    const id = server.files.idAt(visited);
    await openThenClose(visited);
    await moveToTrash(trashedItem);
    await undoButton().click();
    await expect.element(row(trashedItem)).toBeVisible();
    await openThenClose(visited);
    server.files.answer(new URL(`/v1/brains/local/documents/${id}`, window.location.origin), {
      method: 'DELETE',
    });
    await goBackTo(visited);
    expect(await noticesOnceServerCloses(visited)).toContain(closedAsDeletedElsewhere(visited));
  },
);

test('a page trashed again before it has reopened after Undo is not called deleted elsewhere', async () => {
  const pending = held();
  const opening = Promise.withResolvers<void>();
  onTestFinished(() => opening.resolve());
  let answered = 0;
  const server = await openTrashWindow((trash) => {
    answered += 1;
    return answered === 1 ? trash() : pending.answer(trash);
  }, opening.promise);
  const notices = recordNoticeAttachments();
  window.location.hash = '#/other.md';
  await expect.poll(() => window.__providerPool?.getActivePath()).toBe('other.md');
  await moveToTrash('source.md');
  await undoButton().click();
  await expect.element(row('source.md')).toBeVisible();
  window.location.hash = '#/source.md';
  await expect.poll(() => window.__providerPool?.getActivePath()).toBe('source.md');
  expect(window.__providerPool?.peek('source.md')?.hasSynced).toBe(false);

  await moveToTrash('source.md');
  await expect.poll(() => server.deletes).toHaveLength(2);
  opening.resolve();
  await expect.poll(() => window.__providerPool?.peek('source.md')?.hasSynced).toBe(true);
  await noticesOnceServerCloses('source.md');
  pending.release(trashed);

  const moved = 'Moved source.md to the Trash';
  await expect
    .poll(() => notices().filter((title) => title === moved || title.endsWith('elsewhere.')))
    .toEqual([moved, moved]);
});

test('Move to Trash takes the page a person saw, not the one another person has put under its name since', async () => {
  const { files, deletes } = await openTrashWindow(trashed);
  const seen = files.listed().find((item) => item.path === 'source.md');
  const move = new URL(`/v1/brains/local/documents/${seen?.id}/move`, window.location.origin);
  files.answer(move, {
    method: 'POST',
    body: JSON.stringify({ path: 'kept.md', idempotencyKey: crypto.randomUUID() }),
  });
  const { id: _id, ...newcomer } = documentItem('source.md');
  files.add({ ...newcomer, id: documentItem('newcomer.md').id });

  await moveToTrash('source.md');

  await expect.poll(() => deletes).toEqual(['kept.md']);
  await expect
    .element(page.getByText('Moved source.md to the Trash', { exact: true }))
    .toBeVisible();
  expect(files.listed().map((item) => item.path)).toContain('source.md');
  expect(files.listed().map((item) => item.id)).not.toContain(seen?.id);
});

test('a refused Trash request does not hide a later deletion elsewhere', async () => {
  await openTrashWindow(async () => refusedByTrash());
  await row('source.md').dblClick();
  const tab = page.getByRole('button', { name: 'source.md', exact: true });
  await expect.element(tab).toBeVisible();
  const provider = window.__activeProvider;
  if (!provider) throw new Error('The open page has no connection');
  await moveToTrash('source.md');
  await expect.element(page.getByText(FILE_ERROR, { exact: true })).toBeVisible();
  emitProviderEvent(provider, 'authenticationFailed', { reason: 'doc-deleted' });
  await expect
    .element(page.getByText('Closed source.md because it was deleted elsewhere.', { exact: true }))
    .toBeVisible();
});

test('a Move to Trash the server refuses brings the row back and says why', async () => {
  const pending = held();
  const server = await openTrashWindow(pending.answer);

  await moveToTrash('source.md');
  await expect.poll(() => server.deletes).toHaveLength(1);
  await expect.element(row('source.md')).not.toBeInTheDocument();

  pending.release(refusedByTrash);

  await expect.element(page.getByText(FILE_ERROR, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
  expect(page.getByRole('button', { name: 'Undo', exact: true }).elements()).toHaveLength(0);
  expect(server.deletes).toEqual(['source.md']);
});

test('moving two rows to the Trash when the second is refused keeps the first in the Trash and names the one that came back', async () => {
  let answered = 0;
  const server = await openTrashWindow((trash) => {
    answered += 1;
    return answered === 1 ? trash() : refusedByTrash();
  });

  await row('source.md').click();
  await row('other.md').click({ modifiers: ['ControlOrMeta'] });
  await expect.element(row('other.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');
  await confirmTrash();

  await expect.poll(() => server.deletes).toHaveLength(2);
  const [first, second] = server.deletes;
  await expect.element(page.getByText(FILE_ERROR, { exact: true })).toBeVisible();
  await expect
    .element(page.getByText(`Not moved to the Trash: ${second}.`, { exact: true }))
    .toBeVisible();
  await expect.element(row(second ?? '')).toBeVisible();
  await expect.element(row(first ?? '')).not.toBeInTheDocument();
  expect(server.deletes).toEqual([first, second]);
});

test('a Move to Trash that gets no answer keeps the row away, says it could not confirm, and the files read again decide', async () => {
  const server = await openTrashWindow(neverAnswered);
  const releaseListings = server.holdListings();

  await moveToTrash('source.md');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.poll(() => server.listings()).toBeGreaterThan(0);
  await expect.element(row('source.md')).not.toBeInTheDocument();

  releaseListings();

  await expect.element(row('source.md')).toBeVisible();
  expect(server.deletes).toEqual(Array(SENDS_OF_A_LOST_CHANGE).fill('source.md'));
});

test('while a Move to Trash waits for the server, another row can still be renamed', async () => {
  const pending = held();
  const server = await openTrashWindow(pending.answer);

  await moveToTrash('source.md');
  await expect.poll(() => server.deletes).toHaveLength(1);
  await row('other.md').click();
  await userEvent.keyboard('{F2}');

  await expect
    .element(page.getByRole('textbox', { name: 'Rename other.md', exact: true }))
    .toBeVisible();
  await userEvent.keyboard('{Escape}');
  pending.release(trashed);
  await expect
    .element(page.getByText('Moved source.md to the Trash', { exact: true }))
    .toBeVisible();
});

test('moving a row to the Trash again after Undo takes it away before the server answers', async () => {
  let answered = 0;
  const pending = held();
  const server = await openTrashWindow((trash) => {
    answered += 1;
    return answered === 1 ? trash() : pending.answer(trash);
  });

  await moveToTrash('source.md');
  await expect
    .element(page.getByText('Moved source.md to the Trash', { exact: true }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.element(row('source.md')).toBeVisible();
  expect(server.files.listed().map((item) => item.path)).toContain('source.md');

  await moveToTrash('source.md');

  await expect.poll(() => server.deletes).toHaveLength(2);
  await expect.element(row('source.md')).not.toBeInTheDocument();
});

test('a Move to Trash the gateway times out keeps the row away, says it could not confirm, and the files read again decide', async () => {
  const server = await openTrashWindow(unconfirmedByGateway);
  const releaseListings = server.holdListings();

  await moveToTrash('source.md');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).not.toBeInTheDocument();

  releaseListings();

  await expect.element(row('source.md')).toBeVisible();
});

test('a Move to Trash that gets no answer while the computer is offline but this brain’s server still answers keeps the row away and says it could not confirm', async () => {
  const server = await openTrashWindow(neverAnswered);
  const releaseListings = server.holdListings();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  expect(offlineWithoutServer()).toBe(true);
  await expect.poll(() => offlineWithoutServer()).toBe(false);
  expect(navigator.onLine).toBe(false);

  await moveToTrash('source.md');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).not.toBeInTheDocument();
  expect(page.getByText('Couldn’t move to the Trash', { exact: true }).elements()).toHaveLength(0);
  releaseListings();
});

test('a Move to Trash whose connection drops after it was sent keeps the row away and says it could not confirm', async () => {
  const server = await openTrashWindow(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    throw new TypeError('Failed to fetch');
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const releaseListings = server.holdListings();

  await moveToTrash('source.md');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).not.toBeInTheDocument();
  releaseListings();
});

test('moving two rows to the Trash when the first gets no answer names the row that came back', async () => {
  const server = await openTrashWindow(neverAnswered);
  const releaseListings = server.holdListings();

  await row('source.md').click();
  await row('other.md').click({ modifiers: ['ControlOrMeta'] });
  await expect.element(row('other.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');
  await confirmTrash();

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  expect(server.deletes).toHaveLength(SENDS_OF_A_LOST_CHANGE);
  expect(new Set(server.deletes).size).toBe(1);
  const [sent] = server.deletes;
  const unsent = sent === 'source.md' ? 'other.md' : 'source.md';
  await expect
    .element(page.getByText(`Not moved to the Trash: ${unsent}.`, { exact: true }))
    .toBeVisible();
  await expect.element(row(unsent)).toBeVisible();
  await expect.element(row(sent ?? '')).not.toBeInTheDocument();
  releaseListings();
});
