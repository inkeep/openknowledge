import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { forgetBrainEntryAnswers } from '../brain-entry';
import { openTwoBrainsAndHome } from './two-brains-and-home.test-helper';

const NO_CHATS = { p: { threads: [] }, q: { threads: [] }, home: { threads: [] } };

async function leftOpenCloudBrainForHome() {
  const window = await openTwoBrainsAndHome(NO_CHATS, { pInCloud: true });
  await window.navigate('home');
  forgetBrainEntryAnswers();
  return window;
}

const couldNotOpen = () => page.getByRole('heading', { name: "Couldn't open this brain" });

test('a Cloud brain chosen again from Home while Cloud is unreachable opens by itself once Cloud answers', async () => {
  const window = await leftOpenCloudBrainForHome();
  const reconnect = window.cutOffCloudP();
  await window.navigate('p');
  await expect.element(couldNotOpen()).toBeVisible();

  reconnect();

  await expect.element(page.getByRole('treeitem', { name: 'P doc.md' })).toBeVisible();
  await expect.element(couldNotOpen()).not.toBeInTheDocument();
});

test('a Cloud brain chosen from Home while this computer is offline says it could not open and offers to try again', async () => {
  const window = await leftOpenCloudBrainForHome();
  const connection = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => connection.mockRestore());
  const reconnect = window.cutOffCloudP();
  await window.navigate('p');
  await expect.element(couldNotOpen()).toBeVisible();

  const comeBack = () => {
    connection.mockReturnValue(true);
    reconnect();
  };
  document.addEventListener('click', comeBack, { capture: true, once: true });
  onTestFinished(() => document.removeEventListener('click', comeBack, { capture: true }));
  await page.getByRole('button', { name: 'Try again' }).click();

  await expect.element(page.getByRole('treeitem', { name: 'P doc.md' })).toBeVisible();
});
