import { describe, expect, test } from 'vitest';
import {
  formatShortcut,
  formatShortcutBinding,
  formatShortcutLabel,
  formatShortcutTextLabel,
  KEYBOARD_SHORTCUTS,
  type KeyboardShortcutId,
  matchesKeyboardShortcut,
  matchesRendererShortcut,
  type ShortcutEventLike,
  type ShortcutPlatform,
} from './keyboard-shortcuts';

const PLATFORMS: readonly ShortcutPlatform[] = ['mac', 'windowsLinux'];

const RUN_BY_THE_PAGE: ReadonlySet<string> = new Set<KeyboardShortcutId>([
  'command-palette',
  'settings',
  'new-item',
  'toggle-files-sidebar',
  'toggle-document-panel',
  'toggle-editor-mode',
  'toggle-terminal-panel',
  'toggle-agent-panel',
  'ask-ai-selection',
  'open-ask-ai',
  'new-terminal-tab',
  'tab-new',
  'tab-next',
  'tab-previous',
  'move-terminal-focus',
  'tab-reopen-closed',
  'toggle-show-hidden-files',
  'file-tree-undo',
  'file-tree-redo',
  'settings-search',
  'find',
  'replace',
  'find-next',
  'find-previous',
  'add-link',
  'add-comment',
  'view-source-at-cursor',
]);

const PUNCTUATION_CODES: Record<string, string> = {
  '`': 'Backquote',
  '.': 'Period',
  ',': 'Comma',
};

function keydown(init: Partial<ShortcutEventLike>): ShortcutEventLike {
  return { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init };
}

function press(chord: string): ShortcutEventLike {
  const key = chord.replace(/[⌘⌥⇧⌃]|\b(?:Ctrl|Alt|Shift)\b/gu, '').trim();
  return keydown({
    metaKey: chord.includes('⌘'),
    ctrlKey: /⌃|\bCtrl\b/u.test(chord),
    altKey: /⌥|\bAlt\b/u.test(chord),
    shiftKey: /⇧|\bShift\b/u.test(chord),
    key,
    code: PUNCTUATION_CODES[key] ?? `Key${key}`,
  });
}

function answering(event: ShortcutEventLike, platform: ShortcutPlatform): string[] {
  return KEYBOARD_SHORTCUTS.map(({ id }) => id).filter((id) =>
    matchesKeyboardShortcut(event, id as KeyboardShortcutId, platform),
  );
}

describe('the chords the app shows', () => {
  test('each shortcut is listed once', () => {
    const ids = KEYBOARD_SHORTCUTS.map(({ id }) => id);
    expect(ids).toEqual([...new Set(ids)]);
  });

  test.each([
    ['mac', ['⌘ K', '⌘ L']],
    ['windowsLinux', ['Ctrl K', 'Ctrl L']],
  ] as const)(
    'on %s, each chord the app shows runs the page shortcuts that show it, and no others',
    (platform, shared) => {
      const shownBy = new Map<string, string[]>();
      for (const { id, bindings } of KEYBOARD_SHORTCUTS) {
        for (const binding of bindings) {
          for (const chord of formatShortcutBinding(binding, platform).split(' / ')) {
            const ids = shownBy.get(chord) ?? [];
            shownBy.set(chord, RUN_BY_THE_PAGE.has(id) ? [...ids, id] : ids);
          }
        }
      }
      const answeredBy = [...shownBy.keys()].map((chord) => [
        chord,
        answering(press(chord), platform),
      ]);

      expect(Object.fromEntries(answeredBy)).toEqual(Object.fromEntries(shownBy));
      expect(answeredBy.filter(([, ids]) => ids.length > 1).map(([chord]) => chord)).toEqual(
        shared,
      );
    },
  );

  test.each([
    ['mac', ['⇧', '⌥', '⌃']],
    ['windowsLinux', ['Shift', 'Alt']],
  ] as const)(
    'on %s, a letter typed alone or with any one of %j held runs nothing of the page',
    (platform, held) => {
      const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
      const chords = ['', ...held].flatMap((key) => letters.map((letter) => `${key} ${letter}`));
      expect(chords.filter((chord) => answering(press(chord), platform).length > 0)).toEqual([]);
    },
  );

  test.each([
    ['Ctrl F', 'а'],
    ['Ctrl F', 'ि'],
    ['Ctrl K', 'ن'],
    ['Ctrl K', 'لا'],
    ['Ctrl Shift Z', 'Я'],
    ['⌘ K', 'ל'],
    ['⌥⌘ F', 'φ'],
  ])('%s works when the key produces %s', (chord, key) => {
    const platform = chord.includes('⌘') ? 'mac' : 'windowsLinux';
    const event = press(chord);
    expect(answering({ ...event, key }, platform)).toEqual(answering(event, platform));
  });

  test.each(['u', 'ı', 'ł', 'Dead', '.'])('Ctrl + %s at KeyF leaves Find closed', (key) => {
    expect(matchesKeyboardShortcut({ ...press('Ctrl F'), key }, 'find', 'windowsLinux')).toBe(
      false,
    );
  });

  test('the native menu alone handles Ctrl J on a Russian keyboard', () => {
    const event = { ...press('Ctrl J'), key: 'о' };
    expect(matchesRendererShortcut(event, 'toggle-terminal-panel', false, 'windowsLinux')).toBe(
      true,
    );
    expect(matchesRendererShortcut(event, 'toggle-terminal-panel', true, 'windowsLinux')).toBe(
      false,
    );
  });

  test.each<[string, KeyboardShortcutId, Partial<ShortcutEventLike>, boolean]>([
    ['⌘ P opens the palette too', 'command-palette', press('⌘ P'), true],
    ['⇧⌘ P is left to the browser', 'command-palette', press('⇧⌘ P'), false],
    ['F3 finds the next one too', 'find-next', press('F3'), true],
    ['⇧ F3 finds the previous one too', 'find-previous', press('⇧ F3'), true],
    ['⌥⌘ J leaves the Terminal alone', 'toggle-terminal-panel', press('⌥⌘ J'), false],
    ['⌃⇧ J opens no terminal', 'new-terminal-tab', press('⌃⇧ J'), false],
    ['⌘ ` leaves the Terminal alone', 'toggle-terminal-panel', press('⌘ `'), false],
    [
      '⌃ and the key in the place of ` toggles the Terminal whatever that key types',
      'toggle-terminal-panel',
      { ctrlKey: true, key: '<', code: 'Backquote' },
      true,
    ],
    [
      '⌃ and a ` typed from another place leaves the Terminal alone',
      'toggle-terminal-panel',
      { ctrlKey: true, key: '`', code: 'IntlBackslash' },
      false,
    ],
    ['⌃ F6 is left to the shell', 'move-terminal-focus', { ctrlKey: true, key: 'F6' }, false],
    ['⌃ , opens Settings', 'settings', press('⌃ ,'), true],
    ['⌥⌘ , does not open Settings', 'settings', press('⌥⌘ ,'), false],
    [', alone does not open Settings', 'settings', press(','), false],
    ['⌃⌥ S toggles Files', 'toggle-files-sidebar', press('⌃⌥ S'), true],
    [
      '⌥⌘ N makes a file though ⌥ N is a dead key',
      'new-item',
      { metaKey: true, altKey: true, key: 'Dead', code: 'KeyN' },
      true,
    ],
    [
      '⌥⌘ F opens Replace though ⌥ F types ƒ',
      'replace',
      { metaKey: true, altKey: true, key: 'ƒ', code: 'KeyF' },
      true,
    ],
    ['⇧⌘ F finds too', 'find', press('⇧⌘ F'), true],
    [
      'a / that needs Shift searches Settings',
      'settings-search',
      { shiftKey: true, key: '/', code: 'Digit7' },
      true,
    ],
  ])('on a Mac, %s', (_what, id, event, answers) => {
    expect(matchesKeyboardShortcut(keydown(event), id, 'mac')).toBe(answers);
  });

  test('a keydown that carries no key, as browser autofill sends, runs nothing', () => {
    const everyModifier = { metaKey: true, ctrlKey: true, altKey: true, shiftKey: true };
    for (const platform of PLATFORMS) {
      expect(answering(keydown({}), platform)).toEqual([]);
      expect(answering(keydown(everyModifier), platform)).toEqual([]);
    }
  });

  test.each([
    ['mac', '⌘ J', '⌃ `'],
    ['windowsLinux', 'Ctrl J', 'Ctrl `'],
  ] as const)(
    'where a native menu on %s delivers %s, the page leaves that chord to it and still runs %s',
    (platform, delivered, other) => {
      const runs = (chord: string, hasNativeMenu: boolean) =>
        matchesRendererShortcut(press(chord), 'toggle-terminal-panel', hasNativeMenu, platform);
      expect([runs(delivered, true), runs(other, true)]).toEqual([false, true]);
      expect([runs(delivered, false), runs(other, false)]).toEqual([true, true]);
    },
  );
});

describe('what a control says its shortcut is', () => {
  test('it shows the first chord of its own platform', () => {
    expect(formatShortcut('command-palette', 'mac')).toBe('⌘ K');
    expect(formatShortcut('command-palette', 'windowsLinux')).toBe('Ctrl K');
    expect(formatShortcutLabel('command-palette', 'mac')).toBe('Command K');
    expect(formatShortcutLabel('command-palette', 'windowsLinux')).toBe('Control K');
  });

  test.each([
    ['⌃⇧ Tab', 'Control Shift Tab'],
    ['⌥⌘ [ / ⌥⌘ ]', 'Option Command Left Bracket or Option Command Right Bracket'],
    ['⌥⌘ ↑ / ⌥⌘ ↓', 'Option Command Up Arrow or Option Command Down Arrow'],
    ['Alt ← / Alt →', 'Alt Left Arrow or Alt Right Arrow'],
    ['⌘ , / ⇧⌘ .', 'Command Comma or Shift Command Period'],
    ['Ctrl Alt \\', 'Control Alt Backslash'],
    ['Ctrl `', 'Control Backtick'],
  ])('a screen reader hears %s as %s', (shown, spoken) => {
    expect(formatShortcutTextLabel(shown)).toBe(spoken);
  });
});
