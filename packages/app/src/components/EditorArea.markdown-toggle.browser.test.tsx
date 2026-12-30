import { beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { peekPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { persistMode } from '@/editor/use-editor-mode';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { recordEveryFrame } from '../../tests/foundation/frame-recorder.test-helper';
import { BRAIN_NOTE_TEXT, openBrainWindow } from './brain-window.test-helper';
import { openBrainWindowWithTabs } from './brain-window-tabs.test-helper';

beforeEach(() => persistMode('wysiwyg'));

async function selectAllAndCopy(from: Element): Promise<string> {
  const modifier = primaryModifierKey();
  await userEvent.keyboard(`{${modifier}>}a{/${modifier}}`);
  const clipboardData = new DataTransfer();
  from.dispatchEvent(
    new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }),
  );
  return clipboardData.getData('text/plain');
}

test('one Markdown editor toggle switches both panes and reflects the keyboard shortcut, and the view it hides takes no input', async () => {
  await openBrainWindowWithTabs(
    { viewport: { width: 1440, height: 900 }, documents: ['first.md', 'second.md'] },
    ['first.md'],
    'first.md',
    [],
    ['second.md'],
  );

  const first = page.getByRole('region', { name: 'pane 1', exact: true });
  const second = page.getByRole('region', { name: 'pane 2', exact: true });
  const toggle = { name: 'Markdown editor', exact: true };
  const firstToggle = page.getByRole('group', { name: 'pane 1 first' }).getByRole('button', toggle);
  const secondToggle = page
    .getByRole('group', { name: 'pane 2 second' })
    .getByRole('button', toggle);
  await expect.element(secondToggle).toBeVisible();
  expect(secondToggle.all()).toHaveLength(1);
  await expect.element(firstToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(secondToggle).toHaveAttribute('aria-pressed', 'false');
  const group = page.getByRole('group', { name: 'pane 2 second' });
  const newTab = page.getByRole('button', { name: 'New tab', exact: true }).nth(1);
  newTab.element().focus();
  await expect.element(first).toHaveAttribute('aria-current', 'true');
  await userEvent.tab();
  const download = group.getByRole('button', { name: 'Copy page' });
  await expect.element(download).toHaveFocus();
  const pageContent = second.getByRole('textbox', { name: 'Page content', exact: true });
  await expect.element(pageContent).toBeVisible();
  const visual = pageContent.element();
  const isSwitchedOff = (text: Element) => text.closest('[inert]') !== null;
  const modifier = primaryModifierKey();
  await userEvent.keyboard(`{${modifier}>}f{/${modifier}}`);
  const find = second.getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(find).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(pageContent).toHaveFocus();
  download.element().focus();
  await userEvent.tab();
  await expect.element(group.getByRole('button', { name: 'Add properties' })).toHaveFocus();
  await userEvent.tab();
  await expect.element(secondToggle).toHaveFocus();
  for (const control of group.getByRole('button').elements()) {
    expect(getComputedStyle(control).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  }
  await secondToggle.click();

  const source = { name: 'Markdown source', exact: true };
  await expect.element(first.getByRole('textbox', source)).toBeVisible();
  await expect.element(second.getByRole('textbox', source)).toBeVisible();
  const markdown = second.getByRole('textbox', source).element();
  expect([visual, markdown].map(isSwitchedOff)).toEqual([true, false]);
  await expect.element(firstToggle).toHaveAttribute('aria-pressed', 'true');
  await expect.element(secondToggle).toHaveAttribute('aria-pressed', 'true');
  expect(group.getByRole('button', { name: 'Add properties' }).query()).toBeNull();

  await userEvent.keyboard(`{${modifier}>}{Alt>}m{/Alt}{/${modifier}}`);
  await expect.element(firstToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(secondToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(page.getByRole('textbox', source)).not.toBeInTheDocument();
  expect([visual, markdown].map(isSwitchedOff)).toEqual([false, true]);
});

test('Select All and Copy after a click on the Markdown editor toggle take the whole page', async () => {
  const text = Array.from({ length: 400 }, (_, crate) => `Crate ${crate} is packed.\n`).join('\n');
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['crates.md'],
    documentText: () => text,
  });
  await page.getByRole('treeitem', { name: 'crates.md', exact: true }).dblClick();
  await expect.element(page.getByRole('textbox', { name: 'Page content' })).toBeVisible();
  const toggle = page.getByRole('button', { name: 'Markdown editor', exact: true });
  await toggle.click();
  await expect.element(page.getByRole('textbox', { name: 'Markdown source' })).toBeVisible();
  await expect.element(toggle).toHaveFocus();

  expect(await selectAllAndCopy(toggle.element())).toBe(text);
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'false');
});

test('Select All and Copy on a button above one pane leave the page of the other pane alone', async () => {
  await openBrainWindowWithTabs(
    { viewport: { width: 1440, height: 900 }, documents: ['first.md', 'second.md'] },
    ['first.md'],
    'first.md',
    [],
    ['second.md'],
  );
  const first = page.getByRole('region', { name: 'pane 1', exact: true });
  await expect.element(first.getByRole('textbox', { name: 'Page content' })).toBeVisible();
  const newTab = page.getByRole('button', { name: 'New tab', exact: true });

  const aboveSecond = newTab.nth(1).element();
  aboveSecond.focus();
  await expect.element(first).toHaveAttribute('aria-current', 'true');
  expect(await selectAllAndCopy(aboveSecond)).toBe('');

  const aboveFirst = newTab.nth(0).element();
  aboveFirst.focus();
  expect(await selectAllAndCopy(aboveFirst)).toBe(BRAIN_NOTE_TEXT);
});

test('a menu open in the page closes when search opens over it and when the page turns to Markdown', async () => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['menus.md'],
  });
  await page.getByRole('treeitem', { name: 'menus.md', exact: true }).dblClick();
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  const menu = () => document.querySelector('[data-suggestion-popup]');
  const modifier = primaryModifierKey();
  const openMenu = async (trigger: string) => {
    await text.click();
    await userEvent.keyboard(`{Enter}${trigger}`);
    await expect.poll(menu).not.toBeNull();
  };
  await expect.element(text).toBeVisible();

  await openMenu('/');
  await userEvent.keyboard(`{${modifier}>}k{/${modifier}}`);
  await expect
    .element(page.getByRole('dialog', { name: 'Workspace Command Palette' }).getByRole('combobox'))
    .toHaveFocus();
  await expect.poll(menu).toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();

  for (const trigger of ['/', '#menu', '@menu', '[[[[menu#an #item']) {
    await openMenu(trigger);
    const shown = text.element();
    const frames = recordEveryFrame(() => ({
      pageVisible: shown.checkVisibility({ visibilityProperty: true }),
      menu: menu(),
    }));
    await userEvent.keyboard(`{${modifier}>}{Alt>}m{/Alt}{/${modifier}}`);
    await expect.element(source).toBeVisible();
    await frames.framesWhere((frame) => !frame.pageVisible, 1);
    const firstHidden = frames.stop().find((frame) => !frame.pageVisible);
    expect(firstHidden?.menu, `${trigger} left open`).toBeNull();
    await userEvent.keyboard(`{${modifier}>}{Alt>}m{/Alt}{/${modifier}}`);
    await expect.element(source).not.toBeInTheDocument();
  }
});

test('a disconnected page can leave Markdown but needs a connection to enter it again', async () => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['offline.md'],
  });
  await page.getByRole('treeitem', { name: 'offline.md', exact: true }).dblClick();
  const toggle = page.getByRole('button', { name: 'Markdown editor', exact: true });
  await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await toggle.hover();
  const tooltip = page.getByRole('tooltip');
  const shortcut = primaryModifierKey() === 'Meta' ? '⌥⌘ M' : 'Ctrl Alt M';
  await expect.element(tooltip).toHaveTextContent(`Markdown editor ${shortcut}`);
  await toggle.click();
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  await expect.element(source).toBeVisible();

  const provider = window.__activeProvider;
  if (!provider) throw new Error('The active document has no collaboration provider');
  const socket = provider.configuration.websocketProvider;
  expect(provider.isSynced).toBe(true);
  socket.disconnect();
  expect(socket.status).toBe('disconnected');

  await expect.element(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await toggle.click();
  await expect.element(source).not.toBeInTheDocument();
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(toggle).toHaveAttribute('aria-disabled', 'true');
  const reason =
    'Source mode requires a live connection — your edits are saved and will appear when you reconnect.';
  await expect.element(toggle).toHaveAccessibleDescription(reason);
  await page.getByRole('button', { name: 'offline.md', exact: true }).hover();
  await toggle.hover();
  await expect.element(tooltip).toHaveTextContent(reason);
  await toggle.click({ force: true });
  expect(toggle.element()).toHaveAttribute('aria-pressed', 'false');
  expect(source.query()).toBeNull();

  const pane = toggle.element().closest<HTMLElement>('[data-editor-pane-tab-group]');
  if (!pane) throw new Error('The toggle has no pane');
  pane.style.maxInlineSize = '240px';
  const more = page.getByRole('button', { name: 'More actions' });
  await more.click();
  const item = page.getByRole('menuitemcheckbox', { name: 'Markdown editor' });
  await expect.element(item).toHaveAccessibleDescription(reason);
  expect(item.element()).toHaveAttribute('aria-disabled', 'true');
  expect(item.element()).not.toBeChecked();
  item.element().focus();
  await userEvent.keyboard('{Enter}');
  expect(source.query()).toBeNull();
  await socket.connect();
  await expect.element(item).not.toHaveAttribute('aria-disabled', 'true');
  await item.click();
  await expect.element(source).toBeVisible();
  await more.click();
  await expect.element(item).toBeChecked();
  await item.click();
  await expect.element(source).not.toBeInTheDocument();
  pane.style.removeProperty('max-inline-size');
  await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await toggle.click();
  await expect.element(source).toBeVisible();
});

test.each(['m', 'e', 'desktop menu', 'selection menu'])(
  'offline, %s keeps the page and explains why Markdown is unavailable',
  async (command) => {
    vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
    await openBrainWindow({
      viewport: { width: 1440, height: 900 },
      documents: ['park.md'],
    });
    await page.getByRole('treeitem', { name: 'park.md', exact: true }).dblClick();
    const toggle = page.getByRole('button', { name: 'Markdown editor', exact: true });
    const text = page
      .getByRole('textbox', { name: 'Page content', exact: true })
      .getByText(BRAIN_NOTE_TEXT, { exact: true });
    await text.click();
    await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
    const provider = window.__activeProvider;
    if (!provider) throw new Error('The page has no provider');
    provider.configuration.websocketProvider.disconnect();
    await expect.element(toggle).toHaveAttribute('aria-disabled', 'true');
    const reason =
      'Source mode requires a live connection — your edits are saved and will appear when you reconnect.';
    await expect.element(toggle).toHaveAccessibleDescription(reason);

    if (command === 'desktop menu') emitLocalMenuAction('toggle-source');
    else if (command === 'selection menu') {
      await text.dblClick();
      await page.getByRole('button', { name: 'View in source markdown' }).click();
    } else {
      await userEvent.keyboard(`{ControlOrMeta>}{Alt>}${command}{/Alt}{/ControlOrMeta}`);
    }

    await expect
      .element(page.getByRole('region', { name: 'Notifications' }))
      .toMatchTextContent(reason);
    expect(toggle.element()).toHaveAttribute('aria-pressed', 'false');
    expect(peekPendingSourceNavigation('park.md')).toBeNull();
  },
);
