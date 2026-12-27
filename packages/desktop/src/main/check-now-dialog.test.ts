import { fileURLToPath } from 'node:url';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import { describe, expect, test, vi } from 'vitest';
import {
  type CheckNowResult,
  MANUAL_CHECK_TIMED_OUT_MESSAGE,
  UPDATE_CHECK_FAILED_MESSAGE,
  UPDATE_DOWNLOAD_FAILED_MESSAGE,
} from './auto-updater.ts';
import { showCheckNowResultDialog } from './check-now-dialog.ts';
import { createMenuTranslator } from './main-i18n.ts';
import { type MenuTranslator, translateEnglish } from './menu-translator.ts';

const RELEASES_URL = 'https://example.test/releases';

const READY: CheckNowResult = {
  kind: 'ready-to-install',
  currentVersion: '1.4.0',
  stagedVersion: '1.5.0',
  relaunch: 'available',
};

const MANUAL: CheckNowResult = {
  kind: 'available',
  currentVersion: '1.4.0',
  latestVersion: '1.5.0',
  download: 'manual',
};

function dialogDeps(
  parent: BrowserWindow | null,
  response = 0,
  platform: NodeJS.Platform = 'darwin',
  translate: MenuTranslator = translateEnglish,
) {
  return {
    host: { showMessageBox: vi.fn(async () => ({ response, checkboxChecked: false })) },
    parent,
    releasesUrl: RELEASES_URL,
    productName: 'OpenKnowledge Cloud',
    platform,
    translate,
    openExternal: vi.fn(async () => {}),
  };
}

const RESULTS: {
  label: string;
  result: CheckNowResult;
  title: string;
  message: string;
  buttons: string[];
}[] = [
  {
    label: 'up to date',
    result: { kind: 'not-available', currentVersion: '1.4.0' },
    title: 'Up to Date',
    message: "You're on the latest version of OpenKnowledge.",
    buttons: ['OK'],
  },
  {
    label: 'no Cloud release listed',
    result: { kind: 'release-not-listed', currentVersion: '1.4.0' },
    title: "Can't Confirm You're Up to Date",
    message: "OpenKnowledge can't tell whether a newer version is available.",
    buttons: ['Download Manually', 'OK'],
  },
  {
    label: 'update downloading',
    result: { ...MANUAL, download: 'background' },
    title: 'Update Available',
    message: 'OpenKnowledge 1.5.0 is available.',
    buttons: ['OK'],
  },
  {
    label: 'update available with automatic updates off',
    result: MANUAL,
    title: 'Update Available',
    message: 'OpenKnowledge 1.5.0 is available.',
    buttons: ['Download Manually', 'OK'],
  },
  {
    label: 'update ready to relaunch',
    result: READY,
    title: 'Update Ready',
    message: 'OpenKnowledge 1.5.0 is downloaded and ready.',
    buttons: ['Quit and Restart', 'Later'],
  },
  {
    label: 'update already installing',
    result: { ...READY, relaunch: 'installing' },
    title: 'Update Ready',
    message: 'OpenKnowledge 1.5.0 is downloaded and ready.',
    buttons: ['OK'],
  },
  {
    label: 'update downloaded but not pending',
    result: { ...READY, relaunch: 'not-pending' },
    title: 'Update Downloaded',
    message: 'OpenKnowledge 1.5.0 was downloaded.',
    buttons: ['OK'],
  },
  {
    label: 'updater inactive',
    result: { kind: 'updater-inactive' },
    title: "Updates Aren't Available",
    message: "This copy of OpenKnowledge can't update itself.",
    buttons: ['OK'],
  },
  {
    label: 'download failed',
    result: { kind: 'download-failed', latestVersion: '1.5.0', message: 'disk full' },
    title: "Couldn't Download the Update",
    message: "OpenKnowledge 1.5.0 couldn't be downloaded.",
    buttons: ['Download Manually', 'OK'],
  },
  {
    label: 'check failed',
    result: { kind: 'error', reason: 'other', message: 'offline' },
    title: "Couldn't Check for Updates",
    message: "OpenKnowledge couldn't check for updates right now.",
    buttons: ['Download Manually', 'OK'],
  },
  {
    label: 'restart blocked by Cloud sync',
    result: { kind: 'relaunch-failed', stagedVersion: '1.5.0', reason: 'cloud-drain-incomplete' },
    title: "Couldn't Restart to Update",
    message: "OpenKnowledge 1.5.0 couldn't be installed yet.",
    buttons: ['OK'],
  },
  {
    label: 'restart for a build no longer pending',
    result: { kind: 'relaunch-failed', stagedVersion: '1.5.0', reason: 'no-longer-pending' },
    title: "Couldn't Restart to Update",
    message: 'OpenKnowledge 1.5.0 is no longer ready to install.',
    buttons: ['OK'],
  },
  {
    label: 'install waiting for agents',
    result: { kind: 'waiting-for-agents', stagedVersion: '1.5.0' },
    title: 'Update Waiting for Agents',
    message: 'OpenKnowledge 1.5.0 installs when your agents finish.',
    buttons: ['OK'],
  },
  {
    label: 'update ready while its relaunch waits for agents',
    result: { ...READY, relaunch: 'waiting-for-agents' },
    title: 'Update Waiting for Agents',
    message: 'OpenKnowledge 1.5.0 installs when your agents finish.',
    buttons: ['OK'],
  },
];

describe('showCheckNowResultDialog', () => {
  test.each(RESULTS)(
    'shows the $label result when no window is open',
    ({ result, title, message, buttons }) => {
      const deps = dialogDeps(null);
      void showCheckNowResultDialog(result, deps);
      expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title, message, buttons }),
      );
    },
  );

  test.each(RESULTS)(
    'the $label result is in the app language, apart from the reason a system gives',
    ({ result }) => {
      const translate: MenuTranslator = (message, values) =>
        `[fr] ${translateEnglish(message, values)}`;
      const deps = dialogDeps(null, 1, 'darwin', translate);
      void showCheckNowResultDialog(result, deps);
      const [[options]] = deps.host.showMessageBox.mock.calls as unknown as [[MessageBoxOptions]];
      const { title = '', message, detail = '', buttons = [] } = options;
      const said = [title, message, detail, ...buttons].filter((text) => text !== '');
      const systemReason = 'message' in result ? result.message : undefined;
      expect(
        said.filter((text) => !text.startsWith('[fr] ') && text !== 'OK' && text !== systemReason),
      ).toEqual([]);
    },
  );

  test.each<{ label: string; result: CheckNowResult; says: RegExp }>([
    {
      label: 'a check that timed out',
      result: { kind: 'error', reason: 'timed-out', message: MANUAL_CHECK_TIMED_OUT_MESSAGE },
      says: /^\[fr\] The update check took too long/,
    },
    {
      label: 'a check that failed without a reason',
      result: { kind: 'error', reason: 'other', message: UPDATE_CHECK_FAILED_MESSAGE },
      says: /^\[fr\] The update check failed\./,
    },
    {
      label: 'a check that needs a restart',
      result: { kind: 'error', reason: 'restart-needed', message: 'unused' },
      says: /^\[fr\] OpenKnowledge is still waiting .*https:\/\/example\.test/,
    },
    {
      label: 'a check that failed for a reason the system gives',
      result: { kind: 'error', reason: 'other', message: 'offline' },
      says: /^offline$/,
    },
    {
      label: 'a download that failed',
      result: {
        kind: 'download-failed',
        latestVersion: '1.5.0',
        message: UPDATE_DOWNLOAD_FAILED_MESSAGE,
      },
      says: /^\[fr\] Try Check for updates/,
    },
    {
      label: 'a download that failed for a reason the system gives',
      result: { kind: 'download-failed', latestVersion: '1.5.0', message: 'disk full' },
      says: /^disk full$/,
    },
    {
      label: 'a restart held by unsaved Cloud edits',
      result: { kind: 'relaunch-failed', stagedVersion: '1.5.0', reason: 'cloud-recovery-held' },
      says: /^\[fr\] .*unsaved edits.*Keep the background process running/,
    },
    {
      label: 'a restart while Cloud sync has not stopped',
      result: { kind: 'relaunch-failed', stagedVersion: '1.5.0', reason: 'cloud-drain-incomplete' },
      says: /^\[fr\] .*couldn't confirm that Cloud sync stopped/,
    },
  ])('$label is explained, in the app language unless the system said it', ({ result, says }) => {
    const translate: MenuTranslator = (text, values) => `[fr] ${translateEnglish(text, values)}`;
    const deps = dialogDeps(null, 1, 'darwin', translate);
    void showCheckNowResultDialog(result, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ detail: expect.stringMatching(says) }),
    );
  });

  test('attaches the dialog to an open window', () => {
    const parent = { isDestroyed: () => false } as unknown as BrowserWindow;
    const deps = dialogDeps(parent);
    void showCheckNowResultDialog({ kind: 'not-available', currentVersion: '1.4.0' }, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      parent,
      expect.objectContaining({ title: 'Up to Date' }),
    );
  });

  test.each([
    { button: 'Quit and Restart', response: 0, answer: 'relaunch' },
    { button: 'Later', response: 1, answer: 'dismiss' },
  ])(
    'Update Ready answers $answer when $button is chosen with no window open',
    async ({ response, answer }) => {
      await expect(showCheckNowResultDialog(READY, dialogDeps(null, response))).resolves.toBe(
        answer,
      );
    },
  );

  test.each(['darwin', 'win32'] as const)(
    'Update Ready on %s says quitting installs the update',
    (platform) => {
      const deps = dialogDeps(null, 0, platform);
      void showCheckNowResultDialog(READY, deps);
      expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          detail:
            'Quit and restart now to install it, or it installs the next time you quit OpenKnowledge.',
        }),
      );
    },
  );

  test.each(['darwin', 'win32'] as const)(
    'Update Ready on %s while updates are paused says why quitting does not install it',
    async (platform) => {
      const deps = dialogDeps(null, 0, platform);
      await expect(
        showCheckNowResultDialog({ ...READY, installOnQuit: 'paused' }, deps),
      ).resolves.toBe('relaunch');
      expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          title: 'Update Ready',
          buttons: ['Quit and Restart', 'Later'],
          detail: "Automatic updates are paused until this device's settings file can be read.",
        }),
      );
    },
  );

  test('Update Ready on Linux says only Quit and Restart installs the update', () => {
    const deps = dialogDeps(null, 0, 'linux');
    void showCheckNowResultDialog(READY, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail:
          "Quit and restart to install it. You'll be asked for your password to authorize the install. Quitting without restarting doesn't install it.",
      }),
    );
  });

  test('Update Ready shows every label in the app language', () => {
    const translate: MenuTranslator = (message, values) =>
      `[fr] ${translateEnglish(message, values)}`;
    const deps = dialogDeps(null, 0, 'linux', translate);
    void showCheckNowResultDialog(READY, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: '[fr] Update Ready',
        message: '[fr] OpenKnowledge 1.5.0 is downloaded and ready.',
        detail: expect.stringMatching(/^\[fr\] Quit and restart to install it\./),
        buttons: ['[fr] Quit and Restart', '[fr] Later'],
      }),
    );
  });

  test('Update Downloaded on macOS says quitting may install the update', () => {
    const deps = dialogDeps(null, 0, 'darwin');
    void showCheckNowResultDialog({ ...READY, relaunch: 'not-pending' }, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail: `It may install the next time you quit OpenKnowledge. If it doesn't, download the latest build from ${RELEASES_URL}.`,
      }),
    );
  });

  test('Update Downloaded on Linux points to the releases page without promising an install on quit', () => {
    const deps = dialogDeps(null, 0, 'linux');
    void showCheckNowResultDialog({ ...READY, relaunch: 'not-pending' }, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail: `To install it, download the latest build from ${RELEASES_URL}.`,
      }),
    );
  });

  const WAITING_FOR_AGENTS_IN_FRENCH = {
    title: '[fr] Update Waiting for Agents',
    message: '[fr] OpenKnowledge 1.5.0 installs when your agents finish.',
    detail:
      '[fr] Some agent chats are still running. Answer any that need you in OpenKnowledge, or choose Relaunch now there to stop them and install.',
  };

  test.each<{
    label: string;
    result: CheckNowResult;
    title: string;
    message: string;
    detail: string;
  }>([
    {
      label: 'installing',
      result: { ...READY, relaunch: 'installing' },
      title: '[fr] Update Ready',
      message: '[fr] OpenKnowledge 1.5.0 is downloaded and ready.',
      detail: '[fr] OpenKnowledge is already restarting to install it.',
    },
    {
      label: 'not-pending',
      result: { ...READY, relaunch: 'not-pending' },
      title: '[fr] Update Downloaded',
      message: '[fr] OpenKnowledge 1.5.0 was downloaded.',
      detail: `[fr] To install it, download the latest build from ${RELEASES_URL}.`,
    },
    {
      label: 'waiting-for-agents relaunch',
      result: { ...READY, relaunch: 'waiting-for-agents' },
      ...WAITING_FOR_AGENTS_IN_FRENCH,
    },
    {
      label: 'waiting-for-agents',
      result: { kind: 'waiting-for-agents', stagedVersion: '1.5.0' },
      ...WAITING_FOR_AGENTS_IN_FRENCH,
    },
  ])('the $label dialog is in the app language', ({ result, title, message, detail }) => {
    const translate: MenuTranslator = (text, values) => `[fr] ${translateEnglish(text, values)}`;
    const deps = dialogDeps(null, 0, 'linux', translate);
    void showCheckNowResultDialog(result, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title, message, detail }),
    );
  });

  test('a paused manual offer explains the file problem in the selected language', async () => {
    const catalogs = fileURLToPath(new URL('../../../app/src/locales/', import.meta.url));
    const deps = dialogDeps(null, 1, 'darwin', createMenuTranslator(catalogs, 'fr'));
    await showCheckNowResultDialog({ ...MANUAL, download: 'paused' }, deps);
    expect(deps.host.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        detail:
          'Les mises à jour automatiques sont suspendues tant que le fichier de paramètres de cet appareil ne peut pas être lu.',
      }),
    );
  });

  test.each(['manual', 'paused', 'unconfirmed'] as const)(
    'Download Manually opens the releases page with no window open while %s',
    async (download) => {
      const deps = dialogDeps(null, 0);
      await expect(showCheckNowResultDialog({ ...MANUAL, download }, deps)).resolves.toBe(
        'dismiss',
      );
      expect(deps.openExternal).toHaveBeenCalledExactlyOnceWith(RELEASES_URL);
    },
  );

  test.each([
    { kind: 'download-failed', latestVersion: '1.5.0', message: 'disk full' },
    { kind: 'error', reason: 'other', message: 'offline' },
  ] as const)(
    'a failed $kind offers Download Manually, which opens the download page',
    async (result) => {
      const deps = dialogDeps(null, 0);
      await expect(showCheckNowResultDialog(result, deps)).resolves.toBe('dismiss');
      expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'warning' }),
      );
      expect(deps.openExternal).toHaveBeenCalledExactlyOnceWith(RELEASES_URL);
    },
  );

  test('Download Manually opens the download page when no Cloud release is listed', async () => {
    const deps = dialogDeps(null, 0);
    await expect(
      showCheckNowResultDialog({ kind: 'release-not-listed', currentVersion: '1.4.0' }, deps),
    ).resolves.toBe('dismiss');
    expect(deps.openExternal).toHaveBeenCalledExactlyOnceWith(RELEASES_URL);
  });

  test('no Cloud release listed on macOS names the installed version and offers the latest version', () => {
    const deps = dialogDeps(null, 1, 'darwin');
    void showCheckNowResultDialog(
      { kind: 'release-not-listed', currentVersion: '0.85.1-cloud.7' },
      deps,
    );
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail:
          'You have OpenKnowledge 0.85.1-cloud.7. No OpenKnowledge Cloud release is listed among the newest releases. Choose Download Manually to get the latest version.',
      }),
    );
  });

  test('no release listed names the running app, such as Beta, not Cloud', () => {
    const deps = { ...dialogDeps(null, 1, 'darwin'), productName: 'OpenKnowledge Beta' };
    void showCheckNowResultDialog(
      { kind: 'release-not-listed', currentVersion: '1.0.3-beta.2' },
      deps,
    );
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail:
          'You have OpenKnowledge 1.0.3-beta.2. No OpenKnowledge Beta release is listed among the newest releases. Choose Download Manually to get the latest version.',
      }),
    );
  });

  test('no Cloud release listed on Linux offers the same manual download', () => {
    const deps = dialogDeps(null, 1, 'linux');
    void showCheckNowResultDialog(
      { kind: 'release-not-listed', currentVersion: '0.85.1-cloud.7' },
      deps,
    );
    expect(deps.host.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail:
          'You have OpenKnowledge 0.85.1-cloud.7. No OpenKnowledge Cloud release is listed among the newest releases. Choose Download Manually to get the latest version.',
      }),
    );
  });
});
