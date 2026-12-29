import { describe, expect, test } from 'vitest';
import {
  deriveShellSidebar,
  enterSidebarPlace,
  type ShellSidebarChange,
  type ShellSidebarView,
  type SidebarVisit,
  type SidebarVisitEvent,
  shellSidebarChange,
  shellSidebarOpen,
  transitionSidebarVisit,
} from './shell-sidebar-state';

const HOME: SidebarVisit = { place: 'home' };
const BRAIN_FOLDED: SidebarVisit = { place: 'brain', expanded: false };
const BRAIN_OPEN: SidebarVisit = { place: 'brain', expanded: true };
const SETTINGS_FOLDED: SidebarVisit = { place: 'settings', expanded: false };
const SETTINGS_OPEN: SidebarVisit = { place: 'settings', expanded: true };

describe('the sidebar during a visit', () => {
  test('starts folded in a brain and open in Settings, and follows the saved layout at Home', () => {
    expect(enterSidebarPlace('brain')).toEqual(BRAIN_FOLDED);
    expect(enterSidebarPlace('settings')).toEqual(SETTINGS_OPEN);
    expect(enterSidebarPlace('home')).toEqual(HOME);
  });

  const rows: readonly [SidebarVisit, SidebarVisitEvent, SidebarVisit][] = [
    [HOME, { kind: 'entered', place: 'brain' }, BRAIN_FOLDED],
    [HOME, { kind: 'entered', place: 'settings' }, SETTINGS_OPEN],
    [BRAIN_FOLDED, { kind: 'entered', place: 'settings' }, SETTINGS_OPEN],
    [SETTINGS_OPEN, { kind: 'entered', place: 'brain' }, BRAIN_FOLDED],
    [BRAIN_OPEN, { kind: 'entered', place: 'home' }, HOME],
    [BRAIN_FOLDED, { kind: 'expanded-changed', expanded: true }, BRAIN_OPEN],
    [BRAIN_OPEN, { kind: 'expanded-changed', expanded: false }, BRAIN_FOLDED],
    [SETTINGS_OPEN, { kind: 'expanded-changed', expanded: false }, SETTINGS_FOLDED],
    [HOME, { kind: 'expanded-changed', expanded: true }, HOME],
  ];
  test.each(rows)('%o on %o is %o', (from, event, to) => {
    expect(transitionSidebarVisit(from, event)).toEqual(to);
  });
});

describe('what the sidebar shows and what a toggle does', () => {
  const rows: readonly [
    string,
    Parameters<typeof deriveShellSidebar>[0],
    ShellSidebarView,
    boolean,
  ][] = [
    [
      'at Home it follows the saved preference',
      { visit: HOME, savedOpen: false, accountEnded: false },
      { kind: 'workspace', open: false },
      false,
    ],
    [
      'inside a brain it follows the visit, not the preference',
      { visit: BRAIN_FOLDED, savedOpen: true, accountEnded: false },
      { kind: 'visit', expanded: false },
      false,
    ],
    [
      'in Settings it follows the visit, not the preference',
      { visit: SETTINGS_OPEN, savedOpen: false, accountEnded: false },
      { kind: 'visit', expanded: true },
      true,
    ],
    [
      'signed out it is held open over a collapsed preference',
      { visit: HOME, savedOpen: false, accountEnded: true },
      { kind: 'signed-out' },
      true,
    ],
    [
      'signed out it is held open inside a brain',
      { visit: BRAIN_FOLDED, savedOpen: true, accountEnded: true },
      { kind: 'signed-out' },
      true,
    ],
  ];
  test.each(rows)('%s', (_name, input, view, open) => {
    expect(deriveShellSidebar(input)).toEqual(view);
    expect(shellSidebarOpen(view)).toBe(open);
  });

  const changes: readonly [ShellSidebarView, boolean, ShellSidebarChange][] = [
    [{ kind: 'workspace', open: true }, false, { kind: 'save-preference', open: false }],
    [
      { kind: 'visit', expanded: false },
      true,
      { kind: 'visit', event: { kind: 'expanded-changed', expanded: true } },
    ],
    [{ kind: 'signed-out' }, false, { kind: 'none' }],
  ];
  test.each(changes)('toggling %o to %s does %o', (view, open, change) => {
    expect(shellSidebarChange(view, open)).toEqual(change);
  });
});
