import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { AgentPresenceEntry } from '@inkeep/openknowledge-core';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { AwarenessUser } from './identity';
import { usePresence } from './use-presence';

interface FakeAwarenessState {
  user?: AwarenessUser;
  mode?: 'wysiwyg' | 'source';
  humanPresence?: {
    user: AwarenessUser;
    mode?: 'wysiwyg' | 'source';
    currentDoc?: string | null;
  };
  agentPresence?: Record<string, AgentPresenceEntry>;
}

interface FakeAwareness {
  clientID: number;
  getLocalState: () => FakeAwarenessState | undefined;
  getStates: () => Map<number, FakeAwarenessState>;
  on: (_event: 'change', _handler: () => void) => void;
  off: (_event: 'change', _handler: () => void) => void;
}

function makeHuman(name: string, principalId?: string): AwarenessUser {
  return {
    type: 'human',
    name,
    color: '#fff',
    tabId: `tab-${name}`,
    ...(principalId !== undefined ? { principalId } : {}),
  };
}

function makeAgent(overrides: Partial<AgentPresenceEntry> = {}): AgentPresenceEntry {
  return {
    displayName: 'Claude',
    icon: 'claude',
    color: '#d97757',
    currentDoc: 'doc.md',
    mode: 'writing',
    ts: Date.now(),
    ...overrides,
  };
}

function makeAwareness(args: {
  clientID?: number;
  localState?: FakeAwarenessState;
  states?: Array<[number, FakeAwarenessState]>;
}): FakeAwareness {
  return {
    clientID: args.clientID ?? 1,
    getLocalState: () => args.localState,
    getStates: () => new Map(args.states ?? []),
    on: () => {},
    off: () => {},
  };
}

function asProvider(awareness: FakeAwareness | Awareness): HocuspocusProvider {
  return { awareness } as unknown as HocuspocusProvider;
}

function connectedAwareness(): Awareness {
  const awareness = new Awareness(new Y.Doc());
  onTestFinished(() => awareness.destroy());
  return awareness;
}

function PresenceProbe({
  activeProvider,
  systemProvider = null,
}: {
  activeProvider: HocuspocusProvider | null;
  systemProvider?: HocuspocusProvider | null;
}) {
  const presence = usePresence(activeProvider, systemProvider, 'doc.md');
  const current = presence.current
    .map((participant) =>
      participant.kind === 'human'
        ? `human:${participant.clientId}:${participant.tabCount}`
        : `agent:${participant.agentId}:${participant.presence.currentDoc}`,
    )
    .join('|');
  const crossDoc = presence.crossDoc
    .map((participant) =>
      participant.kind === 'human'
        ? `human:${participant.clientId}:${participant.tabCount}`
        : `agent:${participant.agentId}:${participant.presence.currentDoc}`,
    )
    .join('|');
  return (
    <>
      <output data-testid="presence-current">{current}</output>
      <output data-testid="presence-crossdoc">{crossDoc}</output>
    </>
  );
}

describe('usePresence runtime self-filtering', () => {
  test('filters local principal before human dedupe', async () => {
    const activeAwareness = makeAwareness({
      clientID: 101,
      localState: { user: makeHuman('Me', 'principal-me') },
      states: [
        [101, { user: makeHuman('Me current tab', 'principal-me'), mode: 'wysiwyg' }],
        [202, { user: makeHuman('Me second tab', 'principal-me'), mode: 'source' }],
        [303, { user: makeHuman('Remote', 'principal-remote'), mode: 'wysiwyg' }],
      ],
    });

    render(<PresenceProbe activeProvider={asProvider(activeAwareness)} />);

    await waitFor(() => {
      expect(screen.getByTestId('presence-current').textContent).toBe('human:303:1');
    });
  });

  test('falls back to active awareness clientID when local principal is absent', async () => {
    const activeAwareness = makeAwareness({
      clientID: 101,
      localState: { user: makeHuman('Me') },
      states: [
        [101, { user: makeHuman('Me current tab'), mode: 'wysiwyg' }],
        [202, { user: makeHuman('Synthesized remote tab'), mode: 'source' }],
      ],
    });

    render(<PresenceProbe activeProvider={asProvider(activeAwareness)} />);

    await waitFor(() => {
      expect(screen.getByTestId('presence-current').textContent).toBe('human:202:1');
    });
  });

  test('agent presence is not filtered by the human self discriminator', async () => {
    const activeAwareness = makeAwareness({
      clientID: 101,
      localState: { user: makeHuman('Me', 'agent-1') },
      states: [],
    });
    const systemAwareness = makeAwareness({
      states: [[1, { agentPresence: { 'agent-1': makeAgent() } }]],
    });

    render(
      <PresenceProbe
        activeProvider={asProvider(activeAwareness)}
        systemProvider={asProvider(systemAwareness)}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('presence-current').textContent).toBe('agent:agent-1:doc.md');
    });
  });

  test('shows a remote human in cross-document presence when they are editing another file', async () => {
    const activeAwareness = makeAwareness({
      clientID: 101,
      localState: { user: makeHuman('Alex', 'principal-alex') },
      states: [[101, { user: makeHuman('Alex', 'principal-alex'), mode: 'wysiwyg' }]],
    });
    const systemAwareness = makeAwareness({
      clientID: 501,
      localState: {
        humanPresence: {
          user: makeHuman('Alex', 'principal-alex'),
          mode: 'wysiwyg',
          currentDoc: 'doc.md',
        },
      },
      states: [
        [
          501,
          {
            humanPresence: {
              user: makeHuman('Alex', 'principal-alex'),
              currentDoc: 'doc.md',
            },
          },
        ],
        [
          602,
          {
            humanPresence: {
              user: makeHuman('Sam', 'principal-sam'),
              currentDoc: 'other.md',
            },
          },
        ],
      ],
    });

    render(
      <PresenceProbe
        activeProvider={asProvider(activeAwareness)}
        systemProvider={asProvider(systemAwareness)}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('presence-current').textContent).toBe('');
      expect(screen.getByTestId('presence-crossdoc').textContent).toBe('human:602:1');
    });
  });

  test('keeps a remote human in current presence when their project state names the active file', async () => {
    const activeAwareness = makeAwareness({
      clientID: 101,
      localState: { user: makeHuman('Alex', 'principal-alex') },
      states: [[101, { user: makeHuman('Alex', 'principal-alex'), mode: 'wysiwyg' }]],
    });
    const systemAwareness = makeAwareness({
      clientID: 501,
      localState: {
        humanPresence: {
          user: makeHuman('Alex', 'principal-alex'),
          mode: 'wysiwyg',
          currentDoc: 'doc.md',
        },
      },
      states: [
        [
          501,
          {
            humanPresence: {
              user: makeHuman('Alex', 'principal-alex'),
              currentDoc: 'doc.md',
            },
          },
        ],
        [
          602,
          {
            humanPresence: {
              user: makeHuman('Sam', 'principal-sam'),
              currentDoc: 'doc.md',
            },
          },
        ],
      ],
    });

    render(
      <PresenceProbe
        activeProvider={asProvider(activeAwareness)}
        systemProvider={asProvider(systemAwareness)}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('presence-current').textContent).toBe('human:602:1');
      expect(screen.getByTestId('presence-crossdoc').textContent).toBe('');
    });
  });
});

test('presence stays as it is while someone types on another page, and follows them to their other window', () => {
  const brain = connectedAwareness();
  const laptop = connectedAwareness();
  const desktop = connectedAwareness();
  const typeIn = (window: Awareness, currentDoc: string, lastActiveAt: number) => {
    const user = { ...makeHuman('Sam', 'principal-sam'), tabId: `tab-${window.clientID}` };
    window.setLocalState({ user, humanPresence: { user, currentDoc, lastActiveAt } });
    applyAwarenessUpdate(brain, encodeAwarenessUpdate(window, [window.clientID]), 'server');
  };
  typeIn(laptop, 'notes.md', 1);
  typeIn(desktop, 'plans.md', 2);
  const { result } = renderHook(() => usePresence(null, asProvider(brain), 'doc.md'));
  const shown = result.current;
  expect(shown.crossDoc).toMatchObject([{ currentDoc: 'plans.md', tabCount: 2 }]);

  act(() => typeIn(desktop, 'plans.md', 3));
  expect(result.current).toBe(shown);

  act(() => typeIn(laptop, 'notes.md', 4));
  expect(result.current.crossDoc).toMatchObject([{ currentDoc: 'notes.md', tabCount: 2 }]);
});
