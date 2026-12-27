import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths, thisComputersSettingsFile } from '@inkeep/openknowledge-core/server';
import { DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { settingsFileStore } from '@inkeep/openknowledge-server';
import { describe, expect, onTestFinished, test } from 'vitest';
import { createDeviceSettings } from '../../../cli/src/background-host/endpoint/device-settings.ts';
import { NO_SETTINGS_CALLS } from '../../../cli/src/background-host/endpoint/me-settings.test-helper.ts';
import { createDesktopPersonalSettings } from './desktop-personal-settings.ts';
import {
  SIGNED_OUT,
  startAnsweringEndpoint,
} from './endpoint-client/endpoint-client.test-helper.ts';
import { createMainSettingsClient } from './endpoint-client/main-endpoint-client.ts';

function homeWithDeviceSettings(text: string) {
  const home = mkdtempSync(join(tmpdir(), 'ok-desktop-icon-setting-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.stateRoot, { recursive: true });
  writeFileSync(join(paths.stateRoot, 'settings.yml'), text);
  return paths;
}

function startedAt(paths: ReturnType<typeof backgroundHostPaths>) {
  const settings = createDesktopPersonalSettings({
    paths,
    translate: (source) => source,
    hasDeviceAuthority: true,
    applySpelling: () => undefined,
    refreshMenu: () => undefined,
    applyTheme: () => undefined,
    applyLanguage: () => undefined,
  });
  settings.start();
  return settings;
}

function startedWithDeviceSettings(text: string) {
  return startedAt(homeWithDeviceSettings(text));
}

type DeviceSettingsService = ReturnType<typeof createDeviceSettings>;

async function followedDeviceSettings(
  text: string,
  answer: (service: DeviceSettingsService) => DeviceSettingsService = (service) => service,
) {
  const paths = homeWithDeviceSettings(text);
  const settings = startedAt(paths);
  const store = thisComputersSettingsFile(paths);
  const service = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(store),
    changed() {},
  });
  const answering = await startAnsweringEndpoint(
    async () => SIGNED_OUT,
    {
      ...NO_SETTINGS_CALLS,
      read: async () => ({ kind: 'settings', settings: { settings: {}, savedThemesInUse: [] } }),
    },
    answer(service),
  );
  const endpoint = answering.endpoint.value;
  let settingsChanged = () => {};
  const stop = settings.follow({
    endpoint: { current: () => endpoint, subscribe: () => () => undefined },
    client: createMainSettingsClient(() => endpoint),
    changes: {
      onPersonalSettingsChanged: (listen) => {
        settingsChanged = listen;
        return () => {};
      },
    },
  });
  onTestFinished(stop);
  return { settings, store, service, settingsChanged: () => settingsChanged() };
}

describe('the icon setting the app reads from this computer', () => {
  test.each([true, false])('a stored %s reads as stored', (shown) => {
    const settings = startedWithDeviceSettings(`background:\n  showIcon: ${shown}\n`);
    expect(settings.iconSetting.read()).toBe(shown);
  });

  test('a settings file that cannot be read gives no icon value', () => {
    const settings = startedWithDeviceSettings('background:\n  showIcon: [\n');
    expect(settings.read('background.showIcon').state).toBe('unreadable');
    expect(settings.iconSetting.read()).toBeUndefined();
  });

  test('a settings file that stops being readable keeps the icon value last read from it', async () => {
    const { settings, store, settingsChanged } = await followedDeviceSettings(
      'background:\n  showIcon: true\n',
    );
    expect(settings.iconSetting.read()).toBe(true);

    writeFileSync(store.path, 'background:\n  showIcon: [\n');
    settingsChanged();

    await expect.poll(() => settings.read('background.showIcon').state).toBe('unreadable');
    expect(settings.iconSetting.read()).toBe(true);
  });

  test('an icon the app turns on reads as on once that is done, and as off once it is turned off elsewhere', async () => {
    const { settings, service, settingsChanged } = await followedDeviceSettings('');
    expect(settings.iconSetting.read()).not.toBe(true);

    await settings.iconSetting.turnOn();
    expect(settings.iconSetting.read()).toBe(true);

    await service.change({ set: { 'background.showIcon': false } });
    settingsChanged();
    await expect.poll(settings.iconSetting.read, { timeout: 10_000 }).toBe(false);
  });

  test('an icon turned on while an older reading arrives reads as on, also when it cannot be read again', async () => {
    const release = Promise.withResolvers<void>();
    let readable = true;
    const { settings, service, settingsChanged } = await followedDeviceSettings('', (real) => ({
      ...real,
      read: async () => {
        if (!readable) throw new Error('the settings cannot be read now');
        return real.read();
      },
      change: async (input) => {
        await release.promise;
        return real.change(input);
      },
    }));

    const turnedOn = settings.iconSetting.turnOn();
    await service.change({ set: { 'spelling.checkWhileTyping': false } });
    settingsChanged();
    await expect
      .poll(() => settings.read('spelling.checkWhileTyping').value, { timeout: 10_000 })
      .toBe(false);
    expect(settings.iconSetting.read()).toBe(false);
    readable = false;
    release.resolve();
    await turnedOn;

    expect(settings.read('background.showIcon').contactLost).toBe(true);
    expect(settings.iconSetting.read()).toBe(true);
  });
});

describe('the shell this computer saved for new Windows terminals', () => {
  test.each(['pwsh', 'windows-powershell', 'cmd', 'git-bash'] as const)(
    'a saved %s reaches the first terminal before the background host answers',
    (shell) => {
      const settings = startedWithDeviceSettings(`terminal:\n  windowsShell: ${shell}\n`);
      expect(settings.terminalWindowsShell('win32')).toBe(shell.replace('-', '_'));
    },
  );

  test.each(['windows_powershell', 'git_bash'] as const)(
    'a saved %s, as the local API spells it, reaches the first terminal',
    (shell) => {
      const settings = startedWithDeviceSettings(`terminal:\n  windowsShell: ${shell}\n`);
      expect(settings.read('terminal.windowsShell').answeredEntry?.source).toBe('chosen');
      expect(settings.terminalWindowsShell('win32')).toBe(shell);
    },
  );

  test.each([
    { saved: 'Automatic', text: 'terminal:\n  windowsShell: automatic\n', source: 'chosen' },
    { saved: 'nothing', text: 'background:\n  showIcon: true\n', source: 'default' },
    {
      saved: 'a program path',
      text: 'terminal:\n  windowsShell: C:\\Tools\\fish.exe\n',
      source: 'unusable',
    },
  ])('$saved saved gives new terminals no shell choice', ({ text, source }) => {
    const settings = startedWithDeviceSettings(text);
    expect(settings.read('terminal.windowsShell').answeredEntry?.source).toBe(source);
    expect(settings.terminalWindowsShell('win32')).toBeUndefined();
  });

  test('a settings file that cannot be read gives new terminals no shell choice', () => {
    const settings = startedWithDeviceSettings('terminal:\n  windowsShell: [\n');
    expect(settings.read('terminal.windowsShell').state).toBe('unreadable');
    expect(settings.terminalWindowsShell('win32')).toBeUndefined();
  });

  test('a setting not yet read gives new terminals no shell choice', () => {
    const settings = createDesktopPersonalSettings({
      paths: homeWithDeviceSettings('terminal:\n  windowsShell: git-bash\n'),
      translate: (source) => source,
      hasDeviceAuthority: true,
      applySpelling: () => undefined,
      refreshMenu: () => undefined,
      applyTheme: () => undefined,
      applyLanguage: () => undefined,
    });
    expect(settings.read('terminal.windowsShell').state).toBe('unanswered');
    expect(settings.terminalWindowsShell('win32')).toBeUndefined();
  });

  test.each(['darwin', 'linux'] as const)(
    'terminals on %s get no shell choice even with one saved',
    (platform) => {
      const settings = startedWithDeviceSettings('terminal:\n  windowsShell: git-bash\n');
      expect(settings.terminalWindowsShell('win32')).toBe('git_bash');
      expect(settings.terminalWindowsShell(platform)).toBeUndefined();
    },
  );
});

test('a changed interface language is applied without touching the languages spelling is checked in', async () => {
  const applied: unknown[] = [];
  const paths = homeWithDeviceSettings('spelling:\n  languages: [vi]\n');
  const settings = createDesktopPersonalSettings({
    paths,
    translate: (source) => source,
    hasDeviceAuthority: true,
    applySpelling: (_enabled, change) => applied.push(change),
    refreshMenu: () => undefined,
    applyTheme: () => undefined,
    applyLanguage: (language) => applied.push(language),
  });
  settings.start();
  let language = 'fr';
  const device = createDeviceSettings({
    settings: DEVICE_SETTINGS,
    store: settingsFileStore(thisComputersSettingsFile(paths)),
    changed() {},
  });
  const answering = await startAnsweringEndpoint(
    async () => SIGNED_OUT,
    {
      ...NO_SETTINGS_CALLS,
      read: async () => ({
        kind: 'settings',
        settings: {
          savedThemesInUse: [],
          settings: {
            'appearance.language': {
              value: language,
              source: 'chosen',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        },
      }),
    },
    device,
  );
  let settingsChanged = () => {};
  const stop = settings.follow({
    endpoint: { current: () => answering.endpoint.value, subscribe: () => () => undefined },
    client: createMainSettingsClient(() => answering.endpoint.value),
    changes: {
      onPersonalSettingsChanged: (listen) => {
        settingsChanged = listen;
        return () => {};
      },
    },
  });
  onTestFinished(stop);
  await expect.poll(() => applied).toContain('fr');
  language = 'es';
  settingsChanged();
  await expect.poll(() => applied).toContain('es');
  await device.change({ set: { 'spelling.languages': ['fr'] } });
  settingsChanged();
  await expect.poll(() => applied).toContainEqual({ kind: 'set', languages: ['fr'] });

  expect(applied).toEqual([
    { kind: 'set', languages: ['vi'] },
    'system',
    'fr',
    'es',
    { kind: 'set', languages: ['fr'] },
  ]);
});
