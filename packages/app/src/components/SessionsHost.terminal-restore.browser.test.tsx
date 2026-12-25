import type { OkTerminalDockState } from '@inkeep/openknowledge-core/desktop-bridge';
import { act } from '@testing-library/react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkPtyListEntry } from '@/lib/desktop-bridge-types';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import { saveStickyAgent, terminalCliId } from '@/lib/unified-agent-store';
import { createSelectedTerminalShortcutHandoff } from './handoff/selected-terminal-shortcut';
import { subscribeToSignInTerminalExits } from './handoff/sign-in-terminal-events';
import { openDock, terminalDockHost } from './terminal-dock.test-helper';

const NOTHING_SAVED: OkTerminalDockState = { terminalVisible: true, agentPanelVisible: false };
const TWO_SAVED: OkTerminalDockState = {
  ...NOTHING_SAVED,
  terminalSnapshot: {
    tabs: [
      { ordinal: 2, customLabel: 'server' },
      { ordinal: 1, customLabel: 'build' },
    ],
    activeOrdinal: 1,
  },
};
const TWO_RUNNING = [
  { customLabel: 'build', ordinal: 2 },
  { customLabel: null, ordinal: 1 },
];
const never = () => new Promise<never>(() => {});
const fails = async () => Promise.reject(new Error('ipc closed'));

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
});

function useFakeRestoreClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

describe('shells still running after a reload', () => {
  test.for([
    {
      saved: 'as saved, with the selected one selected',
      getDockState: async (): Promise<OkTerminalDockState> => ({
        ...NOTHING_SAVED,
        terminal: { order: ['live-terminal-2', 'live-terminal-1'], activeKey: 'live-terminal-2' },
      }),
      tabs: ['Terminal 1', 'build'],
      selected: 'Terminal 1',
    },
    {
      saved: 'as the desktop lists them when the saved order cannot be read',
      getDockState: fails,
      tabs: ['build', 'Terminal 1'],
      selected: 'Terminal 1',
    },
  ])(
    'come back with their names, $saved, and none is started again',
    async ({ getDockState, tabs, selected }) => {
      const host = await terminalDockHost({ survivors: TWO_RUNNING, getDockState });
      const dock = openDock({ host });
      await dock.running(2);
      expect(dock.tabs()).toEqual(tabs);
      expect(dock.selected()).toBe(selected);
      expect(dock.created()).toEqual([]);
    },
  );
});

test('saved tabs come back as fresh shells only once there is a place to show them', async () => {
  const dock = openDock({
    host: await terminalDockHost({ getDockState: async () => TWO_SAVED }),
    place: 'nowhere',
    terminalRestoreRevealNonce: 1,
  });
  await expect.poll(() => dock.liveness.at(-1)).toBe(true);
  expect(dock.panels()).toEqual([]);
  expect(dock.created()).toEqual([]);

  dock.update({ place: 'right' });
  await dock.running(2);
  expect(dock.tabs()).toEqual(['server', 'build']);
  expect(dock.selected()).toBe('build');
  const sizes = dock.created().map(({ cols }) => cols);
  expect(sizes.filter((cols) => cols > 80)).toHaveLength(1);
});

describe('a restore that does not go well', () => {
  const malformed = async () =>
    ({ ...NOTHING_SAVED, terminalSnapshot: { activeOrdinal: 1 } }) as OkTerminalDockState;
  const twoSaved = async () => TWO_SAVED;
  test.for([
    { read: 'what was saved never comes', answers: { getDockState: never }, tabs: 1 },
    { read: 'reading what was saved fails', answers: { getDockState: fails }, tabs: 1 },
    { read: 'what was saved makes no sense', answers: { getDockState: malformed }, tabs: 1 },
    {
      read: 'the list of running shells never comes',
      answers: { getDockState: twoSaved, list: never },
      tabs: 1,
    },
    {
      read: 'the list of running shells fails, so some may still run',
      answers: { getDockState: twoSaved, list: fails },
      tabs: 0,
    },
  ])(
    'when $read, a terminal shown at start, or shown again by the window, has $tabs tabs, one the person opens has one, and the saved tabs are left as they were',
    async ({ answers, tabs }) => {
      useFakeRestoreClock();
      const restored = openDock({
        host: await terminalDockHost(answers),
        terminalRestoreRevealNonce: 1,
      });
      await vi.advanceTimersByTimeAsync(RESTORE_SETTLE_TIMEOUT_MS);
      await restored.running(tabs);
      expect(restored.created()).toHaveLength(tabs);
      expect(restored.saved()).toBeUndefined();
      restored.unmount();

      const shownAgain = openDock({ host: await terminalDockHost(answers), visible: false });
      shownAgain.update({ visible: true, terminalRestoreRevealNonce: 1 });
      await vi.advanceTimersByTimeAsync(RESTORE_SETTLE_TIMEOUT_MS);
      await shownAgain.running(tabs);
      expect(shownAgain.created()).toHaveLength(tabs);
      shownAgain.unmount();

      const opened = openDock({ host: await terminalDockHost(answers), visible: false });
      await vi.advanceTimersByTimeAsync(0);
      opened.update({ visible: true });
      await vi.advanceTimersByTimeAsync(RESTORE_SETTLE_TIMEOUT_MS);
      await opened.running(1);
      expect(opened.created()).toHaveLength(1);
      expect(opened.saved()).toBeUndefined();
    },
  );

  test('a terminal the window shows again by itself starts no shell while the running ones cannot be listed', async () => {
    const list = vi.fn(fails);
    const dock = openDock({
      host: await terminalDockHost({ getDockState: twoSaved, list }),
      visible: false,
    });
    await expect.poll(() => vi.mocked(console.error).mock.calls).toHaveLength(1);
    dock.update({ visible: true, terminalRestoreRevealNonce: 1 });
    await page.getByRole('button', { name: 'New terminal' }).click();
    await dock.running(1);
    expect(dock.created()).toHaveLength(1);
  });

  test('nothing saved is not a failure: one terminal opens and is saved', async () => {
    const dock = openDock({
      host: await terminalDockHost({
        getDockState: async () => ({
          ...NOTHING_SAVED,
          terminalSnapshot: { tabs: [], activeOrdinal: null },
        }),
      }),
      terminalRestoreRevealNonce: 1,
    });
    await dock.running(1);
    await expect.poll(() => dock.saved()?.order).toEqual(['live-terminal-1']);
  });

  test('shells listed after the terminal gave up waiting neither replace nor join the one it opened', async () => {
    useFakeRestoreClock();
    const listed = Promise.withResolvers<OkPtyListEntry[]>();
    const dock = openDock({ host: await terminalDockHost({ list: () => listed.promise }) });
    await vi.advanceTimersByTimeAsync(RESTORE_SETTLE_TIMEOUT_MS);
    await dock.running(1);
    listed.resolve([{ ptyId: 'pty-late', customLabel: 'late', ordinal: 1, folder: '/brain' }]);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(dock.tabs()).toEqual(['Terminal 1']);
    expect(dock.requests.adopt).toEqual([]);
  });

  test.for([
    {
      act: 'moves a tab',
      does: () => userEvent.keyboard('{Meta>}{Shift>}{ArrowLeft}{/Shift}{/Meta}'),
      saves: { order: ['live-terminal-2', 'live-terminal-1'], activeKey: 'live-terminal-2' },
    },
    {
      act: 'selects a tab',
      does: () => page.getByRole('tab', { name: 'build', exact: true }).click(),
      saves: { order: ['live-terminal-1', 'live-terminal-2'], activeKey: 'live-terminal-1' },
    },
    {
      act: 'selects a tab by its number',
      does: () => userEvent.keyboard('{Meta>}1{/Meta}'),
      saves: { order: ['live-terminal-1', 'live-terminal-2'], activeKey: 'live-terminal-1' },
    },
    {
      act: 'opens a tab',
      does: () => page.getByRole('button', { name: 'New terminal' }).click(),
      saves: {
        order: ['live-terminal-1', 'live-terminal-2', 'live-terminal-3'],
        activeKey: 'live-terminal-3',
      },
    },
  ])('after a failed read nothing is saved until the person $act', async ({ does, saves }) => {
    const dock = openDock({
      host: await terminalDockHost({ survivors: TWO_RUNNING, getDockState: fails }),
    });
    await dock.running(2);
    expect(dock.selected()).toBe('Terminal 1');
    expect(dock.saved()).toBeUndefined();
    await does();
    await expect.poll(dock.saved).toMatchObject(saves);
  });
});

test('passages sent before the terminal was ready are each staged in their own agent tab, in place of an empty shell', async () => {
  saveStickyAgent(terminalCliId('claude'));
  const selectedShortcut = createSelectedTerminalShortcutHandoff();
  selectedShortcut.hold({ text: 'first passage', scratchText: 'first, for a command' }, [
    'terminal',
  ]);
  selectedShortcut.hold({ text: 'second passage' }, ['terminal']);
  const scratchNote = { note: 'The brain is "Wine".' };
  const host = await terminalDockHost({
    claudePreflight: async () => ({ claude: 'present', scratchNote }),
  });
  useFakeRestoreClock();
  const dock = openDock({ host, selectedShortcut, installedClis: { claude: true } });
  await dock.running(2);
  expect(dock.created().map(({ launchCli }) => launchCli)).toEqual(['claude', 'claude']);
  for (const { ptyId } of [{ ptyId: 'live-terminal-1' }, { ptyId: 'live-terminal-2' }])
    dock.print(ptyId, '\x1b[?2004h');
  await vi.advanceTimersByTimeAsync(5_000);
  await expect
    .poll(() => dock.requests.input)
    .toEqual([
      ['live-terminal-1', `\x1b[200~${scratchNote.note}\n\nfirst, for a command\x1b[201~`],
      ['live-terminal-2', `\x1b[200~${scratchNote.note}\n\nsecond passage\x1b[201~`],
    ]);
});

describe('a terminal opened to sign in for a chat', () => {
  const signIn = {
    prompt: null,
    cli: null,
    command: { executable: 'auggie', args: ['--acp', 'login'] },
    label: 'Log in with Auggie',
    nonce: 1,
    signInThreadId: 'chat-1',
  } as const;

  test.for(['its shell ends and then its tab closes', 'its tab is closed'] as const)(
    'tells that chat once when %s',
    async (ends) => {
      const told = vi.fn();
      onTestFinished(subscribeToSignInTerminalExits(told));
      const dock = openDock({ host: await terminalDockHost(), launch: signIn });
      await dock.running(1);
      if (ends !== 'its tab is closed') {
        act(() => dock.exit({ ptyId: 'live-terminal-1', exitCode: 0, signal: null }));
        expect(told).toHaveBeenCalledExactlyOnceWith('chat-1');
      }
      await page.getByRole('button', { name: /^Close / }).click();
      await expect.poll(dock.panels).toEqual([]);
      expect(told).toHaveBeenCalledExactlyOnceWith('chat-1');
    },
  );

  test('is the only kind that tells one', async () => {
    const told = vi.fn();
    onTestFinished(subscribeToSignInTerminalExits(told));
    const dock = openDock({
      host: await terminalDockHost(),
      launch: { prompt: null, cli: 'codex', nonce: 1 },
    });
    await dock.running(1);
    act(() => dock.exit({ ptyId: 'live-terminal-1', exitCode: 0, signal: null }));
    await expect.element(page.getByRole('alert')).toBeVisible();
    expect(told).not.toHaveBeenCalled();
  });
});
