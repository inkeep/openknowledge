import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForLocalBrainRoute } from './_helpers/brain-window';
import {
  launchWithPicks,
  pickLocation,
  showNewBrainDialog,
  typeBrainName,
} from './_helpers/create-new-dialog';
import { resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import { closeAppForRelaunch } from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

test.describe('Where New brain offers to put a brain', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('after a relaunch it offers the folder the last brain was made in, and inside that brain it offers to open it instead', async ({
    captureStderrFor,
  }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-new-brain-location-')));
    const parent = join(home, 'brains');
    mkdirSync(parent);
    const firstBrain = join(parent, 'First');

    const first = await launchWithPicks(home, parent);
    captureStderrFor(first, { home, cleanupDirs: [home] });
    const firstPage = await waitForWindowByMode(first, 'main');
    await showNewBrainDialog(firstPage);
    await pickLocation(firstPage, parent);
    await typeBrainName(firstPage, 'First');
    await firstPage.getByTestId('create-submit').click();
    const firstBrainId = await waitForLocalBrainRoute(firstPage);
    expect(existsSync(firstBrain)).toBe(true);
    await closeAppForRelaunch(first);

    const insideFirst = join(firstBrain, 'drafts');
    mkdirSync(insideFirst);
    const second = await launchWithPicks(home, insideFirst);
    captureStderrFor(second, { home, cleanupDirs: [] });
    const page = await waitForWindowByMode(second, 'main');
    expect(await waitForLocalBrainRoute(page)).toBe(firstBrainId);
    await showNewBrainDialog(page);
    await expect(page.getByTestId('create-location-display')).toHaveText(parent, {
      timeout: 15_000,
    });
    await typeBrainName(page, 'Second');
    await expect(page.getByTestId('create-target-caption')).toContainText(join(parent, 'Second'));
    await expect(page.getByTestId('create-submit')).toBeEnabled();

    await test.step('a location inside the first brain', async () => {
      await pickLocation(page, insideFirst);
      await expect(page.getByTestId('create-banner-nested')).toContainText(
        'This location is inside First',
        { timeout: 15_000 },
      );
      await expect(page.getByTestId('create-submit')).toBeDisabled();
      await page.getByRole('button', { name: 'Open First', exact: true }).click();
      await expect(page.getByTestId('create-project-dialog')).toHaveCount(0, { timeout: 15_000 });
      expect(await waitForLocalBrainRoute(page)).toBe(firstBrainId);
      expect(existsSync(join(insideFirst, 'Second'))).toBe(false);
    });
  });
});
