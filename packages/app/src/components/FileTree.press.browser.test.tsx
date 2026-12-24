import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { currentRoute } from '@/lib/app-route';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { pressPointerOn } from '../../tests/foundation/native-pointer.test-helper';
import { serveFolderListings } from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

function row(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

function focusRow(name: string) {
  const element = row(name).element();
  if (element instanceof HTMLElement) element.focus();
}

function listedPage(documentPath: string) {
  return {
    kind: 'document',
    documentPath,
    docExt: '.md',
    title: documentPath,
    size: 1,
    modified: '2026-11-01T00:00:00.000Z',
  };
}

function watchVisitedRoutes(): string[] {
  const visited: string[] = [];
  const record = () => visited.push(currentRoute());
  navigation.addEventListener('currententrychange', record);
  onTestFinished(() => navigation.removeEventListener('currententrychange', record));
  return visited;
}

test('a press on a page whose row shows another page by its release opens neither, and the next click opens the page it points at', async () => {
  let listed = ['source.md', 'zebra.md'];
  const files = serveFolderListings(() => listed.map(listedPage), {
    revisionOf: () => JSON.stringify(listed),
  });
  await openPaneWindow({
    documents: ['source.md'],
    answerRequest: (url, init) => files.answer(url.href, init),
  });
  await expect.element(row('zebra.md')).toBeVisible();
  const { top } = row('zebra.md').element().getBoundingClientRect();
  const visited = watchVisitedRoutes();

  const release = await pressPointerOn(row('zebra.md').element());
  listed = ['source.md', 'sprint.md', 'zebra.md'];
  emitDocumentsChanged(['files']);
  await expect.element(row('sprint.md')).toBeVisible();
  expect(row('sprint.md').element().getBoundingClientRect().top).toBe(top);
  await release();
  await (await pressPointerOn(row('zebra.md').element()))();

  await expect.poll(() => visited.at(-1)).toBe('#/zebra.md');
  expect(visited).not.toContain('#/sprint.md');

  focusRow('source.md');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => visited.at(-1)).toBe('#/source.md');
});

test('a held Space on a page that is gone by the time it comes up does not open the page that took its row', async () => {
  let listed = ['alpha.md', 'source.md', 'zebra.md'];
  const files = serveFolderListings(() => listed.map(listedPage), {
    revisionOf: () => JSON.stringify(listed),
  });
  await openPaneWindow({
    documents: ['zebra.md'],
    answerRequest: (url, init) => files.answer(url.href, init),
  });
  await expect.element(row('alpha.md')).toBeVisible();
  const visited = watchVisitedRoutes();
  onTestFinished(() => userEvent.keyboard('[/Space]'));

  focusRow('alpha.md');
  await userEvent.keyboard('[Space>]');
  listed = ['source.md', 'zebra.md'];
  emitDocumentsChanged(['files']);
  await expect.element(row('alpha.md')).not.toBeInTheDocument();
  await userEvent.keyboard('[/Space]');
  focusRow('zebra.md');
  await userEvent.keyboard('[Space]');
  await expect.poll(() => visited.at(-1)).toBe('#/zebra.md');
  expect(visited).not.toContain('#/source.md');
});
