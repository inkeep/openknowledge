import type { AgentPresenceEntry } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  AGENT_PRESENCE_STALE_MS,
  type AgentPresenceAwareness,
  type AgentPresenceState,
  pickAgentsForDoc,
} from './agent-presence';

function makeAwareness(states: AgentPresenceState[]): AgentPresenceAwareness {
  const map = new Map<number, AgentPresenceState>();
  for (const [i, s] of states.entries()) {
    map.set(i, s);
  }
  return { getStates: () => map };
}

function entry(over: Partial<AgentPresenceEntry> = {}): AgentPresenceEntry {
  return {
    displayName: 'Claude',
    icon: 'claude',
    color: '#D97757',
    currentDoc: 'foo.md',
    mode: 'writing',
    ts: 10_000,
    ...over,
  };
}

describe('pickAgentsForDoc', () => {
  const NOW = 10_000;

  test('two agents on the page you see are both there, apart from one on another page', () => {
    const onFoo = entry({ currentDoc: 'foo.md', ts: NOW });
    const onFooToo = entry({ currentDoc: 'foo.md', ts: NOW, displayName: 'Codex', icon: 'codex' });
    const onBar = entry({ currentDoc: 'bar.md', ts: NOW, displayName: 'Cursor', icon: 'cursor' });
    const awareness = makeAwareness([
      { agentPresence: { 'uuid-A': onFoo, 'uuid-B': onBar, 'uuid-C': onFooToo } },
    ]);
    const { current, crossDoc } = pickAgentsForDoc(awareness, 'foo.md', NOW);
    expect(current).toEqual([
      { agentId: 'uuid-A', entry: onFoo },
      { agentId: 'uuid-C', entry: onFooToo },
    ]);
    expect(crossDoc).toEqual([{ agentId: 'uuid-B', entry: onBar }]);
  });

  test('activePath === null puts all non-null-currentDoc agents in crossDoc', () => {
    const a = entry({ currentDoc: 'foo.md', ts: NOW });
    const b = entry({ currentDoc: 'bar.md', ts: NOW });
    const awareness = makeAwareness([{ agentPresence: { 'uuid-A': a, 'uuid-B': b } }]);
    const { current, crossDoc } = pickAgentsForDoc(awareness, null, NOW);
    expect(current).toEqual([]);
    const byDoc = (x: { entry: AgentPresenceEntry }, y: { entry: AgentPresenceEntry }): number =>
      (x.entry.currentDoc ?? '').localeCompare(y.entry.currentDoc ?? '');
    expect([...crossDoc].sort(byDoc)).toEqual(
      [
        { agentId: 'uuid-A', entry: a },
        { agentId: 'uuid-B', entry: b },
      ].sort(byDoc),
    );
  });

  test('currentDoc === null agents are dropped (D8)', () => {
    const ghost = entry({ currentDoc: null, ts: NOW });
    const awareness = makeAwareness([{ agentPresence: { 'uuid-ghost': ghost } }]);
    expect(pickAgentsForDoc(awareness, 'foo.md', NOW)).toEqual({
      current: [],
      crossDoc: [],
    });
  });

  test('stale entries are dropped before bucketing', () => {
    const stale = NOW - AGENT_PRESENCE_STALE_MS - 1;
    const live = entry({ currentDoc: 'foo.md', ts: NOW });
    const old = entry({ currentDoc: 'foo.md', ts: stale });
    const awareness = makeAwareness([{ agentPresence: { 'uuid-live': live, 'uuid-stale': old } }]);
    expect(pickAgentsForDoc(awareness, 'foo.md', NOW)).toEqual({
      current: [{ agentId: 'uuid-live', entry: live }],
      crossDoc: [],
    });
  });

  test('mixed peers aggregate across states map', () => {
    const local = entry({ currentDoc: 'foo.md', ts: NOW });
    const remote = entry({
      currentDoc: 'bar.md',
      ts: NOW,
      displayName: 'Cursor',
      icon: 'cursor',
    });
    const awareness = makeAwareness([
      { agentPresence: { 'uuid-local': local } },
      { agentPresence: { 'uuid-remote': remote } },
    ]);
    const { current, crossDoc } = pickAgentsForDoc(awareness, 'foo.md', NOW);
    expect(current).toEqual([{ agentId: 'uuid-local', entry: local }]);
    expect(crossDoc).toEqual([{ agentId: 'uuid-remote', entry: remote }]);
  });
});
