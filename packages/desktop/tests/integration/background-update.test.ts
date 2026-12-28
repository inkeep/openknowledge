import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { type AppUpdater, NsisUpdater } from 'electron-updater';
import { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper';
import { expect, test, vi } from 'vitest';
import { startAutoUpdater } from '../../src/main/auto-updater.ts';
import { installCloudCloseGuard } from '../../src/main/cloud/close-guard.ts';
import { emptyState } from '../../src/main/state-store.ts';
import { createUpdatePreparation } from '../../src/main/update-preparation.ts';
import { FakeUpdater, startCloudUpdateSettings } from './update-settings.test-helper.ts';

vi.mock(import('@inkeep/openknowledge-daemon/bindings'), () => ({}));

for (const platform of ['win32', 'darwin'] as const) {
  test.for([
    'ordinary',
    'a start while it quits',
    'a start while Cloud sync stops, without the icon',
    'icon Quit',
    'a cancelled icon Quit',
    'disabled',
    'cancelled',
    'nonzero exit',
    'late download',
    'Relaunch',
  ] as const)(`${platform} background recovery after %s`, async (scenario, { onTestFinished }) => {
    const app = new EventEmitter();
    const launches: unknown[] = [];
    const onQuit = (listener: (code: number) => void) => app.once('quit', listener);
    let done = Promise.withResolvers<void>();
    class Setup extends NsisUpdater {
      override quitAndInstall() {
        this.install(false, this.autoRunAppAfterInstall);
        done.resolve();
      }
      override async checkForUpdates() {
        return null;
      }
      async stage() {
        const helper = new DownloadedUpdateHelper(tmpdir());
        const file = { url: 'setup.exe', sha512: '' };
        const info = {
          version: '1.2.3',
          files: [file],
          path: file.url,
          sha512: '',
          releaseDate: '',
        };
        await helper.setDownloadedFile(
          file.url,
          null,
          info,
          { url: new URL('https://example.org/setup.exe'), info: file },
          file.url,
          false,
        );
        this.downloadedUpdateHelper = helper;
        this.emit('update-downloaded', { ...info, downloadedFile: file.url });
        this.addQuitHandler();
      }
      protected override async spawnLog(command: string, args: string[]) {
        launches.push({
          command,
          args,
          resume: process.env.OK_UPDATE_RESUME_TRAY,
          open: process.env.OK_UPDATE_OPEN_APP,
        });
        return true;
      }
    }
    const setup = new Setup(null, {
      version: '1.2.2',
      name: 'OpenKnowledge',
      isPackaged: true,
      appUpdateConfigPath: '',
      userDataPath: tmpdir(),
      baseCachePath: tmpdir(),
      whenReady: async () => {},
      quit() {},
      relaunch() {},
      onQuit,
    });
    setup.logger = null;
    const updater: AppUpdater | FakeUpdater = platform === 'win32' ? setup : new FakeUpdater();
    const nativeUpdater = Object.assign(new EventEmitter(), {
      checkForUpdates() {
        nativeUpdater.emit('update-downloaded');
      },
    });
    for (const name of ['OK_UPDATE_RESUME_TRAY', 'OK_UPDATE_OPEN_APP'])
      vi.stubEnv(name, platform === 'win32' ? 'stale' : undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const startsWhileSyncStops = scenario === 'a start while Cloud sync stops, without the icon';
    const enabled = scenario !== 'disabled' && !startsWhileSyncStops;
    const { settings } = startCloudUpdateSettings(`background: {showIcon: ${enabled}}`);
    let state = emptyState();
    const preparation = createUpdatePreparation({
      selected: () => updates.installsOnQuit(),
      prepare: async () => undefined,
      handOffBeforeQuit: () => updates.handOffForQuit(),
      postponeQuit: () => false,
      blocked: (reason) => done.reject(reason),
      unexpectedFailure() {},
      restore() {},
      defer: setImmediate,
      quit: () => {
        if (!preparation.beforeQuit({ preventDefault() {} })) done.resolve();
      },
    });
    const updates = startAutoUpdater({
      updater,
      personalSettings: settings,
      ipcMain: { handle() {}, removeHandler() {} },
      readState: () => state,
      writeState: (next) => {
        state = next;
      },
      getPrimaryWindow: () => null,
      getAppVersion: () => '1.2.2',
      isPackaged: true,
      platform,
      nativeUpdater,
      prepareForInstall: preparation.prepare,
      captureInstallPreparation: preparation.capture,
      quit: {
        onQuit,
        preparedQuit: preparation.preparedQuit,
        startedAgain: preparation.startedAgain,
        showIcon: () => settings.iconSetting.read() === true,
        openMenuBar: (version: string) => launches.push({ menuAfterInstall: version }),
      },
    });
    onTestFinished(() => updates.destroy());
    if (scenario === 'late download') {
      expect(preparation.beforeQuit({ preventDefault() {} })).toBe(false);
    }
    if (updater instanceof FakeUpdater) {
      updater.quitAndInstall.mockImplementation(() => {
        launches.push('relaunch');
        done.resolve();
      });
      updater.emit('update-downloaded', { version: '1.2.3' });
    } else await setup.stage();
    expect(settings.iconSetting.read()).toBe(enabled);
    if (scenario === 'late download') {
      updates.destroy();
      app.emit('quit', 0);
      expect(launches).toEqual([]);
      return;
    }
    if (scenario === 'Relaunch') {
      expect((await updates.updateFromCli(true)).action).toBe('installing');
      await done.promise;
      updates.recordInstallHandoffOnQuit();
      updates.destroy();
      app.emit('quit', 0);
      expect(process.env.OK_UPDATE_RESUME_TRAY).toBeUndefined();
      expect(launches).toEqual(
        platform === 'darwin'
          ? ['relaunch']
          : [{ command: 'setup.exe', args: ['--updated', '--force-run'] }],
      );
      return;
    }
    if (scenario === 'icon Quit' || scenario === 'a cancelled icon Quit') {
      const guard = installCloudCloseGuard({
        onWindowCreated() {},
        onBeforeQuit() {},
        canAsk: () => true,
        holdsUnload: async () => false,
        signal() {},
        bringForward() {},
        quit: preparation.requestQuit,
        pageRuns: async () => {},
        now: () => 0,
      });
      expect(await guard.askForQuit()).toBe('agreed');
      guard.quitAsAgreed();
    }
    if (scenario === 'a cancelled icon Quit') {
      await done.promise;
      expect(preparation.preparedQuit()).toBe('icon');
      preparation.noteStart();
      preparation.cancel();
      done = Promise.withResolvers<void>();
    }
    if (scenario !== 'icon Quit')
      expect(preparation.beforeQuit({ preventDefault() {} })).toBe(true);
    if (startsWhileSyncStops) {
      expect(preparation.preparedQuit()).toBeNull();
      preparation.noteStart();
    }
    await done.promise;
    updates.recordInstallHandoffOnQuit();
    if (scenario === 'a start while it quits') preparation.noteStart();
    if (scenario === 'cancelled') preparation.cancel();
    updates.destroy();
    expect(process.env.OK_UPDATE_RESUME_TRAY).toBeUndefined();
    expect(launches).toEqual([]);
    app.emit('quit', scenario === 'nonzero exit' ? 1 : 0);
    if (scenario === 'cancelled' || scenario === 'nonzero exit') {
      expect(launches).toEqual([]);
      return;
    }
    const open = scenario === 'a start while it quits' || startsWhileSyncStops;
    const resume = scenario === 'ordinary' || scenario === 'a cancelled icon Quit';
    if (platform === 'darwin') {
      expect(launches).toEqual(resume || (open && enabled) ? [{ menuAfterInstall: '1.2.3' }] : []);
      return;
    }
    expect(launches).toEqual([
      {
        command: 'setup.exe',
        args: ['--updated', '/S'],
        resume: resume ? '1.2.3' : undefined,
        open: open ? '1.2.3' : undefined,
      },
    ]);
  });
}
