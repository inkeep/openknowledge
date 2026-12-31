import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { currentRoute } from '@/lib/app-route';
import { pressPointerOn } from '../../tests/foundation/native-pointer.test-helper';
import { addFromOutside, openFilesWindow, row } from './file-tree-changes.test-helper';
import { anotherPersonTrashes, selectedRowNames, twoFrames } from './file-tree-window.test-helper';

function focusRow(name: string) {
  const element = row(name).element();
  if (element instanceof HTMLElement) element.focus();
}

function watchVisitedRoutes(): string[] {
  const visited: string[] = [];
  const record = () => visited.push(currentRoute());
  navigation.addEventListener('currententrychange', record);
  onTestFinished(() => navigation.removeEventListener('currententrychange', record));
  return visited;
}

test('a press on a page whose row shows another page by its release opens neither, and the next click opens the page it points at', async () => {
  const { files } = await openFilesWindow({ documents: ['source.md', 'zebra.md'] });
  await expect.element(row('zebra.md')).toBeVisible();
  const { top } = row('zebra.md').element().getBoundingClientRect();
  const visited = watchVisitedRoutes();

  const release = await pressPointerOn(row('zebra.md').element());
  await addFromOutside(files, 'sprint.md');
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
  const { files } = await openFilesWindow({ documents: ['zebra.md', 'alpha.md', 'source.md'] });
  await expect.element(row('alpha.md')).toBeVisible();
  const visited = watchVisitedRoutes();
  onTestFinished(() => userEvent.keyboard('[/Space]'));

  focusRow('alpha.md');
  await userEvent.keyboard('[Space>]');
  anotherPersonTrashes(files, 'alpha.md');
  await expect.element(row('alpha.md')).not.toBeInTheDocument();
  await userEvent.keyboard('[/Space]');
  focusRow('zebra.md');
  await userEvent.keyboard('[Space]');
  await expect.poll(() => visited.at(-1)).toBe('#/zebra.md');
  expect(visited).not.toContain('#/source.md');
});

test('when someone trashes one marked file, only a new selection opens the other', async () => {
  const { files } = await openFilesWindow({ documents: ['source.md', 'first.md', 'second.md'] });
  await row('source.md').click();
  await expect.poll(currentRoute).toBe('#/source.md');
  for (const path of ['first.md', 'second.md', 'source.md']) {
    await row(path).click({ modifiers: ['ControlOrMeta'] });
  }
  await expect.poll(() => selectedRowNames().sort()).toEqual(['first.md', 'second.md']);
  const visited = watchVisitedRoutes();

  anotherPersonTrashes(files, 'second.md');
  await expect.element(row('second.md')).not.toBeInTheDocument();
  await twoFrames();
  expect(visited).not.toContain('#/first.md');
  await row('first.md').click();
  await expect.poll(currentRoute).toBe('#/first.md');
});

test.each(['drop', 'dragend'])(
  'a drag that ends with %s alone leaves the next click to the page it points at',
  async (ending) => {
    await openFilesWindow({ documents: ['source.md', 'other.md'] });
    await row('source.md').click();
    await expect.poll(currentRoute).toBe('#/source.md');
    await expect.element(row('other.md')).toBeVisible();
    const source = row('source.md').element();
    const mouse = { bubbles: true, composed: true, pointerId: 1, pointerType: 'mouse' };
    source.dispatchEvent(new PointerEvent('pointerdown', mouse));
    source.dispatchEvent(new DragEvent(ending, { bubbles: true, composed: true }));
    await new Promise((resolve) => setTimeout(resolve));

    const next = row('other.md').element();
    next.dispatchEvent(new PointerEvent('pointerup', mouse));
    const click = new PointerEvent('click', { ...mouse, detail: 1, cancelable: true });
    next.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);

    await expect.poll(currentRoute).toBe('#/other.md');
  },
);
