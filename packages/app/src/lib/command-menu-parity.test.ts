import {
  COMMAND_IDENTITIES,
  DOCK_MOVE_COMMANDS,
  menuLabelForPlatform,
} from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import {
  APP_RESERVED_IDS,
  HIDDEN_FILES_PALETTE_ROW,
  ID_BACKED,
  MAIN_ROUTED_PALETTE_IDS,
  PALETTE_COMMAND_IDS,
  PRE_EXISTING_PALETTE_IDS,
} from '@/lib/command-menu-parity.test-helper';
import {
  formatShortcut,
  type KeyboardShortcutId,
  type ShortcutPlatform,
} from '@/lib/keyboard-shortcuts';
import { OK_MENU_ACTIONS } from '@/lib/ok-menu-actions.test-helper';
import {
  buildMenuTemplate,
  MENU_BINDING_IDS,
  type MenuDeps,
} from '../../../desktop/src/main/menu.ts';

type MenuTemplateItem = ReturnType<typeof buildMenuTemplate>[number];

const APP_RESERVED_LABELS = new Map<string, string>([
  ['Undo', 'Edit menu history; a text field or the file tree takes it, not a palette row'],
  ['Redo', 'Edit menu history; a text field or the file tree takes it, not a palette row'],
  [
    'Paste without formatting',
    'Edit menu paste; the focused editor or text field takes it, not a palette row',
  ],
  ['Uninstall OpenKnowledge', 'rare + destructive; deliberately not a quick-launch row'],
  ['New Terminal Window', 'opens directly in main with no renderer handler; window management'],
  ['New window', 'opens a window from main with no renderer handler; window management (W12)'],
  [
    'Reload',
    'reloads the window from main so the Cloud close guard can repeat a held reload; window management',
  ],
  [
    'Force Reload',
    'reloads the window from main so the Cloud close guard can repeat a held reload; window management',
  ],
  ['Actual Size', 'zooms the window from main so its window controls follow; window management'],
  ['Zoom In', 'zooms the window from main so its window controls follow; window management'],
  ['Zoom Out', 'zooms the window from main so its window controls follow; window management'],
]);

function makeFullDeps(overrides: Partial<MenuDeps> = {}): MenuDeps {
  const noop = () => {};
  return {
    appName: 'OpenKnowledge',
    showDevToolsMenu: true,
    dialog: {} as MenuDeps['dialog'],
    errorDialogParent: () => null,
    lastPickedFrom: { read: () => null, write: noop },
    openEphemeralFile: () => Promise.resolve(),
    openExternalUrl: noop,
    reconfigureMcpWiring: noop,
    openSettings: noop,
    onReportBug: noop,
    onSendFeedback: noop,
    onCheckForUpdates: noop,
    onUninstall: noop,
    onReload: noop,
    onZoom: noop,
    onNavigateBack: noop,
    onNavigateForward: noop,
    activeTarget: { kind: 'doc', identifier: storedDocumentPath('doc.md') },
    onNewFile: noop,
    onNewFolder: noop,
    onNewWindow: noop,
    onOpenFolder: noop,
    onNewProject: noop,
    onRename: noop,
    onDuplicate: noop,
    onMoveToTrash: noop,
    onUndo: noop,
    onRedo: noop,
    onPasteWithoutFormatting: noop,
    onCloseActiveTabOrWindow: noop,
    onRevealInFinder: noop,
    onSendToAi: noop,
    onCopyFullPath: noop,
    onCopyRelativePath: noop,
    showHiddenFilesChecked: false,
    canChangeShowHiddenFiles: true,
    onToggleShowHiddenFiles: noop,
    sidebarVisible: true,
    onToggleSidebar: noop,
    docPanelVisible: true,
    onToggleDocPanel: noop,
    terminalVisible: true,
    terminalPlacement: 'bottom',
    onToggleTerminal: noop,
    onMoveTerminal: noop,
    onNewTerminal: noop,
    onKillTerminal: noop,
    onNewTerminalWindow: noop,
    terminalCapable: true,
    terminalLive: true,
    agentPanelVisible: true,
    onToggleAgentPanel: noop,
    canExpandAll: true,
    canCollapseAll: true,
    onExpandAll: noop,
    onCollapseAll: noop,
    spellCheckEnabled: true,
    onToggleSpellCheck: noop,
    ...overrides,
  };
}

function commandLeaves(items: readonly MenuTemplateItem[]): MenuTemplateItem[] {
  return items.flatMap((item) => {
    if (Array.isArray(item.submenu)) return commandLeaves(item.submenu);
    return item.type === 'separator' || item.enabled === false || item.role !== undefined
      ? []
      : [{ ...item, label: item.label?.replace(/…$/, '') }];
  });
}

function menuLeaves(platform: NodeJS.Platform, deps: MenuDeps = makeFullDeps()) {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return commandLeaves(buildMenuTemplate(deps));
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

function paletteCommandLabels(platform: NodeJS.Platform): string[] {
  return COMMAND_IDENTITIES.filter(
    (command) => command.palette || PALETTE_COMMAND_IDS.has(command.menuActionId ?? ''),
  )
    .flatMap((command) => [
      command.labelKey,
      command.stateToggle?.hideKey,
      ...(command.menu ?? []).map((placement) => placement.menuLabelKey),
    ])
    .flatMap((key) => (key === undefined ? [] : [menuLabelForPlatform(key, platform)]));
}

describe('command and menu parity', () => {
  test('each palette command with a menu action has a tested row or a named separate surface', () => {
    expect(
      [
        ...new Set([
          HIDDEN_FILES_PALETTE_ROW.id,
          ...ID_BACKED.map((row) => row.id),
          ...PRE_EXISTING_PALETTE_IDS,
          ...MAIN_ROUTED_PALETTE_IDS.keys(),
        ]),
      ].sort(),
    ).toEqual([...PALETTE_COMMAND_IDS].sort());
  });

  test('every menu action is either a palette command or reserved with a reason', () => {
    expect([...PALETTE_COMMAND_IDS, ...APP_RESERVED_IDS.keys()].sort()).toEqual(
      [...OK_MENU_ACTIONS].sort(),
    );
  });

  test.each(['darwin', 'win32', 'linux'] as const)(
    'every command in the %s menu is in the palette or reserved with a reason, under one label each',
    (platform) => {
      const labels = menuLeaves(platform).map((leaf) => leaf.label ?? '');
      const known = new Set([...paletteCommandLabels(platform), ...APP_RESERVED_LABELS.keys()]);
      expect(labels.filter((label) => !known.has(label))).toEqual([]);
      expect(labels.filter((label, index) => labels.indexOf(label) !== index)).toEqual([]);
    },
  );

  function chord(shortcut: string, platform: ShortcutPlatform): string {
    const names: Record<string, string> = {
      CmdOrCtrl: platform === 'mac' ? 'Cmd' : 'Ctrl',
      '⌘': 'Cmd',
      '⌃': 'Ctrl',
      '⇧': 'Shift',
      '⌥': 'Alt',
      '←': 'Left',
      '→': 'Right',
      Backspace: 'Delete',
    };
    return (shortcut.match(/[⌘⌃⇧⌥]|[^⌘⌃⇧⌥+\s]+/g) ?? [])
      .map((key) => names[key] ?? key)
      .sort()
      .join('+');
  }

  const MENU_ONLY_SHORTCUTS = {
    darwin: [
      { label: 'Show hidden files', shortcutId: 'toggle-show-hidden-files' },
      { label: 'Paste without formatting', shortcutId: 'paste-plain-text' },
    ],
    win32: [{ label: 'Show hidden files', shortcutId: 'toggle-show-hidden-files' }],
  } as const;
  const KEYS_THAT_DIFFER_ON_WINDOWS = ['file-tree-delete'];

  test.each([
    ['darwin', 'mac'],
    ['win32', 'windowsLinux'],
  ] as const)(
    'on %s each menu item shows the keys the shortcut list promises',
    (platform, shortcutPlatform) => {
      const leaves = menuLeaves(platform);
      const shown = [
        ...COMMAND_IDENTITIES.flatMap((command) => {
          const key = command.stateToggle?.hideKey ?? command.labelKey;
          return command.menu && command.shortcutId && key
            ? [{ label: menuLabelForPlatform(key, platform), shortcutId: command.shortcutId }]
            : [];
        }),
        ...MENU_ONLY_SHORTCUTS[platform],
      ]
        .filter(
          ({ shortcutId }) =>
            platform === 'darwin' || !KEYS_THAT_DIFFER_ON_WINDOWS.includes(shortcutId),
        )
        .map(({ label, shortcutId }) => ({
          label,
          menu: chord(
            String(leaves.find((leaf) => leaf.label === label)?.accelerator),
            shortcutPlatform,
          ),
          promised: chord(
            formatShortcut(shortcutId as KeyboardShortcutId, shortcutPlatform),
            shortcutPlatform,
          ),
        }));
      expect(shown.length).toBeGreaterThan(10);
      expect(shown.filter(({ menu, promised }) => menu !== promised)).toEqual([]);
    },
  );

  test('every palette command without an override dispatch has a menuActionId to emit', () => {
    const OVERRIDES = new Set<string>([
      'open-blob-run',
      'new-file',
      'new-folder',
      'export-pdf',
      'open-graph',
      'open-in-new-window',
      'new-project',
      'open-folder',
      'open-file',
      'open-skills',
      'new-skill',
      'settings',
      'report-bug',
      'bug-report-history',
      'send-feedback',
      'check-for-updates',
      'set-up-integrations',
      'toggle-spell-check',
      'open-github',
      'open-docs',
      'open-discord',
      'swap-editor-sidebars',
      'move-chat-history-left',
      'move-chat-history-right',
      ...DOCK_MOVE_COMMANDS.map((command) => command.id),
    ]);
    const missing = COMMAND_IDENTITIES.flatMap((cmd) =>
      cmd.palette && !OVERRIDES.has(cmd.id) && cmd.menuActionId === undefined ? [cmd.id] : [],
    );
    expect(missing).toEqual([]);
  });

  test('every command placed in the menu has a menu binding, and every binding a command', () => {
    const placed = COMMAND_IDENTITIES.flatMap((command) =>
      command.menu?.length ? [command.id] : [],
    );
    expect([...MENU_BINDING_IDS].sort()).toEqual(placed.sort());
  });

  test('integrations are offered only where they can be set up', () => {
    const labels = (deps: MenuDeps) => menuLeaves('darwin', deps).map((leaf) => leaf.label);
    expect(labels(makeFullDeps())).toContain('Set up OpenKnowledge integrations');
    expect(labels(makeFullDeps({ reconfigureMcpWiring: undefined }))).not.toContain(
      'Set up OpenKnowledge integrations',
    );
  });
});
