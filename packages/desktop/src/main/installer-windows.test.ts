import { expect, test } from 'vitest';
import { createInstallerWindows } from './installer-windows.ts';

type State = 'visible' | 'hidden' | 'minimized' | 'destroyed';

function desktop(states: Record<string, State>, focused?: string) {
  const raised: string[] = [];
  const windows = Object.keys(states).map((name) => ({
    isDestroyed: () => states[name] === 'destroyed',
    isVisible: () => states[name] === 'visible' || states[name] === 'minimized',
    isMinimized: () => states[name] === 'minimized',
    isFocused: () => name === focused,
    hide: () => {
      states[name] = 'hidden';
    },
    show: () => {
      states[name] = 'visible';
      raised.push(name);
    },
  }));
  return { states, raised, installerWindows: createInstallerWindows(() => windows) };
}

test('takes every window on screen away and brings those back, the one in use on top', () => {
  const { states, raised, installerWindows } = desktop(
    { note: 'visible', brain: 'visible', minimized: 'minimized', hidden: 'hidden' },
    'note',
  );
  installerWindows.hide();
  expect(states).toEqual({
    note: 'hidden',
    brain: 'hidden',
    minimized: 'minimized',
    hidden: 'hidden',
  });
  installerWindows.show();
  expect(states).toEqual({
    note: 'visible',
    brain: 'visible',
    minimized: 'minimized',
    hidden: 'hidden',
  });
  expect(raised).toEqual(['brain', 'note']);
});

test('brings windows back once, and leaves out one that closed meanwhile', () => {
  const { states, raised, installerWindows } = desktop({ note: 'visible', brain: 'visible' });
  installerWindows.hide();
  states.brain = 'destroyed';
  installerWindows.show();
  installerWindows.show();
  expect(raised).toEqual(['note']);
});
