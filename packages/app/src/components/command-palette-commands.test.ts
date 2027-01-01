import { expect, test, vi } from 'vitest';
import { ID_BACKED } from '@/lib/command-menu-parity.test-helper';
import { PALETTE_COMMANDS, type PaletteCommandContext } from './command-palette-commands';
import { rankRows } from './command-palette-search';

function desktopContext({
  ptyAvailable = true,
  hasTerminal = true,
  terminalLive = true,
  terminalVisible = false,
} = {}): PaletteCommandContext {
  return {
    bridge: { config: { ptyAvailable }, terminal: hasTerminal ? {} : undefined },
    singleFile: false,
    activePath: 'docs/active.md',
    contextualTargetKind: 'doc',
    canEdit: true,
    localFsServed: true,
    agentChatsHosted: true,
    viewMenuState: { terminalLive, terminalVisible },
    emitMenuAction: vi.fn(),
  } as unknown as PaletteCommandContext;
}

function foundBy(query: string, context: PaletteCommandContext): string[] {
  const offered = PALETTE_COMMANDS.filter((command) => command.available(context));
  return rankRows(offered, query, (command) => ({
    label: command.label(context),
    keywords: command.keywords,
  })).map(({ row }) => row.id);
}

test('each command that has a menu action is found by its words and sends that action', () => {
  const ran = ID_BACKED.map(({ testid, query }) => {
    const context = desktopContext({ terminalVisible: true });
    const command = PALETTE_COMMANDS.find(({ id }) => testid === `command-palette-${id}`);
    const found = foundBy(query, context).includes(command?.id ?? '');
    command?.dispatch(context);
    return { testid, found, sent: vi.mocked(context.emitMenuAction).mock.calls.flat() };
  });

  expect(ran).toEqual(ID_BACKED.map(({ testid, id }) => ({ testid, found: true, sent: [id] })));
});

const TERMINAL_COMMANDS = ['kill-terminal', 'move-terminal', 'new-terminal', 'toggle-terminal'];

test.each([
  { window: 'can run a terminal and has one', offered: TERMINAL_COMMANDS },
  {
    window: 'can run a terminal and has none',
    terminalLive: false,
    offered: ['move-terminal', 'new-terminal', 'toggle-terminal'],
  },
  { window: 'cannot start a terminal process', ptyAvailable: false, offered: [] },
  { window: 'has no terminal bridge', hasTerminal: false, offered: [] },
])(
  'a window that $window offers the terminal commands that work there',
  ({ offered, ...window }) => {
    const context = desktopContext(window);
    expect(
      PALETTE_COMMANDS.filter(
        (command) => TERMINAL_COMMANDS.includes(command.id) && command.available(context),
      )
        .map((command) => command.id)
        .toSorted(),
    ).toEqual(offered);
  },
);

test('"print" finds the PDF export where the open page can be exported', () => {
  const context = desktopContext();
  expect(foundBy('print', context)).not.toContain('export-pdf');
  expect(foundBy('print', { ...context, exportPdf: vi.fn() })).toContain('export-pdf');
});

test.each([
  'terminal',
  'show terminal',
  'hide terminal',
  'toggle terminal',
  'bottom dock',
  'toggle bottom dock',
  'shell',
])('"%s" finds the Terminal toggle', (query) => {
  expect(foundBy(query, desktopContext())).toContain('toggle-terminal');
});

test('"close terminal" lists hiding the terminal before killing it', () => {
  const found = foundBy('close terminal', desktopContext({ terminalVisible: true }));
  expect(found.filter((id) => TERMINAL_COMMANDS.includes(id))).toEqual([
    'toggle-terminal',
    'kill-terminal',
  ]);
});
