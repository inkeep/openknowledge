import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { hostsAgentChats } from '@/lib/acp/agent-host';
import { switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { moveChatHistory } from '@/lib/sidebar-side-store';
import { PALETTE_COMMANDS, type PaletteCommandContext } from './command-palette-commands';

afterEach(() => {
  __resetServerCapabilitiesStoreForTests();
  vi.unstubAllGlobals();
});

function chatHistoryMoves(chatHistorySide: 'left' | 'right') {
  const ctx = {
    closePalette: () => {},
    bridge: null,
    singleFile: false,
    activePath: null,
    viewMenuState: {},
    chatHistorySide,
    agentChatsHosted: hostsAgentChats(),
  } as unknown as PaletteCommandContext;
  return PALETTE_COMMANDS.filter(
    (command) => command.id.startsWith('move-chat-history-') && command.available(ctx),
  ).map((command) => ({ id: command.id, choose: () => command.dispatch(ctx) }));
}

function offeredChatHistoryMoves(chatHistorySide: 'left' | 'right'): string[] {
  return chatHistoryMoves(chatHistorySide).map(({ id }) => id);
}

function stubCloudDesktopWindow(): void {
  vi.stubGlobal('window', {
    okDesktop: { config: { mcpLauncher: 'cloud' }, agents: {} },
  });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  setBrainRuntime(true);
}

describe('chat history side palette commands', () => {
  test.each([
    ['right', 'move-chat-history-left', 'start'],
    ['left', 'move-chat-history-right', 'end'],
  ] as const)(
    'where the server hosts agent chats, with chat history on the %s, the palette offers only the move to the other side, which saves it there',
    (side, offered, saved) => {
      const stored = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (name: string) => stored.get(name) ?? null,
        setItem: (name: string, value: string) => stored.set(name, value),
      });
      vi.stubGlobal('document', { documentElement: { dir: 'ltr' } });
      setAdvertisedServerCapabilities({ agentThreads: true });
      moveChatHistory(side);

      const moves = chatHistoryMoves(side);
      expect(moves.map(({ id }) => id)).toEqual([offered]);
      moves[0]?.choose();

      expect(stored.get('ok-chat-history-side-v1')).toBe(saved);
    },
  );

  test('a Cloud desktop window, whose agent chats run on the desktop, offers the move', () => {
    setAdvertisedServerCapabilities({ agentThreads: false });
    stubCloudDesktopWindow();
    expect(offeredChatHistoryMoves('right')).toEqual(['move-chat-history-left']);
  });

  test.each(['left', 'right'] as const)(
    'a window without agent chats, such as Cloud web, offers neither move with chat history on the %s',
    (side) => {
      setAdvertisedServerCapabilities({ agentThreads: false });
      expect(offeredChatHistoryMoves(side)).toEqual([]);
    },
  );
});
