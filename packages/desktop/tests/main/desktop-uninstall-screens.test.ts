import type { UninstallIntent, UninstallScreenSpec } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  confirmDesktopUninstall,
  desktopUninstallConfirmNotice,
  desktopUninstallFailureNotice,
} from '../../src/main/desktop-uninstall.ts';
import {
  createDesktopUninstallScreens,
  type DesktopUninstallScreens,
  runDesktopUninstallFlow,
  type UninstallScreenWindowOptions,
} from '../../src/main/desktop-uninstall-screens.ts';

const FOLDERS = [
  { path: '/Users/dev/Notes', open: true, recent: true, running: true },
  { path: '/Users/dev/Work', open: false, recent: true, running: false },
  { path: '/Users/dev/Journal', open: false, recent: false, running: true },
];

const FAILURE = desktopUninstallFailureNotice({
  error: 'The cleanup helper could not start.',
  logPath: '/Users/dev/uninstall.log',
  logText: null,
});

function openedWindows() {
  const windows: (UninstallScreenWindowOptions & {
    press(intent: UninstallIntent): void;
    close(): void;
    open: boolean;
  })[] = [];
  const screens = createDesktopUninstallScreens({
    workArea: () => ({ width: 1440, height: 900 }),
    openWindow: async (options) => {
      const win = {
        isDestroyed: () => !shown.open,
        destroy: () => shown.close(),
      };
      const shown = {
        ...options,
        open: true,
        press: (intent: UninstallIntent) => options.onIntent(intent, win),
        close: () => {
          shown.open = false;
          options.onClosed?.();
        },
      };
      windows.push(shown);
      return win;
    },
  });
  const only = () => {
    const [win, ...others] = windows;
    if (win === undefined || others.length > 0)
      throw new Error(`expected one window, found ${windows.length}`);
    return win;
  };
  return { screens, only };
}

type Ask = (screens: DesktopUninstallScreens) => Promise<unknown>;

const askQuestion: Ask = (screens) => screens.notice(desktopUninstallConfirmNotice());
const askFailure: Ask = (screens) => screens.notice(FAILURE);
const askPicker: Ask = (screens) => screens.brainPicker(FOLDERS);
const askSurvey: Ask = (screens) => screens.feedback(undefined);

describe('what an uninstall window left without an answer means', () => {
  test.for<[string, Ask, unknown]>([
    ['the uninstall question is called off', askQuestion, false],
    ['a failure notice is acknowledged', askFailure, true],
    ['the folder picker is called off', askPicker, null],
    ['the survey goes on with nothing to send', askSurvey, {}],
  ])('%s when its window is closed or cannot load', async ([, ask, expected]) => {
    const { screens, only } = openedWindows();
    const closed = ask(screens);
    only().close();
    expect(await closed).toEqual(expected);

    const failing = createDesktopUninstallScreens({
      workArea: () => ({ width: 1440, height: 900 }),
      openWindow: () => Promise.reject(new Error('the page did not load')),
    });
    expect(await ask(failing)).toEqual(expected);
  });

  test('closing the folder picker never starts an uninstall', async () => {
    const { screens, only } = openedWindows();
    const outcome = confirmDesktopUninstall({
      candidates: FOLDERS,
      showBrainPicker: screens.brainPicker,
      showConfirmNotice: () => Promise.reject(new Error('the picker is the only question')),
    });
    only().close();
    expect(await outcome).toEqual({ proceed: false });
  });
});

describe('what an answer in an uninstall window means', () => {
  test.for<[string, Ask, UninstallIntent, unknown]>([
    ['the question, confirmed', askQuestion, { kind: 'notice-confirm' }, true],
    ['the question, cancelled', askQuestion, { kind: 'notice-cancel' }, false],
    ['a failure notice, confirmed', askFailure, { kind: 'notice-confirm' }, true],
    [
      'the picker, confirmed with two folders',
      askPicker,
      { kind: 'picker-confirm', selectedIndexes: [0, 2] },
      [FOLDERS[0], FOLDERS[2]],
    ],
    [
      'the picker, confirmed with no folder',
      askPicker,
      { kind: 'picker-confirm', selectedIndexes: [] },
      [],
    ],
    ['the picker, cancelled', askPicker, { kind: 'picker-cancel' }, null],
    [
      'the survey, sent',
      askSurvey,
      {
        kind: 'survey-send',
        reason: 'unreliable',
        note: ' it crashed ',
        email: 'dev@example.test',
      },
      { reason: 'unreliable', note: 'it crashed', email: 'dev@example.test' },
    ],
    ['the survey, skipped', askSurvey, { kind: 'survey-skip' }, {}],
  ])('%s', async ([, ask, intent, expected]) => {
    const { screens, only } = openedWindows();
    const answered = ask(screens);
    only().press(intent);
    expect(await answered).toEqual(expected);
    expect(only().open).toBe(false);
  });

  test('an answer that belongs to another screen leaves the window open and the question unanswered', async () => {
    const { screens, only } = openedWindows();
    const outcome = screens.brainPicker(FOLDERS);
    only().press({ kind: 'notice-confirm' });
    only().press({ kind: 'survey-skip' });
    expect(only().open).toBe(true);
    only().close();
    expect(await outcome).toBeNull();
  });
});

test.for<[string, Ask, UninstallScreenSpec]>([
  ['the question', askQuestion, { kind: 'notice', notice: desktopUninstallConfirmNotice() }],
  [
    'every folder, in the order an answer counts them',
    askPicker,
    { kind: 'picker', projects: FOLDERS },
  ],
  ['the survey with no address to offer', askSurvey, { kind: 'survey' }],
  [
    'the survey with the signed-in account’s address',
    (screens) => screens.feedback('dev@example.test'),
    { kind: 'survey', accountEmail: 'dev@example.test' },
  ],
])('the window is given %s', ([, ask, screen]) => {
  const { screens, only } = openedWindows();
  void ask(screens);
  expect(only().screen).toEqual(screen);
});

describe('the whole uninstall', () => {
  test('cleans the folders ticked in the picker and no others', async () => {
    const { screens, only } = openedWindows();
    const cleaned: string[][] = [];
    const uninstalled = runDesktopUninstallFlow({
      candidates: FOLDERS,
      screens,
      logPath: '/Users/dev/uninstall.log',
      collectFeedback: async () => {},
      launchHandoff: async (brainPaths) => {
        cleaned.push(brainPaths);
        return { ok: true };
      },
      suppressAutoInstallOnQuit: () => {},
      quit: () => {},
    });
    only().press({ kind: 'picker-confirm', selectedIndexes: [1] });
    expect(await uninstalled).toBe(true);
    expect(cleaned).toEqual([['/Users/dev/Work']]);
  });
});
