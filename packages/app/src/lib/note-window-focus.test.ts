import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, expect, test, vi } from 'vitest';
import {
  __resetNoteWindowFocusClaimForTests,
  claimNoteWindowInitialFocus,
} from './note-window-focus.ts';

function openIn(windowKind: OkDesktopWindowKind | 'browser'): void {
  vi.stubGlobal('window', windowKind === 'browser' ? {} : { okDesktop: { windowKind } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  __resetNoteWindowFocusClaimForTests();
});

test('a note window puts the caret in its editor once, so a later mount never takes focus back', () => {
  openIn('note');
  expect(claimNoteWindowInitialFocus()).toBe(true);
  expect(claimNoteWindowInitialFocus()).toBe(false);
});

test.each(['main', 'lone-file', 'terminal', 'browser'] as const)(
  'a %s window leaves focus where it is',
  (windowKind) => {
    openIn(windowKind);
    expect(claimNoteWindowInitialFocus()).toBe(false);
  },
);
