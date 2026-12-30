import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openBrainWindow } from './brain-window.test-helper';
import { expectFindClearsFirstHeading } from './find-above-heading.test-helper';

const sourceLoad = vi.hoisted(() => Promise.withResolvers<void>());

vi.mock(import('@/editor/source-editor-module'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    async loadSourceEditorModule() {
      await sourceLoad.promise;
      return original.loadSourceEditorModule();
    },
  };
});

test('touch Find explains why it is unavailable and opens on the same page once source loads, with its controls on a phone screen', async () => {
  onTestFinished(() => sourceLoad.resolve());
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { bridge } = await openBrainWindow({
    viewport: { width: 1024, height: 844 },
    documents: ['notes.md'],
  });
  await page.getByRole('treeitem', { name: 'notes.md', exact: true }).dblClick();
  await page.viewport(820, 844);
  const group = page.getByRole('group', { name: 'pane 1 notes', exact: true });
  const mode = group.getByRole('button', { name: 'Markdown editor' });
  const find = group.getByRole('button', { name: 'Find and replace' });
  const findField = page.getByRole('textbox', { name: 'Find', exact: true });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  await expect.element(find).toBeEnabled();
  await mode.click();
  await expect.element(mode).toHaveAttribute('aria-pressed', 'true');
  await expect.element(find).toBeDisabled();
  expect(source.query()).toBeNull();

  group.getByRole('button', { name: 'Copy page' }).element().focus();
  await userEvent.tab();
  expect(find.element()).toHaveFocus();
  expect(find.element()).toHaveAccessibleDescription('Loading editor');
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Loading editor');
  expect(window.okDesktop).toBeDefined();
  expect(getComputedStyle(find.element()).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  await userEvent.keyboard('{Enter} ');
  expect(find.element()).toHaveFocus();
  expect(findField.query()).toBeNull();

  await page.viewport(201, 844);
  const more = group.getByRole('button', { name: 'More actions' });
  await expect.element(find).not.toBeInTheDocument();
  await expect.element(more).toBeVisible();
  more.element().focus();
  await userEvent.keyboard('{Enter}');
  const menu = page.getByRole('menu');
  const item = menu.getByRole('menuitem', { name: 'Find and replace', exact: true });
  await expect.element(item).toBeDisabled();
  await userEvent.keyboard('{End}');
  await expect
    .element(menu.getByRole('menuitemcheckbox', { name: 'Markdown editor', exact: true }))
    .toHaveFocus();
  await userEvent.keyboard('{ArrowUp}');
  expect(item.element()).toHaveFocus();
  expect(item.element()).toHaveAccessibleDescription('Loading editor');
  expect(getComputedStyle(item.element()).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  await userEvent.keyboard('{Enter} ');
  expect(item.element()).toHaveFocus();
  expect(findField.query()).toBeNull();

  sourceLoad.resolve();
  await expect.element(source).toBeVisible();
  await expect.element(item).toBeEnabled();
  expect(item.element()).not.toHaveAccessibleDescription();
  await userEvent.keyboard('{Enter}');
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(findField).toHaveFocus();
  await page.viewport(440, 763);
  const controls = [...document.querySelectorAll('.source-editor .cm-search :is(input, button)')];
  expect(controls.length).toBeGreaterThan(4);
  const offScreen = () =>
    controls.flatMap((control) => {
      const { left, right, top, bottom } = control.getBoundingClientRect();
      return Math.min(left, top) < 0 || right > innerWidth || bottom > innerHeight
        ? [control.getAttribute('name')]
        : [];
    });
  await expect.poll(offScreen).toEqual([]);

  await userEvent.keyboard('{Escape}');
  await expect.element(source).toHaveFocus();
  const header = page.getByRole('banner', { name: 'Application' });
  await expect.element(header).toBeVisible();
  await page.viewport(852, 160);
  await userEvent.keyboard('{End}');
  await expect.element(header).not.toBeInTheDocument();
  bridge.sendTarget({ kind: 'home', place: { host: 'device' } });
  await expect.element(source).not.toBeInTheDocument();
  await expect.element(header).toBeVisible();
});

test('Find stays above the first heading and its active match on a phone', async () => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  await expectFindClearsFirstHeading({ width: 390, height: 844 }, async () => {
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Find and replace', exact: true }).click();
  });
});
