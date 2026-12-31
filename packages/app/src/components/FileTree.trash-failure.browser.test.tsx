import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import type { BrainFilesStandIn, StoredItem } from '@/test-utils/brain-files-stand-in.test-helper';
import { assetItem, folderItem } from '@/test-utils/file-items.test-helper';
import { answerTrashQuestion } from './file-tree-changes.test-helper';
import { sentFileDelete } from './file-tree-delete-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const STILL_MOVING =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder notes to the trash, since draft.md in it is still moving to drafts. Delete notes again once it has.';

function pathsIn(files: BrainFilesStandIn): string[] {
  return files.listed().map((item) => item.path);
}

const row = (path: string) => page.getByRole('treeitem', { name: path, exact: true });

async function moveToTrash(path: string): Promise<void> {
  await row(path).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
}

const undoChord = navigator.platform.includes('Mac') ? '{Meta>}z{/Meta}' : '{Control>}z{/Control}';
const redoChord = navigator.platform.includes('Mac')
  ? '{Meta>}{Shift>}z{/Shift}{/Meta}'
  : '{Control>}{Shift>}z{/Shift}{/Control}';

test('a desktop delete moves the page to the brain Trash and offers Undo', async () => {
  const { files } = await openPaneWindow({ documents: ['source.md', 'other.md'] });
  const before = files.listed().toSorted((a, b) => a.path.localeCompare(b.path));

  await moveToTrash('source.md');

  const notice = page
    .getByRole('region', { name: 'Notifications', exact: true })
    .getByRole('dialog', { name: 'Moved source.md to the Trash', exact: true });
  await expect.element(notice).toBeVisible();
  await expect.element(row('source.md')).not.toBeInTheDocument();
  expect(pathsIn(files)).toEqual(['other.md']);

  await notice.getByRole('button', { name: 'Undo', exact: true }).click();

  await expect.element(row('source.md')).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
  expect(files.listed().toSorted((a, b) => a.path.localeCompare(b.path))).toEqual(before);
});

test('Cmd/Ctrl+Z after a desktop delete restores it, and redo deletes it again', async () => {
  const { files } = await openPaneWindow({ documents: ['source.md', 'other.md'] });
  await moveToTrash('source.md');
  await expect.element(row('source.md')).not.toBeInTheDocument();
  await row('other.md').click();

  await userEvent.keyboard(undoChord);

  await expect.element(row('source.md')).toBeVisible();
  expect(pathsIn(files)).toContain('source.md');

  await userEvent.keyboard(redoChord);
  await answerTrashQuestion('source.md');

  await expect.element(row('source.md')).not.toBeInTheDocument();
  await expect.poll(() => pathsIn(files)).toEqual(['other.md']);

  await userEvent.keyboard(undoChord);

  await expect.element(row('source.md')).toBeVisible();
});

test('Undo from a control of the page takes the page, and from the file tree only file operations', async () => {
  const { files } = await openPaneWindow({
    documents: ['source.md', 'other.md'],
    documentText: () =>
      `---\nstatus: draft\nowner: Ana\ncover: ${location.origin}/cover.png\n---\nText\n`,
  });
  await moveToTrash('other.md');
  await expect.element(row('other.md')).not.toBeInTheDocument();
  await row('source.md').click();
  const text = page.getByRole('textbox', { name: 'Page content' });
  await text.click();
  await userEvent.keyboard('Typed ');
  await expect.element(text).toMatchTextContent('Typed');
  const control = (name: string) => page.getByRole('button', { name, exact: true });
  await control('Remove status').click();
  await expect.element(control('Drag owner to reorder')).toHaveFocus();

  await userEvent.keyboard(undoChord);
  await expect.element(control('Remove status')).toBeVisible();
  expect(pathsIn(files)).toEqual(['source.md']);

  await control('Remove status').click();
  await expect.element(control('Remove status')).not.toBeInTheDocument();
  const outsideProperties = page.getByRole('slider', { name: 'Cover focal position', exact: true });
  outsideProperties.element().focus();
  await expect.element(outsideProperties).toHaveFocus();
  await userEvent.keyboard(undoChord);
  await expect.element(control('Remove status')).toBeVisible();
  expect(pathsIn(files)).toEqual(['source.md']);

  await control('Remove status').click();
  await row('source.md').click();
  await userEvent.keyboard(undoChord);
  await expect.element(row('other.md')).toBeVisible();
  await userEvent.keyboard(undoChord);
  await expect.element(control('Remove status')).not.toBeInTheDocument();
  await expect.element(text).toMatchTextContent('Typed');
});

const FILE_ERROR =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge could not move the file source.md to the trash (EBUSY: resource busy or locked). Delete it again once that error clears.';

function openWithRefusedDeletes(items: readonly StoredItem[], refusal: () => Response) {
  return openPaneWindow({
    documents: ['source.md'],
    items,
    answerRequest: (url, init) =>
      sentFileDelete(url, init)?.permanent === false ? refusal() : undefined,
  });
}

test('a desktop delete the trash refuses on a file error shows the server reason, deletes nothing and offers no permanent delete', async () => {
  const { files } = await openWithRefusedDeletes([], () => {
    const envelope = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', FILE_ERROR, undefined, {
      reason: 'storage_error',
      type: 'urn:openknowledge:error:trash-failed',
      committed: false,
    });
    return new Response(envelope.body, envelope);
  });

  await moveToTrash('source.md');

  await expect.element(page.getByText(FILE_ERROR, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
  expect(pathsIn(files)).toEqual(['source.md']);
  expect(page.getByRole('alertdialog').elements()).toHaveLength(0);
  expect(page.getByRole('button', { name: /Delete Permanently/i }).elements()).toHaveLength(0);
  expect(page.getByRole('button', { name: 'Undo', exact: true }).elements()).toHaveLength(0);
});

function stillMovingAnswer(stillMoving: object): Response {
  return publicApiError(503, 'SERVICE_UNAVAILABLE', STILL_MOVING, {
    reason: 'busy',
    type: 'urn:openknowledge:error:concurrent-operation',
    committed: false,
    stillMoving,
  });
}

test.each([
  {
    name: 'one item',
    stillMoving: {
      folder: 'notes',
      items: [{ path: 'draft.md', movingTo: 'drafts' }],
      total: 1,
    },
    toast: 'Nothing was deleted: draft.md in notes is still moving. Try again once it has moved.',
  },
  {
    name: 'more items than the answer lists',
    stillMoving: {
      folder: 'notes',
      items: [
        { path: 'a.md', movingTo: 'drafts' },
        { path: 'b.md', movingTo: '' },
        { path: 'old/', movingTo: 'drafts' },
      ],
      total: 5,
    },
    toast:
      'Nothing was deleted: a.md, b.md, old/, and 2 more in notes are still moving. Try again once they have moved.',
  },
])(
  'a desktop folder delete refused while items in it are still moving names them ($name), deletes nothing and offers no permanent delete',
  async ({ stillMoving, toast }) => {
    const { files } = await openWithRefusedDeletes([folderItem('notes')], () =>
      stillMovingAnswer(stillMoving),
    );

    await moveToTrash('notes');

    await expect.element(page.getByText(toast, { exact: true })).toBeVisible();
    await expect.element(row('notes')).toBeVisible();
    expect(pathsIn(files)).toEqual(['source.md', 'notes']);
    expect(page.getByRole('alertdialog').elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: /Delete Permanently/i }).elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'Undo', exact: true }).elements()).toHaveLength(0);
  },
);

test.each([
  { item: folderItem('guides'), toast: 'Moved guides/ to the Trash' },
  { item: assetItem('diagram.png'), toast: 'Moved diagram.png to the Trash' },
])(
  'a desktop delete of a $item.kind goes to the brain Trash with Undo',
  async ({ item, toast }) => {
    const { files } = await openPaneWindow({ documents: ['source.md'], items: [item] });

    await moveToTrash(item.path);

    await expect.element(page.getByText(toast, { exact: true })).toBeVisible();
    expect(pathsIn(files)).toEqual(['source.md']);

    await page.getByRole('button', { name: 'Undo', exact: true }).click();

    await expect.element(row(item.path)).toBeVisible();
  },
);

test('redo deletes the restored page beside a page of the same name with another extension', async () => {
  const { files } = await openPaneWindow({ documents: ['plan.md', 'plan.mdx'] });
  await moveToTrash('plan.md');
  await expect.element(row('plan.md')).not.toBeInTheDocument();
  await row('plan.mdx').click();

  await userEvent.keyboard(undoChord);
  await expect.element(row('plan.md')).toBeVisible();

  await userEvent.keyboard(redoChord);
  await answerTrashQuestion('plan.md');

  await expect.poll(() => pathsIn(files)).toEqual(['plan.mdx']);
  await expect.element(row('plan.md')).not.toBeInTheDocument();
});
