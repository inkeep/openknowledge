import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openHeaderWindow } from './app-header-window.test-helper';
import { openPaneDocument } from './pane-window.test-helper';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 390, height: 800 };

beforeEach(() => localStorage.clear());

test('widening the window while focus is on Back moves focus to the heading of the Files list', async () => {
  await openHeaderWindow({ platform: 'darwin', locale: 'en', viewport: WIDE });
  await openPaneDocument();
  await page.viewport(NARROW.width, NARROW.height);
  await page.getByRole('button', { name: /^Show Files \(/ }).click();
  const back = page.getByRole('button', { name: 'Back to editor', exact: true });
  await expect.element(back).toHaveFocus();

  await page.viewport(WIDE.width, WIDE.height);
  await expect.element(back).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'brain', exact: true })).toHaveFocus();
});

test('a control that takes focus as the window widens away from Back keeps it', async () => {
  await openHeaderWindow({ platform: 'darwin', locale: 'en', viewport: WIDE });
  await openPaneDocument();
  await page.viewport(NARROW.width, NARROW.height);
  await page.getByRole('button', { name: /^Show Files \(/ }).click();
  const back = page.getByRole('button', { name: 'Back to editor', exact: true });
  await expect.element(back).toHaveFocus();
  const backControl = back.element();
  const field = document.createElement('input');
  document.body.append(field);
  const framesAfterFocus = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (backControl.isConnected) return;
    observer.disconnect();
    field.focus();
    requestAnimationFrame(() => requestAnimationFrame(() => framesAfterFocus.resolve()));
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => {
    observer.disconnect();
    field.remove();
  });

  await page.viewport(WIDE.width, WIDE.height);
  await framesAfterFocus.promise;
  await expect.element(page.getByRole('button', { name: 'brain', exact: true })).toBeVisible();
  expect(document.activeElement).toBe(field);
});

test('Hide Files in the Files cover keeps Files closed after widening, where Back or Escape lets it dock', async () => {
  await openHeaderWindow({ platform: 'darwin', locale: 'en', viewport: WIDE });
  await openPaneDocument();
  const hideFilesButton = page.getByRole('button', { name: /^Hide Files \(/ });
  const showFilesButton = page.getByRole('button', { name: /^Show Files \(/ });
  const back = page.getByRole('button', { name: 'Back to editor', exact: true });
  const panelDocked = page.getByRole('button', { name: /^Hide panel \(/ });
  const panelHiddenForFit = page.getByRole('button', { name: /^Show panel \(/ });
  await expect.element(hideFilesButton).toHaveAttribute('aria-expanded', 'true');
  await expect.element(panelDocked).toHaveAttribute('aria-expanded', 'true');
  expect(back.query()).toBeNull();

  const openCover = async () => {
    await page.viewport(NARROW.width, NARROW.height);
    await expect.element(panelHiddenForFit).toBeInTheDocument();
    await expect.element(showFilesButton).toHaveAttribute('aria-expanded', 'false');
    expect(page.getByRole('separator', { name: 'Resize document panel' }).query()).toBeNull();
    await showFilesButton.click();
    await expect.element(back).toBeVisible();
    const cover = document.querySelector('[data-files-cover]')?.getBoundingClientRect();
    const editor = document.querySelector('[data-files-inset]')?.getBoundingClientRect();
    expect(editor?.left).toBeLessThanOrEqual(16);
    expect(cover?.width).toBeGreaterThan(NARROW.width - 32);
    expect(cover?.left).toBe(editor?.left);
    expect(cover?.right).toBe(editor?.right);
  };
  const widen = async () => {
    await page.viewport(WIDE.width, WIDE.height);
    await expect.element(panelDocked).toHaveAttribute('aria-expanded', 'true');
  };

  await openCover();
  await back.click();
  await expect.element(back).not.toBeInTheDocument();
  await expect.element(showFilesButton).toHaveAttribute('aria-expanded', 'false');
  await widen();
  await expect.element(hideFilesButton).toHaveAttribute('aria-expanded', 'true');

  await openCover();
  await expect.element(back).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(back).not.toBeInTheDocument();

  await openCover();
  const list = page.getByRole('treeitem', { name: 'note.md', exact: true });
  await page.getByRole('button', { name: 'brain', exact: true }).click();
  await expect.element(list).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'brain', exact: true }).click();
  await expect.element(list).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(back).not.toBeInTheDocument();
  await widen();
  await expect.element(hideFilesButton).toHaveAttribute('aria-expanded', 'true');

  await openCover();
  await page.getByRole('button', { name: 'Tree view options' }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Hide Files', exact: true }).click();
  await expect.element(back).not.toBeInTheDocument();
  await expect.element(showFilesButton).toHaveFocus();
  await widen();
  await expect.element(showFilesButton).toHaveAttribute('aria-expanded', 'false');
  expect(hideFilesButton.query()).toBeNull();
});
