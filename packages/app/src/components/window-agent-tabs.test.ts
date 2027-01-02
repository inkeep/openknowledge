import { describe, expect, test } from 'vitest';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import { mergeWindowOrder, neighbourOf, type TabKey, tabBrains, tabKey } from './window-agent-tabs';

const P = 'local/p' as AgentChatHost;
const Q = 'local/q' as AgentChatHost;

function keys(...pairs: readonly (readonly [AgentChatHost, string])[]): readonly TabKey[] {
  return pairs.map(([host, id]) => tabKey(host, id));
}

describe('mergeWindowOrder', () => {
  test('keeps the window interleaving and gives each brain its slots in its own order', () => {
    const previous = keys([P, 'p1'], [Q, 'q1'], [P, 'p2']);
    const merged = mergeWindowOrder(
      previous,
      new Map([
        [P, ['p2', 'p1']],
        [Q, ['q1']],
      ]),
    );
    expect(merged).toEqual(keys([P, 'p2'], [Q, 'q1'], [P, 'p1']));
  });

  test('drops closed tabs and puts a new tab after its brain’s last tab, or at the end', () => {
    const previous = keys([P, 'p1'], [Q, 'q1'], [P, 'p2'], [Q, 'q2']);
    const merged = mergeWindowOrder(
      previous,
      new Map([
        [P, ['p1', 'p3']],
        [Q, ['q2']],
        ['home:this-computer' as AgentChatHost, ['h1']],
      ]),
    );
    expect(merged).toEqual(
      keys([P, 'p1'], [P, 'p3'], [Q, 'q2'], ['home:this-computer' as AgentChatHost, 'h1']),
    );
  });
});

describe('tabBrains', () => {
  test('names no brain while the panel holds one brain', () => {
    expect([
      ...tabBrains(new Map([[P, { brain: 'P', place: 'this-computer', workspace: null }]])),
    ]).toEqual([]);
  });

  test('names each brain, and adds its workspace to the full name once the brains span workspaces', () => {
    const sameWorkspace = tabBrains(
      new Map([
        [P, { brain: 'P', place: 'this-computer', workspace: 'This computer' }],
        [Q, { brain: 'Q', place: 'this-computer', workspace: 'This computer' }],
      ]),
    );
    expect([...sameWorkspace]).toEqual([
      [P, { name: 'P', fullName: 'P' }],
      [Q, { name: 'Q', fullName: 'Q' }],
    ]);
    const acrossWorkspaces = tabBrains(
      new Map([
        [P, { brain: 'Docs', place: 'cloud/acme', workspace: 'Acme' }],
        [Q, { brain: 'Docs', place: 'cloud/beta', workspace: 'Beta' }],
      ]),
    );
    expect([...acrossWorkspaces]).toEqual([
      [P, { name: 'Docs', fullName: 'Acme · Docs' }],
      [Q, { name: 'Docs', fullName: 'Beta · Docs' }],
    ]);
  });
});

test('neighbourOf picks the tab before, else the tab after, and the last one for a chat that has no tab in the window yet', () => {
  const order = keys([P, 'p1'], [Q, 'q1'], [P, 'p2']);
  expect(neighbourOf(order, tabKey(Q, 'q1'))).toBe(tabKey(P, 'p1'));
  expect(neighbourOf(order, tabKey(P, 'p1'))).toBe(tabKey(Q, 'q1'));
  expect(neighbourOf(keys([P, 'p1']), tabKey(P, 'p1'))).toBeNull();
  expect(neighbourOf(order, tabKey(P, 'waiting'))).toBe(tabKey(P, 'p2'));
});
