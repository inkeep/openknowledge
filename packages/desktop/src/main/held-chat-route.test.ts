import type { OkHeldChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import {
  chatOfLink,
  type HeldChatRouting,
  openChatLinkWhereHeld,
  openHeldChat,
} from './held-chat-route';
import { cloudBrain } from './landing/references.test-helper.ts';

const P = 'local\u0000p';
const Q = 'local\u0000q';

function routing(windows: Record<number, { shown: string; held: Record<string, string[]> }>) {
  const fronted: number[] = [];
  const opened: (readonly [number, OkHeldChat])[] = [];
  const deps: HeldChatRouting = {
    holdersOf: (threadId) =>
      Object.entries(windows).flatMap(([id, window]) =>
        Object.entries(window.held).flatMap(([host, threads]) =>
          threads.includes(threadId) ? [{ windowId: Number(id), host }] : [],
        ),
      ),
    holds: (windowId, host) => windows[windowId]?.held[host] !== undefined,
    shownHost: (windowId) => windows[windowId]?.shown ?? null,
    bringToFront: (windowId) => fronted.push(windowId),
    openChat: (windowId, chat) => opened.push([windowId, chat]),
  };
  return { deps, fronted, opened };
}

describe('opening a chat a window holds under a brain it does not show', () => {
  test('a banner click brings that window forward and asks it for the tab, without a landing', () => {
    const { deps, fronted, opened } = routing({
      3: { shown: Q, held: { [P]: ['p-chat'], [Q]: [] } },
    });

    expect(openHeldChat(deps, 3, { host: P, threadId: 'p-chat' })).toBe(true);
    expect(fronted).toEqual([3]);
    expect(opened).toEqual([[3, { host: P, threadId: 'p-chat' }]]);
  });

  test('a banner click lands as before once the window shows that brain again or let it go', () => {
    const showsP = routing({ 3: { shown: P, held: { [P]: ['p-chat'] } } });
    expect(openHeldChat(showsP.deps, 3, { host: P, threadId: 'p-chat' })).toBe(false);
    const letGo = routing({ 3: { shown: Q, held: { [Q]: [] } } });
    expect(openHeldChat(letGo.deps, 3, { host: P, threadId: 'p-chat' })).toBe(false);
    expect([...showsP.fronted, ...letGo.fronted, ...showsP.opened, ...letGo.opened]).toEqual([]);
  });

  test('a chat link opens the tab in the window holding it under another brain', () => {
    const { deps, fronted, opened } = routing({
      1: { shown: P, held: { [P]: ['p-chat'] } },
      2: { shown: Q, held: { [P]: ['p-chat'], [Q]: ['q-chat'] } },
    });

    expect(openChatLinkWhereHeld(deps, 'p-chat')).toBe(true);
    expect(fronted).toEqual([2]);
    expect(opened).toEqual([[2, { host: P, threadId: 'p-chat' }]]);
  });

  test('a chat link to a chat no window holds under another brain lands as before', () => {
    const { deps, fronted, opened } = routing({ 1: { shown: P, held: { [P]: ['p-chat'] } } });

    expect(openChatLinkWhereHeld(deps, 'p-chat')).toBe(false);
    expect(openChatLinkWhereHeld(deps, 'unknown')).toBe(false);
    expect([...fronted, ...opened]).toEqual([]);
  });
});

describe('the chat a link opens', () => {
  test('a menu bar or deep link to a chat names its thread, and other links name none', () => {
    expect(
      chatOfLink({
        kind: 'folder',
        folder: '/Users/ada/P',
        destination: { kind: 'agent-session', agentSession: 'p-chat' },
      }),
    ).toBe('p-chat');
    expect(
      chatOfLink({
        kind: 'cloud-brain',
        brain: cloudBrain(1),
        destination: { kind: 'agent-session', agentSession: 'w-chat' },
      }),
    ).toBe('w-chat');
    expect(
      chatOfLink({
        kind: 'home',
        place: { host: 'device' },
        destination: { kind: 'agent-session', agentSession: 'h-chat' },
      }),
    ).toBe('h-chat');
    expect(chatOfLink({ kind: 'folder', folder: '/Users/ada/P' })).toBeNull();
    expect(chatOfLink({ kind: 'cloud-brain', brain: cloudBrain(1) })).toBeNull();
    expect(chatOfLink({ kind: 'new-window' })).toBeNull();
  });
});
