import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { currentDesktopProduct } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  cloudFederatedMcpPointerPath,
  readAccountNameAtStart,
  readSettingsAtStart,
  type SettingsAtStart,
} from '@inkeep/openknowledge-core/server';
import {
  type AccountSettingName,
  DEFAULT_DIAGNOSTICS_RECORD,
  type DeviceSettingName,
  type DeviceSettingValue,
} from '@inkeep/openknowledge-core/settings';

const appSignedIn = (home: string) => existsSync(cloudFederatedMcpPointerPath(home));

const settingsPaths = (home: string) => backgroundHostPaths(currentDesktopProduct(), home);

function readCliSettings<const Names extends readonly (AccountSettingName | DeviceSettingName)[]>(
  names: Names,
  home = homedir(),
) {
  const settings = readSettingsAtStart(settingsPaths(home), names);
  if (settings.problems.length > 0)
    process.stderr.write(
      `OpenKnowledge settings: ${settings.problems.join('; ')}. Using the default for affected settings.\n`,
    );
  return settings;
}

export function cliSettingsAtStart<
  const Names extends readonly (AccountSettingName | DeviceSettingName)[],
>(names: Names, home = homedir()): SettingsAtStart<Names>['values'] {
  return readCliSettings(names, home).values;
}

export interface FolderSettingsAtStart {
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  readonly skipAgedDiagnosticsCleanup?: true;
  readonly personName: string | undefined;
}

export function folderSettingsAtStart(home = homedir()): FolderSettingsAtStart {
  const { device, values } = readCliSettings(['diagnostics.record', 'person.name'], home);
  const entry = device.settings['diagnostics.record'];
  const accountName = appSignedIn(home) ? readAccountNameAtStart(settingsPaths(home)) : undefined;
  const personName = accountName ?? values['person.name'] ?? undefined;
  return !device.unreadable && (entry?.source === 'chosen' || entry?.source === 'default')
    ? { diagnosticsRecord: entry.value, personName }
    : {
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        skipAgedDiagnosticsCleanup: true,
        personName,
      };
}
