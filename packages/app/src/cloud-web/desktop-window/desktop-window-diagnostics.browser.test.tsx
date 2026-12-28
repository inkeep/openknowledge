import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopLocalDiagnosticRecorder } from '@/lib/local-diagnostics/install-desktop-recorder';
import { isLocalDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import { heldSettingEntry } from '@/settings/root/setting-reader';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

afterEach(() => {
  cleanup();
  installDesktopLocalDiagnosticRecorder()();
  queryClient.clear();
});

test('a desktop window records while the device recording switch is on, and stops when it is turned off', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/appearance',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
  });
  await opened.shownAt('/~/account/appearance');
  await expect.poll(() => isLocalDiagnosticRecording()).toBe(true);

  const thisComputer = clients().thisComputer;
  if (thisComputer === null) throw new Error('The desktop window has no this-computer clients.');
  await thisComputer.deviceSettings.change({ set: { 'diagnostics.record': false } }, false);
  await act(async () => opened.endpoint.sendEvent('settings'));

  await expect.poll(() => isLocalDiagnosticRecording()).toBe(false);
});

test('a desktop window whose device settings file or recording setting becomes unreadable keeps the last recording choice it read, and uses the default until it has read one', async () => {
  type RecordReading = [value: boolean, source: 'chosen' | 'unusable' | 'unreadable'];
  let [value, source]: RecordReading = [true, 'unreadable'];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/appearance',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('device.settings.get', () => {
        const readable = source !== 'unreadable';
        return {
          settings: {
            'diagnostics.record': {
              value,
              source,
              capabilities: {
                change: { allowed: readable, reasons: readable ? [] : ['settings_unreadable'] },
              },
            },
          },
          ...(readable
            ? {}
            : {
                unreadable: {
                  file: 'settings.yml',
                  message: 'Invalid YAML',
                  line: null,
                  column: null,
                },
              }),
        };
      });
    },
  });
  const readAgain = async (...reading: RecordReading) => {
    [value, source] = reading;
    await act(async () => opened.endpoint.sendEvent('settings'));
    await expect
      .poll(() => heldSettingEntry('diagnostics.record', null))
      .toMatchObject({ value, source });
  };
  await opened.shownAt('/~/account/appearance');
  await expect.poll(() => isLocalDiagnosticRecording()).toBe(true);

  await readAgain(false, 'chosen');
  expect(isLocalDiagnosticRecording()).toBe(false);
  await readAgain(true, 'unreadable');
  expect(isLocalDiagnosticRecording()).toBe(false);
  await readAgain(true, 'unusable');
  expect(isLocalDiagnosticRecording()).toBe(false);
  await readAgain(true, 'chosen');
  expect(isLocalDiagnosticRecording()).toBe(true);
});
