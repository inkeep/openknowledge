import { describe, expect, test } from 'vitest';
import {
  agentPanelDockState,
  createAgentPanelWindowMemory,
  parseAgentPanelTabs,
} from './agent-panel-window-memory';
import { emptyState, getTerminalDockState, setTerminalDockState } from './state-store';

const BRAIN = '/brain-a';

function savedLevel(agentPanelVisible: boolean) {
  const state = setTerminalDockState(emptyState(), BRAIN, {
    ...getTerminalDockState(emptyState(), BRAIN),
    agentPanelVisible,
  });
  return getTerminalDockState(state, BRAIN);
}

describe("a desktop window's agent panel record", () => {
  test('a reload reads back the level, side and width the window last set, over the brain it shows', () => {
    const windows = createAgentPanelWindowMemory();
    windows.rememberLevel(1, true);
    windows.rememberPlacement(1, { edge: 'start', lengthPx: 440 });

    expect(agentPanelDockState({ record: windows.of(1), persisted: savedLevel(false) })).toEqual({
      agentPanelVisible: true,
      agentsPlacement: { edge: 'start', lengthPx: 440 },
    });
  });

  test('a reload reads back where the panel sits beside the terminal', () => {
    const windows = createAgentPanelWindowMemory();
    const placement = {
      edge: 'bottom' as const,
      lengthPx: 178,
      terminal: { edge: 'end' as const, lengthPx: 480 },
    };
    windows.rememberPlacement(1, placement);

    expect(agentPanelDockState({ record: windows.of(1), persisted: null })).toEqual({
      agentPanelVisible: false,
      agentsPlacement: placement,
    });
  });

  test('a later write keeps what it does not change', () => {
    const windows = createAgentPanelWindowMemory();
    windows.rememberPlacement(1, { edge: 'bottom', lengthPx: 300 });
    windows.rememberLevel(1, false);

    expect(windows.of(1)).toEqual({ level: false, placement: { edge: 'bottom', lengthPx: 300 } });
  });

  test('closing a window forgets its record and leaves other windows alone', () => {
    const windows = createAgentPanelWindowMemory();
    windows.rememberLevel(1, true);
    windows.rememberLevel(2, true);
    windows.rememberPlacement(1, { edge: 'end', lengthPx: 250 });

    windows.forgetWindow(1);

    expect(windows.of(1)).toEqual({});
    expect(windows.of(2)).toEqual({ level: true });
  });

  test('a new window starts from the shown brain saved level, with no side or width of its own', () => {
    const windows = createAgentPanelWindowMemory();
    windows.rememberLevel(1, false);

    expect(agentPanelDockState({ record: windows.of(2), persisted: savedLevel(true) })).toEqual({
      agentPanelVisible: true,
    });
    expect(agentPanelDockState({ record: windows.of(3), persisted: null })).toEqual({
      agentPanelVisible: false,
    });
  });

  test("a reload reads back the window's tabs across brains, and a closed window forgets them", () => {
    const windows = createAgentPanelWindowMemory();
    const tabs = parseAgentPanelTabs({
      held: ['local\u0000p', 'local\u0000q'],
      chats: [{ host: 'local\u0000p', threadId: 'p-chat' }],
      record: { order: ['p-chat', 'q-chat'], guest: 'p-chat' },
    });
    if (tabs === undefined) throw new Error('The tab record was refused');
    windows.rememberTabs(1, tabs);

    expect(agentPanelDockState({ record: windows.of(1), persisted: null })).toEqual({
      agentPanelVisible: false,
      agentTabs: {
        held: ['local\u0000p', 'local\u0000q'],
        chats: [{ host: 'local\u0000p', threadId: 'p-chat' }],
        record: { order: ['p-chat', 'q-chat'], guest: 'p-chat' },
      },
    });
    windows.forgetWindow(1);
    expect(windows.of(1)).toEqual({});
  });

  test('a tab record that is not a list of brains and their chats with a bounded record is refused', () => {
    expect(parseAgentPanelTabs(null)).toBeUndefined();
    expect(parseAgentPanelTabs({ held: 'local\u0000p', chats: [], record: {} })).toBeUndefined();
    expect(parseAgentPanelTabs({ held: [1], chats: [], record: {} })).toBeUndefined();
    expect(
      parseAgentPanelTabs({
        held: Array.from({ length: 65 }, (_, index) => `h${index}`),
        chats: [],
        record: {},
      }),
    ).toBeUndefined();
    expect(parseAgentPanelTabs({ held: [], record: {} })).toBeUndefined();
    expect(parseAgentPanelTabs({ held: [], chats: [{ host: 'h' }], record: {} })).toBeUndefined();
    expect(
      parseAgentPanelTabs({
        held: [],
        chats: Array.from({ length: 513 }, (_, index) => ({ host: 'h', threadId: `t${index}` })),
        record: {},
      }),
    ).toBeUndefined();
    expect(
      parseAgentPanelTabs({ held: [], chats: [], record: 'x'.repeat(256 * 1024) }),
    ).toBeUndefined();
    expect(parseAgentPanelTabs({ held: [], chats: [], record: { order: [] } })).toEqual({
      held: [],
      chats: [],
      record: { order: [] },
    });
  });
});
