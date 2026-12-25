import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { ElectronApplication, Page } from '@playwright/test';
import { desktopLaunchOptions, resolveDesktopTarget } from './launch-desktop';
import { launchDesktopInHome } from './launch-in-home';
import { pickedFoldersEnv } from './local-brains';
import { userDataDirFor } from './platform-gate';
import { expect } from './smoke-test';

export const THIS_MAC_HOME_ADDRESS = `${APP_SHELL_ORIGIN}/this-device/`;

export function launchWithPicks(
  home: string,
  firstPick: string,
  ...laterPicks: readonly string[]
): Promise<ElectronApplication> {
  return launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: resolveDesktopTarget(),
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      timeout: 30_000,
      env: { OK_DESKTOP_E2E_SMOKE: '1', ...pickedFoldersEnv(firstPick, ...laterPicks) },
    }),
  );
}

export function homeNewBrainButton(page: Page) {
  return page.getByRole('main').getByRole('button', { name: /^New brain/ });
}

export async function showNewBrainDialog(page: Page): Promise<void> {
  await page.goto(THIS_MAC_HOME_ADDRESS, { timeout: 30_000 });
  await homeNewBrainButton(page).click({ timeout: 30_000 });
  await expect(page.getByTestId('create-project-dialog')).toBeVisible({ timeout: 15_000 });
}

export async function pickLocation(page: Page, picked: string): Promise<void> {
  await page.getByTestId('create-browse').click();
  await expect(page.getByTestId('create-location-display')).toContainText(picked, {
    timeout: 15_000,
  });
}

export async function typeBrainName(page: Page, name: string): Promise<void> {
  const nameInput = page.getByTestId('create-name');
  await expect(nameInput).toBeVisible({ timeout: 5_000 });
  await nameInput.fill(name);
}
