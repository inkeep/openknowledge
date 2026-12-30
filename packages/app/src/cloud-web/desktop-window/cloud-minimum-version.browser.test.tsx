import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { openTwoBrainsAndHome } from './two-brains-and-home.test-helper';

const NO_CHATS = { p: { threads: [] }, q: { threads: [] }, home: { threads: [] } };

const notice = () =>
  page.getByRole('dialog', { name: "This version can't save to the cloud anymore" });
const noticeOutsideBrains = () =>
  page.getByRole('dialog', {
    name: "This version can't save to the cloud anymore. Update to keep working.",
  });
const pageNeedsUpdate = () => page.getByRole('heading', { name: 'Update required', exact: true });
const fileRow = (name: string) => page.getByRole('treeitem', { name, exact: true });

test("a window below the Cloud's minimum version offers only Update, lists its Cloud pages and says each needs the update, keeps saving a brain on this computer, and does the same back on the Cloud brain", async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(resetAppUpdateRequiredForTests);
  const window = await openTwoBrainsAndHome(NO_CHATS, { pInCloud: true, belowCloudMinimum: true });

  await expect.element(notice().getByRole('button', { name: 'Update', exact: true })).toBeVisible();
  await expect.element(notice().getByRole('link', { name: 'Download' })).not.toBeInTheDocument();
  await fileRow('P doc.md').click();
  await expect.element(pageNeedsUpdate()).toBeVisible();
  await expect.element(notice()).toBeVisible();

  await window.goTo('home');
  await expect.element(noticeOutsideBrains()).toBeVisible();
  await expect.element(notice()).not.toBeInTheDocument();

  await window.goTo('q');
  await fileRow('Q roadmap.md').click();
  await page.getByRole('textbox').filter({ hasText: 'The text of Q roadmap.md' }).click();
  await userEvent.keyboard('still saved here');
  await expect
    .poll(() => window.textHeldByTheServerOf('Q roadmap.md'))
    .toContain('still saved here');
  await expect.element(notice()).not.toBeInTheDocument();
  await expect.element(noticeOutsideBrains()).not.toBeInTheDocument();

  await window.desktop.router.navigate({ href: window.paths.p });
  await window.desktop.shownAt(`${window.paths.p}~/P doc.md`);
  await expect.element(notice()).toBeVisible();
  await expect.element(pageNeedsUpdate()).toBeVisible();
});
