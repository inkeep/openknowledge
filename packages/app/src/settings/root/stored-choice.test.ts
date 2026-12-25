import type { SettingsList, SettingsReading } from '@inkeep/openknowledge-core/settings';
import { describe, expect, test } from 'vitest';
import { observesStoredChoice, storedChoice, UNUSABLE_CHOICE } from './stored-choice';

const NAME = 'appearance.theme';
const CHANGEABLE = { change: { allowed: true, reasons: [] } };

function served(value: unknown, source: string): SettingsReading<SettingsList> {
  return { settings: { [NAME]: { value, source, capabilities: CHANGEABLE } } };
}

const UNREADABLE: SettingsReading<SettingsList> = {
  ...served('system', 'unreadable'),
  unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: 1, column: 1 },
};
const UNRECOGNIZED: SettingsReading<SettingsList> = {
  settings: {},
  unrecognized: { [NAME]: { value: 'future', source: 'chosen', capabilities: CHANGEABLE } },
};

describe('what a read says about a change whose answer was lost', () => {
  test.each([
    { read: 'a chosen value', reading: served('dark', 'chosen'), choice: 'dark', told: true },
    { read: 'the default', reading: served('system', 'default'), choice: undefined, told: true },
    {
      read: 'a value the setting cannot use',
      reading: served('system', 'unusable'),
      choice: UNUSABLE_CHOICE,
      told: true,
    },
    {
      read: 'a value this version does not know',
      reading: UNRECOGNIZED,
      choice: UNUSABLE_CHOICE,
      told: true,
    },
    {
      read: 'a source this version does not know',
      reading: served('dark', 'future-source'),
      choice: UNUSABLE_CHOICE,
      told: false,
    },
    { read: 'no such setting', reading: { settings: {} }, choice: undefined, told: false },
    { read: 'an unreadable file', reading: UNREADABLE, choice: UNUSABLE_CHOICE, told: false },
  ])('$read tells whether the change was stored: $told', ({ reading, choice, told }) => {
    expect(storedChoice(reading, NAME)).toBe(choice);
    expect(observesStoredChoice(reading, NAME)).toBe(told);
  });
});
