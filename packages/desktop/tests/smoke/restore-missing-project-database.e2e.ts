import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { brainLocatorFileNames, LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot, localBrainsFolder } from '@inkeep/openknowledge-core/brain-discovery';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { Page } from '@playwright/test';
import { smokeDesktopProductName, smokeUserHomeDir } from './_helpers/app-product';
import { stopBackgroundHosts } from './_helpers/background-host-cleanup';
import { localBrainShownAt, openFolderInWindow } from './_helpers/brain-window';
import { reapDetachedServers } from './_helpers/electron-cleanup';
import { resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import {
  closeAppForRelaunch,
  editorBody,
  launchOnSeededProfile,
  openBrainDocument,
  readAppStateFile,
  SEEDED_NOTE,
  type SeededBrainProfile,
  seedBrainProfile,
} from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const SEEDED_PROSE = 'Prose for the checker to look at.';

function brainDatabases(tmpHome: string): string[] {
  return readdirSync(tmpHome)
    .filter((name) => name.startsWith('.openknowledge'))
    .flatMap((name) => {
      const brainsDir = localBrainsFolder(join(tmpHome, name));
      if (!existsSync(brainsDir)) return [];
      return readdirSync(brainsDir)
        .map((id) => join(brainsDir, id, 'project.sqlite'))
        .filter((path) => existsSync(path));
    });
}

async function recentDeviceBrains(page: Page): Promise<string[]> {
  const entries = await page.evaluate(async () => {
    const landing = window.okDesktop?.landing;
    if (landing === undefined) throw new Error('This page has no landing bridge');
    return landing.recentBrains();
  });
  return entries.flatMap(({ brain }) => (brain.host === 'device' ? [brain.brainId] : []));
}

async function showBrainThenQuit(
  profile: SeededBrainProfile,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<DeviceBrainId> {
  const app = await launchOnSeededProfile(profile, {
    onLaunch: (launched) => captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [] }),
  });
  const page = await waitForWindowByMode(app, 'main');
  const { brainId } = await openFolderInWindow(page, profile.projectDir, SEEDED_NOTE);
  await expect(editorBody(page)).toContainText(SEEDED_PROSE, { timeout: 30_000 });
  await expect
    .poll(() => recentDeviceBrains(page), {
      timeout: 30_000,
      message: 'main never listed the brain this window shows among its recent brains',
    })
    .toContain(brainId);
  await closeAppForRelaunch(app);
  expect(await stopBackgroundHosts([profile.tmpHome], 'quit')).toEqual([]);
  expect(await reapDetachedServers([profile.projectDir, profile.tmpHome])).toEqual([]);
  return brainId;
}

async function relaunchAtBrain(
  profile: SeededBrainProfile,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  brainId: DeviceBrainId,
): Promise<Page> {
  const app = await launchOnSeededProfile(profile, {
    onLaunch: (launched) =>
      captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs }),
  });
  const page = await waitForWindowByMode(app, 'main');
  await expect
    .poll(() => localBrainShownAt(page.url()), {
      timeout: 30_000,
      message: 'the relaunched window never went to the brain it showed when the app quit',
    })
    .toBe(brainId);
  return page;
}

function leaveAnEarlierReleaseState(profile: SeededBrainProfile) {
  const stateRoot = brainStateRoot(profile.projectDir, profile.tmpHome);
  const [currentName, earlierName] = brainLocatorFileNames(smokeDesktopProductName(TARGET));
  const current = join(stateRoot, OPENKNOWLEDGE_DIR, LOCAL_DIR, currentName);
  const earlier = join(profile.projectDir, OPENKNOWLEDGE_DIR, LOCAL_DIR, earlierName);
  const marker: unknown = JSON.parse(readFileSync(current, 'utf8'));
  mkdirSync(dirname(earlier), { recursive: true });
  copyFileSync(current, earlier);
  rmSync(stateRoot, { recursive: true });
  rmSync(join(smokeUserHomeDir(profile.tmpHome, TARGET), 'imports'), {
    recursive: true,
    force: true,
  });
  writeFileSync(
    join(profile.userDataDir, 'state.json'),
    JSON.stringify({ ...readAppStateFile(profile), savedWindows: null }),
  );
  return { current, earlier, marker };
}

test.describe('A brain’s window at the next start', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a restored window whose brain’s database is gone says the brain isn’t on this computer and drops it from recent brains', async ({
    captureStderrFor,
  }) => {
    const profile = seedBrainProfile('restore-missing-db');
    const brainId = await showBrainThenQuit(profile, captureStderrFor);
    const databases = brainDatabases(profile.tmpHome);
    expect(databases).toEqual([expect.stringContaining(brainId)]);
    for (const database of databases) rmSync(database);
    expect(brainDatabases(profile.tmpHome)).toEqual([]);

    const restored = await relaunchAtBrain(profile, captureStderrFor, brainId);
    await expect(
      restored.getByRole('heading', { name: "This brain isn't on this computer" }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(restored.getByRole('button', { name: 'Go to Home' })).toBeVisible();
    expect(await recentDeviceBrains(restored)).not.toContain(brainId);
    expect(brainDatabases(profile.tmpHome)).toEqual([]);
  });

  test('after an update from a release that kept its marker in the folder, the brain opens on its page and the marker leaves the folder', async ({
    captureStderrFor,
  }) => {
    const profile = seedBrainProfile('earlier-marker');
    const brainId = await showBrainThenQuit(profile, captureStderrFor);
    const { current, earlier, marker } = leaveAnEarlierReleaseState(profile);

    const page = await relaunchAtBrain(profile, captureStderrFor, brainId);
    await openBrainDocument(page, SEEDED_NOTE);
    await expect(editorBody(page)).toContainText(SEEDED_PROSE, { timeout: 30_000 });
    expect(JSON.parse(readFileSync(current, 'utf8'))).toEqual(marker);
    expect(existsSync(earlier)).toBe(false);
  });
});
